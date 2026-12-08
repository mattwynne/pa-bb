import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { isDeclaredIdentity } from '../application/shadow.ts';
import { contextsFolder } from '../core/contexts.ts';
import { GtdError, type Area } from '../core/model.ts';
import { isPersonNotePath } from '../core/relationships.ts';
import { readThreadReferences } from '../core/thread-references.ts';
import type { RecordKind } from '../domain/shadow.ts';
import type { ShadowScope } from './obsidian-shadow.ts';
import { areaFromNote, areaLookup, noteEvidence, type ObsidianBackend, projectFromNote,
  readVaultInventory, relativeFolder, resolveAreaDeclaration, vaultRpc } from './obsidian.ts';
import { reserveReviewIds } from './shadow-sqlite.ts';

const noteLimit = 1_000;
const evidenceLimit = 2_000_000;
const fields = ['id', 'area', 'aliases'];
const order = (a: string, b: string) => a < b ? -1 : Number(a > b);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort(order).map(key => [key, item[key]])) : item)).digest('hex');
const within = (path: string, folder: string) => path.startsWith(folder + '/');
const metadata = (properties: Record<string, unknown>) =>
  Object.fromEntries(fields.filter(key => Object.hasOwn(properties, key)).map(key => [key, properties[key]]));
const notePath = relativeFolder.refine(path => path.endsWith('.md'));
const hash = noteEvidence.shape.hash;
const moveHint = z.strictObject({
  kind: z.enum(['project', 'area']), oldPath: notePath, operationId: z.uuid(), baselineHash: hash,
});
const aliasKey = (kind: string, path: string) => JSON.stringify([kind, path]);
export const identityReviewInput = z.strictObject({
  areaChoice: z.strictObject({ projectPath: notePath, expectedDeclaration: z.json(), targetAreaPath: notePath }).optional(),
  moves: z.array(moveHint).max(30).default([]),
}).refine(({ moves }) => new Set(moves.map(move => aliasKey(move.kind, move.oldPath))).size === moves.length &&
  new Set(moves.map(move => move.operationId)).size === moves.length);
type Review = z.output<typeof identityReviewInput>;
const receipt = z.object({
  vaultId: z.string(), path: notePath, destination: notePath, operationId: z.uuid(),
  outcome: z.literal('moved_locally_pending_sync'), localExpectedHash: hash.optional(),
  legacy: z.object({ expectedHash: hash.optional() }).optional(),
});

type Row = {
  path: string;
  kind: RecordKind;
  target: 'landing_note' | 'nested_target' | 'folder_only' | 'dependency';
  noteRevision: string | null;
  properties: Record<string, unknown>;
  holds: string[];
};
type Finding = { reason: string; path?: string; threadId?: string; kind?: 'project' | 'area'; id?: string };
type LegacyQueue = { pending: number; unresolved: number };
const canonicalIdentity = (row: Row | undefined): row is Row & { kind: 'project' | 'area' } =>
  !!row && row.target === 'landing_note' && (row.kind === 'project' || row.kind === 'area') &&
  row.noteRevision !== null && !row.holds.length;
class ScanHold extends Error {
  constructor(readonly finding: Finding) { super(finding.reason); }
}
function requireEvidence(condition: unknown, reason: string, path?: string): asserts condition {
  if (!condition) throw new ScanHold({ reason, ...(path && { path }) });
}

