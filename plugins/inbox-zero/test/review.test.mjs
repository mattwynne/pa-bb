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

test('chat approval returns the same snapshot, drift continues, and status-only edits count as progress', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(historyMigration);
  const history = reviewHistory(db);
  const f = fixture(t, { history });
  await f.prepare();
  await f.ready();
  const input = f.decision(false);
  f.host.busy = true;
  const approved = await f.deck.approve(input, f.threadId);
  assert.equal(approved.inThread, true);
  assert.equal(approved.approved.archive, false);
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
  assert.equal(f.email().result.archiveState, 'not_run');
  assert.deepEqual(f.email().progress, { done: 3, total: 3 });
  assert.deepEqual(f.writes, []);
  const events = history.read({ sessionId: input.sessionId, limit: 100 }).events;
  assert.deepEqual(events.filter(event => event.event === 'plan_changed').map(event => event.current), [changed, reordered]);
  assert.ok(events.find(event => event.event === 'plan_ready'));
  assert.equal(events.find(event => event.event === 'plan_approved').archive, false);
  assert.equal(events.find(event => event.event === 'archive_outcome').archiveState, 'not_run');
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

for (const [name, change, reason] of [
  ['mailbox membership', f => { f.control.member = false; f.control.stray.push({ ...venueRow, emailId: 'Mnew' }); }, 'membership_changed'],
  ['source', f => { f.control.identity = 'changed'; }, 'source_changed'],
  ['related mail', f => { f.control.related.push({ original: { id: 'Mrelated' } }); }, 'related_changed'],
]) test('archive holds when ' + name + ' changes', async t => {
  const f = fixture(t);
  await f.prepare();
  await f.ready();
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  change(f);
  f.steps(venue, 'completed');
  f.host.busy = false;
  await f.until(() => f.email().status === 'needs_you');
  assert.equal(f.email().result.archiveState, 'not_run');
  assert.deepEqual(f.writes, []);
  assert.match(f.logs.join('\n'), new RegExp('stage=plan_archive reason=' + reason));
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

test('a partial move out of the folder still needs the owner', async t => {
  const f = fixture(t, { rows: [venueRow, { ...venueRow, emailId: 'Mvenue2' }] });
  await f.prepare();
  assert.equal(f.email().emailCount, 2);
  await f.ready([]);
  f.host.busy = true;
  await f.deck.approve(f.decision(), f.threadId);
  f.control.gone.add('Mvenue');
  f.host.busy = false;
  await f.until(() => f.email().status === 'needs_you');
  assert.equal(f.email().result.archiveState, 'not_run');
  assert.deepEqual(f.writes, []);
  assert.match(f.logs.join('\n'), /stage=plan_archive reason=membership_changed/);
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

test('the owner’s own drafts and sent copies admit the changed thread version, but received mail does not', async () => {
  const box = { emailId: 'Mvenue', accountId: 'synthetic', mailboxIds: ['screener'], identity: 'a'.repeat(64) };
  const before = { sources: [{ ...box, version: 'b'.repeat(64) }], memberIds: ['Mvenue'] };
  const target = { accountId: 'synthetic', anchorId: 'Mvenue' };
  const calls = [];
  const mail = reviewMail(async (method, input, schema) => {
    assert.equal(method, 'inboxZeroOwnMessages');
    assert.equal(input.emailId, 'Mvenue');
    calls.push(input.emailIds);
    // Fastmail verifies these as the owner's drafts or sent copies. Mreceived is inbound mail from someone else.
    return schema.parse({ own: input.emailIds.filter(id => ['Mdraft', 'Mforward', 'Msent'].includes(id)) });
  });
  const after = memberIds => ({ sources: [{ ...box, version: 'c'.repeat(64) }], memberIds });
  assert.equal(await mail.archiveSource(target, before, after(['Mdraft', 'Mforward', 'Mvenue'])), true);
  // The owner sent the reply before the archive: the draft is gone and a sent copy joined.
  assert.equal(await mail.archiveSource(target, before, after(['Msent', 'Mvenue'])), true);
  assert.equal(await mail.archiveSource(target, before, after(['Mdraft', 'Mreceived', 'Mvenue'])), false);
  assert.equal(await mail.archiveSource(target, before, { ...after(['Mdraft', 'Mvenue']), sources: [{ ...box, identity: 'd'.repeat(64) }] }), false);
  assert.equal(await mail.archiveSource(target, { ...before, memberIds: ['Mold', 'Mvenue'] }, after(['Mdraft', 'Mvenue'])), false);
  const many = Array.from({ length: 21 }, (_, index) => 'Mdraft' + index);
  assert.equal(await mail.archiveSource(target, before, after([...many, 'Mvenue'])), false);
  assert.deepEqual(calls, [['Mdraft', 'Mforward'], ['Msent'], ['Mdraft', 'Mreceived']]);
});

test('registration retires 005 without replay and preserves legacy paged history', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE decision_deck_v1 (id INTEGER PRIMARY KEY, body TEXT NOT NULL); ${historyMigration}`);
  const sessionId = randomUUID();
  db.prepare('INSERT INTO decision_deck_v1 VALUES (1, ?)').run(JSON.stringify({ revision: 2,
    session: { id: sessionId, phase: 'active', conversations: [{ status: 'applying', apply: { started: true } }] } }));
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
    assert.deepEqual(await rpc.deckRead(null, context), { revision: 3, session: null });
    assert.ok(tools.has('inbox_review_approve') && deckRpc.deckApprove);
    assert.equal(tools.has('inbox_review_submit'), false);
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
