import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const plugins = ['fastmail', 'google-workspace', 'icloud', 'msgvault', 'obsidian', 'photos', 'xero'];
const sharedFiles = ['connection-ui.tsx', 'connection-ui.css', 'LICENSE.bb-ui', 'lib/utils.ts',
  ...['alert.tsx', 'button.tsx', 'motion.ts', 'icon.tsx', 'resource/atoms.tsx',
    'delayed-loading.tsx', 'empty-state.tsx'].map(file => `components/ui/${file}`)];
const inputFiles = ['components/ui/input.tsx', 'components/ui/coarse-pointer-sizing.ts'];
const check = process.argv.includes('--check');
let drift = false;
for (const plugin of plugins) {
  const files = ['fastmail', 'icloud', 'photos'].includes(plugin) ? [...sharedFiles, ...inputFiles] : sharedFiles;
  for (const file of files) {
    const source = await readFile(resolve(root, 'shared/connection-ui', file), 'utf8');
    const content = file === 'LICENSE.bb-ui' ? source
      : `/* Generated from shared/connection-ui/${file}. Do not edit this copy. */\n${source}`;
    const target = resolve(root, 'plugins', plugin, file);
    if (check) {
      let existing;
      try { existing = await readFile(target, 'utf8'); } catch { existing = ''; }
      if (existing !== content) { console.error(`Out of sync: ${target}`); drift = true; }
    } else {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
      console.log(`Updated ${target}`);
    }
  }
}
if (drift) process.exitCode = 1;
