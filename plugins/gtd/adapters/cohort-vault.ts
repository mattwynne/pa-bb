import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionMarkers, listActions, type ActionTarget } from '../core/actions.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { GtdError } from '../core/model.ts';
import type { ActionValues, BoundAction } from '../domain/action.ts';
import { noteEvidence, projectFromNote, readVaultInventory, relativeFolder, vaultRpc } from './obsidian.ts';
import { sectionSaveResult } from '../contract.ts';

export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = noteEvidence.shape.hash;
const path = relativeFolder.refine(value => value.endsWith('.md'));
const stable = (kind: 'project' | 'area') => z.string().refine(value =>
  value.startsWith(kind + '-') && z.uuidv4().safeParse(value.slice(kind.length + 1)).success && value === value.toLowerCase());
const binding = z.strictObject({ path, hash });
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
  context: binding.extend({ name: z.literal('Errands') }),
}).refine(m => {
  const projects = posix.join(m.root, m.projectsFolder), areas = posix.join(m.root, m.areasFolder);
  const roots = [projects, areas, posix.join(m.root, 'Contexts')];
  return roots.every((a, i) => roots.every((b, j) => i === j || a !== b && !a.startsWith(b + '/')))
    && [m.project.path, m.project.renameTo].every(p => {
      const item = projectFromNote(projects, p);
      return item && item !== 'invalid' && item.status === 'active';
    })
    && m.project.path !== m.project.renameTo && posix.dirname(m.project.path) === posix.dirname(m.project.renameTo)
    && posix.dirname(m.area.path) === areas
    && m.context.path === posix.join(m.root, 'Contexts', m.context.name + '.md')
    && m.marker.path === posix.join(m.root, 'GTD disposable cohort.md');
});
export type CohortManifest = z.infer<typeof cohortManifest>;
export type CohortScope = { vaultId?: string; projectsFolder: string; areasFolder: string };

export class CohortHold extends Error {
  constructor(readonly reason: 'scope' | 'partial' | 'binding' | 'section' | 'conflict' | 'observation' | 'receipt' | 'move' | 'legacy_pending') {
    super(reason);
  }
}

const evidence = noteEvidence.extend({
  receiptHash: hash.optional(), receiptPreviousHash: hash.nullable().optional(), section: z.string().max(16000).optional(),
});
const checkedMove = z.object({
  vaultId: z.string(), path, destination: path, operationId: z.uuid(),
  outcome: z.enum(['moved_locally_pending_sync', 'not_moved', 'uncertain']),
  localExpectedHash: hash.optional(),
});

export function sectionValues(text: string, context: string): ActionValues[] {
  const lines = text.split(/\r?\n/u).filter(line => line.trim());
  const rows = listActions(text);
  if (lines.length !== rows.length || lines.some(line => !/^[-+*] \[[ /xX]\] \S.*$/u.test(line)))
    throw new CohortHold('section');
  return rows.map(row => {
    const { body, names } = splitActionContexts(row.text);
    if (names.some(name => name !== context)) throw new CohortHold('binding');
    return { title: body.trim(), status: row.status, contexts: names };
  });
}

export function actionSection(actions: readonly ActionValues[], context: string, observed?: {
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
  if (text.length > 16000 || digest(sectionValues(text, context)) !== digest(values)) throw new CohortHold('section');
  return text;
}

const readMethods = new Set([
  'vaultLocations', 'vaultInventory', 'inventoryRevision', 'readNoteSection', 'readSectionTask', 'readSectionLinks',
  'noteEvidence', 'moveReceipt', 'actionSaveReceipt', 'readPerson', 'listChildren', 'gtdCohortIdentity',
]);
const noteWriteMethods = new Set([
  'applyNoteChange', 'writeNoteSection', 'createNote', 'writeProperties', 'movePath',
  'addSectionLink', 'moveSectionLink', 'editDatedSectionLinks', 'savePersonAvatar', 'savePersonBio',
]);
const writeTarget = z.object({ vaultId: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/), path: relativeFolder });

