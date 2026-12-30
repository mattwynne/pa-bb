import { createHash } from 'node:crypto';
import { CutoverRefused, migrateTopics, topicsMigration } from '../migrate-topics.ts';
import { historyMigration, reviewHistory } from '../review-history.ts';
import { syntheticTopic } from './synthetic-topic.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { archiveReviews, returnRemainingMail } from '../archive-review.ts';
import { pipelineSummary } from '../deck.ts';
import { deckRpc, groupSelection } from '../deck-contract.ts';
import { mailboxPipelines, pipelineMigration } from '../pipelines.ts';
import { conversationKey, newTopic } from '../topics.ts';
import { topicInventory } from '../topic-inventory.ts';
import { harness, scope, inbox, date } from './folder-fixture.mjs';

const oldPlugin = process.env.BB_REVIEW_OLD_INBOX_ZERO;
const oldRpc = oldPlugin && (await import(pathToFileURL(resolve(oldPlugin, 'deck-contract.ts')).href)).deckRpc;
const initialPipelines = oldPlugin ? (await import(pathToFileURL(resolve(oldPlugin, 'pipelines.ts')).href)).mailboxPipelines : mailboxPipelines;

const emails = [
  { emailId: 'Mlead', conversationId: 'Tlead', subject: 'Shared project' },
  { emailId: 'Mlead2', conversationId: 'Tlead', subject: 'Re: Shared project' },
  { emailId: 'Mextra', conversationId: 'Textra', subject: 'Related message' },
  { emailId: 'Mother', conversationId: 'Tother', subject: 'Second mailbox' },
];
function fixture(t, { screenerRows = emails.slice(0, 3), cleanup, discoveryInterval = 0, independentThreads, inventory, checklistProgress, inboxRows = emails.slice(3), configureReview, initialPipelines = mailboxPipelines } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(pipelineMigration);
  const h = harness(cleanup, { inventoryRows: [...screenerRows, ...inboxRows] });
  const recorded = [];
  const seen = [];
  const base = h.ports;
  const inventories = new Map([['screener', screenerRows], ['inbox', inboxRows]]);
  const ports = {
    ...base, ...(inventory && { inventory }),
    ...(independentThreads && {
      find: async (_project, session, id) => h.threads.has(session + id) ? session + id : undefined,
      spawn: async (project, session, id, ...args) => base.spawn(project, session, session + id, ...args),
      matches: async (thread, session, id) => thread === session + id && h.threads.has(thread),
    }),
    ...(configureReview && { review: configureReview(h) }),
    ...(checklistProgress && { progress: keys => checklistProgress(keys, base.progress) }),
    async page(mailbox, ...args) {
      seen.push(mailbox.mailboxId);
      const rows = inventories.get(mailbox.mailboxId);
      if (!rows) return base.page(mailbox, ...args);
      return { status: 'page', state: 'fixed', total: rows.length, rows: [...rows] };
    },
    conversation: async ({ mailboxId }, before, id) =>
      ({ rows: inventories.get(mailboxId).filter(row => row.conversationId === id && h.inFolder.has(row.emailId)) }),
    skim: async (_mailbox, ids) => [...h.inventory.values()].filter(row => ids.includes(row.emailId)).map(row =>
      ({ ...row, inFolder: true, skim: { sender: 'member@example.test', receivedAt: date } })),
  };
  const make = (create = mailboxPipelines) => create(db, ports, { record: (before, after) => recorded.push([before, after]) }, discoveryInterval);
  let manager = make(initialPipelines);
  t.after(async () => { await manager.dispose(); await h.deck.dispose(); db.close(); });
  const tick = async () => { await manager.wake(); await setImmediate(); };
  async function until(condition) {
    for (let i = 0; i < 50; i++) {
      if (condition()) return;
      await tick();
    }
    assert.fail('Pipelines did not reach the expected state');
  }
  const oldManager = initialPipelines !== mailboxPipelines ? manager : undefined;
  const board = id => (manager === oldManager ? oldRpc : deckRpc).deckRead.output.parse(manager.view(id)).session;
  async function prepare(id, subject, group = [], recheckKey) {
    const deck = manager.get(id);
    const row = board(id).conversations.find(row => row.conversationId === subject);
    await deck.searchMail(row.threadId, id, subject, { filter: { text: 'fixture' } });
    for (const candidate of group) await deck.reviewOriginal(row.threadId, id, subject, screenerRows.find(row => row.conversationId === candidate).emailId);
    const cited = [...inventories.values()].flat().find(item => item.conversationId === subject).emailId;
    await deck.reviewOriginal(row.threadId, id, subject, cited);
    const { covered } = await deck.selectGroup(row.threadId, id, subject,
      { conversationIds: group, topic: syntheticTopic(row.subject, [cited]) });
    for (const member of covered) {
      for (const emailId of member.emailIds) await deck.reviewOriginal(row.threadId, id, subject, emailId);
    }
    await deck.ready(row.threadId, id, subject, { brief: 'An update.\n\nReview the project.', recheckKey });
    h.threads.get(row.threadId).busy = false;
  }
  return { get manager() { return manager; }, board, tick, until, prepare, seen, recorded, inventories, h, db, ports,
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

async function fullWindow(t, rows = queueRows(9), initialPipelines = mailboxPipelines) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t, { screenerRows: rows, discoveryInterval: 60_000, initialPipelines });
  f.h.controls.readChecklist = () => [{ content: 'Draft a reply.', status: 'pending' }];
  const id = (await f.manager.add(scope)).session.id;
  const review = mailboxReview(f, id);
  for (let i = 1; i <= 6; i++) await review.prepare(i);
  await f.tick();
  const summary = () => f.manager.list().mailboxes.find(mailbox => mailbox.id === id);
  assert.equal(f.board(id).conversations.filter(row => row.status === 'ready').length, 6);
  assert.equal(f.board(id).conversations.filter(row => row.status === 'found').length, 3);
  const move = (...ids) => {
    for (const emailId of ids) f.h.inFolder.delete(emailId);
    f.inventories.set('screener', rows.filter(row => f.h.inFolder.has(row.emailId)));
  };
  return { f, id, review, summary, move };
}

test('a complete empty scan settles the full window and the queue without opening or approving a Plan', async t => {
  const { f, id, review, summary, move } = await fullWindow(t, queueRows(9), initialPipelines);
  if (oldPlugin) await f.restart();
  const deck = f.manager.get(id);
  const { conversationId, card } = review.row(1);
  deck.reviewNext(id);
  move(...f.h.inFolder);
  t.mock.timers.tick(60_000);
  await f.tick();
  assert.equal(summary().folderCount.total, 0);
  assert.equal(summary().total, 0);
  assert.equal(f.board(id).current, null);
  assert.equal(f.board(id).counts.moved, 3);
  assert.equal(f.board(id).reviewProgress.approved, 0);
  assert.equal(f.board(id).reviewProgress.completed, 6);
  assert.equal(deck.reviewNext(id).session.reviewProgress.total, 0);
  for (let i = 1; i <= 6; i++) {
    assert.equal(review.row(i).result.archiveState, 'already_moved');
    assert.equal(review.row(i).lane, null);
  }
  assert.equal(f.h.threads.size, 6);
  assert.ok([...f.h.threads.values()].every(thread => !thread.prompt.includes('Approved plan (data)')));
  await assert.rejects(deck.approve({ sessionId: id, conversationId, requestId: randomUUID(),
    archive: true, fingerprint: card.plan.fingerprints.archive }), /plan changed/);
  await f.restart();
  t.mock.timers.tick(60_000);
  await f.tick();
  assert.equal(f.board(id).doneCount, 6);
  assert.equal(summary().total, 0);
  assert.deepEqual(f.h.writes, []);
});

test('a nonempty scan releases only departed work and prepares the remaining messages', async t => {
  const rows = queueRows(9);
  rows.push({ ...rows[1], emailId: 'Mreply' }, { ...rows[7], emailId: 'Mwaiting' });
  const { f, id, review, summary, move } = await fullWindow(t, rows);
  const unchanged = review.row(3).revision;
  move('Mqueue1', 'Mqueue2', 'Mqueue7', 'Mqueue8');
  t.mock.timers.tick(60_000);
  await f.tick();
  assert.equal(summary().folderCount.total, 7);
  assert.equal(review.row(1).result.archiveState, 'already_moved');
  assert.equal(review.row(7).status, 'moved');
  assert.equal(review.row(8).emailCount, 1);
  assert.equal(review.row(3).revision, unchanged);
  await f.until(() => review.row(8).threadId && review.row(2).emailCount === 1);
  assert.equal(review.row(2).status, 'preparing');
  assert.equal(review.row(9).status, 'found');
  assert.equal(summary().total, 7);
  assert.equal(f.board(id).doneCount, 1);
  assert.deepEqual(f.h.writes, []);
});

test('partial, changed and failed scans never retire work, and uncertain membership retries independently', async t => {
  const { f, id, review, summary, move } = await fullWindow(t);
  const logs = [];
  f.ports.diagnose = (...args) => logs.push(args);
  const page = f.ports.page;
  const membership = f.ports.membership;
  move('Mqueue1', 'Mqueue2', 'Mqueue3', 'Mqueue8', 'Mqueue9');
  f.ports.page = async () => ({ status: 'page', state: 'one', total: 4, rows: [queueRows(4)[3]] });
  t.mock.timers.tick(60_000);
  await f.tick();
  assert.equal(summary().discovery, 'loading');
  f.ports.page = async () => ({ status: 'changed' });
  await f.tick();
  f.ports.page = async () => { throw new Error('PRIVATE_BODY'); };
  await f.tick();
  assert.equal(summary().discovery, 'retrying');
  assert.equal(summary().total, 9);
  assert.equal(f.board(id).doneCount, 0);
  f.ports.page = page;
  f.h.inFolder.add('Mqueue3'); // Back by the time Fastmail answers the exact check.
  f.ports.membership = async (mailbox, ids) => {
    if (ids.includes('Mqueue1') || ids.includes('Mqueue8')) throw new Error('SYNTHETIC_SECRET');
    return membership(mailbox, ids);
  };
  t.mock.timers.tick(3100);
  await f.tick();
  assert.equal(summary().discovery, 'verified');
  assert.equal(review.row(1).freshness, 'unverified');
  assert.equal(review.row(2).result.archiveState, 'already_moved');
  assert.equal(review.row(3).status, 'ready');
  assert.equal(review.row(8).status, 'found');
  assert.ok(logs.some(([stage, reason]) => stage === 'review_queue_membership' && reason === 'unavailable'));
  assert.ok(logs.some(([stage, reason]) => stage === 'prepare_open_check' && reason === 'unavailable'));
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_BODY|SYNTHETIC_SECRET/);
  f.ports.membership = membership;
  t.mock.timers.tick(60_000);
  await f.tick();
  await f.until(() => f.board(id).doneCount === 2 && review.row(8).status === 'moved');
  assert.deepEqual(f.h.writes, []);
});

test('a reply after the scan cutoff prevents Done and invalidates the old Plan', async t => {
  const { f, id, review, move } = await fullWindow(t);
  const prior = review.row(1);
  const reply = { ...queueRows(1)[0], emailId: 'Mlate' };
  move('Mqueue1');
  f.h.inventory.set(reply.emailId, reply);
  f.h.inFolder.add(reply.emailId);
  const page = f.ports.page;
  f.ports.page = async (...args) => {
    const result = await page(...args);
    f.inventories.get('screener').push(reply);
    return result;
  };
  t.mock.timers.tick(60_000);
  await f.tick();
  await f.until(() => review.row(1).mail?.message.id === reply.emailId);
  assert.equal(review.row(1).planId, prior.planId);
  assert.equal(review.row(1).status, 'preparing');
  assert.equal(review.row(1).card, undefined);
  assert.equal(f.board(id).doneCount, 0);
  assert.deepEqual(f.h.writes, []);
});

test('discovery keeps owner edits and its notice when a reply reaches a ready Plan', async t => {
  const { f, id, review } = await fullWindow(t);
  const deck = f.manager.get(id);
  const before = review.row(1);
  const edit = 'Draft a reply about the new dates.';
  await deck.revise({ sessionId: id, conversationId: before.conversationId,
    fingerprint: before.card.plan.fingerprints.archive, change: { action: 'edit', index: 0, text: edit } });
  const reply = { ...queueRows(1)[0], emailId: 'Mreply' };
  f.inventories.get('screener').push(reply);
  f.h.inventory.set(reply.emailId, reply);
  f.h.inFolder.add(reply.emailId);
  t.mock.timers.tick(60_000);
  await f.until(() => review.row(1).status === 'preparing');
  assert.equal(review.row(1).notice, 'New email arrived. Inbox Zero is updating the plan.');
  await review.prepare(1);
  const after = review.row(1);
  assert.deepEqual(after.archiveScope.map(source => source.id), ['Mqueue1', reply.emailId]);
  assert.equal(after.card.plan.todos[0].content, edit);
  assert.notEqual(after.card.plan.fingerprints.archive, before.card.plan.fingerprints.archive);
  assert.deepEqual(f.h.writes, []);
});

