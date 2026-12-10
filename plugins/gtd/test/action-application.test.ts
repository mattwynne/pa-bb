import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { memoryActionStore } from '../adapters/action-memory.ts';
import { sqliteProductionActionStore } from '../adapters/action-sqlite.ts';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import type { ActionStore } from '../application/action-store.ts';
import type { ActionOwner, ActionStatus, BoundAction } from '../domain/action.ts';

const project: ActionOwner = { id: 'paint', kind: 'project' };
const todo = (title: string, status: ActionStatus = 'todo', contexts: string[] = []) => ({ title, status, contexts });

function fixture(store: ActionStore) {
  let id = 0;
  let request = 0;
  const { commands, queries } = actionApplication(store, () => 'action-' + ++id);
  type Input = ActionCommand extends infer Command ? Command extends ActionCommand
    ? Omit<Command, 'requestId' | 'owner'> : never : never;
  const execute = (command: Input, requestId = 'request-' + ++request, owner = project) =>
    commands.execute({ ...command, requestId, owner });
  function seed(...actions: ReturnType<typeof todo>[]): readonly BoundAction[] {
    const result = execute({ kind: 'reconcile', actions }, 'first');
    assert.ok((result.status === 'committed' || result.status === 'unchanged') && result.baseline);
    return result.baseline;
  }
  return { execute, seed, list: () => queries.list(project), queries };
}

const stores: Record<string, (t: TestContext) => ActionStore> = {
  memory: memoryActionStore,
  SQLite(t) {
    const db = new Database(':memory:');
    t.after(() => db.close());
    return sqliteProductionActionStore(db);
  },
};

