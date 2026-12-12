import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

// In node tests, a form of note the stand-in does not model fails the test that met it, whatever GTD made of the
// refusal, and no other test (Plan 071).
it('a form the stand-in does not model fails the node test that met it', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { NODE_TEST_CONTEXT: _parent, ...env } = process.env;
  const output = await new Promise<string>(resolve => execFile(process.execPath,
    ['--import', 'tsx', '--test', '--test-reporter=tap', 'test/fixtures/stand-in-limit.fixture.ts'],
    { cwd: root, env, timeout: 60_000 }, (_error, stdout) => resolve(stdout)));
  const result = (name: string) => output.match(new RegExp(`^\\s*(ok|not ok) \\d+ - ${name}$`, 'm'))?.[1];
  assert.deepEqual(['meets a form the stand-in does not model', 'meets it inside a describe', 'meets none'].map(result),
    ['not ok', 'not ok', 'ok'], output);
  assert.match(output, /The stand-in Obsidian does not model an Obsidian %% comment/);
});
