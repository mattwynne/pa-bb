import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionMarkers, listActions, type ActionTarget } from '../core/actions.ts';
import { contextColor, contextName, splitActionContexts, withActionContexts } from '../core/contexts.ts';
import type { CohortInventory, CorrespondenceSections, FieldWrite, ReferenceData } from './cohort-checkpoint.ts';
import { personSummary } from '../core/person-summary.ts';
import { GtdError } from '../core/model.ts';
import type { ActionValues, BoundAction } from '../domain/action.ts';
import { areaFromNote, noteEvidence, ObsidianBackend, projectFromNote, readVaultInventory, relativeFolder, vaultRpc, vaultSelection, vaultStatus } from './obsidian.ts';
import { sectionSaveResult } from '../contract.ts';
import { isPersonNotePath, parseRelationships, relationshipsHeading } from '../core/relationships.ts';
import type { CorrespondenceWrite } from '../core/correspondence-tools.ts';
import { combineCorrespondence } from '../core/correspondence.ts';
import { conversationRows } from './owned-correspondence.ts';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = noteEvidence.shape.hash;
const path = relativeFolder.refine(value => value.endsWith('.md'));
const stable = (kind: 'project' | 'area') => z.string().refine(value =>
  value.startsWith(kind + '-') && z.uuidv4().safeParse(value.slice(kind.length + 1)).success && value === value.toLowerCase());
const binding = z.strictObject({ path, hash });
export const cohortNoteLimit = 200;
export const pathKey = (value: string) => value.normalize('NFC').toLocaleLowerCase('und');
export const cohortManifest = z.strictObject({
  generation: z.uuidv4(),
  vaultId: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
  root: z.union([z.literal(''), relativeFolder]),
  projectsFolder: relativeFolder,
  areasFolder: relativeFolder,
  fingerprint: hash,
  marker: binding,
  project: binding.extend({ id: stable('project'), renameTo: path }),
  area: binding.extend({ id: stable('area') }),
  areaActions: z.literal(true).optional(),
  people: z.array(binding.extend({ id: z.uuidv4() })).max(20).optional(),
  correspondence: z.literal(true).optional(),
  ownedInventory: z.literal(true).optional(),
  context: binding.extend({ name: z.literal('Errands'), id: z.uuidv4().optional() }),
  additionalContexts: z.array(binding.extend({ name: contextName, id: z.uuidv4().optional() })).max(20).optional(),
}).refine(m => {
  const projects = posix.join(m.root, m.projectsFolder), areas = posix.join(m.root, m.areasFolder);
  const roots = [projects, areas, posix.join(m.root, 'Contexts')];
  const contexts = [m.context, ...(m.additionalContexts ?? [])];
  const peopleFolder = posix.join(m.root, 'People');
  const people = m.people ?? [];
  return roots.every((a, i) => roots.every((b, j) => i === j || a !== b && !a.startsWith(b + '/')))
    && [m.project.path, m.project.renameTo].every(p => {
      const item = projectFromNote(projects, p);
      return item && item !== 'invalid' && item.status === 'active';
    })
    && m.project.path !== m.project.renameTo && posix.dirname(m.project.path) === posix.dirname(m.project.renameTo)
    && posix.dirname(m.area.path) === areas
    && new Set(contexts.map(row => pathKey(row.path))).size === contexts.length
    && contexts.every(row => row.path === posix.join(m.root, 'Contexts', row.name + '.md'))
    && (!m.people || m.areaActions === true && !roots.some(root => root === peopleFolder || root.startsWith(peopleFolder + '/')
      || peopleFolder.startsWith(root + '/')))
    && new Set(people.map(row => row.id)).size === people.length
    && new Set(people.map(row => pathKey(row.path))).size === people.length
    && people.every(row => isPersonNotePath(row.path, peopleFolder))
    && (!m.ownedInventory || m.areaActions === true && m.correspondence === true && m.people !== undefined)
    && m.marker.path === posix.join(m.root, 'GTD disposable cohort.md');
});
export type CohortManifest = z.infer<typeof cohortManifest>;
export type CreatedBinding = Pick<CohortManifest['project'], 'id' | 'path'>;
export type CohortScope = { vaultId?: string; projectsFolder: string; areasFolder: string; automaticReactivation?: boolean };
export const matchesCohortSelection = (m: CohortManifest, selection: CohortScope) =>
  selection.vaultId === vaultSelection(m.vaultId, m.root) &&
  selection.projectsFolder === m.projectsFolder && selection.areasFolder === m.areasFolder;

