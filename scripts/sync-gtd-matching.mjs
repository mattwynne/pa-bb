import { readFile, writeFile } from 'node:fs/promises';

const source = 'shared/gtd-matching/policy.ts';
const root = new URL('../', import.meta.url);
const content = `/* Generated from ${source}. Do not edit this copy. */\n` + await readFile(new URL(source, root), 'utf8');
for (const plugin of ['gtd', 'inbox-zero']) {
  const path = `plugins/${plugin}/gtd-matching.ts`;
  const file = new URL(path, root);
  if (!process.argv.includes('--check')) await writeFile(file, content);
  else if (await readFile(file, 'utf8') !== content) {
    console.error(`Out of sync: ${path}`);
    process.exitCode = 1;
  }
}