test('a scan leaves Applying, Needs you, blocked and refreshing work to their own checks', async t => {
  const { f, id, review, move } = await fullWindow(t);
  f.h.threads.get(review.row(1).threadId).busy = true;
  await review.approve(1);
  await f.tick();
  const saved = JSON.parse(f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(id).body);
  const [, failed, blocked, refreshing] = saved.session.conversations;
  failed.status = 'needs_you';
  failed.result = { status: 'needs_you', archiveState: 'unconfirmed', sentence: 'Check the original.' };
  blocked.status = 'blocked';
  blocked.detail = 'The original could not be verified.';
  refreshing.refresh = { status: 'failed', message: 'Check the connection.' };
  saved.revision++;
  f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(saved), id);
  move('Mqueue1', 'Mqueue2', 'Mqueue3', 'Mqueue4', 'Mqueue5');
  t.mock.timers.tick(60_000);
  await f.tick();
  assert.equal(review.row(1).status, 'applying');
  assert.equal(review.row(2).result.archiveState, 'unconfirmed');
  assert.equal(review.row(3).status, 'blocked');
  assert.equal(review.row(4).refresh.status, 'failed');
  assert.equal(review.row(5).result.archiveState, 'already_moved');
  assert.equal(f.board(id).doneCount, 1);
  assert.deepEqual(f.h.writes, []);
});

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

test('Applying counts each shared email once even across stages', () => {
  const summary = pipelineSummary({ discovery: { total: 4 }, folderCount: { at: 123, total: 4 }, conversations: [
    { status: 'ready', later: true, emailIds: ['M1'] },
    { status: 'applying', emailIds: ['M1', 'M2'], related: [{ emailIds: ['M2', 'M3'] }] },
    { status: 'applying', emailIds: ['M3'] },
    { status: 'applying', emailIds: ['M4'], attention: { reason: 'Check it.' } },
  ] });
  assert.equal(summary.total, 4);
  assert.equal(summary.reviewCounts.applying, 2);
  assert.equal(summary.stageEmails.applying, 3);
  assert.equal(summary.stageEmails.later, 1);
  assert.equal(summary.stageEmails.attention, 1);
  assert.deepEqual(summary.activity, ['applying']);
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
  assert.deepEqual(f.board(first).emailCounts, { up_next: 0, preparing: 0, now: 3, applying: 0 });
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
  for (const status of [approval.view.session, f.manager.list().mailboxes.find(row => row.id === first)]) {
    assert.equal(status.folderCount.total, 3);
    assert.equal(status.reviewCounts.applying, 1);
    assert.equal(status.stageEmails.applying, 3);
    assert.equal(status.reviewCounts.now, 0);
    assert.ok(status.activity.includes('applying'));
  }
  await f.restart();
  assert.equal(f.manager.list().selected, second);
  assert.equal((await f.manager.get(first).approve(input, row.threadId)).inThread, false);
  await f.until(() => f.board(first).doneCount === 1);
  assert.equal(f.board(first).emailCounts.applying, 0);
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

const layout = 'Conference layout';
const renewal = 'Venue membership renewal';
const sharedId = 'Mvenue';
const venueId = 'Tvenue';
const annexId = 'Tannex';
const annexEmail = 'Mannex';
const headline = title => title === layout ? 'Lantern Hall moved the workshop closing time to 8 pm' :
  title === renewal ? 'Check the renewal fee before replying' : 'Paper Kite Arts changed its access standards';
const idea = (title, evidenceIds, conversationIds) => ({
  title, heading: headline(title), reason: 'A verified venue message raises this decision.',
  evidenceIds, conversationIds,
  screening: { handling: 'Review', routing: 'Current routing', responsible: 'Owner', remaining: title },
});

function alignedVenue(t, options = {}) {
  const shared = { emailId: sharedId, conversationId: venueId, subject: 'Venue decision' };
  const annex = { emailId: annexEmail, conversationId: annexId, subject: 'Layout details' };
  let inventory = {
    revision: 'synthetic-1', complete: true, linksComplete: true,
    entries: [{ source: 'synthetic', id: 'p-layout', title: layout, kind: 'project' }],
    correspondence: [],
  };
  const f = fixture(t, {
    screenerRows: [shared, annex],
    ...options,
    inventory: options.inventory ?? (async () => inventory),
    configureReview(h) {
      const review = h.ports.review;
      return {
        ...review,
        readRelated: async (account, candidate) => ({
          ...await review.readRelated(account, candidate),
          id: candidate.emailId, subject: h.inventory.get(candidate.emailId).subject,
          url: 'https://app.fastmail.com/mail/Archive/' + candidate.conversationId + '.' + candidate.emailId, receivedAt: date,
        }),
        reconcileArchive: async ({ emailId }) => h.inFolder.has(emailId) ? 'uncertain' : 'confirmed',
        archive: async (source, mailbox, signal) => {
          if (h.controls.verificationFailed) return 'changed';
          const result = await review.archive(source, mailbox, signal);
          return h.controls.lost === source.emailId ? 'uncertain' : result;
        },
      };
    },
  });
  const hThreadBusy = threadId => f.h.threads.get(threadId)?.busy;
  const row = (id, title) => f.board(id).conversations.find(row => row.heading === headline(title));
  async function ready(sessionId, rowId, topic, extra = {}) {
    const deck = f.manager.get(sessionId);
    await f.until(() => f.board(sessionId).conversations.some(row =>
      row.conversationId === rowId && row.threadId && hThreadBusy(row.threadId)));
    const { threadId } = f.board(sessionId).conversations.find(row => row.conversationId === rowId);
    await deck.searchMail(threadId, sessionId, rowId, { filter: { text: 'fixture' } });
    for (const emailId of new Set([...topic.evidenceIds, ...extra.independent?.flatMap(item => item.evidenceIds) ?? []]))
      await deck.reviewOriginal(threadId, sessionId, rowId, emailId);
    const candidates = await deck.matchCandidates(threadId, sessionId, rowId);
    const { finding, atReady, beforeReady, refreshId, brief = 'Venue update.', ...group } = extra;
    const selected = typeof finding === 'function' ? finding(candidates) : finding ?? (topic.uncaptured ? { state: 'uncaptured' } :
      topic.title === layout ? { state: 'matched', target: { kind: 'project', source: 'synthetic', id: 'p-layout' } } : undefined);
    const topicMatch = selected && candidates.state === 'available' ? { ...selected,
      inventoryRevision: candidates.inventoryRevision, evidenceIds: topic.evidenceIds } : undefined;
    const result = await deck.selectGroup(threadId, sessionId, rowId, groupSelection.parse({ conversationIds: [],
      topic: { ...topic, ...(!atReady && topicMatch && { topicMatch }) }, ...group }));
    if (result.owner) {
      await assert.rejects(deck.ready(threadId, sessionId, rowId, { brief: 'Old result' }), /preparing a Plan|owns/);
      f.h.threads.get(threadId).busy = false;
      return result;
    }
    for (const member of result.covered) for (const emailId of member.emailIds)
      await deck.reviewOriginal(threadId, sessionId, rowId, emailId);
    await beforeReady?.(result.discovery.topics[0]);
    await deck.ready(threadId, sessionId, rowId, { brief, ...(refreshId && { refreshId }), ...(atReady && { topicMatch }) });
    f.h.threads.get(threadId).busy = false;
    return result;
  }
  async function prepare(id) {
    await ready(id, venueId, idea(layout, [sharedId, annexEmail]), {
      conversationIds: [annexId], independent: [idea(renewal, [sharedId], [venueId])],
    });
    const sibling = row(id, renewal).conversationId;
    await ready(id, sibling, idea(renewal, [sharedId], [venueId]));
    assert.equal(row(id, layout).topics[0].association.id, 'p-layout');
    assert.equal(row(id, renewal).topics[0].association, undefined);
    assert.equal(f.board(id).emailCounts.now, 2, 'one shared email and the layout-only annex');
    assert.deepEqual(row(id, layout).archiveScope.map(item => item.id), [annexEmail]);
    assert.deepEqual(row(id, renewal).archiveScope, []);
  }
  function approve(id, title, { inThread = true } = {}) {
    const plan = row(id, title);
    const input = { sessionId: id, conversationId: plan.conversationId, requestId: randomUUID(),
      archive: plan.card.archive, fingerprint: plan.card.plan.fingerprints.archive };
    return f.manager.get(id).approve(input, inThread ? plan.threadId : undefined);
  }
  return { ...f, get manager() { return f.manager; }, row, prepare, ready, approve,
    changeInventory(value) { inventory = value; } };
}

test('a shared departure finishes the deferred Plan and refreshes the Plan with surviving mail', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = alignedVenue(t, { discoveryInterval: 60_000 });
  const id = (await f.manager.add(scope)).session.id;
  await f.prepare(id);
  const deferred = f.row(id, renewal);
  f.manager.get(id).later({ sessionId: id, conversationId: deferred.conversationId, revision: deferred.revision });
  await f.tick();
  f.h.inFolder.delete(sharedId);
  f.inventories.get('screener').shift();
  t.mock.timers.tick(60_000);
  await f.tick();
  assert.equal(f.row(id, renewal).result.archiveState, 'already_moved');
  assert.equal(f.row(id, renewal).later, undefined);
  assert.equal(f.board(id).doneCount, 1);
  await f.until(() => f.row(id, layout).emailCount === 1);
  assert.equal(f.row(id, layout).status, 'preparing');
  assert.deepEqual(f.row(id, layout).covered.flatMap(member => member.emailIds), [annexEmail]);
  assert.deepEqual(f.h.writes, []);
});

test('a peer Mailbox scan checks the owning Plan when only the related email left', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const primary = { emailId: 'Mbooking', conversationId: 'Tbooking', subject: 'Venue booking' };
  const secondary = { emailId: 'Mlayout', conversationId: 'Tlayout', subject: 'Layout' };
  const f = alignedVenue(t, { screenerRows: [primary], inboxRows: [secondary], independentThreads: true,
    discoveryInterval: 60_000 });
  const first = (await f.manager.add(scope)).session.id;
  const second = (await f.manager.add(inbox)).session.id;
  const claimed = await f.ready(first, primary.conversationId, idea(layout, [primary.emailId]));
  const topicId = claimed.discovery.topics[0].id;
  await f.ready(second, secondary.conversationId,
    { ...idea(layout, [primary.emailId, secondary.emailId]), topicId });
  await f.ready(first, primary.conversationId,
    { ...idea(layout, [primary.emailId, secondary.emailId]), topicId });
  await f.tick();
  assert.equal(f.row(first, layout).emailCount, 2);
  f.h.inFolder.delete(secondary.emailId);
  f.inventories.set('inbox', []);
  t.mock.timers.tick(60_000);
  await f.until(() => f.row(first, layout).emailCount === 1);
  assert.equal(f.row(first, layout).status, 'preparing');
  assert.equal(f.board(second).doneCount, 0);
  assert.equal(f.board(first).doneCount, 0);
  assert.deepEqual(f.h.writes, []);
});

test('Screener refresh after restart uses the current prompt and preserves both Plans and the owner edit', async t => {
  const f = alignedVenue(t, { initialPipelines, inboxRows: [] });
  f.h.controls.readChecklist = () => [{ content: 'Save the venue layout.', status: 'pending' }];
  const sessionId = (await f.manager.add(scope)).session.id;
  await f.prepare(sessionId);
  const original = f.row(sessionId, layout);
  const originalPrompt = f.h.threads.get(original.threadId).prompt;
  const guidance = /For each Screener Topic you prepare or refresh/;
  if (oldPlugin) {
    const hadStageCounts = oldRpc.deckRead.output.shape.session.unwrap().shape.stageEmails;
    assert.equal(f.board(sessionId).stageEmails?.now, hadStageCounts ? 2 : undefined);
  }
  const key = { sessionId, conversationId: original.conversationId };
  const deck = f.manager.get(sessionId);
  const { id: topicId, revision: topicRevision } = original.topics[0];
  await deck.changeAssociation({ sessionId, topicId, revision: topicRevision, target: null });
  await deck.revise({ ...key, fingerprint: original.card.plan.fingerprints.archive,
    change: { action: 'edit', index: 0, text: 'Save the layout alongside the booking confirmation.' } });
  const before = f.row(sessionId, layout);
  const sibling = f.row(sessionId, renewal);
  assert.equal(before.topics[0].associationState, 'removed');
  assert.deepEqual(before.held, [{ emailId: sharedId, plans: [sibling.conversationId] }]);

  await f.restart();
  assert.deepEqual(f.row(sessionId, layout), before);
  assert.equal(f.board(sessionId).stageEmails.now, 2);
  assert.equal(f.board(sessionId).reviewCounts.now, 2);
  const current = f.manager.get(sessionId);
  assert.equal((await current.open(key)).outcome, 'current');
  current.refresh({ ...key, revision: before.revision });
  const refreshedPrompt = () => f.h.threads.get(before.threadId).prompt;
  await f.until(() => refreshedPrompt() !== originalPrompt);
  assert.match(refreshedPrompt(), guidance);
  assert.match(refreshedPrompt(), /applicableAreaIds/);
  assert.match(refreshedPrompt(), /correspondenceReview/);
  assert.match(refreshedPrompt(), /pin the returned checklist/);
  const { refreshId, covered } = JSON.parse(refreshedPrompt().split('Review assignment (data): ')[1]);
  assert.ok(refreshId);
  assert.deepEqual(covered, before.covered);

  const originalChecklist = f.h.controls.readChecklist;
  f.h.controls.readChecklist = id => id === before.threadId
    ? [{ content: 'Save the layout as a loose file.', status: 'pending' }]
    : originalChecklist(id);
  const brief = 'Keep the layout with the booking. The hall confirmed the new closing time.';
  await f.ready(sessionId, key.conversationId, { ...idea(layout, [sharedId, annexEmail]), topicId },
    { refreshId, brief, finding: { state: 'no_clear_match' } });
  const after = f.row(sessionId, layout);
  assert.notEqual(after.revision, before.revision);
  for (const field of ['conversationId', 'planId', 'threadId', 'covered', 'originals', 'archiveScope', 'held', 'topics', 'topicMemberships', 'earlier'])
    assert.deepEqual(after[field], before[field], field);
  assert.equal(after.card.brief, brief);
  assert.equal(after.card.archive, before.card.archive);
  assert.deepEqual(after.card.plan.todos, before.card.plan.todos);
  assert.deepEqual(f.row(sessionId, renewal), { ...sibling, covered: [{ conversationId: venueId, emailIds: [sharedId] }] });
  assert.deepEqual(f.h.writes, []);
});

