import { seed009 } from './pipeline-seed.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { registerDeck } from '../deck-registration.ts';
import { triageDecisions } from '../triage-decisions.ts';
import { planFixture, venue } from './plan-fixture.mjs';

const address = { vaultId: 'synthetic', path: 'Journal/Email Triage Decisions.md' };
const hash = text => createHash('sha256').update(text).digest('hex');
const begin = patch => ({ action: 'begin', operationId: randomUUID(), emailId: 'Msynthetic', conversationId: 'Tsynthetic',
  folder: 'Screener', decision: 'Archive the exact message and keep its sender routing.', basis: 'owner', ...patch });

function fixture(t, { state, sessionId, checklist, coachingRules } = {}) {
  const db = new DatabaseSync(':memory:');
  const warnings = [];
  const calls = [];
  const tools = new Map();
  let member = true;
  const source = state?.session.conversations[0]?.source;
  const thread = { originPluginId: 'inbox-zero', status: 'active' };
  let dispose;
  let configure;
  let rpc;
  function start() {
    registerDeck({
      storage: { database: () => db, migrate: (database, migrations) => migrations.forEach(sql => database.exec(sql)) },
      sdk: {
        plugins: { async callRpc(input) {
          const { pluginId, method, input: args } = input;
          calls.push({ pluginId, method, args });
          if (pluginId === 'checklist' && method === 'checklist_get') return { todos: checklist, pinned: true };
          if (pluginId === 'checklist' && method === 'checklist_progress')
            return Object.fromEntries(args.keys.map(key => [key, { total: checklist.length, done: checklist.filter(todo => todo.status === 'completed').length }]));
          if (pluginId === 'fastmail' && method === 'inboxZeroReviewMetadata') return {
            rows: args.emailIds.map(emailId => ({ emailId, conversationId: 'Tvenue', inFolder: member })),
          };
          if (pluginId === 'fastmail' && method === 'inboxZeroReviewConversation') return { rows: [] };
          if (pluginId === 'fastmail' && source) {
            const row = source.sources[0];
            if (method === 'inboxZeroOriginal') return { ...row, original: source.mail.message };
            if (method === 'readMailConversation') return { ...row, conversationId: 'Tvenue', memberIds: ['Mvenue'] };
            if (method === 'previewArchive') return { ...row, conversationId: 'Tvenue' };
          }
          throw new Error('SYNTHETIC_PRIVATE_PAYLOAD');
        } },
        threads: {
          async get() { return thread; },
          async getPluginMetadata() { return { inboxReviewSession: sessionId, inboxReviewConversation: 'Tvenue' }; },
          queuedMessages: { async list() { return []; } },
          interactions: { async list() { return []; } },
        },
      },
      pluginId: 'inbox-zero',
      rpc: { register(_contract, handlers) { rpc = handlers; } },
      agents: { configure(fn) { configure = fn; }, registerTool(tool) { tools.set(tool.name, tool); } },
      log: { warn(message) { warnings.push(message); } }, onDispose(fn) { dispose = fn; },
    }, async () => null, async () => ({}), () => coachingRules ?? null);
  }
  if (state) {
    seed009(db, state);
  }
  start();
  if (coachingRules) db.prepare('INSERT INTO iz_coach_lanes(session,parent,project,vaultId,rulesFolder,directory,enabled) VALUES (?,?,?,?,?,?,1)')
    .run(sessionId, state.session.parentThreadId, 'proj_personal', coachingRules.vaultId, coachingRules.rulesFolder, '');
  t.after(async () => { await dispose(); db.close(); });
  return { db, warnings, calls, thread, context: metadata => configure({ pluginMetadata: metadata }),
    rpc: (name, input) => rpc[name](input, { experimental_caller: { kind: 'client' } }),
    leaveMailbox() { member = false; },
    async restart() { await dispose(); start(); },
    async tool(name, input, threadId = 'synthetic-manual') {
      const tool = tools.get(name);
      const result = await tool.execute(tool.parameters.parse(input), { threadId });
      return typeof result === 'string' ? JSON.parse(result) : result;
    },
  };
}

