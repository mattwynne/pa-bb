import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import { actionEffectOutcome, checkedSaveOutcome, hasActionProjection, type ActionEffect } from '../application/action-delivery.ts';
import { sectionSaveResult } from '../contract.ts';
import { listActions, type ActionChange, type ActionTarget } from '../core/actions.ts';
import { correspondenceSections } from '../core/correspondence.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { GtdError } from '../core/model.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { relationshipsHeading } from '../core/relationships.ts';
import { ActionChangedError } from '../core/threads.ts';
import type { BoundAction } from '../domain/action.ts';
import { sqliteProductionActionStore } from './action-sqlite.ts';
import { productionActionRegistry, projectIdKey, type Attempt, type Binding, type HoldReason, type Registry } from './project-action-registry.ts';
import { actionSection, CohortHold, pathKey, sectionValues } from './cohort-vault.ts';
import { noteEvidence, projectFromNote, readVaultInventory, relativeFolder, vaultIdSchema, vaultRpc } from './obsidian.ts';

const hash = noteEvidence.shape.hash;
const stableProjectId = z.string().refine(id => id.startsWith('project-') && z.uuid().safeParse(id.slice(8)).success);
const pathInput = z.object({ vaultId: vaultIdSchema, path: relativeFolder, destination: relativeFolder.optional() });
const scopeEvidence = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('granted'), fingerprint: hash }), z.strictObject({ state: z.literal('denied') }),
]);
const noteSnapshot = noteEvidence.extend({ section: z.string().max(16000) });
const receiptEvidence = z.strictObject({ outcome: noteEvidence.shape.receipt.unwrap(), hash, previousHash: hash.nullable() });
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
type Selection = { vaultId: string; projectsFolder: string; areasFolder: string };
class Hold extends Error { constructor(readonly reason: HoldReason) { super(reason); } }
type Request = { id: string; generation: string; fingerprint: string; state: 'pending' | 'applied' | 'unchanged' | 'needs_attention';
  action_id: string; effect: string; save_id: string | null };
type Status = 'todo' | 'in_progress' | 'done';
type Change = ActionChange | { operation: 'editById'; actionId: string; status: Status }
  | { operation: 'editByText'; text: string; status: Status }
  | { operation: 'undoCompletion'; line: number; sectionVersion: string; previousStatus?: 'todo' | 'in_progress' };
type Direct = Exclude<ActionCommand, { kind: 'reconcile' }>;
type LegacyEvidence = { held: boolean; revision: string };
type Selected = Pick<Binding, 'source' | 'root' | 'projectsFolder' | 'areasFolder'>;
type Review = { binding: Binding; note: z.infer<typeof noteSnapshot>; values: ReturnType<typeof sectionValues>;
  legacyRevision: string; identityRevision: string };
export const ownershipBatchLimit = 16;
const inventoryLimit = 2000;
const inventoryMaxAge = 5 * 60_000;
const scopeOf = ({ source, root, projectsFolder, areasFolder }: Selected) => ({ source, root, projectsFolder, areasFolder });
const readMethods = new Set(['vaultLocations', 'vaultInventory', 'inventoryRevision', 'readNoteSection', 'readSectionTask',
  'readSectionLinks', 'noteEvidence', 'noteSaveReceipt', 'gtdVaultStatus', 'previewCorrespondencePatch', 'moveReceipt',
  'actionSaveReceipt', 'readPerson', 'listChildren', 'vaultDirectoryEvidence', 'gtdOwnershipScope', 'projectMoveEvidence']);
const linkWrites = new Set(['addSectionLink', 'moveSectionLink', 'editDatedSectionLinks']);
const linkHeading = z.enum(Object.values(correspondenceSections));
const sectionWriter = z.object({ expectedHash: hash, operationId: z.uuid(), heading: z.literal(relationshipsHeading) });
const todoWriter = z.object({ heading: z.string(), expectedHash: hash });
const propertyWriter = z.object({ expectedHash: hash, operationId: z.uuid(),
  set: z.strictObject({ area: z.unknown().optional() }).optional(), remove: z.array(z.literal('area')).optional() });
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
  if (error instanceof CohortHold && error.reason === 'section') return 'section';
  if (error instanceof experimental_PluginRpcCallError && error.code === 'conflict') return 'conflict';
  return 'unavailable';
}
function bindingOf(row: Registry): Binding {
  const { source, root, projectsFolder, areasFolder, path, projectId, fingerprint } = row;
  return { source, root, projectsFolder, areasFolder, path, projectId, fingerprint };
}

