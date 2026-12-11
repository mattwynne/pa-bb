import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import { actionEffectOutcome, checkedSaveOutcome, hasActionProjection, type ActionEffect } from '../application/action-delivery.ts';
import { sectionSaveResult } from '../contract.ts';
import { actionItemSource, changeActions, listActions, openActions, type ActionChange, type ActionTarget } from '../core/actions.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { deferDate, GtdError, projectAreaIds, type AreaSnapshot, type ProjectSnapshot } from '../core/model.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { sameValues, type ActionValues, type BoundAction } from '../domain/action.ts';
import type { ProjectState } from '../application/projects.ts';
import { sqliteProductionActionStore } from './action-sqlite.ts';
import { bindingId, productionActionRegistry, sameIdentity, projectIdKey, type Attempt, type Binding, type HoldReason, type Registry } from './project-action-registry.ts';
import { pathKey } from '../core/path-key.ts';
import { areaFromNote, noteConflict, noteEvidence, rpcDeclined, projectFromNote, projectPlace, readVaultInventory, relativeFolder, vaultIdSchema, vaultRpc } from './obsidian.ts';
import type { CatalogScope, ImportedProject, MoveHistory, SqliteProjects } from './project-sqlite.ts';
import type { ImportedArea, SqliteAreas } from './area-sqlite.ts';
import type { AreaState } from '../application/areas.ts';
import { ProjectionHold } from './project-obsidian.ts';
import { normalizedTodo, observeTodo, plainTodo, renderTodo, TodoSectionError, todoNewline } from './todo-section.ts';

const hash = noteEvidence.shape.hash;
const declaredAreaId = /^area[-_][a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const isDeclaredAreaId = (value: unknown): value is string => typeof value === 'string' && declaredAreaId.test(value);
const stableProjectId = z.string().refine(id => id.startsWith('project-') && z.uuid().safeParse(id.slice(8)).success);
const pathInput = z.object({ vaultId: vaultIdSchema, path: relativeFolder, destination: relativeFolder.optional() });
const scopeEvidence = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('granted'), fingerprint: hash }), z.strictObject({ state: z.literal('denied') }),
]);
const noteSnapshot = noteEvidence.extend({ section: z.string().max(16000), sectionMissing: z.literal(true).optional(),
  sectionNewline: z.enum(['\n', '\r\n']).optional(),
}).refine(note => !note.sectionMissing || note.section === '' && note.sectionNewline !== undefined);
const receiptEvidence = z.strictObject({ outcome: noteEvidence.shape.receipt.unwrap(), hash, previousHash: hash.nullable() });
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
type Selection = { vaultId: string; projectsFolder: string; areasFolder: string };
class Hold extends Error { constructor(readonly reason: HoldReason) { super(reason); } }
/** The note changed between the minute's look and GTD's read of it: left, with no hold, for the next look. */
class Later extends Error { constructor(readonly generation: string) { super('later'); } }
type Request = { id: string; generation: string; fingerprint: string; state: 'pending' | 'applied' | 'unchanged' | 'needs_attention' | 'local';
  action_id: string; effect: string; save_id: string | null };
type Status = 'todo' | 'in_progress' | 'done';
type Change = ActionChange | { operation: 'editById'; actionId: string; status: Status }
  | { operation: 'editByText'; text: string; status: Status }
  | { operation: 'undoCompletion'; line: number; sectionVersion: string; previousStatus?: 'todo' | 'in_progress' };
type Direct = Exclude<ActionCommand, { kind: 'reconcile' }>;
type LegacyEvidence = { held: boolean; revision: string };
type Selected = Pick<Binding, 'source' | 'root' | 'projectsFolder' | 'areasFolder'>;
type OwnerKind = ActionTarget['kind'];
const ownerKind = (binding: Binding): OwnerKind => binding.kind ?? 'project';
type Review = { binding: Binding; note: z.infer<typeof noteSnapshot>; values: ActionValues[];
  legacyRevision: string; identityRevision: string };
export const ownershipBatchLimit = 16;
/** How many owner notes' versions the minute's check compares at most; a longer check continues the next minute (Plan 061). */
export const sweepLimit = 200;
/** Obsidian's count of changes under the Projects and Areas folders, kept by its desktop watch; null when it cannot say. */
const folderCounter = z.string().regex(/^[a-f0-9-]{36}:\d{1,16}$/).nullable();
/** Minutes without a counter before GTD says, once, that it is unavailable. */
const counterPatience = 3;
/** How long the folder counter, and each minute's check, may take before GTD moves on. */
const counterTime = 5_000;
const sweepTime = 10_000;
/** How long a changed TODO section must stay the same, across two looks, before the minute's look takes it in. */
const settleTime = 45_000;
/** How many owners' notes the minute writes GTD's own Action changes to ahead of the rotation (Plan 062). */
export const ownWriteLimit = 8;
/** Holds that do not stop GTD writing its own change at the next look: a note that changed while GTD wrote it, or no answer. */
const retriedHolds = new Set<HoldReason>(['observation', 'unavailable']);
const inventoryLimit = 2000;
const inventoryMaxAge = 5 * 60_000;
const scopeOf = ({ source, root, projectsFolder, areasFolder }: Selected) => ({ source, root, projectsFolder, areasFolder });
const readMethods = new Set(['vaultLocations', 'vaultInventory', 'inventoryRevision', 'readNoteSection', 'readSectionTask',
  'noteEvidence', 'noteSaveReceipt', 'gtdVaultStatus', 'moveReceipt',
  'readPerson', 'listChildren', 'vaultDirectoryEvidence', 'gtdOwnershipScope']);
const propertyWriter = z.object({ expectedHash: hash, operationId: z.uuid(),
  set: z.strictObject({ area: z.unknown().optional() }).optional(), remove: z.array(z.literal('area')).optional() });
const deferDateWriter = z.object({ expectedHash: hash, operationId: z.uuid() }).and(z.union([
  z.object({ set: z.strictObject({ 'defer-until': z.iso.date() }), remove: z.never().optional() }),
  z.object({ remove: z.tuple([z.literal('defer-until')]), set: z.never().optional() }),
]));
const writes = new Set(['applyNoteChange', 'writeNoteSection', 'createNote', 'writeProperties', 'movePath',
  'savePersonAvatar', 'savePersonBio', 'replayLocalMutation']);
const overlap = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function touches(ownerPath: string, path: string) {
  return [ownerPath, ownerPath.slice(0, -3)].some(value => overlap(pathKey(value), pathKey(path)));
}
function reason(error: unknown): HoldReason {
  if (error instanceof Hold) return error.reason;
  if (error instanceof TodoSectionError) return error.reason === 'gtd_fault' ? 'gtd_fault' : 'section';
  return noteConflict(error) ? 'conflict' : 'unavailable';
}
function tryRender(base: Registry['baseline'], items: BoundAction[]) {
  try { return renderTodo(base, items); } catch { return plainTodo(items, base.newline); }
}
function bindingOf(row: Registry): Binding {
  const { source, root, projectsFolder, areasFolder, path, fingerprint } = row;
  const target = { source, root, projectsFolder, areasFolder, path };
  return row.kind === 'area' ? { ...target, kind: 'area', areaId: row.areaId, fingerprint }
    : { ...target, projectId: row.projectId, fingerprint };
}

/** Taking in an Area or defer date typed into a Project note (Plan 058), which the scheduled look drives. */
export type NoteEditLook = {
  look(owner: { projectId: string; generation: string; source: string; root: string; path: string }, properties: Record<string, unknown>,
    signal: AbortSignal): Promise<void>;
  urgent(notes: { path: string; properties: Record<string, unknown> }[], limit: number,
    place: (path: string) => ReturnType<typeof projectPlace>): string[];
  passed(): void;
};