for (const [name, store] of Object.entries(stores)) {
  test(name + ' imports once and preserves an independent completion through addition and echo', t => {
    const f = fixture(store(t));
    const paint = todo('Buy paint');
    const baseline = f.seed(paint);
    const firstId = baseline[0].id;
    const done = f.execute({ kind: 'edit', actionId: firstId, patch: { status: 'done' } });
    const actions = [paint, todo('Wash the brushes')];
    const add = f.execute({ kind: 'reconcile', actions, baseline }, 'scan');
    assert.equal(add.status, 'committed');
    assert.ok(done.sequence < add.sequence);
    assert.deepEqual(f.list().map(({ id, status, title }) => ({ id, status, title })), [
      { id: firstId, status: 'done', title: paint.title },
      { id: 'action-2', status: 'todo', title: actions[1].title },
    ]);
    assert.deepEqual(f.seed(paint), baseline);
    assert.throws(() => f.execute({ kind: 'add', title: 'PRIVATE_SENTINEL' }, 'first'),
      { message: 'action_request_reused' });
    assert.deepEqual(f.execute({ kind: 'reconcile', actions, baseline }, 'scan'), add);
    const echoed = f.list().map(({ id, title, status, contexts }) => ({ id, title, status, contexts }));
    assert.equal(f.execute({ kind: 'reconcile', actions: echoed, baseline: echoed }).status, 'unchanged');
  });

  test(name + ' validates exact titles and preserves direct add, edit, and open-list behavior', t => {
    const f = fixture(store(t));
    const [paint] = f.seed(todo('Buy paint', 'done'), todo('Buy Paint'));
    const duplicate = f.execute({ kind: 'add', title: ' Buy paint ' });
    assert.deepEqual(duplicate, { status: 'rejected', reason: 'duplicate_title', title: 'Buy paint', sequence: 2, owner: project });
    assert.equal(f.execute({ kind: 'add', title: 'Buy paint' }, undefined, { ...project, id: 'shed' }).status, 'committed');
    assert.equal(f.execute({ kind: 'edit', actionId: paint.id, patch: { title: 'Buy Paint' } }).status, 'rejected');
    assert.equal(f.execute({ kind: 'add', title: '  Wash up  ', contexts: ['Home', 'Home'] }).status, 'committed');
    const [added] = f.list();
    assert.equal(added.title, 'Wash up');
    assert.deepEqual(added.contexts, ['Home']);
    assert.equal(added.status, 'todo');
    assert.equal(f.execute({ kind: 'edit', actionId: added.id, expectedVersion: 1,
      patch: { title: 'Set up', status: 'in_progress' } }).status, 'committed');
    assert.deepEqual(f.queries.open(project, ['Home']).map(action => action.title), ['Set up']);
    assert.deepEqual(f.queries.open(project, [null]).map(action => action.title), ['Buy Paint']);
    const rejected = f.execute({ kind: 'delete', actionId: added.id, expectedVersion: 1 });
    assert.ok(rejected.status === 'rejected' && rejected.reason === 'version_changed');
    assert.equal(f.execute({ kind: 'edit', actionId: added.id, patch: { contexts: [] } }).status, 'committed');
    assert.equal(f.queries.open(project, ['Home']).length, 0);
  });

  test(name + ' keeps the ID for one position-preserving rename', t => {
    const f = fixture(store(t));
    const baseline = f.seed(todo('Buy paint'), todo('Lay tarp'));
    f.execute({ kind: 'edit', actionId: baseline[0].id, patch: { status: 'done', contexts: ['Home'] } });
    const rename = f.execute({ kind: 'reconcile', baseline, actions: [todo('Buy a roller'), todo('Lay tarp')] });
    assert.ok(rename.status === 'committed' && rename.baseline);
    assert.deepEqual(f.list()[0], { id: baseline[0].id, title: 'Buy a roller', contexts: ['Home'],
      status: 'done', version: 3, present: true });
  });

  test(name + ' takes in lines it cannot match one for one: unchanged old actions go as deleted lines do, new lines are new', t => {
    const f = fixture(store(t));
    const baseline = f.seed(todo('A'), todo('B'), todo('C'), todo('D'));
    const result = f.execute({ kind: 'reconcile', baseline, actions: [todo('X'), todo('B'), todo('D'), todo('Y', 'done')] });
    assert.ok(result.status === 'committed' && result.baseline);
    assert.deepEqual(f.list().map(({ title, status }) => [title, status]), [['X', 'todo'], ['B', 'todo'], ['D', 'todo'], ['Y', 'done']]);
    assert.deepEqual(result.baseline.map(({ id }) => id), f.list().map(({ id }) => id));
    assert.equal(f.list()[1].id, baseline[1].id);
    assert.ok(!f.list().some(({ id }) => id === baseline[0].id || id === baseline[2].id));
  });

  test(name + ' keeps an old action GTD changed since the note showed it, until a later note deletes its line', t => {
    const f = fixture(store(t));
    const baseline = f.seed(todo('A'), todo('B'), todo('C'));
    f.execute({ kind: 'edit', actionId: baseline[0].id, patch: { status: 'in_progress' } });
    const taken = f.execute({ kind: 'reconcile', baseline, actions: [todo('X'), todo('B'), todo('Y')] });
    assert.ok(taken.status === 'committed' && taken.baseline);
    assert.deepEqual(f.list().map(({ title }) => title), ['A', 'X', 'B', 'Y']);
    assert.deepEqual(taken.baseline.map(({ title }) => title), ['X', 'B', 'Y']);
    // GTD writes A back; the note then shows it, and later the owner deletes its line.
    const written = f.execute({ kind: 'reconcile', baseline: taken.baseline, actions: [todo('A', 'in_progress'), todo('X'), todo('B'), todo('Y')] });
    assert.ok(written.status === 'unchanged' && written.baseline);
    assert.equal(written.baseline[0].id, baseline[0].id);
    const deleted = f.execute({ kind: 'reconcile', baseline: written.baseline, actions: [todo('X'), todo('B'), todo('Y')] });
    assert.ok(deleted.status === 'committed' && deleted.baseline);
    assert.equal(f.execute({ kind: 'reconcile', baseline: deleted.baseline, actions: [todo('X'), todo('B'), todo('Y')] }).status, 'unchanged');
    assert.deepEqual(f.list().map(({ title }) => title), ['X', 'B', 'Y']);
  });

  test(name + ' never binds a new line to an action GTD deleted before the note showed it', t => {
    const f = fixture(store(t));
    const baseline = f.seed(todo('A'), todo('B'));
    f.execute({ kind: 'delete', actionId: baseline[0].id });
    assert.equal(f.execute({ kind: 'reconcile', baseline, actions: [todo('X'), todo('B')] }).status, 'committed');
    assert.deepEqual(f.list().map(({ title }) => title), ['X', 'B']);
    assert.notEqual(f.list()[0].id, baseline[0].id);
  });

  test(name + ' never binds a new line to an action GTD renamed and then deleted, even a completed one', t => {
    const f = fixture(store(t));
    const baseline = f.seed(todo('A'), todo('B'));
    f.execute({ kind: 'edit', actionId: baseline[0].id, patch: { title: 'E' } });
    f.execute({ kind: 'delete', actionId: baseline[0].id });
    f.execute({ kind: 'reconcile', baseline, actions: [todo('E', 'done'), todo('F')] });
    assert.deepEqual(f.list().map(({ title }) => title), ['E', 'F']);
    assert.ok(!f.list().some(({ id }) => id === baseline[0].id));
  });

  test(name + ' reuses the unbound live addition and accepts a completion from the same scan', t => {
    const f = fixture(store(t));
    const baseline = f.seed(todo('A'));
    f.execute({ kind: 'add', title: 'B' });
    const [b] = f.list();
    assert.equal(f.execute({ kind: 'reconcile', baseline, actions: [todo('B'), todo('A')] }).status, 'unchanged');
    const result = f.execute({ kind: 'reconcile', baseline, actions: [todo('B'), todo('A', 'done')] });
    assert.ok(result.status === 'committed' && result.baseline);
    assert.deepEqual(result.baseline.map(({ id }) => id), [b.id, baseline[0].id]);
    assert.deepEqual(f.list(), [b, { ...baseline[0], present: true, version: 2, status: 'done' }]);
  });

  test(name + ' reserves the baseline ID when a BB rename matches an observed addition', t => {
    const f = fixture(store(t));
    const baseline = f.seed(todo('A'));
    f.execute({ kind: 'edit', actionId: baseline[0].id, patch: { title: 'B' } });
    const before = f.list();
    const result = f.execute({ kind: 'reconcile', baseline, actions: [todo('B'), todo('A', 'done')] });
    assert.ok(result.status === 'rejected' && result.reason === 'duplicate_title');
    assert.deepEqual(f.list(), before);
  });

  test(name + ' preserves independent order changes and resolves conflicting fields by receipt order', t => {
    const f = fixture(store(t));
    const actions = ['A', 'B', 'C', 'D', 'E'].map(title => todo(title));
    const baseline = f.seed(...actions);
    const [a, b, c, d, e] = actions;
    f.execute({ kind: 'reconcile', baseline, actions: [b, a, c, d, e] });
    f.execute({ kind: 'reconcile', baseline, actions: [a, b, c, e, d] });
    assert.deepEqual(f.list().map(row => row.title), ['B', 'A', 'C', 'E', 'D']);
    f.execute({ kind: 'edit', actionId: baseline[0].id, patch: { status: 'in_progress', contexts: ['Home'] } });
    f.execute({ kind: 'reconcile', baseline, actions: [todo('A', 'done'), b, c, d, e] });
    assert.deepEqual(f.list().find(action => action.id === baseline[0].id)?.contexts, ['Home']);
    assert.equal(f.list().find(action => action.id === baseline[0].id)?.status, 'done');
  });

  test(name + ' keeps an already received pair order when a later reorder repeats that pair from the baseline', t => {
    const f = fixture(store(t));
    const actions = ['A', 'B', 'C'].map(title => todo(title));
    const [a, b, c] = actions;
    const baseline = f.seed(...actions);
    f.execute({ kind: 'reconcile', baseline, actions: [b, a, c] });
    f.execute({ kind: 'reconcile', baseline, actions: [c, a, b] });
    assert.deepEqual(f.list().map(({ title }) => title), ['C', 'B', 'A']);
  });

  for (const completeFirst of [true, false]) {
    test(name + ' orders completion and deletion on the same ID, completion first ' + completeFirst, t => {
      const f = fixture(store(t));
      const baseline = f.seed(todo('Buy paint'));
      const actionId = baseline[0].id;
      const complete = () => f.execute({ kind: 'edit', actionId, patch: { status: 'done' } }, 'complete');
      const remove = () => f.execute({ kind: 'reconcile', actions: [], baseline }, 'remove');
      const first = completeFirst ? complete() : remove();
      const second = completeFirst ? remove() : complete();
      assert.ok(second.sequence > first.sequence);
      assert.deepEqual(completeFirst ? complete() : remove(), first);
      assert.deepEqual(f.list().map(({ id, status }) => ({ id, status })), completeFirst ? [] : [{ id: actionId, status: 'done' }]);
    });
  }

  test(name + ' applies observation completion to a tombstone and checks the live title on restoration', t => {
    const f = fixture(store(t));
    const baseline = f.seed(todo('Buy paint'));
    const actionId = baseline[0].id;
    const remove = () => f.execute({ kind: 'delete', actionId });
    const finish = () => f.execute({ kind: 'reconcile', actions: [todo('Buy paint', 'done')], baseline });
    assert.equal(remove().status, 'committed');
    assert.equal(finish().status, 'committed');
    assert.equal(f.list()[0].id, actionId);
    assert.equal(remove().status, 'committed');
    f.execute({ kind: 'add', title: 'Buy paint' });
    const rejected = finish();
    assert.ok(rejected.status === 'rejected' && rejected.reason === 'duplicate_title');
    assert.notEqual(f.list()[0].id, actionId);
  });

  test(name + ' rejects malformed values, duplicate lists and alien baselines without changing rows', t => {
    const f = fixture(store(t));
    const baseline = f.seed(todo('Buy paint'), todo('Lay tarp'));
    const prior = f.list();
    const duplicate = f.execute({ kind: 'reconcile', baseline, actions: [todo('Buy paint'), todo('Buy paint', 'done')] });
    assert.ok(duplicate.status === 'rejected' && duplicate.reason === 'duplicate_title');
    assert.equal(f.execute({ kind: 'reconcile', baseline, actions: [todo(' Buy paint '), todo('Buy paint')] }).status, 'rejected');
    const long = todo('A'.repeat(2001));
    assert.equal(f.execute({ kind: 'add', title: long.title }).status, 'rejected');
    assert.equal(f.execute({ kind: 'reconcile', baseline, actions: [long] }).status, 'rejected');
    assert.equal(f.execute({ kind: 'reconcile', baseline: [{ ...long, id: baseline[0].id }], actions: [] }).status, 'rejected');
    assert.equal(f.execute({ kind: 'reconcile', baseline, actions: [todo('')] }).status, 'rejected');
    assert.equal(f.execute({ kind: 'reconcile', baseline: [{ ...baseline[0], id: 'other-owner-id' }], actions: [] }).status, 'rejected');
    assert.equal(f.execute({ kind: 'reconcile', actions: [] }).status, 'rejected');
    assert.deepEqual(f.list(), prior);
  });

  test(name + ' uses canonical values for reconciliation and request reuse', t => {
    const f = fixture(store(t));
    const added = f.execute({ kind: 'add', title: ' A ' }, 'add');
    assert.deepEqual(f.execute({ kind: 'add', title: 'A', contexts: [] }, 'add'), added);
    const other = { ...project, id: 'shed' };
    const observed = f.execute({ kind: 'reconcile', actions: [todo(' B ', 'done', ['Home', 'Home'])] }, 'observe', other);
    assert.deepEqual(f.execute({ kind: 'reconcile', actions: [todo('B', 'done', ['Home'])] }, 'observe', other), observed);
    assert.deepEqual(f.queries.list(other).map(({ title, contexts }) => ({ title, contexts })), [{ title: 'B', contexts: ['Home'] }]);
  });

  test(name + ' rolls back a cross-owner allocator collision and permits a retry', t => {
    const ids = ['taken', 'new', 'taken', 'new', 'unused'];
    const app = actionApplication(store(t), () => ids.shift()!);
    app.commands.execute({ kind: 'add', requestId: 'first', owner: project, title: 'A' });
    const other = { ...project, id: 'shed' };
    const importList = { kind: 'reconcile', requestId: 'second', owner: other, actions: [todo('B'), todo('C')] } as const;
    assert.throws(() => app.commands.execute(importList), { message: 'action_id_allocation_failed' });
    assert.deepEqual(app.queries.list(other), []);
    const retried = app.commands.execute(importList);
    assert.equal(retried.status, 'committed');
    assert.equal(retried.sequence, 2);
    assert.deepEqual(app.queries.list(other).map(({ id }) => id), ['new', 'unused']);
  });

  test(name + ' retains identity for every generated single-slot rename and its independent edits', t => {
    const f = fixture(store(t));
    for (let length = 1; length <= 8; length++) {
      for (let slot = 0; slot < length; slot++) {
        const owner: ActionOwner = { id: `project-${length}-${slot}`, kind: 'project' };
        const actions = Array.from({ length }, (_, index) => todo('Action ' + index));
        const seeded = f.execute({ kind: 'reconcile', actions }, undefined, owner);
        assert.ok(seeded.status === 'committed' && seeded.baseline);
        const old = seeded.baseline[slot];
        f.execute({ kind: 'edit', actionId: old.id, patch: { status: 'done' } }, undefined, owner);
        const renamed = actions.map((action, index) => index === slot ? { ...action, title: 'Renamed' } : action);
        f.execute({ kind: 'reconcile', actions: renamed, baseline: seeded.baseline }, undefined, owner);
        const actual = f.queries.list(owner);
        assert.deepEqual(actual.map(row => row.id), seeded.baseline.map(row => row.id));
        assert.equal(actual[slot].status, 'done');
        assert.equal(actual[slot].title, 'Renamed');
      }
    }
  });
}