export class CohortHold extends Error {
  constructor(readonly reason: 'scope' | 'partial' | 'binding' | 'section' | 'conflict' | 'observation' | 'receipt' | 'move' | 'legacy_pending',
    readonly detail?: 'missing_reviewed_links' | 'link_evidence_unavailable' | 'affected_evidence_changed' |
      'move_receipt_unconfirmed' | 'move_refused' | 'destination_thread_references') {
    super(reason);
  }
}

const evidence = noteEvidence.extend({
  receiptHash: hash.optional(), receiptPreviousHash: hash.nullable().optional(), section: z.string().max(16000).optional(), bio: z.string().max(4096).optional(),
});
const checkedMove = z.object({
  vaultId: z.string(), path: relativeFolder, destination: relativeFolder, operationId: z.uuid(),
  outcome: z.enum(['moved_locally_pending_sync', 'not_moved', 'uncertain']),
  localExpectedHash: hash.optional(),
  localExpectedTree: hash.optional(),
});
const moveProjection = z.strictObject({ revision: hash, noteHash: hash, current: hash, projected: z.array(hash).max(2) });
export const projectMoveEvidenceSchema = moveProjection.extend({ noteIdentity: hash, affected: z.literal(true).optional(),
  afterSave: moveProjection.optional(), savedRevision: hash.optional() });
export type ProjectMoveEvidence = z.output<typeof projectMoveEvidenceSchema>;
export type MoveStep = { path: string; destination: string; kind: 'note' | 'folder' };
export const projectMoveSteps = (path: string, destination: string): [MoveStep, MoveStep] => [
  { path, destination, kind: 'note' },
  { path: path.slice(0, -3), destination: destination.slice(0, -3), kind: 'folder' },
];
export const moveDestinationOccupied = (paths: readonly string[], folders: readonly string[], destination: string) =>
  paths.some(path => pathKey(path) === pathKey(destination)) ||
  folders.some(folder => [destination, destination.slice(0, -3)].some(path => pathKey(path) === pathKey(folder)));

export function sectionValues(text: string, contexts: ReadonlySet<string> | undefined): ActionValues[] {
  const lines = text.split(/\r?\n/u).filter(line => line.trim());
  const rows = listActions(text);
  if (lines.length !== rows.length || lines.some(line => !/^[-+*] \[[ /xX]\] \S.*$/u.test(line)))
    throw new CohortHold('section');
  return rows.map(row => {
    const { body, names } = splitActionContexts(row.text);
    if (contexts && names.some(name => !contexts.has(name))) throw new CohortHold('binding');
    return { title: body.trim(), status: row.status, contexts: names };
  });
}

export function actionSection(actions: readonly ActionValues[], contexts: ReadonlySet<string> | undefined, observed?: {
  text: string; baseline: readonly BoundAction[];
}) {
  const raw = observed?.text.split(/\r?\n/u).filter(line => line.trim()) ?? [];
  const text = actions.map(action => {
    const id = 'id' in action ? action.id : undefined;
    const index = observed?.baseline.findIndex(row => row.id === id && digest([row.title, row.status, row.contexts])
      === digest([action.title, action.status, action.contexts])) ?? -1;
    if (index >= 0) return raw[index];
    return `- [${actionMarkers[action.status]}] ${withActionContexts(action.title, '', [...action.contexts])}`;
  }).join('\n');
  const values = actions.map(({ title, status, contexts }) => ({ title, status, contexts }));
  if (text.length > 16000 || digest(sectionValues(text, contexts)) !== digest(values)) throw new CohortHold('section');
  return text;
}

