import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { planProgress } from '../deck.ts';
import { mailboxPipelines, pipelineMigration } from '../pipelines.ts';
import { harness, scope } from './folder-fixture.mjs';

const steps = ['Read the booking', 'Draft a reply'].map(content => ({ content, status: 'pending' }));
const mail = Array.from({ length: 25 }, (_, i) => ({
  emailId: 'M' + i, conversationId: 'T' + i, subject: 'Booking ' + i,
}));

// Seed an overfull saved Mailbox without launching a worker for every Plan.
async function fixture(t) {
  const h = harness(undefined, { inventoryRows: [mail[0]] });
  h.controls.readChecklist = () => steps;
  await h.deck.start(scope);
  await h.ready();
  await h.deck.dispose();
  const state = h.store.read();
  delete state.session.planVersions;
  const { session } = state;
  const [first] = session.conversations;
  session.nextDiscoveryAt = Date.now() + 60_000;
  session.conversations = mail.map(({ conversationId, emailId }, i) => i === 0 ? first : {
    ...first, conversationId, emailIds: [emailId], threadId: conversationId, topicId: randomUUID(), planId: randomUUID(),
    source: { ...first.source, messages: [{ ...first.source.messages[0], id: emailId }] },
  });
  const db = new DatabaseSync(':memory:');
  db.exec(pipelineMigration);
  const put = db.prepare('INSERT OR REPLACE INTO iz_pipelines VALUES (?, ?, ?, ?)');
  function seed(id, accountId, conversations) {
    const mailbox = { accountId, mailboxId: id };
    put.run(id, accountId, id, JSON.stringify({ revision: 1, session: { ...session, id, mailbox, conversations } }));
  }
  put.run(session.id, scope.accountId, scope.mailboxId, JSON.stringify(state));
  const peer = (id, rows) => seed(id, scope.accountId, rows);
  peer('second', []);
  peer('third', []);
  seed('unrelated', 'different-account', [{ ...first }]);

  const counts = { scans: 0, reads: 0, batches: [], checklists: 0, saves: 0 };
  const measured = {
    exec(sql) {
      if (sql === 'BEGIN IMMEDIATE') h.controls.beforeTransaction?.();
      db.exec(sql);
    },
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (!/SELECT .*body FROM iz_pipelines/i.test(sql)) return stmt;
      return {
        all(...args) { counts.scans++; return stmt.all(...args); },
        get(...args) { counts.reads++; return stmt.get(...args); },
      };
    },
  };
  const manager = mailboxPipelines(measured, {
    ...h.ports,
    progress: async keys => {
      counts.batches.push(keys.length);
      return Object.fromEntries(keys.map(key => [key, planProgress(steps)]));
    },
    checklist(id) { counts.checklists++; return h.ports.checklist(id); },
  }, { record() { counts.saves++; } });
  t.after(async () => { await manager.dispose(); db.close(); });
  counts.scans = counts.reads = 0;
  const saved = () => JSON.parse(db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(session.id).body);
  function concurrentSave(change) {
    const next = saved();
    change(next.session.conversations);
    next.revision++;
    put.run(session.id, scope.accountId, scope.mailboxId, JSON.stringify(next));
  }
  const deck = manager.get(session.id);
  const rows = () => deck.view().session.conversations;
  return { h, deck, rows, peer, counts, saved, concurrentSave, sessionId: session.id };
}

test('25 ready Plans share one peer scan per view and one fresh read per unchanged Checklist batch', async t => {
  const { deck, rows, counts, saved, sessionId } = await fixture(t);
  const before = rows();
  assert.equal(counts.scans, 1);
  assert.ok(before.every(row => row.card.archive && row.card.plan.state === 'available'));
  counts.scans = 0;
  const after = deck.reviewNext(sessionId).session.conversations;
  // Transactional ownership, transactional archive guard and returned view.
  assert.equal(counts.scans, 3);
  assert.equal(saved().session.planVersions, undefined);
  for (const [i, row] of before.entries()) {
    assert.deepEqual(after[i].archiveScope.map(source => source.id), [mail[i].emailId]);
    assert.equal(after[i].card.plan.fingerprints.archive, row.card.plan.fingerprints.archive);
  }
  counts.scans = counts.reads = counts.saves = 0;
  await deck.wake();
  assert.deepEqual(counts.batches, [25]);
  assert.equal(counts.checklists, 25);
  assert.equal(counts.saves, 0);
  assert.equal(counts.scans, 0);
  assert.ok(counts.reads <= 5, JSON.stringify(counts));
});

