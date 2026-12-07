import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionLayout, listActions, openActions, type ActionTarget } from '../core/actions.ts';
import { projectAreas } from '../core/area-presentation.ts';
import { compareAreas } from '../core/areas.ts';
import { contextColor, contextName, contextsFolder, matchesActionContexts, splitActionContexts } from '../core/contexts.ts';
import { combineCorrespondence, returnDate, type projectCorrespondence } from '../core/correspondence.ts';
import { projectAreaIds, statuses, type Area, type Project } from '../core/model.ts';
import { personSummary } from '../core/person-summary.ts';
import { compareProjects } from '../core/projects.ts';
import { isPersonNotePath, parseRelationships } from '../core/relationships.ts';
import { readThreadReferences } from '../core/thread-references.ts';
import { type ActionValues } from '../domain/action.ts';
import type { Conversation, Identity, Observation, RecordKind } from '../domain/shadow.ts';
import { areaFromNote, areaLookup, noteEvidence, ObsidianBackend, projectFromNote,
  readVaultInventory, resolveAreaDeclaration, vaultRpc } from './obsidian.ts';
import { ShadowHold, type shadowStore } from './shadow-sqlite.ts';

export type ShadowScope = { vaultId: string; root: string; folder: string; areasFolder: string };
const noteLimit = 200;
const inventoryLimit = 2_000_000;
const evidenceLimit = 512_000;
const fields = ['id', 'area', 'defer-until', 'color', 'name', 'organization', 'organisation'] as const;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const declaredId = /^(project|area)[-_][a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const scopedWithin = (path: string, folder: string) => path.startsWith(folder + '/');
const child = (path: string, folder: string) => scopedWithin(path, folder) && posix.dirname(path) === folder;

type Binding = Identity & { path: string; hash: string | null; declaredId: string | null };
type ActionEvidence = {
  target: ActionTarget;
  legacy: ActionValues[];
  open: ReturnType<typeof openActions>;
  roles: { person: string; name: string; role: string }[];
  correspondence?: z.infer<typeof projectCorrespondence>;
  legacyLinks?: { title: string; url: string }[];
};
type Coverage = 'matched' | 'different' | 'unverified';
type Surface = 'projects' | 'areas' | 'actions' | 'contexts' | 'people' | 'roles' | 'correspondence';

function values({ text, status }: { text: string; status: ActionValues['status'] }): ActionValues {
  const { body, names } = splitActionContexts(text);
  return { title: body.trim(), status, contexts: names };
}

function noteProperties(properties: Record<string, unknown>) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(properties, key)).map(key => [key, properties[key]]));
}

function flattenConversations(value: z.infer<typeof projectCorrespondence>): Conversation[] {
  return [
    ...value.active.links.map(link => ({ ...link, status: 'active' as const })),
    ...value.archived.links.map(link => ({ ...link, status: 'archived' as const })),
    ...value.snoozed.links.map(link => ({ ...link, status: 'snoozed' as const })),
  ];
}

