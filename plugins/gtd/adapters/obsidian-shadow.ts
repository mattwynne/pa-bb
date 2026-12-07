import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { posix } from 'node:path';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionLayout, listActions, openActions, type ActionTarget } from '../core/actions.ts';
import { projectAreas } from '../core/area-presentation.ts';
import { compareAreas } from '../core/areas.ts';
import { contextColor, contextName, contextsFolder, matchesActionContexts, splitActionContexts } from '../core/contexts.ts';
import { combineCorrespondence, returnDate } from '../core/correspondence.ts';
import { GtdError, projectAreaIds, statuses, type Area, type Project } from '../core/model.ts';
import { personSummary } from '../core/person-summary.ts';
import { compareProjects } from '../core/projects.ts';
import { isPersonNotePath, parseRelationships } from '../core/relationships.ts';
import { readThreadReferences } from '../core/thread-references.ts';
import { type ActionValues } from '../domain/action.ts';
import type { Candidate, Conversation, Observation, RecordKind } from '../domain/shadow.ts';
import { areaFromNote, areaLookup, noteEvidence, ObsidianBackend, projectFromNote,
  readVaultInventory, resolveAreaDeclaration, vaultRpc } from './obsidian.ts';
import { compareShadow, identifyObservation, ShadowHold, stageShadow,
  type Binding, type Comparable, type SharedComparison, type Finding, type LegacyActionQuery,
  type LegacyNextQuery, type ShadowStore } from '../application/shadow.ts';
import { cutoverManifest } from './cutover-manifest.ts';

export type ShadowScope = { vaultId: string; root: string; folder: string; areasFolder: string };
const noteLimit = 200;
const inventoryLimit = 2_000_000;
const evidenceLimit = 512_000;
const fields = ['id', 'area', 'defer-until', 'color', 'name', 'organization', 'organisation'] as const;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scopedWithin = (path: string, folder: string) => path.startsWith(folder + '/');
const child = (path: string, folder: string) => scopedWithin(path, folder) && posix.dirname(path) === folder;

type ActionEvidence = {
  target: ActionTarget;
  legacy: ActionValues[];
  open: ReturnType<typeof openActions>;
  topLevel: number[];
  roles: { person: string; name: string; role: string }[];
  correspondence?: Conversation[];
  legacyLinks?: { title: string; url: string }[];
};

function values({ text, status }: { text: string; status: ActionValues['status'] }): ActionValues {
  const { body, names } = splitActionContexts(text);
  return { title: body.trim(), status, contexts: names };
}

function noteProperties(properties: Record<string, unknown>) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(properties, key)).map(key => [key, properties[key]]));
}

function flattenConversations(value: ReturnType<typeof combineCorrespondence>): Conversation[] {
  return [
    ...value.active.links.map(link => ({ ...link, status: 'active' as const })),
    ...value.archived.links.map(link => ({ ...link, status: 'archived' as const })),
    ...value.snoozed.links.map(link => ({ ...link, status: 'snoozed' as const })),
  ];
}

