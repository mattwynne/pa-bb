import assert from 'node:assert/strict';
import test from 'node:test';
import { late } from '../application/late.ts';
import { actionOperations, type ActionChangeInput, type ActionPorts } from '../application/action-operations.ts';
import { pluginRequestOperations, type PluginRequestPorts } from '../application/plugin-requests.ts';

const signal = new AbortController().signal;
const target = { kind: 'project' as const, source: 'vault', id: 'project-fence' };
const admitted = { withWrite: <T>(run: () => Promise<T>) => run() };

function actions(overrides: Partial<ActionPorts<ActionChangeInput>> = {}) {
  let now = 1_000;
  const changes: unknown[] = [];
  const ports = {
    ...admitted, lifetime: signal, imported: () => true, owner: () => 'project-fence', hold: () => undefined,
    view: () => ({ text: '- [ ] Paint the fence', hash: 'v1', ids: ['action-1'] }),
    text: { list: () => [{ line: 1, text: 'Paint the fence', status: 'todo', complete: false }],
      prepare: () => ({ state: 'ready', action: 'Paint the fence' }), split: (text: string) => ({ body: text, names: [] }) },
    convert: () => ({ state: 'applied', project: { id: 'project-paint' } }), prefixEmoji: async () => undefined,
    change: (_id: string, _target: unknown, change: unknown) => { changes.push(change); return 'local'; },
    newOperationId: () => 'op', newToken: () => 'token', now: () => now, diagnose: () => undefined,
    ...overrides,
  } as unknown as ActionPorts<ActionChangeInput>;
  return { operations: actionOperations(ports), changes, at: (time: number) => { now = time; } };
}

test('starting an Action thread before BB thread starts are bound fails loudly and changes nothing', async () => {
  const threads = late<ReturnType<ActionPorts<ActionChangeInput>['threads']>>('action thread start');
  const { operations, changes } = actions({ threads: threads.get });
  await assert.rejects(operations.startThread({ ...target, requestId: 'r1', version: 'v1', line: 1 }, signal),
    { message: 'GTD action thread start was used before it was bound.' });
  assert.deepEqual(changes, []);
  let started = 0;
  threads.bind({ start: async () => { started++; return { threadId: 'thr_1' }; } });
  assert.deepEqual(await operations.startThread({ ...target, requestId: 'r1', version: 'v1', line: 1 }, signal), { threadId: 'thr_1' });
  assert.equal(started, 1);
});

test('a plugin request before the queue is bound fails loudly and accepts nothing', async () => {
  const queue = late<ReturnType<PluginRequestPorts['queue']>>('plugin request queue');
  let created = 0;
  const requests = pluginRequestOperations({ ...admitted, queue: queue.get, closing: () => false,
    createProject: () => { created++; return { state: 'applied' }; } } as unknown as PluginRequestPorts);
  const request = { requestId: 'r1', kind: 'add_action' as const, target, text: 'Paint the fence' };
  await assert.rejects(requests.submit('inbox-zero', request, signal), { message: 'GTD plugin request queue was used before it was bound.' });
  assert.throws(() => requests.outcome('inbox-zero', 'r1'), { message: 'GTD plugin request queue was used before it was bound.' });
  assert.throws(() => requests.commitState('inbox-zero', 'r1'), { message: 'GTD plugin request queue was used before it was bound.' });
  assert.equal(created, 0);
});

test('a conversion undo restores just inside its 60 seconds and is unavailable from then on, by the clock port', async () => {
  for (const [elapsed, state, restored] of [[59_999, 'restored', 1], [60_000, 'unavailable', 0]] as const) {
    const { operations, changes, at } = actions();
    const converted = await operations.convertToProject({ ...target, line: 1, version: 'v1', name: 'Paint' }, signal);
    assert.deepEqual(converted, { state: 'converted', id: 'project-paint', undoToken: 'token' });
    at(1_000 + elapsed);
    assert.deepEqual(await operations.restoreConverted({ undoToken: 'token' }, signal), { state });
    assert.equal(changes.length, restored);
    // A token is used once, whatever it answered.
    assert.deepEqual(await operations.restoreConverted({ undoToken: 'token' }, signal), { state: 'unavailable' });
  }
});