export function cohortVault(sdk: BbPluginApi['sdk'], manifest: CohortManifest, selected: () => Promise<CohortScope>) {
  const m = manifest;
  const rootSelection = m.root ? m.vaultId + '/' + m.root : m.vaultId;
  const pathKey = (value: string) => value.normalize('NFC').toLocaleLowerCase('und');
  const protectedPaths = new Set([m.project.path, m.project.renameTo, m.area.path, m.context.path, m.marker.path].map(pathKey));
  const rpc = (method: string, input: Parameters<typeof vaultRpc>[2], signal: AbortSignal) => vaultRpc(sdk, method, input, signal);
  const matchesSelection = ({ vaultId, projectsFolder, areasFolder }: CohortScope) =>
    vaultId === rootSelection && projectsFolder === m.projectsFolder && areasFolder === m.areasFolder;

  async function checkScope() {
    if (!matchesSelection(await selected())) throw new CohortHold('scope');
  }
  const note = async (path: string, signal: AbortSignal, options: { operationId?: string; requiredSection?: string } = {}) => {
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
  const inspect = async (current: string, signal: AbortSignal) => {
    await identity(signal);
    const roots = [m.projectsFolder, m.areasFolder, 'Contexts'].map(folder => posix.join(m.root, folder));
    const inventory = await readVaultInventory(sdk, { vaultId: m.vaultId, root: m.root, folders: roots,
      metadataFolders: roots, metadataDepth: 2, fields: ['id', 'area'] }, signal);
    if (inventory.incomplete || inventory.notes.length > 200 || inventory.notes.some(n => n.malformed)
      || new Set(inventory.notes.map(n => pathKey(n.path))).size !== inventory.notes.length)
      throw new CohortHold('partial');
    const unique = (id: string, expected: string) => {
      const rows = inventory.notes.filter(row => row.properties.id === id);
      return rows.length === 1 && rows[0].path === expected;
    };
    if (!unique(m.project.id, current) || !unique(m.area.id, m.area.path)
      || !inventory.notes.some(n => n.path === m.context.path)) throw new CohortHold('binding');
    const [area, context, project] = await Promise.all([
      note(m.area.path, signal), note(m.context.path, signal), note(current, signal, { requiredSection: 'TODO' }),
    ]);
    if (area.hash !== m.area.hash || area.properties.id !== m.area.id || context.hash !== m.context.hash
      || project.properties.id !== m.project.id || project.properties.area !== m.area.id || project.section === undefined)
      throw new CohortHold('binding');
    const repeated = await note(current, signal);
    if (repeated.hash !== project.hash || repeated.properties.id !== m.project.id) throw new CohortHold('observation');
    await identity(signal);
    return { hash: project.hash, text: project.section, actions: sectionValues(project.section, m.context.name),
      hasCompanion: inventory.folders.some(folder => pathKey(folder) === pathKey(current.slice(0, -3))),
      destinationOccupied: inventory.notes.some(n => pathKey(n.path) === pathKey(m.project.renameTo)) ||
        inventory.folders.some(folder => [m.project.renameTo, m.project.renameTo.slice(0, -3)].some(p => pathKey(p) === pathKey(folder))) };
  };
  const callRpc: BbPluginApi['sdk']['plugins']['callRpc'] = options => {
    if (options.pluginId === 'obsidian' && !readMethods.has(options.method)) {
      const raw = options.input as { change?: unknown } | null;
      const target = writeTarget.safeParse(options.method === 'applyNoteChange' ? raw?.change : raw);
      if (!noteWriteMethods.has(options.method) || !target.success ||
          (target.data.vaultId === m.vaultId && (options.method === 'movePath' || protectedPaths.has(pathKey(target.data.path)))))
        throw new GtdError('invalid_source');
    }
    return sdk.plugins.callRpc(options);
  };
  // BB SDK namespaces are lazy. Override the one outbound RPC method while
  // retaining inherited namespaces and methods on the host objects.
  const guardedSdk: BbPluginApi['sdk'] = Object.create(sdk, {
    plugins: { value: Object.create(sdk.plugins, { callRpc: { value: callRpc } }) },
  });
  return {
    manifest: m, matchesSelection, identity, inspect, guardedSdk,
    protectsReference: (target: ActionTarget) => target.source === m.vaultId &&
      (target.kind === 'project' ? [m.project.id, m.project.path, m.project.renameTo].includes(target.id)
        : [m.area.id, m.area.path].includes(target.id)),
    save: async (path: string, { operationId, expectedHash, text }: { operationId: string; expectedHash: string; text: string },
      signal: AbortSignal, replay = false) => sectionSaveResult.parse(await rpc(replay ? 'replayLocalMutation' : 'writeNoteSection',
      { vaultId: m.vaultId, path, heading: 'TODO', operationId, expectedHash, text, ...(replay && { type: 'section' }) }, signal)),
    async receipt(path: string, operationId: string, signal: AbortSignal) {
      const result = await note(path, signal, { operationId });
      if (result.properties.id !== m.project.id) throw new CohortHold('binding');
      return result;
    },
    move: async (operationId: string, expectedHash: string, signal: AbortSignal, replay = false) =>
      checkedMove.parse(await rpc(replay ? 'replayLocalMutation' : 'movePath', {
        vaultId: m.vaultId, path: m.project.path, destination: m.project.renameTo,
        kind: 'note', operationId, expectedHash, ...(replay && { type: 'move' }),
      }, signal)),
    async moveReceipt(operationId: string, signal: AbortSignal) {
      return checkedMove.nullable().parse(await rpc('moveReceipt',
        { vaultId: m.vaultId, operationId, includeLocalExpectedHash: true }, signal));
    },
  };
}
