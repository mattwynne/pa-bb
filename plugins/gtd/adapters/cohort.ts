import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import type { ActionChange, ActionTarget } from '../core/actions.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { GtdError } from '../core/model.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { sameValues, type ActionValues, type BoundAction } from '../domain/action.ts';
import { sqliteActionStore } from './action-sqlite.ts';
import { actionSection, cohortManifest, cohortVault, CohortHold, digest, type CohortScope, type CohortManifest } from './cohort-vault.ts';

type Direct = Exclude<ActionCommand, { kind: 'reconcile' }>;
type Baseline = { hash: string; actions: readonly BoundAction[] };
type Attempt = { operationId: string; expectedHash: string; text: string; actions: readonly BoundAction[] };
type Check = { actionId: string; values: Partial<ActionValues> | null };
type State = {
  path: string;
  baseline?: Baseline;
  observation: number;
  heldHash?: string;
  attempt?: Attempt;
  move?: { operationId: string; expectedHash: string };
};
type Request = { digest: string; action_id: string | null; state: 'pending' | 'applied' | 'unchanged' | 'needs_attention'; effect: string; save_id: string | null };
type DirectInput = (ActionChange | (ActionTarget & { operation: 'undoCompletion'; line: number; sectionVersion: string;
  previousStatus?: 'todo' | 'in_progress' })) | { operation: 'editById'; actionId: string; status: ActionValues['status'] }
  | { operation: 'editByText'; text: string; status: ActionValues['status'] };
type ActionView = { text: string; hash: string };
type HoldReason = CohortHold['reason'] | 'unavailable';
type ChangeOutcome = Request['state'] | 'changed' | 'missing_action' | 'invalid_section' | 'unavailable';
interface ActionCohort {
  manifest: CohortManifest;
  guardedSdk: BbPluginApi['sdk'];
  scope: string;
  matchesSelection(selection: CohortScope): boolean;
  protectsReference(target: ActionTarget): boolean;
  projectActionRoute(target: ActionTarget): 'cohort' | 'reserved' | 'legacy';
  read(signal: AbortSignal): Promise<ActionView>;
  readEnumeratedProjectActions(target: ActionTarget, signal: AbortSignal): Promise<ActionView | null>;
  next(signal: AbortSignal): Promise<{ text: string | null }>;
  change(id: string, input: DirectInput, signal: AbortSignal, inspectResult?: (priorStatus: string | undefined) => void): Promise<ChangeOutcome>;
  completionVersion(): string;
  boundArea(path: string, properties: Record<string, unknown>, notes: ReadonlySet<string>): string | undefined;
  resolve(target: ActionTarget, signal: AbortSignal): Promise<{ id: string; title: string; stableId: string } | undefined>;
  saveState(id: string): { state: Request['state']; saveId: string | null } | undefined;
  actionId(requestId: string): string | undefined;
  commitState(requestId: string): 'committed' | 'not_found';
  status(): { generation: string; source: string; projectId: string; areaId: string; path: string;
    observation: number; active: boolean; pending: boolean; hold: HoldReason | null };
  sync(signal: AbortSignal): Promise<'ready' | HoldReason>;
  rename(signal: AbortSignal): Promise<boolean>;
}