export function projectActionOwnership(bb: BbPluginApi, select: () => Promise<Selection>,
  legacyEvidence: (binding: Binding) => LegacyEvidence, dispatch: <T>(run: () => Promise<T>) => Promise<T>) {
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
  const identityHeldAt = new Map<string, number>();
  let lastInventory: { key: string; checkedAt: number; evidence: Inventory } | undefined;
  function serial<T>(generation: string, run: () => Promise<T>) {
    const task = (tails.get(generation) ?? Promise.resolve()).then(run);
    const tail = task.catch(() => {});
    tails.set(generation, tail);
    return task.finally(() => { if (tails.get(generation) === tail) tails.delete(generation); });
  }
  const owner = (row: Registry) => ({ kind: 'project' as const, id: row.generation });
  const current = (row: Registry): BoundAction[] => actions.queries.list(owner(row))
    .map(({ id, title, status, contexts }) => ({ id, title, status, contexts }));
  const activePath = ({ source, id }: Pick<ActionTarget, 'source' | 'id'>) => registry.activePath(source, pathKey(id));
  const activeTarget = (target: ActionTarget) => {
    const row = activePath(target);
    return target.kind === 'project' && row?.path === target.id ? row : undefined;
  };
  const route = (target: ActionTarget) => {
    const row = activePath(target);
    if (row) return target.kind === 'project' && target.id === row.path ? 'owned' as const : 'fenced' as const;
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
  const snapshot = async ({ source, path }: Pick<Binding, 'source' | 'path'>, signal: AbortSignal) => {
    const evidence = await rpc('noteEvidence', { vaultId: source, path, requiredSection: 'TODO', requireUnconflicted: true, reportMissing: true }, signal);
    if (evidence === null) throw new Hold('binding');
    return noteSnapshot.parse(evidence);
  };
  async function checkedSnapshot(binding: Registry, signal: AbortSignal) {
    await scope(binding);
    await directory(binding, signal);
    const note = await snapshot(binding, signal);
    if (note.properties.id !== binding.projectId) throw new Hold('binding');
    await scope(binding);
    return note;
  }
  async function inventory(selected: Selected, signal: AbortSignal) {
    const projectRoot = posix.join(selected.root, selected.projectsFolder);
    const value = await readVaultInventory(bb.sdk, { vaultId: selected.source, root: selected.root,
      folders: [projectRoot], metadataFolders: [projectRoot], metadataDepth: 2, fields: ['id'] }, signal);
    if (value.incomplete || value.notes.length > inventoryLimit || value.folders.length > inventoryLimit ||
        !value.folders.includes(projectRoot)) throw new Hold('inventory');
    const paths = new Map<string, typeof value.notes>();
    const identities = new Map<string, typeof value.notes>();
    for (const entry of value.notes) {
      if (projectFromNote(projectRoot, entry.path) === null) continue;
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
    return { paths, identities, folders, projectRoot };
  }
  type Inventory = Awaited<ReturnType<typeof inventory>>;
  function identity(evidence: Inventory, path: string, expectedId?: string) {
    const rows = evidence.paths.get(pathKey(path));
    const note = rows?.[0];
    const parsed = stableProjectId.safeParse(note?.properties.id);
    if (rows?.length !== 1 || note?.path !== path || note.malformed || !parsed.success ||
        expectedId !== undefined && parsed.data !== expectedId ||
        evidence.identities.get(projectIdKey(parsed.data))?.length !== 1) throw new Hold('binding');
    const companion = path.slice(0, -3);
    const companions = evidence.folders.get(pathKey(companion));
    if (companions && (companions.length !== 1 || companions[0] !== companion) ||
        evidence.folders.has(pathKey(path))) throw new Hold('binding');
    return { projectId: parsed.data, revision: digest([path, parsed.data, companions ?? []]) };
  }
  const guard = async ({ source, root, path }: Pick<Binding, 'source' | 'root' | 'path'>, signal: AbortSignal) =>
    z.object({ fingerprint: hash, pending: z.boolean() }).parse(
      await rpc('gtdOwnershipEvidence', { vaultId: source, root, path }, signal));
  async function inspect(selected: Selected, evidence: Inventory, path: string, signal: AbortSignal): Promise<Review> {
    const project = projectFromNote(evidence.projectRoot, path);
    if (path !== path.normalize('NFC') || !project || project === 'invalid' || project.status !== 'active')
      throw new Hold('binding');
    const { projectId, revision: identityRevision } = identity(evidence, path);
    const target = { ...selected, path };
    const first = await guard(target, signal);
    if (first.pending) throw new Hold('legacy_pending');
    const binding = { ...target, projectId, fingerprint: first.fingerprint };
    const legacy = legacyEvidence(binding);
    if (legacy.held) throw new Hold('legacy_pending');
    const note = await snapshot(binding, signal);
    if (note.properties.id !== projectId) throw new Hold('binding');
    const values = sectionValues(note.section, undefined);
    if (new Set(values.map(row => row.title)).size !== values.length) throw new Hold('section');
    actionSection(values, undefined);
    return { binding, note, values, legacyRevision: legacy.revision, identityRevision };
  }
  async function recheck({ binding, note }: Review, signal: AbortSignal) {
    const last = await guard(binding, signal);
    if (last.pending) throw new Hold('legacy_pending');
    const repeated = await snapshot(binding, signal);
    const legacy = z.object({ hash, text: z.string().max(16000) }).parse(await rpc('readNoteSection',
      { vaultId: binding.source, path: binding.path, heading: 'TODO' }, signal));
    if (legacy.hash !== repeated.hash || legacy.text !== repeated.section) throw new Hold('observation');
    if (last.fingerprint !== binding.fingerprint || repeated.hash !== note.hash || repeated.properties.id !== binding.projectId)
      throw new Hold('revision_changed');
  }
  function view(row: Registry) {
    const items = current(row);
    const text = hasActionProjection(items, row.baseline.actions)
      ? actionSection(items, undefined, { text: row.baseline.text, baseline: row.baseline.actions }) : row.baseline.text;
    return { text, hash: digest([row.generation, row.baseline.hash, items]) };
  }
  const completionVersion = (row: Registry) => digest([row.generation, view(row).text]);
  function observe(row: Registry, note: Awaited<ReturnType<typeof snapshot>>) {
    if (note.hash === row.baseline.hash) return row;
    return db.transaction(() => {
      const observation = row.observation + 1;
      const result = actions.commands.execute({ kind: 'reconcile', requestId: `production:${row.generation}:observe:${observation}`,
        owner: owner(row), baseline: row.baseline.actions, actions: sectionValues(note.section, undefined) });
      if (!('baseline' in result) || !result.baseline) throw new Hold('observation');
      const updated = { ...row, observation, baseline: { hash: note.hash, text: note.section, actions: [...result.baseline] } };
      put(updated);
      return updated;
    }).immediate();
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
  async function settleAttempt(row: Registry, attempt: Attempt, signal: AbortSignal, replay: boolean) {
    let result = await receipt(row, attempt, signal);
    if (result.state === 'absent' && replay) {
      await checkedSnapshot(row, signal);
      const { operationId, expectedHash, text } = attempt;
      // The provider checks nonpublication before replaying the original CAS.
      // A later note edit can cause a conclusive refusal without a receipt.
      const reply = sectionSaveResult.parse(await rpc('replayLocalMutation', { type: 'section', vaultId: row.source, path: row.path,
        operationId, expectedHash, text, heading: 'TODO' }, signal));
      if (reply.operationId !== operationId) throw new Hold('receipt');
      result = await receipt(row, attempt, signal);
      if (result.state === 'absent' && reply.outcome === 'not_saved') result = { state: 'refused' };
    }
    const request = pending(row.generation);
    if (!request || request.id !== attempt.requestId || request.save_id !== attempt.operationId) throw new Hold('receipt');
    if (result.state === 'refused') { put({ ...row, attempt: undefined }); return; }
    if (result.state !== 'saved') throw new Hold('receipt');
    const readback = await checkedSnapshot(row, signal);
    if (readback.hash === result.hash &&
        digest(sectionValues(readback.section, undefined)) !== digest(sectionValues(attempt.text, undefined))) throw new Hold('receipt');
    const savedHash = result.hash;
    db.transaction(() => {
      settle(request.id, actionEffectOutcome(JSON.parse(request.effect), attempt.actions, true));
      put({ ...row, attempt: undefined, baseline: { hash: savedHash, actions: attempt.actions,
        text: readback.hash === savedHash ? readback.section : attempt.text } });
    }).immediate();
  }
  async function syncDelivery(row: Registry, signal: AbortSignal) {
    if (row.identityHeld) throw new Hold('binding');
    if (row.attempt) {
      await scope(row);
      await directory(row, signal);
      await settleAttempt(row, row.attempt, signal, true);
    }
    row = registry.generation(row.generation)!;
    const observed = await checkedSnapshot(row, signal);
    row = observe(row, observed);
    const request = pending(row.generation);
    const values = current(row);
    if (!request) {
      if (hasActionProjection(values, row.baseline.actions)) throw new Hold('observation');
      return;
    }
    const effect = JSON.parse(request.effect) as ActionEffect;
    // A newer Obsidian observation superseded part of the committed effect.
    if (actionEffectOutcome(effect, values, false) === 'needs_attention') {
      settle(request.id, 'needs_attention');
      return;
    }
    if (!hasActionProjection(values, row.baseline.actions)) {
      settle(request.id, actionEffectOutcome(effect, row.baseline.actions, false));
      return;
    }
    signal.throwIfAborted();
    const attempt: Attempt = { requestId: request.id, operationId: noteOperationId(),
      expectedHash: observed.hash, text: actionSection(values, undefined, { text: row.baseline.text, baseline: row.baseline.actions }), actions: values };
    db.transaction(() => {
      put({ ...row, attempt });
      db.prepare('UPDATE gtd_production_requests SET save_id = ? WHERE id = ?').run(attempt.operationId, request.id);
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
  async function syncOrHold(row: Registry, signal: AbortSignal, auditIncomplete = false) {
    try {
      await syncDelivery(row, signal);
      const next = registry.generation(row.generation)!;
      if (auditIncomplete) recordHold(next, 'inventory');
      else if (next.hold && next.hold !== 'inventory') put({ ...next, hold: undefined });
      return true;
    } catch (error) {
      recordHold(registry.generation(row.generation)!, reason(error));
      return false;
    }
  }
  function translate(row: Registry, id: string, input: Change): Direct | 'changed' | 'missing_action' {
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
    if (input.operation === 'delete') return { ...target, kind: 'delete' };
    if (input.operation === 'undoCompletion') return { ...target, kind: 'edit', patch: { status: input.previousStatus ?? 'todo' } };
    if (input.operation !== 'edit') return { ...target, kind: 'edit', patch: { status: input.status } };
    const original = listed[index].text;
    const changed = input.text !== undefined || input.contexts !== undefined
      ? splitActionContexts(withActionContexts(input.text ?? splitActionContexts(original).body, original, input.contexts)) : undefined;
    const status = input.status ?? (input.complete === undefined ? undefined : input.complete ? 'done' : 'todo');
    return { ...target, kind: 'edit', patch: { ...(changed && { title: changed.body, contexts: changed.names }), ...(status && { status }) } };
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
        if (prior.state === 'pending' && row?.active && prior.generation === generation) await syncOrHold(row, signal);
        return find(id)!.state;
      }
      if (!row?.active || bound?.generation !== generation ||
          !await syncOrHold(row, signal) || pending(generation)) return 'unavailable' as const;
      const ready = registry.generation(generation)!;
      // Legacy direct writers used the public request ID for the Obsidian save.
      // Preserve it even when GTD's bounded legacy evidence index has pruned it.
      if (id.startsWith('direct:') && await readReceipt(ready, id.slice('direct:'.length), signal))
        return 'needs_attention' as const;
      const later = find(id);
      if (later) return later.fingerprint === fingerprint ? later.state : 'changed' as const;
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
          actionSection(current(ready), undefined, { text: ready.baseline.text, baseline: ready.baseline.actions });
          const values = command.kind === 'delete' ? null : command.kind === 'add'
            ? { title: item!.title, status: item!.status, contexts: item!.contexts }
            : Object.fromEntries(Object.keys(command.patch).map(key => [key, item![key as keyof BoundAction]]));
          db.prepare('INSERT INTO gtd_production_requests VALUES (?, ?, ?, ?, ?, ?, NULL)').run(
            id, ready.generation, fingerprint, result.status === 'unchanged' ? 'unchanged' : 'pending',
            actionId, JSON.stringify({ actionId, values }));
          return true;
        }).immediate();
        if (!committed) return 'invalid_section' as const;
      } catch (error) {
        if (reason(error) === 'section') return 'invalid_section' as const;
        throw error;
      }
      if (find(id)!.state === 'pending') await syncOrHold(ready, signal);
      if (find(id)!.state === 'applied') previous?.(previousStatus, completionVersion(registry.generation(generation)!));
      return find(id)!.state;
    });
  };
  const read = async (target: ActionTarget, signal: AbortSignal) => {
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
    return view(row);
  };
  const held = (stage: 'activate' | 'release' | 'sync', path: string, error: unknown) => {
    const category = reason(error);
    bb.log.warn(`GTD ownership stage=${stage} outcome=held reason=${category}`);
    return { state: 'held', path, reason: category } as const;
  };
  function statusRow(row: Registry) {
    const request = pending(row.generation);
    return { state: row.active ? row.hold ? 'held' as const : 'owned' as const : 'released' as const, ...bindingOf(row),
      generation: row.generation, baselineHash: row.baseline.hash, observation: row.observation, reason: row.hold,
      pending: request ? { requestId: request.id, saveOperationId: request.save_id } : null };
  }
  function status(path?: string, source?: string, offset = 0) {
    const rows = path ? registry.path(path, source).filter(row => row.path === path)
      : registry.page(ownershipBatchLimit + 1, offset, false);
    if (path && rows.length !== 1) return { state: 'held' as const, path, reason: 'binding' as const };
    if (!rows.length && offset === 0) return { state: 'legacy' as const };
    if (rows.length === 1 && offset === 0) return statusRow(rows[0]);
    return { state: 'multiple' as const, owners: rows.slice(0, ownershipBatchLimit).map(statusRow),
      nextOffset: rows.length > ownershipBatchLimit ? offset + ownershipBatchLimit : null };
  }

  function checkRelease(row: Registry | undefined, path: string, result?: Review) {
    if (row?.path !== path) throw new Hold('binding');
    if (row.attempt || pending(row.generation)) throw new Hold('pending');
    if (result && (digest(bindingOf(row)) !== digest(result.binding) || result.note.hash !== row.baseline.hash ||
        hasActionProjection(current(row), row.baseline.actions) ||
        digest(result.values) !== digest(row.baseline.actions.map(({ title, status, contexts }) => ({ title, status, contexts })))))
      throw new Hold('observation');
    return row;
  }
  function checkActivation(binding: Binding) {
    const active = registry.activeBindings(binding.source);
    if (active.some(row => overlapsOwner(row.path, binding.path) || row.project_key === projectIdKey(binding.projectId)))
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
        owner: { kind: 'project', id: generation }, actions: values });
      if (!('baseline' in seeded) || !seeded.baseline) throw new Hold('section');
      const row = { ...binding, generation, active: true, observation: 1,
        baseline: { hash: note.hash, actions: [...seeded.baseline], text: note.section } };
      put(row);
      return statusRow(row);
    }).immediate();
  }
  async function control(mode: 'activate' | 'release', paths: string[], revisions: string[] | undefined, signal: AbortSignal) {
    const perProject = async <T>(run: (path: string, index: number) => Promise<T>) => {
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
      const readInventory = () => inventory(selected, signal);
      const first = await readInventory();
      const inspected = await perProject(async path => {
        const row = activePath({ source: selected.source, id: path });
        if (mode === 'release') checkRelease(row, path);
        else if (row) throw new Hold('active_owner_exists');
        const result = await inspect(selected, first, path, signal);
        if (mode === 'activate') checkActivation(result.binding);
        return { state: 'candidate' as const, result };
      });
      if (!inspected.some(row => row.state === 'candidate'))
        return summary(inspected.filter(row => row.state === 'held'));
      const last = await readInventory();
      if (digest(await selection()) !== digest(selected)) throw new Hold('revision_changed');
      return summary(await perProject(async (path, index) => {
        const candidate = inspected[index];
        if (candidate.state === 'held') return candidate;
        const result = candidate.result;
        const { binding, note, identityRevision } = result;
        if (identity(last, path, binding.projectId).revision !== identityRevision) throw new Hold('revision_changed');
        // Include only evidence for this Project. An unrelated edit or enabling
        // another reviewed Project does not invalidate this revision.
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
        const row = mode === 'release' ? checkRelease(activePath({ source: selected.source, id: path }), path, result) : undefined;
        if (legacy.revision !== result.legacyRevision) throw new Hold('revision_changed');
        if (!revisions) return { state: 'reviewed' as const, ...binding, baselineHash: note.hash, reviewRevision };
        signal.throwIfAborted();
        if (!row) {
          const activated = activate(result);
          lastInventory = undefined;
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
    if (!registry.activeBindings(vaultId).length) return;
    const evidence = await rpc('noteEvidence', { vaultId, path, requireUnconflicted: true }, signal)
      .then(value => noteEvidence.parse(value)).catch(() => { throw new GtdError('source_unavailable'); });
    // The receiving writer's CAS protects the exact bytes whose ID we inspected.
    checkLegacyId(vaultId, evidence.properties);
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
      const bindings = registry.activeBindings(vaultId);
      const touching = bindings.filter(row => touches(row.path, path) || destination && touches(row.path, destination));
      const signal = options.signal ?? AbortSignal.timeout(30_000);
      if (!touching.length) {
        if (bindings.length && (options.method === 'applyNoteChange' || options.method === 'writeNoteSection' ||
            options.method === 'replayLocalMutation' && raw?.type === 'section')) {
          const todo = todoWriter.safeParse(change);
          if (todo.success && todo.data.heading.toLowerCase() === 'todo') {
            // Settle prior command receipts before checking the current note ID.
            // The pilot Obsidian contract accepts the singular field only.
            if (options.method === 'applyNoteChange' && options.input && typeof options.input === 'object' && !Array.isArray(options.input)) {
              const exclusion: Record<string, string | string[]> = bindings.length === 1 ? { excludedProjectId: bindings[0].project_key }
                : { excludedProjectIds: bindings.map(row => row.project_key) };
              return bb.sdk.plugins.callRpc({ ...options, input: { ...options.input, ...exclusion } });
            }
            await checkLegacyTodo({ vaultId, path, expectedHash: todo.data.expectedHash }, signal);
          }
        }
        return call();
      }
      const format = options.method === 'writeNoteSection' ? sectionWriter
        : options.method === 'writeProperties' ? propertyWriter
          : options.method === 'addSectionLink' ? linkAdd
            : linkWrites.has(options.method) ? linkMove : undefined;
      const row = touching.length === 1 ? registry.activePath(vaultId, pathKey(path)) : undefined;
      if (!row || path !== row.path || !format?.safeParse(raw).success) throw new GtdError('invalid_source');
      return serial(row.generation, async () => {
        const current = registry.generation(row.generation);
        if (!current?.active || current.identityHeld || current.attempt || pending(row.generation))
          throw new GtdError('source_unavailable');
        await checkedSnapshot(current, signal);
        const result = await call();
        // The adjacent write may advance the whole-note hash. Keep local
        // action versions aligned with a checked readback under the same lock.
        try { observe(current, await checkedSnapshot(current, signal)); }
        catch (error) { recordHold(current, reason(error)); }
        return result;
      });
    });
  };
  const guardedSdk: BbPluginApi['sdk'] = Object.create(bb.sdk, {
    plugins: { value: Object.create(bb.sdk.plugins, { callRpc: { value: guardedCall } }) },
  });

  async function audit(selected: Selected, fingerprint: string, signal: AbortSignal, fresh: boolean) {
    const key = digest([selected, fingerprint]);
    const startedAt = performance.now();
    if (!fresh && lastInventory?.key === key && startedAt - lastInventory.checkedAt < inventoryMaxAge)
      return lastInventory;
    lastInventory = undefined;
    try {
      // Leave time for checked delivery even when the catalog stalls.
      const auditSignal = AbortSignal.any([signal, AbortSignal.timeout(fresh ? 60_000 : 12_000)]);
      const evidence = await inventory(selected, auditSignal);
      auditSignal.throwIfAborted();
      return lastInventory = { key, checkedAt: startedAt, evidence };
    } catch {
      return undefined;
    }
  }
  async function syncRows(rows: Registry[], signal: AbortSignal, fresh: boolean) {
    const selected = await selection().catch(() => undefined);
    const selectedScope = selected && digest(selected);
    const inScope = (row: Registry) => selectedScope === digest(scopeOf(row));
    const selectedRows = rows.filter(row => row.active && inScope(row));
    const access = selected && selectedRows.length ? await refreshAccess(selected, true) : undefined;
    const inventoryForScope = selected && access && selectedRows.some(row => row.fingerprint === access)
      ? await audit(selected, access, signal, fresh) : undefined;
    const results: ReturnType<typeof statusRow>[] = [];
    for (let i = 0; i < rows.length; i += 4) {
      if (signal.aborted) break;
      results.push(...await Promise.all(rows.slice(i, i + 4).map(row => serial(row.generation, async () => {
        const current = registry.generation(row.generation)!;
        if (!current.active) return statusRow(current);
        const ownerSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
        if (inScope(current)) {
          try {
            requireGrant(current, access);
            if (inventoryForScope) identity(inventoryForScope.evidence, current.path, current.projectId);
            // A complete audit can clear a hold on a later page only if its
            // scan started after this process learned of the identity problem.
            if (current.identityHeld && (!inventoryForScope ||
                inventoryForScope.checkedAt <= (identityHeldAt.get(current.generation) ?? -Infinity))) throw new Hold('binding');
            if (inventoryForScope && (current.identityHeld || current.hold === 'inventory')) {
              put({ ...current, identityHeld: undefined, hold: current.hold === 'inventory' ? undefined : current.hold });
              identityHeldAt.delete(current.generation);
            }
          } catch (error) {
            recordHold(current, reason(error));
            return statusRow(registry.generation(row.generation)!);
          }
        }
        await syncOrHold(registry.generation(row.generation)!, ownerSignal, inScope(current) && !inventoryForScope);
        return statusRow(registry.generation(row.generation)!);
      }))));
    }
    return results;
  }
  async function sync(path: string | undefined, source: string | undefined, offset: number, signal: AbortSignal) {
    const rows = path ? registry.path(path, source) : registry.page(ownershipBatchLimit + 1, offset, true);
    if (path && rows.length !== 1) return { state: 'held' as const, path, reason: 'binding' as const };
    const results = await serial('audit', () => syncRows(rows.slice(0, ownershipBatchLimit), signal, true));
    if (signal.aborted) return { state: 'held' as const, reason: 'unavailable' as const, owners: results };
    if (!rows.length && offset === 0) return status();
    if (rows.length === 1 && offset === 0) return results[0];
    return { state: 'multiple' as const, owners: results,
      nextOffset: rows.length > ownershipBatchLimit ? offset + ownershipBatchLimit : null };
  }
  let observationOffset = 0;
  return { route, read, change, request: find, status, control, guardedSdk, activeTarget, checkLegacyTodo,
    fence(source: string, id: string) {
      return registry.hasId(source, id) || registry.activeBindings(source).some(row => touches(row.path, id));
    },
    sync,
    syncScheduledPage: (signal: AbortSignal) => serial('audit', async () => {
      const page = registry.page(ownershipBatchLimit + 1, observationOffset, true);
      const inspected = page.length ? await syncRows(page.slice(0, ownershipBatchLimit), signal, false) : [];
      const more = page.length > inspected.length && inspected.length > 0;
      observationOffset = more ? observationOffset + inspected.length : 0;
    }),
  };
}
