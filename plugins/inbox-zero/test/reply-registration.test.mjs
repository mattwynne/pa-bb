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
      assert.equal(payload.kind, 'capture');
      assert.equal(payload.preview.original.url, bulletin.url);
      assert.equal(payload.preview.recipient, source.correspondent);
      return allowed ? { outcome: 'submitted', value: true } : { outcome: 'cancelled' };
    } },
    sdk: { plugins: { async callRpc({ method, input }) {
      switch (method) {
        case 'inboxZeroReplySource': return { accountId, emailId: bulletin.id, source };
        case 'listContexts': return { source: { id: target.source }, names: ['Waiting For'], complete: true };
        case 'readNoteActions': return { version: hash(), actions };
        case 'changeNoteAction':
          assert.equal(allowed, true);
          assert.equal(input.change.operation, 'add');
          assert.match(input.change.text, /\[Incoming email\]/);
          actions.push({ line: 1, text: input.change.text, status: 'todo' }); receipts.add(input.operationId);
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
    const request = async () => JSON.parse(await tool.execute({ operation: 'capture', reply },
      { threadId: 'thr_fixture', signal: AbortSignal.timeout(5000) }));
    assert.throws(() => rpcs.replyList(null, { experimental_caller: { kind: 'plugin' } }), /Use Inbox Zero reply review/);
    assert.deepEqual(await request(), { status: 'cancelled' });
    assert.deepEqual(actions, []);
    allowed = true;
    const capture = await request();
    assert.equal(actions.length, 1);
    assert.equal(capture.actionStatus, 'todo');
    assert.equal(capture.sent, undefined);
    assert.equal(review.view().decisions[0].replyVerified, true);
    assert.deepEqual(fx.archives, [bulletin.id]);
  } finally { await dispose(); await review.close(); fx.close(); }
});
