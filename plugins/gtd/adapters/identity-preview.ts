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
type Finding = { reason: string; path?: string };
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
  const findings: Finding[] = [];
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
    const watch = () => backend.inventoryRevision(signal).catch(() => { signal.throwIfAborted(); return null; });
    const watchRevision = await watch();
    stage = 'inventory';
    const readInventory = async () => {
      const view = await readVaultInventory(sdk, { vaultId, root, folders: roots, fields }, signal);
      requireEvidence(!view.incomplete && view.folders.includes(projectsRoot) && view.folders.includes(areasRoot), 'partial_inventory');
      const notes = view.notes.map(note => ({ ...note, properties: metadata(note.properties) })).sort((a, b) => order(a.path, b.path));
      const folders = view.folders.sort(order);
      requireEvidence(notes.every(note => roots.some(dir => within(note.path, dir))) &&
        folders.every(path => roots.some(dir => path === dir || within(path, dir))), 'out_of_scope_inventory');
      requireEvidence(new Set(notes.map(note => note.path)).size === notes.length &&
        new Set(folders).size === folders.length, 'duplicate_inventory_entry');
      requireEvidence(Buffer.byteLength(JSON.stringify([notes, folders])) <= evidenceLimit, 'inventory_limit');
      return { notes, folders };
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

    const choice = review.areaChoice;
    const choiceProject = choice && rows.get(choice.projectPath);
    const choiceMatches = !!choice && choiceProject?.kind === 'project' &&
      isDeepStrictEqual(choiceProject.properties.area, choice.expectedDeclaration) && areaNotes.has(choice.targetAreaPath);
    const assignments = [...rows.values()].filter(row => row.kind === 'project').map(row => {
      const raw = row.properties.area;
      const paths = [...new Set(resolveAreaDeclaration(resolve, raw, row.path))];
      const unassigned = raw === undefined || raw === null || (Array.isArray(raw) && !raw.length);
      const members = unassigned ? [] : (Array.isArray(raw) ? raw : [raw]).slice(0, 8).map(value => {
        const currentPath = resolve(value, row.path) ?? null;
        if (currentPath) add(currentPath, 'area', currentPath.endsWith('/') ? 'folder_only' : 'nested_target');
        return { value, currentPath };
      });
      const state = paths.length ? 'resolved' : unassigned ? 'unassigned'
        : members.some(member => member.currentPath) ? 'partial' : 'unresolved';
      if (state === 'partial' || state === 'unresolved') findings.push({ reason: 'unresolved_area_assignment', path: row.path });
      return { projectPath: row.path, raw, paths, state, members,
        ...(Array.isArray(raw) && raw.length > members.length && { memberLimitExceeded: true }) };
    });
    if (choiceMatches) add(choice.targetAreaPath, 'area', 'nested_target');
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
      findings.push(...failures);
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
    const target = choiceMatches ? rows.get(choice.targetAreaPath) : undefined;
    const areaChoice = choice && { ...choice, outcome: target && !target.holds.length && !choiceProject!.holds.length
      ? 'preview_only' as const : 'refused_stale_or_unverified' as const };
    if (areaChoice?.outcome === 'refused_stale_or_unverified') findings.push({ reason: 'area_choice_refused', path: choice?.projectPath });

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
    const moves = async () => {
      const results = [];
      for (const hint of [...review.moves].sort((a, b) => order(a.oldPath, b.oldPath) || order(a.kind, b.kind))) {
        let observed: z.output<typeof receipt> | undefined;
        const oldProject = hint.kind === 'project' && within(hint.oldPath, projectsRoot) && projectFromNote(projectsRoot, hint.oldPath);
        const inScope = hint.kind === 'project' ? oldProject && oldProject !== 'invalid' : within(hint.oldPath, areasRoot);
        if (inScope) {
          try {
            observed = receipt.safeParse(await vaultRpc(sdk, 'moveReceipt',
              { vaultId, operationId: hint.operationId, includeLocalExpectedHash: true }, signal)).data;
          } catch { signal.throwIfAborted(); }
        }
        const destination = observed && rows.get(observed.destination);
        const proven = observed && destination && observed.vaultId === vaultId && observed.operationId === hint.operationId &&
          observed.path === hint.oldPath && observed.destination !== hint.oldPath && destination.kind === hint.kind &&
          !destination.holds.length && !physicallyAmbiguous(hint.oldPath) &&
          (observed.legacy?.expectedHash ?? observed.localExpectedHash) === hint.baselineHash &&
          destination.noteRevision === hint.baselineHash;
        results.push({ ...hint, destinationPath: proven ? destination.path : null, lineage: proven ? 'verified_move' : 'unknown' });
      }
      return results;
    };
    const historyMoves = await moves();
    for (const move of historyMoves) {
      if (!move.destinationPath) findings.push({ reason: 'move_evidence_unverified', path: move.oldPath });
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

    stage = 'report';
    const byOldPath = new Map(historyMoves.filter(move => move.destinationPath).map(move => [aliasKey(move.kind, move.oldPath), move]));
    const currentIds = new Set(ordered.filter(row => !row.holds.length && (row.kind === 'project' || row.kind === 'area'))
      .flatMap(row => typeof row.properties.id === 'string' ? [row.properties.id] : []));
    const reference = (kind: 'project' | 'area', id: string) => {
      const current = rows.get(id);
      const historical = byOldPath.get(aliasKey(kind, id));
      return { currentPath: current?.kind === kind ? current.path : null,
        observedStableId: currentIds.has(id) && id.startsWith(kind) ? id : null,
        historicalMapping: historical ?? null, lineage: historical ? 'verified_move' : 'unknown' };
    };
    const inventory = { coverage: 'complete_visible' as const, revision: digest(first), watchRevision, noteCount: first.notes.length,
      folderCount: first.folders.length, unmappedNotePaths: first.notes.filter(note => !rows.has(note.path)).map(note => note.path) };
    const report = {
      ...base, state: 'reviewed' as const, scope, inventory, directoryFingerprint: directory.fingerprint,
      providerPending: directory.legacyPending || recheckedDirectory.legacyPending, checked: checkedNotes.size,
      findings, assignments, areaChoice, historicalMoves: historyMoves,
      references: {
        bookmarks: 'actual_bookmarks_unavailable',
        threads: references.threads.map(ref => ({ ...ref, ...reference(ref.kind, ref.id) })),
        history: { scope: references.history.scope,
          areas: references.history.areas.map(area => ({ ...area, ...reference('area', area.id) })) },
      },
    };
    const reservations = ordered.flatMap(row => !row.holds.length && row.properties.id === undefined &&
      (row.kind === 'project' || row.kind === 'area') ? [{ kind: row.kind, key: digest([row.path, row.noteRevision]) }] : []);
    requireEvidence(Buffer.byteLength(JSON.stringify([report, ordered])) + reservations.length * 128 <= evidenceLimit, 'report_limit');
    const reserved = reserveReviewIds(db, digest(['identity-preview', scope, roots, directory.fingerprint]), reservations);
    let reservation = 0;
    const manifest = { ...report, rows: ordered.map(({ properties, ...row }) => {
      const declaredId = properties.id;
      const observedStableId = !row.holds.length && typeof declaredId === 'string' && currentIds.has(declaredId) &&
        (row.kind === 'project' || row.kind === 'area') ? declaredId : null;
      const candidate = !row.holds.length && (row.kind === 'project' || row.kind === 'area') &&
        declaredId === undefined ? reserved[reservation++] : null;
      if (candidate && currentIds.has(candidate)) row.holds.push('reserved_id_already_declared');
      return { ...row, aliases: properties.aliases, declaredId, observedStableId,
        reservedId: row.holds.length ? null : candidate,
        identity: row.holds.length ? 'held' : observedStableId ? 'observed' : candidate ? 'reserved' : 'provisional' };
    }) };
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
          noteFindings = findings.filter(row => row.reason !== 'unresolved_area_assignment' && row.reason !== 'area_choice_refused');
        }
      } catch { /* Keep only the aggregate failure when scope cannot be proven. */ }
    }
    return { ...base, state: 'held' as const, stage, category: finding.reason, checked: checkedNotes.size, candidates,
      findings: [{ reason: finding.reason }, ...noteFindings, ...[...diagnostics].sort(order).map(reason => ({ reason }))],
      ...(finding.reason === 'candidate_limit' && { limit: noteLimit }) };
  }
}
