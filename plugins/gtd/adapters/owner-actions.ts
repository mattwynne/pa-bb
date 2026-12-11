import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import { actionEffectOutcome, hasActionProjection } from '../application/action-delivery.ts';
import { changeActions, listActions, type ActionChange, type ActionTarget } from '../core/actions.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { digest } from '../core/digest.ts';
import type { BoundAction } from '../domain/action.ts';
import { sqliteProductionActionStore } from './action-sqlite.ts';
import { Hold, reason } from './owner-holds.ts';
import type { SqliteAreas } from './area-sqlite.ts';
import { bindingId, ownerKind, type OwnerKind, type productionActionRegistry, type Registry } from './project-action-registry.ts';
import type { SqliteProjects } from './project-sqlite.ts';
import { plainTodo, renderTodo } from './todo-section.ts';
import { scopeOf, type Selected } from './vault-access.ts';

/**
 * GTD's own Action changes for a Project's or Area's owner: the Action list itself, each change a page or tool makes and
 * its request record, what the page shows of the list, and which owners have changes still to write to their note. Reads
 * and writes GTD's database only; delivering a change to the note is the TODO delivery's work.
 */

/** GTD's record of one Action change request and where its delivery to the note stands. */
export type Request = { id: string; generation: string; fingerprint: string; state: 'pending' | 'applied' | 'unchanged' | 'needs_attention' | 'local';
  action_id: string; effect: string; save_id: string | null };
export type Status = 'todo' | 'in_progress' | 'done';
/** An Action change from a page or tool, as `changeLocal` takes it. */
export type Change = ActionChange | { operation: 'editById'; actionId: string; status: Status }
  | { operation: 'editByText'; text: string; status: Status }
  | { operation: 'undoCompletion'; line: number; sectionVersion: string; previousStatus?: 'todo' | 'in_progress' };
type Direct = Exclude<ActionCommand, { kind: 'reconcile' }>;

type Db = ReturnType<BbPluginApi['storage']['database']>;
function tryRender(base: Registry['baseline'], items: BoundAction[]) {
  try { return renderTodo(base, items); } catch { return plainTodo(items, base.newline); }
}

export function ownerActions({ db, registry, catalog, areas }: { db: Db;
  registry: Pick<ReturnType<typeof productionActionRegistry>, 'put' | 'page' | 'generation'>; catalog?: SqliteProjects; areas?: SqliteAreas }) {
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
  /** The save that will deliver a pending request. Runs inside the caller's transaction. */
  const recordSave = (id: string, operationId: string) =>
    db.prepare('UPDATE gtd_production_requests SET save_id = ? WHERE id = ?').run(operationId, id);
  /** A Project or Area in GTD's catalog. Its Action list is GTD's, and its TODO section follows it. */
  const ownsProject = (row: Registry) => catalog?.imported(row.generation) === true || areas?.owns(row.generation) === true;
  const owner = (row: Registry) => ({ kind: ownerKind(row), id: row.generation });
  const current = (row: Registry): BoundAction[] => actions.queries.list(owner(row))
    .map(({ id, title, status, contexts }) => ({ id, title, status, contexts }));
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
  /** Remove one open Project or Area Action for a conversion inside the caller's transaction. */
  function takeAction(generation: string, actionId: string, requestId: string, kind: OwnerKind = 'project') {
    const owner = { kind, id: generation };
    const action = actions.queries.list(owner).find(row => row.id === actionId && row.status !== 'done');
    if (!action) return;
    const result = actions.commands.execute({ kind: 'delete', owner, actionId, requestId: 'production:request:' + requestId });
    return 'actionId' in result ? action.title : undefined;
  }
  const requests = { find, pending, settle, recordSave };
  return { actions, requests, ownsProject, owner, current, undelivered, localRow, initializeLocalActions, localActions, changeLocal, takeAction };
}
export type OwnerActions = ReturnType<typeof ownerActions>;