test('group selection requires a single bounded headline per Plan, including legacy workers', () => {
  const { heading, ...fields } = idea(layout, [sharedId]);
  const parse = values => groupSelection.safeParse({ conversationIds: [], topic: { ...fields, ...values } });
  for (const invalid of [{}, { heading: ' ' }, { question: '' }, { heading: 'x'.repeat(601) },
    { heading, question: 'Conflicting text?' }]) assert.equal(parse(invalid).success, false);
  assert.equal(parse({ heading: '  ' + heading }).data.topic.heading, heading);
  assert.equal(parse({ question: 'Which date?' }).success, true);
  assert.equal(groupSelection.safeParse({ conversationIds: [], topic: { ...fields, heading }, independent: [fields] }).success, false);
});

test('old and new workers share duplicate checks and prepare separate Plans on the same email', async t => {
  const f = alignedVenue(t);
  const id = (await f.manager.add(scope)).session.id;
  const { heading, ...fields } = idea(renewal, [sharedId], [venueId]);
  const legacy = { ...fields, question: heading };
  const main = idea(layout, [sharedId]);
  await assert.rejects(f.ready(id, venueId, main, {
    independent: [legacy, { ...fields, heading: heading.toUpperCase() }],
  }), /duplicates/);
  assert.equal(f.board(id).conversations.filter(row => row.planId).length, 0);
  await f.ready(id, venueId, main, { independent: [legacy] });
  const sibling = f.row(id, renewal);
  assert.equal(sibling.question, heading);
  await f.until(() => f.row(id, renewal).threadId);
  const { prompt } = f.h.threads.get(f.row(id, renewal).threadId);
  assert.match(prompt, /Never invent a decision/);
  const { discovery } = JSON.parse(prompt.split('Review assignment (data): ')[1]);
  assert.equal(discovery.assigned.heading, heading);
  assert.equal(discovery.assigned.title, renewal);
  await f.ready(id, sibling.conversationId, { ...fields, heading });
  assert.deepEqual(f.row(id, layout).archiveScope, []);
  assert.deepEqual(f.row(id, renewal).archiveScope, []);
  assert.deepEqual(f.h.writes, []);
});

for (const first of [layout, renewal]) test(`the shared venue stays through Later and restart when ${first} goes first`, async t => {
  const f = alignedVenue(t);
  const id = (await f.manager.add(scope)).session.id;
  await f.prepare(id);
  const second = first === layout ? renewal : layout;
  const snoozed = f.row(id, second);
  const scopeFor = { sessionId: id, conversationId: snoozed.conversationId, revision: snoozed.revision };
  f.manager.get(id).reviewNext(id);
  f.manager.get(id).later(scopeFor);
  await f.approve(id, first);
  await f.until(() => f.row(id, first).status === 'done');
  assert.ok(f.h.inFolder.has(sharedId));
  assert.deepEqual(f.h.writes, first === layout ? [annexEmail] : []);
  const remaining = () => {
    const summary = f.manager.list().mailboxes.find(mailbox => mailbox.id === id);
    return summary.total;
  };
  const done = () => f.manager.get(id).done({ sessionId: id }).entries;
  assert.equal(remaining(), first === layout ? 1 : 2);
  // The first Plan is Done even though it held the shared email for the other Plan. It needs nothing from the owner.
  assert.equal(f.board(id).attentionCount, 0);
  assert.equal(f.row(id, first).lane, null);
  assert.deepEqual(done().map(entry => entry.conversationId), [f.row(id, first).conversationId]);
  assert.match(done()[0].outcome, /Shared email was held for the other Plan\.$/);
  await f.restart();
  assert.equal(f.row(id, second).later, true);
  assert.deepEqual(f.board(id).reviewProgress, { total: 2, approved: 1, completed: 1, newReady: 0 });
  assert.equal((await f.manager.get(id).resume(scopeFor)).outcome, 'current');
  assert.ok(f.row(id, second).archiveScope.some(row => row.id === sharedId));
  assert.equal(remaining(), first === layout ? 1 : 2);
  await f.approve(id, second);
  await f.until(() => f.row(id, second).status === 'done');
  assert.equal(f.h.writes.filter(id => id === sharedId).length, 1);
  assert.equal(f.board(id).reviewProgress.approved, 2);
  assert.equal(remaining(), 0);
  // The last Plan archived the shared email once and leads Done.
  assert.deepEqual(done().map(entry => entry.conversationId), [f.row(id, second).conversationId, f.row(id, first).conversationId]);
  assert.equal(done()[0].outcome, f.row(id, second).result.sentence);
  const found = f.manager.get(id).done({ sessionId: id, query: 'CLOSING TIME' });
  assert.deepEqual(found.entries.map(entry => [entry.topic, entry.heading]), [[layout, headline(layout)]]);
  assert.equal(f.row(id, second).result.archiveState, 'confirmed');
});

test('concurrent venue Approvals require fresh authority for the last archive and reconcile a lost response', async t => {
  const f = alignedVenue(t);
  const id = (await f.manager.add(scope)).session.id;
  await f.prepare(id);
  const [a, b] = await Promise.all([f.approve(id, layout), f.approve(id, renewal)]);
  assert.deepEqual(a.approved.archiveIds, [annexEmail]);
  assert.deepEqual(b.approved.archiveIds, []);
  await f.until(() => f.row(id, layout).status === 'done' && f.row(id, renewal).status === 'ready');
  assert.deepEqual(f.h.writes, [annexEmail]);
  const last = f.row(id, renewal);
  assert.deepEqual(last.archiveScope.map(row => row.id), [sharedId]);
  assert.deepEqual(last.card.plan.todos, []);
  const fingerprint = last.card.plan.fingerprints.archive;
  assert.notEqual(fingerprint, b.approved.fingerprint);
  await f.restart();
  assert.deepEqual(f.row(id, renewal).card, last.card);
  f.h.controls.lost = sharedId;
  const final = await f.approve(id, renewal);
  await f.until(() => f.row(id, renewal).status === 'needs_you');
  await f.restart();
  assert.equal(f.row(id, renewal).archiveUncertain, true);
  await f.manager.get(id).reconcileArchive({ sessionId: id, conversationId: last.conversationId });
  await f.until(() => f.row(id, renewal).status === 'done');
  assert.deepEqual(f.h.writes, [annexEmail, sharedId]);
  const [entry] = f.manager.get(id).done({ sessionId: id }).entries;
  assert.equal(entry.conversationId, last.conversationId);
  assert.deepEqual(entry.plan, { brief: last.card.brief, steps: [], archiveIds: [sharedId],
    removals: [{ emailId: sharedId, mailboxIds: [scope.mailboxId] }] });
  const { session } = JSON.parse(f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(id).body);
  assert.equal(session.planVersions, undefined);
  assert.equal(session.receipts[b.approved.requestId].approval.version, b.approved.fingerprint);
  assert.equal(session.receipts[final.approved.requestId].approval.version, fingerprint);
});

test('unfinished or failed effects in the last venue Plan keep its shared email', async t => {
  const f = alignedVenue(t);
  const id = (await f.manager.add(scope)).session.id;
  await f.prepare(id);
  await f.approve(id, renewal);
  await f.until(() => f.row(id, renewal).status === 'done');
  const final = f.row(id, layout);
  let todos = [{ status: 'pending', content: 'Record the layout.' }];
  f.h.controls.readChecklist = thread => thread === final.threadId ? todos : [];
  await f.until(() => f.row(id, layout).card?.plan.todos.length === 1);
  await f.approve(id, layout);
  await f.until(() => Boolean(f.row(id, layout).attention));
  assert.deepEqual(f.h.writes, []);
  await f.restart();
  assert.ok(f.h.inFolder.has(sharedId));
  assert.equal(f.row(id, layout).status, 'applying');
  todos = [{ ...todos[0], status: 'completed' }];
  await f.until(() => f.row(id, layout).status === 'done');
  assert.deepEqual(f.h.writes, [sharedId, annexEmail]);
});

test('a configured second Mailbox owns an overlapping message before archive proposal and dispatch', async t => {
  const f = alignedVenue(t, { independentThreads: true, inboxRows: [{ emailId: sharedId, conversationId: venueId, subject: 'Venue decision' }] });
  const first = (await f.manager.add(scope)).session.id;
  const second = (await f.manager.add(inbox)).session.id;
  await f.prepare(first);
  await f.until(() => f.board(second).conversations.some(row => row.emailCount === 1));
  await f.approve(first, renewal);
  await f.until(() => f.row(first, renewal).status === 'done');
  assert.deepEqual(f.row(first, layout).archiveScope.map(email => email.id), [annexEmail]);
  await f.approve(first, layout);
  await f.until(() => f.row(first, layout).status === 'done');
  assert.deepEqual(f.h.writes, [annexEmail]);
  assert.ok(f.h.inFolder.has(sharedId));
});

test('a verified Topic remembers an earlier decision, late GTD capture and owner Association removal', async t => {
  const title = 'Paper Kite Arts step-free access';
  const first = { emailId: 'M1', conversationId: 'T1', subject: 'New access standards' };
  const survey = { emailId: 'M2', conversationId: 'T2', subject: 'Survey the first studio' };
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = alignedVenue(t, { screenerRows: [first], discoveryInterval: 60_000 });
  f.changeInventory({ revision: 'first', complete: true, linksComplete: true, entries: [], correspondence: [] });
  const id = (await f.manager.add(scope)).session.id;
  const result = await f.ready(id, 'T1', { ...idea(title, ['M1']), uncaptured: true, areaContext: 'Community Events' });
  const topicId = result.discovery.topics[0].id;
  assert.equal(result.discovery.topics[0].associationState, 'uncaptured');
  await f.approve(id, title);
  await f.until(() => f.row(id, title).status === 'done');
  await f.restart();
  const project = { kind: 'project', id: 'project-captured', source: 'synthetic', title: 'Make studios accessible' };
  f.changeInventory({ revision: 'second', complete: true, linksComplete: true, entries: [project],
    correspondence: [{ project, urls: ['https://app.fastmail.com/mail/Archive/T1.M1'] }] });
  t.mock.timers.tick(61_000);
  await f.until(() => f.board(id).topicCatalog[0].association?.id === project.id);
  assert.equal(f.row(id, title).status, 'done');
  f.h.inventory.set(survey.emailId, survey);
  f.h.inFolder.add(survey.emailId);
  f.inventories.get('screener').push(survey);
  t.mock.timers.tick(61_000);
  const follow = await f.ready(id, 'T2', { ...idea(title, ['M1', 'M2']), topicId, heading: 'Which studio first?' });
  assert.equal(follow.discovery.topics[0].id, topicId);
  assert.equal(follow.discovery.earlier[0].outcome, 'Archived the email.');
  const board = f.board(id);
  const topic = board.topicCatalog[0];
  const next = board.conversations.find(row => row.conversationId === 'T2');
  assert.equal(next.heading, 'Which studio first?');
  assert.equal(next.topics[0].title, title);
  assert.deepEqual(next.archiveScope.map(row => row.id), ['M2']);
  await f.manager.get(id).changeAssociation({ sessionId: id, topicId, revision: topic.revision, target: null });
  await f.restart();
  assert.equal(f.board(id).topicCatalog[0].associationState, 'removed');
  assert.equal(f.board(id).topicCatalog[0].association, undefined);
  const getRow = () => f.board(id).conversations.find(row => row.conversationId === 'T2');
  const membership = getRow().topicMemberships[0];
  const deck = f.manager.get(id);
  const oldFingerprint = getRow().card.plan.fingerprints.archive;
  deck.correctTopics({ sessionId: id, conversationId: membership.conversationId, revision: membership.revision, topicIds: [] });
  assert.equal(getRow().card.plan.state, 'unavailable');
  assert.deepEqual(getRow().topicMemberships[0].topics, []);
  await assert.rejects(deck.approve({ sessionId: id, conversationId: 'T2', fingerprint: oldFingerprint,
    requestId: randomUUID(), archive: true }), /The plan changed/);
  deck.correctTopics({ sessionId: id, conversationId: membership.conversationId, revision: getRow().topicMemberships[0].revision,
    topicIds: [], newTitle: 'Separate maintenance programme' });
  await f.restart();
  assert.equal(f.board(id).conversations.find(row => row.conversationId === 'T2').topics[0].title, 'Separate maintenance programme');
  assert.equal(f.board(id).topicCatalog.find(topic => topic.id === topicId).associationState, 'removed');
});

function setupCutover(db) {
  db.exec(`CREATE TABLE decision_deck_v1 (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE decision_review_v1 (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE standing_archive_v1 (email_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    ${historyMigration} ${topicsMigration}`);
  const history = reviewHistory(db);
  return {
    history,
    migrate: () => migrateTopics(db, { observeLegacy: history.observeLegacy, preserve: history.preserve,
      retireLegacy: session => history.record(session, null), recordApprovals() {} }),
  };
}

