import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { checklist, deckRpc } from '../deck-contract.ts';
import { registerDeck } from '../deck-registration.ts';
import { reviewMail } from '../review-mail.ts';
import { historyMigration, reviewHistory } from '../review-history.ts';
import { planFixture, venue, venueRow } from './plan-fixture.mjs';

function fixture(t, options) {
  const f = planFixture(options);
  t.after(() => f.deck.dispose());
  return f;
}

test('Screener displays a shared service and a saved Reply-To contact without applying the plan', async t => {
  const f = fixture(t, { title: 'Workshop registration form' });
  await f.prepare();
  assert.match(f.sends[0], /Shared senders in Screener/);

  // Simulate the review worker's brief after its read-only header and Contacts checks.
  const brief = 'Example Registration sent the form from notifications@registration.example.test. ' +
    'The Reply-To, mira@workshop.example.test, matches saved contact Mira Example, the workshop coordinator.';
  await f.ready([], { brief, excerpt: undefined });
  await f.tick();
  assert.equal(f.email().card.brief, brief);
  assert.deepEqual(f.email().card.plan.todos, []);
  assert.deepEqual(f.writes, []);
});

test('ready empty plan has its own approval, then archives only after the thread ends', async t => {
  const f = fixture(t);
  await f.prepare();
  assert.equal(f.view().current, null);
  assert.equal(f.email().card, undefined);
  await f.ready([]);
  assert.deepEqual(f.email().card.plan.todos, []);
  const input = f.decision();
  await f.deck.approve(input);
  await f.until(() => f.sends.some(text => text.includes('Approved plan (data)')));
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.email().progress, { done: 0, total: 0 });
  await f.deck.approve(input);
  assert.equal(f.sends.filter(text => text.includes('Approved plan (data)')).length, 1);
  f.host.busy = false;
  await f.until(() => f.email().status === 'done');
  assert.equal(f.email().result.archiveState, 'confirmed');
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('the board shows each Plan’s earlier decisions and latest matching approval from its current snapshot', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready([]);
  const state = f.store.read();
  const { session } = state;
  const [ready] = session.conversations;
  const retired = Array.from({ length: 10 }, (_, i) => ({
    planId: randomUUID(), topicId: ready.topicId, brief: `Retired ${i}`, steps: [],
  }));
  session.retiredPlans = [...retired, { ...retired[0], planId: ready.planId, brief: 'Current Plan’s earlier version' },
    { ...retired[0], topicId: randomUUID(), brief: 'Unrelated Topic' }];
  const finished = { ...ready, conversationId: 'Tprevious', planId: randomUUID(), status: 'done',
    brief: { ...ready.brief, brief: 'Finished Plan' },
    result: { status: 'done', archiveState: 'confirmed', sentence: 'Archived.' } };
  session.conversations.push(finished, {
    ...finished, conversationId: 'Tcovered', planId: randomUUID(), coveredBy: ready.conversationId,
    brief: { ...ready.brief, brief: 'Covered Plan' },
  });
  const receipt = (planId, step, emailId) => ({
    conversationId: ready.conversationId,
    approval: { planId, steps: [step], covered: [{ conversationId: ready.conversationId, emailIds: [emailId] }] },
  });
  // Storage order determines the latest matching receipt, regardless of the request ID.
  session.receipts = {
    'old-request': receipt(ready.planId, 'Earlier approval', 'Mold'),
    'second-request': receipt(ready.planId, 'Latest approval', 'Mlatest'),
    'third-request': receipt(finished.planId, 'Unrelated approval', 'Mother'),
  };
  f.store.save(state);

  const earlier = row => row.earlier.map(item => item.brief);
  const expected = [...retired.slice(1).map(item => item.brief), 'Finished Plan'];
  const snapshot = f.deck.view();
  const [current, past] = snapshot.session.conversations;
  deckRpc.deckRead.output.parse(snapshot);
  assert.deepEqual(earlier(current), expected);
  assert.deepEqual(earlier(past), [...expected.slice(0, -1), 'Current Plan’s earlier version']);
  assert.deepEqual(current.previousApproval,
    { steps: ['Latest approval'], covered: [{ conversationId: ready.conversationId, emailIds: ['Mlatest'] }] });
  assert.equal(past.previousApproval, undefined);
  current.earlier.pop();
  assert.equal(past.earlier.length, 10);
  assert.deepEqual(earlier(f.email()), expected);

  session.receipts['new-request'] = receipt(ready.planId, 'Newly saved approval', 'Mnew');
  f.store.save(state);
  assert.deepEqual(f.email().previousApproval.steps, ['Newly saved approval']);
  assert.deepEqual(current.previousApproval.steps, ['Latest approval']);
});

