import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import { actionEffectOutcome, checkedSaveOutcome, hasActionProjection, type ActionEffect } from '../application/action-delivery.ts';
import { isDeclaredIdentity } from '../application/shadow.ts';
import { sectionSaveResult } from '../contract.ts';
import { actionItemSource, changeActions, listActions, openActions, type ActionChange, type ActionTarget } from '../core/actions.ts';
import { correspondenceSections } from '../core/correspondence.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { deferDate, GtdError, type AreaSnapshot, type Project, type ProjectSnapshot, type ProjectStatus } from '../core/model.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { hasProjectCompanion, statusMoveDestination } from '../core/project-move-target.ts';
import { relationshipsHeading } from '../core/relationships.ts';
import { readThreadReferences } from '../core/thread-references.ts';
import { ActionChangedError } from '../core/threads.ts';
import type { ActionValues, BoundAction } from '../domain/action.ts';
import { sqliteProductionActionStore } from './action-sqlite.ts';
import { bindingId, productionActionRegistry, projectIdKey, type Attempt, type Binding, type HoldReason, type OwnedMove, type Registry } from './project-action-registry.ts';
import { pathKey } from './cohort-vault.ts';
import { areaFromNote, noteEvidence, projectFromNote, readVaultInventory, relativeFolder, vaultIdSchema, vaultRpc } from './obsidian.ts';
import type { StandaloneScope, StandaloneStore } from './standalone-sqlite.ts';
import { normalizedTodo, observeTodo, renderTodo, TodoSectionError, todoNewline } from './todo-section.ts';

const hash = noteEvidence.shape.hash;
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
const moveErrorEnvelope = z.object({ body: z.object({ ok: z.literal(false), error: z.object({
  code: z.enum(['invalid', 'conflict', 'handler_error', 'forbidden']),
  message: z.string(),
}) }) });
function moveRpcError(error: unknown) {
  if (error instanceof experimental_PluginRpcCallError) return error;
  // Stock BB's server SDK preserves RPC failures in its HTTP error body.
  return moveErrorEnvelope.safeParse(error).data?.body.error;
}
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
const inventoryLimit = 2000;
const inventoryMaxAge = 5 * 60_000;
const scopeOf = ({ source, root, projectsFolder, areasFolder }: Selected) => ({ source, root, projectsFolder, areasFolder });
const readMethods = new Set(['vaultLocations', 'vaultInventory', 'inventoryRevision', 'readNoteSection', 'readSectionTask',
  'readSectionLinks', 'noteEvidence', 'noteSaveReceipt', 'gtdVaultStatus', 'previewCorrespondencePatch', 'moveReceipt',
  'actionSaveReceipt', 'readPerson', 'listChildren', 'vaultDirectoryEvidence', 'gtdOwnershipScope', 'projectMoveEvidence', 'gtdExplicitMove']);
const linkWrites = new Set(['addSectionLink', 'moveSectionLink', 'editDatedSectionLinks']);
const linkHeading = z.enum(Object.values(correspondenceSections));
const sectionWriter = z.object({ expectedHash: hash, operationId: z.uuid(), heading: z.literal(relationshipsHeading) });
const areaSectionWriter = sectionWriter.extend({ heading: z.enum(['Standard', relationshipsHeading]) });
const todoWriter = z.object({ heading: z.string(), expectedHash: hash });
const propertyWriter = z.object({ expectedHash: hash, operationId: z.uuid(),
  set: z.strictObject({ area: z.unknown().optional() }).optional(), remove: z.array(z.literal('area')).optional() });
const deferDateWriter = z.object({ expectedHash: hash, operationId: z.uuid() }).and(z.union([
  z.object({ set: z.strictObject({ 'defer-until': z.iso.date() }), remove: z.never().optional() }),
  z.object({ remove: z.tuple([z.literal('defer-until')]), set: z.never().optional() }),
]));
const linkAdd = z.object({ expectedHash: hash, operationId: z.uuid(), heading: linkHeading });
const linkMove = z.object({ expectedHash: hash, operationId: z.uuid(), from: z.array(linkHeading).min(1), to: linkHeading });
const writes = new Set(['applyNoteChange', 'writeNoteSection', 'createNote', 'writeProperties', 'movePath',
  'savePersonAvatar', 'savePersonBio', 'replayLocalMutation', ...linkWrites]);
const overlap = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function touches(ownerPath: string, path: string) {
  return [ownerPath, ownerPath.slice(0, -3)].some(value => overlap(pathKey(value), pathKey(path)));
}
function overlapsOwner(a: string, b: string) {
  return touches(a, b) || touches(a, b.slice(0, -3));
}
function reason(error: unknown): HoldReason {
  if (error instanceof Hold) return error.reason;
  if (error instanceof TodoSectionError) return 'section';
  const refusal = moveRpcError(error);
  if (refusal?.code === 'conflict' || refusal?.code === 'handler_error' &&
      refusal.message === 'Inspect and resolve the note conflict before retrying.') return 'conflict';
  return 'unavailable';
}
function bindingOf(row: Registry): Binding {
  const { source, root, projectsFolder, areasFolder, path, fingerprint } = row;
  const target = { source, root, projectsFolder, areasFolder, path };
  return row.kind === 'area' ? { ...target, kind: 'area', areaId: row.areaId, fingerprint }
    : { ...target, projectId: row.projectId, fingerprint };
}

type MoveTarget = OwnedMove & { source: string; path: string; generation?: string };
export type OwnedProjectMove = {
  deliver: (step: 'note' | 'folder' | 'replay_note', dispatching: () => void) => Promise<unknown>;
  repairArea: (input: { expectedHash: string; operationId: string; area: string | string[] }, dispatching: () => void) => Promise<unknown>;
  verifyDestination: () => Promise<void>;
  settle: (moved: boolean, recordPlan: () => void) => Promise<void>;
};