test('mixed upgrade keeps exact 009 approvals and Later and routes legacy blocks to Recheck', async t => {
  const f = alignedVenue(t);
  const id = (await f.manager.add(scope)).session.id;
  await f.prepare(id);
  const layoutPlan = f.row(id, layout);
  const renewalPlan = f.row(id, renewal);
  f.manager.get(id).later({ sessionId: id, conversationId: renewalPlan.conversationId, revision: renewalPlan.revision });
  f.h.threads.get(layoutPlan.threadId).busy = true;
  const { approved } = await f.approve(id, layout);
  const { db } = f;
  const { migrate, history } = setupCutover(db);
  const get = db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
  const state = JSON.parse(get.get(id).body);
  const { session } = state;
  assert.equal(session.version, 9);
  const savedRenewal = session.conversations.find(row => row.planId === renewalPlan.planId);
  const fingerprint009 = createHash('sha256').update(JSON.stringify([
    id, savedRenewal.conversationId, savedRenewal.revision,
    [{ conversationId: savedRenewal.providerConversationId, emailIds: savedRenewal.emailIds }],
    [savedRenewal.source.sources], savedRenewal.todos.map(todo => todo.content), false, savedRenewal.planId, [],
  ])).digest('hex');
  assert.equal(renewalPlan.card.plan.fingerprints.archive, fingerprint009);
  session.version = 7;
  session.topicPipeline = true;
  for (const row of session.conversations.filter(row => ['ready', 'applying'].includes(row.status))) {
    // The pre-upgrade worker wrote question, including on the already approved Plan.
    row.claim.question = row.claim.heading;
    delete row.claim.heading;
    row.topicStatus = row.status;
    row.status = 'blocked';
  }
  const legacyId = randomUUID();
  const dormant = { ...session, id: legacyId, mailbox: { ...scope, mailboxId: 'unused' },
    topicPipeline: undefined, phase: 'switching', next: { mailbox: inbox },
    conversations: [{ conversationId: 'Tdormant', emailIds: ['Mdormant'], status: 'ready', threadId: 'historical-thread' }],
    receipts: {} };
  db.prepare('INSERT INTO decision_deck_v1 VALUES (1, ?)').run(JSON.stringify({ revision: 3, session: dormant }));
  const oldProposal = ['Mlegacy1', 'Mlegacy2'].map((emailId, index) => ({
    conversationId: 'Tlegacy' + index, subject: 'Earlier subject', emailIds: [emailId],
    startingIds: [emailId], status: index ? 'ready' : 'blocked', screened: 1,
    threadId: 'historical-thread-' + index, separate: true,
    ownerPlan: { revision: randomUUID(), todos: [{ content: 'Saved owner edit', status: 'pending' }] },
  }));
  session.conversations.push(...oldProposal);
  db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), id);

  migrate();
  const saved = get.get(id).body;
  migrate();
  assert.equal(get.get(id).body, saved);
  assert.deepEqual(JSON.parse(saved).session.screenedEmailIds, ['Mlegacy1', 'Mlegacy2']);
  assert.deepEqual(JSON.parse(saved).session.separateConversations, ['Tlegacy0', 'Tlegacy1']);
  assert.ok(!JSON.parse(saved).session.conversations.some(row => row.conversationId === 'Tlegacy1'));
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'decision_%_v1'").get().n, 0);
  const retired = history.read({ sessionId: id, limit: 100 }).events;
  assert.equal(retired.filter(row => row.event === 'retired_review_evidence').length, 2);
  assert.equal(retired.find(row => row.threadId === 'historical-thread-1').evidence.ownerPlan.todos[0].content, 'Saved owner edit');
  assert.ok(history.read({ sessionId: legacyId, limit: 100 }).events.some(row => row.state === 'cutover'));
  await f.restart();
  assert.equal(f.manager.list().selected, id);
  assert.equal(f.manager.list().mailboxes.length, 1);
  assert.equal(f.row(id, layout).status, 'applying');
  assert.deepEqual((await f.manager.get(id).approve({ sessionId: id, conversationId: layoutPlan.conversationId,
    requestId: approved.requestId, fingerprint: approved.fingerprint, archive: approved.archive })).approved, approved);
  assert.equal(f.row(id, renewal).later, true);
  assert.equal(f.row(id, renewal).card.plan.fingerprints.archive, fingerprint009);
  const blocked = f.board(id).conversations.find(row => row.conversationId === 'Tlegacy0');
  assert.ok(blocked.attention && blocked.recheckKey);
  assert.equal(blocked.threadId, undefined);
  assert.equal(blocked.card, undefined);
  assert.ok(!f.manager.get(id).threadReview(blocked.conversationId, 'historical-thread-0'));
  assert.throws(() => f.manager.get(legacyId), /Mailbox is unavailable/);
  assert.deepEqual(f.h.writes, []);
});

test('cutover rediscovers withdrawn proposals without repeating standing screening or losing a split', async t => {
  const rows = queueRows(9);
  const screened = [];
  const f = fixture(t, { screenerRows: rows, discoveryInterval: 60_000, cleanup: {
    load: async () => ({ rules: [{ action: 'archive' }, { action: 'trash' }] }),
    async screen(target, _rules, _signal, _offset, report) {
      screened.push(...target.rows.map(row => row.emailId));
      report({ screened: target.rows.length });
    },
  } });
  const { db } = f;
  const { migrate } = setupCutover(db);
  const id = randomUUID();
  const previous = { version: 7, id, mailbox: scope, folder: 'Screener', projectId: 'personal', permanent: true,
    discovery: { before: date, total: 1, slots: ['Mqueue1'] },
    cleanup: { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 },
    conversations: [{ conversationId: 'Tqueue1', subject: rows[0].subject, status: 'ready',
      startingIds: ['Mqueue1'], emailIds: ['Mqueue1'], separate: true, screened: 1, revision: randomUUID() }] };
  db.prepare('INSERT INTO iz_pipelines VALUES (?, ?, ?, ?)').run(id, scope.accountId, scope.mailboxId,
    JSON.stringify({ revision: 6, session: previous }));
  migrate();
  await f.restart();
  await f.until(() => f.board(id).conversations.some(row => row.conversationId === 'Tqueue1' && row.threadId));
  await f.until(() => screened.length === 5);
  assert.deepEqual(screened, rows.slice(1, 6).map(row => row.emailId));
  assert.equal(f.h.threads.size, 1);
  assert.equal(f.board(id).conversations.filter(row => row.status === 'found').length, 3);
  const [lead] = JSON.parse(db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(id).body).session.conversations;
  assert.equal(lead.separate, true);
  assert.equal(lead.planId, undefined);
  assert.deepEqual(f.h.writes, []);
  await assert.rejects(f.manager.get(id).ready(lead.threadId, id, lead.conversationId, { brief: 'Obsolete proposal.' }),
    /needs a verified Topic/);
  await assert.rejects(f.manager.get(id).selectGroup(lead.threadId, id, lead.conversationId, []), /verified Topic/);
  await f.prepare(id, lead.conversationId, ['Tqueue2']);
  const ready = f.board(id).conversations.find(row => row.conversationId === lead.conversationId);
  assert.deepEqual(ready.archiveScope.map(row => row.id), ['Mqueue1'], 'the owner’s split remains in force');
});

for (const status of ['applying', 'needs_you']) {
  test(`cutover refuses an unresolved legacy effect in ${status} and leaves all saved state intact`, t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(pipelineMigration);
    const { migrate, history } = setupCutover(db);
    const id = randomUUID();
    const old = JSON.stringify({ revision: 1, session: { id, version: 7, mailbox: scope,
      conversations: [{ conversationId: 'Tlegacy', emailIds: ['Mlegacy'], status,
        approved: { requestId: randomUUID(), archive: true, dispatch: 'sent' }, archiveStarted: true }] } });
    db.prepare('INSERT INTO decision_deck_v1 VALUES (1, ?)').run(old);
    assert.throws(migrate, error => error instanceof CutoverRefused &&
      error.reason === (status === 'applying' ? 'active_approval' : 'unresolved_effect'));
    assert.equal(db.prepare('SELECT body FROM decision_deck_v1').get().body, old);
    assert.equal(db.prepare('SELECT count(*) AS n FROM iz_topics_cutover').get().n, 0);
    assert.deepEqual(history.read({ limit: 100 }).sessions, []);
  });
}

test('a later Plan with a reply stays resumable across restart and requires a new Approval', async t => {
  const f = alignedVenue(t);
  const id = (await f.manager.add(scope)).session.id;
  await f.prepare(id);
  const before = f.row(id, renewal);
  const deferred = { sessionId: id, conversationId: before.conversationId, revision: before.revision };
  f.manager.get(id).later(deferred);
  const reply = { emailId: 'Mreply', conversationId: venueId, subject: 'Re: Renewal options' };
  f.h.inventory.set(reply.emailId, reply);
  f.h.inFolder.add(reply.emailId);
  f.h.controls.newMail.set(venueId, { status: 'new_mail', incomingSender: 'Fictional coordinator' });
  f.inventories.get('screener').push(reply);
  await f.restart();
  await f.tick();
  assert.equal(f.row(id, renewal).revision, before.revision);
  const resumed = await f.manager.get(id).resume(deferred);
  assert.equal(resumed.outcome, 'requeued');
  assert.equal(f.row(id, renewal).later, undefined);
  assert.deepEqual(f.h.writes, []);
  f.h.controls.newMail.clear();
  await f.ready(id, before.conversationId, idea(renewal, [sharedId, reply.emailId], [venueId]));
  const ready = f.row(id, renewal);
  assert.notEqual(ready.revision, before.revision);
  assert.ok(ready.originals[0].messages.some(message => message.id === reply.emailId));
  assert.notEqual(ready.card.plan.fingerprints.archive, before.card.plan.fingerprints.archive);
  assert.deepEqual(f.h.writes, []);
});

test('new Mailbox ownership intervening before dispatch keeps the approved shared email', async t => {
  const f = alignedVenue(t, { independentThreads: true, inboxRows: [{ emailId: sharedId, conversationId: venueId, subject: 'Venue decision' }] });
  const first = (await f.manager.add(scope)).session.id;
  await f.prepare(first);
  await f.approve(first, renewal);
  await f.until(() => f.row(first, renewal).status === 'done');
  assert.ok(f.row(first, layout).archiveScope.some(mail => mail.id === sharedId));
  const thread = f.h.threads.get(f.row(first, layout).threadId);
  thread.busy = true;
  const { approved } = await f.approve(first, layout);
  assert.ok(approved.archiveIds.includes(sharedId));
  const second = (await f.manager.add(inbox)).session.id;
  await f.until(() => f.board(second).conversations.some(row => row.emailCount === 1));
  thread.busy = false;
  await f.until(() => f.row(first, layout).status === 'done');
  assert.deepEqual(f.h.writes, [annexEmail]);
  assert.ok(f.h.inFolder.has(sharedId));
});


test('discovery does not replace the saved revision of a deferred lead before Resume', async t => {
  const f = alignedVenue(t);
  const id = (await f.manager.add(scope)).session.id;
  await f.prepare(id);
  const before = f.row(id, layout);
  const deferred = { sessionId: id, conversationId: before.conversationId, revision: before.revision };
  f.manager.get(id).later(deferred);
  const reply = { emailId: 'Mreply', conversationId: venueId, subject: 'Re: Layout correction' };
  f.h.inventory.set(reply.emailId, reply);
  f.h.inFolder.add(reply.emailId);
  f.h.controls.newMail.set(venueId, { status: 'new_mail' });
  f.inventories.get('screener').push(reply);
  const previousEvents = f.recorded.length;
  await f.restart();
  await f.until(() => f.recorded.slice(previousEvents).some(([previous, next]) => previous?.id === id &&
    previous.discovery.total === null && next.discovery.total !== null));
  assert.equal(f.row(id, layout).revision, before.revision);
  assert.equal(f.row(id, layout).later, true);
  assert.equal((await f.manager.get(id).resume(deferred)).outcome, 'requeued');
  assert.equal(f.row(id, layout).later, undefined);
  assert.deepEqual(f.h.writes, []);
});

test('the account owner absorbs another Mailbox’s verified Topic claim and rejects its old result after restart', async t => {
  const primary = { emailId: 'Mbooking', conversationId: 'Tbooking', subject: 'Venue booking W7' };
  const secondary = { emailId: 'Mlayout', conversationId: 'Tlayout', subject: 'Layout for W7' };
  const f = alignedVenue(t, { screenerRows: [primary], inboxRows: [secondary], independentThreads: true });
  const first = (await f.manager.add(scope)).session.id;
  const second = (await f.manager.add(inbox)).session.id;
  const claimed = await f.ready(first, primary.conversationId, idea('Booking W7', [primary.emailId]));
  const topicId = claimed.discovery.topics[0].id;
  const old = f.row(first, 'Booking W7');
  const ownerDeck = f.manager.get(first);
  await ownerDeck.later({ sessionId: first, conversationId: old.conversationId, revision: old.revision });
  const attached = await f.ready(second, secondary.conversationId,
    { ...idea('Venue layout', [primary.emailId, secondary.emailId]), topicId });
  assert.deepEqual(attached.owner, { sessionId: first, conversationId: old.conversationId });
  await f.restart();
  const persisted = f.row(first, 'Booking W7');
  assert.equal(persisted.planId, old.planId);
  assert.equal(persisted.later, true);
  assert.equal(persisted.emailCount, 2);
  assert.deepEqual(persisted.covered.map(member => member.conversationId).sort(), ['Tbooking', 'Tlayout']);
  assert.equal(f.board(second).topicLinks[0].sessionId, first);
  assert.equal(f.board(second).conversations.filter(row => row.card).length, 0);
  await assert.rejects(f.manager.get(second).ready(second + secondary.conversationId, second, secondary.conversationId,
    { brief: 'Delayed result from old preparation' }), /preparing a Plan|owns/);
  const resumed = await f.manager.get(first).resume({ sessionId: first, conversationId: persisted.conversationId, revision: persisted.revision });
  assert.equal(resumed.outcome, 'requeued');
  assert.deepEqual(f.h.writes, []);
});

