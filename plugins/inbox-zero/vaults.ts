import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';

const connectionId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
const isProviderPath = (path: string) => !/[\\\x00-\x1f\x7f]/.test(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..');

export const isRelativePath = (path: string) => isProviderPath(path) && path === path.trim() && !path.includes(':');

const location = z.object({ id: connectionId, root: z.string().max(1024).refine(v => !v || isProviderPath(v)), name: z.string().max(240) });
const catalog = z.object({ vaults: z.array(location).max(2000), incomplete: z.boolean() });

export function vaultScope(selection: string) {
  const [id, ...parts] = selection.split('/');
  const root = parts.join('/');
  connectionId.parse(id);
  if (parts.length && !isProviderPath(root)) throw new Error('Invalid vault root');
  return { vaultId: id, root };
}

// Old settings and exact note targets can already contain the connection-relative prefix.
export function providerPath(root: string, path: string) {
  if (!path) return '';
  if (!isProviderPath(path)) throw new Error('Invalid vault path');
  return root && path !== root && !path.startsWith(root + '/') ? root + '/' + path : path;
}

export async function vaultChoices(bb: BbPluginApi, forSettings = false) {
  let vaults: z.infer<typeof location>[] = [];
  let available = false;
  try {
    const result = await bb.sdk.plugins.callRpc({ pluginId: 'obsidian', method: 'vaultLocations',
      input: null, outputSchema: catalog, signal: AbortSignal.timeout(10000) });
    vaults = result.vaults;
    available = !result.incomplete;
    if (!available) bb.log.warn('Inbox Zero vault discovery incomplete');
  } catch {
    bb.log.warn('Inbox Zero vault discovery unavailable');
  }
  // Stock BB replaces a stored select value with its default when the option is absent.
  if (forSettings) {
    try {
      const key = 'known-vault-locations';
      if (available) await bb.storage.kv.set(key, vaults);
      else {
        const remembered = catalog.shape.vaults.safeParse(await bb.storage.kv.get(key));
        if (remembered.success) vaults = [...vaults, ...remembered.data.filter(old =>
          !vaults.some(v => v.id === old.id && v.root === old.root))];
      }
    } catch { bb.log.warn('Inbox Zero vault choices storage unavailable'); }
  }
  const choices = vaults.map(({ id, root, name }) => {
    const vaultId = root ? id + '/' + root : id;
    return { vaultId, name: vaults.some(v => v.name === name && (v.id !== id || v.root !== root)) ? name + ' (' + vaultId + ')' : name };
  });
  return { vaults: choices, available };
}

// A legacy selection referred to the entire connection, even if it contained no
// .obsidian marker. Keep those IDs valid in BB's select without inferring a root.
export async function legacyVaultChoices(bb: BbPluginApi, choices: { vaultId: string }[]) {
  const ids = new Set(choices.map(v => vaultScope(v.vaultId).vaultId));
  try {
    const result = await bb.sdk.plugins.callRpc({ pluginId: 'obsidian', method: 'status', input: null,
      outputSchema: z.object({ vaults: z.array(z.object({ vaultId: connectionId })).max(2000) }),
      signal: AbortSignal.timeout(10000) });
    for (const v of result.vaults) ids.add(v.vaultId);
  } catch { bb.log.warn('Inbox Zero legacy connection discovery unavailable'); }
  const selections = new Set(choices.map(v => v.vaultId));
  return [...ids].filter(id => !selections.has(id)).map(vaultId => ({ vaultId, name: 'Legacy connection root (' + vaultId + ')' }));
}
