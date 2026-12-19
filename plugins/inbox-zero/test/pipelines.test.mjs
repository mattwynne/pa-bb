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
function fixture(t, { legacy, screenerRows = emails.slice(0, 3), cleanup, discoveryInterval = 0, independentThreads, inventory, inboxRows = emails.slice(3), configureReview } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE decision_deck_v1 (id INTEGER PRIMARY KEY, body TEXT NOT NULL); ${pipelineMigration}`);
  if (legacy) db.prepare('INSERT INTO decision_deck_v1 VALUES (1, ?)').run(JSON.stringify(legacy));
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

const layout = 'Conference layout';
const renewal = 'Venue membership renewal';
const sharedId = 'Mvenue';
const venueId = 'Tvenue';
const annexId = 'Tannex';
const annexEmail = 'Mannex';
const idea = (title, evidenceIds, conversationIds) => ({
  title, question: 'Decide ' + title, reason: 'A verified venue message raises this decision.',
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
    inventory: async () => inventory,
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
          const result = await review.archive(source, mailbox, signal);
          return h.controls.lost === source.emailId ? 'uncertain' : result;
        },
      };
    },
  });
  const hThreadBusy = threadId => f.h.threads.get(threadId)?.busy;
  const row = (id, title) => f.board(id).conversations.find(row => row.question === 'Decide ' + title);
  async function ready(sessionId, rowId, topic, extra = {}) {
    const deck = f.manager.get(sessionId);
    await f.until(() => f.board(sessionId).conversations.some(row =>
      row.conversationId === rowId && row.threadId && hThreadBusy(row.threadId)));
    const { threadId } = f.board(sessionId).conversations.find(row => row.conversationId === rowId);
    await deck.searchMail(threadId, sessionId, rowId, { filter: { text: 'fixture' } });
    for (const emailId of new Set([...topic.evidenceIds, ...extra.independent?.flatMap(item => item.evidenceIds) ?? []]))
      await deck.reviewOriginal(threadId, sessionId, rowId, emailId);
    const result = await deck.selectGroup(threadId, sessionId, rowId, { conversationIds: [], topic, ...extra });
    for (const member of result.covered) for (const emailId of member.emailIds)
      await deck.reviewOriginal(threadId, sessionId, rowId, emailId);
    await deck.ready(threadId, sessionId, rowId, { brief: 'Venue update.', archive: true });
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
    return summary.total - summary.counts.done;
  };
  assert.equal(remaining(), first === layout ? 1 : 2);
  await f.restart();
  assert.equal(f.row(id, second).later, true);
  assert.deepEqual(f.board(id).reviewProgress, { total: 2, approved: 1, newReady: 0 });
  assert.equal((await f.manager.get(id).resume(scopeFor)).outcome, 'current');
  assert.ok(f.row(id, second).archiveScope.some(row => row.id === sharedId));
  assert.equal(remaining(), first === layout ? 1 : 2);
  await f.approve(id, second);
  await f.until(() => f.row(id, second).status === 'done');
  assert.equal(f.h.writes.filter(id => id === sharedId).length, 1);
  assert.equal(f.board(id).reviewProgress.approved, 2);
  assert.equal(remaining(), 0);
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
  f.h.controls.lost = sharedId;
  await f.approve(id, renewal);
  await f.until(() => f.row(id, renewal).status === 'needs_you');
  await f.restart();
  assert.equal(f.row(id, renewal).archiveUncertain, true);
  await f.manager.get(id).reconcileArchive({ sessionId: id, conversationId: last.conversationId });
  await f.until(() => f.row(id, renewal).status === 'done');
  assert.deepEqual(f.h.writes, [annexEmail, sharedId]);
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
  const follow = await f.ready(id, 'T2', { ...idea(title, ['M1', 'M2']), topicId, question: 'Which studio first?' });
  assert.equal(follow.discovery.topics[0].id, topicId);
  assert.equal(follow.discovery.earlier[0].outcome, 'Archived the email.');
  const board = f.board(id);
  const topic = board.topicCatalog[0];
  const next = board.conversations.find(row => row.conversationId === 'T2');
  assert.deepEqual(next.archiveScope.map(row => row.id), ['M2']);
  await f.manager.get(id).changeAssociation({ sessionId: id, topicId, revision: topic.revision, target: null });
  await f.restart();
  assert.equal(f.board(id).topicCatalog[0].associationState, 'removed');
  assert.equal(f.board(id).topicCatalog[0].association, undefined);
  const membership = f.board(id).conversations.find(row => row.conversationId === 'T2').topicMemberships[0];
  f.manager.get(id).correctTopics({ sessionId: id, conversationId: membership.conversationId, revision: membership.revision,
    topicIds: [], newTitle: 'Separate maintenance programme' });
  await f.restart();
  assert.equal(f.board(id).conversations.find(row => row.conversationId === 'T2').topics[0].title, 'Separate maintenance programme');
  assert.equal(f.board(id).topicCatalog.find(topic => topic.id === topicId).associationState, 'removed');
});

test('downgrade pauses Topic discovery and forbids an older build from running scoped checkpoints', async t => {
  const f = alignedVenue(t);
  const id = (await f.manager.add(scope)).session.id;
  await f.prepare(id);
  const renewalPlan = f.row(id, renewal);
  f.manager.get(id).later({ sessionId: id, conversationId: renewalPlan.conversationId, revision: renewalPlan.revision });
  f.h.threads.get(f.row(id, layout).threadId).busy = true;
  const { approved } = await f.approve(id, layout);
  const { session } = JSON.parse(f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(id).body);
  assert.equal(session.permanent, undefined, 'old runtime does not start continuous discovery');
  assert.equal(session.conversations.find(row => row.planId === renewalPlan.planId).status, 'blocked');
  assert.equal(session.conversations.find(row => row.approved?.requestId === approved.requestId).status, 'blocked');
  assert.deepEqual(session.receipts[approved.requestId].approval.archiveIds, [annexEmail]);
  await f.restart();
  assert.equal(f.row(id, layout).status, 'applying');
  assert.equal(f.row(id, renewal).later, true);
  assert.deepEqual(f.h.writes, []);
});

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
