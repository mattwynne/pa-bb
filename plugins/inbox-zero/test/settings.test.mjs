import assert from 'node:assert/strict';
import test from 'node:test';
import inboxZero from '../server.ts';

function settingsHarness() {
  let current = { logFolder: '' };
  let fail = false;
  let descriptor;
  let tool;
  const warnings = [];
  const ensureAvailable = () => {
    if (fail) throw new Error('synthetic-private-provider-content');
  };
  inboxZero({
    settings: {
      define({ logFolder }) {
        descriptor = logFolder;
        return {
          async get() {
            ensureAvailable();
            return current;
          },
          async experimental_set(value) {
            ensureAvailable();
            descriptor.experimental_schema.parse(value.logFolder);
            current = value;
            return current;
          },
        };
      },
    },
    agents: { registerTool(value) { tool = value; } },
    log: { warn(message) { warnings.push(message); } },
  });
  return {
    tool, descriptor, warnings,
    fail() { fail = true; },
  };
}

test('settings and agent use the same vault-relative path validation', async () => {
  const { tool, descriptor } = settingsHarness();
  for (const logFolder of ['/outside', '../outside', 'Logs/../outside', 'Logs//Subfolder', 'C:/outside', 'Logs\\Outside', 'Logs\nOutside']) {
    assert.equal(descriptor.experimental_schema.safeParse(logFolder).success, false);
    assert.equal(tool.parameters.safeParse({ logFolder }).success, false);
  }

  assert.deepEqual(JSON.parse(await tool.execute({})), { logFolder: null });
  assert.deepEqual(JSON.parse(await tool.execute({ logFolder: 'Journals/Agent Logs' })), {
    logFolder: 'Journals/Agent Logs',
  });
  assert.deepEqual(JSON.parse(await tool.execute({})), { logFolder: 'Journals/Agent Logs' });
  assert.deepEqual(JSON.parse(await tool.execute({ logFolder: '' })), { logFolder: null });
});

test('setting failures report the operation without logging arguments or errors', async () => {
  const { tool, warnings, fail } = settingsHarness();
  fail();
  const results = [await tool.execute({}), await tool.execute({ logFolder: 'synthetic-private-folder' })];
  assert.ok(results.every(result => result.isError));
  assert.doesNotMatch(JSON.stringify(results), /synthetic-private/);
  assert.deepEqual(warnings, ['Inbox Zero settings read unavailable', 'Inbox Zero settings save unavailable']);
});