for (const [scenario, steps] of [
  ['Done project reference', [
    'Link this review thread to the Done project “Book the spring workshop venue”.',
    'Save “Spring workshop venue” as archived correspondence on “Book the spring workshop venue”.',
  ]],
  ['Active project correspondence', [
    'Link this review thread to the Active project “Run the spring workshop”.',
    'Save “Spring workshop venue” as active correspondence on “Run the spring workshop”.',
  ]],
  ['one-off with an Area', [
    'Link this review thread to the Events Area.',
  ]],
  ['new project in an Area', [
    'Create “Book the spring workshop venue” in the Events Area.',
    'Link this review thread to “Book the spring workshop venue”.',
    'Save “Spring workshop venue” as active correspondence on “Book the spring workshop venue”.',
  ]],
]) test(`${scenario} needs approval and completion before Fastmail archives`, async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready(steps, { brief: 'Keep the venue email with the related work.', });
  await f.tick();
  assert.equal(f.email().status, 'ready');
  assert.deepEqual(f.email().card.plan.todos, steps.map(content => ({ content, status: 'pending' })));
  assert.deepEqual(f.writes, []);

  await f.deck.approve(f.decision());
  await f.until(() => f.sends.some(text => text.includes('Approved plan (data)')));
  const approved = f.sends.find(text => text.includes('Approved plan (data)'));
  assert.deepEqual(JSON.parse(/^Approved plan \(data\): (.+)$/m.exec(approved)[1]), { steps, archive: true,
    covered: [{ conversationId: f.conversationId, emailIds: ['Mvenue'] }], planId: f.email().planId, archiveIds: ['Mvenue'] });

  f.host.busy = false;
  await f.until(() => f.email().attention?.reason.includes('idle with unfinished steps'));
  assert.deepEqual(f.writes, []);

  f.steps(steps, 'completed');
  await f.until(() => f.email().status === 'done');
  assert.equal(f.email().result.archiveState, 'confirmed');
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('board approval refuses a stale plan or different archive choice', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready();
  const prior = f.decision();
  await assert.rejects(f.deck.approve({ ...prior, archive: false }), /The plan changed, look again/);
  f.steps([venue[1], venue[0], venue[2]]);
  // No background tick needed. Approval reads the exact Checklist again.
  await assert.rejects(f.deck.approve(prior), /The plan changed, look again/);
  assert.equal(f.email().status, 'ready');
  assert.ok(f.logs.every(log => !log.includes('dana@example.com')));
  assert.deepEqual(f.writes, []);
  assert.equal(f.sends.filter(text => text.includes('Approved plan (data)')).length, 0);
});

test('a saved owner edit survives refresh and only the final ordered list can complete', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready();
  const input = f.decision();
  const { sessionId, conversationId } = input;
  const revise = change => f.deck.revise({ sessionId, conversationId, fingerprint: f.decision().fingerprint, change });
  const replacement = 'Update the existing venue action with the deposit deadline.';
  await revise({ action: 'edit', index: 1, text: replacement });
  const beforeRemove = f.decision();
  await revise({ action: 'remove', index: 0 });
  await revise({ action: 'undo' });
  assert.deepEqual(f.email().card.plan.todos.map(todo => todo.content), [venue[0], replacement, venue[2]]);
  assert.notEqual(f.decision().fingerprint, beforeRemove.fingerprint);
  await revise({ action: 'remove', index: 0 });
  assert.equal(f.email().card.plan.undoIndex, 0);
  assert.deepEqual(f.control.todos.map(todo => todo.content), venue);
  await assert.rejects(f.deck.approve(input), /The plan changed/);

  await f.restart();
  const beforeRefresh = f.decision();
  f.deck.refresh({ sessionId, conversationId, revision: f.email().revision });
  await assert.rejects(revise({ action: 'remove', index: 0 }), /The plan changed/);
  await f.until(() => f.store.read().session.conversations[0].refresh?.status === 'sent');
  const { id: refreshId } = f.store.read().session.conversations[0].refresh;
  await f.ready(['A newly suggested step.'], { refreshId });
  assert.match(f.email().notice, /Your edited steps were kept/);
  await assert.rejects(f.deck.approve(beforeRefresh), /The plan changed/);
  assert.deepEqual(f.writes, []);

  const approved = await f.deck.approve(f.decision());
  const steps = [replacement, venue[2]];
  assert.deepEqual(approved.approved.steps, steps);
  await f.until(() => f.sends.some(text => text.includes('Approved plan (data)')));
  const prompt = f.sends.find(text => text.includes('Approved plan (data)'));
  assert.match(prompt, /revised plan supersedes every earlier proposal/);
  assert.deepEqual(JSON.parse(/^Approved plan \(data\): (.+)$/m.exec(prompt)[1]), { steps, archive: true,
    covered: [{ conversationId, emailIds: ['Mvenue'] }], planId: f.email().planId, archiveIds: ['Mvenue'] });
  f.steps(venue, 'completed');
  f.host.busy = false;
  await f.until(() => f.email().attention);
  assert.deepEqual(f.email().progress, { done: 0, total: 2 });
  assert.deepEqual(f.writes, []);
  await assert.rejects(f.deck.revise({ sessionId, conversationId, fingerprint: approved.approved.fingerprint,
    change: { action: 'undo' } }), /The plan changed/);
  f.steps(steps, 'completed');
  await f.until(() => f.email().status === 'done');
  assert.deepEqual(f.writes, ['Mvenue']);
  assert.doesNotMatch(f.logs.join('\n'), /deadline|deposit|Spring workshop/);
});

