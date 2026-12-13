import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import inboxZero from '../server.ts';

const reviewMigration = 'CREATE TABLE IF NOT EXISTS decision_review_v1 (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)';

async function settingsHarness(discover = () => ({
  vaults: [{ id: 'vault-a', root: '', name: 'My Vault' }],
  incomplete: false,
}), saved = {}, kv = new Map([['vault-picker-upgrade-v1', { vaultId: '__none__' }]])) {
  let current;
  let listener;
  let fail = false;
  let descriptors;
  const tools = {};
  const rpc = {};
  const warnings = [];
  const ensureAvailable = () => {
    if (fail) throw new Error('synthetic-private-provider-content');
  };
  const database = new DatabaseSync(':memory:');
  database.exec(reviewMigration);
  await inboxZero({
    rpc: { register(_, handlers) { Object.assign(rpc, handlers); } },
    cli: { register() {} },
    events: { on() {} },
    storage: { kv: { async get(key) { return kv.get(key); }, async set(key, value) { kv.set(key, value); } }, database: () => database, migrate: (db, [first, ...newMigrations]) => {
      assert.equal(first, reviewMigration, 'the original Review migration occupies index zero');
      newMigrations.forEach(sql => db.exec(sql));
    } },
    onDispose() {},
    background: { schedule() {} },
    sdk: {
      providers: { async models({ providerId }) {
        if (providerId === 'broken') throw new Error('synthetic-private-catalog');
        return { models: providerId === 'other' ? [{ id: 'alternate' }] : [], selectedOnlyModels: [], modelLoadError: null };
      } },
      plugins: { async callRpc({ pluginId, method, input, outputSchema }) {
      if (method === 'status') return outputSchema.parse({ vaults: [] });
      assert.deepEqual({ pluginId, method, input }, { pluginId: 'obsidian', method: 'vaultLocations', input: null });
      return outputSchema.parse(discover());
    } } },
    settings: {
      define(values) {
        descriptors = values;
        current = Object.fromEntries(Object.entries(values).map(([key, field]) => {
          const allowed = field.type !== 'select' || field.options.includes(saved[key]);
          return [key, allowed ? saved[key] ?? field.default : field.default];
        }));
        return {
          onChange(fn) { listener = fn; },
          async get() {
            ensureAvailable();
            return current;
          },
          async experimental_set(value) {
            ensureAvailable();
            for (const [key, field] of Object.entries(value)) descriptors[key].experimental_schema.parse(field);
            const prev = current;
            current = { ...current, ...value };
            listener?.(current, prev);
            return current;
          },
        };
      },
    },
    agents: { configure() {}, registerTool(value) { tools[value.name] = value; } },
    log: { warn(message) { warnings.push(message); } },
  });
  return {
    tools, rpc, descriptors, warnings, values: () => current,
    fail() { fail = true; },
  };
}

test('review model is independent of existing folder settings and is shared by Settings and agents', async () => {
  const savedFolders = { vault: 'vault-a', rulesPath: 'Rules', logPath: 'Logs' };
  const kv = new Map([['vault-picker-upgrade-v1', { vaultId: '__none__' }]]);
  const { rpc, tools, warnings } = await settingsHarness(undefined, savedFolders, kv);
  const ctx = { experimental_caller: { kind: 'client' } };
  const tool = tools.inbox_zero_review_model;
  const choice = { providerId: 'other', model: 'alternate', reasoningLevel: 'medium' };
  assert.deepEqual(JSON.parse(await tool.execute({})), { providerId: 'codex', model: 'gpt-6.2-sol', reasoningLevel: 'medium' });
  assert.deepEqual(await rpc.reviewModelSave(choice, ctx), choice);
  assert.deepEqual(JSON.parse(await tool.execute({})), choice);
  const unavailable = await tool.execute({ choice: { ...choice, providerId: 'broken' } });
  assert.equal(unavailable.isError, true);
  assert.doesNotMatch(JSON.stringify(unavailable), /synthetic-private/);
  assert.deepEqual(warnings, ['Inbox Zero review model catalog unavailable']);
  const unknownModel = await tool.execute({ choice: { ...choice, model: 'missing' } });
  assert.equal(unknownModel.isError, true);
  assert.match(unknownModel.content[0].text, /does not offer/);
  const restarted = await settingsHarness(undefined, savedFolders, kv);
  assert.deepEqual(await restarted.rpc.reviewModelRead(null, ctx), choice);
  assert.deepEqual(JSON.parse(await restarted.tools.inbox_zero_settings.execute({})),
    { vaultId: 'vault-a', rulesFolder: 'Rules', logFolder: 'Logs' });
});

test('settings and agent use the same vault-relative path validation', async () => {
  const { tools, descriptors } = await settingsHarness();
  const tool = tools.inbox_zero_log_folder;
  const descriptor = descriptors.logPath;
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
    assert.equal(descriptors[key === 'vaultId' ? 'vault' : 'rulesPath'].experimental_schema.safeParse(invalid).success, false);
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
  assert.deepEqual(descriptors.vault.options, ['__none__', 'a', 'b']);
  assert.equal(descriptors.vault.experimental_optionLabels.b, 'Notes (b)');
  assert.equal(JSON.parse(await tools.inbox_zero_list_vaults.execute({})).available, true);
  const settings = tools.inbox_zero_settings;
  assert.equal(JSON.parse(await settings.execute({ vaultId: 'b' })).vaultId, 'b');
  assert.equal(JSON.parse(await settings.execute({ vaultId: '' })).vaultId, null);
  assert.equal(settings.parameters.safeParse({ vaultId: 'disconnected' }).success, false);
});

