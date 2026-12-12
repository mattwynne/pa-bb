// Installs the stand-in Obsidian plugin (test/obsidian-stand-in-plugin.ts) in a disposable BB, over a synthetic vault
// folder. GTD then fills its copy through its own first-start import, as it does from the real plugin.
import { copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const gtd = fileURLToPath(new URL('../', import.meta.url));

/** Install the stand-in as `obsidian` and return a reader of what GTD asked it to save. */
export async function installObsidianStandIn({ cli, root, vault, vaultId = 'one', name = 'Synthetic vault' }) {
  const fixture = join(root, 'obsidian-stand-in');
  const state = join(root, 'obsidian-stand-in.json');
  // BB builds a plugin only from its own folder, so the stand-in takes the same source files with it, unchanged.
  for (const file of ['test/obsidian-stand-in-plugin.ts', 'features/support/obsidian-stand-in.ts', 'features/support/obsidian-stand-in-notes.ts']) {
    await mkdir(join(fixture, file, '..'), { recursive: true });
    await copyFile(join(gtd, file), join(fixture, file));
  }
  await symlink(join(gtd, 'node_modules'), join(fixture, 'node_modules'));
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name: 'bb-plugin-obsidian', version: '0.0.1', type: 'module',
    engines: { node: '>=22', bb: '>=0.50', bbPluginSdk: '>=0.6.157 <1' },
    bb: { name: 'Stand-in Obsidian', description: 'Answers GTD from a synthetic vault folder.', branding: { icon: 'Book' }, server: './server.js' },
  }));
  await writeFile(join(fixture, 'server.js'), `import { serveStandIn } from './test/obsidian-stand-in-plugin.ts';
export default bb => serveStandIn(bb, ${JSON.stringify({ vault, state, vaultId, name })});
`);
  await cli('plugin', 'install', fixture, '--yes', '--json');
  return {
    /** What GTD asked of each person save: method, outcome, photo and bio hashes, whether a source and version came. */
    personWrites: async () => JSON.parse(await readFile(state, 'utf8').catch(() => '{"personWrites":[]}')).personWrites,
    /** Fails if GTD met a form of note the stand-in does not model (Plan 070). */
    noLimits: async () => {
      const { limits = [] } = JSON.parse(await readFile(state, 'utf8').catch(() => '{}'));
      if (limits.length) throw new Error(limits.join('\n'));
    },
  };
}

/** Wait until GTD's first-start import has filled its copy up to `stage` ('areas' or 'profiles'). */
export async function importedCopy(cli, stage) {
  let status;
  for (let attempt = 0; attempt < 120; attempt++) {
    status = JSON.parse(await cli('gtd', 'catalog', 'status'));
    const done = stage === 'areas' ? status.areas?.state === 'imported' : status.people?.profiles?.state === 'filled';
    if (done) return status;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  // Categories and states only; the status names no note.
  throw new Error(`GTD's copy did not fill: projects ${status.state}/${status.reason ?? ''}, areas ${status.areas?.state}/${status.areas?.reason ?? ''}, ` +
    `people ${status.people?.state}/${status.people?.reason ?? ''}, profiles ${status.people?.profiles?.state ?? ''}`);
}