for (const [change, dispatch] of [
  ['new mail', 'queued'], ['new mail', 'sending'],
  ['pending Topic membership', 'queued'], ['pending Topic membership', 'sending'],
  ['a competing owner edit', 'queued'], ['a competing owner edit', 'sending'],
]) test(`revised approval preserves edits when ${change} changes the Plan while ${dispatch}`, async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready();
  const replacement = 'Confirm the updated venue deposit deadline.';
  await f.deck.revise({ ...f.decision(), change: { action: 'edit', index: 1, text: replacement } });
  const input = f.decision();
  const steps = [venue[0], replacement, venue[2]];
  const incoming = 'Ask the venue about accessibility.';
  const added = { ...venueRow, emailId: 'Mreply' };
  const isPendingMember = change !== 'new mail';
  const membership = f.ports.membership;
  let arrived = false;
  f.ports.membership = (...args) => {
    const saved = f.store.read();
    const row = saved.session.conversations[0];
    if (!arrived && row.approved?.dispatch === dispatch) {
      arrived = true;
      f.control.stray.push(added);
      if (isPendingMember) {
        row.pendingTopicMembers = [{ conversationId: f.conversationId, emailIds: [added.emailId] }];
        if (change === 'a competing owner edit')
          row.ownerPlan = { revision: randomUUID(), todos: [{ content: incoming, status: 'pending' }] };
        f.store.save(saved);
      } else f.control.newMail = { incomingSender: 'Synthetic sender' };
    }
    return membership(...args);
  };

  await f.deck.approve(input);
  await f.until(() => f.sends.some(text => text.includes('This conversation changed. Read the earlier Approval')));
  assert.equal(arrived, true);
  const row = f.store.read().session.conversations[0];
  assert.equal(row.approved, undefined);
  assert.equal(row.pendingTopicMembers, undefined);
  assert.deepEqual(row.emailIds, ['Mvenue', 'Mreply']);
  assert.deepEqual(row.ownerPlan?.todos.map(todo => todo.content), steps);
  assert.deepEqual(f.writes, []);
  assert.equal(f.sends.filter(text => text.includes('Approved plan (data)')).length, 0);
  assert.equal((await f.deck.approve(input, f.threadId)).inThread, false, 'an approval receipt cannot authorize another turn');

  f.control.newMail = null;
  await f.ready(['A new proposed step.']);
  await assert.rejects(f.deck.approve({ ...input, requestId: randomUUID() }), /The plan changed/);
  if (change === 'a competing owner edit') {
    assert.deepEqual(f.email().editConflict, { kept: steps, incoming: [incoming] });
    f.deck.resolveEdits({ sessionId: input.sessionId, conversationId: input.conversationId, revision: f.email().revision, choice: 'keep' });
    await f.until(() => f.sends.filter(text => text.includes('This conversation changed. Read the earlier Approval')).length === 2);
    await f.ready(['A new proposed step.']);
  }
  assert.deepEqual(f.email().card.plan.todos.map(todo => todo.content), steps);
  assert.match(f.email().notice, /Your edited steps were kept/);
  const fresh = await f.deck.approve(f.decision());
  assert.deepEqual(fresh.approved.steps, steps);
  assert.deepEqual(fresh.approved.covered, [{ conversationId: f.conversationId, emailIds: ['Mvenue', 'Mreply'] }]);
  await f.until(() => f.sends.filter(text => text.includes('Approved plan (data)')).length === 1);
  assert.deepEqual(f.writes, []);
});

test('a transient read before the sending checkpoint retries before reopening', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready();
  const reopens = f.reopens.length;
  const readMail = f.ports.review.readMail;
  const stages = [];
  f.ports.review.readMail = (...args) => {
    const dispatch = f.store.read().session.conversations[0].approved?.dispatch;
    if (dispatch) {
      stages.push([dispatch, f.reopens.length - reopens]);
      if (stages.length === 1) throw new Error('SYNTHETIC_SECRET', { cause: 'PRIVATE_BODY' });
    }
    return readMail(...args);
  };
  await f.deck.approve(f.decision());
  await f.until(() => f.logs.some(line => line.includes('stage=plan_thread_state reason=unavailable')));
  assert.equal(f.store.read().session.conversations[0].approved.dispatch, 'queued');
  assert.equal(f.reopens.length, reopens);
  assert.equal(f.sends.filter(text => text.includes('Approved plan (data)')).length, 0);
  await f.until(() => f.sends.filter(text => text.includes('Approved plan (data)')).length === 1);
  assert.deepEqual(stages, [['queued', 0], ['queued', 0], ['sending', 1]]);
  assert.doesNotMatch(f.logs.join('\n'), /SYNTHETIC_SECRET|PRIVATE_BODY/);
  assert.deepEqual(f.writes, []);
});