export function projectActionOwnership(bb: BbPluginApi, select: () => Promise<Selection>,
  legacyEvidence: (binding: Binding, planId?: string, movingGeneration?: string) => LegacyEvidence,
  dispatch: <T>(run: () => Promise<T>) => Promise<T>,
  rebindAdmissions: (move: { planId: string; generation: string; source: string; path: string }) => void,
  standalone?: StandaloneStore,
  retireUndispatchedStatus?: (planId: string, source: string, path: string, generation?: string, checkOnly?: boolean) => string | undefined) {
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
  const ownsProject = (row: Registry) => standalone?.imported(row.generation) === true;
  const owner = (row: Registry) => ({ kind: ownerKind(row), id: row.generation });
  const current = (row: Registry): BoundAction[] => actions.queries.list(owner(row))
    .map(({ id, title, status, contexts }) => ({ id, title, status, contexts }));
  const activePath = ({ source, id }: Pick<ActionTarget, 'source' | 'id'>) => registry.activePath(source, pathKey(id));
  const moveFence = (source: string, path: string, ownPlan?: string) =>
    registry.activeBindings(source).some(row => row.move_destination && row.move_plan !== ownPlan &&
      (touches(row.path, path) || touches(row.move_destination, path)));
  const ownerFence = (source: string, path: string) =>
    registry.hasId(source, path) || registry.activeBindings(source).some(row => touches(row.path, path));
  const activeTarget = (target: ActionTarget) => {
    const row = activePath(target);
    return row?.path === target.id && target.kind === ownerKind(row) && !row.move ? row : undefined;
  };
  function dependentOwner(id: string, scope: string, original: ActionTarget): Registry | undefined {
    const request = find(id);
    if (!request || scope !== 'production:' + request.generation ||
        request.state !== 'applied' && request.state !== 'unchanged') return;
    const row = registry.generation(request.generation);
    if (row?.active && row.source === original.source && original.kind === ownerKind(row) &&
        (!row.move || current(row).some(action => action.id === request.action_id))) return row;
  }
  const route = (target: ActionTarget) => {
    if (moveFence(target.source, target.id)) return 'fenced' as const;
    const row = activePath(target);
    if (row) return target.kind === ownerKind(row) && target.id === row.path ? 'owned' as const : 'fenced' as const;
    return registry.hasId(target.source, target.id) ? 'fenced' as const : 'legacy' as const;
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
    if (note.properties.id !== bindingId(binding)) throw new Hold('binding');
    await scope(binding);
    return note;
  }
  const checkedSnapshot = (binding: Registry, signal: AbortSignal) =>
    checkedNote(binding, signal, () => snapshot(binding, signal));
  async function readIdentity(binding: Binding, signal: AbortSignal) {
    const evidence = await rpc('noteEvidence', noteInput(binding), signal);
    if (evidence === null) throw new Hold('binding');
    const note = noteEvidence.parse(evidence);
    if (note.properties.id !== bindingId(binding)) throw new Hold('binding');
    return note;
  }
  const checkedIdentity = (binding: Registry, signal: AbortSignal) =>
    checkedNote(binding, signal, () => readIdentity(binding, signal));
  async function verifyNext(binding: Binding, note: z.infer<typeof noteSnapshot>, signal: AbortSignal) {
    const { text } = z.object({ text: z.string().max(16000).nullable() }).parse(await rpc('readSectionTask',
      { vaultId: binding.source, path: binding.path, heading: 'TODO' }, signal));
    // The provider reads the first open item for a section. Area browsing
    // applies its existing rule for which items count as Next Actions.
    if ((openActions(note.section, 'project').find(row => row.next)?.text ?? null) !== text) throw new Hold('section');
  }
  async function inventory(selected: Selected, signal: AbortSignal, kind: OwnerKind = 'project') {
    const projectRoot = posix.join(selected.root, selected.projectsFolder);
    const folder = kind === 'area' ? posix.join(selected.root, selected.areasFolder) : projectRoot;
    const value = await readVaultInventory(bb.sdk, { vaultId: selected.source, root: selected.root,
      folders: [folder], metadataFolders: [folder], metadataDepth: kind === 'area' ? 1 : 2, fields: ['id'] }, signal);
    if (value.incomplete || value.notes.length > inventoryLimit || value.folders.length > inventoryLimit ||
        !value.folders.includes(folder)) throw new Hold('inventory');
    const paths = new Map<string, typeof value.notes>();
    const identities = new Map<string, typeof value.notes>();
    for (const entry of value.notes) {
      if ((kind === 'area' ? areaFromNote(folder, entry.path) : projectFromNote(folder, entry.path)) === null) continue;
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
    return { kind, paths, identities, folders, folder, projectRoot, notes: value.notes };
  }
  type Inventory = Awaited<ReturnType<typeof inventory>>;
  function identity(evidence: Inventory, path: string, expectedId?: string) {
    const rows = evidence.paths.get(pathKey(path));
    const note = rows?.[0];
    const id = note?.properties.id;
    const valid = evidence.kind === 'area' ? isDeclaredIdentity('area', id) : stableProjectId.safeParse(id).success;
    if (rows?.length !== 1 || note?.path !== path || note.malformed || typeof id !== 'string' || !valid ||
        expectedId !== undefined && id !== expectedId ||
        evidence.identities.get(projectIdKey(id))?.length !== 1) throw new Hold('binding');
    const companion = path.slice(0, -3);
    const companions = evidence.folders.get(pathKey(companion));
    if (companions && (companions.length !== 1 || companions[0] !== companion) ||
        evidence.folders.has(pathKey(path))) throw new Hold('binding');
    return { id, revision: digest([path, id, companions ?? []]) };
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
    const eligible = evidence.kind === 'area' ? !!area && area !== 'invalid' && !projectLanding : projectLanding;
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
  async function recheck({ binding, note }: Review, signal: AbortSignal) {
    const last = await guard(binding, signal, ownerKind(binding));
    if (last.pending) throw new Hold('legacy_pending');
    await verifyNext(binding, note, signal);
    const repeated = await snapshot(binding, signal);
    if (last.fingerprint !== binding.fingerprint || digest(repeated) !== digest(note) || repeated.properties.id !== bindingId(binding))
      throw new Hold('revision_changed');
  }
  function view(row: Registry) {
    const items = current(row);
    const text = hasActionProjection(items, row.baseline.actions)
      ? renderTodo(row.baseline, items) : row.baseline.text;
    return { text, hash: digest([row.generation, row.kind === 'area' || ownsProject(row) ? text : row.baseline.hash, items]) };
  }
  const completionVersion = (row: Registry) => digest([row.generation, view(row).text]);
  async function observe(row: Registry, note: Awaited<ReturnType<typeof snapshot>>, signal: AbortSignal) {
    if (note.sectionMissing && !row.baseline.missing) throw new Hold('section');
    const section = { text: note.section, newline: note.sectionNewline, missing: note.sectionMissing };
    if (row.kind === 'area' || ownsProject(row)) {
      const baseline = row.baseline.newline === undefined
        ? normalizedTodo(row.baseline.text, section.newline ?? todoNewline(section.text)) : row.baseline.text;
      if (section.missing !== row.baseline.missing || section.text !== baseline) throw new Hold('observation');
      if (note.hash === row.baseline.hash) return row;
      const updated = { ...row, baseline: { ...row.baseline, ...section, hash: note.hash } };
      put(updated);
      return updated;
    }
    const project = projectFromNote(posix.join(row.root, row.projectsFolder), row.path);
    if (project && project !== 'invalid' && project.status !== 'active' &&
        (section.missing !== row.baseline.missing ||
          normalizedTodo(row.baseline.text, section.newline ?? todoNewline(section.text)) !== section.text))
      throw new Hold('observation');
    const rows = observeTodo(note.section, note.sectionNewline);
    if (note.hash === row.baseline.hash) {
      if (section.text === row.baseline.text && section.newline === row.baseline.newline &&
          section.missing === row.baseline.missing) return row;
      // An older saved attempt may have retained the draft before provider
      // newline normalisation. Refill the bytes for the same verified revision.
      if (normalizedTodo(row.baseline.text, note.sectionNewline ?? todoNewline(note.section)) !== note.section)
        throw new Hold('observation');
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
        // A missing title with a new title could be a rename. A pending
        // deletion must never follow an inferred binding to different text.
        if (!observed) {
          const titles = new Set(baseline.actions.map(action => action.title));
          if (rows.some(({ value }) => !titles.has(value.title))) throw new Hold('observation');
        }
        const before = observed && observeTodo(baseline.text, baseline.newline).find(({ value }) => value.title === target.title);
        if (observed && !before) throw new Hold('observation');
        if (observed && before && actionItemSource(baseline.text, before.span) !== actionItemSource(section.text, observed.span)) {
          // Restore the original action before reconciling the edited item.
          const restored = actions.commands.execute({ kind: 'edit', restore: true, patch: {},
            owner: owner(row), actionId: target.id, requestId: `production:${row.generation}:restore:${request.id}` });
          if (!('actionId' in restored)) throw new Hold('observation');
          settle(request.id, 'needs_attention');
          restoredDelete = true;
        }
      }
      const result = actions.commands.execute({ kind: 'reconcile', requestId: `production:${row.generation}:observe:${observation}`,
        owner: owner(row), baseline: row.baseline.actions, actions: rows.map(row => row.value) });
      if (!('baseline' in result) || !result.baseline) throw new Hold('observation');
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
    if (readback && (readback.hash !== savedHash || readback.properties.id !== bindingId(row) || readback.sectionMissing ||
        normalizedTodo(attempt.text, readback.sectionNewline ?? todoNewline(readback.section)) !== readback.section))
      throw new Hold('receipt');
    await scope(row);
    confirmAttempt(row, attempt, request, savedHash, readback?.section ?? attempt.text, readback?.sectionNewline);
  }
  async function syncDelivery(row: Registry, signal: AbortSignal, evidence?: Inventory, areaReceipt?: ReceiptCheck | Hold) {
    if (row.identityHeld) throw new Hold('binding');
    if (row.kind === 'area') {
      await scope(row);
      identity(evidence ?? await inventory(row, signal, 'area'), row.path, row.areaId);
    }
    if (row.attempt) {
      if (areaReceipt instanceof Hold) throw areaReceipt;
      await scope(row);
      await directory(row, signal);
      await settleAttempt(row, row.attempt, signal, true, areaReceipt);
    }
    row = registry.generation(row.generation)!;
    const observed = await checkedSnapshot(row, signal);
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
    checkInventory?: (row: Registry) => { incomplete: boolean; evidence?: Inventory }) {
    try {
      const areaReceipt = row.kind === 'area' && row.attempt
        ? await recoverAreaReceipt(row, row.attempt, signal).catch(error => new Hold(reason(error))) : undefined;
      const audit = checkInventory?.(registry.generation(row.generation)!);
      await syncDelivery(registry.generation(row.generation)!, signal, audit?.evidence, areaReceipt);
      const next = registry.generation(row.generation)!;
      if (audit?.incomplete) recordHold(next, 'inventory');
      else if (next.hold && next.hold !== 'inventory') put({ ...next, hold: undefined });
      return true;
    } catch (error) {
      recordHold(registry.generation(row.generation)!, reason(error));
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
        if (result.status === 'committed' && ownsProject(ready)) standalone?.touchProject(ready.generation);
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
    const record = target.kind === 'project' ? standalone?.resolve(target) : undefined;
    const row = record && registry.generation(record.generation);
    if (row?.active && row.path === record?.path && ownsProject(row)) return row;
  }
  function initializeLocalActions(selected: StandaloneScope, id: string, generation: string) {
    const seeded = actions.commands.execute({ kind: 'reconcile', requestId: `production:${generation}:observe:1`,
      owner: { kind: 'project', id: generation }, actions: [] });
    if (!('baseline' in seeded) || !seeded.baseline) throw new Hold('section');
    put({ ...scopeOf(selected), path: id, projectId: id, generation, active: true, localOnly: true,
      fingerprint: digest(id), observation: 1, baseline: { hash: digest(''), actions: [], text: '', newline: '\n', missing: true } });
  }
  async function projectionPath(target: ActionTarget, signal: AbortSignal) {
    if (!standalone?.scope() || target.kind !== 'project') return target.id;
    const row = localRow(target);
    if (!row || row.localOnly || row.move) throw new Hold('binding');
    await checkedIdentity(row, signal);
    const after = localRow(target);
    if (!after || after.generation !== row.generation || after.path !== row.path || after.move) throw new Hold('binding');
    return row.path;
  }
  function localActions(target: ActionTarget, signal: AbortSignal) {
    signal.throwIfAborted();
    const row = localRow(target);
    if (row) return { ...view(row), ids: current(row).map(action => action.id) };
  }
  function changeLocal(id: string, target: ActionTarget, input: Change, signal: AbortSignal, saveRequired = false,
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
    if (saveRequired && row.localOnly) return 'unavailable' as const;
    if (saveRequired && pending(row.generation)) return 'pending' as const;
    const result = commitAction(row, id, input, fingerprint, signal, saveRequired ? 'pending' : 'local');
    if (typeof result === 'string') return result;
    previous?.(result.previousStatus, completionVersion(row));
    return find(id)!.state;
  }
  const change = (id: string, target: ActionTarget, input: Change, signal: AbortSignal,
    previous?: (status: Status | undefined, completionVersion: string) => void) => {
    const bound = activeTarget(target);
    const prior = find(id);
    // A request ID still belongs to its original command after release.
    const fields = { ...input, source: undefined, id: undefined, kind: undefined };
    const fingerprint = digest([target.source, target.kind, target.id, fields]);
    if (prior && prior.fingerprint !== fingerprint) return Promise.resolve('changed' as const);
    if (prior && prior.state !== 'pending') return Promise.resolve(prior.state);
    const generation = prior?.generation ?? bound?.generation;
    if (!generation) return Promise.resolve('unavailable' as const);
    return serial(generation, async () => {
      const row = registry.generation(generation);
      const prior = find(id);
      if (prior) {
        if (prior.fingerprint !== fingerprint) return 'changed' as const;
        if (prior.state === 'pending' && row?.active && !row.move && prior.generation === generation) await syncOrHold(row, signal);
        return find(id)!.state;
      }
      if (!row?.active || row.move || row.path !== target.id || bound?.generation !== generation ||
          !await syncOrHold(row, signal) || pending(generation)) return 'unavailable' as const;
      const ready = registry.generation(generation)!;
      // Legacy direct writers used the public request ID for the Obsidian save.
      // Preserve it even when GTD's bounded legacy evidence index has pruned it.
      if (id.startsWith('direct:') && await readReceipt(ready, id.slice('direct:'.length), signal))
        return 'needs_attention' as const;
      const later = find(id);
      if (later) return later.fingerprint === fingerprint ? later.state : 'changed' as const;
      const result = commitAction(ready, id, input, fingerprint, signal, 'pending');
      if (typeof result === 'string') return result;
      if (find(id)!.state === 'pending') await syncOrHold(ready, signal);
      if (find(id)!.state === 'applied') previous?.(result.previousStatus, completionVersion(registry.generation(generation)!));
      return find(id)!.state;
    });
  };
  const read = async (target: ActionTarget, signal: AbortSignal): Promise<{ text: string; hash: string; ids?: string[] }> => {
    const selected = await selection();
    const before = activeTarget(target);
    if (!before || digest(selected) !== digest(scopeOf(before))) throw new Hold('scope');
    await refreshAccess(selected, false);
    signal.throwIfAborted();
    const after = await selection();
    const row = activeTarget(target);
    if (!row || row.generation !== before.generation) throw new Hold('binding');
    if (digest(after) !== digest(scopeOf(row))) throw new Hold('scope');
    assertAccess(row);
    if (row.kind === 'area' && row.identityHeld) throw new Hold('binding');
    return view(row);
  };
  const held = (stage: 'activate' | 'release' | 'sync', path: string, error: unknown) => {
    const category = reason(error);
    bb.log.warn(`GTD ownership stage=${stage} outcome=held reason=${category}`);
    return { state: 'held', path, reason: category } as const;
  };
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

  function moveOwner(source: string, path: string, destination: string, planId?: string) {
    if (moveFence(source, path, planId) || moveFence(source, destination, planId)) throw new Hold('pending');
    const row = activePath({ source, id: path });
    if (row?.kind === 'area' || (row?.path !== path && ownerFence(source, path)) ||
        registry.activeBindings(source).some(owner => owner.path !== row?.path && overlapsOwner(owner.path, destination)))
      throw new Hold('binding');
    return row;
  }

  function vacant(evidence: Inventory, path: string) {
    const keys = [pathKey(path), pathKey(path.slice(0, -3))];
    return !keys.some(key => evidence.folders.has(key) ||
      evidence.notes.some(note => overlap(pathKey(note.path), key)));
  }

  function settledTodo(row: Registry) {
    if (row.attempt || pending(row.generation)) throw new Hold('pending');
    if (row.identityHeld) throw new Hold('binding');
    if (row.hold) throw new Hold(row.hold);
    if (hasActionProjection(current(row), row.baseline.actions)) throw new Hold('observation');
  }

  async function checkMoveTodo(row: Registry, path: string, signal: AbortSignal, expectedHash?: string) {
    const target = { ...row, path };
    const note = await snapshot(target, signal);
    if (note.properties.id !== bindingId(row)) throw new Hold('binding');
    if (expectedHash !== undefined && note.hash !== expectedHash) throw new Hold('revision_changed');
    if (note.section !== row.baseline.text || note.sectionMissing !== row.baseline.missing ||
        row.baseline.newline !== undefined && note.sectionNewline !== row.baseline.newline)
      throw new Hold('observation');
    await verifyNext(target, note, signal);
    const repeated = await snapshot(target, signal);
    if (digest(repeated) !== digest(note)) throw new Hold('revision_changed');
    return note;
  }

  function checkMoveLocal(row: Registry, destination: string, planId?: string) {
    if (moveOwner(row.source, row.path, destination, planId)?.generation !== row.generation) throw new Hold('binding');
    assertAccess(row);
    const targets = [row, { ...row, path: destination }];
    const movingGeneration = row.move && row.move.planId === planId ? row.generation : undefined;
    if (targets.some(target => legacyEvidence(target, planId, movingGeneration).held ||
      [...enteredWrites].some(write => write.source === row.source &&
        (touches(target.path, write.path) || write.destination && touches(target.path, write.destination)))))
      throw new Hold('legacy_pending');
  }

  async function checkMoveAccess(row: Registry, destination: string, signal: AbortSignal) {
    await scope(row);
    for (const target of [row, { ...row, path: destination }]) {
      const access = await guard(target, signal);
      if (access.fingerprint !== row.fingerprint) throw new Hold('scope');
      if (access.pending) throw new Hold('legacy_pending');
    }
    await directory(row, signal);
  }

  async function checkMoveStart(row: Registry, destination: string, paired: boolean, signal: AbortSignal,
    expectedHash?: string, planId?: string, evidence?: Inventory) {
    if (!row.move || !ownsProject(row)) settledTodo(row);
    await checkMoveAccess(row, destination, signal);
    evidence ??= await inventory(row, signal);
    identity(evidence, row.path, bindingId(row));
    if (evidence.folders.has(pathKey(row.path.slice(0, -3))) !== paired) throw new Hold('binding');
    if (!vacant(evidence, destination)) throw new Hold('binding');
    await checkMoveTodo(row, row.path, signal, expectedHash);
    await scope(row);
    signal.throwIfAborted();
    checkMoveLocal(row, destination, planId);
  }

  async function reviewMove(source: string, path: string, destination: string, paired: boolean, expectedHash: string, signal: AbortSignal) {
    const row = moveOwner(source, path, destination);
    if (!row) return;
    await serial(row.generation, async () => {
      const current = moveOwner(source, path, destination);
      if (current?.generation !== row.generation) throw new Hold('binding');
      await checkMoveStart(current, destination, paired, signal, expectedHash);
    });
  }

  async function runMove<T>(target: MoveTarget, signal: AbortSignal, start: boolean,
    journal: (generation: string) => void, run: (move?: OwnedProjectMove) => Promise<T>) {
    const { source, path, generation, ...move } = target;
    const row = moveOwner(source, path, move.destination, move.planId);
    if (!row && !generation) return run();
    if (row && ownsProject(row) && !standalone?.ownsPlan(move.planId)) throw new Hold('binding');
    if (!row || generation !== undefined && generation !== row.generation) throw new Hold('binding');
    return serial(row.generation, async () => {
      const current = () => {
        const active = moveOwner(source, path, move.destination, move.planId);
        if (active?.generation !== row.generation) throw new Hold('binding');
        return active;
      };
      let original = current();
      if (original.move) {
        if (generation !== original.generation || digest(original.move) !== digest(move)) throw new Hold('binding');
      } else {
        if (generation) throw new Hold('binding');
        if (!start) return run();
        await checkMoveStart(original, move.destination, !!move.folderOperation, signal, move.expectedHash, move.planId);
        original = current();
        db.transaction(() => {
          journal(original.generation);
          put({ ...original, move });
        }).immediate();
      }

      const stillBound = () => {
        const active = current();
        if (!active.move || digest(active.move) !== digest(move) || digest(bindingOf(active)) !== digest(bindingOf(original)))
          throw new Hold('binding');
        if (!ownsProject(active)) settledTodo(active);
        return active;
      };
      // This capability exists only inside the owner lock. Ordinary SDK writes
      // continue to hit the two-endpoint fence, even if they supply a move ID.
      const verifyDestination = async () => {
        const active = stillBound();
        identity(await inventory(active, signal), move.destination, bindingId(active));
        await checkMoveTodo(active, move.destination, signal);
      };
      const checkedWrite = async (method: string, input: Parameters<typeof vaultRpc>[2], atDestination: boolean, dispatching: () => void) => {
        const active = stillBound();
        if (atDestination) {
          await scope(active);
          await directory(active, signal);
          await verifyDestination();
        } else {
          // A recorded fence can survive a restart before the first dispatch.
          await checkMoveStart(active, move.destination, !!move.folderOperation, signal, move.expectedHash, move.planId);
        }
        await scope(active);
        signal.throwIfAborted();
        stillBound();
        dispatching();
        return rpc(method, input, signal);
      };
      return run({
        deliver(step, dispatching) {
          if (step === 'folder') {
            if (!move.folderOperation) throw new Hold('binding');
            return checkedWrite('movePath', { vaultId: source, path: path.slice(0, -3), destination: move.destination.slice(0, -3),
              kind: 'folder', operationId: move.folderOperation }, true, dispatching);
          }
          return checkedWrite(step === 'replay_note' ? 'replayLocalMutation' : 'movePath', {
            vaultId: source, path, destination: move.destination, operationId: move.planId, kind: 'note',
            expectedHash: move.expectedHash, ...(step === 'replay_note' && { type: 'move' }),
          }, false, dispatching);
        },
        repairArea({ expectedHash, operationId, area }, dispatching) {
          return checkedWrite('writeProperties', { vaultId: source, path: move.destination, expectedHash, operationId,
            set: { area } }, true, dispatching);
        },
        verifyDestination,
        async settle(moved, recordPlan) {
          const active = stillBound();
          const location = moved ? move.destination : path;
          const empty = moved ? path : move.destination;
          await checkMoveAccess(active, move.destination, signal);
          const evidence = await inventory(active, signal);
          identity(evidence, location, bindingId(active));
          if (!vacant(evidence, empty) || evidence.folders.has(pathKey(location.slice(0, -3))) !== !!move.folderOperation)
            throw new Hold('binding');
          const note = await checkMoveTodo(active, location, signal, moved ? undefined : move.expectedHash);
          await scope(active);
          signal.throwIfAborted();
          checkMoveLocal(stillBound(), move.destination, move.planId);
          db.transaction(() => {
            put({ ...active, path: location, move: undefined,
              baseline: { ...active.baseline, hash: note.hash, newline: note.sectionNewline } });
            standalone?.settlePlan(active.generation, move.planId, move.destination, moved, !!move.folderOperation);
            rebindAdmissions({ planId: move.planId, generation: active.generation, source, path: location });
            recordPlan();
          }).immediate();
          lastInventory.delete('project');
        },
      });
    });
  }

  async function moveReadiness(path: string, status: ProjectStatus, signal: AbortSignal) {
    const blocked = (reason: string) => {
      bb.log.warn(`GTD ownership stage=move_readiness outcome=held reason=${reason}`);
      return { state: 'held' as const, reason };
    };
    try {
      const selected = await selection();
      if (moveFence(selected.source, path)) return blocked('pending');
      const target = { kind: 'project' as const, source: selected.source, id: path };
      const row = activeTarget(target);
      if (!row) return blocked('not_owned');
      return await serial(row.generation, async () => {
        if (activeTarget(target)?.generation !== row.generation) throw new Hold('binding');
        const active = registry.generation(row.generation)!;
        settledTodo(active);
        const evidence = await inventory(selected, signal);
        const entries = new Set([...evidence.folders.values()].flat().concat(evidence.notes.map(note => note.path)));
        const move = statusMoveDestination(evidence.projectRoot, path, status, entries);
        if (move.reason) return blocked(move.reason);
        const destination = move.stem + '.md';
        if (destination === path) return blocked('already_at_destination');
        if (!relativeFolder.safeParse(destination).success) return blocked('invalid_destination');
        if (!vacant(evidence, destination)) return blocked('destination_occupied');
        const paired = hasProjectCompanion(path, entries);
        const threads = await readThreadReferences(bb.sdk, row.source, signal, false);
        if (threads.warnings.length) return blocked('thread_coverage');
        if (threads.refs.some(ref => pathKey(ref.id) === pathKey(destination))) return blocked('destination_referenced');
        if (threads.refs.filter(ref => ref.id === path).length > 20) return blocked('too_many_linked_threads');
        await checkMoveStart(active, destination, paired, signal, undefined, undefined, evidence);
        return { state: 'ready' as const, provider: 'ok' as const, companion: paired ? 'present' as const : 'absent' as const };
      });
    } catch (error) { return blocked(reason(error)); }
  }

  function checkRelease(row: Registry | undefined, path: string, kind: OwnerKind, result?: Review) {
    if (row?.path !== path || ownerKind(row) !== kind) throw new Hold('binding');
    if (row.move || row.attempt || pending(row.generation)) throw new Hold('pending');
    if (result?.note.sectionMissing && !row.baseline.missing) throw new Hold('section');
    if (result && (digest(bindingOf(row)) !== digest(result.binding) || result.note.hash !== row.baseline.hash ||
        hasActionProjection(current(row), row.baseline.actions) ||
        digest(result.values) !== digest(row.baseline.actions.map(({ title, status, contexts }) => ({ title, status, contexts })))))
      throw new Hold('observation');
    if (result && row.kind === 'area' && (result.note.section !== row.baseline.text || result.note.sectionMissing !== row.baseline.missing))
      throw new Hold('observation');
    return row;
  }
  function checkActivation(binding: Binding) {
    const active = registry.activeBindings(binding.source);
    if (moveFence(binding.source, binding.path) ||
        active.some(row => overlapsOwner(row.path, binding.path) || row.project_key === projectIdKey(bindingId(binding))))
      throw new Hold('active_owner_exists');
    if (active.length >= inventoryLimit) throw new Hold('inventory');
  }
  function activate(result: Review) {
    const { binding, note, values } = result;
    return db.transaction(() => {
      checkActivation(binding);
      assertAccess(binding);
      const generation = randomUUID();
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
  const explicitMove = z.object({
    vaultId: vaultIdSchema, operationId: z.uuid(), path: relativeFolder, destination: relativeFolder,
    outcome: z.literal('moved_locally_pending_sync'), kind: z.enum(['note', 'folder']), expectedHash: hash.optional(),
  });
  async function adoptProjectMove(target: ActionTarget, signal: AbortSignal, operationId?: string, folderOperationId?: string) {
    const generation = localRow(target)?.generation;
    if (!standalone || !generation) return { state: 'unavailable' as const };
    return serial(generation, async () => {
      const row = localRow(target);
      const catalog = standalone.byGeneration(generation);
      if (!row || row.generation !== generation || !catalog) return { state: 'unavailable' as const };
      if (operationId) {
        const prior = standalone.statusRequest(operationId);
        if (prior?.origin === 'obsidian' && prior.projectId === catalog.project.id)
          return { state: 'already_recorded' as const, status: prior.status };
        if (prior) return { state: 'unavailable' as const };
      }
      try {
        if (row.attempt || pending(row.generation) || row.move &&
            !retireUndispatchedStatus?.(row.move.planId, row.source, row.path, row.generation, true)) throw new Hold('pending');
        await scope(row);
        await directory(row, signal);
        const from = row.path;
        const evidence = await inventory(row, signal);
        if (evidence.paths.has(pathKey(from))) {
          identity(evidence, from, bindingId(row));
          return { state: 'unchanged' as const };
        }
        const candidates = evidence.identities.get(projectIdKey(bindingId(row)));
        if (candidates?.length !== 1) throw new Hold('binding');
        const to = candidates[0].path;
        identity(evidence, to, bindingId(row));
        if (posix.basename(to) !== posix.basename(from) || !vacant(evidence, from)) throw new Hold('binding');
        const status = projectFromNote(evidence.projectRoot, to);
        const previous = projectFromNote(evidence.projectRoot, from);
        if (!status || status === 'invalid' || status.status !== 'active' && status.status !== 'done' ||
            !previous || previous === 'invalid' || previous.status === status.status) throw new Hold('binding');
        const readOrigin = (path: string, id?: string) => rpc('gtdExplicitMove', {
          vaultId: row.source, path, ...(id && { operationId: id }),
        }, signal).then(result => explicitMove.nullable().parse(result));
        const proof = await readOrigin(from, operationId);
        if (!proof || proof.vaultId !== row.source || proof.path !== from || proof.destination !== to ||
            operationId && proof.operationId !== operationId || proof.kind !== 'note' || proof.expectedHash !== row.baseline.hash)
          throw new Hold('receipt');
        const folder = catalog.companion ? await readOrigin(from.slice(0, -3), folderOperationId) : null;
        if (catalog.companion && (!folder || folder.vaultId !== row.source || folder.path !== from.slice(0, -3) ||
            folder.destination !== to.slice(0, -3) || folder.kind !== 'folder' ||
            folderOperationId && folder.operationId !== folderOperationId)) throw new Hold('receipt');
        if (evidence.folders.has(pathKey(to.slice(0, -3))) !== catalog.companion) throw new Hold('binding');
        await checkMoveAccess(row, to, signal);
        const verified = await checkMoveTodo(row, to, signal);
        const last = await inventory(row, signal);
        identity(last, to, bindingId(row));
        if (!vacant(last, from) || last.folders.has(pathKey(to.slice(0, -3))) !== catalog.companion ||
            digest(registry.generation(row.generation)) !== digest(row)) throw new Hold('revision_changed');
        await scope(row);
        if (digest(await readOrigin(from, proof.operationId)) !== digest(proof) ||
            folder && digest(await readOrigin(folder.path, folder.operationId)) !== digest(folder)) throw new Hold('receipt');
        signal.throwIfAborted();
        const result = standalone.acceptMove({ requestId: proof.operationId, projectId: catalog.project.id,
          status: status.status as 'active' | 'done', origin: 'obsidian' }, from, to,
        planId => !row.move || row.move.planId === planId
          ? retireUndispatchedStatus?.(planId, row.source, from, row.move && row.generation) : undefined,
        planId => {
          if (digest(registry.generation(row.generation)) !== digest(row)) throw new Hold('revision_changed');
          if (row.move && row.move.planId !== planId || pending(row.generation) ||
              [row, { ...row, path: to }].some(binding =>
                legacyEvidence(binding, planId).held)) throw new Hold('pending');
          put({ ...row, path: to, move: undefined, hold: undefined, identityHeld: undefined,
            baseline: { ...row.baseline, hash: verified.hash, newline: verified.sectionNewline } });
        });
        if (result.state === 'blocked') throw new Hold('binding');
        if (result.state === 'held') throw new Hold('pending');
        if (result.state !== 'already_recorded') {
          lastInventory.delete('project');
          identityHeldAt.delete(row.generation);
        }
        return result;
      } catch (error) {
        const category = reason(error);
        // Existing delivery or disconnected scope leaves the catalog available.
        if (category !== 'pending') recordHold(registry.generation(row.generation)!, category);
        return { state: 'needs_attention' as const, reason: category };
      }
    });
  }

  async function importStandalone(readCatalog: (selected: Selected, signal: AbortSignal) =>
    Promise<{ projects: ProjectSnapshot; areas: AreaSnapshot }>,
    retainHistory: (scope: Selected) => void, signal: AbortSignal, revision?: string) {
    if (!standalone) throw new Hold('unavailable');
    const installed = standalone.catalog();
    if (installed) return installed.revision === revision
      ? { state: 'imported' as const, revision, projects: standalone.records().length }
      : { state: 'already_imported' as const };
    try {
      const selected = await selection();
      const { projects: snapshot, areas } = await readCatalog(selected, signal);
      const evidence = await inventory(selected, signal);
      if (!snapshot.complete || snapshot.source.id !== selected.source ||
          snapshot.projects.length !== evidence.paths.size) throw new Hold('inventory');
      const candidates: { project: Project; checked: Review; row: Registry | undefined }[] = [];
      for (const project of snapshot.projects) {
        signal.throwIfAborted();
        const checked = await inspect(selected, evidence, project.id, signal);
        const row = activeTarget({ kind: 'project', source: selected.source, id: project.id });
        if (row) {
          settledTodo(row);
          if (digest(bindingOf(row)) !== digest(checked.binding) ||
              checked.note.section !== row.baseline.text || checked.note.sectionMissing !== row.baseline.missing) throw new Hold('observation');
        } else checkActivation(checked.binding);
        await recheck(checked, signal);
        candidates.push({ project, checked, row });
      }
      const lastInventory = await inventory(selected, signal);
      const last = await readCatalog(selected, signal);
      if (!last.projects.complete || digest(last.projects.projects) !== digest(snapshot.projects) ||
          last.areas.complete !== areas.complete || digest(last.areas.areas) !== digest(areas.areas) ||
          digest(await selection()) !== digest(selected)) throw new Hold('revision_changed');
      const scope = { ...selected, ...(areas.complete && areas.source.id === selected.source && { areas: areas.areas }) };
      const review = digest([scope, candidates.map(({ project, checked, row }) => [
        project, checked.binding, checked.note.hash, checked.legacyRevision, checked.identityRevision, row?.generation, row?.baseline.actions,
      ])]);
      for (const { checked } of candidates) {
        const { binding } = checked;
        if (identity(lastInventory, binding.path, bindingId(binding)).revision !== checked.identityRevision ||
            legacyEvidence(binding).revision !== checked.legacyRevision) throw new Hold('revision_changed');
      }
      if (!revision) return { state: 'reviewed' as const, revision: review, projects: candidates.length };
      if (review !== revision) throw new Hold('revision_changed');
      for (const { checked } of candidates) {
        await directory(checked.binding, signal);
        await recheck(checked, signal);
      }
      if (digest(await selection()) !== digest(selected)) throw new Hold('revision_changed');
      signal.throwIfAborted();
      standalone.importCatalog(scope, review, () => {
        const imported = candidates.map(({ project, checked, row }) => {
          if (legacyEvidence(checked.binding).held) throw new Hold('legacy_pending');
          const { generation } = row ?? activate(checked);
          const deferUntil = project.status === 'deferred' ? deferDate.safeParse(checked.note.properties['defer-until']).data ?? null : undefined;
          return { project: { ...project, id: bindingId(checked.binding), deferUntil }, generation, path: project.id,
            companion: lastInventory.folders.has(pathKey(project.id.slice(0, -3))) };
        });
        retainHistory(selected);
        return imported;
      });
      return { state: 'imported' as const, revision: review, projects: candidates.length };
    } catch (error) {
      const category = reason(error);
      bb.log.warn(`GTD standalone stage=import outcome=held reason=${category}`);
      return { state: 'held' as const, reason: category };
    }
  }
  async function control(mode: 'activate' | 'release', paths: string[], revisions: string[] | undefined, signal: AbortSignal,
    kind: OwnerKind = 'project') {
    const perPath = async <T>(run: (path: string, index: number) => Promise<T>) => {
      const results: (T | ReturnType<typeof held>)[] = [];
      // Cap simultaneous Desktop requests as well as the number of reviewed paths.
      for (let i = 0; i < paths.length; i += 4)
        results.push(...await Promise.all(paths.slice(i, i + 4).map(async (path, j) => {
          try { return await run(path, i + j); }
          catch (error) { return held(mode, path, error); }
        })));
      return results;
    };
    const summary = <T extends { state: string }>(results: T[]) => results.length === 1 ? results[0]
      : { state: 'batch' as const, results };
    try {
      const selected = await selection();
      const readInventory = () => inventory(selected, signal, kind);
      const first = await readInventory();
      const inspected = await perPath(async path => {
        const row = activePath({ source: selected.source, id: path });
        if (mode === 'release') checkRelease(row, path, kind);
        else if (row) throw new Hold('active_owner_exists');
        const result = await inspect(selected, first, path, signal);
        if (mode === 'activate') checkActivation(result.binding);
        return { state: 'candidate' as const, result };
      });
      if (!inspected.some(row => row.state === 'candidate'))
        return summary(inspected.filter(row => row.state === 'held'));
      const last = await readInventory();
      if (digest(await selection()) !== digest(selected)) throw new Hold('revision_changed');
      return summary(await perPath(async (path, index) => {
        const candidate = inspected[index];
        if (candidate.state === 'held') return candidate;
        const result = candidate.result;
        const { binding, note, identityRevision } = result;
        if (identity(last, path, bindingId(binding)).revision !== identityRevision) throw new Hold('revision_changed');
        // Another owner's review or activation leaves this revision valid.
        const generation = registry.path(path, selected.source)[0]?.generation ?? null;
        const reviewRevision = digest([mode, binding, note.hash, result.legacyRevision, identityRevision, generation]);
        if (revisions) {
          if (revisions[index] !== reviewRevision) throw new Hold('revision_changed');
          if (mode === 'activate') await directory(binding, signal);
        }
        await recheck(result, signal);
        await scope(binding);
        const legacy = legacyEvidence(binding);
        if (legacy.held) throw new Hold('legacy_pending');
        if (mode === 'release' && standalone?.resolve({ source: binding.source, id: path })) throw new Hold('active_owner_exists');
        const row = mode === 'release' ? checkRelease(activePath({ source: selected.source, id: path }), path, kind, result) : undefined;
        if (legacy.revision !== result.legacyRevision) throw new Hold('revision_changed');
        if (!revisions) return { state: 'reviewed' as const, ...binding, baselineHash: note.hash, reviewRevision };
        signal.throwIfAborted();
        if (!row) {
          const activated = activate(result);
          lastInventory.delete(kind);
          return activated;
        }
        const released = { ...row, active: false, hold: undefined, identityHeld: undefined };
        put(released);
        identityHeldAt.delete(row.generation);
        return statusRow(released);
      }));
    } catch (error) {
      return summary(paths.map(path => held(mode, path, error)));
    }
  }

  function checkLegacyId(vaultId: string, properties: Record<string, unknown>) {
    if (typeof properties.id === 'string' && registry.hasId(vaultId, properties.id)) {
      bb.log.warn('GTD ownership stage=legacy_todo outcome=blocked reason=binding');
      throw new GtdError('invalid_source');
    }
  }
  async function checkLegacyTodo({ vaultId, path, expectedHash }: { vaultId: string; path: string; expectedHash: string }, signal: AbortSignal) {
    if (moveFence(vaultId, path)) throw new GtdError('invalid_source');
    if (!registry.activeBindings(vaultId).length) return;
    const evidence = await rpc('noteEvidence', { vaultId, path, requireUnconflicted: true }, signal)
      .then(value => noteEvidence.parse(value)).catch(() => { throw new GtdError('source_unavailable'); });
    // The receiving writer's CAS protects the exact bytes whose ID we inspected.
    checkLegacyId(vaultId, evidence.properties);
    if (moveFence(vaultId, path)) throw new GtdError('invalid_source');
    if (evidence.hash !== expectedHash) throw new ActionChangedError();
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
        try {
          if (bindings.length && (options.method === 'applyNoteChange' || options.method === 'writeNoteSection' ||
              options.method === 'replayLocalMutation' && raw?.type === 'section')) {
            const todo = todoWriter.safeParse(change);
            if (todo.success && todo.data.heading.toLowerCase() === 'todo') {
              // Obsidian settles prior receipts first and checks the exclusions
              // on the exact bytes admitted by the CAS for a fresh write.
              if (options.method === 'applyNoteChange' && options.input && typeof options.input === 'object' && !Array.isArray(options.input)) {
                const projects = bindings.filter(row => row.kind === 'project').map(row => row.project_key);
                const areas = bindings.filter(row => row.kind === 'area').map(row => row.project_key);
                // The pilot Obsidian contract accepts the singular Project field only.
                const exclusion: Record<string, string | string[]> = projects.length === 1 ? { excludedProjectId: projects[0] }
                  : projects.length ? { excludedProjectIds: projects } : {};
                if (areas.length) exclusion.excludedAreaIds = areas;
                return await bb.sdk.plugins.callRpc({ ...options, input: { ...options.input, ...exclusion } });
              }
              await checkLegacyTodo({ vaultId, path, expectedHash: todo.data.expectedHash }, signal);
            }
          }
          return await call();
        } finally { enteredWrites.delete(entered); }
      }
      const format = options.method === 'writeNoteSection' ? sectionWriter
        : options.method === 'writeProperties' ? propertyWriter
          : options.method === 'addSectionLink' ? linkAdd
            : linkWrites.has(options.method) ? linkMove : undefined;
      const row = touching.length === 1 ? registry.activePath(vaultId, pathKey(path)) : undefined;
      const input = options.input;
      if (row?.kind === 'area' && row.path === path && options.method === 'writeNoteSection' &&
          input && typeof input === 'object' && !Array.isArray(input) && areaSectionWriter.safeParse(input).success)
        return serial(row.generation, () => bb.sdk.plugins.callRpc({ ...options, input: { ...input, preserveTodo: true } }));
      const allowed = format?.safeParse(raw).success ||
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

  async function audit(selected: Selected, fingerprint: string, signal: AbortSignal, fresh: boolean, kind: OwnerKind) {
    const key = digest([selected, fingerprint]);
    const startedAt = performance.now();
    const previous = lastInventory.get(kind);
    if (!fresh && previous?.key === key && startedAt - previous.checkedAt < inventoryMaxAge) return previous;
    lastInventory.delete(kind);
    try {
      // Leave time for checked delivery even when the catalog stalls.
      const auditSignal = AbortSignal.any([signal, AbortSignal.timeout(fresh ? 60_000 : 12_000)]);
      const evidence = await inventory(selected, auditSignal, kind);
      auditSignal.throwIfAborted();
      const audited = { key, checkedAt: startedAt, evidence };
      lastInventory.set(kind, audited);
      return audited;
    } catch {
      return undefined;
    }
  }
  async function syncRows(rows: Registry[], signal: AbortSignal, fresh: boolean) {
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
        if (ownsProject(row) && evidence && !evidence.paths.has(pathKey(row.path)) &&
            (!row.move || retireUndispatchedStatus?.(row.move.planId, row.source, row.path, row.generation, true))) {
          await adoptProjectMove({ kind: 'project', source: row.source, id: row.path }, signal);
          return statusRow(registry.generation(row.generation)!);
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
              if (inventoryForScope) identity(inventoryForScope.evidence, latest.path, bindingId(latest));
              else if (latest.kind === 'area') throw new Hold('inventory');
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
          });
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
  return { route, read, change, request: find, status, control, guardedSdk, activeTarget, dependentOwner, checkLegacyTodo, moveReadiness,
    reviewMove, runMove, moveFence, importStandalone, adoptProjectMove, localRow, localActions, changeLocal, initializeLocalActions, projectionPath,
    blocksAreaRename: (source: string, path: string, destination: string, declaredId?: unknown) =>
      registry.activeBindings(source).some(row => row.kind === 'area' &&
        (overlapsOwner(row.path, path) || overlapsOwner(row.path, destination) ||
          typeof declaredId === 'string' && projectIdKey(declaredId) === row.project_key)),
    fence: (source: string, id: string) => moveFence(source, id) || ownerFence(source, id),
    sync,
    syncScheduledPage: (signal: AbortSignal) => serial('audit', async () => {
      const page = registry.page(ownershipBatchLimit + 1, observationOffset, true);
      const inspected = page.length ? await syncRows(page.slice(0, ownershipBatchLimit), signal, false) : [];
      const more = page.length > inspected.length && inspected.length > 0;
      observationOffset = more ? observationOffset + inspected.length : 0;
    }),
  };
}
