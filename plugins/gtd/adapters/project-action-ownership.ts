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
import { actionSection, CohortHold, pathKey, sectionValues } from './cohort-vault.ts';
import { noteEvidence, projectFromNote, readVaultInventory, relativeFolder, vaultIdSchema, vaultRpc } from './obsidian.ts';

const hash = noteEvidence.shape.hash;
const stableProjectId = z.string().refine(id => id.startsWith('project-') && z.uuid().safeParse(id.slice(8)).success);
const pathInput = z.object({ vaultId: vaultIdSchema, path: relativeFolder, destination: relativeFolder.optional() });
const directoryEvidence = z.object({ fingerprint: hash });
const noteSnapshot = noteEvidence.extend({ section: z.string().max(16000) });
const receiptEvidence = z.strictObject({ outcome: noteEvidence.shape.receipt.unwrap(), hash, previousHash: hash.nullable() });
const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
type Selection = { vaultId: string; projectsFolder: string; areasFolder: string };
type Binding = { source: string; root: string; projectsFolder: string; areasFolder: string; path: string; projectId: string; fingerprint: string };
type Baseline = { hash: string; text: string; actions: BoundAction[] };
type Attempt = { requestId: string; operationId: string; expectedHash: string; text: string; actions: BoundAction[] };
type HoldReason = 'active_owner_exists' | 'binding' | 'scope' | 'inventory' | 'legacy_pending' | 'pending'
  | 'revision_changed' | 'section' | 'conflict' | 'observation' | 'receipt' | 'unavailable';
class Hold extends Error { constructor(readonly reason: HoldReason) { super(reason); } }
type Registry = Binding & { generation: string; active: boolean; baseline: Baseline; observation: number; attempt?: Attempt; hold?: HoldReason };
type Request = { id: string; generation: string; fingerprint: string; state: 'pending' | 'applied' | 'unchanged' | 'needs_attention';
  action_id: string; effect: string; save_id: string | null };
type Status = 'todo' | 'in_progress' | 'done';
type Change = ActionChange | { operation: 'editById'; actionId: string; status: Status }
  | { operation: 'editByText'; text: string; status: Status }
  | { operation: 'undoCompletion'; line: number; sectionVersion: string; previousStatus?: 'todo' | 'in_progress' };
type Direct = Exclude<ActionCommand, { kind: 'reconcile' }>;
type LegacyEvidence = { held: boolean; revision: string };
const readMethods = new Set(['vaultLocations', 'vaultInventory', 'inventoryRevision', 'readNoteSection', 'readSectionTask',
  'readSectionLinks', 'noteEvidence', 'noteSaveReceipt', 'gtdVaultStatus', 'previewCorrespondencePatch', 'moveReceipt',
  'actionSaveReceipt', 'readPerson', 'listChildren', 'vaultDirectoryEvidence', 'projectMoveEvidence']);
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