test('Mailbox and Topics tools share the board’s last folder check and stage counts', async t => {
  const plan = planFixture();
  t.after(() => plan.deck.dispose());
  await plan.prepare();
  await plan.ready();
  const { sessionId } = plan.decision();
  const state = plan.store.read();
  state.session.folderCount = { at: Date.now(), total: 4 };
  const f = fixture(t, { state, sessionId, checklist: plan.control.todos });
  const list = await f.tool('inbox_review_mailboxes', {});
  assert.deepEqual(list, await f.rpc('deckMailboxes', null));
  const board = await f.tool('inbox_review_read', { sessionId });
  const ui = await f.rpc('deckRead', { sessionId });
  for (const key of ['reviewCounts', 'stageEmails', 'folderCount', 'discovery', 'activity']) {
    assert.deepEqual(board.session[key], list.mailboxes[0][key]);
    assert.deepEqual(board.session[key], ui.session[key]);
  }
  assert.equal(board.session.reviewCounts.now, 1);
  assert.equal(board.session.stageEmails.now, 1);
  assert.equal(board.session.folderCount.total, 4);
});

test('board and agent revise the same proposal and the agent receives only the newly approved list', async t => {
  const plan = planFixture();
  t.after(() => plan.deck.dispose());
  await plan.prepare();
  await plan.ready();
  const { sessionId, conversationId, requestId, fingerprint } = plan.decision();
  const scope = { sessionId, conversationId };
  const state = plan.store.read();
  state.session.parentThreadId = 'thr_coaching_parent';
  const f = fixture(t, { state, sessionId, checklist: plan.control.todos,
    coachingRules: { vaultId: 'synthetic', rulesFolder: 'Rules' } });
  const read = async () => (await f.tool('inbox_review_read', { sessionId })).session.conversations[0].card.plan;
  const revise = input => f.tool('inbox_review_revise_plan', { ...scope, ...input }, plan.threadId);
  let lesson;
  const approve = (fingerprint, learn = true) => f.tool('inbox_review_approve',
    { ...scope, requestId, fingerprint, archive: true, ...(learn && lesson && { lesson }) }, plan.threadId);
  await f.rpc('deckRevisePlan', { ...scope, fingerprint, change: { action: 'remove', index: 0 } });
  assert.equal((await read()).undoIndex, 0);
  assert.equal((await revise({ fingerprint, change: { action: 'undo' } })).isError, true);
  const text = 'Update the deposit action with the verified date.';
  await revise({ fingerprint: (await read()).fingerprints.archive, change: { action: 'edit', index: 0, text } });
  assert.equal((await approve(fingerprint)).isError, true);
  const currentFingerprint = (await read()).fingerprints.archive;
  const row = (await f.tool('inbox_review_read', { sessionId })).session.conversations[0];
  const wording = 'Suggest confirming the dates on routine venue notices, and ask about changes to the booking.';
  await f.rpc('deckReviseLesson', { ...scope, fingerprint: currentFingerprint, revision: row.lesson.revision,
    change: { action: 'propose', text: wording } });
  const currentLesson = (await f.tool('inbox_review_read', { sessionId })).session.conversations[0].lesson;
  lesson = { id: currentLesson.revision, text: currentLesson.text };
  const approved = await approve(currentFingerprint);
  assert.equal(approved.executeInThisTurn, true);
  assert.deepEqual(approved.steps, [text, venue[2]]);
  assert.equal(approved.archive, true);
  assert.equal(approved.learning, 'requested');
  assert.match(approved.instructions, /supersedes every earlier proposal/);
  assert.deepEqual(plan.control.todos.map(todo => todo.content), venue);
  assert.ok(f.calls.every(call => ['checklist', 'gtd', 'fastmail'].includes(call.pluginId)));
  const stored = JSON.parse(f.db.prepare('SELECT body FROM iz_pipelines WHERE id=?').get(sessionId).body);
  const receipt = stored.session.receipts[requestId];
  assert.equal(receipt.approval.fingerprint, currentFingerprint);
  assert.equal(receipt.approval.learn, true);
  assert.equal(receipt.example, undefined);
  assert.equal((await approve(receipt.approval.fingerprint)).executeInThisTurn, false);
  assert.equal((await approve(receipt.approval.fingerprint, false)).isError, true);
});

test('Inbox Zero gives the mailbox parent coaching and leaves topic conversations with mail tools', t => {
  const f = fixture(t);
  const session = randomUUID();
  const parent = f.context({ inboxReviewParent: session });
  assert.deepEqual(parent.tools, ['inbox_zero_coach', 'inbox_zero_coaching']);
  assert.deepEqual(parent.skills, ['inbox-zero-coaching']);
  const child = f.context({ inboxReviewSession: session, inboxReviewConversation: 'Tsynthetic', inboxReviewTopics: true });
  assert.ok(child.tools.includes('inbox_review_original'));
  assert.ok(!child.tools.some(name => name.startsWith('inbox_zero_coach')));
  assert.ok(f.context(undefined).tools.includes('inbox_zero_coaching'));
});