export function actionCohort(bb: BbPluginApi, selected: () => Promise<CohortScope>, manifest: string | undefined): ActionCohort | undefined {
  const db = bb.storage.database();
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gtd_cohort_scope'").get();
  if (manifest === undefined) {
    // A restart without the reviewed manifest cannot reactivate a legacy writer.
    if (exists) throw new Error('GTD disposable cohort manifest is required for this database.');
    return;
  }
  if (manifest.length > 16000) throw new Error('Invalid GTD disposable cohort manifest.');
  let parsed: CohortManifest;
  try { parsed = cohortManifest.parse(JSON.parse(manifest)); }
  catch { throw new Error('Invalid GTD disposable cohort manifest.'); }

  const vault = cohortVault(bb.sdk, parsed, selected);
  const { project, generation, context } = parsed;
  const owner = { kind: 'project', id: project.id } as const;
  const manifestRecord = JSON.stringify(parsed);
  const scope = digest(parsed);
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_cohort_scope (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), manifest TEXT NOT NULL, state TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_cohort_requests (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, state TEXT NOT NULL, action_id TEXT, effect TEXT NOT NULL, save_id TEXT
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS gtd_cohort_one_pending ON gtd_cohort_requests(state) WHERE state = 'pending';
  `);
  db.prepare('INSERT OR IGNORE INTO gtd_cohort_scope VALUES (1, ?, ?)').run(manifestRecord,
    JSON.stringify({ path: project.path, observation: 0 }));
  const load = db.prepare<[], { manifest: string; state: string }>('SELECT manifest, state FROM gtd_cohort_scope WHERE singleton = 1');
  if (load.get()?.manifest !== manifestRecord) throw new Error('GTD disposable cohort manifest changed. Recover in the original generation.');
  const get = (): State => JSON.parse(load.get()!.state);
  const update = db.prepare('UPDATE gtd_cohort_scope SET state = ? WHERE singleton = 1');
  const put = (state: State) => update.run(JSON.stringify(state));
  const app = actionApplication(sqliteActionStore(db), randomUUID);
  const pending = db.prepare<[], Request & { id: string }>("SELECT * FROM gtd_cohort_requests WHERE state = 'pending'");
  const find = db.prepare<[string], Request>('SELECT * FROM gtd_cohort_requests WHERE id = ?');
  const insert = db.prepare('INSERT INTO gtd_cohort_requests(id, digest, state, action_id, effect) VALUES (?, ?, ?, ?, ?)');
  const setSaveId = db.prepare("UPDATE gtd_cohort_requests SET save_id = ? WHERE state = 'pending'");
  const setOutcome = db.prepare("UPDATE gtd_cohort_requests SET state = ? WHERE state = 'pending'");
  const settlePublications = db.prepare(`DELETE FROM gtd_action_publications WHERE sequence IN
    (SELECT sequence FROM gtd_action_requests WHERE owner_kind = 'project' AND owner_id = ?)`);

  let active = Promise.resolve<unknown>(undefined);
  let closing = false;
  let lastHold: HoldReason | undefined;
  function serialize<T>(run: () => Promise<T>) {
    const task = active.then(() => {
      if (closing) throw new GtdError('cancelled');
      return run();
    });
    active = task.catch(() => {});
    return task;
  }
  const hold = (error: unknown) => {
    const reason = error instanceof CohortHold ? error.reason : 'unavailable';
    if (lastHold !== reason) bb.log.warn(`GTD cohort_sync held ${reason}`);
    lastHold = reason;
    return reason;
  };
  const current = () => app.queries.list(owner);
  const bound = (): BoundAction[] => current().map(({ id, title, status, contexts }) => ({ id, title, status, contexts }));
  const version = () => digest([generation, current()]);
  const view = () => ({ text: actionSection(current(), context.name), hash: version() });
  const directId = (id: string) => `direct:${generation}:${id}`;
  const observe = db.transaction((state: State, evidence: Awaited<ReturnType<typeof vault.inspect>>) => {
    if (evidence.hash === state.heldHash) throw new CohortHold('observation');
    if (!state.heldHash && evidence.hash === state.baseline?.hash) return true;
    if (!state.baseline && project.hash !== evidence.hash) throw new CohortHold('binding');
    const observation = state.observation + 1;
    const result = app.commands.execute({ kind: 'reconcile', owner, requestId: `observation:${generation}:${observation}`,
      actions: evidence.actions, baseline: state.baseline?.actions });
    const accepted = result.status === 'committed' || result.status === 'unchanged';
    if (accepted && !result.baseline) throw new Error('Missing observation binding.');
    put({ ...state, observation, heldHash: accepted ? undefined : evidence.hash,
      baseline: accepted ? { hash: evidence.hash, actions: result.baseline! } : state.baseline });
    return accepted;
  });

  function satisfied(check: Check, actions: readonly BoundAction[]) {
    const action = actions.find(row => row.id === check.actionId);
    if (check.values === null) return !action;
    return !!action && Object.entries(check.values).every(([key, value]) => digest(action[key as keyof ActionValues]) === digest(value));
  }

  const settle = db.transaction((state: State, baseline: Baseline, saved: boolean) => {
    const request = pending.get();
    if (request) {
      const exact = satisfied(JSON.parse(request.effect), baseline.actions);
      setOutcome.run(exact ? (saved ? 'applied' : 'unchanged') : 'needs_attention');
    }
    settlePublications.run(project.id);
    put({ ...state, attempt: undefined, baseline });
  });
  async function confirmAttempt(state: State, signal: AbortSignal, recover = false) {
    const attempt = state.attempt!;
    let receipt = await vault.receipt(state.path, attempt.operationId, signal);
    if (recover && receipt.receipt === null) {
      const observed = await vault.inspect(state.path, signal);
      if (observed.hash !== attempt.expectedHash) throw new CohortHold('receipt');
      await dispatchSave(state, signal, true);
      receipt = await vault.receipt(state.path, attempt.operationId, signal);
    }
    if (receipt.receipt === 'not_saved') {
      if (receipt.receiptPreviousHash !== attempt.expectedHash) throw new CohortHold('receipt');
      put({ ...state, attempt: undefined });
      return;
    }
    if (receipt.receipt !== 'saved_locally_pending_sync' || !receipt.receiptHash ||
        receipt.receiptPreviousHash !== attempt.expectedHash || receipt.receiptHash === attempt.expectedHash)
      throw new CohortHold('receipt');
    await vault.identity(signal);
    settle(state, { hash: receipt.receiptHash, actions: attempt.actions }, true);
  }

  async function confirmMove(state: State, signal: AbortSignal, recover = false) {
    const move = state.move!;
    let receipt = await vault.moveReceipt(move.operationId, signal);
    if (recover && receipt === null) {
      const source = await vault.inspect(project.path, signal);
      if (source.hash !== move.expectedHash || source.hasCompanion || source.destinationOccupied) throw new CohortHold('move');
      try { await vault.move(move.operationId, move.expectedHash, signal, true); }
      catch { throw new CohortHold('move'); }
      receipt = await vault.moveReceipt(move.operationId, signal);
    }
    if (!receipt || receipt.operationId !== move.operationId || receipt.vaultId !== parsed.vaultId ||
        receipt.path !== project.path || receipt.destination !== project.renameTo ||
        receipt.localExpectedHash !== move.expectedHash) throw new CohortHold('move');
    if (receipt.outcome === 'not_moved') { put({ ...state, move: undefined }); return false; }
    if (receipt.outcome !== 'moved_locally_pending_sync') throw new CohortHold('move');
    const checked = await vault.inspect(project.renameTo, signal);
    if (checked.hash !== move.expectedHash) throw new CohortHold('move');
    put({ ...state, path: project.renameTo, move: undefined });
    return true;
  }

  async function dispatchSave(state: State, signal: AbortSignal, replay = false) {
    const attempt = state.attempt!;
    const result = await vault.save(state.path, attempt, signal, replay).catch(error => {
      if (replay) throw new CohortHold('receipt');
      throw error;
    });
    if (result.operationId !== attempt.operationId) throw new CohortHold('receipt');
    if (result.outcome === 'not_saved') {
      put({ ...state, attempt: undefined });
      throw new CohortHold(result.reason === 'changed' ? 'observation' : 'receipt');
    }
  }

  async function sync(signal: AbortSignal) {
    await vault.identity(signal);
    if (get().move) await confirmMove(get(), signal, true);
    if (get().attempt) await confirmAttempt(get(), signal, true);
    const observed = await vault.inspect(get().path, signal);
    if (!observe(get(), observed)) throw new CohortHold('observation');
    const state = get();
    const baseline = state.baseline!;
    const actions = bound();
    if (actions.length === baseline.actions.length && actions.every((row, i) =>
      row.id === baseline.actions[i].id && sameValues(row, baseline.actions[i]))) {
      settle(state, baseline, false);
      return;
    }
    const text = actionSection(actions, context.name, { text: observed.text, baseline: baseline.actions });
    await vault.identity(signal);
    signal.throwIfAborted();
    const attempt = { operationId: noteOperationId(), expectedHash: baseline.hash, text, actions };
    db.transaction(() => {
      put({ ...state, attempt });
      setSaveId.run(attempt.operationId);
    })();
    await dispatchSave(get(), signal);
    await confirmAttempt(get(), signal);
    if (get().baseline?.hash === observed.hash) throw new CohortHold('receipt');
  }
  async function trySync(signal: AbortSignal) {
    try { await sync(signal); lastHold = undefined; return 'ready' as const; }
    catch (error) { return hold(error); }
  }

  const commit = db.transaction((id: string, fingerprint: string, command: Direct) => {
    const result = app.commands.execute(command);
    if (result.status === 'rejected' || result.status === 'unresolved' || !result.actionId) return result;
    const action = current().find(row => row.id === result.actionId);
    if (command.kind !== 'delete') {
      // Refuse an action the restricted Markdown adapter cannot project.
      actionSection(current(), context.name);
    }
    const values = command.kind === 'delete' ? null : command.kind === 'add' ? {
      title: action!.title, status: action!.status, contexts: action!.contexts,
    } : Object.fromEntries(Object.keys(command.patch).map(key => [key, action![key as keyof ActionValues]]));
    // The checked sync immediately before admission established the no-write state.
    insert.run(id, fingerprint, result.status === 'unchanged' ? 'unchanged' : 'pending',
      result.actionId, JSON.stringify({ actionId: result.actionId, values }));
    return result;
  });

  function translate(id: string, input: DirectInput): Direct | 'changed' | 'missing_action' {
    const base = { owner, requestId: directId(id) };
    const actions = current();
    if ('version' in input && input.version !== undefined && input.version !== version()) return 'changed';
    if (input.operation === 'undoCompletion' && input.sectionVersion !== digestSection(view().text)) return 'changed';
    if (input.operation === 'add') {
      const values = splitActionContexts(withActionContexts(input.text, '', input.contexts));
      return { ...base, kind: 'add', title: values.body, contexts: values.names };
    }
    const matched = input.operation === 'editById' ? input.actionId
      : input.operation === 'editByText' ? actions.find(action =>
        withActionContexts(action.title, '', [...action.contexts]) === input.text)?.id
      : actions[input.line - 1]?.id;
    if (!matched) return 'missing_action';
    const target = { ...base, actionId: matched };
    if (input.operation === 'delete') return { ...target, kind: 'delete' };
    if (input.operation === 'undoCompletion') return { ...target, kind: 'edit', patch: { status: input.previousStatus ?? 'todo' } };
    if (input.operation !== 'edit') return { ...target, kind: 'edit', patch: { status: input.status } };
    const row = actions[input.line - 1];
    const change = input.text !== undefined || input.contexts !== undefined
      ? splitActionContexts(withActionContexts(input.text ?? row.title,
        withActionContexts(row.title, '', [...row.contexts]), input.contexts)) : undefined;
    const status = input.status ?? (input.complete === undefined ? undefined : input.complete ? 'done' : 'todo');
    return { ...target, kind: 'edit', patch: { ...(change && { title: change.body, contexts: change.names }), ...(status && { status }) } };
  }
  const digestSection = (text: string) => createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('hex');

  const change = (id: string, input: DirectInput, signal: AbortSignal, inspectResult?: (priorStatus: string | undefined) => void) => serialize(async () => {
    const fingerprint = digest(input);
    const prior = find.get(id);
    if (prior) {
      if (prior.digest !== fingerprint) return 'changed' as const;
      if (prior.state === 'pending') await trySync(signal);
      return find.get(id)!.state;
    }
    // Pull ahead of a new command so old views cannot target the wrong action.
    const readiness = await trySync(signal);
    if (readiness !== 'ready' || pending.get()) return 'unavailable' as const;
    const command = translate(id, input);
    if (typeof command === 'string') return command;
    const contexts = command.kind === 'add' ? command.contexts : command.kind === 'edit' ? command.patch.contexts : undefined;
    if (contexts?.some(name => name !== context.name)) return 'invalid_section' as const;
    const previous = command.kind === 'edit' ? current().find(row => row.id === command.actionId)?.status : undefined;
    let result;
    try { result = commit(id, fingerprint, command); }
    catch (error) {
      if (error instanceof CohortHold && error.reason === 'section') return 'invalid_section' as const;
      throw error;
    }
    if (result.status === 'rejected' || result.status === 'unresolved') return 'invalid_section' as const;
    if (result.status === 'unchanged') return 'unchanged' as const;
    inspectResult?.(previous);
    await trySync(signal);
    return find.get(id)!.state;
  });

  function projectActionRoute(target: ActionTarget) {
    if (target.kind !== 'project' || !vault.protectsReference(target)) return 'legacy';
    return target.id === project.renameTo && get().path !== project.renameTo ? 'reserved' : 'cohort';
  }
  async function read(signal: AbortSignal) {
    await vault.identity(signal);
    if (!get().baseline) throw new CohortHold('binding');
    return view();
  }
  const stop = new AbortController();
  bb.onDispose(async () => { closing = true; stop.abort(); await active; });
  bb.background.schedule('sync-disposable-action-cohort', '* * * * *', () =>
    serialize(() => trySync(AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]))).then(() => {}));

  return {
    manifest: parsed, guardedSdk: vault.guardedSdk, matchesSelection: vault.matchesSelection,
    protectsReference: vault.protectsReference, projectActionRoute, scope, read, change,
    async readEnumeratedProjectActions(target, signal) {
      // Inventory rows name physical occupants. An old alias can only be
      // used as a reference to the cohort and cannot identify a new row.
      const state = get();
      if (state.path !== target.id || state.move) return null;
      await vault.inspect(state.path, signal);
      if (get().path !== state.path || get().move) return null;
      if (!get().baseline) throw new CohortHold('binding');
      return view();
    },
    completionVersion: () => digestSection(view().text),
    boundArea(path: string, properties: Record<string, unknown>, notes: ReadonlySet<string>) {
      const state = get();
      if (state.baseline && state.path === path && properties.id === project.id && properties.area === parsed.area.id &&
          notes.has(parsed.area.path)) return parsed.area.path;
    },
    async resolve(target: ActionTarget, signal: AbortSignal) {
      if (!vault.protectsReference(target)) return undefined;
      if (projectActionRoute(target) === 'reserved') throw new CohortHold('binding');
      await vault.identity(signal);
      const state = get();
      if (!state.baseline || state.move) throw new CohortHold('binding');
      const binding = target.kind === 'project' ? project : parsed.area;
      const path = target.kind === 'project' ? state.path : binding.path;
      return { id: path, title: posix.basename(path, '.md'), stableId: binding.id };
    },
    saveState(id: string) {
      const row = find.get(id);
      return row && { state: row.state, saveId: row.save_id };
    },
    actionId: (requestId: string) => find.get(requestId)?.action_id ?? undefined,
    commitState: (requestId: string) => find.get(requestId)?.state ? 'committed' as const : 'not_found' as const,
    status: () => ({ generation, source: parsed.vaultId, projectId: project.id, path: get().path, areaId: parsed.area.id,
      observation: get().observation, active: !!get().baseline, pending: !!pending.get(), hold: lastHold ?? null }),
    sync: (signal: AbortSignal) => serialize(() => trySync(signal)),
    rename: (signal: AbortSignal) => serialize(async () => {
      const state = get();
      try {
        if (state.move) { await vault.identity(signal); return await confirmMove(state, signal, true); }
        if (state.path === project.renameTo) return true;
        await sync(signal);
        const observed = await vault.inspect(state.path, signal);
        if (observed.hasCompanion || observed.destinationOccupied || observed.hash !== get().baseline?.hash) throw new CohortHold('move');
        signal.throwIfAborted();
        const move = { operationId: noteOperationId(), expectedHash: observed.hash };
        put({ ...get(), move });
        await vault.move(move.operationId, move.expectedHash, signal);
        return await confirmMove(get(), signal);
      } catch (error) { hold(error); return false; }
    }),
    next: async (signal: AbortSignal) => {
      await vault.identity(signal);
      if (!get().baseline) throw new CohortHold('binding');
      const action = app.queries.open(owner)[0];
      return { text: action ? withActionContexts(action.title, '', [...action.contexts]) : null };
    },
  };
}
