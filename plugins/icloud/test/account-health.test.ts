import test from 'node:test';
import assert from 'node:assert/strict';
import { ICloudSync } from '../core/service.ts';
import { AccountUnavailable, CloudError } from '../core/ports.ts';
import type { Mirror } from '../core/ports.ts';
import { FakeCloudProvider, MemoryState } from './fakes.ts';

const mirror = (id: string): Mirror => ({
  id, folder: { id, name: id, ancestors: [] }, initialized: true, enabled: true,
  phase: 'ready', lastSuccess: '2026-01-01T00:00:00.000Z', failure: null, blocker: null,
});

test('shared outage spends no sibling retry budget and rechecks across restart beyond a day', async () => {
  const state = new MemoryState(); state.value.connected = true;
  state.value.mirrors = [mirror('one'), mirror('two'), mirror('three')];
  const provider = new FakeCloudProvider();
  const started: string[] = [];
  let now = Date.parse('2026-02-01T00:00:00Z'), down = true, probes = 0;
  provider.synchronize = async m => {
    started.push(m.id);
    if (down) throw new AccountUnavailable('unavailable');
  };
  provider.verifyConnection = async () => {
    probes++;
    if (down) throw new CloudError('provider_rejected');
  };
  const start = async () => {
    const sync = new ICloudSync(provider, state, () => new Date(now).toISOString(), () => 'unused', () => {});
    await sync.start(); return sync;
  };
  let sync = await start();
  await sync.tick();
  assert.deepEqual(started, ['one']);
  const retry = sync.status().accountRetry;
  await sync.stop(); sync = await start();
  assert.deepEqual(sync.status().accountRetry, retry);
  for (let minute = 0; minute < 25 * 60; minute++) { await sync.tick(); now += 60_000; }
  assert.equal(sync.status().connected, true);
  assert.ok(probes > 90 && probes < 115, 'rechecks settle at one every 15 minutes');
  assert.deepEqual(started, ['one']);
  assert.ok(sync.status().mirrors.every(m => m.phase === 'ready' && !m.retry && !m.blocker));
  down = false;
  now += 15 * 60_000;
  await sync.tick();
  assert.equal(sync.status().accountRetry, undefined);
  assert.deepEqual(started, ['one', 'one', 'two', 'three'], 'each eligible folder gets one turn per wake');
  await sync.stop();
});

test('renewal restores only enabled mirrors with proof and leaves explicit holds', async () => {
  const state = new MemoryState();
  const held = (id: string, enabled: boolean): Mirror => ({ ...mirror(id), enabled, phase: 'failed', failure: 'authentication', blocker: 'reconnect' });
  state.value.mirrors = [held('proved', true), held('legacy', true), held('paused', false),
    { ...mirror('guarded'), phase: 'failed', failure: 'deletion_guard', blocker: 'deletion_guard' }];
  const provider = new FakeCloudProvider();
  provider.answerChallenge = async () => ({ connected: true, verifiedBinding: true });
  Object.assign(provider, { canResumeAfterSignIn: (item: Mirror) => item.id === 'proved' });
  const sync = new ICloudSync(provider, state, () => new Date().toISOString(), () => 'unused', () => {});
  await sync.start();
  await sync.connect({ account: 'synthetic', password: 'private' });
  const renewed = await sync.answerChallenge('123456');
  assert.deepEqual(renewed.mirrors.map(m => m.blocker), [null, 'reconnect', 'reconnect', 'deletion_guard']);
  await sync.disconnect();
  assert.ok(sync.status().mirrors.every(m => !m.enabled));
  await sync.stop();
});

test('a dispatched failure keeps its own outcome while a failed root probe backs off the account', async () => {
  const state = new MemoryState(); state.value.connected = true;
  state.value.mirrors = [mirror('one'), mirror('two')];
  const provider = new FakeCloudProvider();
  provider.synchronize = async () => { throw new AccountUnavailable('sync_failed', { kind: 'command_exit', exitCode: 1 }, null, 'provider_rejected', true); };
  const sync = new ICloudSync(provider, state, () => new Date().toISOString(), () => 'unused', () => {});
  await sync.start(); await sync.tick();
  const result = sync.status();
  assert.equal(result.mirrors[0]!.failure, 'sync_failed');
  assert.equal(result.mirrors[0]!.lastFault?.evidence?.kind, 'command_exit');
  assert.equal(result.mirrors[0]!.retry, undefined);
  assert.equal(result.mirrors[1]!.phase, 'ready');
  assert.ok(result.accountRetry);
  await sync.stop();
});