test('manual triage confirms a pending decision before effects and recovers by UUID across restart', async t => {
  const f = fixture(t);
  const input = begin();
  const record = value => f.tool('inbox_zero_triage_record', value);
  const read = value => f.tool('inbox_zero_triage_read', value);
  const get = () => read({ action: 'get', operationId: input.operationId });
  assert.deepEqual(await get(), { status: 'not_found' });
  f.db.exec("CREATE TRIGGER simulate_failure BEFORE INSERT ON iz_triage_targets BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_PRIVATE_DB_CONTENT'); END;");
  const failed = await record(input);
  assert.equal(failed.isError, true);
  assert.doesNotMatch(JSON.stringify(failed), /SYNTHETIC_PRIVATE/);
  assert.deepEqual(f.warnings, ['Inbox Zero stage=triage_record_begin reason=unconfirmed']);
  assert.deepEqual(await get(), { status: 'not_found' });
  f.db.exec('DROP TRIGGER simulate_failure');

  const pending = await record(input);
  assert.equal(pending.receipt, 'recorded');
  assert.equal(pending.entry.status, 'pending');
  // The provider write in this fixture leaves an uncertain reply.
  const effects = [];
  assert.equal((await get()).entry.operationId, input.operationId);
  effects.push('archive');
  const uncertain = { action: 'outcome', operationId: input.operationId, expectedRevision: 0,
    status: 'uncertain', evidence: 'Provider response interrupted. Inspect membership.' };
  assert.equal((await record(uncertain)).entry.revision, 1);
  await f.restart();
  assert.equal((await record(input)).receipt, 'existing');
  assert.equal((await record(uncertain)).receipt, 'existing');
  assert.equal((await record({ ...input, decision: 'Different effect.' })).isError, true);
  assert.deepEqual(await record(begin()), { receipt: 'unresolved', operationId: input.operationId });
  assert.equal((await read({ action: 'list', unresolved: true })).entries.length, 1);

  const verified = { ...uncertain, expectedRevision: 1, status: 'verified', evidence: 'Read-back shows Screener removed and other labels preserved.' };
  assert.equal((await record(verified)).entry.status, 'verified');
  assert.equal((await record({ ...uncertain, status: 'blocked' })).isError, true);
  const recovered = await get();
  assert.deepEqual(recovered.outcomes.map(value => value.status), ['uncertain', 'verified']);
  assert.deepEqual(effects, ['archive']);
  assert.deepEqual(await read({ action: 'list', unresolved: true }), { entries: [], nextBefore: null });
  const successor = await record(begin({ supersedes: input.operationId }));
  assert.equal(successor.entry.supersedes, input.operationId);
  const page = await read({ action: 'list', conversationIds: ['Tsynthetic'], limit: 1 });
  assert.equal(page.entries[0].operationId, successor.entry.operationId);
  assert.equal((await read({ action: 'list', conversationIds: ['Tsynthetic'], before: page.nextBefore })).entries[0].operationId,
    input.operationId);
  assert.deepEqual(f.calls, []);
});

