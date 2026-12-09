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

test('correspondence reads scoped landing-note links and routes saved URLs to both providers', async t => {
  const gmail = 'https://mail.google.com/mail/?authuser=person%40example.com#all/beef';
  const fastmail = 'https://app.fastmail.com/mail/Archive/S_anchor?u=1234abcd';
  const archivedMail = gmail.replace('beef', 'abba');
  const path = 'Projects/Active/Launch.md';
  let mailReads = 0;
  let noteChanged = false;
  const installation = new Installation({ rpc: ({ pluginId, method, input }) => {
    if (method === 'readSectionLinks' && input.path === path) {
      assert.equal(pluginId, 'obsidian');
      assert.equal(input.vaultId, 'vault');
      const lists = {
        'Active conversations': [{ title: 'Workshop', url: gmail }],
        'Archived conversations': [{ title: 'Earlier booking', url: archivedMail }, { title: 'Duplicate', url: gmail }],
        'Snoozed conversations': [],
        Correspondence: [{ title: 'Duplicate', url: gmail }, { title: 'Old booking', url: archivedMail }, { title: 'Venue', url: fastmail }],
      };
      const heading = input.heading as keyof typeof lists;
      assert.ok(Object.hasOwn(lists, heading));
      return { hash: (noteChanged && heading === 'Correspondence' ? 'b' : 'a').repeat(64), links: lists[heading], incomplete: false };
    }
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
  const ref = { source: 'vault', id: installation.project(path) };
  installation.notes.set('Areas/Workshop.md', '## TODO\n\n');
  await installation.imported();
  const rpc = installation.host.harness.behavior.callRpc;
  await assert.rejects(rpc('readCorrespondence', { ...ref, id: 'Areas/Workshop.md' }));
  assert.deepEqual(await rpc('readCorrespondence', ref), {
    active: { links: [{ title: 'Workshop', url: gmail }, { title: 'Venue', url: fastmail }], incomplete: false },
    archived: { links: [{ title: 'Earlier booking', url: archivedMail }], incomplete: false },
    snoozed: { links: [], incomplete: false },
  });
  assert.equal(mailReads, 0);
  assert.deepEqual(await rpc('readCorrespondenceStatus', ref), [
    { url: gmail, mail: { status: 'ok', unread: 2, sender: null, latestAt: null } },
    { url: fastmail, mail: { status: 'ok', unread: 3, sender: null, latestAt: null, threadKey: 'a'.repeat(64) } },
  ]);
  assert.equal(mailReads, 2);
  noteChanged = true;
  await assert.rejects(rpc('readCorrespondenceStatus', ref), /Could not read correspondence/);
  assert.equal(mailReads, 2);
});

test('Area mail filters by status and includes projects in each assigned Area', async t => {
  const paths: string[] = [];
  const fastmail = 'https://app.fastmail.com/mail/Archive/S_area?u=1234abcd';
  const installation = new Installation({ rpc: ({ pluginId, method, input }) => {
    if (pluginId === 'fastmail') {
      assert.equal(method, 'fastmailConversationStatus');
      assert.deepEqual(input, { url: fastmail });
      return { status: 'ok', unread: 1, sender: null, latestAt: null, threadKey: 'b'.repeat(64) };
    }
    if (method !== 'readSectionLinks') return;
    paths.push(input.path);
    const active = input.path.endsWith('/Matches.md') && input.heading === 'Correspondence';
    const archived = input.path.endsWith('/Unassigned.md') && input.heading === 'Archived conversations';
    const snoozed = input.path.endsWith('/Unassigned.md') && input.heading === 'Snoozed conversations';
    const links = active || archived ? [{ title: 'Area mail', url: fastmail }] : snoozed
      ? [{ title: 'Snoozed mail', url: fastmail.replace('S_area', 'S_snoozed'), returnDate: '2026-12-01' }] : [];
    return { hash: 'a'.repeat(64), links, incomplete: false };
  } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.folders.push('Areas/Learning');
  for (const area of ['Areas/Learning.md', 'Areas/Learning/Nested.md', 'Areas/Home.md']) installation.notes.set(area, '## TODO\n\n');
  const matches = installation.project('Projects/Active/Matches.md', '## TODO\n\n',
    { area: ['Areas/Learning/Nested.md', 'Areas/Home.md', 'Areas/Learning.md'] });
  const other = installation.project('Projects/Active/Other.md', '## TODO\n\n', { area: 'Areas/Home.md' });
  installation.project('Projects/Done/Finished.md', '## TODO\n\n', { area: 'Areas/Learning.md' });
  const unassigned = installation.project('Projects/Active/Unassigned.md');
  await installation.imported();
  paths.length = 0;
  const rpc = installation.host.harness.behavior.callRpc;
  const area = { source: 'vault', areaId: 'Areas/Learning.md', status: 'active' };
  const first = await Promise.all([rpc('readAreaMailStatus', area), rpc('readAreaMailStatus', area)]);
  for (const rows of first) assert.deepEqual(rows, [{ id: matches, state: 'unread' }]);
  assert.deepEqual(await rpc('readAreaMailStatus', { ...area, areaId: null }), [{ id: unassigned, state: 'clear' }]);
  assert.deepEqual(await rpc('readAreaMailStatus', { ...area, areaId: 'Areas/Home.md' }), [
    { id: matches, state: 'unread' }, { id: other, state: 'clear' },
  ]);
  await assert.rejects(rpc('readAreaMailStatus', { ...area, source: 'wrong' }));
  assert.equal(paths.filter(path => path === 'Projects/Active/Matches.md').length, 8);
  assert.equal(paths.filter(path => path === 'Projects/Active/Other.md').length, 4);
  assert.equal(paths.filter(path => path === 'Projects/Active/Unassigned.md').length, 4);
  assert.equal(paths.length, 16);
});

test('agent correspondence tools page saved links, open exact URLs, and archive with checked receipts', async t => {
  const path = 'Projects/Active/Launch.md';
  const url = 'https://mail.google.com/mail/?authuser=person%40example.com#all/beef';
  const workshop = { title: 'Workshop', url };
  const unsupported = { title: 'Lookalike', url: 'https://mail.google.com.example/mail/example' };
  let active = [workshop, unsupported, ...Array.from({ length: 9 }, (_, i) => ({ title: `Link ${i}`, url: url.replace('beef', `abc${i}`) }))];
  const archived: typeof active = [];
  let hash = 'a'.repeat(64);
  let loseReceipt = true;
  const operations: string[] = [];
  const installation = new Installation({ rpc: (args: any) => {
    if (args.input?.path !== path || !['readSectionLinks', 'moveSectionLink'].includes(args.method)) return;
    assert.equal(args.pluginId, 'obsidian');
    if (args.method === 'readSectionLinks') return { hash, incomplete: false, links: args.input.heading === 'Active conversations' ? active
      : args.input.heading === 'Archived conversations' ? archived : [] };
    const { operationId } = args.input;
    assert.deepEqual(args.input, { vaultId: 'vault', path, from: ['Active conversations', 'Correspondence'], to: 'Archived conversations',
      url, expectedHash: hash, operationId });
    operations.push(operationId);
    if (loseReceipt) throw new Error('private sentinel ' + url);
    active = active.filter(link => link.url !== url);
    archived.push(workshop);
    hash = 'b'.repeat(64);
    return { operationId, outcome: 'saved_locally_pending_sync' };
  } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const ref = { source: 'vault', id: installation.project(path) };
  await installation.imported();
  const host = installation.host;
  {
    const run = async (name: string, input: unknown, isError?: true) => {
      const result = await host.harness.behavior.callAgentTool('gtd_' + name, input);
      assert.ok(typeof result !== 'string');
      assert.equal(result.isError, isError);
      const content = result.content[0];
      assert.equal(content?.type, 'text');
      return JSON.parse(content.text);
    };
    const page = await run('list_correspondence', ref);
    const [first, second] = page.conversations;
    assert.deepEqual({ title: first.title, status: first.status, provider: first.provider }, { title: 'Workshop', status: 'active', provider: 'gmail' });
    assert.equal(page.nextOffset, 10);
    const continuation = { ...ref, offset: page.nextOffset, version: page.version };
    assert.equal((await run('list_correspondence', continuation)).conversations.length, 1);
    assert.deepEqual(await run('open_correspondence', { ...ref, conversationId: first.conversationId }),
      { title: 'Workshop', href: url, status: 'active', provider: 'gmail' });
    assert.equal((await run('open_correspondence', { ...ref, conversationId: second.conversationId }, true)).code, 'unsupported');

    const operationId = '12345678-1234-4123-8123-123456789abc';
    const input = { ...ref, conversationId: first.conversationId, operationId };
    const uncertain = await run('archive_correspondence', input, true);
    assert.equal(uncertain.state, 'uncertain');
    assert.equal(uncertain.operationId, operationId);
    assert.deepEqual(operations, [operationId]);
    assert.doesNotMatch(JSON.stringify(uncertain) + JSON.stringify(host.harness.inspection.logEntries), /sentinel|person%40|Launch\.md/);

    loseReceipt = false;
    const confirmed = await run('archive_correspondence', { ...input, operationId: '12345678-1234-4123-8123-123456789def' });
    assert.equal(confirmed.state, 'archived');
    assert.equal(confirmed.outcome, 'saved_locally_pending_sync');
    assert.deepEqual(await run('archive_correspondence', input), { state: 'already_archived' });
    assert.equal(operations.length, 2);
    assert.equal((await run('list_correspondence', continuation, true)).code, 'changed');
    const filtered = await run('list_correspondence', { ...ref, status: 'archived' });
    assert.deepEqual(filtered.conversations, [{ ...first, status: 'archived' }]);
  }
});
test('adding correspondence verifies the provider and files an exact link once under the requested status', async t => {
  const path = 'Projects/Active/Launch.md';
  const gmail = 'https://mail.google.com/mail/?authuser=person%40example.com#all/beef';
  const fastmail = 'https://app.fastmail.com/mail/Archive/S_anchor?u=1234abcd';
  const badAccount = gmail.replace('person', 'other');
  let hash = 'a'.repeat(64);
  const sections = new Map<string, { title: string; url: string }[]>();
  const verified: string[] = [];
  const writes: Array<{ heading: string; url: string }> = [];
  const installation = new Installation({ rpc: (args: any) => {
    if (args.method === 'gmailConversationStatus' || args.method === 'fastmailConversationStatus') {
      const { url } = args.input;
      assert.equal(args.pluginId, url === fastmail ? 'fastmail' : 'google-workspace');
      verified.push(url);
      return url === badAccount ? { status: 'account_missing' } : { status: 'ok', unread: 0, sender: null, latestAt: null };
    }
    if (args.input?.path !== path || !['readSectionLinks', 'addSectionLink'].includes(args.method)) return;
    assert.equal(args.pluginId, 'obsidian');
    assert.equal(args.input.vaultId, 'vault');
    const { heading, title, url, operationId } = args.input;
    const links = sections.get(heading) ?? [];
    if (args.method === 'readSectionLinks') return { hash, links, incomplete: false };
    assert.equal(args.method, 'addSectionLink');
    assert.equal(args.input.expectedHash, hash);
    writes.push({ heading, url });
    sections.set(heading, [...links, { title, url }]);
    hash = (writes.length === 1 ? 'b' : 'c').repeat(64);
    return { operationId, outcome: 'saved_locally_pending_sync' };
  } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const ref = { source: 'vault', id: installation.project(path) };
  await installation.imported();
  const host = installation.host;
  {
    const add = async (url: string, index: number, status?: 'active' | 'archived', isError?: true) => {
      const operationId = `12345678-1234-4123-8123-123456789ab${index}`;
      const result = await host.harness.behavior.callAgentTool('gtd_add_correspondence', { ...ref, url, title: 'Re: [Launch] *plan*', status, operationId });
      assert.ok(typeof result !== 'string');
      assert.equal(result.isError, isError);
      const content = result.content[0];
      assert.equal(content?.type, 'text');
      return JSON.parse(content.text);
    };
    const rejected = await add(badAccount, 1, undefined, true);
    assert.equal(rejected.code, 'mail_unverified');
    assert.equal(rejected.mailStatus, 'account_missing');
    assert.equal((await add('https://mail.google.com.example/mail/Inbox/', 2, undefined, true)).code, 'unsupported');
    assert.equal(writes.length, 0);
    const active = await add(gmail, 3);
    assert.equal(active.state, 'added');
    assert.equal(active.status, 'active');
    assert.deepEqual(await add(gmail, 4, 'archived'), { state: 'already_linked', status: 'active', conversationId: active.conversationId });
    const archived = await add(fastmail, 5, 'archived');
    assert.equal(archived.state, 'added');
    assert.equal(archived.status, 'archived');
    assert.deepEqual(verified, [badAccount, gmail, fastmail]);
    assert.deepEqual(writes, [{ heading: 'Active conversations', url: gmail }, { heading: 'Archived conversations', url: fastmail }]);
    const listing = await host.harness.behavior.callRpc('readCorrespondence', ref);
    assert.deepEqual(listing, { active: { links: sections.get('Active conversations'), incomplete: false },
      archived: { links: sections.get('Archived conversations'), incomplete: false }, snoozed: { links: [], incomplete: false } });
  }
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
      const open = async () => (await rpc('listActions', { kind: 'area', source: 'vault', id: areaId }) as { text: string; status: string }[])
        .filter(row => row.status !== 'done').map(row => row.text);
      if (expected === 'converted') {
        const created = (await rpc('listProjects', { status: 'all' }) as { projects: { id: string; title: string; areaIds?: string[] }[] })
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

test('snooze and refresh share agent and UI rules and persist both wake conditions', async t => {
  const path = 'Projects/Active/Launch.md';
  const url = 'https://mail.google.com/mail/?authuser=example%40example.com#all/beef';
  const dueUrl = url.replace('beef', 'face');
  const workshop = { title: 'Workshop', url };
  const due = { title: 'Follow-up', url: dueUrl, returnDate: '2026-11-26' };
  const active = 'Active conversations', snoozed = 'Snoozed conversations';
  const sections = new Map<string, (typeof workshop & { returnDate?: string })[]>([[active, [workshop]], [snoozed, [due]]]);
  let hash = 'a'.repeat(64);
  let now = Date.parse('2026-11-26T06:59:59Z'); // Still November 25 in Vancouver.
  let unread = 1, mailReads = 0, saves = 0, loseReceipt = false;
  const installation = new Installation({ clock: () => now,
    rpc: (args: any) => {
      if (args.method === 'gmailConversationStatus') {
        mailReads++;
        return args.input.url === dueUrl || unread < 0 ? { status: 'unavailable' }
          : { status: 'ok', unread, sender: null, latestAt: null };
      }
      if (args.input?.path !== path || !['readSectionLinks', 'editDatedSectionLinks'].includes(args.method)) return;
      assert.equal(args.pluginId, 'obsidian');
      if (args.method === 'readSectionLinks') {
        assert.equal(!!args.input.dated, args.input.heading === snoozed);
        return { hash, incomplete: false, links: sections.get(args.input.heading) ?? [] };
      }
      assert.equal(args.method, 'editDatedSectionLinks');
      const { from, to, urls, returnDate, expectedHash, operationId } = args.input;
      assert.equal(expectedHash, hash);
      if (loseReceipt) throw new Error('private sentinel ' + url);
      for (const heading of from) sections.set(heading, (sections.get(heading) ?? []).filter(link => !urls.includes(link.url)));
      const moved = [workshop, due].filter(link => urls.includes(link.url))
        .map(({ title, url }) => ({ title, url, ...(returnDate && { returnDate }) }));
      sections.set(to, [...(sections.get(to) ?? []), ...moved]);
      saves++;
      hash = saves.toString(16).padStart(64, '0');
      return { operationId, outcome: 'saved_locally_pending_sync' };
    },
  });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const ref = { source: 'vault', id: installation.project(path) };
  await installation.imported();
  const host = installation.host;
  {
    const rpc = host.harness.behavior.callRpc;
    const agent = async (name: string, input: unknown) => {
      const result = await host.harness.behavior.callAgentTool('gtd_' + name, input);
      assert.ok(typeof result !== 'string' && result.content[0]?.type === 'text');
      return JSON.parse(result.content[0].text);
    };
    const { conversations: [row] } = await agent('list_correspondence', { ...ref, status: 'active' });
    const target = { ...ref, conversationId: row.conversationId };
    const snooze = (returnDate: string) => agent('snooze_correspondence', { ...target, returnDate, operationId: randomUUID() });
    assert.equal(mailReads, 0);
    assert.deepEqual(await snooze('2026-11-25'), { state: 'blocked', reason: 'date_due' });
    assert.deepEqual(await snooze('2026-11-27'), { state: 'blocked', reason: 'unread' });
    unread = -1;
    assert.deepEqual(await snooze('2026-11-27'), { state: 'blocked', reason: 'mail_unavailable' });
    assert.equal(saves, 0);
    unread = 0;
    assert.equal((await snooze('2026-11-27')).state, 'snoozed');
    const beforeList = mailReads;
    const listed = await agent('list_correspondence', { ...ref, status: 'snoozed' });
    assert.deepEqual(listed.conversations.map((item: { returnDate: string }) => item.returnDate), ['2026-11-26', '2026-11-27']);
    assert.equal(mailReads, beforeList);
    assert.equal((await rpc('changeCorrespondenceSnooze', { ...ref, url, operationId: randomUUID(),
      change: { kind: 'snooze', returnDate: '2026-11-29' } }) as { state: string }).state, 'snoozed');
    const beforeMidnight = await agent('refresh_correspondence', ref);
    assert.deepEqual(beforeMidnight.returned, []);
    assert.equal(beforeMidnight.snoozedMailIncomplete, true);
    assert.deepEqual(beforeMidnight.active, []);
    now += 1000;
    unread = 2;
    loseReceipt = true;
    const uncertain = await agent('refresh_correspondence', ref);
    assert.equal(uncertain.receipt.outcome, 'uncertain');
    assert.deepEqual(uncertain.returned, []);
    assert.match(uncertain.nextAction, /receipt/);
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /sentinel|example%40|Launch\.md/);
    loseReceipt = false;
    const refreshed = await rpc('refreshCorrespondence', ref) as { returned: { reason: string }[]; mail: { mail: { unread?: number } }[] };
    assert.deepEqual(refreshed.returned.map(row => row.reason), ['date', 'unread']);
    assert.deepEqual(refreshed.mail.map(row => row.mail.unread), [undefined, 2]);
    assert.equal(saves, 3);
    unread = 0;
    assert.deepEqual((await agent('refresh_correspondence', ref)).returned, []);
    assert.equal((await snooze('2026-11-29')).state, 'snoozed');
    assert.equal((await agent('unsnooze_correspondence', { ...target, operationId: randomUUID() })).state, 'unsnoozed');
    assert.equal((await agent('list_correspondence', { ...ref, status: 'snoozed' })).conversations.length, 0);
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

test('Review correspondence preserves the save boundary and reads only the exact project receipt', async t => {
  const path = 'Projects/Active/Launch.md';
  const url = 'https://app.fastmail.com/mail/Archive/T_example.M_example?u=1234abcd';
  let operationId = randomUUID();
  const hash = 'a'.repeat(64);
  const title = 'Synthetic correspondence';
  const missing = 'SYNTHETIC-PRIVATE-REPLY';
  let receipt: 'not_saved' | 'uncertain' | 'saved_locally_pending_sync' | null = null;
  let receiptHash = hash;
  let linked = false;
  let saves = 0;
  let writeCheckBusy = false;
  const installation = new Installation({ rpc: (args: any) => {
    if (args.method === 'fastmailConversationStatus') {
      assert.deepEqual(args.input, { url });
      return { status: 'ok', unread: 0, sender: null, latestAt: null };
    }
    // The import's own note reads carry no operation ID; the vault answers them.
    if (args.input?.path !== path || args.method === 'noteEvidence' && !args.input.operationId ||
        !['readSectionLinks', 'noteEvidence', 'addSectionLink'].includes(args.method)) return;
    assert.equal(args.pluginId, 'obsidian');
    assert.equal(args.input.vaultId, 'vault');
    if (args.method === 'readSectionLinks') return {
      hash, incomplete: false, links: linked && args.input.heading === 'Active conversations' ? [{ title, url }] : [],
    };
    assert.equal(args.input.operationId, operationId);
    if (args.method === 'noteEvidence') return { hash: receiptHash, properties: { private: missing }, receipt };
    assert.equal(args.method, 'addSectionLink');
    assert.equal(args.input.expectedHash, hash);
    saves++;
    if (writeCheckBusy) return { operationId, outcome: 'not_saved', reason: 'busy' };
    throw new experimental_PluginRpcCallError({ code: 'transport_error', message: missing });
  } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const reference = { source: 'vault', id: installation.project(path) };
  await installation.imported();
  const host = installation.host;
  {
    const rpc = host.harness.behavior.callRpc;
    const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
    const result = await rpc('addCorrespondence', { ...reference, url, title, operationId }, caller);
    assert.deepEqual(result, { state: 'uncertain', operationId, failure: { stage: 'obsidian_save', code: 'transport_error' },
      nextAction: 'Inspect the Obsidian receipt for this operation ID before trying another edit.' });
    const inspect = () => rpc('inspectReviewCorrespondence', { ...reference, url, operationId }, caller);
    await assert.rejects(rpc('inspectReviewCorrespondence', { ...reference, url, operationId }), /Use Inbox Zero/);
    assert.equal(await inspect(), 'receipt_missing');
    receipt = 'uncertain';
    assert.equal(await inspect(), 'receipt_uncertain');
    receipt = 'saved_locally_pending_sync';
    assert.equal(await inspect(), 'saved_link_missing');
    receipt = 'not_saved';
    assert.equal(await inspect(), 'not_saved');
    receiptHash = 'b'.repeat(64);
    assert.equal(await inspect(), 'unavailable');
    linked = true;
    assert.equal(await inspect(), 'linked');
    assert.equal(saves, 1);
    linked = false;
    writeCheckBusy = true;
    operationId = randomUUID();
    assert.deepEqual(await rpc('addCorrespondence', { ...reference, url, title, operationId }, caller), {
      state: 'not_saved', operationId, outcome: 'not_saved', reason: 'busy',
      nextAction: 'The iCloud mirror was busy before Obsidian started the save. Check the project again once the mirror is available.',
    });
    assert.doesNotMatch(JSON.stringify([result, host.harness.inspection.logEntries]), /SYNTHETIC-PRIVATE-REPLY|T_example/);
  }
});