test('vault discovery failures show a recovery hint and keep private details out of logs', async () => {
  const { descriptors, tools, warnings } = await settingsHarness(() => { throw new Error('private-vault-detail'); });
  assert.deepEqual(descriptors.vault.options, ['__none__']);
  assert.match(descriptors.vault.description, /reload Inbox Zero/);
  assert.deepEqual(JSON.parse(await tools.inbox_zero_list_vaults.execute({})), { vaults: [], available: false });
  assert.deepEqual(warnings, ['Inbox Zero vault discovery unavailable']);
});

const nestedVaults = () => ({ vaults: [{ id: 'one', root: 'Life', name: 'Life' },
  { id: 'one', root: 'Team/Life', name: 'Life' }], incomplete: false });
const oldFolders = { rulesFolder: 'Life/Rules', logFolder: 'Life/Logs' };

test('upgrade and restart keep provider destinations while settings show relative folders', async () => {
  for (const vaultId of ['one', 'one/Life']) {
    const kv = new Map([['vault-picker-upgrade-v1', { vaultId, ...oldFolders, referenceFolder: 'Unused legacy reference folder' }]]);
    const h = await settingsHarness(nestedVaults, oldFolders, kv);
    assert.deepEqual(h.descriptors.vault.options, ['__none__', 'one/Life', 'one/Team/Life']);
    assert.deepEqual([h.values().vault, h.values().rulesPath, h.values().logPath],
      ['one/Life', 'Rules', 'Logs']);
    const restarted = await settingsHarness(nestedVaults, h.values(), kv);
    const tool = restarted.tools.inbox_zero_settings;
    const expected = { vaultId: 'one', root: 'Life', selection: 'one/Life', ...oldFolders };
    assert.deepEqual(JSON.parse(await tool.execute({})), expected);
    assert.deepEqual(JSON.parse(await tool.execute({ logFolder: 'Life/Logs' })), expected);
    assert.deepEqual(JSON.parse(await tool.execute({ rulesFolder: 'Life/Life/Rules' })), { ...expected, rulesFolder: 'Life/Life/Rules' });
    assert.equal(restarted.values().rulesPath, 'Life/Rules');
  }
});

test('unproven destinations stay on the original connection until a vault is chosen', async () => {
  for (const [folders, incomplete] of [[{ ...oldFolders, logFolder: 'Other/Logs' }, false],
    [{ ...oldFolders, logFolder: 'Life' }, false], [oldFolders, true], [{ rulesFolder: '', logFolder: '' }, false]]) {
    const kv = new Map([['vault-picker-upgrade-v1', { vaultId: 'one', ...folders }]]);
    const h = await settingsHarness(() => ({ ...nestedVaults(), incomplete }), folders, kv);
    assert.equal(h.values().vault, undefined);
    assert.deepEqual(h.descriptors.vault.options, ['__none__', 'one/Life', 'one/Team/Life']);
    const read = JSON.parse(await h.tools.inbox_zero_settings.execute({}));
    assert.equal(read.vaultId, 'one');
    assert.equal(read.logFolder, folders.logFolder || null);
    assert.equal(read.rulesFolder, folders.rulesFolder || null);
  }
});

test('one root cannot claim unrelated paths, paths on another connection, or unrepresentable folders', async () => {
  const { migrateFolders } = await import('../vault-upgrade.ts');
  const choices = [{ vaultId: 'one/Life' }];
  for (const logFolder of ['Rules', 'Elsewhere/Logs', 'Lifestyle/Logs', 'Life', 'Life/ Logs']) {
    assert.equal(migrateFolders('one', { ...oldFolders, logFolder }, choices, true), undefined);
  }
  assert.equal(migrateFolders('two', oldFolders, choices, true), undefined);
  assert.equal(migrateFolders('one', oldFolders, choices, false), undefined);
});

test('incomplete discovery preserves saved settings through restart', async () => {
  const kv = new Map([['vault-picker-upgrade-v1', { vaultId: 'one/Life', ...oldFolders }]]);
  const incomplete = () => ({ vaults: [], incomplete: true });
  const pending = await settingsHarness(incomplete, oldFolders, kv);
  const read = async h => JSON.parse(await h.tools.inbox_zero_settings.execute({}));
  const expected = { vaultId: 'one', root: 'Life', selection: 'one/Life', ...oldFolders };
  assert.deepEqual(await read(pending), expected);
  const restored = await settingsHarness(nestedVaults, pending.values(), kv);
  assert.deepEqual(await read(restored), expected);
  kv.delete('known-vault-locations');
  const unavailable = await settingsHarness(incomplete, restored.values(), kv);
  assert.equal(unavailable.values().vault, 'one/Life');
  assert.deepEqual(await read(unavailable), expected);
});
