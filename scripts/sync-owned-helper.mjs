import { readFile, writeFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const load = path => readFile(new URL(path, root), 'utf8');
const source = 'shared/owned-helper';
const launcher = await load(source + '/launch.mjs');
const supervisor = await load(source + '/supervisor.py');
const content = `/* Generated from ${source}. Do not edit this copy. */\n${launcher}\nconst supervisor = ${JSON.stringify(supervisor)};\n`;
for (const plugin of ['obsidian', 'google-workspace']) {
  const path = `plugins/${plugin}/adapters/owned-helper.mjs`;
  if (!process.argv.includes('--check')) await writeFile(new URL(path, root), content);
  else if (await load(path) !== content) {
    console.error(`Out of sync: ${path}`);
    process.exitCode = 1;
  }
}