export async function previewObsidianShadow(
  sdk: BbPluginApi['sdk'], scope: ShadowScope, backend: ObsidianBackend, store: ShadowStore,
  checkScope: () => Promise<void>,
  readHistoryAreas: (offset: number) => { scope: string; areas: Area[]; nextOffset: number | null },
  signal: AbortSignal,
  checkDirectory?: () => Promise<{ fingerprint: string; legacyPending: boolean } | null>,
) {
  const { vaultId, root, folder, areasFolder } = scope;
  const [projectRoot, areaRoot, contextRoot, peopleRoot] =
    [folder, areasFolder, contextsFolder, 'People'].map(value => posix.join(root, value));
  const roots = [projectRoot, areaRoot, contextRoot, peopleRoot];
  const key = digest([vaultId, root, ...roots]);
  const unsupported = [
    'atomic_vault_snapshot', 'identity_rollout_and_reviewed_aliases', 'folder_context_and_person_identity_continuity',
    'history_and_bookmark_resolution', 'person_profiles', 'mailbox_status', 'deferral_jobs_and_write_round_trip',
    'native_runtime', 'text_only_next_action_fallback',
  ];
  const findings: Finding[] = [];
  let coverage = compareShadow([]).coverage;
  const bindings = new Map<string, Binding>();
  const unresolvedAssignments: { path: string; declaration: unknown }[] = [];
  const observe = (kind: RecordKind, path: string, hash: string | null, idValue?: unknown): Binding => {
    const identity = identifyObservation(kind, path, hash, idValue, digest);
    const { key, declaredId } = identity;
    if (bindings.has(key)) throw new ShadowHold({ reason: 'duplicate_declared_identity', path, ...(declaredId && { declaredId }) });
    bindings.set(key, identity);
    return identity;
  };
  const requireEvidence = (condition: unknown, reason: string, path?: string) => {
    if (!condition) throw new ShadowHold({ reason, ...(path && { path }) });
  };
  let checked = 0;
  let scan: 'rechecked' | 'unverified' = 'unverified';
  let watch: 'matched' | 'unverified' = 'unverified';
  let stage: 'scope' | 'inventory' | 'note' | 'legacy' | 'references' | 'recheck' | 'shadow' = 'scope';
  const base = { scope, authority: 'legacy' as const, replacementEligible: false, unsupported };
  try {
    await checkScope();
    const initialDirectory = await checkDirectory?.();
    requireEvidence(roots.every((value, i) => roots.every((other, j) =>
      i === j || (value !== other && !scopedWithin(value, other)))), 'overlapping_roots');
    const inventory = () => readVaultInventory(sdk, {
      vaultId, root, folders: roots, metadataFolders: roots, metadataDepth: 2, fields: [...fields],
    }, signal);
    const evidence = async (path: string) => {
      try {
        return noteEvidence.parse(await vaultRpc(sdk, 'noteEvidence', { vaultId, path, requireUnconflicted: true }, signal));
      } catch (error) {
        if (signal.aborted) throw error;
        const reason = error instanceof experimental_PluginRpcCallError && error.code === 'conflict'
          ? 'note_conflict' : 'note_evidence_unavailable';
        throw new ShadowHold({ reason, path });
      }
    };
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
    for (const path of paths) {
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
        legacy: listActions(actions.text).map(values), open: openActions(actions.text, target.kind),
        topLevel: layout.flatMap((action, index) => action.topLevel ? [index] : []),
      };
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
      return { actions: candidateActions, roles: candidateRoles };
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
      const conversations = flattenConversations(candidate);
      const owner = ownerEvidence.get(binding.key)!;
      owner.legacyLinks = legacy.links;
      owner.correspondence = conversations;
      const deferUntil = returnDate.safeParse(properties['defer-until']).data ?? null;
      if (properties['defer-until'] !== undefined && deferUntil === null) {
        findings.push({ reason: 'invalid_deferral_date', path: row.id, surface: 'projects' });
      }
      observations.push({ kind: 'project', key: binding.key, certainty: binding.certainty, title: row.title, status: row.status, deferUntil,
        areas: projectAreaIds(row).map(id => byPath.get(id)!.key),
        areaGroups: projectAreas(areas, row).map(area => byPath.get(area.id)!.key),
        conversations, ...actionAndRoles });
    }

    stage = 'legacy';
    const legacy = await backend.readBoth(signal);
    const [contexts, people] = await Promise.all([backend.listContexts(signal), backend.readPeople(signal)]);
    requireEvidence(legacy.projects.complete && legacy.areas.complete && contexts.complete && people.complete, 'partial_legacy_query');
    requireEvidence(!people.notes.some(note => note.malformed) && new Set(people.notes.map(note => note.path)).size === people.notes.length, 'partial_people');
    if (checkDirectory) {
      for (const row of ownerEvidence.values()) {
        if (row.target.kind !== 'project') continue;
        const next = await backend.readNextAction(row.target, signal);
        const expected = row.open.find(action => action.next)?.text ?? null;
        requireEvidence(next.text === expected, 'next_action_summary_difference', row.target.id);
      }
    }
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
    const finalDirectory = await checkDirectory?.();
    requireEvidence(initialDirectory?.fingerprint === finalDirectory?.fingerprint, 'physical_scope_changed');
    signal.throwIfAborted();
    scan = 'rechecked';
    requireEvidence(Buffer.byteLength(JSON.stringify([observations, threads.refs])) <= evidenceLimit, 'evidence_limit');
    stage = 'shadow';
    const legacyActions: LegacyActionQuery[] = [];
    const legacyNext: LegacyNextQuery[] = [];
    for (const [key, source] of ownerEvidence) {
      legacyNext.push({ key, topLevel: source.topLevel, expected: source.open.filter(action => action.next).map(values) });
      legacyActions.push({ key, expected: source.legacy });
      if (source.target.kind === 'project' && !projects.some(project => project.id === source.target.id && project.status === 'active')) continue;
      const expected = source.open.map(values);
      legacyActions.push({ key, contexts: [], expected });
      for (const context of [null, ...new Set(expected.flatMap(action => action.contexts))]) {
        legacyActions.push({ key, contexts: [context],
          expected: expected.filter(action => matchesActionContexts([...action.contexts], [context])) });
      }
    }

    const sharedComparisons = (records: Candidate[]) => {
      const comparisons: SharedComparison[] = [];
      const compare = (surface: SharedComparison['surface'], candidate: Comparable, legacy: Comparable, path?: string) =>
        comparisons.push({ surface, candidate, legacy, path });
      const pathFor = new Map(records.map(row => [row.id, bindings.get(row.key)!.path]));
      const pathsFor = (ids: string[]) => ids.map(id => pathFor.get(id)!);
      const candidateProjects = records.flatMap((row): Project[] => row.kind === 'project' ? [{
        id: pathFor.get(row.id)!, title: row.title, status: row.status,
        ...(row.areas.length && { areaId: pathFor.get(row.areas[0])! }),
        ...(row.areas.length > 1 && { areaIds: pathsFor(row.areas) }),
      }] : []);
      const filters = (rows: Project[]) => ['all', ...statuses].map(status => rows.filter(row =>
        status === 'all' || status === row.status).sort(compareProjects)
        .map(row => [row.id, row.title, row.status, row.areaId ?? null, row.areaIds ?? []]));
      compare('projects', filters(candidateProjects), filters(legacy.projects.projects));
      const candidateAreas = records.flatMap(row => row.kind === 'area' && row.listed ? [{ id: pathFor.get(row.id)!, title: row.title }] : []);
      const areaList = (rows: Area[]) => [...rows].sort(compareAreas).map(row => [row.id, row.title]);
      compare('areas', areaList(candidateAreas), areaList(legacy.areas.areas));
      const contextSort = (a: string, b: string) => a.localeCompare(b);
      const candidateContexts = records.filter(row => row.kind === 'context');
      const colorEntries = (colors: [string, string][]) => colors.sort(([a], [b]) => contextSort(a, b));
      compare('contexts', [candidateContexts.map(row => row.title).sort(contextSort),
        colorEntries(candidateContexts.flatMap(row => row.color === null ? [] : [[row.title, row.color]]))],
      [contexts.names, colorEntries(Object.entries(contexts.colors))]);
      const directory = (rows: [string, ReturnType<typeof personSummary>][]) => rows.sort(([id, a], [other, b]) =>
        a.name.localeCompare(b.name) || id.localeCompare(other))
        .map(([path, person]) => [path, person.name, person.organization ?? null]);
      compare('people', directory(records.flatMap(row => row.kind === 'person' ? [[pathFor.get(row.id)!,
        { name: row.title, ...(row.organization && { organization: row.organization }) }]] : [])),
      directory(people.notes.map(({ path, properties }) => [path, personSummary(path, properties)])));
      const ownerRows = records.flatMap(row => row.kind === 'project' || row.kind === 'area' ? [row] : []);
      for (const row of ownerRows) {
        const source = ownerEvidence.get(row.key);
        if (!source) continue;
        const path = source.target.id;
        compare('roles', (row.roles ?? []).map(role => [pathFor.get(role.person)!, role.role]),
          source.roles.map(({ person, role }) => [person, role]), path);
        if (row.kind === 'project') {
          const current = legacy.projects.projects.find(project => project.id === path);
          compare('areas', pathsFor(row.areaGroups), projectAreas(legacy.areas.areas, current).map(area => area.id), path);
          const linkValues = (links: Conversation[]) => links.map(link =>
            [link.status, link.title, link.url, link.status === 'snoozed' ? link.returnDate : null]);
          compare('correspondence', linkValues(row.conversations), linkValues(source.correspondence!), path);
        }
      }

      for (const area of candidateAreas) {
        const candidatePeople = new Set(ownerRows.filter(row => row.kind === 'area' ? pathFor.get(row.id) === area.id
          : pathsFor(row.areaGroups).includes(area.id)).flatMap(row => (row.roles ?? []).map(role => pathFor.get(role.person)!)));
        const expected = new Set([...ownerEvidence.values()].filter(row => row.target.kind === 'area' ? row.target.id === area.id
          : projectAreas(legacy.areas.areas, legacy.projects.projects.find(p => p.id === row.target.id)).some(a => a.id === area.id))
          .flatMap(row => row.roles.map(role => role.person)));
        compare('people', [...candidatePeople].sort(), [...expected].sort(), area.id);
      }
      return comparisons;
    };

    const firstHistory = readHistoryAreas(0);
    const secondHistory = firstHistory.nextOffset === null ? null : readHistoryAreas(firstHistory.nextOffset);
    const result = stageShadow(store, key, {
      observations, bindings, legacyActions, legacyNext, sharedComparisons, observationFindings: findings,
      visiblePaths: new Set([...notes.keys(), ...[...folders].map(path => path + '/')]),
      legacyReferences: ({ bindings: current, declaredPaths }) => ({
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
      }),
    }, randomUUID, evidenceLimit);
    const manifest = cutoverManifest(scope, result, {
      watchRevision: startRevision, inventoryRevision: digest(inventoryView(first)),
      unmappedNotes: inventoryNotes.filter(note => !paths.has(note.path)).map(note => note.path),
    }, finalDirectory?.fingerprint ?? null);
    const providerPending = initialDirectory && finalDirectory ? initialDirectory.legacyPending || finalDirectory.legacyPending : null;
    return { ...base, ...result, manifest, providerPending, state: 'staged' as const, scan, watch, checked, findings: result.findings.slice(0, 100) };
  } catch (error) {
    if (error instanceof ShadowHold) {
      if (error.evidence) {
        coverage = error.evidence.coverage;
        findings.unshift(...error.evidence.findings);
      }
      if (!findings.some(row => row.reason === error.finding.reason)) findings.push(error.finding);
    } else {
      findings.push({ reason: signal.aborted ? 'cancelled' : error instanceof GtdError ? error.code : 'unavailable' });
    }
    const category = error instanceof ShadowHold ? error.finding.reason
      : signal.aborted ? 'cancelled' : error instanceof GtdError ? error.code : 'unknown';
    return { ...base, state: 'held' as const, scan, watch, stage, category, coverage, checked, findings: findings.slice(0, 100), unresolvedAssignments };
  }
}