export function projectActionOwnership(bb: BbPluginApi, select: () => Promise<Selection>,
  legacyEvidence: (binding: Binding) => LegacyEvidence,
  dispatch: <T>(run: () => Promise<T>) => Promise<T>,
  catalog?: SqliteProjects, areas?: SqliteAreas,
  listed?: (kind: OwnerKind, copy: { source: string; folder: string; items: string[] }) => void, noteEdits?: NoteEditLook,
  now: () => number = Date.now) {
  const db = bb.storage.database();
  const registry = productionActionRegistry(db);
  const { put } = registry;
  db.exec(`CREATE TABLE IF NOT EXISTS gtd_production_requests (
    id TEXT PRIMARY KEY, generation TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
    action_id TEXT NOT NULL, effect TEXT NOT NULL, save_id TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS gtd_production_pending ON gtd_production_requests(generation) WHERE state = 'pending';`);
  const actions = actionApplication(sqliteProductionActionStore(db), randomUUID);
  const find = (id: string) => db.prepare<[string], Request>('SELECT * FROM gtd_production_requests WHERE id = ?').get(id);
  const pending = (generation: string) => db.prepare<[string], Request>(
    "SELECT * FROM gtd_production_requests WHERE generation = ? AND state = 'pending'").get(generation);
  const settle = (id: string, outcome: Request['state']) => db.prepare(
    "UPDATE gtd_production_requests SET state = ? WHERE id = ? AND state = 'pending'").run(outcome, id);
  const tails = new Map<string, Promise<unknown>>();
  const enteredWrites = new Set<{ source: string; path: string; destination?: string }>();
  const identityHeldAt = new Map<string, number>();
  const lastInventory = new Map<OwnerKind, { key: string; checkedAt: number; evidence: Inventory }>();
  function serial<T>(generation: string, run: () => Promise<T>) {
    const task = (tails.get(generation) ?? Promise.resolve()).then(run);
    const tail = task.catch(() => {});
    tails.set(generation, tail);
    return task.finally(() => { if (tails.get(generation) === tail) tails.delete(generation); });
  }
  /** A Project or Area in GTD's catalog. Its Action list is GTD's, and its TODO section follows it. */
  const ownsProject = (row: Registry) => catalog?.imported(row.generation) === true || areas?.owns(row.generation) === true;
  const owner = (row: Registry) => ({ kind: ownerKind(row), id: row.generation });
  const current = (row: Registry): BoundAction[] => actions.queries.list(owner(row))
    .map(({ id, title, status, contexts }) => ({ id, title, status, contexts }));
  const activePath = ({ source, id }: Pick<ActionTarget, 'source' | 'id'>) => registry.activePath(source, pathKey(id));
  const moveFence = (source: string, path: string, ownPlan?: string) =>
    registry.activeBindings(source).some(row => row.move_destination && row.move_plan !== ownPlan &&
      (touches(row.path, path) || touches(row.move_destination, path)));
  const activeTarget = (target: ActionTarget) => {
    const row = activePath(target);
    return row?.path === target.id && target.kind === ownerKind(row) && !row.move ? row : undefined;
  };
  const rpc = (method: string, input: Parameters<typeof vaultRpc>[2], signal: AbortSignal) => vaultRpc(bb.sdk, method, input, signal);
  async function selection() {
    const { vaultId, projectsFolder, areasFolder } = await select();
    const [source, ...parts] = vaultId.split('/');
    const root = parts.join('/');
    if (!vaultIdSchema.safeParse(source).success || vaultId === '__none__' || root && !relativeFolder.safeParse(root).success ||
        !relativeFolder.safeParse(projectsFolder).success || !relativeFolder.safeParse(areasFolder).success) throw new Hold('scope');
    return { source, root, projectsFolder, areasFolder };
  }
  async function scope(binding: Binding) {
    if (digest(await selection()) !== digest(scopeOf(binding))) throw new Hold('scope');
  }
  type ScopeAccess = string | null | undefined;
  const accessChecks = new Map<string, Promise<ScopeAccess>>();
  let lastAccess: { key: string; checkedAt: number; state: ScopeAccess } | undefined;
  function refreshAccess({ source, root }: Pick<Binding, 'source' | 'root'>, fresh: boolean) {
    const key = JSON.stringify([source, root]);
    const running = accessChecks.get(key);
    if (running) return running;
    if (!fresh && lastAccess?.key === key && performance.now() - lastAccess.checkedAt < 5000)
      return Promise.resolve(lastAccess.state);
    const check = rpc('gtdOwnershipScope', { vaultId: source, root }, AbortSignal.timeout(5000)).then(raw => {
      const parsed = scopeEvidence.safeParse(raw);
      if (!parsed.success) return undefined;
      const grant = parsed.data;
      const fingerprint = grant.state === 'denied' ? null : grant.fingerprint;
      const previous = registry.scopeAccess(source, root);
      registry.recordScopeAccess(source, root, fingerprint);
      if (previous?.fingerprint !== fingerprint && (fingerprint === null || previous?.fingerprint))
        bb.log.warn('GTD ownership stage=access outcome=changed reason=scope');
      return fingerprint;
    }, () => undefined).then(state => {
      lastAccess = { key, state, checkedAt: performance.now() };
      return state;
    }).finally(() => accessChecks.delete(key));
    accessChecks.set(key, check);
    return check;
  }
  function assertAccess(binding: Binding) {
    if (registry.scopeAccess(binding.source, binding.root)?.fingerprint !== binding.fingerprint) throw new Hold('scope');
  }
  function requireGrant(binding: Binding, access: ScopeAccess) {
    if (access === undefined) {
      if (registry.scopeAccess(binding.source, binding.root)) assertAccess(binding);
      throw new Hold('unavailable');
    }
    if (access !== binding.fingerprint) throw new Hold('scope');
    assertAccess(binding);
  }
  async function directory(binding: Binding, signal: AbortSignal) {
    signal.throwIfAborted();
    const access = await refreshAccess(binding, true);
    signal.throwIfAborted();
    requireGrant(binding, access);
  }
  const noteInput = ({ source, path }: Pick<Binding, 'source' | 'path'>) =>
    ({ vaultId: source, path, requireUnconflicted: true, reportMissing: true });
  async function snapshot(binding: Pick<Binding, 'source' | 'path'>, signal: AbortSignal) {
    const input = { ...noteInput(binding), requiredSection: 'TODO' };
    const evidence = await rpc('noteEvidence', { ...input, allowMissingSection: true }, signal).catch(error => {
      // Older Obsidian rejects the opt-in field. Its strict requiredSection
      // proof still works for existing headings.
      if (!(error instanceof experimental_PluginRpcCallError) || error.code !== 'invalid_input') throw error;
      return rpc('noteEvidence', input, signal);
    });
    if (evidence === null) throw new Hold('binding');
    return noteSnapshot.parse(evidence);
  }
  async function checkedNote<T extends { properties: Record<string, unknown> }>(
    binding: Registry, signal: AbortSignal, read: () => Promise<T>) {
    await scope(binding);
    await directory(binding, signal);
    const note = await read();
    if (!sameIdentity(binding, note.properties)) throw new Hold('binding');
    await scope(binding);
    return note;
  }
  const checkedSnapshot = (binding: Registry, signal: AbortSignal) =>
    checkedNote(binding, signal, () => snapshot(binding, signal));
  async function readIdentity(binding: Binding, signal: AbortSignal) {
    const evidence = await rpc('noteEvidence', noteInput(binding), signal);
    if (evidence === null) throw new Hold('binding');
    const note = noteEvidence.parse(evidence);
    if (!sameIdentity(binding, note.properties)) throw new Hold('binding');
    return note;
  }
  const checkedIdentity = (binding: Registry, signal: AbortSignal) =>
    checkedNote(binding, signal, () => readIdentity(binding, signal));
  async function verifyNext(binding: Binding, note: z.infer<typeof noteSnapshot>, signal: AbortSignal) {
    const { text } = z.object({ text: z.string().max(16000).nullable() }).parse(await rpc('readSectionTask',
      { vaultId: binding.source, path: binding.path, heading: 'TODO' }, signal));
    // The provider reads the first open item for a section. Area browsing
    // applies its existing rule for which items count as Next Actions.
    if ((openActions(note.section, 'project').find(row => row.next)?.text ?? null) !== text) throw new Hold('first_task');
  }
  async function inventory(selected: Selected, signal: AbortSignal, kind: OwnerKind = 'project', fields = ['id']) {
    const projectRoot = posix.join(selected.root, selected.projectsFolder);
    const folder = kind === 'area' ? posix.join(selected.root, selected.areasFolder) : projectRoot;
    const value = await readVaultInventory(bb.sdk, { vaultId: selected.source, root: selected.root,
      folders: [folder], metadataFolders: [folder], metadataDepth: kind === 'area' ? 16 : 2, fields }, signal);
    if (value.incomplete || value.notes.length > inventoryLimit || value.folders.length > inventoryLimit ||
        !value.folders.includes(folder)) throw new Hold('inventory');
    const paths = new Map<string, typeof value.notes>();
    const identities = new Map<string, typeof value.notes>();
    // Where a Project note sits: a status folder, or a folder of the owner's own once GTD takes in moved notes (Plan 060).
    const keys = new Set(value.notes.map(note => pathKey(note.path)));
    const place = (path: string) => noteEdits ? projectPlace(folder, path, keys) : null;
    for (const entry of value.notes) {
      if (kind === 'project' && projectFromNote(folder, entry.path) === null &&
        (place(entry.path) !== 'own' || !stableProjectId.safeParse(entry.properties.id).success)) continue;
      const key = pathKey(entry.path);
      paths.set(key, [...paths.get(key) ?? [], entry]);
      const id = entry.properties.id;
      if (typeof id !== 'string') continue;
      const identity = projectIdKey(id);
      identities.set(identity, [...identities.get(identity) ?? [], entry]);
    }
    const folders = new Map<string, string[]>();
    for (const path of value.folders) {
      const key = pathKey(path);
      folders.set(key, [...folders.get(key) ?? [], path]);
    }
    return { kind, paths, identities, folders, folder, projectRoot, notes: value.notes, place };
  }
  type Inventory = Awaited<ReturnType<typeof inventory>>;
  function identity(evidence: Inventory, path: string, expectedId?: string, undeclared = false) {
    const rows = evidence.paths.get(pathKey(path));
    const note = rows?.[0];
    const id = note?.properties.id;
    const valid = evidence.kind === 'area' ? isDeclaredAreaId(id) : stableProjectId.safeParse(id).success;
    if (rows?.length !== 1 || note?.path !== path || note.malformed) throw new Hold('binding');
    if (undeclared ? id !== undefined : typeof id !== 'string' || !valid || expectedId !== undefined && id !== expectedId ||
        evidence.identities.get(projectIdKey(id))?.length !== 1) throw new Hold('binding');
    const companion = path.slice(0, -3);
    // One folder beside the note is its folder, in any letter case: the owner may rename it so (Plan 059).
    const companions = evidence.folders.get(pathKey(companion));
    if (companions && companions.length !== 1 || evidence.folders.has(pathKey(path))) throw new Hold('binding');
    // An undeclared Area note has no id; its binding supplies the Area ID.
    return { id: id as string, revision: digest([path, id, companions ?? []]) };
  }
  const guardEvidence = z.object({ fingerprint: hash, pending: z.boolean() });
  const areaGuardEvidence = guardEvidence.extend({ areaIdentityExclusions: z.literal(true) });
  const guard = async ({ source, root, path }: Pick<Binding, 'source' | 'root' | 'path'>, signal: AbortSignal, kind: OwnerKind = 'project') => {
    const input = { vaultId: source, root, path };
    return kind === 'area'
      ? areaGuardEvidence.parse(await rpc('gtdOwnershipEvidence', { ...input, requireAreaIdentityExclusions: true }, signal))
      : guardEvidence.parse(await rpc('gtdOwnershipEvidence', input, signal));
  };
  async function inspect(selected: Selected, evidence: Inventory, path: string, signal: AbortSignal): Promise<Review> {
    const project = projectFromNote(evidence.projectRoot, path);
    const projectLanding = !!project && project !== 'invalid';
    const area = evidence.kind === 'area' && areaFromNote(evidence.folder, path);
    const eligible = evidence.kind === 'area' ? !!area && area !== 'invalid' && !projectLanding
      : projectLanding || evidence.place(path) === 'own';
    if (!eligible || path !== path.normalize('NFC')) throw new Hold('binding');
    const { id, revision: identityRevision } = identity(evidence, path);
    const target = { ...selected, path };
    const first = await guard(target, signal, evidence.kind);
    if (first.pending) throw new Hold('legacy_pending');
    const binding: Binding = evidence.kind === 'area'
      ? { ...target, kind: 'area', areaId: id, fingerprint: first.fingerprint }
      : { ...target, projectId: id, fingerprint: first.fingerprint };
    const legacy = legacyEvidence(binding);
    if (legacy.held) throw new Hold('legacy_pending');
    const note = await snapshot(binding, signal);
    if (note.properties.id !== id) throw new Hold('binding');
    const values = observeTodo(note.section, note.sectionNewline).map(row => row.value);
    return { binding, note, values, legacyRevision: legacy.revision, identityRevision };
  }
  function view(row: Registry) {
    const items = current(row);
    // Where GTD cannot place its actions in the note's text, the page lists them as GTD would write them anew.
    const text = !hasActionProjection(items, row.baseline.actions) ? row.baseline.text : tryRender(row.baseline, items);
    return { text, hash: digest([row.generation, row.kind === 'area' || ownsProject(row) ? text : row.baseline.hash, items]) };
  }
  /** The owners whose actions GTD has still to write to their note, by generation. Reads GTD only. */
  const undelivered = () => registry.page(-1, 0, true).filter(row => !row.localOnly &&
    (row.attempt || pending(row.generation) || hasActionProjection(current(row), row.baseline.actions))).map(row => row.generation);
  const completionVersion = (row: Registry) => digest([row.generation, view(row).text]);
  async function observe(row: Registry, note: Awaited<ReturnType<typeof snapshot>>, signal: AbortSignal) {
    if (note.sectionMissing && !row.baseline.missing) throw new Hold('heading_missing');
    const section = { text: note.section, newline: note.sectionNewline, missing: note.sectionMissing };
    const rows = observeTodo(note.section, note.sectionNewline);
    if (note.hash === row.baseline.hash) {
      if (section.text === row.baseline.text && section.newline === row.baseline.newline &&
          section.missing === row.baseline.missing) return row;
      // An older saved attempt may have retained the draft before provider
      // newline normalisation. Refill the bytes for the same verified revision.
      if (normalizedTodo(row.baseline.text, note.sectionNewline ?? todoNewline(note.section)) !== note.section)
        throw new Hold('gtd_fault');
      const updated = { ...row, baseline: { ...row.baseline, ...section } };
      put(updated);
      return updated;
    }
    await verifyNext(row, note, signal);
    const repeated = await snapshot(row, signal);
    if (digest(repeated) !== digest(note)) throw new Hold('observation');
    await scope(row);
    assertAccess(row);
    signal.throwIfAborted();
    let restoredDelete = false;
    const updated = db.transaction(() => {
      const observation = row.observation + 1;
      const request = pending(row.generation);
      const effect = request && JSON.parse(request.effect) as ActionEffect;
      const baseline = row.baseline;
      const target = effect?.values === null ? baseline.actions.find(action => action.id === effect.actionId) : undefined;
      if (request && target) {
        const observed = rows.find(({ value }) => value.title === target.title);
        const before = observed && observeTodo(baseline.text, baseline.newline).find(({ value }) => value.title === target.title);
        if (observed && !before) throw new Hold('gtd_fault');
        if (observed && before && actionItemSource(baseline.text, before.span) !== actionItemSource(section.text, observed.span)) {
          // Restore the original action before reconciling the edited item.
          const restored = actions.commands.execute({ kind: 'edit', restore: true, patch: {},
            owner: owner(row), actionId: target.id, requestId: `production:${row.generation}:restore:${request.id}` });
          if (!('actionId' in restored)) throw new Hold('gtd_fault');
          settle(request.id, 'needs_attention');
          restoredDelete = true;
        }
      }
      const result = actions.commands.execute({ kind: 'reconcile', requestId: `production:${row.generation}:observe:${observation}`,
        owner: owner(row), baseline: row.baseline.actions, actions: rows.map(row => row.value) });
      if (!('baseline' in result) || !result.baseline)
        throw new Hold(result.status === 'rejected' && result.reason === 'duplicate_title' ? 'duplicate_action' : 'gtd_fault');
      const updated = { ...row, observation, baseline: { hash: note.hash, actions: [...result.baseline], ...section } };
      put(updated);
      return updated;
    }).immediate();
    if (restoredDelete) bb.log.warn('GTD ownership stage=sync outcome=needs_attention reason=changed_item');
    return updated;
  }
  const readReceipt = async (row: Binding, operationId: string, signal: AbortSignal) =>
    receiptEvidence.nullable().parse(await rpc('noteSaveReceipt',
      { vaultId: row.source, path: row.path, operationId }, signal));
  async function receipt(row: Registry, attempt: Attempt, signal: AbortSignal) {
    const result = await readReceipt(row, attempt.operationId, signal);
    if (!result) return { state: 'absent' } as const;
    return checkedSaveOutcome(attempt.expectedHash, {
      receipt: result?.outcome ?? null, receiptHash: result?.hash, receiptPreviousHash: result?.previousHash,
    });
  }
  function attemptRequest(row: Registry, attempt: Attempt) {
    if (!attempt.requestId && ownsProject(row)) return;
    const request = pending(row.generation);
    if (!request || request.id !== attempt.requestId || request.save_id !== attempt.operationId) throw new Hold('receipt');
    return request;
  }
  function confirmAttempt(row: Registry, attempt: Attempt, request: Request | undefined, savedHash: string,
    text: string, newline?: Registry['baseline']['newline']) {
    db.transaction(() => {
      if (request) settle(request.id, actionEffectOutcome(JSON.parse(request.effect), attempt.actions, true));
      put({ ...row, attempt: undefined, baseline: { hash: savedHash, actions: attempt.actions, text, newline } });
    }).immediate();
  }
  async function recoverAreaReceipt(row: Registry, attempt: Attempt, signal: AbortSignal) {
    await scope(row);
    await directory(row, signal);
    const request = attemptRequest(row, attempt);
    if (attempt.expectedHash !== row.baseline.hash) throw new Hold('receipt');
    // An Area generation keeps its original source and path while its save is pending.
    // The exact receipt certifies those bytes even if the current Area no longer binds.
    const result = await receipt(row, attempt, signal);
    if (result.state === 'saved') {
      await scope(row);
      assertAccess(row);
      signal.throwIfAborted();
      const newline = row.baseline.newline ?? todoNewline(attempt.text);
      confirmAttempt(row, attempt, request, result.hash, normalizedTodo(attempt.text, newline), newline);
    }
    return result;
  }
  type ReceiptCheck = Awaited<ReturnType<typeof receipt>>;
  async function settleAttempt(row: Registry, attempt: Attempt, signal: AbortSignal, replay: boolean, initial?: ReceiptCheck) {
    let result = initial ?? await receipt(row, attempt, signal);
    if (result.state === 'absent' && replay) {
      await checkedIdentity(row, signal);
      const { operationId, expectedHash, text } = attempt;
      // The provider checks nonpublication before replaying the original CAS.
      // A later note edit can cause a conclusive refusal without a receipt.
      const reply = sectionSaveResult.parse(await rpc('replayLocalMutation', { type: 'section', vaultId: row.source, path: row.path,
        operationId, expectedHash, text, heading: 'TODO' }, signal));
      if (reply.operationId !== operationId) throw new Hold('receipt');
      result = await receipt(row, attempt, signal);
      if (result.state === 'absent' && reply.outcome === 'not_saved') result = { state: 'refused' };
    }
    const request = attemptRequest(row, attempt);
    if (result.state === 'refused') { put({ ...row, attempt: undefined }); return; }
    if (result.state !== 'saved') throw new Hold('receipt');
    const savedHash = result.hash;
    const identity = await checkedIdentity(row, signal);
    const readback = identity.hash === savedHash ? await snapshot(row, signal) : undefined;
    if (readback && (readback.hash !== savedHash || !sameIdentity(row, readback.properties) || readback.sectionMissing ||
        normalizedTodo(attempt.text, readback.sectionNewline ?? todoNewline(readback.section)) !== readback.section))
      throw new Hold('receipt');
    await scope(row);
    confirmAttempt(row, attempt, request, savedHash, readback?.section ?? attempt.text, readback?.sectionNewline);
  }
  /** Owners the minute left for the next look because their note changed after the look checked it. */
  const later = new Set<string>();
  /** The version of each note the scheduled audit read, for the other sections GTD keeps in it. */
  let seen: { generation: string; version: string }[] | undefined;
  async function syncDelivery(row: Registry, signal: AbortSignal, areaReceipt?: ReceiptCheck | Hold, expected?: string) {
    if (row.identityHeld) throw new Hold('binding');
    if (row.attempt) {
      if (areaReceipt instanceof Hold) throw areaReceipt;
      await scope(row);
      await directory(row, signal);
      await settleAttempt(row, row.attempt, signal, true, areaReceipt);
      // A save settled here changed the note GTD's look checked: the version to find is the one GTD has now saved.
      if (expected !== undefined) expected = registry.generation(row.generation)!.baseline.hash;
    }
    row = registry.generation(row.generation)!;
    const observed = await checkedSnapshot(row, signal);
    if (expected !== undefined && observed.hash !== expected) throw new Later(row.generation);
    seen?.push({ generation: row.generation, version: observed.hash });
    // The scheduled look takes in the note's Area and defer date under this owner's lock. It never holds up the actions.
    if (seen && noteEdits && row.kind !== 'area' && catalog?.imported(row.generation))
      await noteEdits.look({ projectId: row.projectId, generation: row.generation, source: row.source, root: row.root, path: row.path },
        observed.properties, signal).catch(() => bb.log.warn('GTD note_fields stage=take_in outcome=failed'));
    row = await observe(row, observed, signal);
    const request = pending(row.generation);
    const values = current(row);
    const local = ownsProject(row);
    const changed = hasActionProjection(values, row.baseline.actions);
    if (!request && !local && changed) throw new Hold('observation');
    const effect = request && JSON.parse(request.effect) as ActionEffect;
    const superseded = !!effect && actionEffectOutcome(effect, values, false) === 'needs_attention';
    if (request && superseded) settle(request.id, 'needs_attention');
    if (!changed) {
      if (request && !superseded)
        settle(request.id, local ? 'needs_attention' : actionEffectOutcome(effect!, row.baseline.actions, false));
      return;
    }
    if (!local && (!request || superseded)) return;
    const saveRequest = superseded ? undefined : request;
    signal.throwIfAborted();
    const attempt: Attempt = { requestId: saveRequest?.id, operationId: noteOperationId(),
      expectedHash: observed.hash, text: renderTodo({ ...row.baseline, newline: observed.sectionNewline ?? row.baseline.newline }, values), actions: values };
    db.transaction(() => {
      put({ ...row, attempt });
      if (saveRequest) db.prepare('UPDATE gtd_production_requests SET save_id = ? WHERE id = ?').run(attempt.operationId, saveRequest.id);
    }).immediate();
    const result = sectionSaveResult.parse(await rpc('writeNoteSection', { vaultId: row.source, path: row.path,
      operationId: attempt.operationId, expectedHash: attempt.expectedHash, text: attempt.text, heading: 'TODO' }, signal));
    if (result.operationId !== attempt.operationId) throw new Hold('receipt');
    if (result.outcome === 'not_saved') {
      // A correlated definitive initial reply permits a new checked attempt.
      put({ ...row, attempt: undefined });
      throw new Hold(result.reason === 'changed' ? 'observation' : 'receipt');
    }
    await settleAttempt(row, attempt, signal, false);
  }
  function recordHold(row: Registry, hold: HoldReason) {
    if (row.hold === hold && (hold !== 'binding' || row.identityHeld)) return;
    put({ ...row, hold, identityHeld: hold === 'binding' ? true : row.identityHeld });
    if (hold === 'binding' && !row.identityHeld) identityHeldAt.set(row.generation, performance.now());
    if (row.hold !== hold) bb.log.warn(`GTD ownership stage=sync outcome=held reason=${hold}`);
  }
  async function syncOrHold(row: Registry, signal: AbortSignal,
    checkInventory?: (row: Registry) => { incomplete: boolean; evidence?: Inventory }, expected?: string) {
    try {
      const areaReceipt = row.kind === 'area' && row.attempt
        ? await recoverAreaReceipt(row, row.attempt, signal).catch(error => new Hold(reason(error))) : undefined;
      const audit = checkInventory?.(registry.generation(row.generation)!);
      await syncDelivery(registry.generation(row.generation)!, signal, areaReceipt, expected);
      const next = registry.generation(row.generation)!;
      if (audit?.incomplete) recordHold(next, 'inventory');
      else if (next.hold && next.hold !== 'inventory') put({ ...next, hold: undefined });
      return true;
    } catch (error) {
      if (error instanceof Later) later.add(error.generation);
      else recordHold(registry.generation(row.generation)!, reason(error));
      return false;
    }
  }
  function translate(row: Registry, id: string, input: Change): Direct | 'changed' | 'missing_action' | 'nested_actions' {
    const base = { owner: owner(row), requestId: 'production:request:' + id };
    const snapshot = view(row);
    if ('version' in input && input.version !== undefined && input.version !== snapshot.hash ||
        input.operation === 'undoCompletion' && input.sectionVersion !== completionVersion(row)) return 'changed';
    if (input.operation === 'add') {
      const value = splitActionContexts(withActionContexts(input.text, '', input.contexts));
      return { ...base, kind: 'add', title: value.body, contexts: value.names };
    }
    const listed = listActions(snapshot.text);
    const items = current(row);
    const index = input.operation === 'editById' ? items.findIndex(item => item.id === input.actionId)
      : input.operation === 'editByText' ? listed.findIndex(item => item.text === input.text)
        : listed.findIndex(item => item.line === input.line);
    if (index < 0) return 'missing_action';
    const target = { ...base, actionId: items[index].id };
    if (input.operation === 'delete') {
      const result = changeActions(snapshot.text, input);
      return 'reason' in result ? result.reason! : { ...target, kind: 'delete' };
    }
    if (input.operation === 'undoCompletion') return { ...target, kind: 'edit', patch: { status: input.previousStatus ?? 'todo' } };
    if (input.operation !== 'edit') return { ...target, kind: 'edit', patch: { status: input.status } };
    const original = listed[index].text;
    const changed = input.text !== undefined || input.contexts !== undefined
      ? splitActionContexts(withActionContexts(input.text ?? splitActionContexts(original).body, original, input.contexts)) : undefined;
    const status = input.status ?? (input.complete === undefined ? undefined : input.complete ? 'done' : 'todo');
    return { ...target, kind: 'edit', patch: { ...(changed && { title: changed.body, contexts: changed.names }), ...(status && { status }) } };
  }
  function commitAction(ready: Registry, id: string, input: Change, fingerprint: string, signal: AbortSignal,
    state: 'local' | 'pending') {
    const command = translate(ready, id, input);
    if (typeof command === 'string') return command;
    const previousStatus = command.kind === 'edit' ? current(ready).find(a => a.id === command.actionId)?.status : undefined;
    signal.throwIfAborted();
    try {
      const committed = db.transaction(() => {
        const result = actions.commands.execute(command);
        if (!('actionId' in result) || !result.actionId) return false;
        const actionId = result.actionId;
        const item = current(ready).find(action => action.id === actionId);
        renderTodo(ready.baseline, current(ready));
        const values = command.kind === 'delete' ? null : command.kind === 'add'
          ? { title: item!.title, status: item!.status, contexts: item!.contexts }
          : Object.fromEntries(Object.keys(command.patch).map(key => [key, item![key as keyof BoundAction]]));
        const effect = { actionId, values };
        const needsProjection = state === 'pending' && ownsProject(ready) &&
          actionEffectOutcome(effect, ready.baseline.actions, false) === 'needs_attention';
        const outcome = result.status === 'unchanged' && !needsProjection ? 'unchanged' : state;
        db.prepare('INSERT INTO gtd_production_requests VALUES (?, ?, ?, ?, ?, ?, NULL)')
          .run(id, ready.generation, fingerprint, outcome, actionId, JSON.stringify(effect));
        return true;
      }).immediate();
      if (!committed) return 'invalid_section' as const;
      return { previousStatus };
    } catch (error) {
      if (reason(error) === 'section') return 'invalid_section' as const;
      throw error;
    }
  }
  function localRow(target: ActionTarget) {
    const record = target.kind === 'project' ? catalog?.resolve(target)
      : target.source === catalog?.scope()?.source ? areas?.resolve(target.id) : undefined;
    const row = record && registry.generation(record.generation);
    if (row?.active && ownsProject(row)) return row;
  }
  /** An empty Action list for a Project or Area that Obsidian has no note for yet, or for an Area that has none. */
  function initializeLocalActions(selected: Selected, id: string, generation: string, kind: OwnerKind = 'project', path = id) {
    const seeded = actions.commands.execute({ kind: 'reconcile', requestId: `production:${generation}:observe:1`,
      owner: { kind, id: generation }, actions: [] });
    if (!('baseline' in seeded) || !seeded.baseline) throw new Hold('section');
    put({ ...scopeOf(selected), path, ...(kind === 'area' ? { kind, areaId: id } : { projectId: id }), generation, active: true,
      localOnly: true, fingerprint: digest(id), observation: 1, baseline: { hash: digest(''), actions: [], text: '', newline: '\n', missing: true } });
  }
  function localActions(target: ActionTarget, signal: AbortSignal) {
    signal.throwIfAborted();
    const row = localRow(target);
    if (row) return { ...view(row), ids: current(row).map(action => action.id) };
  }
  function changeLocal(id: string, target: ActionTarget, input: Change, signal: AbortSignal,
    previous?: (status: Status | undefined, completionVersion: string) => void) {
    const row = localRow(target);
    if (!row) return 'unavailable' as const;
    const fields = { ...input, source: undefined, id: undefined, kind: undefined };
    const fingerprint = digest([target.source, target.kind, bindingId(row), fields]);
    const prior = find(id);
    if (prior) {
      if (prior.generation !== row.generation || prior.fingerprint !== fingerprint &&
          prior.fingerprint !== digest([target.source, target.kind, target.id, fields])) return 'changed' as const;
      // Preserve pre-upgrade outcomes and the exact save gate for peer requests.
      return prior.state;
    }
    const result = commitAction(row, id, input, fingerprint, signal, 'local');
    if (typeof result === 'string') return result;
    previous?.(result.previousStatus, completionVersion(row));
    return find(id)!.state;
  }
  function statusRow(row: Registry) {
    const request = pending(row.generation);
    return { state: row.active ? row.hold || row.move ? 'held' as const : 'owned' as const : 'released' as const, ...bindingOf(row),
      generation: row.generation, baselineHash: row.baseline.hash, observation: row.observation, reason: row.move ? 'pending' as const : row.hold,
      ...(row.move && { move: { planId: row.move.planId, destination: row.move.destination } }),
      pending: request ? { requestId: request.id, saveOperationId: request.save_id } : null };
  }
  function status(path?: string, source?: string, offset = 0, kind: OwnerKind = 'project') {
    const rows = path ? registry.path(path, source).filter(row => row.path === path && ownerKind(row) === kind)
      : registry.page(ownershipBatchLimit + 1, offset, false);
    if (path && rows.length !== 1) return { state: 'held' as const, path, reason: 'binding' as const };
    if (!rows.length && offset === 0) return { state: 'legacy' as const };
    if (rows.length === 1 && offset === 0) return statusRow(rows[0]);
    return { state: 'multiple' as const, owners: rows.slice(0, ownershipBatchLimit).map(statusRow),
      nextOffset: rows.length > ownershipBatchLimit ? offset + ownershipBatchLimit : null };
  }

  function activate(result: Review, generation = randomUUID()) {
    const { binding, note, values } = result;
    return db.transaction(() => {
      assertAccess(binding);
      const seeded = actions.commands.execute({ kind: 'reconcile', requestId: `production:${generation}:observe:1`,
        owner: { kind: ownerKind(binding), id: generation }, actions: values });
      if (!('baseline' in seeded) || !seeded.baseline) throw new Hold('section');
      const row = { ...binding, generation, active: true, observation: 1,
        baseline: { hash: note.hash, actions: [...seeded.baseline], text: note.section, newline: note.sectionNewline,
          missing: note.sectionMissing } };
      put(row);
      return statusRow(row);
    }).immediate();
  }
  /** Run projection work for one Project while its TODO delivery is settled and locked. */
  function holdOwner<T>(generation: string, run: () => Promise<T>) {
    return serial(generation, async () => {
      const row = registry.generation(generation);
      if (!row?.active || row.move) throw new ProjectionHold('binding');
      if (row.attempt || pending(generation)) throw new ProjectionHold('todo_pending');
      return run();
    });
  }
  /** Point the Action owner at the note the projection created or moved, then deliver its TODO section. */
  async function rebind(generation: string, path: string, signal: AbortSignal) {
    const row = registry.generation(generation)!;
    const selected = await selection();
    const fingerprint = await refreshAccess(selected, true);
    if (!fingerprint) throw new ProjectionHold('scope');
    const bound = { ...row, ...scopeOf(selected), path, fingerprint, localOnly: undefined, hold: undefined, identityHeld: undefined };
    if (row.localOnly) {
      const note = await snapshot(bound, signal).catch(error => { throw new ProjectionHold(reason(error)); });
      if (!sameIdentity(bound, note.properties)) throw new ProjectionHold('changed');
      // Task lines already in the note are taken in as an owner's edits are: a line with the words of an Action GTD
      // holds is that Action, which GTD then writes as it holds it; any other line becomes a new Action.
      const values = (() => { try { return observeTodo(note.section, note.sectionNewline).map(line => line.value); }
      catch (error) { throw new ProjectionHold(reason(error)); } })();
      const held = new Map(current(row).map(action => [action.id, action]));
      const lines = db.transaction(() => {
        const observation = row.observation + 1;
        const seeded = actions.commands.execute({ kind: 'reconcile', requestId: `production:${generation}:observe:${observation}`,
          owner: owner(row), baseline: [], actions: values });
        if (!('baseline' in seeded) || !seeded.baseline) throw new ProjectionHold(
          seeded.status === 'rejected' && seeded.reason === 'duplicate_title' ? 'duplicate_action' : 'gtd_fault');
        put({ ...bound, observation, baseline: { hash: note.hash, actions: [...seeded.baseline], text: note.section,
          newline: note.sectionNewline, missing: note.sectionMissing } });
        return seeded.baseline;
      }).immediate();
      const matched = lines.filter(line => held.has(line.id));
      if (lines.length) bb.log.info(`GTD ownership stage=bind outcome=taken_in matched=${matched.length} ` +
        `rewritten=${matched.filter(line => !sameValues(line, held.get(line.id)!)).length} new=${lines.length - matched.length}`);
    } else if (digest(bindingOf(row)) !== digest(bindingOf(bound)) || row.hold || row.identityHeld) put(bound);
    else return;
    identityHeldAt.delete(generation);
    lastInventory.delete('project');
    await syncOrHold(registry.generation(generation)!, signal);
  }
  /**
   * Point a child Area's Action owner at where its note now is, after its parent's folder moved. Its TODO section
   * cannot be delivered until then, so unsent Actions do not hold this; an attempt in flight does.
   */
  function follow(generation: string, path: string, signal: AbortSignal) {
    return serial(generation, async () => {
      const row = registry.generation(generation);
      if (!row?.active || row.move) throw new ProjectionHold('binding');
      if (row.localOnly || row.path === path) return;
      if (row.attempt) throw new ProjectionHold('todo_pending');
      await rebind(generation, path, signal);
    });
  }
  /**
   * Bind an Action owner GTD alone holds to its Area's note at another path, and deliver its TODO section: a note GTD has
   * just made, or one the projection found carrying the Area's ID, such as a note that came back. Task lines already in
   * it are taken in as `rebind` says. Any other owner, including one whose own note has gone, is left as it is. Runs
   * under the owner's hold.
   */
  async function attach(generation: string, path: string, signal: AbortSignal) {
    const row = registry.generation(generation);
    if (!row?.localOnly || row.path === path) return;
    await rebind(generation, path, signal);
  }
  /** Remove one open Project or Area Action for a conversion inside the caller's transaction. */
  function takeAction(generation: string, actionId: string, requestId: string, kind: OwnerKind = 'project') {
    const owner = { kind, id: generation };
    const action = actions.queries.list(owner).find(row => row.id === actionId && row.status !== 'done');
    if (!action) return;
    const result = actions.commands.execute({ kind: 'delete', owner, actionId, requestId: 'production:request:' + requestId });
    return 'actionId' in result ? action.title : undefined;
  }
  function importProblem(evidence: Inventory, path: string, error: unknown) {
    const id = evidence.paths.get(pathKey(path))?.[0]?.properties.id;
    if (!stableProjectId.safeParse(id).success) return 'missing_id';
    if (evidence.identities.get(projectIdKey(id as string))!.length > 1) return 'duplicate_id';
    const category = reason(error);
    return category === 'binding' ? 'note_layout' : category === 'legacy_pending' ? 'pending_change' : category;
  }
  /**
   * Import every Area once, in one transaction, or report why it must wait. Reads the vault; writes nothing to it.
   * An Area whose Actions GTD holds keeps them. Any other Area's TODO section is read exactly, or the import waits.
   */
  async function importAreas(readAreas: (signal: AbortSignal) => Promise<AreaSnapshot>, signal: AbortSignal) {
    if (!catalog?.scope() || !areas) return { state: 'waiting' as const, reason: 'projects' };
    if (areas.imported()) return { state: 'imported' as const };
    try {
      const selected = await selection();
      const listed = await readAreas(signal);
      if (!listed.complete || listed.source.id !== selected.source) return { state: 'waiting' as const, reason: 'vault_incomplete' };
      const evidence = await inventory(selected, signal, 'area');
      const stem = (path: string) => path.replace(/\/$|\.md$/u, '');
      const problems: { title: string; reason: string }[] = [];
      const candidates: { area: AreaState; path: string; aliases: string[]; owner?: Registry; undeclared: boolean;
        note?: z.infer<typeof noteSnapshot>; values: ActionValues[] }[] = [];
      const add = async (title: string, path: string, parentId: string | null, owner: Registry | undefined, aliases: string[]) => {
        try {
          const entries = evidence.paths.get(pathKey(path));
          if (entries && entries.length > 1) throw new Hold('binding');
          const declared = entries?.[0].properties.id;
          if (declared !== undefined && !isDeclaredAreaId(declared)) return problems.push({ title, reason: 'id_not_an_area_id' });
          if (declared !== undefined && evidence.identities.get(projectIdKey(declared))!.length > 1)
            return problems.push({ title, reason: 'duplicate_id' });
          if (owner?.kind === 'area' && declared !== undefined && owner.areaId !== declared) return problems.push({ title, reason: 'owner_mismatch' });
          const id = declared ?? (owner?.kind === 'area' ? owner.areaId : 'area-' + randomUUID());
          const note = !owner && entries ? await snapshot({ source: selected.source, path }, signal) : undefined;
          const values = note ? observeTodo(note.section, note.sectionNewline).map(row => row.value) : [];
          candidates.push({ area: { id, title, parentId, folder: path.endsWith('/') }, path, aliases, owner, undeclared: declared === undefined,
            note, values });
        } catch (error) {
          signal.throwIfAborted();
          const category = reason(error);
          problems.push({ title, reason: category === 'section' ? 'todo_unreadable' : category === 'binding' ? 'note_layout' : category });
        }
      };
      const found = new Set<string>();
      for (const area of listed.areas) {
        // An Area that is only a folder keeps what GTD holds for its note's old path, which becomes an alias.
        const landing = area.id.endsWith('/') ? stem(area.id) + '.md' : area.id;
        const aliases = landing !== area.id && !evidence.paths.has(pathKey(landing)) ? [landing] : [];
        const owner = [area.id, ...aliases].map(path => registry.activePath(selected.source, pathKey(path))).find(row => row?.kind === 'area');
        if (owner) found.add(pathKey(owner.path));
        await add(area.title, area.id, null, owner, aliases);
      }
      // A nested note a Project is filed in becomes a child Area of the Area it is in.
      // A listed Area with a problem, or a note within one, already has its problem listed.
      const within = (ref: string) => listed.areas.find(area => ref === area.id || ref === stem(area.id) + '.md' || ref.startsWith(stem(area.id) + '/'));
      for (const ref of new Set(catalog.store.list().flatMap(project => project.areaIds))) {
        if (candidates.some(({ path, aliases }) => path === ref || aliases.includes(ref))) continue;
        const parent = candidates.find(({ area, path }) => area.parentId === null && ref.startsWith(stem(path) + '/'));
        if (parent) await add(posix.basename(ref.replace(/\/$/u, ''), '.md'), ref, parent.area.id, undefined, []);
        else if (!within(ref)) problems.push({ title: posix.basename(ref, '.md'), reason: 'area_outside_areas' });
      }
      // A request accepted before the import that touches an Area must settle first.
      for (const { area, path } of candidates)
        if (legacyEvidence({ ...scopeOf(selected), path, kind: 'area', areaId: area.id, fingerprint: '' }).held)
          problems.push({ title: area.title, reason: 'pending_change' });
      // Every Area whose Actions GTD holds must be found, so none of them is left behind.
      for (const row of registry.activeBindings(selected.source))
        if (row.kind === 'area' && !found.has(pathKey(row.path)))
          problems.push({ title: posix.basename(row.path, '.md'), reason: 'owner_unmatched' });
      if (problems.length) return { state: 'waiting' as const, reason: 'areas', problems };
      const access = await refreshAccess(selected, true);
      signal.throwIfAborted();
      if (!access) throw new Hold(access === null ? 'scope' : 'unavailable');
      const imported = areas.importAreas(() => candidates.map(({ area, path, aliases, owner, undeclared, note, values }): ImportedArea => {
        if (owner) {
          // A held owner whose note has gone keeps its Actions in GTD only.
          if (path !== owner.path) put({ ...owner, path, localOnly: true, hold: undefined, identityHeld: undefined });
          return { area, path, aliases, generation: owner.generation };
        }
        const generation = randomUUID();
        if (!note) initializeLocalActions(selected, area.id, generation, 'area', path);
        else activate({ binding: { ...scopeOf(selected), path, kind: 'area', areaId: area.id, ...(undeclared ? { undeclared: true as const } : {}),
          fingerprint: access }, note, values, legacyRevision: '', identityRevision: '' }, generation);
        return { area, path, aliases, generation };
      }), toId => catalog.rewriteAreas(toId));
      return { state: 'imported' as const, ...imported };
    } catch (error) {
      if (signal.aborted) return { state: 'waiting' as const, reason: 'cancelled' };
      return { state: 'waiting' as const, reason: reason(error) };
    }
  }
  /** Import the complete Project catalog in one transaction, or report why it must wait. A dry run only reports. */
  async function importCatalog(readCatalog: (signal: AbortSignal) => Promise<{ projects: ProjectSnapshot; areas: AreaSnapshot }>,
    check: (scope: CatalogScope, records: { project: ProjectState; path: string }[], signal: AbortSignal) => Promise<{ id: string; reason: string }[]>,
    history: (source: string) => MoveHistory, signal: AbortSignal, dryRun = false) {
    if (!catalog) return { state: 'waiting' as const, reason: 'unavailable' };
    if (catalog.scope()) return { state: 'imported' as const };
    try {
      const selected = await selection();
      const { projects, areas } = await readCatalog(signal);
      const incomplete = { state: 'waiting' as const, reason: 'vault_incomplete' };
      if (!projects.complete || projects.source.id !== selected.source) return incomplete;
      const evidence = await inventory(selected, signal, 'project', ['id', 'defer-until']);
      if (projects.projects.length !== evidence.paths.size) return incomplete;
      const problems: { title: string; reason: string }[] = [];
      const candidates: { project: ProjectState; path: string; row?: Registry; checked?: Review }[] = [];
      for (const project of projects.projects) {
        signal.throwIfAborted();
        try {
          const { id } = identity(evidence, project.id);
          const row = activeTarget({ kind: 'project', source: selected.source, id: project.id });
          const deferUntil = deferDate.safeParse(evidence.paths.get(pathKey(project.id))![0].properties['defer-until']).data;
          const state: ProjectState = { id, title: project.title, status: project.status, areaIds: [...projectAreaIds(project)],
            deferUntil: project.status === 'deferred' && deferUntil || null };
          candidates.push({ project: state, path: project.id, row, checked: row ? undefined : await inspect(selected, evidence, project.id, signal) });
        } catch (error) {
          signal.throwIfAborted();
          problems.push({ title: project.title, reason: importProblem(evidence, project.id, error) });
        }
      }
      const scope = { ...selected, ...(areas.complete && areas.source.id === selected.source && { areas: areas.areas }),
        ...(projects.source.obsidian && { obsidian: projects.source.obsidian }) };
      // Projecting a just-imported Project must change nothing in its note. Areas it cannot read are left unread, not cleared.
      const titles = new Map(candidates.map(({ project }) => [project.id, project.title]));
      const information: typeof problems = [], unread = new Set<string>();
      for (const { id, reason } of await check(scope, candidates, signal)) {
        if (reason.startsWith('area_')) { unread.add(id); information.push({ title: titles.get(id)!, reason }); }
        else problems.push({ title: titles.get(id)!, reason });
      }
      if (dryRun) return { state: 'checked' as const, projects: candidates.length, problems, information };
      if (problems.length) return { state: 'waiting' as const, reason: 'projects', problems };
      // Activation checks each new owner against a fresh grant for the selected folder.
      const access = await refreshAccess(selected, true);
      signal.throwIfAborted();
      if (!access) throw new Hold(access === null ? 'scope' : 'unavailable');
      const imported = catalog.importCatalog(scope, () => candidates.map(({ project, path, row, checked }): ImportedProject =>
        ({ project, generation: row?.generation ?? activate(checked!).generation, path, ...(unread.has(project.id) && { areasRead: false }) })),
      history(selected.source));
      return { state: 'imported' as const, projects: candidates.length, areasNotRead: unread.size, ...imported };
    } catch (error) {
      if (signal.aborted) return { state: 'waiting' as const, reason: 'cancelled' };
      return { state: 'waiting' as const, reason: reason(error) };
    }
  }
  const guardedCall: BbPluginApi['sdk']['plugins']['callRpc'] = options => {
    const call = () => bb.sdk.plugins.callRpc(options);
    if (options.pluginId !== 'obsidian' || readMethods.has(options.method)) return call();
    return dispatch(async () => {
      if (!registry.hasActive()) return call();
      const raw = options.input as { change?: unknown; type?: unknown } | null;
      const change = options.method === 'applyNoteChange' ? raw?.change : raw;
      const target = pathInput.safeParse(change);
      if (!writes.has(options.method) || !target.success) throw new GtdError('invalid_source');
      const { vaultId, path, destination } = target.data;
      if (moveFence(vaultId, path) || destination && moveFence(vaultId, destination))
        throw new GtdError('source_unavailable');
      const bindings = registry.activeBindings(vaultId);
      const touching = bindings.filter(row => row.kind === 'area' && !destination
        ? pathKey(row.path) === pathKey(path) : touches(row.path, path) || destination && touches(row.path, destination));
      const signal = options.signal ?? AbortSignal.timeout(30_000);
      if (!touching.length) {
        const entered = { source: vaultId, path, destination };
        enteredWrites.add(entered);
        try { return await call(); } finally { enteredWrites.delete(entered); }
      }
      const row = touching.length === 1 ? registry.activePath(vaultId, pathKey(path)) : undefined;
      const allowed = options.method === 'writeProperties' && propertyWriter.safeParse(raw).success ||
        options.method === 'writeProperties' && deferDateWriter.safeParse(raw).success;
      if (!row || row.kind === 'area' || path !== row.path || !allowed) throw new GtdError('invalid_source');
      return serial(row.generation, async () => {
        const current = registry.generation(row.generation);
        if (!current?.active || current.path !== path || current.move || current.identityHeld || current.attempt || pending(row.generation))
          throw new GtdError('source_unavailable');
        await checkedSnapshot(current, signal);
        const result = await call();
        // The adjacent write may advance the whole-note hash. Keep local
        // action versions aligned with a checked readback under the same lock.
        try { await observe(current, await checkedSnapshot(current, signal), signal); }
        catch (error) { recordHold(current, reason(error)); }
        return result;
      });
    });
  };
  const guardedSdk: BbPluginApi['sdk'] = Object.create(bb.sdk, {
    plugins: { value: Object.create(bb.sdk.plugins, { callRpc: { value: guardedCall } }) },
  });

  async function audit(selected: Selected, fingerprint: string, signal: AbortSignal, fresh: boolean, kind: OwnerKind, maxAge = inventoryMaxAge) {
    const key = digest([selected, fingerprint]);
    const startedAt = performance.now();
    const previous = lastInventory.get(kind);
    if (!fresh && previous?.key === key && startedAt - previous.checkedAt < maxAge) return previous;
    lastInventory.delete(kind);
    try {
      // Leave time for checked delivery even when the catalog stalls.
      const auditSignal = AbortSignal.any([signal, AbortSignal.timeout(fresh ? 60_000 : 12_000)]);
      // A Project note's Area and defer date come with the listing, so an edit is looked at within the minute.
      const evidence = await inventory(selected, auditSignal, kind, kind === 'project' && noteEdits ? ['id', 'area', 'defer-until'] : ['id']);
      auditSignal.throwIfAborted();
      const audited = { key, checkedAt: startedAt, evidence };
      lastInventory.set(kind, audited);
      // Each complete listing of the owner notes is GTD's copy of that folder.
      listed?.(kind, { source: selected.source, folder: evidence.folder, items: [...evidence.paths.values()].flat().map(note => note.path) });
      return audited;
    } catch {
      return undefined;
    }
  }
  /** The Project owners whose notes the minute's fresh listing shows with an Area or defer date GTD has not looked at. */
  async function editedNotes(signal: AbortSignal) {
    if (!noteEdits || !catalog) return [];
    const selected = await selection().catch(() => undefined);
    const access = selected && await refreshAccess(selected, true);
    const audited = selected && access ? await audit(selected, access, signal, false, 'project', 0) : undefined;
    if (!audited) return [];
    return noteEdits.urgent(audited.evidence.notes, ownershipBatchLimit, audited.evidence.place).flatMap(id => {
      const generation = catalog.generation(id);
      const row = generation ? registry.generation(generation) : undefined;
      return row && row.active && !row.localOnly && ownerKind(row) === 'project' ? [row] : [];
    });
  }
  /**
   * Which owner notes' TODO sections changed since GTD last read them (Plan 061). Obsidian's folder counter only says
   * whether to look: when it has moved since the last complete check, is null or fails, GTD compares each note's version
   * with the one it last read, up to `sweepLimit` notes and `sweepTime` a minute, and reads the TODO section of a note
   * whose version differs. A section that differs from GTD's record waits until a later look, at least `settleTime` on,
   * finds the same section, so an edit part-way through, such as a line cut and not yet pasted, is not taken in; a
   * further change to the section starts the wait again. Only then is it queued. Kept in memory: a restart checks every
   * note once.
   */
  const changes = {
    /** The counter when the last complete check began, while nothing in it failed. */
    checkedAt: undefined as string | undefined,
    check: undefined as { counter: string | null; offset: number; failed: boolean } | undefined,
    /** Versions already looked at, by generation: GTD's own other writes, edits outside TODO, notes that held. */
    examined: new Map<string, string>(),
    /** Changed TODO sections seen once, waiting to be found the same at a later look, with the look and time that saw them. */
    settling: new Map<string, { version: string; section: string; look: number; at: number }>(),
    /** Changed notes that settled and wait to be read, in the order found, with the version and its TODO section's digest. */
    queued: new Map<string, { version: string; section: string }>(),
    /** This process's count of looks. */
    look: 0,
    /** The TODO section a held note had when GTD last read it for a change, by generation. */
    held: new Map<string, string>(),
    /** Owners with Action changes GTD has still to write to their note, in the order GTD first found each waiting (Plan 062). */
    unwritten: new Set<string>(),
    /** What GTD held for an owner when writing its change at the look could not succeed: not tried again until it differs. */
    tried: new Map<string, string>(),
    /** Owners whose write at the last look met a note that changed or did not answer: tried once more, then left. */
    retry: new Set<string>(),
    /** A version whose TODO section was compared and found as GTD last read or wrote it, with that record, by generation. */
    matched: new Map<string, string>(),
    misses: 0, unavailable: false, reported: false, failing: false,
  };
  async function readCounter(selected: Selected, signal: AbortSignal) {
    const folders = [...new Set([selected.projectsFolder, selected.areasFolder].map(folder => posix.join(selected.root, folder)))];
    const counter = await rpc('inventoryRevision', { vaultId: selected.source, folders }, AbortSignal.any([signal, AbortSignal.timeout(counterTime)]))
      .then(raw => folderCounter.parse(raw), () => null);
    if (!changes.reported) bb.log.info(`GTD todo_changes stage=counter outcome=${counter === null ? 'unanswered' : 'available'}`);
    else if (counter !== null && changes.unavailable) bb.log.info('GTD todo_changes stage=counter outcome=available');
    changes.reported = true;
    changes.misses = counter === null ? changes.misses + 1 : 0;
    if (changes.misses === counterPatience) bb.log.warn('GTD todo_changes stage=counter outcome=unavailable');
    changes.unavailable = changes.misses >= counterPatience;
    return counter;
  }
  /**
   * Compare one owner note with GTD's record: a changed TODO section starts to settle, and is queued once a later look
   * finds the same section. A note that has gone, or that Obsidian declines to show, is left to the rotation. Throws when
   * Obsidian did not answer.
   */
  async function compare(row: Registry, signal: AbortSignal) {
    const { generation } = row;
    const forget = () => { changes.settling.delete(generation); changes.queued.delete(generation); };
    const evidence = await rpc('noteEvidence', { vaultId: row.source, path: row.path, reportMissing: true }, signal)
      .catch(error => { if (rpcDeclined(error)) return null; throw error; });
    if (evidence === null) return forget();
    const { hash } = noteEvidence.parse(evidence);
    const waiting = changes.queued.get(generation), first = changes.settling.get(generation);
    if (waiting?.version === hash) return;
    // A version GTD has already looked at or read, through this path, the rotation or another look: nothing waits.
    // A held note that changes is read even when it changes back to what GTD last took in: the read clears the hold.
    if (changes.examined.get(generation) === hash || !row.hold && hash === row.baseline.hash) return forget();
    if (first?.version === hash) return settleSection(generation, first);
    // A note in a sync conflict waits for the rotation, which holds it with words.
    const note = await snapshot(row, signal).catch(error => { if (rpcDeclined(error)) return undefined; throw error; });
    if (!note) { changes.examined.set(generation, hash); return forget(); }
    const section = sectionDigest(note);
    const same = row.hold ? changes.held.get(generation) === section : asRead(row, note);
    if (same) {
      changes.examined.set(generation, note.hash);
      if (!row.hold) changes.matched.set(generation, matchKey(row, note.hash));
      return forget();
    }
    // Typing elsewhere in the note leaves a settled or settling TODO section as it is.
    if (waiting?.section === section) return void changes.queued.set(generation, { version: note.hash, section });
    if (first?.section === section) return settleSection(generation, { ...first, version: note.hash });
    changes.queued.delete(generation);
    changes.settling.set(generation, { version: note.hash, section, look: changes.look, at: now() });
  }
  const matchKey = (row: Registry, version: string) => digest([version, row.baseline.hash]);
  const sectionDigest = (note: z.infer<typeof noteSnapshot>) => digest([note.section, note.sectionNewline, note.sectionMissing]);
  /** Whether a note's TODO section is the one GTD last read or wrote. */
  const asRead = (row: Registry, note: z.infer<typeof noteSnapshot>) => note.section === row.baseline.text &&
    note.sectionNewline === row.baseline.newline && note.sectionMissing === row.baseline.missing;
  /**
   * Whether GTD may write its own Action change to an owner's note at this look (Plan 062): the note's version when its
   * TODO section is the one GTD last read or wrote; null when the note has gone or Obsidian declines to show it; undefined
   * when the section changed, which then settles as any edit does and is read with GTD's change in one pass. A change
   * elsewhere in the note does not wait. Throws when Obsidian did not answer.
   */
  async function writable(row: Registry, signal: AbortSignal) {
    const evidence = await rpc('noteEvidence', { vaultId: row.source, path: row.path, reportMissing: true }, signal)
      .catch(error => { if (rpcDeclined(error)) return null; throw error; });
    if (evidence === null) return null;
    const { hash } = noteEvidence.parse(evidence);
    // A save GTD started and has not confirmed is settled from its receipt before anything else, so its text is not
    // mistaken for the owner's edit.
    if (row.attempt || hash === row.baseline.hash || changes.matched.get(row.generation) === matchKey(row, hash)) return hash;
    const note = await snapshot(row, signal).catch(error => { if (rpcDeclined(error)) return undefined; throw error; });
    if (!note) return null;
    if (asRead(row, note)) {
      changes.examined.set(row.generation, note.hash);
      changes.matched.set(row.generation, matchKey(row, note.hash));
      return note.hash;
    }
    changes.settling.set(row.generation, { version: note.hash, section: sectionDigest(note), look: changes.look, at: now() });
  }
  const triedKey = (row: Registry) => digest([current(row), row.baseline.hash, row.hold ?? null]);
  /** The owners whose Action changes GTD may write at this look, oldest first. Reads GTD only. */
  function unwrittenOwners(selected: Selected, access: string) {
    const waiting = new Set(undelivered());
    for (const generation of changes.unwritten) if (!waiting.has(generation)) {
      changes.unwritten.delete(generation);
      changes.tried.delete(generation);
      changes.retry.delete(generation);
    }
    for (const generation of waiting) changes.unwritten.add(generation);
    // A held note waits for the rotation, or for the owner's next change to its TODO section. A note settling or
    // settled is read, and GTD's change written with it, through the settle step.
    return [...changes.unwritten].map(generation => registry.generation(generation)).filter((row): row is Registry =>
      ready(row, selected, access) && ownsProject(row) && !row.identityHeld && (!row.hold || retriedHolds.has(row.hold)) &&
      !changes.settling.has(row.generation) && !changes.queued.has(row.generation) && changes.tried.get(row.generation) !== triedKey(row));
  }
  function settleSection(generation: string, entry: { version: string; section: string; look: number; at: number }) {
    if (entry.look === changes.look || now() - entry.at < settleTime) return void changes.settling.set(generation, entry);
    changes.settling.delete(generation);
    changes.queued.set(generation, { version: entry.version, section: entry.section });
  }
  const ready = (row: Registry | undefined, selected: Selected, access: string): row is Registry => !!row && row.active &&
    !row.localOnly && !row.move && digest(scopeOf(row)) === digest(selected) && row.fingerprint === access;
  /** The owners whose notes' TODO sections changed, in the order found, and how many notes this minute's check compared. */
  async function changedNotes(signal: AbortSignal) {
    const selected = await selection().catch(() => undefined);
    const access = selected && await refreshAccess(selected, false);
    const own = new Map<string, string>();
    if (!selected || !access) return { rows: [], swept: 0, own };
    const counter = await readCounter(selected, signal);
    changes.look++;
    let swept = 0;
    const compared = new Set<string>();
    const time = AbortSignal.any([signal, AbortSignal.timeout(sweepTime)]);
    const look = (row: Registry) => compare(row, time).then(() => { compared.add(row.generation); return 'compared'; },
      () => time.aborted ? 'stopped' : 'failed');
    // Notes settling or waiting to be read are looked at again first each minute, whether or not the counter moved.
    const again = [...new Set([...changes.settling.keys(), ...changes.queued.keys()])].map(generation => {
      const row = registry.generation(generation);
      if (!ready(row, selected, access)) { changes.settling.delete(generation); changes.queued.delete(generation); }
      return row;
    }).filter(row => ready(row, selected, access));
    for (let i = 0; i < again.length && !time.aborted; i += 4)
      swept += (await Promise.all(again.slice(i, i + 4).map(look))).filter(outcome => outcome === 'compared').length;
    // Then the owners with Action changes GTD has still to write, oldest first, up to `ownWriteLimit` (Plan 062).
    const waiting = unwrittenOwners(selected, access);
    for (let i = 0; i < waiting.length && own.size < ownWriteLimit && !time.aborted; i += 4) {
      const batch = waiting.slice(i, i + 4);
      const versions = await Promise.all(batch.map(row => writable(row, time).catch(() => 'failed' as const)));
      for (const [index, version] of versions.entries()) {
        const row = batch[index]!;
        if (version === 'failed') continue;
        swept++;
        compared.add(row.generation);
        if (version === null) changes.tried.set(row.generation, triedKey(row));
        else if (version !== undefined && own.size < ownWriteLimit) own.set(row.generation, version);
      }
    }
    if (changes.check || counter === null || counter !== changes.checkedAt) {
      const check = changes.check ??= { counter, offset: 0, failed: false };
      const page = registry.page(sweepLimit + 1, check.offset, true);
      const limit = Math.min(page.length, sweepLimit);
      let done = 0;
      for (let i = 0; i < limit && !time.aborted; i += 4) {
        const batch = page.slice(i, Math.min(i + 4, limit));
        const outcomes = await Promise.all(batch.map(row => !ready(row, selected, access) || compared.has(row.generation) ? 'skipped' : look(row)));
        // A batch the time limit cut short is compared again next minute.
        if (outcomes.includes('stopped')) break;
        swept += outcomes.filter(outcome => outcome === 'compared').length;
        if (outcomes.includes('failed')) check.failed = true;
        done = i + batch.length;
      }
      if (done < limit) check.offset += done;
      else if (page.length > sweepLimit) check.offset += sweepLimit;
      else {
        changes.checkedAt = check.failed || check.counter === null ? undefined : check.counter;
        changes.check = undefined;
        if (check.failed !== changes.failing)
          bb.log[check.failed ? 'warn' : 'info'](`GTD todo_changes stage=check outcome=${check.failed ? 'failed' : 'recovered'}`);
        changes.failing = check.failed;
      }
    }
    for (const generation of changes.queued.keys())
      if (!ready(registry.generation(generation), selected, access)) changes.queued.delete(generation);
    return { rows: [...changes.queued.keys()].map(generation => registry.generation(generation)!), swept, own };
  }
  async function syncRows(rows: Registry[], signal: AbortSignal, fresh: boolean, expected?: Map<string, string>) {
    const selected = await selection().catch(() => undefined);
    const selectedScope = selected && digest(selected);
    const inScope = (row: Registry) => selectedScope === digest(scopeOf(row));
    const selectedRows = rows.filter(row => row.active && !row.localOnly && inScope(row));
    const access = selected && selectedRows.length ? await refreshAccess(selected, true) : undefined;
    const kinds = [...new Set(selectedRows.filter(row => row.fingerprint === access).map(ownerKind))];
    const audits = new Map(selected && access ? await Promise.all(kinds.map(async kind =>
      [kind, await audit(selected, access, signal, fresh || kind === 'area', kind)] as const)) : []);
    const results: ReturnType<typeof statusRow>[] = [];
    for (let i = 0; i < rows.length; i += 4) {
      if (signal.aborted) break;
      results.push(...await Promise.all(rows.slice(i, i + 4).map(async row => {
        if (row.localOnly) return statusRow(row);
        const evidence = audits.get(ownerKind(row))?.evidence;
        // Obsidian is a view of GTD's catalog. The projection restores a missing Project note, and records a missing Area note.
        if (ownsProject(row) && evidence && !evidence.paths.has(pathKey(row.path))) {
          (row.kind === 'area' ? areas : catalog)?.reproject(row.generation);
          return statusRow(row);
        }
        return serial(row.generation, async () => {
          const current = registry.generation(row.generation)!;
          if (!current.active || current.move || current.path !== row.path) return statusRow(current);
          const ownerSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
          await syncOrHold(current, ownerSignal, latest => {
            const inventoryForScope = audits.get(ownerKind(latest));
            const selected = inScope(latest);
            if (selected) {
              requireGrant(latest, access);
              if (inventoryForScope) identity(inventoryForScope.evidence, latest.path, bindingId(latest),
                latest.kind === 'area' && latest.undeclared);
              // A complete audit can clear a hold on a later page only if its
              // scan started after this process learned of the identity problem.
              if (latest.identityHeld && (!inventoryForScope ||
                  inventoryForScope.checkedAt <= (identityHeldAt.get(latest.generation) ?? -Infinity))) throw new Hold('binding');
              if (inventoryForScope && (latest.identityHeld || latest.hold === 'inventory')) {
                put({ ...latest, identityHeld: undefined, hold: latest.hold === 'inventory' ? undefined : latest.hold });
                identityHeldAt.delete(latest.generation);
              }
            }
            return { incomplete: selected && !inventoryForScope, evidence: inventoryForScope?.evidence };
          }, expected?.get(row.generation));
          return statusRow(registry.generation(row.generation)!);
        });
      })));
    }
    return results;
  }
  async function sync(path: string | undefined, source: string | undefined, offset: number, signal: AbortSignal, kind: OwnerKind = 'project') {
    const rows = path ? registry.path(path, source).filter(row => ownerKind(row) === kind)
      : registry.page(ownershipBatchLimit + 1, offset, true);
    if (path && rows.length !== 1) return { state: 'held' as const, path, reason: 'binding' as const };
    const results = await serial('audit', () => syncRows(rows.slice(0, ownershipBatchLimit), signal, true));
    if (signal.aborted) return { state: 'held' as const, reason: 'unavailable' as const, owners: results };
    if (!rows.length && offset === 0) return status();
    if (rows.length === 1 && offset === 0) return results[0];
    return { state: 'multiple' as const, owners: results,
      nextOffset: rows.length > ownershipBatchLimit ? offset + ownershipBatchLimit : null };
  }
  let observationOffset = 0;
  return { request: find, status, guardedSdk, undelivered,
    importCatalog, importAreas, holdOwner, rebind, follow, attach, takeAction, localRow, localActions, changeLocal, initializeLocalActions,
    sync,
    syncScheduledPage: (signal: AbortSignal) => serial('audit', async () => {
      const page = registry.page(ownershipBatchLimit + 1, observationOffset, true);
      seen = [];
      try {
        // Notes whose listed Area or defer date changed go first, then notes whose TODO section changed, then notes GTD
        // has its own Action changes to write to; the rotation's page follows.
        const edited = await editedNotes(signal);
        const changed = await changedNotes(signal);
        const first = [...edited, ...changed.rows.filter(row => !edited.some(other => other.generation === row.generation))];
        const own = [...changed.own.keys()].filter(generation => !first.some(row => row.generation === generation))
          .map(generation => registry.generation(generation)!);
        const urgent = [...first, ...own].slice(0, ownershipBatchLimit);
        // GTD's own change is written only to the note version the look found, so an edit begun since waits to settle.
        const writing = new Map(own.filter(row => urgent.includes(row)).map(({ generation }) => [generation, changed.own.get(generation)!]));
        // Once picked, a version is not picked again, whether the read takes it in or holds it. A note this minute
        // never reached waits for the next.
        const fast = new Map(urgent.flatMap(({ generation }) => {
          const found = changes.queued.get(generation);
          return found ? [[generation, found] as const] : [];
        }));
        for (const generation of fast.keys()) changes.queued.delete(generation);
        const pageRows = page.slice(0, ownershipBatchLimit);
        const rest = pageRows.filter(row => !urgent.some(other => other.generation === row.generation));
        const rows = [...urgent, ...rest];
        let inspected: Awaited<ReturnType<typeof syncRows>> = [];
        try {
          later.clear();
          inspected = rows.length ? await syncRows(rows, signal, false, writing) : [];
        } finally {
          for (const [generation, found] of fast) {
            const version = [...seen].reverse().find(entry => entry.generation === generation)?.version;
            const hold = registry.generation(generation)?.hold;
            // Not reached, or Obsidian did not answer before GTD read it: the next minute tries again.
            if (!version && (hold === 'unavailable' || !inspected.some(row => row.generation === generation))) {
              changes.queued.set(generation, found);
              continue;
            }
            changes.examined.set(generation, version ?? found.version);
            if (hold) changes.held.set(generation, found.section);
            else changes.held.delete(generation);
          }
        }
        if (writing.size) {
          const left = new Set(undelivered());
          for (const generation of writing.keys()) {
            const row = registry.generation(generation);
            if (!left.has(generation)) { changes.retry.delete(generation); continue; }
            if (!row || later.has(generation) || !inspected.some(other => other.generation === generation)) continue;
            // A note that changed while GTD wrote it, or did not answer, is tried once more at the next look. Any other
            // reason, or a second failure, waits for the rotation or for GTD's record to differ.
            if (row.hold && retriedHolds.has(row.hold) && !changes.retry.has(generation)) changes.retry.add(generation);
            else { changes.tried.set(generation, triedKey(row)); changes.retry.delete(generation); }
          }
          const written = [...writing.keys()].filter(generation => !left.has(generation)).length;
          if (written) bb.log.info(`GTD todo_changes stage=write outcome=written notes=${written} waiting=${left.size}`);
        }
        const read = inspected.filter(row => fast.has(row.generation));
        if (read.length) bb.log.info(`GTD todo_changes stage=look outcome=taken_in notes=${read.filter(row => row.state === 'owned').length} ` +
          `held=${read.filter(row => row.state !== 'owned').length} swept=${changed.swept} settling=${changes.settling.size}`);
        const done = Math.max(0, inspected.length - urgent.length);
        const advanced = done === rest.length ? pageRows.length : pageRows.indexOf(rest[done]!);
        // A minute the edited notes used up resumes where it stopped; the rotation starts again only after its last page.
        // A minute cut short before anything was read resumes too.
        const more = page.length > advanced && (advanced > 0 || urgent.length > 0);
        observationOffset = more ? observationOffset + advanced : signal.aborted ? observationOffset : 0;
        return seen;
      } finally {
        seen = undefined;
        noteEdits?.passed();
      }
    }),
  };
}
