import assert from 'node:assert/strict';
import test from 'node:test';
import inboxZero from '../server.ts';

function settingsHarness() {
  let current;
  let fail = false;
  let descriptors;
  const tools = {};
  const warnings = [];
  const ensureAvailable = () => {
    if (fail) throw new Error('synthetic-private-provider-content');
  };
  inboxZero({
    settings: {
      define(values) {
        descriptors = values;
        current = Object.fromEntries(Object.entries(values).map(([key, field]) => [key, field.default]));
        return {
          async get() {
            ensureAvailable();
            return current;
          },
          async experimental_set(value) {
            ensureAvailable();
            for (const [key, field] of Object.entries(value)) descriptors[key].experimental_schema.parse(field);
            current = { ...current, ...value };
            return current;
          },
        };
      },
    },
    agents: { registerTool(value) { tools[value.name] = value; } },
    log: { warn(message) { warnings.push(message); } },
  });
  return {
    tools, descriptors, warnings,
    fail() { fail = true; },
  };
}

test('settings and agent use the same vault-relative path validation', async () => {
  const { tools, descriptors } = settingsHarness();
  const tool = tools.inbox_zero_log_folder;
  const descriptor = descriptors.logFolder;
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
  const { tools, warnings, fail } = settingsHarness();
  const tool = tools.inbox_zero_settings;
  fail();
  const results = [await tool.execute({}), await tool.execute({ logFolder: 'synthetic-private-folder' })];
  assert.ok(results.every(result => result.isError));
  assert.doesNotMatch(JSON.stringify(results), /synthetic-private/);
  assert.deepEqual(warnings, ['Inbox Zero settings read unavailable', 'Inbox Zero settings save unavailable']);
});

test('vault and rules updates preserve the saved log folder and validate each field', async () => {
  const { tools, descriptors } = settingsHarness();
  const tool = tools.inbox_zero_settings;
  assert.deepEqual(JSON.parse(await tool.execute({})), { vaultId: null, rulesNote: null, logFolder: null });

  for (const [key, invalid] of [['vaultId', 'invalid vault/path'], ['rulesNote', '../Rules.md'], ['rulesNote', 'Rules.txt']]) {
    assert.equal(descriptors[key].experimental_schema.safeParse(invalid).success, false);
    assert.equal(tool.parameters.safeParse({ [key]: invalid }).success, false);
  }

  await tools.inbox_zero_log_folder.execute({ logFolder: 'Agent Logs' });
  const saved = { vaultId: 'vault-a', rulesNote: 'Reference/Shared Rules.md', logFolder: 'Agent Logs' };
  assert.deepEqual(JSON.parse(await tool.execute({ vaultId: saved.vaultId, rulesNote: saved.rulesNote })), saved);
  assert.deepEqual(JSON.parse(await tool.execute({})), saved);
  assert.deepEqual(JSON.parse(await tool.execute({ rulesNote: '' })), { ...saved, rulesNote: null });
});
