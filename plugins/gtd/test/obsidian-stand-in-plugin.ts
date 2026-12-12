// The rendered reviews' stand-in Obsidian plugin: the shared stand-in's answers over a synthetic vault folder on disk.
// `test/obsidian-stand-in.mjs` installs it in a disposable BB as `obsidian`; BB bundles this file with the plugin.
import { defineRpcContract, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { answer, type StandInVault } from '../features/support/obsidian-stand-in.ts';
import { StandInLimit } from '../features/support/obsidian-stand-in-notes.ts';

const methods = ['vaultLocations', 'gtdOwnershipScope', 'gtdOwnershipEvidence', 'inventoryRevision', 'createFolder',
  'vaultInventory', 'movePath', 'createNote', 'noteEvidence', 'noteSaveReceipt', 'readNoteSection', 'readPerson', 'readSectionTask',
  'savePersonAvatar', 'savePersonBio', 'writeNoteSection', 'writeProperties', 'replayLocalMutation'];
type Options = { vault: string; state: string; vaultId: string; name: string };
type State = Pick<StandInVault, 'personWrites' | 'writes'> & { receipts: [string, StandInVault['receipts'] extends Map<string, infer R> ? R : never][];
  /** Each form of note the stand-in was asked about and does not model: the reviews fail on any (Plan 070). */
  limits?: string[] };

/** The vault as the folder has it now: every folder, note and attachment, skipping hidden entries. */
export async function load(root: string) {
  const folders: string[] = [], notes: [string, string][] = [], attachments: [string, Uint8Array][] = [];
  const walk = async (folder: string) => {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { folders.push(path); await walk(path); }
      else if (path.endsWith('.md')) notes.push([path, await readFile(join(root, path), 'utf8')]);
      else attachments.push([path, await readFile(join(root, path))]);
    }
  };
  await walk('');
  const byPath = <T>(a: [string, T], b: [string, T]) => a[0] < b[0] ? -1 : 1;
  return { folders: folders.sort(), notes: new Map(notes.sort(byPath)), attachments: new Map(attachments.sort(byPath)) };
}

/**
 * The stand-in over a vault folder: each call reads the folder afresh, answers, and writes back what it changed. The
 * rendered review serves it; GTD's agreement check (`test/obsidian-agreement.test.ts`) calls it beside the real plugin.
 * `adjust` adds to the vault as loaded, such as the sync conflicts the folder shows. A form of note the stand-in does not
 * model is recorded in the state file as well as refused, so a review that meets one fails instead of passing on GTD's handling.
 */
export function standInFolder(options: Options, adjust?: (vault: StandInVault) => void) {
  return async function call(method: string, input: unknown) {
    const disk = await load(options.vault);
    const state: State = JSON.parse(await readFile(options.state, 'utf8').catch(() => '{"receipts":[],"personWrites":[],"writes":[]}'));
    const vault: StandInVault = { vaultId: options.vaultId, name: options.name, ...disk, notes: new Map(disk.notes),
      attachments: new Map(disk.attachments), folders: [...disk.folders], receipts: new Map(state.receipts), writes: state.writes,
      propertyWrites: [], personWrites: state.personWrites, incomplete: false, refuseFolderMove: false, refuseSections: false };
    adjust?.(vault);
    const limits = state.limits ?? [];
    try { return await answer(vault, method, input); }
    catch (error) { if (error instanceof StandInLimit) limits.push(error.message); throw error; }
    finally {
      for (const folder of vault.folders) if (!disk.folders.includes(folder)) await mkdir(join(options.vault, folder), { recursive: true });
      for (const [path, text] of vault.notes) if (disk.notes.get(path) !== text) {
        await mkdir(dirname(join(options.vault, path)), { recursive: true });
        await writeFile(join(options.vault, path), text);
      }
      for (const path of disk.notes.keys()) if (!vault.notes.has(path)) await rm(join(options.vault, path));
      for (const [path, bytes] of vault.attachments) if (!disk.attachments.has(path)) await writeFile(join(options.vault, path), bytes);
      await writeFile(options.state, JSON.stringify({ receipts: [...vault.receipts], personWrites: vault.personWrites, writes: vault.writes, limits }));
    }
  };
}

export function serveStandIn(bb: BbPluginApi, options: Options) {
  let queue: Promise<unknown> = Promise.resolve();
  // One call at a time.
  const call = standInFolder(options);
  const handlers = Object.fromEntries(methods.map(method => [method, (input: unknown) => {
    const run = queue.then(() => call(method, input));
    queue = run.catch(() => undefined);
    return run;
  }]));
  bb.rpc.register(defineRpcContract(Object.fromEntries(methods.map(method => [method, { input: z.unknown(), output: z.unknown() }]))), handlers);
}