test('the ownership upgrade keeps an accepted collision locked against a third claimant', async t => {
  const firstMail = { emailId: 'M1', conversationId: 'T1', subject: 'Booking W7' };
  const secondMail = { emailId: 'M2', conversationId: 'T2', subject: 'Booking W7 timing' };
  const thirdMail = { emailId: 'M3', conversationId: 'T3', subject: 'Booking W7 layout' };
  const f = alignedVenue(t, { screenerRows: [firstMail, secondMail, thirdMail], inboxRows: [] });
  const sessionId = (await f.manager.add(scope)).session.id;
  const selected = await f.ready(sessionId, 'T1', idea(firstMail.subject, ['M1']));
  await f.ready(sessionId, 'T2', idea(secondMail.subject, ['M2']));
  const persisted = f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
  const state = JSON.parse(persisted.get(sessionId).body);
  const topicId = selected.discovery.topics[0].id;
  const duplicate = state.session.conversations.find(row => row.conversationId === 'T2');
  duplicate.topicId = topicId;
  state.session.topics.memberships.T2.topicIds = [topicId];
  duplicate.status = 'needs_you';
  f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), sessionId);
  f.db.exec('DELETE FROM iz_topic_ownership_upgrade');
  await f.restart();
  const upgrade = persisted.get(sessionId).body;
  await f.restart();
  assert.equal(persisted.get(sessionId).body, upgrade);
  assert.equal(f.board(sessionId).conversations.filter(row => row.topicDispute).length, 2);
  await f.ready(sessionId, 'T3', { ...idea(thirdMail.subject, ['M1', 'M3']), topicId });
  const board = f.board(sessionId);
  assert.equal(board.conversations.filter(row => row.card).length, 0);
  assert.equal(board.conversations.filter(row => row.topicDispute).length, 3);
  assert.deepEqual(f.h.writes, []);
});

test('the peer with the identical row key hands off replies and exact Mailbox removals survive restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const same = { emailId: 'Mdual', conversationId: 'Tdual', subject: 'Routine booking notice' };
  const writes = [];
  const f = fixture(t, { screenerRows: [same], inboxRows: [same], independentThreads: true, discoveryInterval: 60_000,
    configureReview(h) {
      const base = h.ports.review;
      return { ...base,
        async readMail(...args) {
          const snapshot = await base.readMail(...args);
          snapshot.sources.forEach(source => { source.mailboxIds = ['inbox', 'screener', 'unrelated']; });
          return snapshot;
        },
        async archive(source, scope) {
          writes.push({ emailId: source.emailId, removeMailboxIds: scope });
          h.inFolder.delete(source.emailId);
          return 'confirmed';
        },
      };
    },
  });
  const first = (await f.manager.add(scope)).session.id;
  const second = (await f.manager.add(inbox)).session.id;
  const find = (id, key = 'Tdual') => f.board(id).conversations.find(row => row.conversationId === key);
  const select = async (id, rowId, evidence, topicId) => {
    const persisted = f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
    await f.until(() => {
      const saved = JSON.parse(persisted.get(id).body).session.conversations.find(row => row.conversationId === rowId);
      return saved?.prep === 'sent' && saved.threadId && f.h.threads.get(saved.threadId)?.busy;
    });
    const { threadId } = find(id, rowId);
    const deck = f.manager.get(id);
    await deck.searchMail(threadId, id, rowId, { filter: { text: 'booking' } });
    for (const emailId of evidence) await deck.reviewOriginal(threadId, id, rowId, emailId);
    const selected = await deck.selectGroup(threadId, id, rowId, {
      conversationIds: [], topic: { ...idea('Booking W8', evidence), ...(topicId && { topicId }) },
    });
    if (!selected.owner) {
      for (const group of selected.covered) for (const emailId of group.emailIds) await deck.reviewOriginal(threadId, id, rowId, emailId);
      await deck.ready(threadId, id, rowId, { brief: 'Routine notice.' });
    }
    f.h.threads.get(threadId).busy = false;
    return selected;
  };
  const initial = await select(first, same.conversationId, [same.emailId]);
  const topicId = initial.discovery.topics[0].id;
  const stale = find(first).card.plan.fingerprints.archive;
  const attached = await select(second, same.conversationId, [same.emailId], topicId);
  assert.deepEqual(attached.owner, { sessionId: first, conversationId: same.conversationId });
  const arrive = async id => {
    const next = { ...same, emailId: id };
    f.h.inventory.set(id, next);
    f.h.inFolder.add(id);
    f.inventories.get('inbox').push(next);
    t.mock.timers.tick(61_000);
    await f.until(() => f.board(second).conversations.some(row => row.conversationId !== same.conversationId &&
      row.status === 'preparing' && row.threadId && f.h.threads.get(row.threadId)?.busy));
    return f.board(second).conversations.find(row => row.status === 'preparing').conversationId;
  };
  const reply = await arrive('Mreply');
  const follow = await select(second, reply, ['Mreply', same.emailId], topicId);
  assert.deepEqual(follow.owner, attached.owner);
  await f.restart();
  await select(first, same.conversationId, [same.emailId], topicId);
  const row = find(first);
  assert.equal(row.emailCount, 2);
  assert.deepEqual(row.archiveRemovals, [
    { emailId: same.emailId, folders: ['Inbox', 'Screener'] }, { emailId: 'Mreply', folders: ['Inbox'] },
  ]);
  const approve = { sessionId: first, conversationId: same.conversationId, requestId: randomUUID(),
    archive: true, fingerprint: row.card.plan.fingerprints.archive };
  await assert.rejects(f.manager.get(first).approve({ ...approve, fingerprint: stale }), /plan changed/i);
  assert.deepEqual(writes, []);
  await f.manager.get(first).approve(approve);
  await f.until(() => find(first).status === 'done');
  await f.manager.get(first).approve(approve);
  assert.deepEqual(writes, [
    { emailId: 'Mdual', removeMailboxIds: ['inbox', 'screener'] }, { emailId: 'Mreply', removeMailboxIds: 'inbox' },
  ]);
  assert.equal(f.board(second).topicLinks.length, 0);
  const later = await arrive('Mnew');
  const next = await select(second, later, ['Mnew', 'Mdual'], topicId);
  assert.equal(next.owner, undefined);
  assert.equal(find(second, later).topics[0].id, topicId);
  assert.notEqual(find(second, later).planId, row.planId);
  assert.deepEqual(find(second, later).archiveScope.map(mail => mail.id), ['Mnew']);
  await f.manager.get(first).approve(approve);
  assert.equal(writes.length, 2);
});

test('an interrupted ownership upgrade rolls back evidence and can rebuild the same verified collision once', async t => {
  const mails = [
    { emailId: 'Mleft', conversationId: 'Tleft', subject: 'Booking Z9' },
    { emailId: 'Mright', conversationId: 'Tright', subject: 'Booking Z9 annex' },
  ];
  const f = alignedVenue(t, { screenerRows: mails, inboxRows: [] });
  const id = (await f.manager.add(scope)).session.id;
  const first = await f.ready(id, mails[0].conversationId, idea(mails[0].subject, [mails[0].emailId]));
  await f.ready(id, mails[1].conversationId, idea(mails[1].subject, [mails[1].emailId]));
  const read = f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
  const state = JSON.parse(read.get(id).body);
  const topicId = first.discovery.topics[0].id;
  state.session.topics.memberships.Tright.topicIds = [topicId];
  const saved = state.session.conversations.filter(row => row.status === 'ready');
  saved[1].topicId = topicId;
  for (const row of saved) for (const source of row.source.sources) source.accountId = scope.accountId;
  f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), id);
  f.db.exec(`DELETE FROM iz_topic_ownership_upgrade;
    CREATE TRIGGER interrupt_topic_upgrade BEFORE INSERT ON iz_topic_ownership_upgrade
    BEGIN SELECT RAISE(ABORT, 'synthetic interruption'); END;`);
  const before = read.get(id).body;
  await assert.rejects(f.restart(), /synthetic interruption/);
  assert.equal(read.get(id).body, before);
  assert.equal(f.db.prepare('SELECT 1 FROM iz_topic_ownership_upgrade').get(), undefined);
  f.db.exec('DROP TRIGGER interrupt_topic_upgrade');
  await f.restart();
  const upgraded = read.get(id).body;
  await f.restart();
  assert.equal(read.get(id).body, upgraded);
  const rows = JSON.parse(upgraded).session.conversations;
  assert.equal(rows.find(row => row.conversationId === 'Tleft').planId, saved[0].planId);
  assert.equal(rows.find(row => row.conversationId === 'Tright').planId, saved[1].planId);
  assert.equal(rows.find(row => row.conversationId === 'Tright').coveredBy, 'Tleft');
  assert.equal(f.board(id).conversations[0].emailCount, 2);
  assert.deepEqual(f.h.writes, []);
});

test('Studio induction accepts a verified readiness finding and shares owner removal without touching peer Plans', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const mail = { emailId: 'Mstudio', conversationId: 'Tstudio', subject: 'Induction checklist' };
  const project = { kind: 'project', id: 'project-lantern', source: 'synthetic', title: '🚀 Onboard with Lantern Arts' };
  const area = { kind: 'area', id: 'area-studios', source: 'synthetic', title: 'Studio operations' };
  const catalog = { revision: 'catalog-one', complete: true, linksComplete: true, entries: [project, area], correspondence: [] };
  const f = alignedVenue(t, { screenerRows: [mail], inboxRows: [], discoveryInterval: 60_000 });
  f.changeInventory(catalog);
  const first = (await f.manager.add(scope)).session.id;
  const peer = (await f.manager.add(inbox)).session.id;
  const ref = ({ kind, source, id }) => ({ kind, source, id });
  await f.ready(first, mail.conversationId, idea('Studio induction', [mail.emailId]),
    { finding: { state: 'matched', target: ref(project) }, atReady: true });
  const original = () => f.board(first).conversations[0];
  const fingerprint = original().card.plan.fingerprints.archive;
  assert.equal(original().topics[0].association.id, project.id);
  assert.equal(f.board(first).topicCatalog[0].association.title, project.title);

  // A v9 persisted peer Topic can predate verified matching. It has no outstanding Plan for this Topic.
  const persisted = f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
  function seedCopy(sessionId, from) {
    const state = JSON.parse(persisted.get(sessionId).body);
    state.session.topics = structuredClone(from);
    f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), sessionId);
  }
  seedCopy(peer, JSON.parse(persisted.get(first).body).session.topics);
  await f.restart();
  let polling = false;
  const pollResult = Promise.withResolvers();
  f.ports.inventory = async hints => {
    if (!hints.indexLinks || hints.review) return catalog;
    polling = true;
    return pollResult.promise;
  };
  t.mock.timers.tick(61_000);
  const change = target => {
    const entry = f.board(peer).topicCatalog[0];
    return f.manager.get(peer).changeAssociation({ sessionId: peer, topicId: entry.id, revision: entry.revision, target });
  };
  try {
    await f.tick();
    assert.equal(polling, true);
    assert.equal(original().topics[0].association.id, project.id);
    assert.equal(original().card.plan.fingerprints.archive, fingerprint);
    await change(ref(area));
    assert.equal(original().topics[0].association.id, area.id);
    await change(null);
  } finally { pollResult.resolve({ ...catalog, entries: [] }); }
  await f.tick();
  assert.equal(original().topics[0].associationState, 'removed');
  await f.restart();
  await f.tick();
  assert.equal(original().topics[0].associationState, 'removed');
  assert.equal(original().card.plan.fingerprints.archive, fingerprint);
  assert.deepEqual(f.h.writes, []);
});

test('a bounded recheck recovers an older ready Plan from saved correspondence without changing its stored work', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const mail = { emailId: 'Mstudio', conversationId: 'Tstudio', subject: 'Induction checklist' };
  const project = { kind: 'project', id: 'project-lantern', source: 'synthetic', title: '🚀 Onboard with Lantern Arts' };
  const f = alignedVenue(t, { screenerRows: [mail], discoveryInterval: 60_000 });
  const sessionId = (await f.manager.add(scope)).session.id;
  await f.ready(sessionId, mail.conversationId, idea('Studio induction', [mail.emailId]));
  const persisted = f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
  const state = JSON.parse(persisted.get(sessionId).body);
  const topic = state.session.topics.topics[0];
  topic.associationState = 'unresolved';
  topic.lookupDigest = 'legacy-lookup';
  f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), sessionId);
  const before = f.board(sessionId).conversations[0];
  await f.restart();
  f.changeInventory({ revision: 'verified', complete: true, linksComplete: true, entries: [project],
    correspondence: [{ project, urls: ['https://app.fastmail.com/mail/Archive/Tstudio.Mprior'] }] });
  await f.manager.get(sessionId).recheckAssociation({ sessionId, topicId: topic.id, revision: topic.revision });
  const after = f.board(sessionId).conversations[0];
  assert.equal(after.topics[0].association.title, project.title);
  assert.deepEqual(after.card, before.card);
  const saved = JSON.parse(persisted.get(sessionId).body).session;
  assert.deepEqual(saved.conversations, state.session.conversations);
  assert.deepEqual(saved.receipts, state.session.receipts);
  assert.deepEqual(saved.planVersions, state.session.planVersions);
  assert.deepEqual(f.h.writes, []);
});

