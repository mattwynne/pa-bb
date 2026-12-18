import { readFile, writeFile } from 'node:fs/promises';

const source = 'shared/mail-dispatch/policy.ts';
const file = path => new URL(`../${path}`, import.meta.url);
const content = `/* Generated from ${source}. Do not edit this copy. */\n${await readFile(file(source), 'utf8')}`;
for (const plugin of ['email-unsubscribe', 'fastmail', 'google-workspace', 'xero']) {
  const target = `plugins/${plugin}/mail-dispatch.ts`;
  if (!process.argv.includes('--check')) await writeFile(file(target), content);
  else if (await readFile(file(target), 'utf8') !== content) {
    console.error(`Out of sync: ${target}`);
    process.exitCode = 1;
  }
}
