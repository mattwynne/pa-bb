import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noteConflict, rpcDeclined, unknownMethod } from '../../adapters/obsidian.ts';
import { StandInLimit } from '../../features/support/obsidian-stand-in-notes.ts';
import { standInFolder } from '../obsidian-stand-in-plugin.ts';

/**
 * GTD's agreement check (Plan 070): the same calls, made as GTD makes them, to the stand-in for the Obsidian plugin and
 * to the real Obsidian plugin's code over a temporary folder of synthetic notes. Each answer is reduced to the parts GTD
 * reads, so two answers agree exactly when GTD would act the same on either.
 */

// No network, ever: the real plugin's managed Desktop would download Obsidian. Installed before anything else runs.
const attempts: string[] = [];
globalThis.fetch = (async (url: unknown) => {
  const caller = new Error().stack?.split('\n').slice(2).find(line => line.includes('/plugins/')) ?? 'unknown caller';
  attempts.push(`${String(url)} (from ${caller.trim()})`);
  throw new Error('Network access is blocked in the Obsidian agreement check');
}) as typeof fetch;
/** Fails, naming what tried, when anything has tried to reach the network. */
export function assertNoNetwork() {
  if (attempts.length) throw new Error(`The agreement check blocked a network attempt: ${attempts.join('; ')}`);
}

const obsidianRoot = fileURLToPath(new URL('../../../obsidian/', import.meta.url));
/**
 * Packages the real plugin's server loads: one of its own, and the SDK, which only its full (development) install has.
 * A production-only install, as in the checkout BB runs the live plugin from, has the first and not the second.
 */
const obsidianPackages = ['yaml', '@get-bb/plugin-sdk'];
/** The packages above that Node would not find from the Obsidian plugin's folder, looking in each `node_modules` up from it. */
export function missingObsidianDependencies(root = obsidianRoot) {
  return obsidianPackages.filter(name => {
    for (let folder = resolve(root); ; folder = dirname(folder)) {
      if (existsSync(join(folder, 'node_modules', name, 'package.json'))) return false;
      if (dirname(folder) === folder) return true;
    }
  });
}
export const obsidianDependenciesMessage = (missing: string[]) =>
  `The Obsidian agreement test needs the Obsidian plugin's dev dependencies (missing ${missing.join(', ')}). ` +
  'Run `npm ci` in plugins/obsidian (in a worktree, not the live shared checkout).';
/** The real plugin's dependencies must be installed; without them the check fails, saying what to install. */
export function requireObsidianDependencies(root = obsidianRoot) {
  const missing = missingObsidianDependencies(root);
  if (missing.length) throw new Error(obsidianDependenciesMessage(missing));
}

export const vaultId = 'vault';
export const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

/** A note or other file in the synthetic vault, by vault path. Folders are made for every file's parents. */
export type Files = Record<string, string | Buffer>;
export type Side = {
  name: 'stand-in' | 'real';
  directory: string;
  call(method: string, input: unknown): Promise<Outcome>;
  /** Make the folder hold exactly these files and folders, as a fresh vault. */
  reset(files: Files, folders: string[]): Promise<void>;
  dispose(): Promise<void>;
};
export type Outcome = { value: unknown } | { error: unknown };