test('historical text, source boundaries and pending operation recovery survive reload', async t => {
  const operationId = randomUUID();
  const bodies = [
    '# History\r\n' + 'a'.repeat(5987) + '🙂',
    'b'.repeat(34000) + '\r\n\r\n- Msynthetic · ' + operationId + ' · execution pending\r\n  Leave in Inbox.\r\n',
    '🙂'.repeat(18000),
  ];
  const f = fixture(t);
  const read = query => f.tool('inbox_zero_triage_read', query);
  assert.deepEqual(await read({ action: 'legacy' }), { status: 'not_imported' });

  const separator = '\n\n---\n\n';
  const saved = bodies.join(separator);
  const source = { ...address, hash: hash(saved), importedAt: 100 };
  const paths = [address.path, 'Journal/History part 2.md', 'Journal/History part 3.md'];
  let start = 0;
  const sources = bodies.map((body, index) => {
    const end = start + body.length;
    const span = { path: paths[index], hash: hash(body), start, end, bytes: Buffer.byteLength(body) };
    start = end + separator.length;
    return span;
  });
  // Seed the precise persisted format of an existing history snapshot.
  f.db.prepare('INSERT INTO iz_triage_legacy VALUES (1, ?, ?, ?, ?, ?)').run(address.vaultId, address.path, source.hash, saved, source.importedAt);
  f.db.prepare('INSERT INTO iz_triage_legacy_manifest VALUES (1, ?)').run(JSON.stringify(sources));
  await f.restart();

  const metadata = await read({ action: 'legacy', offset: saved.length });
  assert.deepEqual(metadata, { status: 'imported', source, sources, text: '', nextOffset: null });
  let copy = '';
  let offset = 0;
  do {
    const page = await read({ action: 'legacy', offset });
    assert.deepEqual(page.source, source);
    assert.deepEqual(page.sources, sources);
    copy += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(copy, saved);
  for (const [index, part] of sources.entries())
    assert.equal(copy.slice(part.start, part.end), bodies[index]);

  assert.match((await read({ action: 'list', emailIds: ['Msynthetic'] })).legacy.excerpts[0].excerpt, /execution pending/);
  assert.deepEqual((await read({ action: 'list', emailIds: ['Msyntheti'] })).legacy.excerpts, []);
  assert.equal((await read({ action: 'get', operationId })).status, 'legacy_evidence');
  const pending = begin({ action: 'recover_legacy', operationId });
  delete pending.basis;
  assert.equal((await f.tool('inbox_zero_triage_record', pending)).receipt, 'recovery_recorded');
  const context = triageDecisions(f.db).screeningContext('synthetic', 'Msynthetic', 'Tsynthetic');
  assert.equal(context.entries[0].status, 'pending');
  assert.match(context.legacy[0].excerpt, new RegExp(operationId));
  assert.ok(!f.context({ inboxReviewScreen: randomUUID() }).tools.includes('inbox_zero_triage_record'));
  const outcome = await f.tool('inbox_zero_triage_record', { action: 'outcome', operationId,
    expectedRevision: 0, status: 'verified', evidence: 'Read-back confirms the message stayed in Inbox.' });
  assert.equal(outcome.entry.status, 'verified');
  assert.deepEqual(f.calls, []);
});

test('Review approval and the shared decision commit together before the approved snapshot can execute', async t => {
  const plan = planFixture();
  t.after(() => plan.deck.dispose());
  await plan.prepare();
  await plan.ready();
  const input = plan.decision();
  const f = fixture(t, { state: plan.store.read(), sessionId: input.sessionId, checklist: plan.control.todos });
  const approve = value => f.tool('inbox_review_approve', value, plan.threadId);
  const decisions = () => f.tool('inbox_zero_triage_read', { action: 'list', emailIds: ['Mvenue'], accountId: 'synthetic' });
  const history = () => f.tool('inbox_review_history', { sessionId: input.sessionId });
  assert.equal((await approve({ ...input, archive: false })).isError, true);
  assert.deepEqual((await decisions()).entries, []);
  const priorHistory = await history();
  f.db.exec("CREATE TRIGGER simulate_failure BEFORE INSERT ON iz_triage_decisions BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_PRIVATE_DB_CONTENT'); END;");
  const failed = await approve(input);
  assert.equal(failed.isError, true);
  assert.doesNotMatch(JSON.stringify(failed) + f.warnings.join(' '), /SYNTHETIC_PRIVATE/);
  assert.deepEqual((await decisions()).entries, []);
  assert.deepEqual(await history(), priorHistory);
  assert.equal((await f.tool('inbox_review_read', {})).session.conversations[0].status, 'ready');

  f.db.exec('DROP TRIGGER simulate_failure');
  const approval = await approve(input);
  assert.equal(approval.executeInThisTurn, true, JSON.stringify({ approval, warnings: f.warnings }));
  const [entry] = (await decisions()).entries;
  assert.equal(entry.operationId, input.requestId);
  assert.equal(entry.status, 'applying');
  assert.equal(entry.fingerprint, input.fingerprint);
  assert.equal(entry.archive, true);
  assert.deepEqual(entry.steps, venue);
  assert.deepEqual(entry.covered, [{ conversationId: 'Tvenue', emailIds: ['Mvenue'] }]);
  await f.restart();
  assert.equal((await approve(input)).executeInThisTurn, false);
  assert.deepEqual((await decisions()).entries, [entry]);
  for (const todo of plan.control.todos) todo.status = 'completed';
  f.leaveMailbox();
  f.thread.status = 'idle';
  const deadline = Date.now() + 3500;
  let settled;
  do {
    await delay(30);
    [settled] = (await decisions()).entries;
  } while (settled.status !== 'done' && Date.now() < deadline);
  assert.equal(settled.status, 'done');
  assert.equal(settled.execution.archiveState, 'already_moved');
  assert.equal(settled.execution.progress.done, venue.length);
  assert.ok(f.calls.every(call => ['checklist', 'gtd', 'fastmail'].includes(call.pluginId)));
});
