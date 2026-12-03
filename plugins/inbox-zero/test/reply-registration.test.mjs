import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { registerReply } from '../reply-registration.ts';
import { accountId, bulletin, fixture, folder, target } from '../features/support/fixture.mjs';

test('after user consent the reply tool captures and verifies the action without sending', async () => {
  const fx = fixture();
  fx.options.findings = [{ summary: 'Reply to the teacher', sourceIds: [bulletin.id] }];
  const review = fx.restart();
  await review.start({ accountId, mailboxId: folder, order: 'oldest' });
  await review.untilIdle();
  const source = { ...bulletin, correspondent: 'teacher@example.org', rfcId: 'incoming@example.org', identity: 'c'.repeat(64), mailboxIds: [folder] };
  let allowed = false, tool, dispose;
  let sent = [], responses = [];
  const rpcs = {};
  const actions = [], receipts = new Set();
  const hash = () => createHash('sha256').update(JSON.stringify(actions)).digest('hex');
  registerReply({
    rpc: { register(_, handlers) { Object.assign(rpcs, handlers); } },
    agents: { registerTool(value) { tool = value; } },
    background: { schedule(name, cron) { assert.deepEqual([name, cron], ['reply-evidence', '*/5 * * * *']); } },
    onDispose(fn) { dispose = fn; },
    ui: { async requestInput({ rendererId, payload }) {
      assert.equal(rendererId, 'confirm-inbox-zero-reply');
      if (payload.kind === 'capture') {
        assert.equal(payload.preview.original.url, bulletin.url);
        assert.equal(payload.preview.recipient, source.correspondent);
      } else {
        assert.equal(payload.kind, 'respond');
        assert.equal(payload.email.copyKey, responses[0].copyKey);
        assert.equal(payload.disposition.kind, 'promise');
      }
      return allowed ? { outcome: 'submitted', value: true } : { outcome: 'cancelled' };
    } },
    sdk: { plugins: { async callRpc({ method, input }) {
      switch (method) {
        case 'inboxZeroReplySource': return { accountId, emailId: bulletin.id, source };
        case 'inboxZeroReplyTrace':
          assert.equal(input.since, bulletin.receivedAt);
          return { sent, responses, drafts: [], incomplete: false };
        case 'listContexts': return { source: target.source, names: ['Waiting For'], complete: true };
        case 'readNoteActions': return { version: hash(), actions };
        case 'changeNoteAction':
          assert.equal(allowed, true);
          if (input.change.operation === 'add') actions.push({ line: actions.length + 1, text: input.change.text, status: 'todo' });
          else Object.assign(actions[input.change.line - 1], { status: input.change.status, ...(input.change.text ? { text: input.change.text } : {}) });
          receipts.add(input.operationId);
          return { outcome: 'saved_locally_pending_sync' };
        case 'noteEvidence': return { hash: hash(), receipt: receipts.has(input.operationId) ? 'saved_locally_pending_sync' : null };
        default: assert.fail('Unexpected operation ' + method);
      }
    } } },
  }, fx.store, review, { ports: fx.ports, targets: async () => ({ targets: [target], targetsComplete: true }) },
  AbortSignal.timeout(5000));
  try {
    const { id, revision } = review.view().decisions[0];
    const reply = { id, revision, emailId: bulletin.id, target, label: 'Reply to the teacher', waitFor: 'Get the time' };
    const context = { threadId: 'thr_fixture', signal: AbortSignal.timeout(5000) };
    const execute = async input => JSON.parse(await tool.execute(input, context));
    const request = () => execute({ operation: 'capture', reply });
    assert.throws(() => rpcs.replyList(null, { experimental_caller: { kind: 'plugin' } }), /Use Inbox Zero reply review/);
    assert.deepEqual(await request(), { status: 'cancelled' });
    assert.deepEqual(actions, []);
    allowed = true;
    const capture = await request();
    assert.equal(actions.length, 1);
    assert.match(actions[0].text, /\[Incoming email\]/);
    assert.equal(capture.actionStatus, 'todo');
    assert.equal(capture.sent, undefined);
    assert.equal(review.view().decisions[0].replyVerified, true);
    assert.deepEqual(fx.archives, [bulletin.id]);
    const email = (id, key) => ({ ...bulletin, id, copyKey: key.repeat(64), rfcId: id + '@example.org',
      url: bulletin.url.replace(bulletin.id, id) });
    sent = [email('Msentreply', 'f'), { ...email('Mzzcopy', 'f'), rfcId: 'Msentreply@example.org' }];
    responses = [email('Mpromise', 'e')];
    const check = await execute({ operation: 'check', id: { operationId: capture.operationId } });
    assert.equal(check.sent.id, 'Msentreply');
    assert.equal(check.waitingStatus, 'open');
    const response = { operationId: capture.operationId, emailId: responses[0].id,
      disposition: { kind: 'promise', due: '2026-12-02', summary: 'Will text on Wednesday.' } };
    allowed = false;
    assert.deepEqual(await execute({ operation: 'respond', response }), { status: 'cancelled' });
    assert.doesNotMatch(actions[1].text, /Promised/);
    allowed = true;
    await execute({ operation: 'respond', response });
    const history = await execute({ operation: 'list' });
    assert.equal(history.entries[0].promise.date, '2026-12-02');
    assert.equal(Object.hasOwn(history.entries[0].promise, 'missed'), false);
    assert.match(actions[1].text, /Promised by 2026-12-02/);
    assert.equal(actions.length, 2);
  } finally { await dispose(); await review.close(); fx.close(); }
});