async function fill(directory: string, files: Files, folders: string[]) {
  for (const entry of await readdir(directory)) if (entry !== '.obsidian') await rm(join(directory, entry), { recursive: true, force: true });
  await mkdir(join(directory, '.obsidian'), { recursive: true });
  for (const folder of folders) await mkdir(join(directory, folder), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
}

/** iCloud's conflict copies of a note, as it leaves them beside the note: `Note.md.icloud-conflict1`. */
const conflictCopy = /^(.*\.md)\.(?:icloud|bb)-conflict[1-9][0-9]*$/;

/**
 * The stand-in, over its own folder, as the rendered review serves it. A note with an iCloud conflict copy beside it is
 * one the stand-in holds in a sync conflict, with or without the note itself, as the scenarios set it.
 */
export async function standInSide(): Promise<Side> {
  const owner = await mkdtemp(join(tmpdir(), 'gtd-agreement-stand-in-'));
  const directory = join(owner, 'vault');
  await mkdir(directory);
  let call: ReturnType<typeof standInFolder>;
  return {
    name: 'stand-in', directory,
    async reset(files, folders) {
      await fill(directory, files, folders);
      await rm(join(owner, 'state.json'), { force: true });
      call = standInFolder({ vault: directory, state: join(owner, 'state.json'), vaultId, name: 'Synthetic' }, vault => {
        vault.conflictedNotes = new Set([...vault.attachments.keys()].flatMap(path => conflictCopy.exec(path)?.[1] ?? []));
        vault.conflictReads = [];
        // The stand-in knows a nested vault by its `.obsidian` folder, which its folder loader skips as hidden.
        vault.folders.push(...folders.filter(folder => folder.endsWith('/.obsidian')));
      });
    },
    call: (method, input) => call(method, structuredClone(input)).then(value => ({ value }), error => ({ error })),
    dispose: () => rm(owner, { recursive: true, force: true }),
  };
}

const desktopVariables = ['PA_OBSIDIAN_DESKTOP', 'PA_OBSIDIAN_CLI', 'PA_OBSIDIAN_DESKTOP_VAULT_ID', 'PA_OBSIDIAN_DESKTOP_ROOT'];

/**
 * The real Obsidian plugin (`plugins/obsidian/server.ts`) in the SDK's fake host, whose storage is a real SQLite file,
 * over a temporary vault folder. GTD's calls enter through the plugin's own RPC contract, as from the GTD plugin.
 *
 * The iCloud plugin is not part of what is checked: a synthetic answerer, as small as Obsidian's own tests have it, says
 * there is one initialized mirror with direct local access (`ready`) at the temporary folder, grants that folder by its
 * device and inode, admits every write check, and has no older receipts. Desktop is not configured, and the network
 * block shows any attempt to fetch one: the calls the plugin answers through Desktop are not compared (Plan 070).
 */
export async function realSide(): Promise<Side> {
  requireObsidianDependencies();
  const { createFakePluginHost } = await import('@get-bb/plugin-sdk/testing');
  const { plugin } = await import('./real-plugin.mjs');
  // The live service's Desktop settings never reach this plugin.
  for (const name of desktopVariables) delete process.env[name];
  const owner = await mkdtemp(join(tmpdir(), 'gtd-agreement-real-'));
  const directory = join(owner, 'vault');
  await mkdir(join(directory, '.obsidian'), { recursive: true });
  // Without a Desktop named, the plugin runs with Desktop not configured (an executable without its CLI is not a
  // configuration): it then neither downloads nor starts one, and its Desktop-routed calls answer `desktop_setup`.
  const host = createFakePluginHost({ pluginId: 'obsidian', settings: { desktopBinary: '/nonexistent/obsidian-desktop-not-configured' } });
  const mirror = { id: vaultId, folder: { name: 'Synthetic' }, initialized: true, enabled: true, phase: 'ready', lastSuccess: null,
    failure: null, filesystem: 'ready', local: { available: true, reason: null, pendingAgeMs: null, applicationBlocker: null } };
  const status = { mirrorFileAccessVersion: 1, mirrorAccessVersion: 3, available: true, connected: false, challenge: null, mirrors: [mirror] };
  const icloud = async (method: string, input: any) => {
    switch (method) {
      case 'status': return status;
      case 'mirrorConfigure': return { ok: true, value: { revision: input.revision } };
      case 'mirrorWriteCheck': return { ok: true, value: null };
      case 'mirrorDirectoryCapabilities': return { mirrorDirectoryGrantVersion: 1 };
      case 'mirrorDirectory': return { directory };
      case 'mirrorDirectoryGrant': {
        const info = await stat(directory, { bigint: true });
        return { directory, rootDev: info.dev.toString(), rootIno: info.ino.toString() };
      }
      case 'fileReceipts': case 'fileMoveReceipts': return { ok: true, value: [] };
      case 'pushChange': return null;
      default: throw new Error(`The synthetic iCloud has no ${method}`);
    }
  };
  const sdk = { ...host.bb.sdk, plugins: {
    async list() { return { plugins: [{ id: 'icloud', enabled: true, status: 'running' }] }; },
    async callRpc({ pluginId, method, input, outputSchema }: { pluginId: string; method: string; input: unknown; outputSchema: { parse(value: unknown): unknown } }) {
      if (pluginId !== 'icloud') throw new Error(`The agreement check has no plugin ${pluginId}`);
      return outputSchema.parse(await icloud(method, input));
    },
  } };
  await host.bb.storage.kv.set('connected-vaults', { revision: 1, vaultIds: [vaultId], pending: [] });
  await plugin({ ...host.bb, sdk } as never);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  return {
    name: 'real', directory,
    reset: (files, folders) => fill(directory, files, folders),
    async call(method, input) {
      const outcome = await host.harness.behavior.callRpc(method, structuredClone(input), gtd).then(value => ({ value }), error => ({ error }));
      assertNoNetwork();
      return outcome;
    },
    async dispose() { await host.harness.lifecycle.dispose(); await rm(owner, { recursive: true, force: true }); },
  };
}

/** The vault as a side's folder now: every folder, and every file's text, skipping hidden entries. */
export async function snapshot(directory: string) {
  const folders: string[] = [], files: Record<string, string> = {};
  const walk = async (folder: string) => {
    for (const entry of (await readdir(join(directory, folder), { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (entry.name.startsWith('.')) continue;
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { folders.push(path); await walk(path); }
      else {
        const bytes = await readFile(join(directory, path));
        files[path] = path.endsWith('.md') || /icloud-conflict/.test(path) ? bytes.toString('utf8') : `sha256:${sha(bytes)}`;
      }
    }
  };
  await walk('');
  return { folders, files };
}

/** How GTD tells refusals apart: the code, and GTD's own reading of it. */
export function errorView(error: unknown) {
  if (error instanceof StandInLimit) return { error: 'stand_in_limit', message: error.message };
  const code = typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : 'plain_error';
  return { error: code, declined: rpcDeclined(error), conflict: noteConflict(error), unknownMethod: unknownMethod(error) };
}