for (const failure of ['binding', 'reopen', 'second mail read', 'lost send reply', 'interrupted send checkpoint']) {
  test(`approval stops after ${failure} and never replays on restart`, async t => {
    const f = fixture(t);
    await f.prepare();
    await f.ready();
    const reopens = f.reopens.length;
    const dispatch = () => f.store.read().session.conversations[0].approved?.dispatch;
    const matches = f.ports.matches;
    f.ports.matches = (...args) => failure === 'binding' && dispatch() === 'sending' ? false : matches(...args);
    f.control.reopen = failure !== 'reopen';
    const readMail = f.ports.review.readMail;
    f.ports.review.readMail = (...args) => {
      if (failure === 'second mail read' && dispatch() === 'sending') throw new Error('PRIVATE_BODY');
      return readMail(...args);
    };
    const losesReply = failure === 'lost send reply' || failure === 'interrupted send checkpoint';
    const send = f.ports.send;
    f.ports.send = async (...args) => {
      await send(...args);
      if (losesReply) throw new Error('SYNTHETIC_SECRET');
    };
    if (failure === 'interrupted send checkpoint') {
      const save = f.store.save;
      f.store.save = next => {
        if (next.session.conversations[0].approved?.dispatch === 'uncertain') throw new Error('Synthetic save failure');
        save(next);
      };
    }
    const approvals = () => f.sends.filter(text => text.includes('Approved plan (data)')).length;
    await f.deck.approve(f.decision());
    await f.until(() => f.logs.some(line => line.includes('stage=plan_approval_delivery reason=unconfirmed')));
    assert.equal(dispatch(), failure === 'interrupted send checkpoint' ? 'sending' : 'uncertain');
    assert.equal(f.reopens.length, reopens + Number(failure !== 'binding'));
    assert.equal(approvals(), Number(losesReply));
    f.host.busy = false;
    f.steps(venue, 'completed');
    await f.restart();
    await f.until(() => f.email().attention?.reason.includes('could not confirm delivery'));
    assert.equal(approvals(), Number(losesReply));
    assert.equal(f.reopens.length, reopens + Number(failure !== 'binding'));
    assert.deepEqual(f.writes, []);
    assert.doesNotMatch(f.logs.join('\n'), /SYNTHETIC_SECRET|PRIVATE_BODY/);
  });
}

test('removing every ordinary step still requires a new approval and checks already moved mail', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready([venue[0]]);
  const { sessionId, conversationId, fingerprint } = f.decision();
  const request = { sessionId, conversationId, fingerprint, change: { action: 'remove', index: 0 } };
  await f.deck.revise(request);
  await assert.rejects(f.deck.revise(request), /The plan changed/);
  assert.deepEqual(f.email().card.plan.todos, []);
  assert.equal(f.email().card.archive, true);
  const approved = await f.deck.approve(f.decision(), f.threadId);
  assert.deepEqual(approved.approved.steps, []);
  f.steps([venue[0]], 'completed');
  await f.until(() => f.email().attention);
  assert.deepEqual(f.writes, []);
  f.control.member = false;
  f.steps([]);
  await f.until(() => f.email().status === 'done');
  assert.equal(f.email().result.archiveState, 'already_moved');
  assert.deepEqual(f.writes, []);
});

test('chat approval returns the same snapshot, drift continues, and status-only edits count as progress', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(historyMigration);
  const history = reviewHistory(db);
  const f = fixture(t, { history });
  await f.prepare();
  await f.ready();
  const input = f.decision();
  f.host.busy = true;
  const approved = await f.deck.approve(input, f.threadId);
  assert.equal(approved.inThread, true);
  assert.equal(approved.approved.archive, true);
  assert.deepEqual(approved.approved.steps, venue);
  assert.equal((await f.deck.approve(input, f.threadId)).inThread, false);
  assert.equal(f.sends.filter(text => text.includes('Approved plan (data)')).length, 0);
  f.control.todos[0].status = 'completed';
  f.control.todos[1] = { ...f.control.todos[1], status: 'in_progress', activeForm: 'Adding the deposit action' };
  await f.until(() => f.email().progress?.active === 'Adding the deposit action');
  assert.equal(f.email().planChange, undefined);
  const changed = [venue[0], 'Record the deposit call and send the reply reminder in the project.', venue[2]];
  f.control.todos[1].content = changed[1];
  await f.until(() => f.email().planChange);
  assert.deepEqual(f.email().planChange, { approved: venue, current: changed });
  assert.equal(f.email().attention, undefined);
  assert.equal(f.email().status, 'applying');
  const reordered = [changed[2], changed[0], changed[1]];
  f.steps(reordered);
  await f.until(() => f.email().planChange?.current[0] === changed[2]);
  assert.deepEqual(f.email().planChange, { approved: venue, current: reordered });
  f.steps(reordered, 'completed');
  f.host.busy = false;
  await f.until(() => f.email().status === 'done');
  assert.equal(f.email().result.archiveState, 'confirmed');
  assert.deepEqual(f.email().progress, { done: 3, total: 3 });
  assert.deepEqual(f.writes, ['Mvenue']);
  const events = history.read({ sessionId: input.sessionId, limit: 100 }).events;
  assert.deepEqual(events.filter(event => event.event === 'plan_changed').map(event => event.current), [changed, reordered]);
  assert.ok(events.find(event => event.event === 'plan_ready'));
  assert.equal(events.find(event => event.event === 'plan_approved').archive, true);
  assert.equal(events.find(event => event.event === 'archive_outcome').archiveState, 'confirmed');
  assert.doesNotMatch(f.logs.join('\n'), /dana@example.com|deposit|Spring workshop venue/);
});

