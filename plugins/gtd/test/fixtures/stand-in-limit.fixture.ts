// Run by test/stand-in-limit.test.ts in a test runner of its own: GTD meets a form the stand-in does not model in two
// tests, one of them nested, and none in a third. The body of each passes; only the stand-in's limit can fail it.
import { describe, it, type TestContext } from 'node:test';
import { Installation } from '../../features/support/installation.ts';

async function imports(t: TestContext, todo: string) {
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.project('Projects/Test project.md', `## TODO\n\n${todo}`);
  await installation.imported().catch(() => {});
}

it('meets a form the stand-in does not model', t => imports(t, '- [ ] Call the plumber %% after nine %%\n'));
describe('nested', () => {
  it('meets it inside a describe', t => imports(t, '- [ ] Call the plumber %% after nine %%\n'));
});
it('meets none', t => imports(t, '- [ ] Call the plumber\n'));
