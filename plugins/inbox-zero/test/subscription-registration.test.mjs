import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, accountId, bulletin, folder } from '../features/support/fixture.mjs';
import { registerSubscriptions } from '../subscriptions.ts';

test('agent and dashboard share the exact issue and agent dispatch requires BB confirmation', async () => {
  const fx = fixture();
  const review = fx.restart();
  const candidate = { listId: 'school.news.example', method: 'mailto', fingerprint: 'a'.repeat(64) };
  const context = { threadId: 'thr_fixture', signal: AbortSignal.timeout(5000) };
  const caller = kind => ({ experimental_caller: { kind } });
  const rpcs = {};
  let tool, dispose, dispatched = 0, allowed = false;
  let receipt;
  registerSubscriptions({
    onDispose(fn) { dispose = fn; },
    rpc: { register(_, handlers) { Object.assign(rpcs, handlers); } },
    agents: { registerTool(value) { tool = value; } },
    ui: { requestInput: async ({ payload, rendererId }) => {
      assert.equal(rendererId, 'confirm-subscription');
      assert.equal(payload.original.url, bulletin.url);
      if (payload.kind === 'unsubscribe') {
        assert.equal(payload.listId, candidate.listId);
        assert.equal(payload.method, candidate.method);
        assert.equal('fingerprint' in payload, false);
      } else assert.equal(payload.receipt.draftMayRemain, true);
      return allowed ? { outcome: 'submitted', value: true } : { outcome: 'cancelled' };
    } },
    sdk: { plugins: { async callRpc({ pluginId, input, method }) {
      assert.equal(pluginId, 'email-unsubscribe');
      const { account, emailId } = input;
      assert.equal(account, accountId);
      if (method === 'unsubscribeReviewInspect') return { candidate, reason: 'verified', ...(receipt && emailId === bulletin.id ? { receipt } : {}) };
      assert.equal(method, 'unsubscribeReviewApply'); assert.equal(emailId, bulletin.id);
      assert.equal(input.fingerprint, candidate.fingerprint);
      dispatched++;
      receipt = { status: 'unverified', reason: 'send_unverified', method: 'mailto', draftMayRemain: true };
      return receipt;
    } } },
  }, fx.store, review.withReviewLock, fx.ports, review.resumeSubscriptionArchive);
  const input = { accountId, emailId: bulletin.id };
  const action = async operation => JSON.parse(await tool.execute({ operation, email: input }, context));
  try {
    assert.throws(() => rpcs.subscriptionsRead(null, caller('plugin')), /Use Inbox Zero subscription review/);
    await rpcs.subscriptionsStart({ accountId, mailboxId: folder, order: 'oldest' }, caller('client'));
    assert.deepEqual(await action('unsubscribe'), { status: 'cancelled' });
    assert.equal(dispatched, 0);
    allowed = true;
    assert.equal((await action('unsubscribe')).email[0].status, 'unverified');
    assert.deepEqual(await action('unsubscribe'), { status: 'unavailable' });
    assert.equal((await action('inspect')).receipt.draftMayRemain, true);
    const state = await action('close');
    assert.equal(state.email[0].status, 'kept');
    assert.equal(state.email[1].status, 'discovered');
    assert.equal(dispatched, 1);
  } finally { dispose(); await review.close(); }
});