test('a readiness result arriving after the owner removes an Association preserves the removal', async t => {
  const mail = { emailId: 'Mstudio', conversationId: 'Tstudio', subject: 'Studio induction' };
  const project = { kind: 'project', id: 'project-lantern', source: 'synthetic' };
  const f = alignedVenue(t, { screenerRows: [mail] });
  f.changeInventory({ revision: 'verified', complete: true, linksComplete: true,
    entries: [{ ...project, title: '🚀 Onboard with Lantern Arts' }], correspondence: [] });
  const sessionId = (await f.manager.add(scope)).session.id;
  await f.ready(sessionId, mail.conversationId, idea('Studio induction', [mail.emailId]), {
    atReady: true, finding: { state: 'matched', target: project },
    beforeReady: ({ id, revision }) => f.manager.get(sessionId).changeAssociation({ sessionId, topicId: id, revision, target: null }),
  });
  const plan = f.board(sessionId).conversations[0];
  assert.equal(plan.status, 'ready');
  assert.equal(plan.topics[0].associationState, 'removed');
  assert.equal(plan.topics[0].association, undefined);
  assert.deepEqual(f.h.writes, []);
});

test('group selection and readiness keep a verified filing while the GTD index refills', async t => {
  const mail = { emailId: 'Mstudio', conversationId: 'Tstudio', subject: 'Studio induction' };
  const project = { kind: 'project', id: 'lantern', source: 'synthetic', title: 'Onboard with Lantern Arts' };
  const area = { kind: 'area', id: 'studio', source: 'synthetic', title: 'Studio operations' };
  const earlier = { id: 'Mearlier', subject: mail.subject, receivedAt: date,
    url: 'https://app.fastmail.com/mail/Archive/Tearlier.Mearlier' };
  const full = { revision: 'full', complete: true, linksComplete: true, entries: [project, area],
    correspondence: [{ project, urls: [earlier.url] }] };
  const cold = { ...full, revision: 'cold', linksComplete: false, linksUnavailable: false, correspondence: [] };
  const f = alignedVenue(t, { screenerRows: [mail], inventory: async hints => hints.review === 'prepare' ? full : cold });
  const sessionId = (await f.manager.add(scope)).session.id;
  const state = JSON.parse(f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(sessionId).body);
  const topic = { ...newTopic(mail.subject), associationState: 'automatic', association: project, lookupEvidence: [earlier],
    finding: { state: 'matched', target: area, evidenceIds: [earlier.id] } };
  state.session.topics.topics.push(topic);
  state.session.topics.memberships[mail.conversationId] = { revision: randomUUID(), topicIds: [topic.id], evidence: [] };
  f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), sessionId);
  const assertAssociation = current => {
    assert.deepEqual(current.association, project);
    assert.equal(current.revision, topic.revision);
  };
  await f.ready(sessionId, mail.conversationId, { ...idea(mail.subject, [mail.emailId]), topicId: topic.id },
    { finding: { state: 'matched', target: area }, atReady: true, beforeReady: assertAssociation });
  assertAssociation(f.board(sessionId).topicCatalog[0]);
  assert.deepEqual(f.h.writes, []);
});

test('readiness cannot restore Topic evidence withdrawn while checking GTD', async t => {
  const mail = { emailId: 'Mstudio', conversationId: 'Tstudio', subject: 'Studio induction' };
  const project = { kind: 'project', id: 'project-lantern', source: 'synthetic', title: 'Onboard with Lantern Arts' };
  const catalog = { revision: 'verified', complete: true, linksComplete: true, entries: [project], correspondence: [] };
  const checking = Promise.withResolvers();
  const checked = Promise.withResolvers();
  const f = alignedVenue(t, { screenerRows: [mail], async inventory(hints) {
    if (!hints.indexLinks) {
      checking.resolve();
      await checked.promise;
    }
    return catalog;
  } });
  const sessionId = (await f.manager.add(scope)).session.id;
  const deck = f.manager.get(sessionId);
  const pending = f.ready(sessionId, mail.conversationId, idea('Studio induction', [mail.emailId]), {
    atReady: true, finding: { state: 'matched', target: project },
  });
  await Promise.race([checking.promise, pending]);
  let oldTopic;
  try {
    const [membership] = f.board(sessionId).conversations[0].topicMemberships;
    oldTopic = membership.topics[0].id;
    deck.correctTopics({ sessionId, conversationId: membership.conversationId, revision: membership.revision,
      topicIds: [], newTitle: 'Induction schedule' });
  } finally { checked.resolve(); }
  await pending;
  const stored = JSON.parse(f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(sessionId).body).session;
  const previous = stored.topics.topics.find(topic => topic.id === oldTopic);
  const retained = stored.topics.topics.find(topic => topic.title === 'Induction schedule');
  assert.deepEqual(stored.topics.memberships[mail.conversationId].topicIds, [retained.id]);
  assert.equal(previous.finding, undefined);
  assert.equal(previous.association, undefined);
  assert.ok(!previous.lookupEvidence?.some(original => original.id === mail.emailId));
  const plan = stored.conversations.find(row => row.conversationId === mail.conversationId);
  assert.equal(plan.topicId, retained.id);
  assert.match(plan.notice, /Topics changed/);
  assert.equal(retained.finding, undefined);
  assert.equal(retained.lookupEvidence, undefined);
  assert.deepEqual(f.h.writes, []);
});

for (const scenario of [
  { step: 'readiness', covered: true },
  { step: 'readiness', covered: false },
  { step: 'readiness', covered: false, evict: true },
  { step: 'group selection', covered: true },
  { step: 'group selection', covered: false },
]) {
  test(scenario.step + ' excludes withdrawn evidence from ' + (scenario.covered ? 'a non-claim group member' :
    scenario.evict ? 'cited mail evicted from search' : 'cited-only mail'), async t => {
    const project = { kind: 'project', id: 'p-layout', source: 'synthetic', title: layout };
    const catalog = { revision: 'verified', complete: true, linksComplete: true, entries: [project], correspondence: [] };
    const checking = Promise.withResolvers();
    const checked = Promise.withResolvers();
    const f = alignedVenue(t, { async inventory(hints) {
      if (scenario.step === 'readiness' ? !hints.indexLinks : hints.titles.length > 0 && !hints.review) {
        checking.resolve();
        await checked.promise;
      }
      return catalog;
    } });
    const sessionId = (await f.manager.add(scope)).session.id;
    const saved = f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
    const state = JSON.parse(saved.get(sessionId).body);
    const topic = newTopic(layout);
    const revision = randomUUID();
    const earlier = { id: 'Mearlier', subject: 'Earlier Annex details', receivedAt: date,
      url: 'https://app.fastmail.com/mail/Archive/' + annexId + '.Mearlier' };
    state.session.topics.topics.push(topic);
    state.session.topics.memberships[venueId] = { revision: randomUUID(), topicIds: [topic.id], evidence: [] };
    state.session.topics.memberships[annexId] = { revision, topicIds: [topic.id], evidence: [earlier] };
    f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), sessionId);

    const pending = f.ready(sessionId, venueId, { ...idea(layout, [sharedId, annexEmail], [venueId]), topicId: topic.id }, {
      conversationIds: scenario.covered ? [annexId] : [],
      atReady: scenario.step === 'readiness', finding: { state: 'matched', target: exactRef(project) },
      ...(scenario.evict && { async beforeReady() {
        const deck = f.manager.get(sessionId);
        const { threadId } = f.board(sessionId).conversations.find(row => row.conversationId === venueId);
        let page = 0;
        f.ports.review.search = async () => ({ status: 'page', next: null,
          rows: Array.from({ length: 25 }, (_, index) => ({ emailId: 'Msearch' + (page * 25 + index), conversationId: 'Tsearch' })) });
        for (; page < 40; page++)
          await deck.searchMail(threadId, sessionId, venueId, { filter: { text: 'fixture' } });
        await deck.reviewOriginal(threadId, sessionId, venueId, sharedId);
      } }),
    });
    try {
      await Promise.race([checking.promise, pending]);
      f.manager.get(sessionId).correctTopics({ sessionId, conversationId: annexId, revision, topicIds: [], newTitle: 'Annex scheduling' });
    } finally { checked.resolve(); }
    await pending;
    const session = JSON.parse(saved.get(sessionId).body).session;
    const existing = session.topics.topics.find(row => row.id === topic.id);
    const plan = session.conversations.find(row => row.conversationId === venueId);
    assert.equal(plan.topicId, topic.id);
    assert.equal(existing.finding, undefined);
    assert.equal(existing.association, undefined);
    assert.deepEqual(existing.lookupEvidence.map(original => original.id), [sharedId]);
  });
}

test('a post-readiness correction withdraws newer mail from its Conversation across rechecks and restart', async t => {
  const project = { kind: 'project', id: 'p-layout', source: 'synthetic', title: layout };
  const url = id => 'https://app.fastmail.com/mail/Archive/' + annexId + '.' + id;
  const filing = { revision: 'filed', complete: true, linksComplete: true, entries: [project],
    correspondence: [{ project, urls: [url(annexEmail)] }] };
  const f = alignedVenue(t, { inboxRows: [], independentThreads: true });
  f.changeInventory(filing);
  const sessionId = (await f.manager.add(scope)).session.id;
  const peerId = (await f.manager.add(inbox)).session.id;
  const saved = f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
  const write = f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?');
  const topic = newTopic(layout);
  const revision = randomUUID();
  const earlier = { id: 'Mearlier', subject: 'Earlier Annex details', receivedAt: date, url: url('Mearlier') };
  const persisted = id => JSON.parse(saved.get(id).body);
  for (const id of [sessionId, peerId]) {
    const state = persisted(id);
    state.session.topics.topics.push(topic);
    state.session.topics.memberships[annexId] = { revision, topicIds: [topic.id], evidence: [earlier] };
    if (id === sessionId) state.session.topics.memberships[venueId] = { revision: randomUUID(), topicIds: [topic.id], evidence: [] };
    write.run(JSON.stringify(state), id);
  }
  await f.ready(sessionId, venueId, { ...idea(layout, [sharedId, annexEmail], [venueId]), topicId: topic.id },
    { finding: () => undefined });
  const association = id => persisted(id).session.topics.topics.find(row => row.id === topic.id);
  assert.equal(association(sessionId).association.id, project.id);
  const peer = persisted(peerId);
  Object.assign(peer.session.topics.topics[0], association(sessionId));
  write.run(JSON.stringify(peer), peerId);
  f.manager.get(sessionId).correctTopics({ sessionId, conversationId: annexId, revision,
    topicIds: [], newTitle: 'Annex scheduling' });
  const recheck = id => f.manager.get(id).recheckAssociation({ sessionId: id, topicId: topic.id, revision: association(id).revision });
  function assertWithdrawn() {
    for (const id of [sessionId, peerId]) {
      const current = association(id);
      assert.equal(current.association, undefined);
      assert.equal(current.finding, undefined);
      assert.deepEqual(current.lookupEvidence.map(row => row.id), [sharedId]);
    }
  }
  assertWithdrawn();
  await recheck(peerId);
  await recheck(sessionId);
  assertWithdrawn();
  await f.restart();
  await recheck(peerId);
  await recheck(sessionId);
  assertWithdrawn();
  assert.deepEqual(f.h.writes, []);
});

test('a stored Studio induction finding survives polling, Recheck match and restart with the same edited Plan in Later', async t => {
  const discoveryInterval = 60_000;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const mail = { emailId: 'Mstudio', conversationId: 'Tstudio', subject: 'Studio induction' };
  const reply = { ...mail, emailId: 'MstudioReply' };
  const project = { kind: 'project', id: 'project-lantern', source: 'synthetic', title: '🚀 Onboard with Lantern Arts' };
  const catalog = { revision: 'catalog-one', complete: true, linksComplete: true, entries: [project], correspondence: [] };
  const lookups = [];
  const f = fixture(t, { screenerRows: [mail, reply], inboxRows: [], discoveryInterval,
    async inventory(hints) { lookups.push(hints); return catalog; },
  });
  f.h.controls.readChecklist = () => [
    { content: 'Confirm the induction date.', status: 'pending' },
    { content: 'Check the venue opening hours.', status: 'pending' },
  ];
  const sessionId = (await f.manager.add(scope)).session.id;
  const row = () => f.board(sessionId).conversations[0];
  await f.until(() => row()?.threadId);
  await f.prepare(sessionId, mail.conversationId);
  const deck = f.manager.get(sessionId);
  const planKey = { sessionId, conversationId: mail.conversationId };
  await deck.revise({ ...planKey, fingerprint: row().card.plan.fingerprints.archive,
    change: { action: 'edit', index: 0, text: 'Confirm the arrival time with the organiser.' } });
  deck.later({ ...planKey, revision: row().revision });
  const before = row();
  assert.equal(before.status, 'ready');
  assert.equal(before.later, true);
  assert.equal(before.emailCount, 2);
  assert.equal(before.card.plan.todos[0].content, 'Confirm the arrival time with the organiser.');
  assert.ok(before.card.plan.fingerprints.archive);

  const read = f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
  const stored = () => JSON.parse(read.get(sessionId).body);
  const state = stored();
  const topic = state.session.topics.topics[0];
  assert.equal(topic.title, 'Studio induction');
  assert.equal(topic.finding, undefined);
  const finding = { state: 'matched', target: project, evidenceIds: [mail.emailId] };
  Object.assign(topic, { finding, association: project, associationState: 'automatic' });
  f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), sessionId);

  function assertPreserved() {
    const visible = f.board(sessionId).topicCatalog[0];
    assert.deepEqual(visible.association, project);
    assert.equal(visible.associationState, 'automatic');
    const after = row();
    assert.deepEqual(after.topics[0].association, project);
    const plan = ({ status, planId, revision, later, card, emailCount, covered, archiveScope, progress }) =>
      ({ status, planId, revision, later, card, emailCount, covered, archiveScope, progress });
    assert.deepEqual(plan(after), plan(before));
    const saved = stored().session;
    assert.deepEqual(saved.topics.topics[0].finding, finding);
    assert.deepEqual(saved.conversations, state.session.conversations);
    assert.deepEqual(saved.receipts, state.session.receipts);
    assert.deepEqual(saved.planVersions, state.session.planVersions);
    assert.deepEqual(f.h.writes, []);
  }

  const verifiedLookup = { titles: [topic.title], indexLinks: true, review: 'verify',
    keys: ['https://app.fastmail.com/mail/Archive/Tstudio'] };
  async function poll() {
    const from = lookups.length;
    t.mock.timers.tick(discoveryInterval + 1);
    await f.until(() => lookups.slice(from).some(call => call.indexLinks && call.titles.includes(topic.title)));
    assertPreserved();
  }
  await f.restart();
  await poll();
  const from = lookups.length;
  await f.manager.get(sessionId).recheckAssociation({ sessionId, topicId: topic.id,
    revision: f.board(sessionId).topicCatalog[0].revision });
  assert.deepEqual(lookups.slice(from), [verifiedLookup]);
  assertPreserved();
  await f.restart();
  await poll();
});

