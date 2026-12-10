// Answers of the Action and plugin-request operations that no front door can reach on GTD's own lists today:
// requests and undo windows recorded while Obsidian owned a list, the undo cap, and the import's ownership evidence.
import assert from 'node:assert/strict';
import test from 'node:test';
import { actionOperations, type ActionChangeInput, type ActionPorts } from '../application/action-operations.ts';
import { pluginRequestOperations, type PluginRequest, type PluginRequestPorts } from '../application/plugin-requests.ts';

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

test('a thread start names the receipt when the in-progress write is unconfirmed, and asks for a refresh when it fails', async () => {
  for (const [state, warning] of [
    ['pending', 'Thread started. Check Obsidian receipt op to confirm the action status.'],
    ['needs_attention', 'Thread started. Check Obsidian receipt op to confirm the action status.'],
    ['unavailable', 'Thread started. Refresh the action to check its status.'],
    ['throws', 'Thread started. Refresh the action to check its status.'],
    ['applied', undefined], ['local', undefined], ['unchanged', undefined],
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

test('an undo whose restore is not confirmed answers unavailable, and its token is spent', async () => {
  for (const state of ['pending', 'needs_attention', 'unchanged', 'changed'] as const) {
    let restoring = false;
    const { operations } = actions({ change: () => restoring ? state : 'local' });
    const { undoToken } = await operations.convertToProject({ ...target, line: 1, version: 'v1', name: 'Paint' }, signal) as { undoToken: string };
    restoring = true;
    assert.deepEqual(await operations.restoreConverted({ undoToken }, signal), { state: 'unavailable' }, state);
    restoring = false;
    assert.deepEqual(await operations.restoreConverted({ undoToken }, signal), { state: 'unavailable' }, state);
  }
});

function requests(options: { listState?: string; addedGeneration?: string } = {}) {
  const changes: unknown[] = [];
  const addition: PluginRequest = { requestId: 'add-1', kind: 'add_action', target, text: 'Paint the fence' };
  const ports = {
    ...admitted, closing: () => false, scope: () => ({ source: 'vault' }), areasImported: () => true,
    queue: () => ({ request: (_caller: string, id: string) => id === 'add-1' ? { scope: 'gtd-catalog', command: addition } : undefined }),
    withContexts: (text: string) => text,
    lists: { owner: () => ({ generation: 'g1' }), request: () => ({ generation: options.addedGeneration ?? 'g1', action_id: 'action-1' }),
      change: (_id: string, _target: unknown, change: unknown) => { changes.push(change); return options.listState ?? 'local'; } },
  } as unknown as PluginRequestPorts;
  return { operations: pluginRequestOperations(ports), changes };
}

test('a delivery prepared while Obsidian owned the list, or for another generation of it, needs attention and changes nothing', async () => {
  const add: PluginRequest = { requestId: 'r1', kind: 'add_action', target, text: 'Wash the brushes' };
  const byAddition: PluginRequest = { requestId: 'r2', kind: 'change_action', action: { addedBy: 'add-1' }, status: 'done' };
  for (const [command, scope, prepared, options, expected, changed] of [
    [add, 'gtd-catalog', null, {}, 'applied', 1],
    [add, 'production:g1', null, {}, 'applied', 1],
    [add, 'gtd-catalog', 'plan', {}, 'needs_attention', 0],
    [add, 'production:g0', null, {}, 'needs_attention', 0],
    [byAddition, 'gtd-catalog', null, {}, 'applied', 1],
    [byAddition, 'gtd-catalog', null, { addedGeneration: 'g0' }, 'needs_attention', 0],
    [add, 'gtd-catalog', null, { listState: 'applied' }, 'applied', 1],
    [add, 'gtd-catalog', null, { listState: 'unchanged' }, 'applied', 1],
    [add, 'gtd-catalog', null, { listState: 'pending' }, 'retry', 1],
    [add, 'gtd-catalog', null, { listState: 'needs_attention' }, 'needs_attention', 1],
    [add, 'gtd-catalog', null, { listState: 'changed' }, 'needs_attention', 1],
  ] as const) {
    const { operations, changes } = requests(options);
    assert.equal(await operations.deliver(command, scope, 'inbox-zero', prepared, signal), expected, JSON.stringify([command.kind, scope, prepared, options]));
    assert.equal(changes.length, changed);
  }
});

test('ownership evidence: a request touching the note, its folder or a note inside it holds the import; an open undo does not', async () => {
  const { operations: undo, at } = actions();
  await undo.convertToProject({ ...target, line: 1, version: 'v1', name: 'Paint' }, signal);
  for (const held of [false, true]) {
    let touches: (path: unknown) => boolean = () => false;
    const evidence = pluginRequestOperations({
      queue: () => ({ ownershipEvidence: (_source: string, given: (path: unknown) => boolean) => {
        touches = given;
        return { held, rows: [{ id: 'r1' }] };
      } }),
      undoOpen: undo.undoOpen, digest: (value: string) => 'digest:' + value,
    } as unknown as PluginRequestPorts).ownershipEvidence;
    assert.deepEqual(evidence({ source: 'vault', path: 'Projects/Café.md' }), { revision: 'digest:[{"id":"r1"}]', held });
    assert.deepEqual(['Projects/Café.md', 'projects/cafe\u0301', 'Projects', 'Projects/Café/Notes.md', 'Projects/Cafés.md', 'Areas', 42]
      .map(touches), [true, true, true, true, false, false, false]);
    // An undo window is kept against the Project's ID, so it holds only a path spelled as that ID.
    assert.deepEqual(evidence({ source: 'vault', path: 'project-fence.md' }).held, true);
    assert.deepEqual(evidence({ source: 'other', path: 'project-fence.md' }).held, held);
  }
  at(1_000 + 60_000);
  const closed = pluginRequestOperations({ queue: () => ({ ownershipEvidence: () => ({ held: false, rows: [] }) }),
    undoOpen: undo.undoOpen, digest: (value: string) => value } as unknown as PluginRequestPorts).ownershipEvidence;
  assert.deepEqual(closed({ source: 'vault', path: 'project-fence.md' }), { revision: '[]', held: false });
});