test('only owner-required stops get attention during execution', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready();
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  await f.tick();
  assert.equal(f.email().attention, undefined);
  f.host.interaction = true;
  await f.until(() => f.email().attention);
  assert.match(f.email().attention.reason, /waiting for your response/);
  assert.equal(f.email().attention.thread.threadId, f.threadId);
  f.host.interaction = false;
  await f.until(() => !f.email().attention);
  await f.deck.waitForOwner(f.threadId, f.view().id, f.conversationId, {
    reason: 'Adding a calendar invitation would be a new effect.',
    nextStep: 'Decide whether guests should be invited.',
  });
  await f.tick();
  assert.equal(f.email().attention, undefined);
  f.host.busy = false;
  await f.until(() => f.email().attention);
  assert.match(f.email().attention.nextStep, /guests should be invited/);
  await f.deck.waitForOwner(f.threadId, f.view().id, f.conversationId);
  await f.until(() => f.email().attention);
  assert.match(f.email().attention.reason, /idle with unfinished steps/);
  assert.equal(f.email().lane, 'applying');
  f.steps(venue, 'completed');
  await f.until(() => f.email().status === 'done');
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('unavailable or invalid checklist data disables approval, reports bounded diagnostics, and can recover', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready();
  const input = f.decision();
  for (const issue of ['unavailable', [{ content: 'PRIVATE_BODY', status: 'SYNTHETIC_SECRET' }]]) {
    f.control.checklistIssue = issue;
    await assert.rejects(f.deck.approve(input), /plan is unavailable/);
    assert.equal(f.email().card.plan.state, 'unavailable');
  }
  assert.match(f.logs.join('\n'), /stage=plan_read reason=unavailable/);
  assert.match(f.logs.join('\n'), /stage=plan_read reason=invalid_response/);
  assert.doesNotMatch(f.logs.join('\n'), /PRIVATE_BODY|SYNTHETIC_SECRET/);
  f.control.checklistIssue = null;
  f.control.summaryIssue = {};
  await assert.rejects(f.deck.approve(input), /plan is unavailable/);
  f.control.summaryIssue = null;
  await f.until(() => f.email().card.plan.state === 'available');
  assert.ok(f.reads.some(([method, keys]) => method === 'checklist_progress' && keys.includes(f.threadId)));
  assert.deepEqual(f.writes, []);
});

test('Checklist validation bounds the full list and safely handles active-form text', () => {
  const valid = { content: 'x'.repeat(300), status: 'in_progress', activeForm: 'Working' };
  assert.ok(checklist.safeParse({ pinned: true, todos: Array(50).fill(valid) }).success);
  for (const todos of [Array(51).fill(valid), [{ ...valid, content: ' ' }],
    [{ ...valid, content: 'x'.repeat(301) }], [{ ...valid, activeForm: '' }], [{ ...valid, status: 'waiting' }]])
    assert.equal(checklist.safeParse({ pinned: true, todos }).success, false);
  assert.equal(checklist.safeParse({ todos: [] }).success, false);
});

for (const [name, change] of [
  ['source', f => { f.control.identity = 'changed'; }],
]) test('archive holds when ' + name + ' changes', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready();
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  change(f);
  f.steps(venue, 'completed');
  f.host.busy = false;
  await f.until(() => f.email().status === 'preparing');
  assert.deepEqual(f.email().completedWork, venue);
  assert.deepEqual(f.writes, []);
  assert.match(f.logs.join('\n'), /stage=plan_requeue reason=changed/);
});

test('a conversation that already left the folder finishes as Done without an archive', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(historyMigration);
  const history = reviewHistory(db);
  const f = fixture(t, { history });
  await f.prepare();
  await f.ready([]);
  f.host.busy = true;
  const input = f.decision();
  await f.deck.approve(input, f.threadId);
  f.control.member = false;
  f.host.busy = false;
  await f.until(() => f.email().status === 'done');
  assert.equal(f.email().result.archiveState, 'already_moved');
  assert.equal(f.email().result.sentence, 'Already moved out of Screener before Inbox Zero archived it.');
  assert.equal(f.email().attention, undefined);
  assert.deepEqual(f.writes, []);
  assert.doesNotMatch(f.logs.join('\n'), /stage=plan_archive/);
  const events = history.read({ sessionId: input.sessionId, limit: 100 }).events;
  assert.equal(events.find(event => event.event === 'archive_outcome').archiveState, 'already_moved');
});