test('an in-flight Checklist read cancelled by reload cannot revise a Ready Plan', async t => {
  let checkpoint;
  const f = fixture(t, {
    screenerRows: [emails[0]], discoveryInterval: 60_000,
    async checklistProgress(keys, read) {
      if (checkpoint) {
        checkpoint.started();
        await checkpoint.pending;
      }
      return read(keys);
    },
  });
  const id = (await f.manager.add(scope)).session.id;
  await f.until(() => f.board(id).conversations[0]?.threadId);
  await f.prepare(id, 'Tlead');
  await f.tick();
  const before = f.board(id).conversations[0];
  assert.equal(before.card.plan.state, 'available');
  let started, abort;
  const entered = new Promise(resolve => { started = resolve; });
  checkpoint = { started, pending: new Promise((_, reject) => { abort = reject; }) };
  const polling = f.tick();
  await entered;
  const restarting = f.restart();
  abort(new Error('Synthetic reload cancelled the read'));
  await Promise.all([polling, restarting]);
  const after = f.board(id).conversations[0];
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.card, before.card);
});

test('a parent waiver for a completed swimming course stays with Family in an archive-only Plan', async t => {
  const mail = { emailId: 'Mwaiver', conversationId: 'Tcourse', subject: 'Parent waiver for last summer’s swimming course' };
  const area = { kind: 'area', id: 'family', source: 'synthetic', title: 'Family' };
  const work = { ...area, id: 'work', title: 'Work' };
  const project = { kind: 'project', id: 'office', source: 'synthetic', title: mail.subject };
  const f = alignedVenue(t, { screenerRows: [mail], inboxRows: [] });
  f.changeInventory({ revision: 'waivers', complete: true, linksComplete: true, entries: [project, area, work],
    projectDetails: { office: { status: 'active', areaIds: ['work'] } }, correspondence: [] });
  const session = (await f.manager.add(scope)).session.id;
  await f.ready(session, mail.conversationId, {
    title: 'Swimming course waiver', heading: 'The course has finished', reason: mail.subject, evidenceIds: [mail.emailId],
    screening: { handling: 'Archive', routing: 'Leave unchanged', responsible: 'Parent', remaining: 'None' },
  }, { brief: 'No action remains.', finding: { state: 'matched', target: { kind: 'area', id: area.id, source: area.source } } });
  const row = f.board(session).conversations[0];
  assert.equal(row.card.archive, true);
  assert.deepEqual(row.topics[0].association, area);
  assert.deepEqual(f.h.writes, []);
});

const loan = { emailId: 'Mloan', conversationId: 'Tloan', subject: 'Arts centre loan terms' };
const arts = { kind: 'area', id: 'arts', source: 'synthetic', title: 'Community arts' };
const launch = { kind: 'project', id: 'launch', source: 'synthetic', title: 'Launch the arts centre' };
const financing = { ...launch, id: 'financing', title: 'Finance the arts centre' };
const exactRef = ({ kind, source, id }) => ({ kind, source, id });
const loanInventory = {
  revision: 'arts-one', complete: true, linksComplete: true, entries: [launch, financing, arts],
  projectDetails: { launch: { areaIds: ['arts'] }, financing: { areaIds: ['arts'] } },
  correspondence: [launch, financing].map(project => ({ project, urls: ['https://app.fastmail.com/mail/Archive/Tloan.Mprior'] })),
};
const loanFinding = { state: 'matched', target: exactRef(financing), applicableAreaIds: [arts.id],
  reason: 'The loan repayment terms belong to financing.' };

for (const atReady of [false, true]) test('a newer peer recheck wins over a delayed ' + (atReady ? 'readiness' : 'group selection') + ' lookup', async t => {
  const url = 'https://app.fastmail.com/mail/Archive/Tloan.Mloan';
  const key = conversationKey(url);
  const both = loanInventory.entries.filter(row => row.kind === 'project').map(project => ({ project, urls: [key] }));
  let waiting;
  const f = alignedVenue(t, { screenerRows: [loan], inboxRows: [], discoveryInterval: 60_000, async inventory(hints) {
    if (waiting) {
      const captured = waiting;
      waiting = undefined;
      captured.sampled.resolve();
      await captured.resume.promise;
      return { ...loanInventory, linksComplete: false, correspondenceKeys: new Set(hints.keys), correspondence: both.slice(1) };
    }
    return { ...loanInventory, linksComplete: false, correspondenceKeys: new Set(hints.keys), correspondence: both };
  } });
  const ids = [(await f.manager.add(scope)).session.id, (await f.manager.add(inbox)).session.id];
  const topic = newTopic(loan.subject);
  const original = { id: loan.emailId, url, subject: loan.subject, receivedAt: date };
  for (const id of ids) {
    const state = JSON.parse(f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(id).body);
    state.session.topics.topics.push(topic);
    state.session.topics.memberships[loan.conversationId] = { topicIds: [topic.id], evidence: [original], revision: randomUUID() };
    f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), id);
  }
  const current = id => f.board(id).topicCatalog[0];
  const recheck = id => f.manager.get(id).recheckAssociation({ sessionId: id, topicId: topic.id, revision: current(id).revision });
  await recheck(ids[0]);
  for (const id of ids) { await f.manager.get(id).wake(); await setImmediate(); }
  const suspension = { sampled: Promise.withResolvers(), resume: Promise.withResolvers() };
  const prepared = f.ready(ids[0], loan.conversationId, { ...idea(loan.subject, [loan.emailId]), topicId: topic.id }, {
    atReady, finding(candidates) {
      assert.equal(candidates.state, 'available');
      if (!atReady) waiting = suspension;
      return { state: 'no_clear_match' };
    },
    beforeReady() { if (atReady) waiting = suspension; },
  });
  await Promise.race([suspension.sampled.promise, prepared.then(() => assert.fail('lookup was not held'))]);
  const verified = ids.map(current);
  try { await recheck(ids[1]); assert.deepEqual(ids.map(current), verified); }
  finally { suspension.resume.resolve(); }
  const result = await prepared;
  assert.deepEqual(ids.map(current), verified);
  assert.equal(current(ids[0]).associationState, 'ambiguous');
  assert.deepEqual(result.discovery.freshFindingTopicIds, []);
  assert.deepEqual(f.h.writes, []);
});

test('complete filing coverage cannot report a stale Screener finding as freshly accepted', async t => {
  const project = { id: launch.id, title: launch.title, status: 'active', areaIds: [] };
  const inventory = topicInventory({ sdk: { plugins: { async callRpc({ method, outputSchema }) {
    assert.equal(method, 'readTopicEvidence');
    return outputSchema.parse({ source: launch.source, projects: [project], areas: [], filings: [] });
  } } } }, new AbortController().signal, assert.fail);
  const f = alignedVenue(t, { screenerRows: [loan], inventory });
  const sessionId = (await f.manager.add(scope)).session.id;
  const state = JSON.parse(f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(sessionId).body);
  const finding = { state: 'no_clear_match', evidenceIds: [loan.emailId] };
  const topic = { ...newTopic(loan.subject), associationState: 'no_clear_match', finding };
  state.session.topics.topics.push(topic);
  state.session.topics.memberships[loan.conversationId] = { revision: randomUUID(), topicIds: [topic.id], evidence: [] };
  f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), sessionId);
  const result = await f.ready(sessionId, loan.conversationId, { ...idea(loan.subject, [loan.emailId]), topicId: topic.id }, {
    finding(candidates) {
      assert.equal(candidates.state, 'available');
      project.title = 'Renamed arts centre Project';
      return { state: 'no_clear_match' };
    },
  });
  assert.deepEqual(result.discovery.topics[0].finding, finding);
  assert.equal(result.discovery.topics[0].associationState, 'no_clear_match');
  assert.equal(result.discovery.evidenceComplete, true);
  assert.deepEqual(result.discovery.freshFindingTopicIds, []);
});

for (const addsMembership of [true, false]) {
  test(`a superseded selection retains its added ${addsMembership ? 'Conversation' : 'supporting citation'} without a stale association`, async t => {
    const supporting = { conversationId: 'Tannex', emailId: 'Mannex', subject: 'Annex lease' };
    const original = { id: loan.emailId, url: 'https://app.fastmail.com/mail/Archive/Tloan.Mloan', subject: loan.subject, receivedAt: date };
    const keys = [conversationKey(original.url), 'https://app.fastmail.com/mail/Archive/Tannex'];
    let waiting;
    const f = alignedVenue(t, { screenerRows: [loan, supporting], inboxRows: [], discoveryInterval: 60_000, async inventory(hints) {
      const scope = new Set(hints.keys);
      const answer = { ...loanInventory, linksComplete: false, correspondenceKeys: scope,
        correspondence: [launch, financing].flatMap((project, i) => scope.has(keys[i]) ? [{ project, urls: [keys[i]] }] : []) };
      if (waiting) {
        const captured = waiting;
        waiting = undefined;
        captured.sampled.resolve([...scope]);
        await captured.resume.promise;
      }
      return answer;
    } });
    const ids = [(await f.manager.add(scope)).session.id, (await f.manager.add(inbox)).session.id];
    const topic = newTopic(loan.subject);
    const readState = id => JSON.parse(f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(id).body);
    for (const id of ids) {
      const state = readState(id);
      state.session.topics.topics.push(topic);
      state.session.topics.memberships[loan.conversationId] = { topicIds: [topic.id], evidence: [original], revision: randomUUID() };
      f.db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?').run(JSON.stringify(state), id);
    }
    const current = id => f.board(id).topicCatalog.find(candidate => candidate.id === topic.id);
    const recheck = id => f.manager.get(id).recheckAssociation({ sessionId: id, topicId: topic.id, revision: current(id).revision });
    await recheck(ids[0]);
    for (const id of ids) { await f.manager.get(id).wake(); await setImmediate(); }
    const suspension = { sampled: Promise.withResolvers(), resume: Promise.withResolvers() };
    const prepared = f.ready(ids[0], loan.conversationId, { ...idea(loan.subject, [loan.emailId, supporting.emailId]), topicId: topic.id }, {
      conversationIds: addsMembership ? [supporting.conversationId] : [],
      finding(candidates) {
        assert.equal(candidates.state, 'available');
        waiting = suspension;
        return { state: 'no_clear_match' };
      },
    });
    const sampled = await Promise.race([suspension.sampled.promise, prepared.then(() => assert.fail('lookup was not held'))]);
    const verified = ids.map(current);
    try {
      assert.deepEqual(new Set(sampled), new Set(keys));
      await recheck(ids[1]);
      assert.deepEqual(ids.map(current), verified);
      assert.equal(current(ids[1]).association.id, launch.id);
    } finally { suspension.resume.resolve(); }
    const result = await prepared;
    assert.equal(result.discovery.topics[0].associationState, 'unavailable');
    assert.deepEqual(ids.map(id => current(id).associationState), ['unavailable', 'unavailable']);
    assert.deepEqual(result.discovery.freshFindingTopicIds, []);
    const graph = readState(ids[0]).session.topics;
    assert.equal(Boolean(graph.memberships[supporting.conversationId]?.topicIds.includes(topic.id)), addsMembership);
    assert.ok(graph.topics.find(candidate => candidate.id === topic.id).lookupEvidence.some(row => row.id === supporting.emailId));
    await f.restart();
    await recheck(ids[1]);
    assert.deepEqual(ids.map(id => current(id).associationState), ['ambiguous', 'ambiguous']);
    assert.deepEqual(f.h.writes, []);
  });
}