const readMethods = new Set([
  'vaultLocations', 'vaultInventory', 'inventoryRevision', 'readNoteSection', 'readSectionTask', 'readSectionLinks',
  'noteEvidence', 'noteSaveReceipt', 'gtdVaultStatus', 'previewOwnedFields', 'previewCorrespondencePatch', 'moveReceipt', 'actionSaveReceipt', 'readPerson', 'listChildren', 'gtdCohortIdentity', 'vaultDirectoryEvidence',
  'projectMoveEvidence',
]);
const noteWriteMethods = new Set([
  'applyNoteChange', 'writeNoteSection', 'createNote', 'writeProperties', 'movePath',
  'addSectionLink', 'moveSectionLink', 'editDatedSectionLinks', 'savePersonAvatar', 'savePersonBio',
]);
const writeTarget = z.object({ vaultId: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/), path: relativeFolder });

export function cohortVault(sdk: BbPluginApi['sdk'], manifest: CohortManifest, selected: () => Promise<CohortScope>, readOnly = false) {
  const m = manifest;
  const contexts = [m.context, ...(m.additionalContexts ?? [])];
  const peopleFolder = posix.join(m.root, 'People');
  const people = m.people ?? [];
  const peopleByPath = new Map(people.map(row => [row.path, row.id]));
  const pathsByPerson = new Map(people.map(row => [row.id, row.path]));
  const contextNames = new Set(contexts.map(row => row.name));
  const protectedPaths = new Set([m.project.path, m.project.renameTo, m.area.path, m.marker.path,
    ...contexts.map(row => row.path), ...people.map(row => row.path)].map(pathKey));
  const projectFolder = posix.join(m.root, m.projectsFolder);
  const areaFolder = posix.join(m.root, m.areasFolder);
  const roots = [projectFolder, areaFolder, posix.join(m.root, 'Contexts'), ...(m.people ? [peopleFolder] : [])];
  const under = (path: string, folder: string) => path.startsWith(folder + '/');
  const callRpc: BbPluginApi['sdk']['plugins']['callRpc'] = options => {
    if (readOnly && (options.pluginId !== 'obsidian' || !readMethods.has(options.method)))
      throw new CohortHold('scope');
    if (options.pluginId === 'obsidian' && !readMethods.has(options.method)) {
      const raw = options.input as { change?: unknown } | null;
      const target = writeTarget.safeParse(options.method === 'applyNoteChange' ? raw?.change : raw);
      if (!noteWriteMethods.has(options.method) || !target.success ||
          (target.data.vaultId === m.vaultId && (options.method === 'movePath' || protectedPaths.has(pathKey(target.data.path))
            || m.ownedInventory && roots.some(root => under(pathKey(target.data.path), pathKey(root))))))
        throw new GtdError('invalid_source');
    }
    return sdk.plugins.callRpc(options);
  };
  // BB SDK namespaces are lazy. Override the one outbound RPC method while
  // retaining inherited namespaces and methods on the host objects.
  const guardedSdk: BbPluginApi['sdk'] = Object.create(sdk, {
    plugins: { value: Object.create(sdk.plugins, { callRpc: { value: callRpc } }) },
  });
  const providerSdk = readOnly ? guardedSdk : sdk;
  const backend = m.correspondence ? new ObsidianBackend(providerSdk, {
    vaultId: m.vaultId, root: m.root, folder: m.projectsFolder, areasFolder: m.areasFolder,
  }) : undefined;
  const rpc = (method: string, input: Parameters<typeof vaultRpc>[2], signal: AbortSignal) => vaultRpc(providerSdk, method, input, signal);
  const matchesSelection = (selection: CohortScope) => matchesCohortSelection(m, selection);

  const ownsPath = (target: ActionTarget) => m.ownedInventory && target.source === m.vaultId &&
    under(pathKey(target.id), pathKey(target.kind === 'project' ? projectFolder : areaFolder));

  function projectValues(path: string, properties: Record<string, unknown>) {
    const project = projectFromNote(projectFolder, path);
    if (!project || project === 'invalid' || properties.area != null && properties.area !== m.area.id)
      throw new CohortHold('binding');
    const date = z.iso.date().safeParse(properties['defer-until']);
    if (properties['defer-until'] != null && !date.success) throw new CohortHold('section');
    return { title: project.title, status: project.status,
      areaIds: properties.area === m.area.id ? [m.area.id] : [], deferUntil: date.data ?? null };
  }

  async function checkScope() {
    if (!matchesSelection(await selected())) throw new CohortHold('scope');
  }
  const note = async (path: string, signal: AbortSignal, options: { operationId?: string; requiredSection?: string; personBio?: true } = {}) => {
    try {
      return evidence.parse(await rpc('noteEvidence', { vaultId: m.vaultId, path, ...options,
        ...(options.operationId ? { includeReceiptHash: true } : { requireUnconflicted: true }) }, signal));
    } catch (error) {
      if (error instanceof experimental_PluginRpcCallError && error.code === 'conflict') throw new CohortHold('conflict');
      throw error;
    }
  };
  const identity = async (signal: AbortSignal) => {
    await checkScope();
    const proof = z.object({ fingerprint: hash, legacyPending: z.boolean() }).parse(await rpc('gtdCohortIdentity',
      { vaultId: m.vaultId, root: m.root }, signal));
    if (proof.fingerprint !== m.fingerprint) throw new CohortHold('scope');
    if (proof.legacyPending) throw new CohortHold('legacy_pending');
    const marker = await note(m.marker.path, signal);
    if (marker.hash !== m.marker.hash || marker.properties['gtd-cohort-generation'] !== m.generation)
      throw new CohortHold('scope');
    await checkScope();
  };
  async function inventoryEvidence(current: string, signal: AbortSignal, extraProjects: ReadonlyMap<string, string>) {
    await identity(signal);
    const inventory = await readVaultInventory(providerSdk, { vaultId: m.vaultId, root: m.root, folders: roots,
      metadataFolders: roots, metadataDepth: 2, fields: ['id', 'area'] }, signal);
    if (inventory.incomplete || inventory.notes.length > cohortNoteLimit || inventory.notes.some(n => n.malformed)
      || new Set(inventory.notes.map(n => pathKey(n.path))).size !== inventory.notes.length)
      throw new CohortHold('partial');
    const unique = (id: string, expected: string) => {
      const rows = inventory.notes.filter(row => row.properties.id === id);
      return rows.length === 1 && rows[0].path === expected;
    };
    const foundPaths = new Set(inventory.notes.map(n => n.path));
    if ([...extraProjects].some(([path, id]) => foundPaths.has(path) && !unique(id, path))) throw new CohortHold('binding');
    if (!unique(m.project.id, current) || !unique(m.area.id, m.area.path)
      || contexts.some(row => !foundPaths.has(row.path))) throw new CohortHold('binding');
    if (m.people && inventory.notes.some(row => {
      if (isPersonNotePath(row.path, peopleFolder)) return !peopleByPath.has(row.path);
      const contextFolder = posix.join(m.root, 'Contexts');
      return posix.dirname(row.path) === contextFolder && row.path.endsWith('.md') &&
        contextName.safeParse(posix.basename(row.path, '.md')).success && !contexts.some(context => context.path === row.path);
    })) throw new CohortHold('binding');
    if (m.ownedInventory && (!inventory.folders.includes(projectFolder) || !inventory.folders.includes(areaFolder)
      || inventory.notes.some(({ path }) =>
        path !== current && !extraProjects.has(path) && under(path, projectFolder) && projectFromNote(projectFolder, path) !== null ||
        path !== m.area.path && under(path, areaFolder) && areaFromNote(areaFolder, path) !== null)
      || inventory.folders.some(path => posix.dirname(path) === areaFolder && path + '.md' !== m.area.path)))
      throw new CohortHold('binding');
    return { inventory, unique, foundPaths };
  }
  async function checkCreatedBinding(current: string, created: CreatedBinding, extraProjects: ReadonlyMap<string, string>, signal: AbortSignal) {
    const { unique } = await inventoryEvidence(current, signal, extraProjects);
    if (!unique(created.id, created.path)) throw new CohortHold('binding');
  }
  const inspect = async (current: string, signal: AbortSignal, kind: ActionTarget['kind'] = 'project',
    referenceBaseline = false, destination = m.project.renameTo, extraProjects: ReadonlyMap<string, string> = new Map(),
    created?: CreatedBinding) => {
    const { inventory, unique, foundPaths } = await inventoryEvidence(current, signal, extraProjects);
    if (created && !unique(created.id, created.path)) throw new CohortHold('binding');
    const [area, project, createdNote, references] = await Promise.all([
      note(m.area.path, signal, kind === 'area' ? { requiredSection: 'TODO' } : undefined),
      note(current, signal, kind === 'project' && !created ? { requiredSection: 'TODO' } : undefined),
      created && note(created.path, signal, { requiredSection: 'TODO' }),
      (async (): Promise<ReferenceData> => {
        const colors: [string, string][] = [];
        const directory: { path: string; id: string; properties: Record<string, unknown>; malformed: false }[] = [];
        const values: NonNullable<ReferenceData['people']> = {};
        const revisions: { id: string | null; path: string; hash: string }[] = [];
        for (const row of contexts) {
          const proof = await note(row.path, signal);
          if ((row.id && (!unique(row.id, row.path) || proof.properties.id !== row.id)) ||
            ((!row.id || !referenceBaseline) && proof.hash !== row.hash)) throw new CohortHold('binding');
          const color = contextColor.safeParse(proof.properties.color);
          if (color.success) colors.push([row.name, color.data]);
          revisions.push({ id: row.id ?? null, path: row.path, hash: proof.hash });
        }
        for (const row of people) {
          if (!unique(row.id, row.path)) throw new CohortHold('binding');
          const proof = await note(row.path, signal, m.ownedInventory ? { personBio: true } : undefined);
          if ((!referenceBaseline && proof.hash !== row.hash) || proof.properties.id !== row.id) throw new CohortHold('binding');
          const { name, organization, organisation } = proof.properties;
          if (m.ownedInventory) values[row.id] = { ...personSummary(row.path, proof.properties),
            email: z.email().safeParse(typeof proof.properties.email === 'string' ? proof.properties.email.trim() : undefined).data,
            bio: proof.bio };
          directory.push({ path: row.path, id: row.id, properties: { name, organization, organisation }, malformed: false });
          revisions.push({ id: row.id, path: row.path, hash: proof.hash });
        }
        return { names: [...contextNames].sort((a, b) => a.localeCompare(b)), colors: Object.fromEntries(colors), directory, revisions, ...(m.ownedInventory && { people: values }) };
      })(),
    ]);
    if ((!m.areaActions && area.hash !== m.area.hash) || area.properties.id !== m.area.id
      || project.properties.id !== m.project.id || (m.ownedInventory
        ? project.properties.area != null && project.properties.area !== m.area.id
        : project.properties.area !== m.area.id))
      throw new CohortHold('binding');
    const owner = createdNote ?? (kind === 'project' ? project : area);
    const binding = created ?? (kind === 'project' ? m.project : m.area);
    const path = created?.path ?? (kind === 'project' ? current : m.area.path);
    if (owner.properties.id !== binding.id) throw new CohortHold('binding');
    let roleTable: string | undefined;
    if (m.people) {
      const section = created
        ? await note(path, signal, { requiredSection: relationshipsHeading }).then(proof => ({ hash: proof.hash, text: proof.section }))
        : z.object({ hash, text: z.string().max(16000) }).parse(
          await rpc('readNoteSection', { vaultId: m.vaultId, path, heading: relationshipsHeading }, signal));
      if (section.hash !== owner.hash || section.text === undefined) throw new CohortHold('observation');
      roleTable = section.text;
      readRoleTable(roleTable);
    }
    let correspondence;
    if (kind === 'project' && backend) {
      const sections = await backend.readCorrespondenceSections({ source: m.vaultId, id: path }, signal);
      if (sections.hash !== owner.hash) throw new CohortHold('observation');
      correspondence = checkedCorrespondence(sections);
    }
    const repeated = await note(path, signal);
    if (owner.section === undefined || repeated.hash !== owner.hash || repeated.properties.id !== binding.id)
      throw new CohortHold('observation');
    await identity(signal);
    let ownedInventory: CohortInventory | undefined;
    if (m.ownedInventory) {
      const area = areaFromNote(areaFolder, m.area.path);
      if (!area || area === 'invalid') throw new CohortHold('binding');
      const observedAt = new Date().toISOString();
      ownedInventory = {
        project: { id: m.project.id, ...projectValues(current, project.properties) },
        area: { id: m.area.id, title: area.title },
        observedAt,
      };
    }
    return { hash: owner.hash, projectHash: project.hash, areaHash: area.hash, text: owner.section,
      actions: sectionValues(owner.section, contextNames), roleTable, references, correspondence, ownedInventory,
      createdProject: created && projectValues(created.path, owner.properties),
      sourceOccupied: inventory.notes.some(note => pathKey(note.path) === pathKey(m.project.path)),
      hasCompanion: inventory.folders.some(folder => pathKey(folder) === pathKey(current.slice(0, -3))),
      folders: inventory.folders,
      paths: inventory.notes.map(row => row.path),
      destinationOccupied: moveDestinationOccupied([...foundPaths], inventory.folders, destination) };
  };
  function checkedCorrespondence({ active, archived, legacy, snoozed }: Awaited<ReturnType<ObsidianBackend['previewCorrespondence']>>): CorrespondenceSections {
    const value = combineCorrespondence(active, archived, legacy, snoozed);
    const urls = [...active.links, ...archived.links, ...legacy.links, ...snoozed.links].map(link => link.url);
    if (new Set(urls).size !== urls.length || Object.values(value).some(section => section.incomplete))
      throw new CohortHold('observation');
    return { rows: conversationRows(value), legacyUrls: legacy.links.map(link => link.url),
      snoozedOrder: snoozed.links.map(link => link.url) };
  }
  function readRoleTable(text: string) {
    const table = parseRelationships(text, peopleFolder);
    if (!table || table.rows.some(row => !peopleByPath.has(row.person))) throw new CohortHold('binding');
    return {
      table,
      roles: table.rows.map(row => ({ personId: peopleByPath.get(row.person)!, role: row.role })),
    };
  }
  function fieldInput(path: string, expectedHash: string, operationId: string, patch: FieldWrite) {
    return { vaultId: m.vaultId, path, operationId, expectedHash, ...patch, ...(patch.type === 'bio' && { root: m.root }) };
  }
  return {
    manifest: m, contextNames, peopleFolder, peopleByPath, pathsByPerson, readRoleTable, matchesSelection, identity, inspect, guardedSdk, ownsPath,
    protectsReference: (target: ActionTarget) => target.source === m.vaultId &&
      (target.kind === 'project' ? [m.project.id, m.project.path, m.project.renameTo].includes(target.id)
        : [m.area.id, m.area.path].includes(target.id)),
    note,
    async noteSaveReceipt(path: string, operationId: string, signal: AbortSignal) {
      return z.strictObject({ outcome: sectionSaveResult.shape.outcome, hash, previousHash: hash.nullable() }).nullable()
        .parse(await rpc('noteSaveReceipt', { vaultId: m.vaultId, path, operationId }, signal));
    },
    checkCreatedBinding,
    async observeCreatedProject(current: string, created: CreatedBinding, extraProjects: ReadonlyMap<string, string>, signal: AbortSignal) {
      await checkCreatedBinding(current, created, extraProjects, signal);
      const checked = await note(created.path, signal);
      if (checked.properties.id !== created.id) throw new CohortHold('binding');
      await identity(signal);
      return { hash: checked.hash, values: projectValues(created.path, checked.properties) };
    },
    async create(path: string, operationId: string, text: string, signal: AbortSignal, replay = false) {
      return z.object({ operationId: z.uuid(), outcome: sectionSaveResult.shape.outcome,
        reason: z.literal('conflict').optional() }).parse(await rpc(replay ? 'replayLocalMutation' : 'createNote',
        { vaultId: m.vaultId, path, operationId, text, ...(replay && { type: 'create' }) }, signal));
    },
    async fieldPreview(path: string, expectedHash: string, operationId: string, patch: FieldWrite, signal: AbortSignal) {
      return z.object({ hash }).parse(await rpc('previewOwnedFields', fieldInput(path, expectedHash, operationId, patch), signal)).hash;
    },
    async fieldSave(path: string, expectedHash: string, operationId: string, patch: FieldWrite, signal: AbortSignal,
      replay = false, expectedNoteIdentity?: string) {
      const { type, ...input } = fieldInput(path, expectedHash, operationId, patch);
      return sectionSaveResult.parse(await rpc(replay ? 'replayLocalMutation' : type === 'bio' ? 'savePersonBio' : 'writeOwnedProjectFields',
        { ...input, ...(replay && { type }), ...(expectedNoteIdentity && { expectedNoteIdentity }) }, signal));
    },
    save: async (path: string, { operationId, expectedHash, text, heading = 'TODO' }:
      { operationId: string; expectedHash: string; text: string; heading?: string },
      signal: AbortSignal, replay = false) => sectionSaveResult.parse(await rpc(replay ? 'replayLocalMutation' : 'writeNoteSection',
      { vaultId: m.vaultId, path, heading, operationId, expectedHash, text, ...(replay && { type: 'section' }) }, signal)),
    async receipt(path: string, operationId: string, signal: AbortSignal, id: string) {
      const result = await note(path, signal, { operationId });
      if (result.properties.id !== id) throw new CohortHold('binding');
      return result;
    },
    async verifyProjectRevision(path: string, id: string, expectedHash: string, signal: AbortSignal) {
      const proof = await note(path, signal);
      if (proof.hash !== expectedHash || proof.properties.id !== id) throw new CohortHold('binding');
      await identity(signal);
    },
    async sourceStatus(signal: AbortSignal) {
      const status = vaultStatus.parse(await rpc('gtdVaultStatus', { vaultId: m.vaultId }, signal));
      if (status.vaultId !== m.vaultId) throw new CohortHold('scope');
      await checkScope();
      return status;
    },
    async previewCorrespondence(input: CorrespondenceWrite, signal: AbortSignal) {
      const result = await backend!.previewCorrespondence(input, signal);
      return { hash: result.hash, sections: checkedCorrespondence(result) };
    },
    async readSavedCorrespondence(path: string, hash: string, signal: AbortSignal) {
      const sections = await backend!.readCorrespondenceSections({ source: m.vaultId, id: path }, signal);
      if (sections.hash !== hash) throw new CohortHold('receipt');
      return checkedCorrespondence(sections);
    },
    saveCorrespondence: (input: CorrespondenceWrite, signal: AbortSignal, replay = false) =>
      backend!.writeCorrespondence(input, signal, replay),
    move: async (operationId: string, expectedHash: string, signal: AbortSignal, replay = false,
      from = m.project.path, destination = m.project.renameTo) =>
      checkedMove.parse(await rpc(replay ? 'replayLocalMutation' : 'movePath', {
        vaultId: m.vaultId, path: from, destination,
        kind: 'note', operationId, expectedHash, ...(replay && { type: 'move' }),
      }, signal)),
    async moveEvidence(path: string, steps: MoveStep[], signal: AbortSignal,
      field?: { deferUntil: string | null; saveOperationId?: never } | { saveOperationId: string; deferUntil?: never },
      pair?: Pick<MoveStep, 'path' | 'destination'>) {
      const proof = projectMoveEvidenceSchema.parse(await rpc('projectMoveEvidence', {
        vaultId: m.vaultId, path, steps,
        ...(field?.deferUntil !== undefined && { deferUntil: field.deferUntil }),
        ...(field?.saveOperationId && { saveOperationId: field.saveOperationId }),
        ...(pair && { pair: { path: pair.path, destination: pair.destination } }),
      }, signal));
      if (!!pair !== !!proof.affected || proof.projected.length !== steps.length || (field?.deferUntil === undefined ? proof.afterSave !== undefined :
        proof.afterSave?.projected.length !== steps.length) || !!proof.savedRevision !== !!field?.saveOperationId)
        throw new CohortHold('move');
      return proof;
    },
    async checkedMove(step: MoveStep, operationId: string, expectedTree: string, signal: AbortSignal,
      replay: boolean, expectedHash?: string) {
      return checkedMove.parse(await rpc(replay ? 'replayLocalMutation' : 'movePath', {
        vaultId: m.vaultId, ...step, operationId, expectedTree,
        ...(expectedHash && { expectedHash }), ...(replay && { type: 'checked_move' }),
      }, signal));
    },
    async moveReceipt(operationId: string, signal: AbortSignal) {
      return checkedMove.nullable().parse(await rpc('moveReceipt',
        { vaultId: m.vaultId, operationId, includeLocalExpectedHash: true }, signal));
    },
  };
}
