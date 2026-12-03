import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { isRelativePath, providerPath, vaultChoices, vaultScope } from './vaults.ts';

export const noVault = '__none__';
const keys = ['rulesFolder', 'logFolder', 'referenceFolder'] as const;
const previous = z.object({ vaultId: z.string(), rulesFolder: z.string().default(''),
  logFolder: z.string().default(''), referenceFolder: z.string().default('') });
export type Folders = Pick<z.infer<typeof previous>, typeof keys[number]>;
export const upgradeKey = 'vault-picker-upgrade-v1';

// A stored select is coerced to its default if stock BB can't find its value in
// the current options. Capture the original string before replacing that field.
export async function previousSettings(bb: BbPluginApi) {
  const stored = await bb.storage.kv.get(upgradeKey);
  if (stored !== undefined) return previous.parse(stored);
  try {
    const active = await bb.sdk.plugins.getSettings({ pluginId: bb.pluginId });
    const prefs = previous.safeParse(active.values);
    if (prefs.success && prefs.data.vaultId && prefs.data.vaultId !== noVault) {
      await bb.storage.kv.set(upgradeKey, prefs.data);
      return prefs.data;
    }
  } catch { /* A cold start has no active settings descriptors yet. */ }

  const field = (label: string) => ({ type: 'string' as const, label, default: '' });
  const raw = bb.settings.define({ vaultId: field('Obsidian vault'), rulesFolder: field('Rules folder'),
    logFolder: field('Decision log folder'), referenceFolder: field('Reference notes folder') });
  await bb.storage.kv.set(upgradeKey, previous.parse(await raw.get()));
  // Declarations are fixed for the lifetime of a plugin instance. Finish the
  // one-time cold upgrade with the normal picker after the factory returns.
  const reload = setTimeout(() => {
    void bb.sdk.plugins.reload({ pluginId: bb.pluginId }).then(result => {
      if (!result.ok) bb.log.warn('Inbox Zero vault settings reload unavailable');
    }).catch(() => bb.log.warn('Inbox Zero vault settings reload unavailable'));
  }, 0);
  bb.onDispose(() => clearTimeout(reload));
  return null;
}

export function migrateFolders(selection: string, folders: Folders, vaults: { vaultId: string }[], complete: boolean) {
  if (!complete || !selection || selection === noVault) return;
  const old = vaultScope(selection);
  const paths = keys.map(key => providerPath(old.root, folders[key]));
  const candidates = vaults.filter(vault => {
    const { vaultId, root } = vaultScope(vault.vaultId);
    if (vaultId !== old.vaultId || (old.root && old.root !== root)) return false;
    if (!root) return true;
    return (old.root === root || paths.some(Boolean)) && paths.every(path => !path || path.startsWith(root + '/'));
  });
  if (candidates.length !== 1) return;
  const vault = candidates[0].vaultId;
  const { root } = vaultScope(vault);
  const relative = (path: string) => path && root ? path.slice(root.length + 1) : path;
  const [rulesFolder, logFolder, referenceFolder] = paths.map(relative);
  if (![rulesFolder, logFolder, referenceFolder].every(path => !path || isRelativePath(path))) return;
  return { vault, rulesFolder, logFolder, referenceFolder };
}

// On a cold stock BB start the picker can load before Obsidian. Give the host
// time to finish activation, and refresh the fixed descriptors once discovery
// succeeds. If Obsidian stays unavailable the current settings remain usable.
export function refreshAfterStartup(bb: BbPluginApi) {
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  const { signal } = lifetime;
  async function refresh() {
    for (const ms of [1000, 2000, 4000, 8000]) {
      await delay(ms, undefined, { signal, ref: false });
      const installed = await bb.sdk.plugins.list({ signal });
      const provider = installed.plugins.find(p => p.id === 'obsidian');
      if (!provider?.enabled) return;
      if (provider.status !== 'running') continue;
      const choices = await vaultChoices(bb);
      if (!choices.available || signal.aborted) return;
      const result = await bb.sdk.plugins.reload({ pluginId: bb.pluginId });
      if (!result.ok) bb.log.warn('Inbox Zero vault settings reload unavailable');
      return;
    }
  }
  void refresh().catch(() => { if (!signal.aborted) bb.log.warn('Inbox Zero vault settings refresh unavailable'); });
}
