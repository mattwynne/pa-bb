import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPolicyVaults, splitLegacyReference, vaultLabels } from '../policy-vaults.ts';
import { policyInput, selectedPolicy } from '../reconciliation-policy.ts';

function world(initial: unknown) {
  let response = initial, fail = false, cacheFail = false;
  const memory = new Map<string, unknown>(), logs: string[] = [], calls: unknown[] = [];
  const bb = {
    sdk: { plugins: { callRpc: async (args: unknown) => { calls.push(args); if (fail) throw new Error('SECRET PRIVATE_NOTE'); return response; } } },
    storage: { kv: { get: async (key: string) => { if (cacheFail) throw new Error('SECRET PRIVATE_CACHE'); return memory.get(key); },
      set: async (key: string, value: unknown) => { if (cacheFail) throw new Error('SECRET PRIVATE_CACHE'); memory.set(key, value); } } },
    log: { warn: (value: string) => logs.push(value) },
  } as unknown as Parameters<typeof loadPolicyVaults>[0];
  return { bb, logs, calls, memory, set(value: unknown) { response = value; }, fail() { fail = true; }, cacheFail() { cacheFail = true; } };
}
const locations = { vaults: [
  { id: 'mirror-a', root: 'Notebooks/Business', name: 'Business' },
  { id: 'mirror-a', root: 'Notebooks/Personal', name: 'Personal' },
  { id: 'mirror-b', root: '', name: 'Business' },
], incomplete: false };

test('named vault choices identify logical vaults by both connection and root, with disambiguated labels', async () => {
  const w = world(locations), choices = await loadPolicyVaults(w.bb);
  assert.equal(choices.incomplete, false); assert.equal(choices.vaults.length, 3);
  assert.equal(choices.vaults[0]!.selection, 'mirror-a/Notebooks/Business');
  const labels = vaultLabels(choices);
  assert.equal(labels['mirror-a/Notebooks/Personal'], 'Personal');
  assert.equal(labels['mirror-a/Notebooks/Business'], 'Business — Notebooks/Business');
  assert.equal(labels['mirror-b'], 'Business — Vault root');
  assert.equal(w.calls.length, 1); assert.equal((w.calls[0] as { method: string }).method, 'vaultLocations');
  assert.deepEqual(splitLegacyReference({ vaultId: 'mirror-a', path: 'Notebooks/Business/Policies.md' }, choices), { vault: 'mirror-a/Notebooks/Business', path: 'Policies.md' });
  assert.equal(splitLegacyReference({ vaultId: 'mirror-a', path: 'Notebooks/Other/Policies.md' }, choices), null);
});

test('catalog outage, partial catalog and complete removal retain saved choices without pretending they are listed', async () => {
  const w = world(locations); await loadPolicyVaults(w.bb);
  w.set({ vaults: [locations.vaults[1]], incomplete: true });
  let choices = await loadPolicyVaults(w.bb);
  assert.equal(choices.incomplete, true); assert.equal(choices.vaults.length, 3);
  assert.equal(choices.vaults.filter(v => v.listed).length, 1);
  w.set({ vaults: [], incomplete: false }); choices = await loadPolicyVaults(w.bb);
  assert.equal(choices.incomplete, false); assert.equal(choices.vaults.length, 3);
  assert.ok(choices.vaults.every(v => !v.listed));
  w.fail(); choices = await loadPolicyVaults(w.bb);
  assert.equal(choices.incomplete, true); assert.equal(choices.vaults.length, 3);
  assert.match(w.logs.join(), /policy_vaults source_unavailable/); assert.doesNotMatch(w.logs.join(), /SECRET|PRIVATE/);
});

test('malformed catalogs and storage failures are bounded, safe optional-integration failures', async () => {
  for (const value of [undefined, { vaults: [{ id: 'mirror-a', root: '../Secret', name: 'PRIVATE' }], incomplete: false },
    { vaults: [locations.vaults[0], locations.vaults[0]], incomplete: false }]) {
    const w = world(value), choices = await loadPolicyVaults(w.bb);
    assert.deepEqual(choices, { vaults: [], incomplete: true }); assert.doesNotMatch(w.logs.join(), /SECRET|PRIVATE/);
  }
  const w = world(locations); w.cacheFail();
  const choices = await loadPolicyVaults(w.bb); assert.equal(choices.vaults.length, 3);
  assert.match(w.logs.join(), /policy_vault_cache storage/); assert.doesNotMatch(w.logs.join(), /SECRET|PRIVATE/);
});

test('vault-relative paths add the root exactly once and a missing vault never turns Areas into a connection ID', () => {
  const result = selectedPolicy('Areas/Business/Policies.md', 'mirror-a/Notebooks/Business', '');
  assert.deepEqual(result.reference, { vaultId: 'mirror-a', path: 'Notebooks/Business/Areas/Business/Policies.md' });
  assert.equal(result.path, 'Areas/Business/Policies.md'); assert.equal(result.configuration, 'configured');
  const unselected = selectedPolicy('Areas/Business/Policies.md', '__none__', '');
  assert.equal(unselected.reference, null); assert.equal(unselected.configuration, 'choose_vault');
  const legacy = 'mirror-a/Notebooks/Business/Policies.md';
  assert.deepEqual(selectedPolicy(legacy, '__none__', legacy).reference, { vaultId: 'mirror-a', path: 'Notebooks/Business/Policies.md' });
  assert.throws(() => selectedPolicy(legacy, 'mirror-b', legacy));
  assert.equal(selectedPolicy('', 'mirror-b', '').reference, null);
  for (const input of [{ vault: 'mirror-b' }, { path: 'Policies.md' }, { note: 'mirror-b/Policies.md', vault: 'mirror-b', path: 'Policies.md' },
    { vault: 'mirror-b', path: '../Policies.md' }]) assert.equal(policyInput.safeParse(input).success, false);
});
