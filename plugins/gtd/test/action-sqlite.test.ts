import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import { sqliteProductionActionStore } from '../adapters/action-sqlite.ts';

test('WAL backup and reopen preserve rows, effects and request IDs in one transaction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gtd-actions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'data.db');
  const backup = join(dir, 'backup.db');
  let db = new Database(file);
  t.after(() => { if (db.open) db.close(); });
  assert.equal(db.pragma('journal_mode = WAL', { simple: true }), 'wal');
  db.pragma('foreign_keys = ON');
  const owner = { kind: 'project', id: 'paint' } as const;
  let id = 0;
  const application = () => actionApplication(sqliteProductionActionStore(db), () => 'action-' + ++id);
  let app = application();
  const seed: ActionCommand = { kind: 'reconcile', requestId: 'seed', owner,
    actions: [{ title: 'Buy paint', status: 'todo', contexts: [] }] };
  const initial = app.commands.execute(seed);
  assert.ok(initial.status === 'committed' && initial.baseline);
  const actionId = initial.baseline[0].id;
  const rename: ActionCommand = { kind: 'edit', requestId: 'rename', owner, actionId, expectedVersion: 1,
    patch: { title: 'Buy a roller', status: 'done' } };
  // A failure writing the journal leaves no row change and no request behind.
  db.exec(`CREATE TEMP TRIGGER fail_journal BEFORE INSERT ON gtd_production_action_journal
    BEGIN SELECT RAISE(ABORT, 'synthetic_journal_failure'); END;`);
  assert.throws(() => app.commands.execute(rename), /synthetic_journal_failure/);
  assert.equal(app.queries.list(owner)[0].title, 'Buy paint');
  for (const table of ['requests', 'journal']) {
    assert.equal(db.prepare(`SELECT count(*) FROM gtd_production_action_${table}`).pluck().get(), 1);
  }
  db.exec('DROP TRIGGER fail_journal');
  const applied = app.commands.execute(rename);
  assert.equal(applied.sequence, initial.sequence + 1);
  const echo = app.queries.list(owner);
  assert.equal(app.commands.execute({ kind: 'reconcile', requestId: 'echo', owner, baseline: echo, actions: echo }).status, 'unchanged');

  const verify = () => {
    assert.deepEqual(app.commands.execute(seed), initial);
    assert.deepEqual(app.commands.execute(rename), applied);
    assert.deepEqual(app.queries.list(owner), echo);
    const entries = db.prepare(`SELECT j.effects, r.request_id, r.source, r.sequence
      FROM gtd_production_action_journal j JOIN gtd_production_action_requests r USING(sequence) ORDER BY r.sequence`).all() as
      { effects: string; request_id: string; source: string; sequence: number }[];
    assert.deepEqual(entries.map(({ request_id, source }) => [request_id, source]), [['seed', 'observation'], ['rename', 'direct']]);
    assert.deepEqual(JSON.parse(entries[1].effects).changes, [{
      before: { id: actionId, title: 'Buy paint', status: 'todo', contexts: [], version: 1, present: true },
      after: { id: actionId, title: 'Buy a roller', status: 'done', contexts: [], version: 2, present: true },
    }]);
    assert.equal(id, 1);
  };

  await db.backup(backup);
  assert.equal(app.commands.execute({ kind: 'delete', requestId: 'after-backup', owner, actionId }).status, 'committed');
  db.close();
  db = new Database(file);
  app = application();
  assert.deepEqual(app.queries.list(owner), []);
  assert.deepEqual(app.commands.execute(rename), applied);
  db.close();

  db = new Database(backup);
  app = application();
  verify();
  assert.equal(db.prepare('SELECT request_id FROM gtd_production_action_requests WHERE request_id = ?').get('after-backup'), undefined);
  assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