function touches(binding: Pick<Binding, 'source' | 'path'>, source: string, path: string) {
  return binding.source === source && [binding.path, binding.path.slice(0, -3)].some(value => overlap(pathKey(value), pathKey(path)));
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
  db.exec(`CREATE TABLE IF NOT EXISTS gtd_production_owner (
    slot INTEGER PRIMARY KEY CHECK(slot = 1), checkpoint TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS gtd_production_requests (
    id TEXT PRIMARY KEY, generation TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
    action_id TEXT NOT NULL, effect TEXT NOT NULL, save_id TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS gtd_production_pending ON gtd_production_requests(generation) WHERE state = 'pending';`);
  let app: ReturnType<typeof actionApplication> | undefined;
  const actions = () => (app ??= actionApplication(sqliteProductionActionStore(db), randomUUID));
  // Initialize tables before a control or command transaction needs them.
  const get = () => {
    const row = db.prepare<[], { checkpoint: string }>('SELECT checkpoint FROM gtd_production_owner WHERE slot = 1').get();
    return row ? JSON.parse(row.checkpoint) as Registry : undefined;
  };
  const put = (row: Registry) => db.prepare(`INSERT INTO gtd_production_owner VALUES (1, ?)
    ON CONFLICT(slot) DO UPDATE SET checkpoint = excluded.checkpoint`).run(JSON.stringify(row));
  const find = (id: string) => db.prepare<[string], Request>('SELECT * FROM gtd_production_requests WHERE id = ?').get(id);
  const pending = (generation: string) => db.prepare<[string], Request>(
    "SELECT * FROM gtd_production_requests WHERE generation = ? AND state = 'pending'").get(generation);
  const settle = (id: string, outcome: Request['state']) => db.prepare(
    "UPDATE gtd_production_requests SET state = ? WHERE id = ? AND state = 'pending'").run(outcome, id);
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(run: () => Promise<T>) {
    const task = tail.then(run);
    tail = task.catch(() => {});
    return task;
  }
  const active = () => { const row = get(); return row?.active ? row : undefined; };
  const owner = (row: Registry) => ({ kind: 'project' as const, id: row.generation });
  const current = (row: Registry): BoundAction[] => actions().queries.list(owner(row))
    .map(({ id, title, status, contexts }) => ({ id, title, status, contexts }));
  const route = (target: ActionTarget) => {
    const row = active();
    if (!row || target.source !== row.source || pathKey(target.id) !== pathKey(row.path) && target.id !== row.projectId)
      return 'legacy' as const;
    return target.kind === 'project' && target.id === row.path ? 'owned' as const : 'fenced' as const;
  };
  function targetRow(target: ActionTarget) {
    const row = active();
    if (!row || route(target) !== 'owned') throw new Hold('binding');
    return row;
  }
  const rpc = (method: string, input: Parameters<typeof vaultRpc>[2], signal: AbortSignal) => vaultRpc(bb.sdk, method, input, signal);
  async function selection() {
    const { vaultId, projectsFolder, areasFolder } = await select();
    const [source, ...root] = vaultId.split('/');
    if (!vaultIdSchema.safeParse(source).success || vaultId === '__none__' ||
        !relativeFolder.safeParse(projectsFolder).success || !relativeFolder.safeParse(areasFolder).success) throw new Hold('scope');
    return { source, root: root.join('/'), projectsFolder, areasFolder };
  }
  async function scope(binding: Binding) {
    if (digest(await selection()) !== digest({ source: binding.source, root: binding.root,
      projectsFolder: binding.projectsFolder, areasFolder: binding.areasFolder })) throw new Hold('scope');
  }
  async function directory(binding: Pick<Binding, 'source' | 'root'>, signal: AbortSignal) {
    return directoryEvidence.parse(await rpc('vaultDirectoryEvidence', { vaultId: binding.source, root: binding.root }, signal));
  }
  const snapshot = async ({ source, path }: Pick<Binding, 'source' | 'path'>, signal: AbortSignal) => {
    const evidence = await rpc('noteEvidence', { vaultId: source, path, requiredSection: 'TODO', requireUnconflicted: true, reportMissing: true }, signal);
    if (evidence === null) throw new Hold('binding');
    return noteSnapshot.parse(evidence);
  };
  async function checkedSnapshot(binding: Binding, signal: AbortSignal) {
    await scope(binding);
    if ((await directory(binding, signal)).fingerprint !== binding.fingerprint) throw new Hold('scope');
    const note = await snapshot(binding, signal);
    if (note.properties.id !== binding.projectId) throw new Hold('binding');
    await scope(binding);
    return note;
  }
  async function inspect(path: string, signal: AbortSignal) {
    const selected = await selection();
    const projectRoot = posix.join(selected.root, selected.projectsFolder);
    const project = projectFromNote(projectRoot, path);
    if (!relativeFolder.safeParse(path).success || path !== path.normalize('NFC') ||
        !project || project === 'invalid' || project.status !== 'active') throw new Hold('binding');
    const target = { ...selected, path };
    const guard = async () => z.object({ fingerprint: hash, pending: z.boolean() }).parse(
      await rpc('gtdOwnershipEvidence', { vaultId: target.source, root: target.root, path }, signal));
    const first = await guard();
    if (first.pending) throw new Hold('legacy_pending');
    const note = await snapshot(target, signal);
    const parsedId = stableProjectId.safeParse(note.properties.id);
    if (!parsedId.success) throw new Hold('binding');
    const inventory = async () => {
      const value = await readVaultInventory(bb.sdk, { vaultId: selected.source, root: selected.root,
        folders: [projectRoot], metadataFolders: [projectRoot], metadataDepth: 2, fields: ['id'] }, signal);
      if (value.incomplete || value.notes.length > 2000 || value.folders.length > 2000 || !value.folders.includes(projectRoot))
        throw new Hold('inventory');
      const projects = value.notes.filter(entry => projectFromNote(projectRoot, entry.path) !== null);
      if (projects.some(entry => entry.malformed) || new Set(projects.map(entry => pathKey(entry.path))).size !== projects.length)
        throw new Hold('inventory');
      const matches = projects.filter(entry => typeof entry.properties.id === 'string' &&
        entry.properties.id.toLowerCase() === parsedId.data.toLowerCase());
      if (matches.length !== 1 || matches[0].path !== path || matches[0].properties.id !== parsedId.data) throw new Hold('binding');
      return digest([projects.map(row => [row.path, row.properties.id ?? null]).sort()]);
    };
    const inventoryRevision = await inventory();
    const values = sectionValues(note.section, undefined);
    if (new Set(values.map(row => row.title)).size !== values.length) throw new Hold('section');
    actionSection(values, undefined);
    const binding = { ...target, projectId: parsedId.data, fingerprint: first.fingerprint };
    const legacy = legacyEvidence(binding);
    if (legacy.held) throw new Hold('legacy_pending');
    if (await inventory() !== inventoryRevision) throw new Hold('inventory');
    const last = await guard();
    if (last.pending) throw new Hold('legacy_pending');
    const repeated = await snapshot(target, signal);
    const legacySection = z.object({ hash, text: z.string().max(16000) }).parse(await rpc('readNoteSection',
      { vaultId: target.source, path, heading: 'TODO' }, signal));
    if (legacySection.hash !== repeated.hash || legacySection.text !== repeated.section) throw new Hold('observation');
    if (digest(await selection()) !== digest(selected) || last.fingerprint !== first.fingerprint ||
        repeated.hash !== note.hash || repeated.properties.id !== parsedId.data) throw new Hold('revision_changed');
    signal.throwIfAborted();
    const finalLegacy = legacyEvidence(binding);
    if (finalLegacy.held) throw new Hold('legacy_pending');
    if (finalLegacy.revision !== legacy.revision) throw new Hold('revision_changed');
    return { binding, note, values, legacyRevision: legacy.revision };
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
      const result = actions().commands.execute({ kind: 'reconcile', requestId: `production:${row.generation}:observe:${observation}`,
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
  async function sync(row: Registry, signal: AbortSignal) {
    if (row.attempt) {
      await scope(row);
      if ((await directory(row, signal)).fingerprint !== row.fingerprint) throw new Hold('scope');
      await settleAttempt(row, row.attempt, signal, true);
    }
    row = active()!;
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
    await settleAttempt(active()!, attempt, signal, false);
  }
  async function syncOrHold(row: Registry, signal: AbortSignal) {
    try {
      await sync(row, signal);
      const next = active()!;
      if (next.hold) put({ ...next, hold: undefined });
      return true;
    } catch (error) {
      const next = active()!;
      const hold = reason(error);
      if (next.hold !== hold) {
        put({ ...next, hold });
        bb.log.warn(`GTD ownership stage=sync outcome=held reason=${hold}`);
      }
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
    previous?: (status: Status | undefined, completionVersion: string) => void) => serial(async () => {
    const prior = find(id);
    // Request IDs remain reserved across release and later generations.
    const { source, kind } = target;
    const canonical = active();
    const fields = { ...input, source: undefined, id: undefined, kind: undefined };
    const fingerprint = digest([source, kind, target.id, fields]);
    if (prior) {
      if (prior.fingerprint !== fingerprint) return 'changed' as const;
      if (prior.state === 'pending' && canonical?.generation === prior.generation) await syncOrHold(canonical, signal);
      return find(id)!.state;
    }
    const row = targetRow(target);
    if (!await syncOrHold(row, signal) || pending(row.generation)) return 'unavailable' as const;
    const ready = active()!;
    // Legacy direct writers used the public request ID for the Obsidian save.
    // Preserve it even when GTD's bounded legacy evidence index has pruned it.
    if (id.startsWith('direct:') && await readReceipt(ready, id.slice('direct:'.length), signal))
      return 'needs_attention' as const;
    const command = translate(ready, id, input);
    if (typeof command === 'string') return command;
    const previousStatus = command.kind === 'edit' ? current(ready).find(a => a.id === command.actionId)?.status : undefined;
    signal.throwIfAborted();
    try {
      const committed = db.transaction(() => {
        const result = actions().commands.execute(command);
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
    if (find(id)!.state === 'applied') previous?.(previousStatus, completionVersion(active()!));
    return find(id)!.state;
  });
  const read = (target: ActionTarget, signal: AbortSignal) => serial(async () => {
    const row = targetRow(target);
    const note = await checkedSnapshot(row, signal);
    return view(row.attempt ? row : observe(row, note));
  });
  async function review(mode: 'activate' | 'release', path: string, signal: AbortSignal) {
    const row = active();
    if (mode === 'activate' && row) throw new Hold('active_owner_exists');
    if (mode === 'release' && row?.path !== path) throw new Hold('binding');
    if (row && (row.attempt || pending(row.generation))) throw new Hold('pending');
    const evidence = await inspect(path, signal);
    if (row && (digest(bindingOf(row)) !== digest(evidence.binding) || evidence.note.hash !== row.baseline.hash ||
        hasActionProjection(current(row), row.baseline.actions) ||
        digest(evidence.values) !== digest(row.baseline.actions.map(({ title, status, contexts }) => ({ title, status, contexts })))))
      throw new Hold('observation');
    const reviewRevision = digest([mode, evidence.binding, evidence.note.hash, evidence.legacyRevision, get()?.generation ?? null]);
    return { ...evidence, reviewRevision };
  }
  const control = (mode: 'activate' | 'release', path: string, revision: string | undefined, signal: AbortSignal) => serial(async () => {
    try {
      const result = await review(mode, path, signal);
      const { binding, note, reviewRevision } = result;
      if (revision === undefined) return { state: 'reviewed', ...binding, baselineHash: note.hash, reviewRevision };
      if (revision !== reviewRevision) throw new Hold('revision_changed');
      signal.throwIfAborted();
      if (mode === 'activate') {
        actions();
        db.transaction(() => {
          const generation = randomUUID();
          const seeded = actions().commands.execute({ kind: 'reconcile', requestId: `production:${generation}:observe:1`,
            owner: { kind: 'project', id: generation }, actions: result.values });
          if (!('baseline' in seeded) || !seeded.baseline) throw new Hold('section');
          put({ ...binding, generation, active: true, observation: 1,
            baseline: { hash: note.hash, actions: [...seeded.baseline], text: note.section } });
        }).immediate();
      } else put({ ...active()!, active: false, hold: undefined });
      return status();
    } catch (error) {
      const hold = reason(error);
      bb.log.warn(`GTD ownership stage=${mode} outcome=held reason=${hold}`);
      return { state: 'held', reason: hold };
    }
  });
  function status() {
    const row = get();
    if (!row) return { state: 'legacy' };
    const request = pending(row.generation);
    return { state: row.active ? row.hold ? 'held' : 'owned' : 'released', ...bindingOf(row),
      generation: row.generation, baselineHash: row.baseline.hash, observation: row.observation, reason: row.hold,
      pending: request ? { requestId: request.id, saveOperationId: request.save_id } : null };
  }
  async function checkLegacyTodo({ vaultId, path, expectedHash }: { vaultId: string; path: string; expectedHash: string }, signal: AbortSignal) {
    const row = active();
    if (!row || row.source !== vaultId) return;
    const evidence = await rpc('noteEvidence', { vaultId, path, requireUnconflicted: true }, signal)
      .then(value => noteEvidence.parse(value)).catch(() => { throw new GtdError('source_unavailable'); });
    const id = evidence.properties.id;
    if (typeof id === 'string' && id.toLowerCase() === row.projectId.toLowerCase()) {
      bb.log.warn('GTD ownership stage=legacy_todo outcome=blocked reason=binding');
      throw new GtdError('invalid_source');
    }
    // The receiving writer's CAS protects the exact bytes whose ID we inspected.
    if (evidence.hash !== expectedHash) throw new ActionChangedError();
  }
  const guardedCall: BbPluginApi['sdk']['plugins']['callRpc'] = options => {
    const call = () => bb.sdk.plugins.callRpc(options);
    if (options.pluginId !== 'obsidian' || readMethods.has(options.method)) return call();
    return dispatch(async () => {
      const row = active();
      if (!row) return call();
      const raw = options.input as { change?: unknown; type?: unknown } | null;
      const change = options.method === 'applyNoteChange' ? raw?.change : raw;
      const target = pathInput.safeParse(change);
      if (!writes.has(options.method) || !target.success) throw new GtdError('invalid_source');
      const { vaultId, path, destination } = target.data;
      if (!touches(row, vaultId, path) && (!destination || !touches(row, vaultId, destination))) {
        if (vaultId === row.source && (options.method === 'applyNoteChange' || options.method === 'writeNoteSection' ||
            options.method === 'replayLocalMutation' && raw?.type === 'section')) {
          const todo = todoWriter.safeParse(change);
          if (todo.success && todo.data.heading.toLowerCase() === 'todo') {
            // Obsidian settles any prior command receipt before checking fresh bytes.
            if (options.method === 'applyNoteChange' && options.input && typeof options.input === 'object' && !Array.isArray(options.input))
              return bb.sdk.plugins.callRpc({ ...options, input: { ...options.input, excludedProjectId: row.projectId } });
            await checkLegacyTodo({ vaultId, path, expectedHash: todo.data.expectedHash }, options.signal ?? AbortSignal.timeout(30_000));
          }
        }
        return call();
      }
      const format = options.method === 'writeNoteSection' ? sectionWriter
        : options.method === 'writeProperties' ? propertyWriter
          : options.method === 'addSectionLink' ? linkAdd
            : linkWrites.has(options.method) ? linkMove : undefined;
      const allowed = path === row.path && format?.safeParse(raw).success;
      if (!allowed) throw new GtdError('invalid_source');
      return serial(async () => {
        const current = active();
        if (!current || current.generation !== row.generation || current.attempt || pending(row.generation))
          throw new GtdError('source_unavailable');
        await checkedSnapshot(current, options.signal ?? AbortSignal.timeout(30_000));
        return call();
      });
    });
  };
  const guardedSdk: BbPluginApi['sdk'] = Object.create(bb.sdk, {
    plugins: { value: Object.create(bb.sdk.plugins, { callRpc: { value: guardedCall } }) },
  });

  return { route, read, change, request: find, status, control, guardedSdk, active, checkLegacyTodo,
    fence(source: string, id: string) { const row = active(); return !!row && (touches(row, source, id) || source === row.source && id === row.projectId); },
    sync: (signal: AbortSignal) => serial(async () => { const row = active(); if (row) await syncOrHold(row, signal); return status(); }),
  };
}