test('a reply from someone else prepares the conversation again in the same thread, without Needs you', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(historyMigration);
  const history = reviewHistory(db);
  const f = fixture(t, { history });
  await f.prepare();
  await f.ready([]);
  f.host.busy = true;
  const input = f.decision();
  await f.deck.approve(input, f.threadId);
  f.control.newMail = { incomingSender: 'Dana Example' };
  f.control.stray.push({ ...venueRow, emailId: 'Mreply' });
  f.host.busy = false;
  await f.until(() => f.email().status === 'preparing');
  assert.equal(f.email().notice, 'New email from Dana Example.');
  assert.equal(f.email().attention, undefined);
  assert.equal(f.email().result, undefined);
  assert.equal(f.email().threadId, f.threadId);
  assert.deepEqual(f.writes, []);
  await f.until(() => f.sends.some(text => text.includes('This conversation changed. Read the earlier Approval')));
  const prompt = f.sends.findLast(text => text.includes('Review assignment (data)'));
  assert.match(prompt, /"emailIds":\["Mvenue","Mreply"\]/);
  assert.match(prompt, /"newMail":true/);
  assert.equal(f.control.spawns, 0, 'the same BB thread is reused');
  assert.match(f.logs.join('\n'), /stage=plan_requeue reason=new_mail/);
  assert.doesNotMatch(f.logs.join('\n'), /Dana|stage=plan_archive/);
  const events = history.read({ sessionId: input.sessionId, limit: 100 }).events;
  assert.equal(events.find(event => event.event === 'plan_requeued').reason, 'new_mail');
  assert.equal(events.some(event => event.event === 'plan_needs_you'), false);
  // The owner approves the new plan as usual. The reply has been reviewed, so it no longer holds the archive.
  f.control.newMail = null;
  await f.ready([]);
  assert.equal(f.email().status, 'ready');
  assert.equal(f.email().notice, 'New email from Dana Example. Review the updated plan.');
  await f.deck.approve(f.decision());
  assert.equal(f.email().notice, undefined);
  await f.until(() => f.sends.some(text => text.includes('Approved plan (data)')));
  f.host.busy = false;
  await f.until(() => f.email().status === 'done');
  assert.equal(f.email().result.archiveState, 'confirmed');
  assert.deepEqual(f.writes, ['Mvenue', 'Mreply']);
});

test('a reply that arrives during the steps waits for them to finish before preparing again', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready();
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  f.control.todos[0].status = 'completed';
  f.control.newMail = { incomingSender: 'dana@example.com' };
  for (let i = 0; i < 5; i++) await f.tick();
  assert.equal(f.email().status, 'applying');
  f.host.busy = false;
  for (let i = 0; i < 5; i++) await f.tick();
  assert.equal(f.email().status, 'applying', 'unfinished steps are never interrupted');
  f.steps(venue, 'completed');
  await f.until(() => f.email().status === 'preparing');
  assert.equal(f.email().notice, 'New email from dana@example.com.');
  assert.equal(f.email().attention, undefined);
  assert.deepEqual(f.writes, []);
});

test('a reply during the final archive keeps confirmed work and preserves unapplied edits', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready([venue[0]]);
  const input = f.decision();
  const approved = await f.deck.approve(input);
  const sent = text => text.includes('Approved plan (data)');
  await f.until(() => f.sends.some(sent));
  const edit = { content: 'Ask the venue about wheelchair access.', status: 'pending' };
  const reply = { ...venueRow, emailId: 'Mreply' };
  f.control.archive = () => {
    const state = f.store.read();
    const [row] = state.session.conversations;
    assert.equal(row.archivePending.requestId, input.requestId);
    f.control.stray.push(reply);
    row.pendingTopicMembers = [{ conversationId: f.conversationId, emailIds: [reply.emailId] }];
    row.ownerPlan = { revision: randomUUID(), todos: [edit] };
    f.store.save(state);
    f.control.archive = 'confirmed';
    return 'confirmed';
  };
  f.steps(approved.approved.steps, 'completed');
  f.host.busy = false;
  await f.until(() => f.email().status === 'preparing');
  const [row] = f.store.read().session.conversations;
  assert.equal(row.pendingTopicMembers, undefined);
  assert.equal(row.archivePending, undefined);
  assert.deepEqual(row.archivedIds, ['Mvenue']);
  assert.deepEqual(row.emailIds, ['Mvenue', reply.emailId]);
  assert.deepEqual(row.completedWork, approved.approved.steps);
  assert.deepEqual(row.ownerPlan?.todos, [edit]);
  assert.deepEqual(f.writes, ['Mvenue']);
  assert.deepEqual(f.deck.done({ sessionId: input.sessionId }).entries, []);
  assert.deepEqual((await f.deck.approve(input)).approved, approved.approved);
  assert.equal(f.sends.filter(sent).length, 1);

  await f.until(() => f.sends.some(text => text.includes('This conversation changed. Read the earlier Approval')));
  await f.ready([]);
  assert.deepEqual(f.email().card.plan.todos, [edit]);
  assert.match(f.email().notice, /Your edited steps were kept/);
  const followUp = await f.deck.approve(f.decision());
  assert.deepEqual(followUp.approved.steps, [edit.content]);
  assert.deepEqual(followUp.approved.archiveIds, [reply.emailId]);
  await f.until(() => f.sends.filter(sent).length === 2);
  f.steps([edit.content], 'completed');
  f.host.busy = false;
  await f.until(() => f.email().status === 'done');
  assert.deepEqual(f.writes, ['Mvenue', reply.emailId]);
});

test('new mail in the folder after the reviewed email left prepares the conversation again', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready([]);
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  f.control.member = false;
  f.control.stray.push({ ...venueRow, emailId: 'Mreply' });
  f.host.busy = false;
  await f.until(() => f.email().status === 'preparing');
  assert.equal(f.email().notice, 'This conversation changed.');
  assert.equal(f.email().attention, undefined);
  assert.deepEqual(f.writes, []);
});

