import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const relativePath = z.string().min(1).max(1024).refine(value => !/[\\\x00-\x1f\x7f]/.test(value)
  && value.split('/').every(part => !!part && part !== '.' && part !== '..'));
const id = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const root = z.union([z.literal(''), relativePath]);
const location = z.object({ id, root, name: z.string().min(1).max(240).regex(/^[^\x00-\x1f\x7f]+$/) }).strict();
const catalog = z.object({ vaults: z.array(location).max(2000), incomplete: z.boolean() });
const cacheKey = 'policy-vaults-v1';
export const noVault = '__none__';
export const vaultSelectionSchema = z.string().max(1089).refine(value => {
  const [connection, ...parts] = value.split('/');
  return id.safeParse(connection).success && root.safeParse(parts.join('/')).success;
}, 'Choose a vault from the available Obsidian vaults.');
export type PolicyVault = z.infer<typeof location> & { selection: string; listed: boolean };
export type PolicyVaults = { vaults: PolicyVault[]; incomplete: boolean };
const selection = (value: z.infer<typeof location>) => value.root ? `${value.id}/${value.root}` : value.id;

// Keep remembered choices even after a complete catalog stops listing one: BB's
// native select drops saved values that are not offered. A missing choice is not
// permission to clear or silently retarget a private policy reference.
export async function loadPolicyVaults(bb: Pick<BbPluginApi, 'sdk' | 'storage' | 'log'>): Promise<PolicyVaults> {
  let fresh: z.infer<typeof catalog> = { vaults: [], incomplete: true };
  try {
    fresh = catalog.parse(await bb.sdk.plugins.callRpc({ pluginId: 'obsidian', method: 'vaultLocations', input: null,
      outputSchema: catalog, signal: AbortSignal.timeout(5000) }));
    const keys = fresh.vaults.map(selection);
    if (new Set(keys).size !== keys.length) throw new Error('Duplicate location');
  } catch {
    bb.log.warn('Xero policy_vaults source_unavailable');
    fresh = { vaults: [], incomplete: true };
  }
  let remembered: z.infer<typeof location>[] = [];
  try {
    const stored = await bb.storage.kv.get(cacheKey);
    if (stored !== undefined) remembered = z.array(location).max(2000).parse(stored);
  } catch { bb.log.warn('Xero policy_vault_cache storage'); }
  const listed = new Set(fresh.vaults.map(selection));
  const all = new Map([...remembered, ...fresh.vaults].map(value => [selection(value), value]));
  if (all.size > 2000) {
    bb.log.warn('Xero policy_vault_cache capacity');
    return { vaults: remembered.map(value => ({ ...value, selection: selection(value), listed: false })), incomplete: true };
  }
  const values = [...all.values()];
  try { await bb.storage.kv.set(cacheKey, values); } catch { bb.log.warn('Xero policy_vault_cache storage'); }
  return { incomplete: fresh.incomplete, vaults: values.map(value => ({ ...value, selection: selection(value), listed: listed.has(selection(value)) })) };
}

export function vaultLabels(choices: PolicyVaults) {
  return Object.fromEntries(choices.vaults.map(vault => {
    const sameName = choices.vaults.filter(other => other.name === vault.name);
    let label = vault.name;
    if (sameName.length > 1) {
      label += ` — ${vault.root || 'Vault root'}`;
      if (sameName.some(other => other.selection !== vault.selection && other.root === vault.root)) label += ` (${vault.id})`;
    }
    if (!vault.listed) label += ' — not currently listed';
    return [vault.selection, label];
  }));
}

export function splitLegacyReference(reference: { vaultId: string; path: string }, choices: PolicyVaults) {
  const candidates = choices.vaults.filter(vault => vault.id === reference.vaultId
    && (!vault.root || reference.path.startsWith(vault.root + '/'))).sort((a, b) => b.root.length - a.root.length);
  if (!candidates.length) return null;
  const vault = candidates[0]!;
  return { vault: vault.selection, path: vault.root ? reference.path.slice(vault.root.length + 1) : reference.path };
}