export async function previewObsidianShadow(
  sdk: BbPluginApi['sdk'], scope: ShadowScope, store: ReturnType<typeof shadowStore>,
  checkScope: () => Promise<void>,
  readHistoryAreas: (offset: number) => { scope: string; areas: Area[]; nextOffset: number | null },
  signal: AbortSignal,
) {
  const { vaultId, root, folder, areasFolder } = scope;
  const [projectRoot, areaRoot, contextRoot, peopleRoot] =
    [folder, areasFolder, contextsFolder, 'People'].map(value => posix.join(root, value));
  const roots = [projectRoot, areaRoot, contextRoot, peopleRoot];
  const key = digest([vaultId, root, ...roots]);
  const backend = new ObsidianBackend(sdk, scope);
  const coverage: Record<Surface, Coverage> = {
    projects: 'unverified', areas: 'unverified', actions: 'unverified', contexts: 'unverified',
    people: 'unverified', roles: 'unverified', correspondence: 'unverified',
  };
  const unsupported = [
    'atomic_vault_snapshot', 'identity_rollout_and_reviewed_aliases', 'folder_context_and_person_identity_continuity',
    'history_and_bookmark_resolution', 'person_profiles', 'mailbox_status', 'deferral_jobs_and_write_round_trip',
    'native_runtime', 'text_only_next_action_fallback',
  ];
  const findings: { reason: string; path?: string; surface?: Surface }[] = [];
  const bindings = new Map<string, Binding>();
  const unresolvedAssignments: { path: string; declaration: unknown }[] = [];
  const observe = (kind: RecordKind, path: string, hash: string | null, idValue?: unknown): Binding => {
    const stable = (kind === 'project' || kind === 'area') && idValue !== undefined;
    if (stable && (typeof idValue !== 'string' || !declaredId.test(idValue) || !idValue.startsWith(kind))) {
      throw new ShadowHold('invalid_declared_identity', undefined, path);
    }
    const declared = stable ? idValue as string : null;
    const key = digest([kind, declared ?? path, declared ? null : hash]);
    const identity = { kind, key, path, hash, declaredId: declared, certainty: declared ? 'declared' : 'provisional' } as const;
    if (bindings.has(key)) throw new ShadowHold('duplicate_declared_identity', identity);
    bindings.set(key, identity);
    return identity;
  };
  const requireEvidence = (condition: unknown, reason: string, path?: string) => {
    if (!condition) {
      findings.push({ reason, ...(path && { path }) });
      throw new ShadowHold(reason);
    }
  };
  let checked = 0;
  let scan: 'rechecked' | 'unverified' = 'unverified';
  let watch: 'matched' | 'unverified' = 'unverified';
  let stage: 'scope' | 'inventory' | 'note' | 'legacy' | 'references' | 'recheck' | 'shadow' = 'scope';
  const base = { scope, authority: 'legacy' as const, replacementEligible: false, unsupported, coverage };
  try {
    await checkScope();
    requireEvidence(roots.every((value, i) => roots.every((other, j) =>
      i === j || (value !== other && !scopedWithin(value, other)))), 'overlapping_roots');
    const inventory = () => readVaultInventory(sdk, {
      vaultId, root, folders: roots, metadataFolders: roots, metadataDepth: 2, fields: [...fields],
    }, signal);
    const evidence = async (path: string) => noteEvidence.parse(await vaultRpc(sdk, 'noteEvidence', { vaultId, path, requireUnconflicted: true }, signal));
    stage = 'inventory';
    // Keep the existing Projects/Areas watch scope. Whole-note hashes also
    // cover dependencies outside that watch and backends with no watch token.
    const revision = () => backend.inventoryRevision(signal).catch(() => null);
    const startRevision = await revision();
    const first = await inventory();
    const inventoryNotes = [...first.notes].sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path));
    const notes = new Map(inventoryNotes.map(note => [note.path, note]));
    const folders = new Set([...first.folders].sort());
    requireEvidence(!first.incomplete && folders.has(projectRoot) && folders.has(areaRoot), 'partial_inventory');
    requireEvidence(notes.size === first.notes.length && folders.size === first.folders.length, 'duplicate_inventory_entry');
    requireEvidence(Buffer.byteLength(JSON.stringify([first.notes, first.folders])) <= inventoryLimit, 'inventory_limit');
    requireEvidence(first.notes.every(note => roots.some(path => scopedWithin(note.path, path))), 'out_of_scope_note');
    const projects: Project[] = [];
    const areas: Area[] = [];
    const paths = new Set<string>();
    const areaReferences = new Set<string>();
    const areaNotes = new Set([...notes.keys()].filter(path => scopedWithin(path, areaRoot)));
    const areaFolders = new Set([...folders].filter(path => scopedWithin(path, areaRoot)));
    const resolve = areaLookup(root, areaRoot, areaNotes, areaFolders);
    for (const { path } of inventoryNotes) {
      if (scopedWithin(path, projectRoot)) {
        const row = projectFromNote(projectRoot, path);
        requireEvidence(row !== 'invalid', 'invalid_project', path);
        if (row && row !== 'invalid') { projects.push(row); paths.add(path); }
      }
      if (scopedWithin(path, areaRoot)) {
        const row = areaFromNote(areaRoot, path);
        requireEvidence(row !== 'invalid', 'invalid_area', path);
        if (row && row !== 'invalid') { areas.push(row); paths.add(path); }
      }
      if (child(path, contextRoot) || isPersonNotePath(path, peopleRoot)) paths.add(path);
    }
    for (const path of folders) {
      if (child(path, areaRoot) && !notes.has(path + '.md')) areas.push({ id: path + '/', title: posix.basename(path) });
    }
    for (const project of projects) {
      const raw = notes.get(project.id)!.properties.area;
      const ids = [...new Set(resolveAreaDeclaration(resolve, raw, project.id))];
      if (raw !== undefined && raw !== null && !(Array.isArray(raw) && !raw.length) && !ids.length) {
        // Stable-ID assignments require the reviewed Plan 029 reader. Keep the
        // raw declaration in private evidence and leave this scan unstaged.
        findings.push({ reason: 'unresolved_area_assignment', path: project.id, surface: 'projects' });
        if (unresolvedAssignments.length < 20 && Buffer.byteLength(JSON.stringify(raw)) <= 4096) {
          unresolvedAssignments.push({ path: project.id, declaration: raw });
        }
      }
      if (ids[0]) project.areaId = ids[0];
      if (ids.length > 1) project.areaIds = ids;
      for (const id of ids) {
        areaReferences.add(id);
        if (notes.has(id)) paths.add(id);
      }
    }
    requireEvidence(new Set([...paths, ...areas.map(area => area.id), ...areaReferences]).size <= noteLimit, 'note_limit');
    const hashes = new Map<string, string>();
    stage = 'note';
    let checking: string | undefined;
    try {
      for (const path of paths) {
        checking = path;
        signal.throwIfAborted();
        const note = notes.get(path)!;
        requireEvidence(!note.malformed, 'malformed_note', path);
        const proof = await evidence(path);
        // Nested assignment targets may be beyond the inventory's metadata depth.
        if (child(path, contextRoot) || child(path, peopleRoot) || projects.some(row => row.id === path) || areas.some(row => row.id === path)) {
          requireEvidence(isDeepStrictEqual(noteProperties(note.properties), noteProperties(proof.properties)), 'inventory_metadata_changed', path);
        }
        hashes.set(path, proof.hash);
        checked++;
      }
    } catch (error) {
      if (error instanceof ShadowHold) throw error;
      throw new ShadowHold('note_evidence_unavailable', undefined, checking);
    }

    const observations: Observation[] = [];
    const byPath = new Map<string, Binding>();
    for (const row of [...areas, ...[...areaReferences].filter(id => !areas.some(area => area.id === id))
      .map(id => ({ id, title: posix.basename(id, '.md') }))]) {
      const listed = areas.some(area => area.id === row.id);
      const binding = observe('area', row.id, hashes.get(row.id) ?? null, listed ? notes.get(row.id)?.properties.id : undefined);
      byPath.set(row.id, binding);
      observations.push({ kind: 'area', key: binding.key, certainty: binding.certainty, title: row.title, listed });
    }
    const contextKeys = new Map<string, string>();
    for (const [path, hash] of hashes) {
      const properties = notes.get(path)!.properties;
      if (child(path, contextRoot)) {
        const name = contextName.safeParse(posix.basename(path, '.md'));
        requireEvidence(name.success, 'invalid_context', path);
        if (!name.success) continue;
        const binding = observe('context', path, hash);
        const color = contextColor.safeParse(properties.color).data ?? null;
        contextKeys.set(name.data, binding.key);
        observations.push({ kind: 'context', key: binding.key, certainty: binding.certainty, title: name.data, color });
      }
      if (isPersonNotePath(path, peopleRoot)) {
        const binding = observe('person', path, hash);
        const { name, organization } = personSummary(path, properties);
        byPath.set(path, binding);
        observations.push({ kind: 'person', key: binding.key, certainty: binding.certainty, title: name, organization: organization ?? null });
      }
    }

    const ownerEvidence = new Map<string, ActionEvidence>();
    const readOwner = async (target: ActionTarget, binding: Binding) => {
      const actions = await backend.readActions(target, signal);
      const relationships = await backend.readRelationships(target, signal);
      requireEvidence(actions.hash === binding.hash && relationships.hash === binding.hash, 'note_changed', target.id);
      const table = parseRelationships(relationships.text, peopleRoot);
      requireEvidence(table, 'malformed_relationships', target.id);
      const roles = table!.rows.map(({ person, name, role }) => ({ person, name, role }));
      const layout = actionLayout(actions.text);
      const evidence: ActionEvidence = { target, roles,
        legacy: listActions(actions.text).map(values), open: openActions(actions.text, target.kind) };
      ownerEvidence.set(binding.key, evidence);
      const candidateRoles = roles.flatMap(({ person, role }) => {
        const linked = byPath.get(person);
        if (!linked || linked.kind !== 'person') {
          findings.push({ reason: 'unresolved_person_binding', path: target.id, surface: 'roles' });
          return [];
        }
        return [{ person: linked.key, role }];
      });
      const candidateActions = layout.map(values);
      if (candidateActions.some(action => action.contexts.some(context => !contextKeys.has(context)))) {
        findings.push({ reason: 'unresolved_context_binding', path: target.id, surface: 'actions' });
      }
      return { actions: candidateActions, nextEligible: layout.map(action => target.kind === 'area' || action.topLevel), roles: candidateRoles };
    };

    for (const area of observations) {
      if (area.kind !== 'area' || !area.listed) continue;
      const binding = bindings.get(area.key)!;
      if (binding.hash !== null) Object.assign(area, await readOwner({ kind: 'area', source: vaultId, id: binding.path }, binding));
    }
    for (const row of projects) {
      const properties = notes.get(row.id)!.properties;
      const binding = observe('project', row.id, hashes.get(row.id)!, properties.id);
      const target = { kind: 'project', source: vaultId, id: row.id } as const;
      const actionAndRoles = await readOwner(target, binding);
      const { hash, active, archived, legacy, snoozed } = await backend.readCorrespondenceSections(target, signal);
      requireEvidence(hash === binding.hash, 'note_changed', row.id);
      const candidate = combineCorrespondence(active, archived, legacy, snoozed);
      requireEvidence(Object.values(candidate).every(section => !section.incomplete), 'partial_correspondence', row.id);
      const reference = ownerEvidence.get(binding.key)!;
      const current = await backend.readCorrespondenceVersion(target, signal);
      requireEvidence(current.hash === hash && Object.values(current.correspondence).every(section => !section.incomplete), 'partial_correspondence', row.id);
      reference.correspondence = current.correspondence;
      reference.legacyLinks = legacy.links;
      const deferUntil = returnDate.safeParse(properties['defer-until']).data ?? null;
      if (properties['defer-until'] !== undefined && deferUntil === null) {
        findings.push({ reason: 'invalid_deferral_date', path: row.id, surface: 'projects' });
      }
      observations.push({ kind: 'project', key: binding.key, certainty: binding.certainty, title: row.title, status: row.status, deferUntil,
        areas: projectAreaIds(row).map(id => byPath.get(id)!.key),
        areaGroups: projectAreas(areas, row).map(area => byPath.get(area.id)!.key),
        conversations: flattenConversations(candidate), ...actionAndRoles });
    }

    stage = 'legacy';
    const legacy = await backend.readBoth(signal);
    const [contexts, people] = await Promise.all([backend.listContexts(signal), backend.readPeople(signal)]);
    requireEvidence(legacy.projects.complete && legacy.areas.complete && contexts.complete && people.complete, 'partial_legacy_query');
    requireEvidence(!people.notes.some(note => note.malformed) && new Set(people.notes.map(note => note.path)).size === people.notes.length, 'partial_people');
    stage = 'references';
    const threads = await readThreadReferences(sdk, vaultId, signal);
    requireEvidence(!threads.warnings.length, 'partial_thread_references');

    stage = 'recheck';
    const again = await inventory();
    const inventoryView = (view: typeof first) => [view.notes.map(note => [note.path, note.malformed, noteProperties(note.properties)]).sort(
      ([left], [right]) => String(left).localeCompare(String(right))), [...view.folders].sort()];
    requireEvidence(!again.incomplete && isDeepStrictEqual(inventoryView(first), inventoryView(again)), 'inventory_changed');
    for (const [path, hash] of hashes) {
      requireEvidence((await evidence(path)).hash === hash, 'note_changed', path);
    }
    const threadsAgain = await readThreadReferences(sdk, vaultId, signal);
    const referenceOrder = (a: typeof threads.refs[number], b: typeof threads.refs[number]) =>
      a.threadId.localeCompare(b.threadId) || a.kind.localeCompare(b.kind);
    requireEvidence(!threadsAgain.warnings.length &&
      isDeepStrictEqual(threads.refs.sort(referenceOrder), threadsAgain.refs.sort(referenceOrder)), 'thread_references_changed');

    await backend.checkAccess(signal);
    if (startRevision !== null) {
      requireEvidence(await revision() === startRevision, 'inventory_revision_changed');
      watch = 'matched';
    }
    await checkScope();
    signal.throwIfAborted();
    scan = 'rechecked';
    requireEvidence(!findings.length, 'unresolved_observation');
    requireEvidence(Buffer.byteLength(JSON.stringify([observations, threads.refs])) <= evidenceLimit, 'evidence_limit');
    stage = 'shadow';
    const result = store.stage(key, observations, (records, previous, actions) => {
      const match = (surface: Surface, candidate: unknown, current: unknown, path?: string) => {
        if (!isDeepStrictEqual(candidate, current)) {
          coverage[surface] = 'different';
          findings.push({ reason: 'semantic_difference', surface, ...(path && { path }) });
        } else if (coverage[surface] !== 'different') coverage[surface] = 'matched';
      };
      const pathFor = new Map(records.map(row => [row.id, bindings.get(row.key)!.path]));
      const pathsFor = (ids: string[]) => ids.map(id => pathFor.get(id)!);
      const candidateProjects = records.flatMap((row): Project[] => row.kind === 'project' ? [{
        id: pathFor.get(row.id)!, title: row.title, status: row.status,
        ...(row.areas.length && { areaId: pathFor.get(row.areas[0])! }),
        ...(row.areas.length > 1 && { areaIds: pathsFor(row.areas) }),
      }] : []);
      const filters = (rows: Project[]) => ['all', ...statuses].map(status => rows.filter(row =>
        status === 'all' || status === row.status).sort(compareProjects));
      match('projects', filters(candidateProjects), filters(legacy.projects.projects));
      const candidateAreas = records.flatMap(row => row.kind === 'area' && row.listed ? [{ id: pathFor.get(row.id)!, title: row.title }] : []);
      match('areas', candidateAreas.sort(compareAreas), legacy.areas.areas.sort(compareAreas));
      const contextSort = (a: string, b: string) => a.localeCompare(b);
      const candidateContexts = records.filter(row => row.kind === 'context');
      match('contexts', { names: candidateContexts.map(row => row.title).sort(contextSort),
        colors: Object.fromEntries(candidateContexts.flatMap(row => row.color === null ? [] : [[row.title, row.color]])) },
      { names: contexts.names, colors: contexts.colors });
      const directory = (rows: [string, ReturnType<typeof personSummary>][]) => rows.sort(([id, a], [other, b]) =>
        a.name.localeCompare(b.name) || id.localeCompare(other));
      match('people', directory(records.flatMap(row => row.kind === 'person' ? [[pathFor.get(row.id)!,
        { name: row.title, ...(row.organization && { organization: row.organization }) }]] : [])),
      directory(people.notes.map(({ path, properties }) => [path, personSummary(path, properties)])));
      const actionValues = ({ title, status, contexts }: ActionValues) => ({ title, status, contexts });
      const ownerRows = records.flatMap(row => row.kind === 'project' || row.kind === 'area' ? [row] : []);
      for (const row of ownerRows) {
        const source = ownerEvidence.get(row.key);
        if (!source) continue;
        const path = source.target.id;
        const owner = { kind: row.kind, id: row.id };
        const list = actions.list(owner);
        match('actions', list.map(actionValues), source.legacy, path);
        match('roles', (row.roles ?? []).map(role => ({ person: pathFor.get(role.person), role: role.role })),
          source.roles.map(({ person, role }) => ({ person, role })), path);
        if (row.kind === 'project') {
          const current = legacy.projects.projects.find(project => project.id === path);
          match('areas', pathsFor(row.areaGroups), projectAreas(legacy.areas.areas, current).map(area => area.id), path);
          match('correspondence', row.conversations, flattenConversations(source.correspondence!), path);
        }
        if (row.kind === 'project' && row.status !== 'active') continue;
        const nextId = list.find((action, i) => action.status !== 'done' && row.nextEligible?.[i])?.id;
        const expected = source.open.map(action => ({ ...values(action), next: action.next }));
        const query = (contexts: (string | null)[]) => actions.open(owner, contexts).map(action => ({
          ...actionValues(action), next: row.kind === 'area' || action.id === nextId,
        }));
        match('actions', query([]), expected, path);
        for (const context of [null, ...new Set(expected.flatMap(action => action.contexts))]) {
          match('actions', query([context]), expected.filter(action => matchesActionContexts([...action.contexts], [context])), path);
        }
      }

      for (const area of candidateAreas) {
        const candidatePeople = new Set(ownerRows.filter(row => row.kind === 'area' ? pathFor.get(row.id) === area.id
          : pathsFor(row.areaGroups).includes(area.id)).flatMap(row => (row.roles ?? []).map(role => pathFor.get(role.person))));
        const expected = new Set([...ownerEvidence.values()].filter(row => row.target.kind === 'area' ? row.target.id === area.id
          : projectAreas(legacy.areas.areas, legacy.projects.projects.find(p => p.id === row.target.id)).some(a => a.id === area.id))
          .flatMap(row => row.roles.map(role => role.person)));
        match('people', candidatePeople, expected, area.id);
      }
      if (findings.length) throw new ShadowHold('parity_difference');

      const current = records.map(row => {
        const { path, hash, declaredId } = bindings.get(row.key)!;
        return { kind: row.kind, path, hash, declaredId, id: row.id, certainty: row.certainty,
          ...((row.kind === 'project' || row.kind === 'area') && row.actions !== undefined && {
            actionIds: actions.list({ kind: row.kind, id: row.id }).map(action => action.id),
          }) };
      });
      // Prior paths are review evidence, never a redirect or permission to
      // attach a path-only thread to the current occupant.
      const old = previous as { bindings: typeof current } | null;
      const visible = new Set([...notes.keys(), ...[...folders].map(path => path + '/')]);
      for (const prior of old?.bindings ?? []) {
        if (prior.certainty === 'provisional' && !visible.has(prior.path)) {
          findings.push({ reason: 'previous_path_missing', path: prior.path });
        }
      }
      if (findings.length) throw new ShadowHold('unresolved_missing_path');
      const previousBindings = (previous as { declaredPaths: { kind: RecordKind; path: string; id: string }[] } | null)?.declaredPaths ?? [];
      const declaredPaths = [...new Map([...previousBindings,
        ...current.filter(row => row.declaredId).map(({ kind, path, id }) => ({ kind, path, id }))]
        .map(row => [JSON.stringify([row.kind, row.path, row.id]), row])).values()];
      const firstHistory = readHistoryAreas(0);
      const secondHistory = firstHistory.nextOffset === null ? null : readHistoryAreas(firstHistory.nextOffset);
      const legacyReferences = {
        history: { scope: firstHistory.scope, coverage: secondHistory?.nextOffset != null ? 'partial' : 'complete',
          areas: [...firstHistory.areas, ...(secondHistory?.areas ?? [])] },

        threads: threads.refs.map(ref => ({ ...ref, resolution: 'unreviewed' as const,
          exactDeclaredIdentity: current.find(row => row.kind === ref.kind && row.declaredId === ref.id)?.id ?? null,
          currentAtPath: current.find(row => row.kind === ref.kind && row.path === ref.id)?.id ?? null,
          previouslyAtPath: declaredPaths.filter(row => row.kind === ref.kind && row.path === ref.id).map(row => row.id) })),
        areaAssignments: projects.map(({ id }) => ({ path: id, declaration: notes.get(id)!.properties.area ?? null })),
        correspondence: [...ownerEvidence.values()].filter(row => row.legacyLinks?.length).map(row => ({
          path: row.target.id, links: row.legacyLinks!,
        })),
        roles: [...ownerEvidence.values()].filter(row => row.roles.length).map(row => ({ path: row.target.id, rows: row.roles })),
      };
      const saved = { bindings: current, declaredPaths, legacyReferences };
      requireEvidence(Buffer.byteLength(JSON.stringify(saved)) <= evidenceLimit, 'evidence_limit');
      return saved;
    });
    return { ...base, state: 'staged' as const, scan, watch, checked, findings, ...result };
  } catch (error) {
    if (error instanceof ShadowHold && !findings.some(row => row.reason === error.reason)) {
      const path = error.path ?? (error.record && bindings.get(error.record.key)?.path);
      findings.push({ reason: error.reason, ...(path && { path }) });
    } else if (!(error instanceof ShadowHold)) {
      findings.push({ reason: signal.aborted ? 'cancelled' : 'unavailable' });
    }
    return { ...base, state: 'held' as const, scan, watch, stage, checked, findings: findings.slice(0, 100), unresolvedAssignments };
  }
}
