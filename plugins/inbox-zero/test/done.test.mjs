import assert from 'node:assert/strict';
import test from 'node:test';
import { deckRpc } from '../deck-contract.ts';
import { archiveWhenIdle } from '../thread-archive.ts';
import { DatabaseSync } from 'node:sqlite';
import { exampleMatch, storedPlanExamples } from '../coaching-evidence.ts';
import { pipelineMigration } from '../pipelines.ts';
import { planFixture } from './plan-fixture.mjs';
import { people, registeredPlugin, topicFixture } from './topic-fixture.mjs';

// Fictional mail only. The Topic, sender and steps are synthetic.
const title = 'Paper Kite Arts access standards';
const steps = ['Add “Review the access standards” to the Paper Kite Arts project.'];
const approvedPrompt = text => text.includes('Approved plan (data)');

function fixture(t, options = {}) {
  const f = planFixture({ title, ...options });
  t.after(() => f.deck.dispose());
  const sessionId = () => f.view().id;
  const done = (input = {}) => deckRpc.deckDone.output.parse(f.deck.done({ sessionId: sessionId(), ...input }));
  const entry = () => done().entries[0];
  // Approve the Plan and let its thread finish every step, so Inbox Zero verifies the steps and the archive.
  async function finish() {
    await f.prepare();
    await f.ready(steps);
    await f.deck.approve(f.decision());
    await f.until(() => f.sends.some(approvedPrompt));
    f.steps(steps, 'completed');
    f.host.busy = false;
  }
  // Move the deck's clock past its Thread retry delays.
  const clock = { offset: 0 };
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  function advance(ms) {
    clock.offset += ms;
    Date.now = () => realNow() + clock.offset;
  }
  const settle = async (count = 8) => { for (let i = 0; i < count; i++) await f.tick(); };
  return Object.assign(f, { sessionId, done, entry, finish, advance, settle });
}

const exampleWording = 'Suggest archiving routine notices when the provider confirms the expected activity. Flag warnings and requests for action.';
async function approvalWithLesson(f, archive = true) {
  const decision = f.decision(archive);
  const { revision } = f.email().lesson;
  await f.deck.changeLesson({ ...decision, revision, change: { action: 'propose', text: exampleWording } });
  return { ...decision, lesson: { id: f.email().lesson.revision, text: exampleWording } };
}

test('a checked archive-only Approval survives Done, restart and receipt replay and ranks above newer unrelated examples', async t => {
  const title = 'Successful sign-in to Paper Kite';
  const f = fixture(t, { title, learningScope: () => 'private-mailbox' });
  await f.prepare();
  await f.ready([], { brief: 'Paper Kite confirmed an expected successful sign-in. No action is needed.' });
  assert.equal(f.view().learningAvailable, true);
  const approval = await approvalWithLesson(f);
  assert.equal((await f.deck.approve(approval)).learning, 'requested');
  assert.equal(f.store.read().session.receipts[approval.requestId].example, undefined);
  await f.until(() => f.sends.some(approvedPrompt));
  f.host.busy = false;
  await f.until(() => f.entry()?.thread === 'archived');
  await f.restart();
  assert.equal((await f.deck.approve(approval)).learning, 'saved');
  await assert.rejects(f.deck.approve({ ...approval, lesson: undefined }), /plan changed/);
  assert.deepEqual(f.writes, ['Mvenue']);
  assert.equal(f.sends.filter(approvedPrompt).length, 1);
  const state = f.store.read();
  const example = state.session.receipts[approval.requestId].example;
  assert.equal(example.heading, f.entry().heading);
  assert.ok(example.match.contextTerms.includes('successful'));
  assert.equal(example.archiveOnly, true);
  assert.equal(example.archivedEmails, 1);
  assert.equal(example.stepCount, 0);
  assert.match(example.brief, /expected successful sign-in/);

  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(pipelineMigration);
  for (let index = 1; index <= 6; index++) {
    state.session.receipts['unrelated-' + index] = {
      approval: { learning: { scope: 'private-mailbox' } },
      example: { ...example, preference: undefined, id: 'unrelated-' + index, thread: 'thr_unrelated', at: example.at + index,
        match: exampleMatch([{ subject: 'School concert' }]) },
    };
  }
  const legacy = state.session.receipts['unrelated-6'].example;
  legacy.question = 'Which concert date works?';
  delete legacy.heading;
  db.prepare('INSERT INTO iz_pipelines VALUES (?, ?, ?, ?)').run(f.sessionId(), 'account', 'inbox', JSON.stringify(state));
  const read = storedPlanExamples(db);
  assert.equal(read(f.sessionId(), 'private-mailbox').length, 5);
  assert.equal(read(f.sessionId(), 'private-mailbox')[0].heading, legacy.question);
  assert.ok(!read(f.sessionId(), 'private-mailbox').some(item => item.id === approval.requestId));
  const incoming = { thread: 'thr_later', originals: [{ subject: 'Paper Kite sign-in receipt' }] };
  assert.deepEqual(read(f.sessionId(), 'private-mailbox', incoming).map(item => item.id), [approval.requestId]);
  assert.deepEqual(read(f.sessionId(), 'another-mailbox', incoming), []);
  assert.deepEqual(read(f.sessionId(), 'private-mailbox', { ...incoming, planId: example.planId }), []);
  assert.deepEqual(read(f.sessionId(), 'private-mailbox', { ...incoming, thread: f.threadId }).map(item => item.id), [approval.requestId]);
  assert.deepEqual(read(f.sessionId(), 'private-mailbox', {
    thread: 'thr_later', originals: [{ subject: 'A new library reservation' }],
  }), []);
});