test('same progress still detects reordered and changed steps and skips stale in-flight results', async t => {
  const { deck, rows, h, concurrentSave, saved, counts } = await fixture(t);
  const before = rows();
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const rewritten = [steps[0], { ...steps[1], content: 'Draft a confirmation' }];
  h.controls.readChecklist = async id => {
    if (id === 'T2') { entered.resolve(); await resume.promise; }
    return id === 'T0' ? steps.toReversed() : id === 'T1' || id === 'T2' ? rewritten : steps;
  };
  const polling = deck.wake();
  await entered.promise;
  const revision = randomUUID();
  concurrentSave(rows => { rows[2].revision = revision; });
  resume.resolve();
  await polling;
  const after = rows();
  assert.equal(counts.saves, 2);
  for (const [i, expected] of [steps.toReversed(), rewritten].entries()) {
    assert.deepEqual(after[i].progress, before[i].progress);
    assert.deepEqual(after[i].card.plan.todos, expected);
    assert.notEqual(after[i].revision, before[i].revision);
    const key = after[i].card.plan.fingerprints.archive;
    assert.notEqual(key, before[i].card.plan.fingerprints.archive);
  }
  assert.equal(saved().session.planVersions, undefined);
  assert.equal(after[2].revision, revision);
  assert.deepEqual(after[2].card.plan.todos, steps);
  assert.deepEqual(h.writes, []);
});

test('a claim added during approval holds the email even with the same row key in another Mailbox', async t => {
  const { deck, rows, peer, h, saved, sessionId } = await fixture(t);
  const [first] = rows();
  const fingerprint = first.card.plan.fingerprints.archive;
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  h.controls.readChecklist = async () => { entered.resolve(); await resume.promise; return steps; };
  const approval = assert.rejects(deck.approve({ sessionId, conversationId: first.conversationId,
    requestId: randomUUID(), fingerprint, archive: true }, first.threadId), /plan changed/i);
  await entered.promise;
  const claim = { conversationId: first.conversationId, status: 'found', emailIds: ['M0'] };
  peer('second', [{ ...claim, related: [claim] }]);
  peer('third', [{ conversationId: 'Tother', status: 'applying', emailIds: [], pendingTopicMembers: [claim] }]);
  resume.resolve();
  await approval;
  const [held] = rows();
  assert.deepEqual(held.held, [{ emailId: 'M0', plans: [first.conversationId, 'Tother'] }]);
  assert.equal(held.card.archive, false);
  assert.notEqual(held.card.plan.fingerprints.archive, fingerprint);
  assert.deepEqual(Object.keys(saved().session.receipts ?? {}), []);
  peer('second', [{ ...claim, status: 'done' }]);
  peer('third', [{ ...claim, coveredBy: 'Towner' }]);
  assert.equal(rows()[0].card.plan.fingerprints.archive, fingerprint);
  assert.deepEqual(h.writes, []);
});

test('an overlapping claim committed just before the dispatch transaction prevents archive', async t => {
  const { deck, rows, peer, h, saved, sessionId } = await fixture(t);
  const [first] = rows();
  const requestId = randomUUID();
  const host = h.threads.get(first.threadId);
  host.busy = true;
  await deck.approve({ sessionId, conversationId: first.conversationId, requestId,
    fingerprint: first.card.plan.fingerprints.archive, archive: true }, first.threadId);
  await deck.wake();
  h.controls.readChecklist = id => id === first.threadId ? steps.map(step => ({ ...step, status: 'completed' })) : steps;
  await deck.wake();
  assert.equal(saved().session.conversations[0].progress.done, 2);

  host.busy = false;
  h.controls.beforeTransaction = () => {
    delete h.controls.beforeTransaction;
    peer('second', [{ conversationId: 'Tnew', status: 'found', emailIds: ['M0'] }]);
  };
  await deck.wake();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.controls.beforeTransaction, undefined);
  const row = saved().session.conversations[0];
  assert.equal(row.approved.requestId, requestId);
  assert.equal(row.result.archiveState, 'not_run');
  assert.equal(row.archivePending, undefined);
  assert.deepEqual(h.writes, []);
});
