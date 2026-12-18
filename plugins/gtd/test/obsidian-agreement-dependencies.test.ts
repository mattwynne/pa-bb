import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { missingObsidianDependencies, requireObsidianDependencies } from './obsidian-agreement/harness.ts';

/** The agreement check's precondition, over synthetic plugin folders: it names the missing packages before anything loads. */
async function install(folder: string, name: string) {
  await mkdir(join(folder, 'node_modules', name), { recursive: true });
  await writeFile(join(folder, 'node_modules', name, 'package.json'), JSON.stringify({ name }));
}

test('a production-only Obsidian install fails the agreement check with what to run', async () => {
  const owner = await mkdtemp(join(tmpdir(), 'gtd-agreement-dependencies-'));
  try {
    const plugin = join(owner, 'plugins', 'obsidian');
    await mkdir(plugin, { recursive: true });
    assert.deepEqual(missingObsidianDependencies(plugin), ['yaml', '@get-bb/plugin-sdk']);
    await install(plugin, 'yaml');
    assert.deepEqual(missingObsidianDependencies(plugin), ['@get-bb/plugin-sdk']);
    assert.throws(() => requireObsidianDependencies(plugin), {
      message: 'The Obsidian agreement test needs the Obsidian plugin\'s dev dependencies (missing @get-bb/plugin-sdk). ' +
        'Run `npm ci` in plugins/obsidian (in a worktree, not the live shared checkout).',
    });
    // Node also finds a package in a parent folder's node_modules, as a workspace install places it.
    await install(owner, '@get-bb/plugin-sdk');
    assert.deepEqual(missingObsidianDependencies(plugin), []);
    assert.doesNotThrow(() => requireObsidianDependencies(plugin));
  } finally { await rm(owner, { recursive: true, force: true }); }
});