for (const atReady of [false, true]) test('loan terms resolve competing scoped filings ' + (atReady ? 'at readiness' : 'at selection'), async t => {
  let unrelatedRevision = 0;
  let saved = loanInventory.correspondence;
  const inventory = topicInventory({ sdk: { plugins: { async callRpc({ method, input, outputSchema }) {
    assert.equal(method, 'readTopicEvidence');
    return outputSchema.parse({ source: launch.source, areas: [{ id: arts.id, title: arts.title }],
      projects: [launch, financing].map(({ id, title }) => ({ id, title, status: 'active', areaIds: [arts.id] })),
      filings: saved.flatMap(({ project, urls }) => urls.flatMap(url => {
        const key = input.keys.indexOf(conversationKey(url));
        return key < 0 ? [] : [[key, project === launch ? 0 : 1]];
      })), unrelatedRevision });
  } } } }, new AbortController().signal, assert.fail);
  const f = alignedVenue(t, { screenerRows: [loan], inventory });
  const sessionId = (await f.manager.add(scope)).session.id;
  await f.ready(sessionId, loan.conversationId, idea(loan.subject, [loan.emailId]), { atReady, finding: candidates => {
    assert.deepEqual(candidates.savedCorrespondence, [launch, financing].map(target => ({ target, evidenceIds: [loan.emailId] })));
    assert.equal(candidates.candidates[0].kind, 'area');
    unrelatedRevision++;
    return { ...loanFinding, correspondenceReview: candidates.correspondenceReview };
  } });
  const row = () => f.board(sessionId).conversations[0];
  const input = () => ({ sessionId, topicId: row().topics[0].id, revision: row().topics[0].revision });
  assert.deepEqual(row().topics[0].association, financing);
  const plan = row().card;
  await f.restart();
  await f.manager.get(sessionId).recheckAssociation(input());
  assert.deepEqual(row().topics[0].association, financing);
  const before = input();
  unrelatedRevision++;
  await f.manager.get(sessionId).recheckAssociation(input());
  assert.deepEqual(row().topics[0].association, financing);
  assert.deepEqual(input(), before);
  saved = loanInventory.correspondence.slice(0, 1);
  await f.manager.get(sessionId).recheckAssociation(input());
  assert.equal(row().topics[0].associationState, 'ambiguous');
  assert.equal(row().topics[0].association, undefined);
  await assert.rejects(f.manager.get(sessionId).changeAssociation({ ...before, target: exactRef(launch) }), /Topic changed/);
  assert.deepEqual(row().card, plan);
  assert.deepEqual(f.h.writes, []);
});

test('old ambiguous loan Topic offers verified alternatives on opening, without preparing it again', async t => {
  const f = alignedVenue(t, { screenerRows: [loan], initialPipelines });
  f.changeInventory(loanInventory);
  const sessionId = (await f.manager.add(scope)).session.id;
  await f.ready(sessionId, loan.conversationId, idea(loan.subject, [loan.emailId]), { finding: { ...loanFinding, reason: undefined } });
  const before = f.board(sessionId).conversations[0];
  assert.equal(before.topics[0].associationState, 'ambiguous');
  if (oldPlugin && !oldRpc.deckAssociationOptions) assert.equal(before.topics[0].shortlist, undefined);
  await f.restart();
  const deck = f.manager.get(sessionId);
  const topic = () => f.board(sessionId).conversations[0].topics[0];
  const input = () => ({ sessionId, topicId: topic().id, revision: topic().revision });
  const options = deckRpc.deckAssociationOptions.output.parse(await deck.associationOptions(input()));
  assert.deepEqual(options.shortlist.map(item => item.target), [financing, launch]);
  assert.ok(options.shortlist.every(item => item.reason));
  assert.equal(topic().associationState, 'ambiguous');
  assert.equal(topic().association, undefined);
  await deck.recheckAssociation(input());
  assert.deepEqual(topic().shortlist, options.shortlist);
  const stale = input();
  await deck.changeAssociation({ ...input(), target: exactRef(options.shortlist[1].target) });
  assert.deepEqual(topic().association, launch);
  await assert.rejects(deck.associationOptions(stale), /Topic changed/);
  assert.equal(topic().shortlist, undefined);
  await deck.changeAssociation({ ...input(), target: null });
  assert.deepEqual((await deck.associationOptions(input())).shortlist, []);
  assert.equal(topic().associationState, 'removed');
  assert.deepEqual(f.board(sessionId).conversations[0].card, before.card);
  assert.deepEqual(f.h.writes, []);
});

for (const priorCutover of [true, false]) test(`a verified leftover from ${priorCutover ? 'an earlier' : 'a new'} cutover gets one fresh review`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const rows = queueRows(9);
  const screened = [];
  const f = fixture(t, { screenerRows: rows, discoveryInterval: 60_000, cleanup: {
    load: async () => ({ rules: [{ action: 'archive' }] }),
    async screen(target) { screened.push(...target.rows); },
  } });
  const { db } = f;
  const { migrate, history } = setupCutover(db);
  const id = randomUUID();
  const old = rows.map(({ emailId, conversationId, subject }, index) => {
    const emailIds = [emailId];
    const approved = { requestId: randomUUID(), archive: index !== 1, dispatch: index === 2 ? 'uncertain' : 'sent',
      covered: [{ conversationId, emailIds }], steps: ['Save the workshop booking.'],
      ...(index === 3 && { archiveIds: [] }) };
    return { conversationId, subject, emailIds, status: 'done', threadId: 'old-' + conversationId,
      startingIds: emailIds, approved, result: { status: 'done', markedDoneAt: 10,
        archiveState: ({ 4: 'unconfirmed', 5: 'confirmed', 6: 'partial', 7: 'already_moved' })[index] ?? 'not_run',
        sentence: 'Earlier result.' } };
  });
  if (priorCutover) {
    migrate();
    for (const evidence of old) history.preserve(id, { evidence, conversationId: evidence.conversationId });
  }
  const session = { version: priorCutover ? 9 : 7, id, mailbox: scope, folder: 'Screener', projectId: 'personal',
    inbox: false, topics: { topics: [], memberships: {}, related: [] },
    discovery: { before: date, total: 9, slots: rows.map(row => row.emailId) },
    cleanup: { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 },
    ...(priorCutover ? { retired: rows.map(row => row.emailId), conversations: [] }
      : { permanent: true, conversations: old }) };
  db.prepare('INSERT INTO iz_pipelines VALUES (?, ?, ?, ?)').run(id, scope.accountId, scope.mailboxId,
    JSON.stringify({ revision: 6, session }));
  const absent = rows.pop();
  f.h.inFolder.delete(absent.emailId);
  migrate();
  const events = () => history.read({ sessionId: id, limit: 100 }).events;
  assert.deepEqual(events().filter(event => event.evidence).map(event => event.evidence), old);
  await f.restart();
  const live = () => f.board(id).conversations;
  await f.until(() => live()[0]?.threadId);
  const [row] = live();
  assert.notEqual(row.conversationId, rows[0].conversationId);
  assert.notEqual(row.threadId, old[0].threadId);
  assert.deepEqual(row.completedWork, old[0].approved.steps);
  assert.deepEqual(row.covered, old[0].approved.covered);
  assert.match(f.h.threads.get(row.threadId).prompt, /Never repeat completedWork/);
  const deck = f.manager.get(id);
  const args = [row.threadId, id, row.conversationId];
  await deck.searchMail(...args, { filter: { text: 'fixture' } });
  await deck.reviewOriginal(...args, rows[0].emailId);
  await deck.selectGroup(...args, { conversationIds: [], topic: syntheticTopic(row.subject, [rows[0].emailId]) });
  f.h.controls.readChecklist = () => [{ content: row.completedWork[0], status: 'pending' }];
  await assert.rejects(deck.ready(...args, { brief: 'Old work.' }), /completed work/);
  f.h.controls.readChecklist = () => [];
  const result = await deck.ready(...args, { brief: 'Only the archive remains.' });
  assert.deepEqual(result.checklist.map(todo => todo.content), ['Archive the reviewed email']);
  const [ready] = live();
  deck.later({ sessionId: id, conversationId: row.conversationId, revision: ready.revision });
  rows.push(absent);
  f.h.inFolder.add(absent.emailId);
  migrate();
  await f.restart();
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(61_000); await f.tick(); }
  assert.equal(live().length, 1);
  assert.equal(live()[0].later, true);
  assert.equal(live()[0].planId, ready.planId);
  assert.deepEqual(live()[0].archiveScope.map(mail => mail.id), [rows[0].emailId]);
  assert.equal(f.h.threads.size, 1);
  assert.deepEqual(screened, []);
  assert.deepEqual(f.h.reopened, []);
  assert.deepEqual(f.h.writes, []);
});

test('a new manual finish after verification failed leaves Done and its receipt intact and needs fresh approval', async t => {
  const rows = queueRows(1);
  let fail = true;
  const f = fixture(t, { screenerRows: rows, configureReview: h => ({ ...h.ports.review,
    archive: async (...args) => fail ? 'changed' : h.ports.review.archive(...args),
  }) });
  const id = (await f.manager.add(scope)).session.id;
  const review = mailboxReview(f, id);
  await review.prepare(1);
  const first = review.row(1);
  const { approved } = await review.approve(1);
  await f.until(() => review.row(1).markDoneKey);
  assert.equal(review.row(1).result.archiveState, 'not_run');
  const finish = { sessionId: id, conversationId: first.conversationId, resultKey: review.row(1).markDoneKey };
  const deck = f.manager.get(id);
  await deck.markDone(finish);
  await deck.markDone(finish);
  fail = false;
  await f.restart();
  const board = () => f.board(id);
  await f.until(() => board().conversations[1]?.threadId);
  const [saved, next] = board().conversations;
  assert.equal(saved.status, 'done');
  assert.equal(board().doneCount, 1);
  const current = f.manager.get(id);
  assert.deepEqual((await current.approve({ sessionId: id, conversationId: first.conversationId,
    requestId: approved.requestId, archive: true, fingerprint: approved.fingerprint })).approved, approved);
  const args = [next.threadId, id, next.conversationId];
  await current.searchMail(...args, { filter: { text: 'fixture' } });
  await current.reviewOriginal(...args, rows[0].emailId);
  await current.selectGroup(...args, { conversationIds: [], topic: syntheticTopic(next.subject, [rows[0].emailId]) });
  await current.ready(...args, { brief: 'Archive this email.' });
  f.h.threads.get(next.threadId).busy = false;
  const ready = board().conversations[1];
  assert.notEqual(ready.planId, first.planId);
  assert.notEqual(ready.card.plan.fingerprints.archive, approved.fingerprint);
  await assert.rejects(current.approve({ sessionId: id, conversationId: next.conversationId, requestId: randomUUID(),
    archive: true, fingerprint: approved.fingerprint }), /plan changed/);
  for (let i = 0; i < 4; i++) await f.tick();
  assert.equal(board().conversations.length, 2);
  assert.deepEqual(f.h.writes, []);
  await current.approve({ sessionId: id, conversationId: next.conversationId, requestId: randomUUID(),
    archive: true, fingerprint: ready.card.plan.fingerprints.archive }, next.threadId);
  await f.until(() => board().doneCount === 2);
  for (let i = 0; i < 4; i++) await f.tick();
  assert.equal(board().conversations.length, 2);
  assert.deepEqual(f.h.writes, ['Mqueue1']);
});

test('a fresh review follows the exact remaining membership of a Plan across Mailboxes', async t => {
  const primary = { emailId: 'Mbooking', conversationId: 'Tbooking', subject: 'Venue booking W7' };
  const secondary = { emailId: 'Mlayout', conversationId: 'Tlayout', subject: 'Layout for W7' };
  const f = alignedVenue(t, { screenerRows: [primary], inboxRows: [secondary], independentThreads: true });
  const first = (await f.manager.add(scope)).session.id;
  const second = (await f.manager.add(inbox)).session.id;
  const claim = await f.ready(first, primary.conversationId, idea(layout, [primary.emailId]));
  const topicId = claim.discovery.topics[0].id;
  const both = { ...idea(layout, [primary.emailId, secondary.emailId]), topicId };
  await f.ready(second, secondary.conversationId, both);
  await f.ready(first, primary.conversationId, both);
  f.h.controls.verificationFailed = true;
  const { approved } = await f.approve(first, layout);
  assert.equal(approved.removals.length, 2);
  await f.until(() => f.row(first, layout).markDoneKey);
  const failed = f.row(first, layout);
  f.inventories.set(scope.mailboxId, []);
  f.h.inFolder.delete(primary.emailId);
  await f.manager.get(first).markDone({ sessionId: first, conversationId: failed.conversationId, resultKey: failed.markDoneKey });
  await f.restart();
  await f.until(() => f.board(second).conversations[0]?.threadId);
  for (let i = 0; i < 5; i++) await f.tick();
  const [next] = f.board(second).conversations;
  assert.equal(f.board(first).conversations.length, 1);
  assert.equal(f.board(first).doneCount, 1);
  assert.equal(f.board(second).conversations.length, 1);
  assert.deepEqual(next.covered, [{ conversationId: secondary.conversationId, emailIds: [secondary.emailId] }]);
  assert.deepEqual(f.h.writes, []);
});

test('only the approved subset can return and peers keep their holds during repeated scans', () => {
  const inventory = queueRows(1);
  const { conversationId, emailId } = inventory[0];
  const emailIds = [emailId, 'Mheld'];
  const session = { mailbox: scope, conversations: [], topics: { memberships: {} },
    discovery: { before: date, slots: [] } };
  const row = { conversationId, emailIds, status: 'done', result: { markedDoneAt: 10, archiveState: 'not_run' },
    approved: { archive: true, dispatch: 'sent', steps: [], covered: [{ conversationId, emailIds }], archiveIds: [emailId] } };
  for (const patch of [{ archivePending: {} }, { topicDispute: true }, { ownerAction: {} },
    { result: { archiveState: 'not_run' } }, { todos: [{ status: 'pending' }] }])
    assert.deepEqual(archiveReviews(session, { ...row, ...patch }), []);
  session.archiveReviews = archiveReviews(session, row);
  assert.deepEqual(session.archiveReviews[0].emailIds, [emailId]);
  for (const work of [{ status: 'ready', later: true }, { status: 'applying', archivePending: {} },
    { status: 'needs_you', result: { archiveState: 'unconfirmed' } }]) {
    const peer = { conversations: [{ conversationId, emailIds, ...work }] };
    const before = structuredClone(peer);
    returnRemainingMail(session, inventory, [peer]);
    assert.deepEqual(peer, before);
    assert.equal(session.conversations.length, 0);
  }
  returnRemainingMail(session, inventory, []);
  returnRemainingMail(session, inventory, []);
  assert.equal(session.conversations.length, 1);
  assert.deepEqual(session.conversations[0].emailIds, [emailId]);
});
