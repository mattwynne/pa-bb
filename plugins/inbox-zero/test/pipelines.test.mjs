import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { deckRpc } from '../deck-contract.ts';
import { mailboxPipelines, pipelineMigration } from '../pipelines.ts';
import { harness, scope, inbox, date } from './folder-fixture.mjs';

const emails = [
  { emailId: 'Mlead', conversationId: 'Tlead', subject: 'Shared project' },
  { emailId: 'Mlead2', conversationId: 'Tlead', subject: 'Re: Shared project' },
  { emailId: 'Mextra', conversationId: 'Textra', subject: 'Related message' },
  { emailId: 'Mother', conversationId: 'Tother', subject: 'Second mailbox' },
];
function fixture(t, legacy) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE decision_deck_v1 (id INTEGER PRIMARY KEY, body TEXT NOT NULL); ${pipelineMigration}`);
  if (legacy) db.prepare('INSERT INTO decision_deck_v1 VALUES (1, ?)').run(JSON.stringify(legacy));
  const h = harness(undefined, { inventoryRows: emails });
  const recorded = [];
  const seen = [];
  const base = h.ports;
  const inventories = new Map([['screener', emails.slice(0, 3)], ['inbox', emails.slice(3)]]);
  const ports = {
    ...base,
    async page(mailbox, ...args) {
      seen.push(mailbox.mailboxId);
      const rows = inventories.get(mailbox.mailboxId);
      if (!rows) return base.page(mailbox, ...args);
      return { status: 'page', state: 'fixed', total: rows.length, rows: [...rows] };
    },
    conversation: async ({ mailboxId }, before, id) =>
      ({ rows: inventories.get(mailboxId).filter(row => row.conversationId === id) }),
    skim: async (_mailbox, ids) => emails.filter(row => ids.includes(row.emailId)).map(row =>
      ({ ...row, inFolder: true, skim: { sender: 'member@example.test', receivedAt: date } })),
  };
  const make = () => mailboxPipelines(db, ports, { record: (before, after) => recorded.push([before, after]),
    importLegacy() {},
    retireLegacy: () => assert.fail('fixture has no unsupported legacy state') }, 0);
  let manager = make();
  t.after(async () => { await manager.dispose(); await h.deck.dispose(); db.close(); });
  const tick = async () => { await manager.wake(); await setImmediate(); };
  async function until(condition) {
    for (let i = 0; i < 50; i++) {
      if (condition()) return;
      await tick();
    }
    assert.fail('Pipelines did not reach the expected state');
  }
  const board = id => deckRpc.deckRead.output.parse(manager.view(id)).session;
  async function prepare(id, subject, group = []) {
    const deck = manager.get(id);
    const row = board(id).conversations.find(row => row.conversationId === subject);
    await deck.searchMail(row.threadId, id, subject, { filter: { text: 'fixture' } });
    for (const candidate of group) await deck.reviewOriginal(row.threadId, id, subject, emails.find(row => row.conversationId === candidate).emailId);
    const { covered } = await deck.selectGroup(row.threadId, id, subject, group);
    for (const member of covered) {
      for (const emailId of member.emailIds) await deck.reviewOriginal(row.threadId, id, subject, emailId);
    }
    await deck.ready(row.threadId, id, subject, { brief: 'An update.\n\nReview the project.', archive: false });
    h.threads.get(row.threadId).busy = false;
  }
  return { get manager() { return manager; }, board, tick, until, prepare, seen, recorded, inventories, h, db,
    async restart() { await manager.dispose(); manager = make(); } };
}

test('exact mailbox keys, durable selection, background discovery and grouped unique counts', async t => {
  const f = fixture(t);
  const [a, duplicate] = await Promise.all([f.manager.add(scope), f.manager.add(scope)]);
  assert.equal(duplicate.session.id, a.session.id);
  const first = a.session.id;
  const second = (await f.manager.add(inbox)).session.id;
  assert.notEqual(first, second);
  assert.equal(f.manager.list().selected, second);
  await f.until(() => f.board(first).conversations.some(row => row.threadId) && f.board(second).conversations.some(row => row.threadId));
  await f.prepare(first, 'Tlead', ['Textra']);
  await f.prepare(second, 'Tother');
  assert.deepEqual(f.board(first).emailCounts, { up_next: 0, preparing: 0, now: 3, applying: 0, done: 0 });
  assert.equal(f.board(first).conversations.filter(row => row.lane === 'now').length, 1);
  assert.equal(f.board(first).conversations[0].skim.sender, 'member@example.test');
  assert.equal(f.board(second).emailCounts.now, 1);
  assert.equal(f.manager.list().selected, second);

  const row = f.board(first).conversations[0];
  const input = { sessionId: first, conversationId: 'Tlead', requestId: randomUUID(),
    archive: false, fingerprint: row.card.plan.fingerprints.keep };
  await assert.rejects(f.manager.get(first).approve({ ...input, archive: true }), /plan changed/);
  const approval = await f.manager.get(first).approve(input, row.threadId);
  assert.equal(approval.inThread, true);
  assert.deepEqual(approval.approved.covered.map(row => row.emailIds), [['Mlead', 'Mlead2'], ['Mextra']]);
  await f.restart();
  assert.equal(f.manager.list().selected, second);
  assert.equal((await f.manager.get(first).approve(input, row.threadId)).inThread, false);
  await f.until(() => f.board(first).emailCounts.done === 3);
  assert.equal(f.board(second).emailCounts.now, 1);
  assert.equal(f.manager.select(first).session.id, first);

  const arrivals = { emailId: 'Mnew', conversationId: 'Tnew', subject: 'Arrived while another mailbox was selected' };
  f.inventories.get('inbox').push(arrivals);
  f.h.inventory.set(arrivals.emailId, arrivals);
  f.h.inFolder.add(arrivals.emailId);
  await f.until(() => f.board(second).conversations.some(row => row.conversationId === 'Tnew'));
  assert.equal(f.manager.list().selected, first);
  assert.equal(f.manager.list().mailboxes.find(row => row.id === second).total, 2);
  assert.deepEqual(f.h.writes, []);
});

test('legacy import retains the existing board without enabling its pending mailbox switch or starting discovery', async t => {
  const h = harness(undefined, { inventoryRows: emails.slice(0, 3) });
  await h.deck.start(scope);
  await h.until(() => h.threads.size === 1);
  const old = h.store.read();
  await h.deck.dispose();
  old.session.phase = 'switching';
  old.session.next = { mailbox: inbox, projectId: 'personal', folder: 'Inbox', inbox: true };
  // Use a stable saved result so there is no synthetic preparation to settle.
  old.session.conversations = old.session.conversations.slice(0, 1).map(row => ({
    ...row, threadId: undefined, status: 'done', prep: undefined, result: { status: 'done', sentence: 'Earlier review finished.' },
  }));
  const f = fixture(t, old);
  await f.tick();
  assert.deepEqual(f.seen, []);
  assert.equal(f.manager.view().session.id, old.session.id);
  assert.equal(f.manager.list().mailboxes[0].enabled, false);
  assert.deepEqual(f.recorded, []);
  await f.restart();
  assert.equal(f.manager.view().session.id, old.session.id);
  assert.equal(f.manager.list().mailboxes.length, 1);
  assert.equal((await f.manager.add(scope)).session.id, old.session.id);
  await f.until(() => f.seen.includes('screener'));
  assert.equal(f.manager.list().mailboxes[0].enabled, true);
  assert.ok(!f.seen.includes('inbox'));
});
