import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { CloudError } from '../core/ports.ts';
import type { Mirror } from '../core/ports.ts';
import { FakeCloudProvider, MemoryState } from './fakes.ts';

const privateData = 'SYNTHETIC_PRIVATE_SENTINEL';
const updater = { experimental_caller: { kind: 'plugin' as const, pluginId: 'pa-updates' } };
const runId = '11111111-1111-4111-8111-111111111111';
const mirror = (id: string, state: Partial<Mirror> = {}): Mirror => ({
  id, folder: { id: privateData, name: 'Same folder name', ancestors: [privateData] },
  initialized: true, enabled: false, phase: 'paused', failure: null, blocker: null, lastSuccess: null, ...state,
});

async function fixture(mirrors: Mirror[], connected = true) {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const { behavior, inspection, lifecycle } = host.harness;
  const provider = new FakeCloudProvider();
  const repository = new MemoryState();
  repository.value.connected = connected;
  repository.value.mirrors = mirrors;
  await plugin(host.bb, { provider, repository });
  for (let attempt = 0; connected && attempt < 20; attempt++) {
    if ((await behavior.callRpc('status', null) as { connectionCheck: string }).connectionCheck === 'verified') break;
    await new Promise(resolve => setImmediate(resolve));
  }
  function decode(text: string, stderr = '') {
    assert.doesNotMatch(text + stderr, new RegExp(privateData));
    return JSON.parse(text);
  }
  const cli = async (action: string, folderId?: string, signal?: AbortSignal) => {
    const result = await behavior.runCli(['folder', action, '--json', ...(folderId === undefined ? [] : ['--folder-id', folderId])], { signal });
    return { code: result.exitCode, value: decode(result.stdout!, result.stderr) };
  };
  const tool = inspection.registrations.agentTools.find(tool => tool.name === 'icloud_folder_control')!;
  assert.ok(tool);
  const agent = async (action: string, folderId: string) => {
    const input = tool.parse({ action, folderId });
    assert.ok(input.ok);
    const response = await tool.execute(input.value, { threadId: 'test-thread', projectId: 'test-project', signal: new AbortController().signal });
    assert.ok(typeof response === 'object' && response.content[0].type === 'text');
    const value = decode(response.content[0].text);
    assert.equal(response.isError, !value.ok);
    return value;
  };
  return { behavior, repository, provider, cli, agent, tool, inspection, close: () => lifecycle.dispose() };
}

test('agent and CLI control only the exact configured mirror', async () => {
  const f = await fixture([mirror('obsidian'), mirror('other', { enabled: true, phase: 'ready' })]);
  try {
    const originalOther = f.repository.value.mirrors[1];
    assert.deepEqual((await f.cli('list')).value.folders.map((m: Mirror) => m.id), ['obsidian', 'other']);
    for (const id of ['obs', 'Obsidian', ' obsidian', 'Same folder name', privateData]) {
      const result = await f.cli('resume', id);
      assert.equal(result.code, 1);
      assert.equal(result.value.error.code, 'invalid_selection');
    }
    assert.equal(f.tool.parse({ action: 'resume', folderId: 'obsidian', updateJob: runId }).ok, false);
    assert.equal(f.tool.parse({ action: 'restore', folderId: 'obsidian' }).ok, false);
    assert.equal((await f.cli('resume')).value.error.code, 'missing_required');
    const resumed = await f.agent('resume', 'obsidian');
    assert.equal(resumed.action, 'resume');
    assert.equal(resumed.folder.id, 'obsidian');
    assert.equal(resumed.folder.phase, 'ready');
    assert.equal(resumed.folder.enabled, true);
    assert.equal(f.provider.synced, 0, 'healthy Resume enables scheduling');
    const paused = await f.cli('pause', 'obsidian');
    assert.equal(paused.code, 0);
    assert.equal(paused.value.action, 'pause');
    assert.equal(paused.value.folder.phase, 'paused');
    assert.equal(paused.value.folder.enabled, false);
    assert.deepEqual((await f.agent('status', 'obsidian')).folder, paused.value.folder);
    assert.deepEqual(f.repository.value.mirrors[1], originalOther);
  } finally { await f.close(); }
});

test('Pause returns the running phase until an admitted sync finishes', async () => {
  const f = await fixture([mirror('running', { enabled: true, phase: 'ready' })]);
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const release = new Promise<void>(resolve => { finish = resolve; });
  f.provider.synchronize = async () => { enter(); await release; };
  const running = f.behavior.runSchedule('selected-folder-sync');
  try {
    await entered;
    const paused = await f.agent('pause', 'running');
    assert.equal(paused.folder.enabled, false);
    assert.equal(paused.folder.phase, 'running');
    assert.equal((await f.cli('resume', 'running')).value.error.code, 'busy');
    finish();
    await running;
    assert.equal((await f.agent('status', 'running')).folder.phase, 'paused');
  } finally { finish(); await running; await f.close(); }
});

