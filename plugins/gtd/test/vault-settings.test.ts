import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { Installation } from '../features/support/installation.ts';

test('unoffered legacy selections fail closed during unavailable discovery rather than silently selecting a different vault', async () => {
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one', projectsFolder: 'Life/Projects' }, sdk: { plugins: { callRpc: async (args: any) => {
    if (args.method === 'vaultLocations') throw new Error('sentinel-private-catalog');
    assert.equal(args.input.root, 'Life');
    assert.fail('Vault discovery failure must not try inventory');
  } } } });
  await plugin(host.bb);
  try {
    // Areas still come from the selected vault; Projects come from the catalog.
    const result = JSON.parse((await host.harness.behavior.runCli(['areas', '--json'])).stdout!);
    assert.equal(result.error.code, 'unconfigured'); assert.equal(result.source, undefined);
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /sentinel/);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('vault selector offers discovered roots, scopes folders relative to the vault, and preserves source references', async () => {
  let present = true; const folders: string[] = [];
  const host = createFakePluginHost({ pluginId: 'gtd', sdk: { plugins: { callRpc: async (args: any) => {
    if (args.method === 'vaultLocations') return { vaults: present ? [{ id: 'one', root: 'Life', name: 'Life' }] : [], incomplete: false };
    if (args.method === 'vaultInventory') {
      if (!present) throw new Error('Unavailable authorized root');
      const source = { vaultId: 'one', name: 'Container', cloudConnected: true, enabled: true, phase: 'ready', lastSuccess: null, failure: null };
      if (args.input.folders?.length === 0) return { source, notes: [], folders: [], incomplete: false };
      folders.push(args.input.root);
      return { source, notes: [{ path: 'Life/Areas/Launch.md', properties: {}, malformed: false }],
        folders: ['Life','Life/Projects','Life/Areas'], incomplete: false };
    }
    throw new Error('Unexpected method');
  } } } });
  await plugin(host.bb);
  try {
    await assert.rejects(host.harness.behavior.setSettings({ vaultId: 'unoffered' }));
    await host.harness.behavior.setSettings({ vaultId: 'one/Life', areasFolder: 'Areas' });
    // Before the first listing GTD has no copy of the Areas folder to offer.
    assert.notEqual((await host.harness.behavior.runCli(['area-targets', '--json'])).exitCode, 0);
    // The scheduled pass lists the chosen vault root, relative to its Areas folder, into GTD's copy.
    await host.harness.behavior.runSchedule('production-action-delivery');
    const result = JSON.parse((await host.harness.behavior.runCli(['area-targets', '--json'])).stdout!);
    assert.ok(folders.length && folders.every(root => root === 'Life'), JSON.stringify(folders));
    assert.ok(result.entries.some((entry: { path: string }) => entry.path === 'Life/Areas/Launch.md'), JSON.stringify(result));
    // The copy is offered unchanged when the vault cannot be read.
    present = false;
    const offline = await host.harness.behavior.runCli(['area-targets', '--json']);
    assert.deepEqual(JSON.parse(offline.stdout!), result);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('saved conversations are read from GTD and their mail is looked up at both providers', async t => {
  const gmail = 'https://mail.google.com/mail/?authuser=person%40example.com#all/beef';
  const fastmail = 'https://app.fastmail.com/mail/Archive/S_anchor?u=1234abcd';
  const archivedMail = gmail.replace('beef', 'abba');
  let mailReads = 0;
  const installation = new Installation({ rpc: ({ pluginId, method, input }) => {
    if (pluginId === 'google-workspace') {
      mailReads++;
      assert.equal(method, 'gmailConversationStatus');
      assert.deepEqual(input, { url: gmail });
      return { status: 'ok', unread: 2, sender: null, latestAt: null };
    }
    if (pluginId === 'fastmail') {
      mailReads++;
      assert.equal(method, 'fastmailConversationStatus');
      assert.deepEqual(input, { url: fastmail });
      return { status: 'ok', unread: 3, sender: null, latestAt: null, threadKey: 'a'.repeat(64) };
    }
  } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const ref = { source: 'vault', id: installation.project('Projects/Active/Launch.md', '## TODO\n\n## Active conversations\n\n' +
    `- [Workshop](<${gmail}>)\n- [Venue](<${fastmail}>)\n\n## Archived conversations\n\n- [Earlier booking](<${archivedMail}>)\n`) };
  installation.notes.set('Areas/Workshop.md', '## TODO\n\n');
  await installation.imported();
  // Shown from GTD, and the mail looked up live, with Obsidian offline.
  installation.offline = true;
  const rpc = installation.host.harness.behavior.callRpc;
  await assert.rejects(rpc('readCorrespondence', { ...ref, id: 'Areas/Workshop.md' }));
  assert.deepEqual(await rpc('readCorrespondence', ref), {
    active: { links: [{ title: 'Workshop', url: gmail }, { title: 'Venue', url: fastmail }] },
    archived: { links: [{ title: 'Earlier booking', url: archivedMail }] },
    snoozed: { links: [] },
  });
  assert.equal(mailReads, 0);
  assert.deepEqual((await rpc('refreshCorrespondence', ref) as { mail: unknown }).mail, [
    { url: gmail, mail: { status: 'ok', unread: 2, sender: null, latestAt: null } },
    { url: fastmail, mail: { status: 'ok', unread: 3, sender: null, latestAt: null, threadKey: 'a'.repeat(64) } },
  ]);
  assert.equal(mailReads, 2);
});

test('Area mail filters by status and includes projects in each assigned Area', async t => {
  const fastmail = 'https://app.fastmail.com/mail/Archive/S_area?u=1234abcd';
  const installation = new Installation({ rpc: ({ pluginId, method, input }) => {
    if (pluginId !== 'fastmail') return;
    assert.equal(method, 'fastmailConversationStatus');
    assert.deepEqual(input, { url: fastmail });
    return { status: 'ok', unread: 1, sender: null, latestAt: null, threadKey: 'b'.repeat(64) };
  } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.folders.push('Areas/Learning');
  for (const area of ['Areas/Learning.md', 'Areas/Learning/Nested.md', 'Areas/Home.md']) installation.notes.set(area, '## TODO\n\n');
  const matches = installation.project('Projects/Active/Matches.md', `## TODO\n\n## Active conversations\n\n- [Area mail](<${fastmail}>)\n`,
    { area: ['Areas/Learning/Nested.md', 'Areas/Home.md', 'Areas/Learning.md'] });
  const other = installation.project('Projects/Active/Other.md', '## TODO\n\n', { area: 'Areas/Home.md' });
  installation.project('Projects/Done/Finished.md', '## TODO\n\n', { area: 'Areas/Learning.md' });
  const unassigned = installation.project('Projects/Active/Unassigned.md', `## TODO\n\n## Archived conversations\n\n- [Area mail](<${fastmail}>)\n\n` +
    `## Snoozed conversations\n\n- [Snoozed mail](<${fastmail.replace('S_area', 'S_snoozed')}> "2026-12-01")\n`);
  await installation.imported();
  // The markers come from GTD's conversations: Obsidian is not asked.
  installation.offline = true;
  const rpc = installation.host.harness.behavior.callRpc;
  const area = { source: 'vault', areaId: 'Areas/Learning.md', status: 'active' };
  const first = await Promise.all([rpc('readAreaMailStatus', area), rpc('readAreaMailStatus', area)]);
  for (const rows of first) assert.deepEqual(rows, [{ id: matches, state: 'unread' }]);
  assert.deepEqual(await rpc('readAreaMailStatus', { ...area, areaId: null }), [{ id: unassigned, state: 'clear' }]);
  assert.deepEqual(await rpc('readAreaMailStatus', { ...area, areaId: 'Areas/Home.md' }), [
    { id: matches, state: 'unread' }, { id: other, state: 'clear' },
  ]);
  await assert.rejects(rpc('readAreaMailStatus', { ...area, source: 'wrong' }));
});

test('action conversion creates in the owning Area before removing the versioned action', async () => {
  const area = 'Areas/Learning.md';
  const other = 'Areas/Family.md';
  const action = 'Pack the [workshop tools](https://example.com/tools)';
  // Converting a Project's own Action is covered by the Projects feature; here the Action belongs to an Area.
  for (const scenario of ['area', 'stale', 'exists', 'details', 'bad_name', 'agent_failed'] as const) {
    const workerCalls: string[] = [];
    const worker = makeThreadResponse({ id: 'naming-worker', status: 'idle', visibility: 'hidden' });
    const installation = new Installation({
      dependencies: { chooseEmoji: async () => '' },
      sdk: {
        projects: { list: async () => [{ id: 'personal', kind: 'personal' }] },
        threads: {
          list: async () => [],
          experimental_listPluginMetadata: async () => ({ threads: [] }),
          spawn: async (args: any) => {
            workerCalls.push('spawn');
            assert.equal(args.projectId, 'personal');
            assert.equal(args.visibility, 'hidden');
            assert.equal(args.pluginMetadata?.actionProjectNaming, true);
            assert.ok(args.prompt?.endsWith(JSON.stringify({ action })));
            return worker;
          },
          wait: async ({ threadId }: any) => ({ matched: true, threadId, thread: worker, target: { kind: 'status', status: 'idle' } }),
          output: async () => {
            workerCalls.push('output');
            if (scenario === 'agent_failed') throw new Error('private provider content');
            return { output: JSON.stringify({ name: scenario === 'bad_name' ? '../private provider content' : 'Pack the workshop tools' }) };
          },
          archive: async () => { workerCalls.push('archive'); return { ok: true }; },
          stop: async () => { workerCalls.push('stop'); return { ok: true }; },
        },
      },
    });
    const details = scenario === 'details' ? '  - Check the kit\n' : '';
    installation.notes.set(area, `## TODO\n\n- [ ] ${action}\n${details}- [x] Book the room\n`);
    installation.notes.set(other, '## TODO\n\n');
    if (scenario === 'exists') installation.project('Projects/Pack workshop tools.md');
    try {
      await installation.imported();
      const host = installation.host;
      const rpc = host.harness.behavior.callRpc;
      const areaId = (await rpc('listAreas', {}) as { areas: { id: string; notePath?: string }[] }).areas.find(row => row.notePath === area)!.id;
      const listed = await rpc('readNoteActions', { kind: 'area', source: 'vault', id: areaId }) as { version: string };
      const version = scenario === 'stale' ? 'b'.repeat(64) : listed.version;
      const writes = installation.writes.length;
      const actionRef = { kind: 'area', source: 'vault', id: areaId, line: 1, version };
      const suggestion = await rpc('suggestActionProjectName', actionRef);
      const nameUnavailable = scenario === 'bad_name' || scenario === 'agent_failed';
      assert.deepEqual(suggestion, scenario === 'stale' ? { state: 'changed' } : scenario === 'details' ? { state: 'has_details' }
        : nameUnavailable ? { state: 'name_unavailable' } : { state: 'suggested', name: 'Pack the workshop tools' });
      assert.deepEqual(workerCalls, scenario === 'details' || scenario === 'stale' ? [] : ['spawn', 'output', 'archive', 'stop']);
      if (nameUnavailable) {
        const logs = JSON.stringify(host.harness.inspection.logEntries);
        assert.match(logs, /GTD action_project_name unavailable/);
        assert.doesNotMatch(logs, /private provider content/);
        continue;
      }
      const result = await rpc('createProjectFromAction', {
        ...actionRef, name: 'Pack workshop tools', operationId: randomUUID(),
      }) as { state: string; id?: string; undoToken?: string };
      const expected = { area: 'converted', stale: 'changed', exists: 'exists', details: 'has_details' }[scenario];
      assert.equal(result.state, expected, scenario);
      // The conversion is saved in GTD; the vault is not written.
      assert.equal(installation.writes.length, writes);
      const open = async () => (await rpc('readNoteActions', { kind: 'area', source: 'vault', id: areaId }) as { actions: { text: string; status: string }[] }).actions
        .filter(row => row.status !== 'done').map(row => row.text);
      if (expected === 'converted') {
        const listing = await host.harness.behavior.callAgentTool('gtd_list_projects', { status: 'all' }) as { content: { text: string }[] };
        const created = (JSON.parse(listing.content[0].text) as { projects: { id: string; title: string; areaIds?: string[] }[] })
          .projects.find(project => project.id === result.id);
        assert.equal(created?.title, 'Pack workshop tools');
        assert.deepEqual(created?.areaIds, [areaId]);
        assert.deepEqual(await open(), []);
        const undo = { undoToken: result.undoToken, operationId: randomUUID() };
        assert.deepEqual(await rpc('undoActionProjectRemoval', undo), { state: 'restored' });
        assert.deepEqual(await rpc('undoActionProjectRemoval', undo), { state: 'unavailable' });
        assert.deepEqual(await open(), [action]);
      } else assert.deepEqual(await open(), [action]);
      assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /private provider content|Pack the tools/);
    } finally { await installation.host.harness.lifecycle.dispose(); }
  }
});

test('a saved vault stays configured when Obsidian is unavailable at a later startup', async () => {
  const discovered = { vaults: [{ id: 'one', root: 'Life', name: 'Life' }], incomplete: false };
  const first = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Life' }, sdk: { plugins: { callRpc: async (args: any) => {
    if (args.method === 'vaultLocations') return discovered;
    throw new Error('Unavailable authorized root');
  } } } });
  await plugin(first.bb);
  const remembered = await first.bb.storage.kv.get('vault-options-v1');
  await first.harness.lifecycle.dispose();

  const inventoryRoots: string[] = [];
  const restarted = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Life' }, sdk: { plugins: { callRpc: async (args: any) => {
    if (args.method === 'vaultLocations') throw new Error('sentinel-private-catalog');
    inventoryRoots.push(args.input.root);
    throw new Error('Unavailable authorized root');
  } } } });
  await restarted.bb.storage.kv.set('vault-options-v1', remembered);
  await plugin(restarted.bb);
  try {
    // The import tries the saved vault rather than reporting it unset.
    restarted.harness.behavior.runService('project-catalog-import');
    for (let attempt = 0; attempt < 100 && !inventoryRoots.includes('Life'); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    const result = JSON.parse((await restarted.harness.behavior.runCli(['areas', '--json'])).stdout!);
    assert.notEqual(result.error?.code, 'unconfigured');
    assert.ok(inventoryRoots.includes('Life'), 'GTD reads the saved vault instead of reporting it unset');
    assert.doesNotMatch(JSON.stringify(restarted.harness.inspection.logEntries), /sentinel/);
  } finally { await restarted.harness.lifecycle.dispose(); }
});

