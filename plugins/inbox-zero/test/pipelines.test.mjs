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
function fixture(t, { legacy, screenerRows = emails.slice(0, 3), cleanup, discoveryInterval = 0 } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE decision_deck_v1 (id INTEGER PRIMARY KEY, body TEXT NOT NULL); ${pipelineMigration}`);
  if (legacy) db.prepare('INSERT INTO decision_deck_v1 VALUES (1, ?)').run(JSON.stringify(legacy));
  const inboxRows = emails.slice(3);
  const h = harness(cleanup, { inventoryRows: [...screenerRows, ...inboxRows] });
  const recorded = [];
  const seen = [];
  const base = h.ports;
  const inventories = new Map([['screener', screenerRows], ['inbox', inboxRows]]);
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
    skim: async (_mailbox, ids) => [...h.inventory.values()].filter(row => ids.includes(row.emailId)).map(row =>
      ({ ...row, inFolder: true, skim: { sender: 'member@example.test', receivedAt: date } })),
  };
  const make = () => mailboxPipelines(db, ports, { record: (before, after) => recorded.push([before, after]),
    importLegacy() {},
    retireLegacy: () => assert.fail('fixture has no unsupported legacy state') }, discoveryInterval);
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
  async function prepare(id, subject, group = [], recheckKey) {
    const deck = manager.get(id);
    const row = board(id).conversations.find(row => row.conversationId === subject);
    await deck.searchMail(row.threadId, id, subject, { filter: { text: 'fixture' } });
    for (const candidate of group) await deck.reviewOriginal(row.threadId, id, subject, screenerRows.find(row => row.conversationId === candidate).emailId);
    const { covered } = await deck.selectGroup(row.threadId, id, subject, group);
    for (const member of covered) {
      for (const emailId of member.emailIds) await deck.reviewOriginal(row.threadId, id, subject, emailId);
    }
    await deck.ready(row.threadId, id, subject, { brief: 'An update.\n\nReview the project.', archive: true, recheckKey });
    h.threads.get(row.threadId).busy = false;
  }
  return { get manager() { return manager; }, board, tick, until, prepare, seen, recorded, inventories, h, db,
    async restart() { await manager.dispose(); manager = make(); } };
}

const queueRows = count => Array.from({ length: count }, (_, i) => ({
  emailId: `Mqueue${i + 1}`, conversationId: `Tqueue${i + 1}`, subject: `Queued conversation ${i + 1}`,
}));

function mailboxReview(f, sessionId) {
  const deck = f.manager.get(sessionId);
  const row = index => f.board(sessionId).conversations.find(row => row.conversationId === `Tqueue${index}`);
  return {
    row,
    async prepare(index, recheckKey) {
      await f.until(() => row(index)?.threadId && f.h.threads.get(row(index).threadId)?.busy);
      await f.prepare(sessionId, row(index).conversationId, [], recheckKey);
    },
    async approve(index) {
      const { conversationId, threadId, card } = row(index);
      return deck.approve({ sessionId, conversationId, requestId: randomUUID(), archive: true,
        fingerprint: card.plan.fingerprints.archive }, threadId);
    },
  };
}

test('ready cards hold mailbox slots and standing screening resumes when a slot opens', async t => {
  const discoveryInterval = 60_000;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const screenerRows = queueRows(8);
  screenerRows.splice(1, 0, { ...screenerRows[0], emailId: 'Mqueue1-reply' });
  const screened = [];
  const f = fixture(t, { screenerRows, discoveryInterval, cleanup: {
    load: async () => ({ rules: [{ action: 'archive' }] }),
    async screen({ rows }, _rules, _signal, _offset, report) {
      screened.push(rows[0].conversationId);
      if (rows[0].emailId === 'Mqueue7') report({}, { ...rows[0], ruleTitle: 'Synthetic rule' });
      report({ screened: rows.length });
    },
  } });
  const id = (await f.manager.add(scope)).session.id;
  const review = mailboxReview(f, id);
  for (let i = 1; i <= 6; i++) await review.prepare(i);
  assert.equal(f.board(id).conversations.filter(row => row.status === 'ready').length, 6);
  assert.equal(f.board(id).emailCounts.now, 7);

  const arrival = queueRows(9).at(-1);
  screenerRows.push(arrival);
  f.h.inventory.set(arrival.emailId, arrival);
  f.h.inFolder.add(arrival.emailId);
  t.mock.timers.tick(discoveryInterval);
  await f.until(() => review.row(9));
  await f.tick();
  assert.deepEqual(screened, queueRows(6).map(row => row.conversationId));
  assert.deepEqual([7, 8, 9].map(index => review.row(index).status), ['found', 'found', 'found']);

  await review.approve(1);
  await f.until(() => review.row(8).threadId);
  assert.equal(review.row(7).result.automatic, 'Synthetic rule');
  assert.equal(review.row(9).status, 'found');
  await review.prepare(8);
  await f.tick();
  assert.equal(f.board(id).conversations.filter(row => row.status === 'ready').length, 6);
  assert.equal(review.row(9).status, 'found');
  assert.deepEqual(screened, queueRows(8).map(row => row.conversationId));
  assert.deepEqual(f.h.writes, ['Mqueue1', 'Mqueue1-reply']);
});

test('a saved overfull mailbox keeps its ready cards even when a queued row comes first', async t => {
  const f = fixture(t, { screenerRows: queueRows(8) });
  const id = (await f.manager.add(scope)).session.id;
  let review = mailboxReview(f, id);
  await f.until(() => review.row(1)?.threadId);
  f.h.threads.get(review.row(1).threadId).busy = false;
  await f.until(() => review.row(1).status === 'blocked');
  for (let i = 2; i <= 7; i++) await review.prepare(i);
  const deck = f.manager.get(id);
  const recheckKey = review.row(1).recheckKey;
  deck.recheck({ sessionId: id, conversationId: 'Tqueue1', recheckKey });
  await review.prepare(1, recheckKey);
  for (let i = 1; i <= 7; i++) deck.skip({ sessionId: id, conversationId: `Tqueue${i}` });
  assert.equal(f.board(id).conversations[0].conversationId, 'Tqueue8');
  await f.restart();
  review = mailboxReview(f, id);
  await f.tick();
  assert.equal(f.board(id).emailCounts.now, 7);
  assert.equal(review.row(8).status, 'found');

  await review.approve(1);
  await f.tick();
  assert.equal(f.board(id).emailCounts.now, 6);
  assert.equal(review.row(8).status, 'found');

  await review.approve(2);
  await f.until(() => review.row(8).threadId);
  assert.equal(review.row(8).status, 'preparing');
  assert.equal(f.board(id).emailCounts.now, 5);
});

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
    archive: true, fingerprint: row.card.plan.fingerprints.archive };
  await assert.rejects(f.manager.get(first).approve({ ...input, archive: false }), /plan changed/);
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
  assert.deepEqual(f.h.writes, ['Mlead', 'Mlead2', 'Mextra']);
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
  const f = fixture(t, { legacy: old });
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
