import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { guardedWrites } from '../adapters/guarded-writes.ts';
import { GtdError } from '../core/model.ts';

const path = 'Projects/Active/Paint the fence.md';
const owner = { path, project_key: 'paint', kind: 'project' as const, move_destination: null, move_plan: null };

test('a write to an owner\'s note through the guarded SDK is refused, and nothing is read, taken in or written', async () => {
  const calls: string[] = [];
  const used: string[] = [];
  // What the owner's lock, its reads and the take-in would use, each recording its use: none may be used.
  const row = { ...owner, active: true, generation: 'g1', baseline: { hash: 'b'.repeat(64) } };
  const use = <T>(name: string, value: T) => (..._: unknown[]) => { used.push(name); return value; };
  const sdk = { plugins: { callRpc: async ({ method }: { method: string }) => { calls.push(method); return {}; } } } as never;
  const ports = { sdk: () => sdk, dispatch: <T>(run: () => Promise<T>) => run(),
    registry: { hasActive: () => true, activeBindings: () => [owner], activePath: use('activePath', row), generation: use('generation', row) },
    serial: (_: string, run: () => Promise<unknown>) => { used.push('serial'); return run(); }, pending: use('pending', undefined),
    checkedSnapshot: use('checkedSnapshot', Promise.resolve({ hash: 'c'.repeat(64) })), observe: use('observe', Promise.resolve(row)),
    recordHold: use('recordHold', undefined) };
  const guarded = guardedWrites(ports as Parameters<typeof guardedWrites>[0]);
  for (const input of [{ set: { area: '[[Areas/Home]]' } }, { remove: ['area'] }, { set: { 'defer-until': '2027-04-01' } }, { remove: ['defer-until'] }]) {
    const write = guarded.plugins.callRpc({ pluginId: 'obsidian', method: 'writeProperties',
      input: { vaultId: 'vault', path, expectedHash: 'a'.repeat(64), operationId: randomUUID(), ...input } } as never);
    await assert.rejects(write, (error: unknown) => error instanceof GtdError && error.code === 'invalid_source' &&
      error.message === 'GTD invalid source.');
  }
  assert.deepEqual({ calls, used }, { calls: [], used: [] });
});