test('Later and edited Plans require a fresh explicit choice and unavailable coaching leaves the Approval usable', async t => {
  let enabled = true;
  const f = fixture(t, { learningScope: () => enabled ? 'private-mailbox' : undefined });
  await f.prepare();
  await f.ready(steps);
  const prior = await approvalWithLesson(f);
  await f.deck.later({ ...prior, revision: f.email().revision });
  await assert.rejects(f.deck.approve(prior), /plan changed/);
  await f.deck.resume({ ...prior, revision: f.email().revision });
  const replacement = 'Save the revised accessibility checklist.';
  await f.deck.revise({ ...prior, change: { action: 'edit', index: 0, text: replacement } });
  await assert.rejects(f.deck.approve(prior), /plan changed/);
  const stale = await approvalWithLesson(f);
  enabled = false;
  await assert.rejects(f.deck.approve(stale), /plan changed/i);
  const approval = f.decision();
  assert.equal((await f.deck.approve(approval)).learning, undefined);
  await f.until(() => f.sends.some(approvedPrompt));
  f.steps([replacement], 'completed');
  f.host.busy = false;
  await f.until(() => f.entry()?.thread === 'archived');
  assert.equal(f.store.read().session.receipts[approval.requestId].example, undefined);
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('a verified edited treatment can teach with a held email while a failed archive cannot', async t => {
  const held = fixture(t, { learningScope: () => 'private-mailbox', otherPlans: () => ['Tother'] });
  await held.prepare();
  await held.ready(steps);
  const replacement = 'Save the verified checklist for Paper Kite Arts.';
  await held.deck.revise({ ...held.decision(false), change: { action: 'edit', index: 0, text: replacement } });
  const checked = await approvalWithLesson(held, false);
  await held.deck.approve(checked);
  await held.until(() => held.sends.some(approvedPrompt));
  held.steps([replacement], 'completed');
  held.host.busy = false;
  await held.until(() => held.entry());
  const example = held.store.read().session.receipts[checked.requestId].example;
  assert.deepEqual(example.steps, [replacement]);
  assert.equal(example.heldEmails, 1);
  assert.equal(example.archivedEmails, 0);
  assert.deepEqual(held.writes, []);

  const failed = fixture(t, { learningScope: () => 'private-mailbox' });
  await failed.prepare();
  await failed.ready([]);
  failed.control.archive = 'uncertain';
  const approval = await approvalWithLesson(failed);
  await failed.deck.approve(approval);
  await failed.until(() => failed.sends.some(approvedPrompt));
  failed.host.busy = false;
  await failed.until(() => failed.email().status === 'needs_you');
  assert.equal(failed.store.read().session.receipts[approval.requestId].example, undefined);
});

test('pausing coaching before a checked Plan finishes prevents capture', async t => {
  let enabled = true;
  const f = fixture(t, { learningScope: () => enabled ? 'private-mailbox' : undefined });
  await f.prepare();
  await f.ready([]);
  const approval = await approvalWithLesson(f);
  await f.deck.approve(approval);
  await f.until(() => f.sends.some(approvedPrompt));
  enabled = false;
  f.host.busy = false;
  await f.until(() => f.entry()?.thread === 'archived');
  enabled = true;
  await f.deck.approve(approval);
  assert.equal(f.store.read().session.receipts[approval.requestId].example, undefined);
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('a newly released archive needs a fresh choice and teaches with the earlier work in context', async t => {
  let held = true;
  const f = fixture(t, { learningScope: () => 'private-mailbox', otherPlans: () => held ? ['Tother'] : [] });
  await f.prepare();
  await f.ready(steps);
  const original = await approvalWithLesson(f, false);
  await f.deck.approve(original);
  await f.until(() => f.sends.some(approvedPrompt));
  f.steps(steps, 'completed');
  held = false;
  f.host.busy = false;
  await f.until(() => f.email()?.status === 'ready');
  assert.equal(f.store.read().session.receipts[original.requestId].example, undefined);
  assert.deepEqual(f.writes, []);
  const archive = await approvalWithLesson(f);
  await f.deck.approve(archive);
  await f.until(() => f.entry()?.thread === 'archived');
  const example = f.store.read().session.receipts[archive.requestId].example;
  assert.deepEqual(example.completedEarlier, steps);
  assert.equal(example.archiveOnly, false);
  assert.equal(example.archivedEmails, 1);
  assert.equal(f.sends.filter(approvedPrompt).length, 1);
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('P1 finishes itself into Done, its idle Thread is archived, and Reopen repeats nothing', async t => {
  let savedWithResult, approvalAtFinish;
  const f = fixture(t, { history: { record(before, after) {
    const row = after?.conversations[0];
    if (before?.conversations[0]?.status !== 'done' && row?.status === 'done') {
      savedWithResult = after.done?.find(entry => entry.id === row.doneId);
      approvalAtFinish = row.approved;
    }
  } } });
  await f.finish();
  await f.until(() => f.email().status === 'done');
  const row = f.email();
  // No owner click between the verified finish and Done.
  assert.equal(row.lane, null);
  assert.equal(row.attention, undefined);
  assert.equal(row.markDoneKey, undefined);
  assert.deepEqual(f.view().conversations.filter(item => item.lane), []);
  assert.equal(f.view().attentionCount, 0);
  assert.equal(f.view().doneCount, 1);
  assert.equal(row.result.archiveState, 'confirmed');
  assert.deepEqual(f.writes, ['Mvenue']);

  const first = f.entry();
  assert.equal(first.id, savedWithResult?.id, 'the result and its Done snapshot have the same save');
  assert.notStrictEqual(savedWithResult.plan.steps, approvalAtFinish.steps);
  assert.notStrictEqual(savedWithResult.plan.archiveIds, approvalAtFinish.archiveIds);
  assert.notStrictEqual(savedWithResult.plan.removals[0].mailboxIds, approvalAtFinish.removals[0].mailboxIds);
  assert.deepEqual(first.plan.removals, approvalAtFinish.removals);
  assert.equal(first.kind, 'plan');
  assert.equal(first.topic, title);
  assert.equal(first.heading, `What should we do about ${title}?`);
  assert.equal(first.outcome, 'Archived the email.');
  assert.equal(first.threadId, f.threadId);
  assert.ok(first.finishedAt > 0 && first.finishedAt <= Date.now());
  assert.match(first.emails[0].url, /^https:\/\/app\.fastmail\.com\/mail\//);
  await f.until(() => f.entry().thread === 'archived');
  assert.deepEqual(f.threadArchives, [f.threadId]);

  // Search by Topic title, Plan heading or subject, case-insensitively.
  assert.equal(f.done({ query: 'paper kite' }).total, 1);
  assert.equal(f.done({ query: 'what should we do' }).total, 1);
  assert.deepEqual(f.done({ query: 'Unrelated festival' }), { entries: [], total: 0, nextBefore: null });

  const sends = f.sends.length;
  // Preparation and approval delivery already reopened the Thread; count only Reopen's request.
  const reopens = f.reopens.length;
  const reopened = await f.deck.reopen({ sessionId: f.sessionId(), doneId: first.id });
  assert.equal(reopened.outcome, 'opened');
  assert.equal(reopened.threadId, f.threadId);
  assert.deepEqual(f.reopens.slice(reopens), [f.threadId]);
  assert.equal(f.entry().thread, 'reopened');
  assert.ok(f.entry().reopenedAt > 0);
  f.advance(10 * 60_000);
  await f.settle();
  // Reopening never repeats an effect, approves again or archives the Thread again, even after a restart.
  await f.restart();
  f.advance(10 * 60_000);
  await f.settle();
  assert.equal(f.entry().thread, 'reopened');
  assert.deepEqual(f.threadArchives, [f.threadId]);
  assert.deepEqual(f.writes, ['Mvenue']);
  assert.equal(f.sends.length, sends);
  assert.equal(f.view().doneCount, 1);
  assert.equal(f.email().status, 'done');
});

test('P2 with an uncertain archive stays in Needs you and keeps its Thread', async t => {
  const f = fixture(t);
  f.control.archive = 'uncertain';
  await f.finish();
  await f.until(() => f.email().status === 'needs_you');
  await f.settle();
  assert.ok(f.email().attention);
  assert.equal(f.email().lane, 'applying');
  assert.equal(f.view().doneCount, 0);
  assert.deepEqual(f.threadArchives, []);
});

test('a busy Thread is archived only after BB reports it exactly idle', async t => {
  const f = fixture(t);
  f.control.threadArchive = 'busy';
  await f.finish();
  await f.until(() => f.threadArchives.length === 1);
  assert.equal(f.entry().thread, 'waiting');
  // The deck checks BB itself before asking: a busy Thread is not asked again.
  f.control.threadArchive = 'archived';
  f.host.busy = true;
  f.advance(31_000);
  await f.settle();
  assert.deepEqual(f.threadArchives, [f.threadId]);
  assert.equal(f.entry().thread, 'waiting');
  f.host.busy = false;
  f.host.interaction = true;
  f.advance(31_000);
  await f.settle();
  assert.equal(f.threadArchives.length, 1, 'a pending interaction keeps the Thread open');
  f.host.interaction = false;
  f.host.pending = ['queued'];
  f.advance(31_000);
  await f.settle();
  assert.equal(f.threadArchives.length, 1, 'queued work keeps the Thread open');
  f.host.pending = [];
  f.advance(31_000);
  await f.until(() => f.entry().thread === 'archived');
  assert.equal(f.threadArchives.length, 2);
});

test('an unconfirmed Thread archive stays visible and is never tried again, across restart', async t => {
  const f = fixture(t);
  f.control.threadArchive = 'unconfirmed';
  await f.finish();
  await f.until(() => f.entry()?.thread === 'unconfirmed');
  assert.ok(f.logs.some(line => line.includes('stage=done_thread_archive reason=unconfirmed')));
  await f.restart();
  f.advance(10 * 60_000);
  await f.settle();
  assert.equal(f.entry().thread, 'unconfirmed');
  assert.deepEqual(f.threadArchives, [f.threadId]);
  assert.equal(f.host.archived, undefined);
  // The owner can still reopen it.
  assert.equal((await f.deck.reopen({ sessionId: f.sessionId(), doneId: f.entry().id })).outcome, 'opened');
});

test('an archive interrupted by a restart is read back once, never dispatched again', async t => {
  for (const archived of [true, false]) {
    const f = fixture(t);
    f.control.threadArchive = 'busy';
    await f.finish();
    await f.until(() => f.threadArchives.length === 1);
    await f.deck.dispose();
    const state = f.store.read();
    state.session.done[0].thread = 'checking';
    state.revision++;
    f.store.save(state);
    if (archived) f.host.archived = true;
    await f.restart();
    await f.until(() => f.entry().thread !== 'checking');
    assert.equal(f.entry().thread, archived ? 'archived' : 'unconfirmed');
    assert.equal(f.threadArchives.length, 1);
  }
});

async function waitingDone(t) {
  const f = fixture(t);
  f.control.threadArchive = 'busy';
  await f.finish();
  await f.until(() => f.threadArchives.length === 1);
  await f.restart();
  return f;
}

for (const checklist of [false, true]) test(`shutdown during a Done Thread state read preserves the pending ${checklist ? 'Checklist' : 'archive'}`, async t => {
  const f = await waitingDone(t);
  const state = f.store.read();
  if (checklist) {
    const row = state.session.conversations[0];
    row.approved.archiveTodo = { content: 'Archive the email.', status: 'pending' };
    row.finishChecklist = true;
    f.store.save(state);
  }
  const sends = f.sends.length;
  const readState = f.ports.state;
  const pending = Promise.withResolvers();
  let reads = 0;
  f.ports.state = async id => {
    reads++;
    await pending.promise;
    return readState(id);
  };
  await f.tick();
  const stopping = f.deck.dispose();
  pending.resolve();
  await stopping;
  assert.equal(reads, 1);
  assert.equal(f.entry().thread, 'waiting');
  assert.equal(f.sends.length, sends);
  assert.deepEqual(f.threadArchives, [f.threadId]);
  if (checklist) assert.equal(f.store.read().session.conversations[0].finishChecklist, true);

  f.ports.state = readState;
  f.control.threadArchive = 'archived';
  await f.restart();
  if (checklist) {
    await f.until(() => f.sends.length === sends + 1);
    assert.equal(f.store.read().session.conversations[0].finishChecklist, undefined);
    f.host.busy = false;
    f.advance(11_000);
  }
  await f.until(() => f.entry().thread === 'archived');
  assert.equal(f.sends.length, sends + Number(checklist));
  assert.deepEqual(f.threadArchives, [f.threadId, f.threadId]);
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('a failed Done archive readback logs a bounded diagnostic and only retries the read', async t => {
  const f = await waitingDone(t);
  const state = f.store.read();
  state.session.done[0].thread = 'checking';
  f.store.save(state);
  const readState = f.ports.state;
  let reads = 0;
  f.ports.state = async () => {
    reads++;
    throw new Error('SYNTHETIC_ARCHIVE_SECRET', { cause: { private: 'SYNTHETIC_PRIVATE_THREAD' } });
  };
  await f.settle();
  assert.equal(reads, 1);
  assert.equal(f.entry().thread, 'checking');
  assert.equal(f.logs.filter(line => line.includes('stage=done_thread_archive reason=unavailable')).length, 1);
  assert.ok(f.logs.every(line => !line.includes('SYNTHETIC_')));

  f.ports.state = readState;
  f.host.archived = true;
  f.advance(61_000);
  await f.until(() => f.entry().thread === 'archived');
  assert.deepEqual(f.threadArchives, [f.threadId]);
});

test('a Done Thread stays open while another outstanding Plan uses it, and Done keeps its exact Thread', async t => {
  const f = fixture(t);
  f.control.threadArchive = 'busy';
  await f.finish();
  await f.until(() => f.threadArchives.length === 1);
  const first = f.entry();
  // Another outstanding Plan shares the Thread.
  const state = f.store.read();
  state.session.conversations.push({ conversationId: 'Tshared', subject: 'Paper Kite Arts follow-up', emailIds: ['Mshared'],
    startingIds: ['Mshared'], status: 'blocked', detail: 'Synthetic stop.', threadId: f.threadId });
  state.revision++;
  f.store.save(state);
  f.control.threadArchive = 'archived';
  f.advance(31_000);
  await f.settle();
  assert.equal(f.threadArchives.length, 1);
  assert.equal(f.entry().thread, 'waiting');
  // Discovery later retires the finished row; the Done entry still names the same Thread.
  const retired = f.store.read();
  // As discovery does when new mail arrives: keep the finished email out of the next Plan.
  retired.session.retired = [...(retired.session.retired ?? []), 'Mvenue'];
  retired.session.conversations = retired.session.conversations.filter(row => row.conversationId !== f.conversationId);
  retired.revision++;
  f.store.save(retired);
  assert.equal(f.entry().id, first.id);
  assert.equal(f.entry().threadId, f.threadId);
  // Once the other Plan is no longer outstanding, the idle Thread is archived.
  const moved = f.store.read();
  moved.session.conversations.find(row => row.conversationId === 'Tshared').status = 'moved';
  moved.revision++;
  f.store.save(moved);
  f.advance(31_000);
  await f.until(() => f.entry().thread === 'archived');
  assert.equal(f.threadArchives.length, 2);
});

test('a Reopen BB cannot confirm is reported honestly and still stops archiving', async t => {
  const f = fixture(t);
  f.control.threadArchive = 'busy';
  await f.finish();
  await f.until(() => f.threadArchives.length === 1);
  f.control.reopen = false;
  const result = await f.deck.reopen({ sessionId: f.sessionId(), doneId: f.entry().id });
  assert.equal(result.outcome, 'unconfirmed');
  assert.equal(result.threadId, undefined);
  assert.equal(f.entry().thread, 'reopen_unconfirmed');
  f.control.threadArchive = 'archived';
  f.advance(31_000);
  await f.settle();
  assert.equal(f.threadArchives.length, 1);
  // A Reopen interrupted by a restart is reported as unconfirmed, not as reopened.
  await f.deck.dispose();
  const state = f.store.read();
  state.session.done[0].thread = 'reopening';
  state.revision++;
  f.store.save(state);
  await f.restart();
  await f.until(() => f.entry().thread === 'reopen_unconfirmed');
  assert.equal(f.threadArchives.length, 1);
  f.control.reopen = true;
  assert.equal((await f.deck.reopen({ sessionId: f.sessionId(), doneId: f.entry().id })).outcome, 'opened');
  assert.equal(f.entry().thread, 'reopened');
});

test('the BB Thread metadata resolves new work before the earlier moved notice, including after restart', async t => {
  const f = topicFixture();
  t.after(() => f.deck.dispose());
  const conversationId = 'Tvenue';
  const first = { id: 'Mfirst', thread: conversationId, subject: 'Spring workshop venue', from: people.dana };
  f.world.add(first);
  await f.start();
  await f.prepare(conversationId);
  const threadId = f.row(conversationId).threadId;
  const sessionId = f.view().id;
  f.world.move(first.id, 'screener', 'archive');
  await f.deck.open({ sessionId, conversationId, revision: f.row(conversationId).revision });
  assert.equal(f.row(conversationId).result.archiveState, 'already_moved');
  const moved = await registeredPlugin(f);
  try {
    const notice = deckRpc.deckThreadReview.output.parse(await moved.rpc('deckThreadReview', { threadId }));
    assert.equal(notice.conversationId, conversationId);
    assert.equal(notice.row.result.archiveState, 'already_moved');
  } finally { await moved.dispose(); }

  f.world.add({ ...first, id: 'Mfollowup' });
  await f.until(() => f.view().conversations.some(row => row.conversationId !== conversationId && row.threadId === threadId));
  const followup = f.view().conversations.find(row => row.conversationId !== conversationId);
  await f.prepare(followup.conversationId);
  assert.equal(f.saved(followup.conversationId).threadBinding, conversationId);
  assert.equal(f.threads.size, 1);
  await f.deck.dispose();

  const plugin = await registeredPlugin(f);
  t.after(() => plugin.dispose());
  for (let i = 0; i < 2; i++) {
    const result = deckRpc.deckThreadReview.output.parse(await plugin.rpc('deckThreadReview', { threadId }));
    assert.equal(result.conversationId, followup.conversationId);
    assert.equal(result.row.status, 'ready');
    assert.equal(result.row.mail.message.id, 'Mfollowup');
    if (i === 0) await plugin.restart();
  }
  assert.deepEqual(f.world.writes, []);
});

async function reuseFinishedThread(f, covered = false) {
  await f.finish();
  await f.until(() => f.entry()?.thread === 'archived');
  const entry = f.entry();
  delete f.host.archived; // New work reused the original BB Thread.
  const state = f.store.read();
  state.session.conversations.push({
    conversationId: 'Tfollowup', subject: 'Later workshop mail', emailIds: covered ? ['Mfollowup'] : [],
    threadId: f.threadId, threadBinding: f.conversationId, archiveThread: true,
    ...(covered ? { status: 'preparing', coveredBy: f.conversationId } : { status: 'moved', startingIds: ['Mfollowup'] }),
  });
  state.revision++;
  f.store.save(state);
  return entry.id;
}

for (const covered of [false, true]) test(`Reopen waits for an in-flight ${covered ? 'covered' : 'moved'} row archive on the same BB Thread`, async t => {
  const f = fixture(t);
  const doneId = await reuseFinishedThread(f, covered);
  const dispatched = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.control.threadArchive = async () => { dispatched.resolve(); await release.promise; return 'archived'; };
  const archive = f.tick();
  await Promise.race([dispatched.promise, archive.then(() => assert.fail('Expected an archive dispatch'))]);
  const reopens = f.reopens.length;
  const reopening = f.deck.reopen({ sessionId: f.sessionId(), doneId });
  let overlapped, savedIntent;
  try {
    await new Promise(setImmediate);
    overlapped = f.reopens.length - reopens;
    const { conversations, done } = f.store.read().session;
    savedIntent = [conversations[1].chatArchive, done.find(entry => entry.id === doneId).thread];
  } finally { release.resolve(); }
  await archive;
  assert.equal((await reopening).outcome, 'opened');
  assert.equal(overlapped, 0);
  assert.deepEqual(savedIntent, ['checking', 'reopening']);
  assert.equal(f.host.archived, undefined);
  await f.restart();
  f.advance(10 * 60_000);
  await f.settle();
  assert.deepEqual(f.threadArchives, [f.threadId, f.threadId]);
  assert.deepEqual(f.reopens.slice(reopens), [f.threadId]);
  assert.equal(f.entry().thread, 'reopened');
  assert.equal(f.host.archived, undefined);
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('a moved row archive that was busy does not dispatch again after Reopen and restart', async t => {
  const f = fixture(t);
  const doneId = await reuseFinishedThread(f);
  f.control.threadArchive = 'busy';
  await f.tick();
  assert.equal(f.store.read().session.conversations[1].chatArchive, 'busy');
  const reopens = f.reopens.length;
  assert.equal((await f.deck.reopen({ sessionId: f.sessionId(), doneId })).outcome, 'opened');
  f.control.threadArchive = 'archived';
  await f.restart();
  await f.settle();
  assert.deepEqual(f.threadArchives, [f.threadId, f.threadId]);
  assert.deepEqual(f.reopens.slice(reopens), [f.threadId]);
  assert.equal(f.entry().thread, 'reopened');
  assert.equal(f.host.archived, undefined);
});

for (const outcome of ['dependent', 'unconfirmed']) test(`a moved row archive marked ${outcome} only reads back after restart`, async t => {
  const f = fixture(t);
  await reuseFinishedThread(f);
  const secret = 'synthetic-thread-archive-credential';
  f.control.threadArchive = outcome === 'dependent' ? outcome : () => { throw new Error(secret); };
  await f.tick();
  const archive = () => f.store.read().session.conversations[1].chatArchive;
  assert.equal(archive(), outcome);
  assert.ok(f.logs.some(line => line.includes(`stage=review_thread_archive reason=${outcome}`)));
  assert.ok(f.logs.every(line => !line.includes(secret)));
  f.control.threadArchive = 'archived';
  await f.restart();
  f.advance(10 * 60_000);
  await f.settle();
  assert.equal(archive(), outcome);
  f.host.archived = true; // BB later confirms the thread is archived.
  f.advance(30_000);
  await f.until(() => archive() === 'archived');
  assert.deepEqual(f.threadArchives, [f.threadId, f.threadId]);
});

test('a moved row interrupted after the archive checkpoint is read back on restart', async t => {
  const f = fixture(t);
  await reuseFinishedThread(f);
  const state = f.store.read();
  const moved = state.session.conversations[1];
  moved.chatArchive = 'checking';
  delete moved.archiveThread;
  f.store.save(state);
  await f.restart();
  await f.until(() => f.store.read().session.conversations[1].chatArchive === 'unconfirmed');
  assert.deepEqual(f.threadArchives, [f.threadId]);
});

test('Done entries sharing a Thread never archive it after a Reopen, and archive and Reopen never overlap', async t => {
  const f = fixture(t);
  await f.finish();
  await f.until(() => f.done().entries[0]?.thread === 'archived');
  const earlier = f.entry();
  // New mail reused the same BB Thread for a later Plan, which unarchived it to work and then also finished.
  function addLater(id, thread) {
    delete f.host.archived;
    const state = f.store.read();
    state.session.done.push({ ...structuredClone(earlier), id, topic: 'Paper Kite Arts follow-up', finishedAt: Date.now(), thread });
    state.revision++;
    f.store.save(state);
  }
  const byId = id => f.done().entries.find(entry => entry.id === id);
  const [laterWaiting, laterInflight] = [crypto.randomUUID(), crypto.randomUUID()];
  // 1. A later entry waiting on a busy Thread does not undo the Reopen of the earlier one.
  addLater(laterWaiting, 'waiting');
  f.host.busy = true;
  f.advance(31_000);
  await f.settle();
  assert.equal(byId(laterWaiting).thread, 'waiting');
  assert.equal((await f.deck.reopen({ sessionId: f.sessionId(), doneId: earlier.id })).outcome, 'opened');
  assert.equal(byId(earlier.id).thread, 'reopened');
  assert.equal(byId(laterWaiting).thread, 'reopened');
  f.host.busy = false;
  f.advance(10 * 60_000);
  await f.settle();
  await f.restart();
  f.advance(10 * 60_000);
  await f.settle();
  assert.deepEqual(f.threadArchives, [f.threadId]);
  assert.equal(f.host.archived, undefined);

  // 2. A Reopen requested while the later entry's archive is in flight runs after it, so the Thread ends open.
  addLater(laterInflight, 'waiting');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  f.control.threadArchive = async () => { await gate; return 'archived'; };
  f.advance(31_000);
  await f.tick();
  await f.until(() => f.threadArchives.length === 2);
  assert.equal(byId(laterInflight).thread, 'checking');
  const reopens = f.reopens.length;
  const reopening = f.deck.reopen({ sessionId: f.sessionId(), doneId: earlier.id });
  await f.settle(3);
  assert.equal(f.reopens.length, reopens, 'Reopen waits for the archive already dispatched');
  release();
  assert.equal((await reopening).outcome, 'opened');
  assert.equal(f.host.archived, undefined);
  assert.equal(byId(laterInflight).thread, 'reopened');
  f.control.threadArchive = 'archived';
  f.advance(10 * 60_000);
  await f.settle();
  assert.equal(f.threadArchives.length, 2);
  assert.equal(f.host.archived, undefined);
});

test('upgrade moves Outcomes into Done once, keeps owner removals out and archives only idle Threads', async t => {
  const seed = fixture(t);
  seed.control.threadArchive = 'busy';
  await seed.finish();
  await seed.until(() => seed.threadArchives.length === 1);
  await seed.deck.dispose();
  // Rebuild the saved Mailbox as version 8 had it: Outcomes, but no Done.
  const legacy = seed.store.read();
  const { session } = legacy;
  session.version = 8;
  const [original] = session.conversations;
  // Older saved approvals may have a different brief from the current row.
  const planVersions = { [original.approved.fingerprint]: {
    planId: original.planId, brief: 'Original approved brief.', steps: original.approved.steps,
    covered: original.approved.covered, archiveIds: original.approved.archiveIds,
  } };
  session.planVersions = structuredClone(planVersions);
  const claim = original.claim;
  claim.question = 'Which studio should we inspect first?';
  delete claim.heading;
  delete session.done;
  for (const row of session.conversations) delete row.doneId;
  const withoutThread = { ...session.conversations[0], threadId: undefined, finishChecklist: undefined };
  session.conversations.push(
    { ...withoutThread, conversationId: 'Tnewer', subject: 'Newer known finish' },
    { ...withoutThread, conversationId: 'Tolder', subject: 'Older known finish' },
    { ...withoutThread, conversationId: 'Tcovered', coveredBy: seed.conversationId },
    { ...withoutThread, conversationId: 'Tremoved', resultArchived: true },
    { ...withoutThread, conversationId: 'Talready', doneId: crypto.randomUUID() },
    { ...withoutThread, conversationId: 'Tauto', result: { ...withoutThread.result, automatic: 'Rule' } },
  );
  session.cleanup.archives = [
    { emailId: 'Mnews', subject: 'Paper Kite Arts newsletter', ruleTitle: 'Newsletters', action: 'archive' },
    { emailId: 'Mremoved', subject: 'Removed earlier', ruleTitle: 'Newsletters', action: 'archive', resultArchived: true },
  ];
  session.cleanup.trashes = [{ emailId: 'Mtrash', subject: 'Synthetic promotion', ruleTitle: 'Promotions', action: 'trash' }];
  session.cleanup.archived = 2;
  const receipts = structuredClone(session.receipts);

  const f = fixture(t, { initial: legacy, finishedAt: (_, id) => ({ Tolder: 1_000, Tnewer: 2_000 })[id] });
  f.host.busy = true;
  const { entries } = f.done();
  assert.deepEqual(entries.map(entry => [entry.kind, entry.finishedAt, entry.conversationId ?? entry.action]),
    [['plan', 2_000, 'Tnewer'], ['plan', 1_000, 'Tolder'], ['rule', null, 'trash'],
      ['rule', null, 'archive'], ['plan', null, seed.conversationId]]);
  assert.ok(entries.every(entry => entry.upgraded));
  assert.deepEqual(entries[3].emails, [{ id: 'Mnews', subject: 'Paper Kite Arts newsletter' }]);
  assert.equal(entries[4].thread, 'waiting');
  assert.equal(entries[4].plan.brief, 'Original approved brief.');
  assert.equal(f.done({ query: 'inspect first' }).entries[0].heading, claim.question);
  assert.deepEqual(f.store.read().session.receipts, receipts);
  assert.equal(f.store.read().session.version, 9);
  assert.ok(f.logs.some(line => line.includes('stage=done_upgrade reason=recorded')));
  // Busy: skipped for now.
  await f.settle();
  assert.equal(f.threadArchives.length, 0);
  f.host.busy = false;
  f.advance(31_000);
  await f.until(() => f.done().entries[4].thread === 'archived');
  assert.equal(f.threadArchives.length, 1);
  const snapshot = f.done();
  const changed = f.store.read();
  changed.session.conversations[0].claim.question = 'A later change to the source row';
  changed.session.cleanup.archives[0].subject = 'A later change to the source rule';
  f.store.save(changed);
  for (let i = 0; i < 2; i++) {
    await f.restart();
    assert.deepEqual(f.done(), snapshot);
    assert.deepEqual(f.store.read().session.planVersions, planVersions);
  }
});

test('Done pages newest first and searches senders and subjects without dropping later emails', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.deck.dispose();
  const state = f.store.read();
  const emails = Array.from({ length: 12 }, (_, index) => ({ id: 'Mmany' + index, subject: 'Access note ' + index }));
  state.session.done = Array.from({ length: 30 }, (_, index) => ({
    id: crypto.randomUUID(), kind: 'rule', finishedAt: 1_000 + index, outcome: 'Archived by Newsletters.',
    subject: 'Synthetic ' + index, senders: index === 3 ? ['press@paperkite.example'] : [], emails: index === 4 ? emails : [],
  }));
  state.revision++;
  f.store.save(state);
  await f.restart();
  const first = f.done();
  assert.equal(first.total, 30);
  assert.equal(first.entries.length, 25);
  assert.equal(first.entries[0].subject, 'Synthetic 29');
  const second = f.done({ before: first.nextBefore });
  assert.deepEqual(second.entries.map(entry => entry.subject), ['Synthetic 4', 'Synthetic 3', 'Synthetic 2', 'Synthetic 1', 'Synthetic 0']);
  assert.equal(second.nextBefore, null);
  assert.deepEqual(f.done({ query: 'paperkite' }).entries.map(entry => entry.subject), ['Synthetic 3']);
  assert.deepEqual(f.done({ query: 'access note 11' }).entries.map(entry => entry.emails.length), [12]);
});

test('BB archive dispatch waits for an exactly idle, quiet Thread and reads it again after the dependents scan', async () => {
  const calls = [];
  const io = (overrides = {}) => {
    const reads = [...(overrides.reads ?? [{ idle: true, pending: [] }, { idle: true, pending: [] }])];
    let archivedAt = null;
    return {
      bound: async () => ({ status: overrides.status ?? 'idle', archivedAt }),
      state: async () => { calls.push('state'); return reads.shift(); },
      dependents: async () => { calls.push('dependents'); return overrides.dependents ?? false; },
      archive: async () => { calls.push('archive'); if (overrides.archiveFails) throw new Error('lost'); archivedAt = 1; },
    };
  };
  for (const status of ['pending', 'error', 'starting', 'active', 'stopping'])
    assert.equal(await archiveWhenIdle(io({ status })), 'busy');
  assert.equal(await archiveWhenIdle(io({ reads: [{ idle: true, interaction: true, pending: [] }] })), 'busy');
  assert.equal(await archiveWhenIdle(io({ reads: [{ idle: true, pending: ['queued'] }] })), 'dependent');
  assert.equal(await archiveWhenIdle(io({ dependents: true })), 'dependent');
  calls.length = 0;
  // Work queued during the slow dependents scan stops the archive.
  assert.equal(await archiveWhenIdle(io({ reads: [{ idle: true, pending: [] }, { idle: true, pending: ['queued'] }] })), 'dependent');
  assert.deepEqual(calls, ['state', 'dependents', 'state']);
  calls.length = 0;
  assert.equal(await archiveWhenIdle(io()), 'archived');
  assert.deepEqual(calls, ['state', 'dependents', 'state', 'archive']);
  // A lost reply is read back, never repeated; a failed read before dispatch is reported as unavailable.
  assert.equal(await archiveWhenIdle(io({ archiveFails: true })), 'unconfirmed');
  assert.equal(await archiveWhenIdle({ ...io(), state: async () => { throw new Error('offline'); } }), 'unavailable');
});

test('a sent or queued Topic edit blocks a click on the previous proposal', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready(steps);
  const clicked = f.decision();
  f.host.busy = true;
  await assert.rejects(f.deck.approve(clicked), /plan changed/i);
  f.host.busy = false;
  f.host.pending = ['synthetic-owner-edit'];
  await assert.rejects(f.deck.approve(clicked), /plan changed/i);
  f.host.pending = [];
  await f.deck.revise({ ...clicked, change: { action: 'remove', index: 0 } });
  await assert.rejects(f.deck.approve(clicked), /plan changed/i);
  assert.equal(Object.keys(f.store.read().session.receipts ?? {}).length, 0);
  assert.deepEqual(f.writes, []);
});

test('a cancelled lesson rejects a late result and Later invalidates consent', async t => {
  const f = fixture(t, { learningScope: () => 'synthetic-screener' });
  await f.prepare();
  await f.ready([]);
  const plan = f.decision();
  const change = (action, revision = f.email().lesson.revision) => f.deck.changeLesson({ ...plan, revision, change: action });
  await change({ action: 'request' });
  const pending = f.email().lesson.revision;
  assert.equal(f.email().lesson.pending, true);
  f.host.busy = false;
  await assert.rejects(f.deck.approve(plan), /plan changed/i);
  await change({ action: 'cancel' });
  await assert.rejects(change({ action: 'propose', text: 'Suggest archiving all sign-in notices.' }, pending), /wording changed/);
  await change({ action: 'propose', text: 'Suggest archiving routine Google sign-in confirmations.' });
  const first = f.email().lesson;
  const text = 'Suggest archiving routine Google sign-in confirmations for Figma only. Flag unfamiliar activity or requests for action.';
  await change({ action: 'propose', text }, first.revision);
  const approved = { ...plan, lesson: { id: f.email().lesson.revision, text } };
  await f.deck.later({ ...plan, revision: f.email().revision });
  await f.restart();
  await f.deck.resume({ ...plan, revision: f.email().revision });
  await assert.rejects(f.deck.approve(approved), /plan changed/i);
  assert.deepEqual(f.writes, []);
  await f.deck.approve(f.decision());
  await f.until(() => f.sends.some(approvedPrompt));
  f.host.busy = false;
  await f.until(() => f.entry());
  assert.equal(f.entry().preference, undefined);
});

test('verified exact wording is stored once and a different wording cannot replay its receipt', async t => {
  let scope = 'synthetic-screener';
  const f = fixture(t, { learningScope: () => scope });
  const text = 'Suggest archiving routine Google sign-in confirmations for Figma only. Flag unfamiliar activity, warnings and requests for action.';
  await f.prepare();
  await f.ready([], { lesson: text });
  const before = { ...f.decision(), lesson: { id: f.email().lesson.revision, text } };
  scope = 'new-scope';
  await assert.rejects(f.deck.approve(before), /plan changed/i);
  assert.deepEqual(f.writes, []);
  scope = 'synthetic-screener';
  await f.deck.approve(before);
  await f.until(() => f.sends.some(approvedPrompt));
  f.host.busy = false;
  await f.until(() => f.entry());
  assert.equal(f.entry().preference, text);
  await f.restart();
  assert.equal((await f.deck.approve(before)).learning, 'saved');
  await assert.rejects(f.deck.approve({ ...before, lesson: { ...before.lesson, text: 'All apps' } }), /plan changed/i);
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('suspending and re-enabling coaching invalidates the exact outstanding wording', async t => {
  let epoch = 'before-pause';
  const f = fixture(t, { learningScope: () => 'same-mailbox', learningEpoch: () => epoch });
  await f.prepare();
  await f.ready([]);
  const prior = await approvalWithLesson(f);
  epoch = 'after-pause';
  await f.restart();
  await assert.rejects(f.deck.approve(prior), /plan changed/i);
  assert.deepEqual(f.writes, []);
  const current = await approvalWithLesson(f);
  assert.equal((await f.deck.approve(current)).learning, 'requested');
});

test('pausing coaching during a pending lesson leaves ordinary Approval available', async t => {
  let enabled = true;
  const f = fixture(t, { learningScope: () => enabled ? 'private-mailbox' : undefined });
  await f.prepare();
  await f.ready([]);
  const decision = f.decision();
  await f.deck.changeLesson({ ...decision, revision: f.email().lesson.revision, change: { action: 'request' } });
  assert.equal(f.email().lesson.pending, true);
  f.host.busy = false;
  enabled = false;
  assert.equal(f.email().lesson.pending, undefined);
  const approved = await f.deck.approve(decision);
  assert.equal(approved.learning, undefined);
});
