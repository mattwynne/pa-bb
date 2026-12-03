import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import inboxZero from '../server.ts';

async function settingsHarness(discover = () => ({
  vaults: [{ id: 'vault-a', root: '', name: 'My Vault' }],
  incomplete: false,
})) {
  let current;
  let fail = false;
  let descriptors;
  const tools = {};
  const warnings = [];
  const ensureAvailable = () => {
    if (fail) throw new Error('synthetic-private-provider-content');
  };
  const database = new DatabaseSync(':memory:');
  await inboxZero({
    rpc: { register() {} },
    cli: { register() {} },
    storage: { kv: { async get() {}, async set() {} }, database: () => database, migrate: (db, statements) => statements.forEach(sql => db.exec(sql)) },
    onDispose() {},
    background: { schedule() {} },
    sdk: { plugins: { async callRpc({ pluginId, method, input, outputSchema }) {
      if (method === 'status') return outputSchema.parse({ vaults: [] });
      assert.deepEqual({ pluginId, method, input }, { pluginId: 'obsidian', method: 'vaultLocations', input: null });
      return outputSchema.parse(discover());
    } } },
    settings: {
      define(values) {
        descriptors = values;
        current = Object.fromEntries(Object.entries(values).map(([key, field]) => [key, field.default]));
        return {
          onChange() {},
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
  const { tools, descriptors } = await settingsHarness();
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
  const { tools, warnings, fail } = await settingsHarness();
  const tool = tools.inbox_zero_settings;
  fail();
  const results = [await tool.execute({}), await tool.execute({ logFolder: 'synthetic-private-folder' })];
  assert.ok(results.every(result => result.isError));
  assert.doesNotMatch(JSON.stringify(results), /synthetic-private/);
  assert.deepEqual(warnings, ['Inbox Zero settings read unavailable', 'Inbox Zero settings save unavailable']);
});

test('vault and rules updates preserve the saved log folder and validate each field', async () => {
  const { tools, descriptors } = await settingsHarness();
  const tool = tools.inbox_zero_settings;
  assert.deepEqual(JSON.parse(await tool.execute({})), { vaultId: null, rulesFolder: null, logFolder: null });

  for (const [key, invalid] of [['vaultId', 'invalid vault/path'], ['rulesFolder', '../Rules'], ['rulesFolder', '/Rules']]) {
    assert.equal(descriptors[key].experimental_schema.safeParse(invalid).success, false);
    assert.equal(tool.parameters.safeParse({ [key]: invalid }).success, false);
  }

  await tools.inbox_zero_log_folder.execute({ logFolder: 'Agent Logs' });
  const saved = { vaultId: 'vault-a', rulesFolder: 'Reference/Mail Rules', logFolder: 'Agent Logs' };
  assert.deepEqual(JSON.parse(await tool.execute({ vaultId: saved.vaultId, rulesFolder: saved.rulesFolder })), saved);
  assert.deepEqual(JSON.parse(await tool.execute({})), saved);
  assert.deepEqual(JSON.parse(await tool.execute({ rulesFolder: '' })), { ...saved, rulesFolder: null });
});

test('vault options use connected Obsidian names and allow clearing a selection', async () => {
  const { tools, descriptors } = await settingsHarness(() => ({
    vaults: [{ id: 'a', root: '', name: 'Notes' }, { id: 'b', root: '', name: 'Notes' }],
    incomplete: false,
  }));
  assert.deepEqual(descriptors.vaultId.options, ['__none__', 'a', 'b']);
  assert.equal(descriptors.vaultId.experimental_optionLabels.b, 'Notes (b)');
  assert.equal(JSON.parse(await tools.inbox_zero_list_vaults.execute({})).available, true);
  const settings = tools.inbox_zero_settings;
  assert.equal(JSON.parse(await settings.execute({ vaultId: 'b' })).vaultId, 'b');
  assert.equal(JSON.parse(await settings.execute({ vaultId: '' })).vaultId, null);
  assert.equal(settings.parameters.safeParse({ vaultId: 'disconnected' }).success, false);
});

test('vault discovery failures show a recovery hint and keep private details out of logs', async () => {
  const { descriptors, tools, warnings } = await settingsHarness(() => { throw new Error('private-vault-detail'); });
  assert.deepEqual(descriptors.vaultId.options, ['__none__']);
  assert.match(descriptors.vaultId.description, /reload Inbox Zero/);
  assert.deepEqual(JSON.parse(await tools.inbox_zero_list_vaults.execute({})), { vaults: [], available: false });
  assert.deepEqual(warnings, ['Inbox Zero vault discovery unavailable']);
});

test('nested and legacy settings keep the same provider destinations', async () => {
  const { descriptors, tools } = await settingsHarness(() => ({ vaults: [
    { id: 'one', root: 'Life', name: 'Life' }, { id: 'one', root: 'Team/Life', name: 'Life' },
  ], incomplete: false }));
  const settings = tools.inbox_zero_settings;
  const save = async input => JSON.parse(await settings.execute(settings.parameters.parse(input)));
  assert.deepEqual(descriptors.vaultId.options, ['__none__', 'one/Life', 'one/Team/Life', 'one']);
  const legacy = { vaultId: 'one', logFolder: 'Life/Log', rulesFolder: 'Life/Rules', referenceFolder: 'Life/Refs' };
  assert.deepEqual(await save(legacy), legacy);
  const nested = { ...legacy, selection: 'one/Life', root: 'Life' };
  assert.deepEqual(await save({ vaultId: 'one/Life' }), nested);
  assert.deepEqual(await save({ rulesFolder: 'Rules', referenceFolder: 'Refs', logFolder: 'Log' }), nested);
  assert.deepEqual(JSON.parse(await tools.inbox_zero_log_folder.execute({})), { logFolder: 'Life/Log' });
  assert.equal((await save({ rulesFolder: 'Lifestyle/Rules' })).rulesFolder, 'Life/Lifestyle/Rules');
});
