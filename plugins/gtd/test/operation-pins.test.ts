// Answers of the Action operations that are hard to reach through a front door: a thread start whose in-progress write
// fails, a conversion GTD had already made, the undo cap, an undo whose restore saves nothing, and the import's
// ownership evidence.
import assert from 'node:assert/strict';
import test from 'node:test';
import { GtdStopping } from '../domain/errors.ts';
import { actionOperations, type ActionChangeInput, type ActionPorts } from '../application/action-operations.ts';

const signal = new AbortController().signal;
const target = { kind: 'project' as const, source: 'vault', id: 'project-fence' };
const admitted = { withWrite: <T>(run: () => Promise<T>) => run() };

function actions(overrides: Partial<ActionPorts<ActionChangeInput>> = {}) {
  let now = 1_000, token = 0;
  const changes: unknown[] = [], prefixed: string[] = [];
  const ports = {
    ...admitted, lifetime: signal, imported: () => true, owner: () => 'project-fence', hold: () => undefined,
    view: () => ({ text: '- [ ] Paint the fence', hash: 'v1', ids: ['action-1'] }),
    text: { list: () => [{ line: 1, text: 'Paint the fence', status: 'todo', complete: false }],
      prepare: () => ({ state: 'ready', action: 'Paint the fence' }), split: (text: string) => ({ body: text, names: [] }) },
    convert: () => ({ state: 'applied', project: { id: 'project-paint' } }),
    prefixEmoji: async (id: string) => { prefixed.push(id); },
    change: (_id: string, _target: unknown, change: unknown) => { changes.push(change); return 'local'; },
    newOperationId: () => 'op', newToken: () => 'token-' + ++token, now: () => now, diagnose: () => undefined,
    ...overrides,
  } as unknown as ActionPorts<ActionChangeInput>;
  return { operations: actionOperations(ports), changes, prefixed, at: (time: number) => { now = time; } };
}

test('a thread start asks for a refresh when the in-progress write is not saved or fails', async () => {
  for (const [state, warning] of [
    ['unavailable', 'Thread started. Refresh the action to check its status.'],
    ['throws', 'Thread started. Refresh the action to check its status.'],
    ['local', undefined], ['unchanged', undefined],
  ] as const) {
    const { operations } = actions({
      change: () => { if (state === 'throws') throw new Error('store'); return state; },
      threads: () => ({ start: async (_input, _signal, workflow) => { await workflow.onCreated(); return { threadId: 'thr_1' }; } }),
    });
    assert.deepEqual(await operations.startThread({ ...target, requestId: 'r1', version: 'v1', line: 1 }, signal),
      warning ? { threadId: 'thr_1', actionStatusWarning: warning } : { threadId: 'thr_1' }, state);
  }
});

test('a conversion GTD had already made offers an undo but no emoji prefix; 128 undo windows are kept, oldest out first', async () => {
  const unchanged = actions({ convert: (() => ({ state: 'unchanged', project: { id: 'project-paint' } })) as never });
  assert.deepEqual(await unchanged.operations.convertToProject({ ...target, line: 1, version: 'v1', name: 'Paint' }, signal),
    { state: 'converted', id: 'project-paint', undoToken: 'token-1' });
  assert.deepEqual(unchanged.prefixed, []);
  const { operations, prefixed } = actions();
  for (let index = 0; index < 129; index++)
    await operations.convertToProject({ ...target, line: 1, version: 'v1', name: 'Paint' }, signal);
  assert.equal(prefixed.length, 129);
  assert.deepEqual(await operations.restoreConverted({ undoToken: 'token-1' }, signal), { state: 'unavailable' });
  assert.deepEqual(await operations.restoreConverted({ undoToken: 'token-2' }, signal), { state: 'restored' });
  assert.deepEqual(await operations.restoreConverted({ undoToken: 'token-129' }, signal), { state: 'restored' });
});

test('an undo whose restore saves nothing answers unavailable, and its token is spent', async () => {
  // An operation ID used for another change, an Action with the same words added meanwhile, a list no longer GTD's.
  for (const state of ['changed', 'invalid_section', 'unavailable'] as const) {
    let restoring = false;
    const { operations } = actions({ change: () => restoring ? state : 'local' });
    const { undoToken } = await operations.convertToProject({ ...target, line: 1, version: 'v1', name: 'Paint' }, signal) as { undoToken: string };
    restoring = true;
    assert.deepEqual(await operations.restoreConverted({ undoToken }, signal), { state: 'unavailable' }, state);
    restoring = false;
    assert.deepEqual(await operations.restoreConverted({ undoToken }, signal), { state: 'unavailable' }, state);
  }
});

test('a restore refused because GTD is stopping leaves its token unspent; only this run of GTD knows it', async () => {
  let stopping = false;
  const { operations, changes } = actions({ withWrite: (async (run: () => Promise<unknown>) => {
    if (stopping) throw new GtdStopping();
    return run();
  }) as ActionPorts<ActionChangeInput>['withWrite'] });
  const { undoToken } = await operations.convertToProject({ ...target, line: 1, version: 'v1', name: 'Paint' }, signal) as { undoToken: string };
  stopping = true;
  await assert.rejects(operations.restoreConverted({ undoToken }, signal), GtdStopping);
  assert.deepEqual(changes, []);
  // Refused before it ran, so the window is as it was; a restart starts with none.
  stopping = false;
  assert.deepEqual(await operations.restoreConverted({ undoToken }, signal), { state: 'restored' });
});

test('ownership evidence: an open undo touching the note, its folder or a note inside it holds the import until it closes', async () => {
  // An undo window is kept against the ID of the list's owner. IDs spelled as paths show how a note's path is matched.
  const owners = ['Projects/Café.md', 'projects/cafe\u0301', 'Projects', 'Projects/Café/Notes.md', 'Projects/Cafés.md', 'Areas'];
  const held = [];
  for (const owner of owners) {
    const { operations } = actions({ owner: () => owner } as Partial<ActionPorts<ActionChangeInput>>);
    await operations.convertToProject({ ...target, line: 1, version: 'v1', name: 'Paint' }, signal);
    held.push(operations.ownershipEvidence({ source: 'vault', path: 'Projects/Café.md' }).held);
    assert.equal(operations.ownershipEvidence({ source: 'other', path: 'Projects/Café.md' }).held, false);
  }
  assert.deepEqual(held, [true, true, true, true, false, false]);
  const { operations, at } = actions();
  await operations.convertToProject({ ...target, line: 1, version: 'v1', name: 'Paint' }, signal);
  assert.deepEqual(operations.ownershipEvidence({ source: 'vault', path: 'project-fence.md' }), { held: true });
  at(1_000 + 60_000);
  assert.deepEqual(operations.ownershipEvidence({ source: 'vault', path: 'project-fence.md' }), { held: false });
});