test('ambiguous configured IDs refuse reads and changes', async () => {
  const f = await fixture([mirror('duplicate'), mirror('duplicate')]);
  try {
    assert.equal((await f.cli('status', 'duplicate')).value.error.code, 'invalid_selection');
    assert.equal((await f.agent('resume', 'duplicate')).error.code, 'invalid_selection');
    assert.equal(f.provider.synced, 0);
    assert.ok(f.repository.value.mirrors.every(item => !item.enabled));
  } finally { await f.close(); }
});

test('folder controls respect holds, retained copies, and action eligibility', async () => {
  const f = await fixture([
    mirror('paused'),
    mirror('retained', { phase: 'retained' }),
    mirror('new', { initialized: false }),
    mirror('failed', { phase: 'failed', failure: 'sync_failed' }),
    mirror('critical', { phase: 'failed', failure: 'recovery_required', blocker: 'rebuild' }),
    mirror('reconnect', { phase: 'failed', failure: 'authentication', blocker: 'reconnect' }),
    mirror('scheduled', { enabled: true, phase: 'failed', failure: 'sync_failed' }),
  ]);
  try {
    const before = structuredClone(f.repository.value.mirrors);
    for (const [action, id, code] of [
      ['pause', 'retained', 'invalid_selection'],
      ['resume', 'new', 'invalid_selection'],
      ['resume', 'failed', 'invalid_selection'],
      ['retry', 'paused', 'recovery_required'],
      ['retry', 'critical', 'recovery_required'],
      ['retry', 'reconnect', 'recovery_required'],
      ['retry', 'scheduled', 'busy'],
    ]) {
      assert.equal((await f.agent(action, id)).error.code, code);
    }
    assert.deepEqual(f.repository.value.mirrors, before);
    assert.equal((await f.cli('resume', 'paused', AbortSignal.abort())).value.error.code, 'busy');
    assert.equal((await f.behavior.runCli(['maintenance', 'pause', '--run-id', runId])).exitCode, 0);
    assert.equal((await f.agent('resume', 'paused')).error.code, 'busy');
    assert.equal((await f.agent('retry', 'failed')).error.code, 'busy');
    assert.equal((await f.cli('pause', 'scheduled')).value.folder.retryPending, false);
    assert.equal((await f.behavior.runCli(['maintenance', 'restore', '--run-id', runId])).exitCode, 0);
    assert.equal((await f.agent('status', 'scheduled')).folder.enabled, false);
    await f.behavior.callRpc('pause', { updateJob: runId }, updater);
    assert.equal((await f.agent('resume', 'paused')).error.code, 'busy');
    assert.equal((await f.agent('retry', 'failed')).error.code, 'busy');
    await f.behavior.callRpc('enable', { updateJob: runId }, updater);
    assert.equal((await f.agent('resume', 'reconnect')).folder.phase, 'ready');
    assert.equal((await f.agent('status', 'scheduled')).folder.failure, 'sync_failed');
    const retried = await f.cli('retry', 'scheduled');
    assert.equal(retried.value.action, 'retry');
    assert.equal(retried.value.folder.phase, 'ready');
    assert.equal(retried.value.folder.failure, null);
    assert.equal(f.provider.prepared, 0);
    assert.equal(f.provider.synced, 2);
  } finally { await f.close(); }
});

test('refusals, persistence errors, and sync failures keep diagnostics bounded', async () => {
  const f = await fixture([mirror('failed', { phase: 'failed', failure: 'capacity', blocker: 'capacity' })]);
  try {
    await f.agent('resume', privateData);
    const save = f.repository.save.bind(f.repository);
    f.repository.save = async () => { throw new Error(privateData, { cause: { token: privateData, body: privateData } }); };
    const uncertain = await f.cli('pause', 'failed');
    assert.equal(uncertain.code, 1);
    assert.deepEqual(Object.keys(uncertain.value), ['ok', 'action', 'error']);
    assert.equal(uncertain.value.error.code, 'unknown');
    f.repository.save = save;

    f.provider.synchronize = async () => {
      const error = new CloudError('capacity', { kind: 'command_exit', exitCode: 8 });
      throw Object.assign(error, { message: privateData, cause: { body: privateData, token: privateData } });
    };
    const attempted = await f.agent('retry', 'failed');
    assert.equal(attempted.ok, true);
    assert.equal(attempted.action, 'retry');
    assert.equal(attempted.folder.phase, 'failed');
    assert.equal(attempted.folder.blocker, 'capacity');
    assert.equal(attempted.folder.retryPending, false);

    const logs = JSON.stringify(f.inspection.logEntries);
    assert.match(logs, /iCloud folder_control\/resume invalid_selection/);
    assert.match(logs, /iCloud folder_control\/pause unknown/);
    assert.match(logs, /iCloud sync\/checking capacity run=\d+ evidence=command_exit exit=8/);
    assert.doesNotMatch(logs, new RegExp(privateData));
  } finally { await f.close(); }

  const disconnected = await fixture([mirror('paused')], false);
  try {
    assert.equal((await disconnected.agent('resume', 'paused')).error.code, 'authentication');
    assert.equal((await disconnected.cli('pause', 'paused')).value.folder.phase, 'paused');
  } finally { await disconnected.close(); }
});