test('browsing does not own mail and a deliberate decision survives paging, folder changes and restart', async () => {
  const fx = fixture({ durable: true });
  const source = await fx.ports.readSource(accountId, bulletin.id);
  const standing = { operationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', status: 'queued', paths: [folder],
    plan: { ...source, expectedMailboxIds: [folder], filing: 'standing' } };
  const state = fx.store.read();
  state.sources['mail:' + accountId] = { ['mail:' + bulletin.id]: { scout: 'pending', standing } };
  fx.store.save(state);
  const { subscriptionService, subscriptionOwnsSource } = await import('../subscriptions.ts');
  const { correction } = await import('../features/support/fixture.mjs');
  const ref = { accountId, emailId: bulletin.id };
  const other = { accountId, emailId: correction.id };
  const scope = { accountId, mailboxId: folder, order: 'oldest' };
  const candidate = { listId: 'school.news.example', method: 'mailto', fingerprint: 'a'.repeat(64) };
  const ports = {
    ...fx.ports,
    queue: async ({ mailboxId }, offset) => mailboxId === folder && !offset ? [bulletin.id, correction.id, 'M3', 'M4', 'M5'] : [],
    inspect: async () => ({ candidate, reason: 'verified' }),
    apply: async () => assert.fail('Unexpected unsubscribe'),
  };
  let service = fx.restart();
  const start = () => subscriptionService(fx.store, service.withReviewLock, ports, service.resumeSubscriptionArchive);
  let subscriptions = start();
  try {
    const discovered = await subscriptions.start(scope);
    const entries = () => fx.store.read().sources['mail:' + accountId];
    assert.equal(discovered.email[0].status, 'discovered');
    assert.equal(subscriptionOwnsSource(entries()['mail:' + bulletin.id]), false);
    assert.equal(entries()['mail:' + bulletin.id].standing.status, 'queued');
    await subscriptions.begin(ref);
    await subscriptions.begin(other);
    assert.equal(subscriptionOwnsSource(entries()['mail:' + bulletin.id]), true);
    await service.recover();
    assert.equal(fx.archiveDispatches, 0);
    assert.equal(entries()['mail:' + bulletin.id].standing.status, 'queued');
    assert.deepEqual((await subscriptions.next()).unresolved.map(item => item.emailId), [bulletin.id, correction.id]);
    await subscriptions.start({ ...scope, mailboxId: 'Elsewhere' });
    await service.close();
    service = fx.restart();
    subscriptions = start();
    await service.recover();
    assert.deepEqual(subscriptions.view().unresolved.map(item => item.emailId), [bulletin.id, correction.id]);
    assert.equal(fx.archiveDispatches, 0);
    await subscriptions.keep(ref);
    assert.deepEqual(subscriptions.view().unresolved.map(item => item.emailId), [correction.id]);
    assert.equal(fx.archiveDispatches, 1);
    assert.equal(entries()['mail:' + bulletin.id].standing.status, 'confirmed');
    assert.equal(entries()['mail:' + correction.id].subscription.status, 'open');
  } finally { await service.close(); fx.close(); }
});

test('settling an open subscription does not replay an uncertain archive', async () => {
  const fx = fixture({ durable: true });
  const service = fx.restart();
  const source = await fx.ports.readSource(accountId, bulletin.id);
  const ref = { accountId, emailId: bulletin.id };
  const state = fx.store.read();
  state.sources['mail:' + accountId] = { ['mail:' + bulletin.id]: {
    scout: 'failed',
    archive: { operationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', status: 'uncertain', dependency: [],
      plan: { ...source, expectedMailboxIds: [folder], filing: 'review' } },
  } };
  fx.store.save(state);
  const { subscriptionService } = await import('../subscriptions.ts');
  const subscriptions = subscriptionService(fx.store, service.withReviewLock, {
    ...fx.ports,
    inspect: async () => ({ candidate: { listId: 'school.news.example', method: 'web', fingerprint: 'a'.repeat(64) }, reason: 'verified' }),
    apply: async () => assert.fail('Unexpected unsubscribe'),
  }, service.resumeSubscriptionArchive);
  try {
    await subscriptions.start({ accountId, mailboxId: folder, order: 'oldest' });
    await subscriptions.begin(ref);
    await subscriptions.keep(ref);
    assert.equal(fx.archiveDispatches, 0);
    assert.equal(fx.store.read().sources['mail:' + accountId]['mail:' + bulletin.id].archive.status, 'uncertain');
  } finally { await service.close(); fx.close(); }
});