test('reopened cards distinguish an exact sent reply from uncertain authorship', async t => {
  const sentAt = '2026-03-01T17:20:00Z';
  for (const [update, notice] of [[{ ownerReply: { id: 'Mreply', sentAt } }, 'You replied.'],
    [{}, 'This conversation changed.']]) {
    const f = fixture(t);
    await f.prepare();
    await f.ready([]);
    f.host.busy = true;
    await f.deck.approve(f.decision(), f.threadId);
    f.control.newMail = update;
    f.control.stray.push({ ...venueRow, emailId: 'Mreply' });
    f.host.busy = false;
    await f.until(() => f.email().status === 'preparing');
    assert.equal(f.email().notice, notice);
    await f.until(() => f.sends.some(text => text.includes('"newMail":true')));
    const prompt = f.sends.at(-1);
    const assignment = JSON.parse(prompt.split('Review assignment (data): ')[1]);
    assert.deepEqual(assignment.ownerReply, update.ownerReply);
    assert.match(prompt, /Planning — New mail in inbox-review/);
    const skill = (await import('node:fs')).readFileSync(new URL('../skills/inbox-review/SKILL.md', import.meta.url), 'utf8');
    assert.match(skill, /what their reply resolved or what remains/);
    assert.match(skill, /verified .*sentAt.* is 0 to 15 minutes ago/);
    await f.ready([]);
    assert.equal(f.email().notice, notice + ' Review the updated plan.');
    assert.deepEqual(f.writes, []);
  }
});

test('unavailable wording evidence after a message moved still prepares the new plan', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready([]);
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  f.control.member = false;
  f.control.stray.push({ ...venueRow, emailId: 'Mreply' });
  f.control.updateError = new Error('SYNTHETIC_SECRET');
  f.host.busy = false;
  await f.until(() => f.email().status === 'preparing');
  assert.equal(f.email().notice, 'This conversation changed.');
  assert.match(f.logs.join('\n'), /stage=conversation_update reason=unavailable/);
  assert.doesNotMatch(f.logs.join('\n'), /SYNTHETIC_SECRET/);
  assert.deepEqual(f.writes, []);
});

test('similar mail in other conversations never holds the archive', async t => {
  const similar = Array.from({ length: 12 }, (_, index) => ({ emailId: 'Msimilar' + index, conversationId: 'Tsimilar' + index,
    subject: 'Spring workshop venue', sender: 'dana@example.com', receivedAt: '2026-03-01T16:00:00Z', preview: 'Spring workshop venue' }));
  const f = fixture(t);
  await f.prepare();
  await f.ready([]);
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  // A busy subject: more than ten similar emails in other conversations appear after approval.
  f.control.stray.push(...similar);
  f.host.busy = false;
  await f.until(() => f.email().status === 'done');
  assert.equal(f.email().result.archiveState, 'confirmed');
  assert.deepEqual(f.writes, ['Mvenue']);
});

test('a partial move out of the folder requires a fresh Plan before archive', async t => {
  const f = fixture(t, { rows: [venueRow, { ...venueRow, emailId: 'Mvenue2' }] });
  await f.prepare();
  assert.equal(f.email().emailCount, 2);
  await f.ready([]);
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  f.control.gone.add('Mvenue');
  f.host.busy = false;
  await f.until(() => f.email().status === 'preparing');
  await f.until(() => f.email().emailCount === 1);
  assert.deepEqual(f.writes, []);
  assert.match(f.logs.join('\n'), /stage=plan_requeue reason=changed/);
});

test('uncertain archive is kept for manual verification and never replayed', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready([]);
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  f.control.archive = async () => { throw new Error('SYNTHETIC_SECRET', { cause: 'PRIVATE_BODY' }); };
  f.host.busy = false;
  await f.until(() => f.email().status === 'needs_you');
  assert.equal(f.email().result.archiveState, 'unconfirmed');
  await f.restart();
  await f.tick();
  assert.deepEqual(f.writes, ['Mvenue']);
  assert.match(f.logs.join('\n'), /stage=plan_archive reason=uncertain/);
  assert.doesNotMatch(f.logs.join('\n'), /PRIVATE_BODY|SYNTHETIC_SECRET/);
});