export async function previewIdentities(
  sdk: BbPluginApi['sdk'], scope: ShadowScope, backend: ObsidianBackend,
  db: Parameters<typeof reserveReviewIds>[0], review: Review, checkScope: () => Promise<void>,
  checkDirectory: () => Promise<{ fingerprint: string; legacyPending: boolean } | null>,
  readLegacyQueue: () => LegacyQueue,
  readHistory: (offset: number) => { scope: string; areas: Area[]; nextOffset: number | null },
  signal: AbortSignal,
) {
  const { vaultId, root, folder, areasFolder } = scope;
  const roots = [folder, areasFolder, contextsFolder, 'People'].map(name => posix.join(root, name));
  const [projectsRoot, areasRoot, contextsRoot, peopleRoot] = roots;
  const base = { version: 1, authority: 'legacy' as const, replacementEligible: false };
  let stage = 'scope';
  let candidates: number | null = null;
  let directoryFingerprint: string | undefined;
  const checkedNotes = new Set<string>();
  const diagnostics = new Set<string>();
  const noteFailures: Finding[] = [];
  const findings: Finding[] = [];
  const providerPendingObservations: { before: boolean | null; after: boolean | null } = { before: null, after: null };
  const legacyBefore = readLegacyQueue();
  const pendingEvidence = () => {
    const after = readLegacyQueue();
    const providerPending = providerPendingObservations.before === true || providerPendingObservations.after === true;
    const pendingFindings: Finding[] = [];
    if (providerPending) pendingFindings.push({ reason: 'provider_legacy_pending' });
    if (legacyBefore.pending || after.pending) pendingFindings.push({ reason: 'gtd_legacy_pending' });
    if (legacyBefore.unresolved || after.unresolved) pendingFindings.push({ reason: 'gtd_legacy_unresolved' });
    return { pendingFindings, legacy: { before: legacyBefore, after }, providerPending, providerPendingObservations };
  };
  // Conflict-checked hashes pin current note evidence. They do not identify
  // the file that previously occupied the path, even when its bytes match.
  const evidence = async (path: string) => {
    try {
      const { hash, properties } = noteEvidence.parse(await vaultRpc(sdk, 'noteEvidence',
        { vaultId, path, requireUnconflicted: true }, signal));
      return { hash, properties: metadata(properties) };
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof experimental_PluginRpcCallError && error.code === 'conflict'
        ? 'note_conflict' : 'note_evidence_unavailable';
      throw new ScanHold({ reason, path });
    }
  };
  try {
    await checkScope();
    requireEvidence(roots.every((a, i) => roots.every((b, j) => i === j || (a !== b && !within(a, b)))), 'overlapping_roots');
    const directory = await checkDirectory();
    requireEvidence(directory, 'physical_scope_unverified');
    directoryFingerprint = directory.fingerprint;
    providerPendingObservations.before = directory.legacyPending;
    const watch = () => backend.inventoryRevision(signal).catch(() => { signal.throwIfAborted(); return null; });
    const watchRevision = await watch();
    stage = 'inventory';
    const readPartition = async (folders: string[], metadataDepth?: 1) => {
      const view = await readVaultInventory(sdk, { vaultId, root, folders, fields,
        ...(metadataDepth && { metadataFolders: folders, metadataDepth }),
      }, signal);
      requireEvidence(!view.incomplete, 'partial_inventory');
      // Desktop may return the selected logical vault root with each scoped listing.
      requireEvidence(view.notes.every(note => folders.some(dir => within(note.path, dir))) &&
        view.folders.every(path => (root && path === root) || folders.some(dir => path === dir || within(path, dir))),
      'out_of_scope_inventory');
      const paths = [...view.notes.map(note => note.path), ...view.folders];
      requireEvidence(new Set(paths).size === paths.length, 'duplicate_inventory_entry');
      const notes = view.notes.map(note => metadataDepth && !folders.includes(posix.dirname(note.path))
        ? { path: note.path, properties: {}, malformed: false } : { ...note, properties: metadata(note.properties) });
      return { notes, folders: view.folders };
    };
    const readInventory = async () => {
      const catalog = await readPartition([projectsRoot, areasRoot]);
      requireEvidence(catalog.folders.includes(projectsRoot) && catalog.folders.includes(areasRoot), 'partial_inventory');
      const dependencies = await readPartition([peopleRoot, contextsRoot], 1);
      const notes = [...catalog.notes, ...dependencies.notes].sort((a, b) => order(a.path, b.path));
      const rootSentinels = [catalog.folders.includes(root), dependencies.folders.includes(root)];
      const folders = [...catalog.folders, ...dependencies.folders.filter(path => path !== root || !rootSentinels[0])].sort(order);
      requireEvidence(Buffer.byteLength(JSON.stringify([notes, folders])) <= evidenceLimit, 'inventory_limit');
      return { notes, folders, rootSentinels };
    };
    const first = await readInventory();
    const notes = new Map(first.notes.map(note => [note.path, note]));
    const areaNotes = new Set(first.notes.filter(({ path }) => within(path, areasRoot)).map(({ path }) => path));
    const areaFolders = new Set(first.folders.filter(path => within(path, areasRoot)));
    const resolve = areaLookup(root, areasRoot, areaNotes, areaFolders);
    const rows = new Map<string, Row>();
    const add = (path: string, kind: RecordKind, target: Row['target'], holds: string[] = []) => {
      if (!rows.has(path)) rows.set(path, { path, kind, target, noteRevision: null, properties: notes.get(path)?.properties ?? {}, holds });
    };
    for (const { path } of first.notes) {
      if (within(path, projectsRoot)) {
        const project = projectFromNote(projectsRoot, path);
        if (project) add(path, 'project', 'landing_note', project === 'invalid' ? ['invalid_project'] : []);
      } else if (within(path, areasRoot)) {
        const area = areaFromNote(areasRoot, path);
        if (area) add(path, 'area', 'landing_note', area === 'invalid' ? ['invalid_area'] : []);
      } else if (posix.dirname(path) === contextsRoot) {
        add(path, 'context', 'dependency');
      } else if (isPersonNotePath(path, peopleRoot)) {
        add(path, 'person', 'dependency');
      }
    }
    for (const path of areaFolders) {
      if (posix.dirname(path) === areasRoot && !areaNotes.has(path + '.md')) add(path + '/', 'area', 'folder_only');
    }

    const addAreaTarget = (path: string) => {
      if (path.endsWith('/')) add(path, 'area', 'folder_only',
        posix.dirname(path.slice(0, -1)) === areasRoot ? [] : ['nested_target_review']);
      else add(path, 'area', 'nested_target', ['nested_target_review']);
    };
    const declarations = [...rows.values()].filter(row => row.kind === 'project').map(row => {
      const raw = row.properties.area;
      const paths = [...new Set(resolveAreaDeclaration(resolve, raw, row.path))];
      const unassigned = raw === undefined || raw === null || (Array.isArray(raw) && !raw.length);
      const members = unassigned ? [] : (Array.isArray(raw) ? raw : [raw]).slice(0, 8).map(value => {
        const currentPath = resolve(value, row.path) ?? null;
        if (currentPath) addAreaTarget(currentPath);
        return { value, currentPath };
      });
      return { projectPath: row.path, raw, paths, unassigned, members,
        ...(Array.isArray(raw) && raw.length > members.length && { memberLimitExceeded: true }) };
    });

    const readReferences = async () => {
      const { refs, warnings } = await readThreadReferences(sdk, vaultId, signal);
      warnings.forEach(warning => diagnostics.add(warning));
      requireEvidence(!warnings.length, 'partial_thread_references');
      requireEvidence(Buffer.byteLength(JSON.stringify(refs)) <= evidenceLimit, 'reference_limit');
      const threads = refs.sort((a, b) => order(a.threadId, b.threadId) || order(a.kind, b.kind));
      let offset = 0;
      const history = readHistory(offset);
      const areas = [...history.areas];
      let cursor = history.nextOffset;
      while (cursor !== null) {
        requireEvidence(cursor > offset && cursor < 1000, 'partial_history');
        offset = cursor;
        const page = readHistory(offset);
        requireEvidence(page.scope === history.scope, 'history_scope_changed');
        areas.push(...page.areas);
        cursor = page.nextOffset;
      }
      requireEvidence(new Set(areas.map(row => row.id)).size === areas.length, 'history_changed');
      return { threads, history: { scope: history.scope, areas: areas.sort((a, b) => order(a.id, b.id)) } };
    };
    stage = 'references';
    const references = await readReferences();
    for (const { id } of [...references.threads.filter(ref => ref.kind === 'area'), ...references.history.areas]) {
      if (areaNotes.has(id) || (id.endsWith('/') && areaFolders.has(id.slice(0, -1)))) addAreaTarget(id);
    }
    stage = 'inventory';
    candidates = rows.size;
    requireEvidence(candidates <= noteLimit, 'candidate_limit');

    // A portable spelling collision anywhere in a path leaves the affected
    // row ambiguous. The directory fingerprint verifies the vault root.
    const pathKey = (path: string) => path.normalize('NFC').toLowerCase();
    const names = new Set<string>(), collisions = new Set<string>();
    for (const path of [...notes.keys(), ...first.folders]) {
      const key = pathKey(path);
      if (names.has(key)) collisions.add(key);
      names.add(key);
    }
    const physicallyAmbiguous = (path: string) => {
      const parts = path.replace(/\/$/u, '').split('/');
      return parts.some((_, index) => collisions.has(pathKey(parts.slice(0, index + 1).join('/'))));
    };
    const ordered = [...rows.values()].sort((a, b) => order(a.path, b.path));
    const noteRows = ordered.filter(row => row.target !== 'folder_only');
    const scanNotes = async (recheck: boolean) => {
      const failures: Finding[] = [];
      // Obsidian uses a per-vault read path. Limit in-flight reads and retain
      // every explicit refusal in the batch even when other reads succeed.
      for (let i = 0; i < noteRows.length; i += 8) {
        signal.throwIfAborted();
        const errors = await Promise.all(noteRows.slice(i, i + 8).map(async row => {
          const { path } = row;
          try {
            requireEvidence(!notes.get(path)!.malformed, 'malformed_note', path);
            const observed = await evidence(path);
            requireEvidence(isDeepStrictEqual(row.properties, observed.properties), 'inventory_metadata_changed', path);
            requireEvidence(!recheck || row.noteRevision === observed.hash, 'note_changed', path);
            row.noteRevision = observed.hash;
            checkedNotes.add(path);
          } catch (error) {
            if (error instanceof ScanHold) return error.finding;
            throw error;
          }
        }));
        failures.push(...errors.flatMap(error => error ? [error] : []));
      }
      noteFailures.push(...failures);
      return failures.length === 0;
    };
    stage = 'notes';
    requireEvidence(await scanNotes(false), 'note_evidence_incomplete');

    const owners = new Map<string, number>();
    for (const { properties: { id } } of first.notes) {
      if (typeof id === 'string') owners.set(id, (owners.get(id) ?? 0) + 1);
    }
    for (const row of ordered) {
      if (physicallyAmbiguous(row.path)) row.holds.push('physical_path_ambiguous');
      if (row.kind !== 'project' && row.kind !== 'area') continue;
      const id = row.properties.id;
      if (id !== undefined && !isDeclaredIdentity(row.kind, id)) row.holds.push('invalid_declared_identity');
      if (typeof id === 'string' && (owners.get(id) ?? 0) > 1) row.holds.push('duplicate_declared_identity');
      if (row.target === 'folder_only') row.holds.push('folder_binding_unverified');
    }
    const moves = async () => {
      const results = [];
      const destinations = new Map<string, number>();
      for (const hint of [...review.moves].sort((a, b) => order(a.oldPath, b.oldPath) || order(a.kind, b.kind))) {
        const source = hint.kind === 'project' ? projectFromNote(projectsRoot, hint.oldPath) : areaFromNote(areasRoot, hint.oldPath);
        let observed: z.output<typeof receipt> | undefined;
        if (source && source !== 'invalid' && !physicallyAmbiguous(hint.oldPath)) {
          try {
            observed = receipt.safeParse(await vaultRpc(sdk, 'moveReceipt',
              { vaultId, operationId: hint.operationId, includeLocalExpectedHash: true }, signal)).data;
          } catch { signal.throwIfAborted(); }
        }
        const destination = observed && rows.get(observed.destination);
        const receiptHashes = [observed?.legacy?.expectedHash, observed?.localExpectedHash].filter(value => value !== undefined);
        const proven = observed && canonicalIdentity(destination) && observed.vaultId === vaultId && observed.operationId === hint.operationId &&
          observed.path === hint.oldPath && observed.destination !== hint.oldPath && destination.kind === hint.kind &&
          receiptHashes.length > 0 && receiptHashes.every(value => value === hint.baselineHash) &&
          destination.noteRevision === hint.baselineHash;
        const destinationPath = proven ? destination.path : null;
        if (destinationPath) destinations.set(destinationPath, (destinations.get(destinationPath) ?? 0) + 1);
        results.push({ ...hint, destinationPath });
      }
      return results.map(move => {
        if (!move.destinationPath) return { ...move, lineage: 'unknown' as const, hold: 'move_evidence_unverified' };
        if (destinations.get(move.destinationPath)! > 1) {
          return { ...move, conflictingDestinationPath: move.destinationPath, destinationPath: null,
            lineage: 'unknown' as const, hold: 'move_destination_ambiguous' };
        }
        return { ...move, lineage: 'verified_move' as const };
      });
    };
    const historyMoves = await moves();
    for (const move of historyMoves) {
      if (move.lineage === 'unknown') findings.push({ reason: move.hold, path: move.oldPath });
    }

    stage = 'recheck';
    requireEvidence(await scanNotes(true), 'note_evidence_changed');
    requireEvidence(isDeepStrictEqual(await readInventory(), first), 'inventory_changed');
    requireEvidence(isDeepStrictEqual(await readReferences(), references), 'references_changed');
    requireEvidence(isDeepStrictEqual(await moves(), historyMoves), 'move_evidence_changed');
    if (watchRevision !== null) requireEvidence(await watch() === watchRevision, 'inventory_revision_changed');
    const recheckedDirectory = await checkDirectory();
    requireEvidence(recheckedDirectory?.fingerprint === directory.fingerprint, 'physical_scope_changed');
    await checkScope();
    signal.throwIfAborted();
    providerPendingObservations.after = recheckedDirectory.legacyPending;

    stage = 'report';
    const byOldPath = new Map(historyMoves.filter(move => move.destinationPath).map(move => [aliasKey(move.kind, move.oldPath), move]));
    const eligible = ordered.filter(canonicalIdentity);
    const currentIds = new Map(eligible.flatMap(row => typeof row.properties.id === 'string' ? [[row.properties.id, row] as const] : []));
    const assignments = declarations.map(({ unassigned, members, ...assignment }) => {
      const observations = members.map(member => {
        const current = member.currentPath && rows.get(member.currentPath);
        if (current) return { ...member, ...(current.holds.length > 0 && { holds: current.holds }) };
        if (isDeclaredIdentity('area', member.value)) {
          const declared = currentIds.get(member.value);
          if (declared) return { ...member, currentPath: declared.path, observedStableId: member.value };
          if (owners.has(member.value)) return { ...member, holds: ['declared_identity_unverified'] };
        }
        return member;
      });
      const state = unassigned ? 'unassigned' :
        observations.length > 0 && !assignment.memberLimitExceeded && observations.every(member => member.currentPath) ? 'resolved' :
          observations.some(member => member.currentPath) ? 'partial' : 'unresolved';
      if (state === 'partial' || state === 'unresolved') findings.push({ reason: 'unresolved_area_assignment', path: assignment.projectPath });
      if (observations.some(member => 'holds' in member)) findings.push({ reason: 'held_area_assignment', path: assignment.projectPath });
      return { ...assignment, state, members: observations };
    });

    const reviewAreaChoice = (choice: NonNullable<Review['areaChoice']>) => {
      const project = rows.get(choice.projectPath);
      const target = rows.get(choice.targetAreaPath);
      if (canonicalIdentity(project) && project.kind === 'project' &&
          isDeepStrictEqual(project.properties.area, choice.expectedDeclaration)) {
        if (canonicalIdentity(target) && target.kind === 'area') return { ...choice, outcome: 'preview_only' as const };
        if (areaNotes.has(choice.targetAreaPath) && areaFromNote(areasRoot, choice.targetAreaPath) === null) {
          findings.push({ reason: 'area_choice_nested_target', path: choice.projectPath });
          return { ...choice, outcome: 'held_nested_target' as const };
        }
      }
      findings.push({ reason: 'area_choice_refused', path: choice.projectPath });
      return { ...choice, outcome: 'refused_stale_or_unverified' as const };
    };
    const areaChoice = review.areaChoice && reviewAreaChoice(review.areaChoice);

    const reference = (kind: 'project' | 'area', id: string) => {
      const atPath = rows.get(id);
      const declared = currentIds.get(id);
      const current = atPath?.kind === kind ? atPath : declared?.kind === kind ? declared : null;
      const supportPath = kind === 'project' && within(id, projectsRoot) && notes.has(id) ? id : null;
      const holds = current?.holds ?? (supportPath ? ['unsupported_project_target'] :
        isDeclaredIdentity(kind, id) && owners.has(id) ? ['declared_identity_unverified'] : []);
      const historical = byOldPath.get(aliasKey(kind, id));
      return { currentPath: current?.path ?? supportPath, ...(holds.length > 0 && { holds }),
        observedStableId: declared?.kind === kind ? id : null,
        historicalMapping: historical ?? null, lineage: historical ? 'verified_move' : 'unknown' };
    };
    const referenceFinding = (source: 'thread' | 'history', ref: ReturnType<typeof reference>) => {
      if (ref.holds?.length) return `held_${source}_reference`;
      if (!ref.currentPath && !ref.historicalMapping) return `unresolved_${source}_reference`;
    };
    const threads = references.threads.map(ref => {
      const evidence = reference(ref.kind, ref.id);
      const reason = referenceFinding('thread', evidence);
      if (reason) findings.push({ reason, threadId: ref.threadId, kind: ref.kind, id: ref.id });
      return { ...ref, ...evidence };
    });
    const areas = references.history.areas.map(area => {
      const evidence = reference('area', area.id);
      const reason = referenceFinding('history', evidence);
      if (reason) findings.push({ reason, kind: 'area', id: area.id });
      return { ...area, ...evidence };
    });
    const inventory = { coverage: 'complete_visible' as const, dependencyMetadataDepth: 1, revision: digest(first), watchRevision, noteCount: first.notes.length,
      folderCount: first.folders.length, unmappedNotePaths: first.notes.filter(note => !rows.has(note.path)).map(note => note.path) };
    const { pendingFindings, ...pending } = pendingEvidence();
    const report = {
      ...base, state: 'reviewed' as const, scope, inventory, directoryFingerprint: directory.fingerprint, ...pending,
      checked: checkedNotes.size, findings: [...findings, ...pendingFindings], assignments, areaChoice, historicalMoves: historyMoves,
      references: {
        bookmarks: 'actual_bookmarks_unavailable',
        threads, history: { scope: references.history.scope, areas },
      },
    };
    const reservations = eligible.filter(row => row.properties.id === undefined)
      .map(row => ({ kind: row.kind, key: digest([row.path, row.noteRevision]) }));
    requireEvidence(Buffer.byteLength(JSON.stringify([report, ordered])) + reservations.length * 128 <= evidenceLimit, 'report_limit');
    const reserved = reserveReviewIds(db, digest(['identity-preview', scope, roots, directory.fingerprint]), reservations);
    let reservation = 0;
    const reviewedRows = ordered.map(row => {
      const { properties: { id: declaredId, aliases }, ...evidence } = row;
      const observedStableId = typeof declaredId === 'string' && currentIds.get(declaredId) === row ? declaredId : null;
      const candidate = canonicalIdentity(row) && declaredId === undefined ? reserved[reservation++] : null;
      const holds = candidate && owners.has(candidate) ? [...row.holds, 'reserved_id_already_declared'] : row.holds;
      return { ...evidence, holds, aliases, declaredId, observedStableId, reservedId: holds.length ? null : candidate,
        identity: holds.length ? 'held' : observedStableId ? 'observed' : candidate ? 'reserved' : 'provisional' };
    });
    const manifest = { ...report, rows: reviewedRows,
      identityCandidates: reviewedRows.filter(row => row.identity === 'observed' || row.identity === 'reserved').length };
    return { ...manifest, revision: digest(manifest) };
  } catch (error) {
    const finding = error instanceof ScanHold ? error.finding : {
      reason: signal.aborted ? 'cancelled' : error instanceof GtdError ? error.code : 'unavailable',
    };
    let noteFindings: Finding[] = [];
    // Reauthorize the checked scope before returning exact paths in a hold.
    if (finding.reason === 'note_evidence_changed' || finding.reason === 'note_evidence_incomplete') {
      try {
        if ((await checkDirectory())?.fingerprint === directoryFingerprint) {
          await checkScope();
          noteFindings = noteFailures;
        }
      } catch { /* Keep only the aggregate failure when scope cannot be proven. */ }
    }
    const { pendingFindings, ...pending } = pendingEvidence();
    return { ...base, state: 'held' as const, stage, category: finding.reason, checked: checkedNotes.size, candidates, ...pending,
      findings: [{ reason: finding.reason }, ...noteFindings, ...[...diagnostics].sort(order).map(reason => ({ reason })), ...pendingFindings],
      ...(finding.reason === 'candidate_limit' && { limit: noteLimit }) };
  }
}