test('the owner’s own drafts and sent copies admit the changed thread version; anyone else’s mail is new mail', async () => {
  const box = { emailId: 'Mvenue', accountId: 'synthetic', mailboxIds: ['screener'], identity: 'a'.repeat(64) };
  const before = { sources: [{ ...box, version: 'b'.repeat(64) }], memberIds: ['Mvenue'] };
  const target = { accountId: 'synthetic', anchorId: 'Mvenue' };
  const calls = [];
  const mail = reviewMail(async (method, input, schema) => {
    assert.equal(method, 'inboxZeroOwnMessages');
    assert.equal(input.emailId, 'Mvenue');
    calls.push(input.emailIds);
    // Fastmail verifies these as the owner's drafts or sent copies. Mreceived is inbound mail from someone else.
    const own = input.emailIds.filter(id => ['Mdraft', 'Mforward', 'Msent'].includes(id) || id.startsWith('Mdraft'));
    return schema.parse({ own, others: input.emailIds.filter(id => !own.includes(id))
      .map(id => ({ id, ...(id === 'Mreceived' ? { incoming: true } : {}), sender: { email: 'dana@example.com', name: 'Dana Example' } })),
    sentReplies: input.emailIds.filter(id => id === 'Msent').map(id => ({ id, sentAt: '2026-03-01T17:20:00Z' })) });
  });
  const after = memberIds => ({ sources: [{ ...box, version: 'c'.repeat(64) }], memberIds });
  assert.deepEqual(await mail.archiveSource(target, before, before), { status: 'unchanged' });
  assert.deepEqual(await mail.archiveSource(target, before, after(['Mdraft', 'Mforward', 'Mvenue'])), { status: 'unchanged' });
  // The owner sent the reply before the archive: the draft is gone and a sent copy joined.
  assert.deepEqual(await mail.archiveSource(target, before, after(['Msent', 'Mvenue'])), { status: 'unchanged' });
  assert.deepEqual(await mail.archiveSource(target, before, after(['Mdraft', 'Mreceived', 'Mvenue'])),
    { status: 'new_mail', incomingSender: 'Dana Example' });
  assert.deepEqual(await mail.archiveSource(target, before, after(['Msent', 'Muncertain', 'Mvenue'])),
    { status: 'new_mail', ownerReply: { id: 'Msent', sentAt: '2026-03-01T17:20:00Z' } });
  assert.deepEqual(await mail.archiveSource(target, before, after(['Muncertain', 'Mvenue'])), { status: 'new_mail' });
  assert.deepEqual(await mail.archiveSource(target, before, { ...after(['Mdraft', 'Mvenue']), sources: [{ ...box, identity: 'd'.repeat(64) }] }),
    { status: 'changed' });
  assert.deepEqual(await mail.archiveSource(target, { ...before, memberIds: ['Mold', 'Mvenue'] }, after(['Mdraft', 'Mvenue'])),
    { status: 'changed' });
  const many = Array.from({ length: 21 }, (_, index) => 'Mdraft' + index);
  assert.deepEqual(await mail.archiveSource(target, before, after([...many, 'Mvenue'])), { status: 'new_mail' });
  assert.deepEqual(calls.slice(0, 3), [['Mdraft', 'Mforward'], ['Msent'], ['Mdraft', 'Mreceived']]);
  assert.equal(calls.at(-1).length, 20);
});

test('registration retires a saved 006 review without replay and preserves legacy paged history', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE decision_deck_v1 (id INTEGER PRIMARY KEY, body TEXT NOT NULL); ${historyMigration}`);
  const sessionId = randomUUID();
  db.prepare('INSERT INTO decision_deck_v1 VALUES (1, ?)').run(JSON.stringify({ revision: 2,
    session: { id: sessionId, version: 6, phase: 'active', conversations: [{ status: 'done', emailIds: ['Mretired'], conversationId: 'Tretired' }] } }));
  db.prepare('INSERT INTO iz_review_sessions (session, started) VALUES (?, 1)').run(sessionId);
  db.prepare('INSERT INTO iz_review_history (session, body) VALUES (?, ?)').run(sessionId,
    JSON.stringify({ event: 'approval', proposalId: 'legacy-row' }));
  let rpc, dispose;
  const tools = new Map();
  registerDeck({
    storage: { database: () => db, migrate: (database, migrations) => migrations.forEach(sql => database.exec(sql)) },
    sdk: { plugins: { callRpc() { assert.fail('Cutover must not call providers'); } } },
    rpc: { register(_contract, handlers) { rpc = handlers; } },
    agents: { configure() {}, registerTool(tool) { tools.set(tool.name, tool); } },
    log: { warn() {} }, onDispose(fn) { dispose = fn; },
  }, async () => null);
  try {
    const context = { experimental_caller: { kind: 'client' } };
    assert.deepEqual(await rpc.deckRead(null, context), { revision: 0, session: null });
    assert.ok(tools.has('inbox_review_approve') && deckRpc.deckApprove);
    assert.equal(tools.has('inbox_review_submit'), false);
    // Done replaces Archive result in the UI and for agents.
    assert.ok(tools.has('inbox_review_done') && tools.has('inbox_review_reopen') && rpc.deckDone && rpc.deckReopen);
    assert.equal(tools.has('inbox_review_archive_result'), false);
    assert.equal(rpc.deckArchiveResult, undefined);
    assert.match((await tools.get('inbox_review_done').execute({}, {})).content[0].text, /Choose a Mailbox/);
    const read = async input => JSON.parse(await tools.get('inbox_review_history').execute(input, {}));
    const first = await read({ sessionId, limit: 1 });
    assert.equal(first.events[0].proposalId, 'legacy-row');
    const next = await read({ sessionId, after: first.nextAfter, limit: 1 });
    assert.deepEqual(next.events.map(row => [row.event, row.state]), [['closed', 'cutover']]);
  } finally {
    await dispose();
    db.close();
  }
});
