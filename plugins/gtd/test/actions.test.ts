import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { registerActionTools } from '../core/action-tools.ts';
import { Installation } from '../features/support/installation.ts';
import { splitActionContexts } from '../core/contexts.ts';

test('the Actions view reads active projects and Areas and preserves context suffixes across edits', async t => {
  const area = 'Areas/Home.md';
  const section = [
    '- [X] Buy timber', '  - [/] Nested task', '- [/] Measure the boards [[Contexts/Deep Work]]',
    '- [ ] Pick up the tools [[Contexts/Errands]]',
  ].join('\n');
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.folders.push('Areas/Folder', 'Contexts', 'Contexts/Nested');
  for (const [name, color] of [['Anna'], ['Deep Work', '#7C3AED'], ['Errands', 'red'], ['Nested/Other']])
    installation.notes.set(`Contexts/${name}.md`, color ? `---\ncolor: "${color}"\n---\n` : '');
  installation.notes.set(area, '## TODO\n\n- [/] Replace the filter\n');
  const project = { kind: 'project' as const, source: 'vault', id: installation.project('Projects/Bench.md', `## TODO\n\n${section}\n`,
    { area: [area, 'Areas/Folder/'] }) };
  installation.project('Projects/Deferred/Tools.md', '## TODO\n\n', { 'defer-until': '2027-01-01' });
  installation.project('Projects/Done/Finished.md');
  await installation.imported();
  const { harness } = installation.host;
  const body = (action: { text: string }) => splitActionContexts(action.text).body;
  const projectActions = async () => await harness.behavior.callRpc('readNoteActions', project) as
    { version: string; actions: { line: number; text: string; status: string }[] };
  const lineOf = async (start: string) => {
    const { version, actions } = await projectActions();
    return { version, line: actions.find(action => action.text.startsWith(start))!.line };
  };
  assert.deepEqual(await harness.behavior.callRpc('listContexts', null),
    { source: 'vault', names: ['Anna', 'Deep Work', 'Errands'], colors: { 'Deep Work': '#7C3AED' }, complete: true });
  const browse = () => harness.behavior.callRpc('browseActions', null) as Promise<{
    complete: boolean; nextComplete: boolean; actions: { text: string; next: boolean; areas: { id: string; title: string }[] }[];
  }>;
  const result = await browse();
  assert.equal(result.complete, true);
  // Areas are named by their GTD IDs.
  const areaIds = Object.fromEntries((await harness.behavior.callRpc('listAreas', {}) as { areas: { id: string; notePath: string }[] })
    .areas.map(row => [row.notePath, row.id]));
  const home = { id: areaIds[area], title: 'Home' };
  assert.deepEqual(result.actions[0]?.areas, [home, { id: areaIds['Areas/Folder/'], title: 'Folder' }]);
  assert.deepEqual(result.actions.at(-1)?.areas, [home]);
  assert.deepEqual(result.actions.map(action => [body(action), action.next]), [
    ['Nested task', false], ['Measure the boards', true], ['Pick up the tools', false], ['Replace the filter', true],
  ]);
  const agentRead = async (name: string, input: object) => {
    const value = await harness.behavior.callAgentTool(name, input);
    assert.ok(typeof value !== 'string' && !value.isError);
    return JSON.parse((value.content[0] as { text: string }).text);
  };
  const firstContextPage = await agentRead('gtd_list_contexts', { limit: 2 });
  assert.deepEqual(firstContextPage, { source: 'vault', complete: true, names: ['Anna', 'Deep Work'], colors: { 'Deep Work': '#7C3AED' }, nextOffset: 2 });
  assert.deepEqual((await agentRead('gtd_list_contexts', { offset: firstContextPage.nextOffset })).names, ['Errands']);
  assert.deepEqual((await agentRead('gtd_browse_actions', { context: 'Errands' })).actions, []);
  assert.deepEqual((await agentRead('gtd_browse_actions', { mode: 'all', contexts: ['Deep Work', 'Errands'] })).actions
    .map((action: { text: string; status: string }) => [action.text, action.status]),
    [['Measure the boards', 'in_progress'], ['Pick up the tools', 'todo']]);
  assert.deepEqual((await agentRead('gtd_browse_actions', { context: 'Deep Work' })).actions
    .map((action: { status: string }) => action.status), ['in_progress']);
  const inProgress = await agentRead('gtd_browse_actions', { status: 'in_progress' });
  assert.equal(inProgress.mode, 'all');
  assert.deepEqual(inProgress.actions.map((action: { text: string }) => action.text), ['Nested task', 'Measure the boards', 'Replace the filter']);
  assert.deepEqual((await agentRead('gtd_browse_actions', { status: 'in_progress', context: 'Errands' })).actions, []);
  const cliInProgress = await harness.behavior.runCli(['actions', 'browse', '--status', 'in_progress', '--json']);
  assert.equal(cliInProgress.exitCode, 0);
  assert.deepEqual(JSON.parse(cliInProgress.stdout!).actions, inProgress.actions);
  const filtered = await harness.behavior.runCli(['actions', 'browse', '--mode', 'all', '--context', 'Errands', '--json']);
  assert.equal(filtered.exitCode, 0);
  assert.deepEqual(JSON.parse(filtered.stdout!).actions.map((action: { text: string }) => action.text), ['Pick up the tools']);
  const multi = await harness.behavior.runCli(['actions', 'browse', '--contexts', '["Deep Work",null]', '--json']);
  assert.deepEqual(JSON.parse(multi.stdout!).actions.map((action: { text: string }) => action.text), ['Measure the boards', 'Replace the filter']);
  const untagged = await harness.behavior.runCli(['actions', 'browse', '--no-context', '--json']);
  assert.deepEqual(JSON.parse(untagged.stdout!).actions.map((action: { text: string }) => action.text), ['Replace the filter']);

  // Edits of a Project's Actions keep or replace their context suffixes.
  const edit = async (start: string, fields: object) => harness.behavior.callRpc('changeNoteAction', {
    ...project, operationId: randomUUID(), change: { operation: 'edit', ...await lineOf(start), ...fields },
  });
  await edit('Measure the boards', { text: 'Measure the oak' });
  assert.ok((await projectActions()).actions.some(action => action.text === 'Measure the oak [[Contexts/Deep Work]]' && action.status === 'in_progress'));
  const target = await lineOf('Measure the oak');
  const editFromCli = await harness.behavior.runCli(['actions', 'edit', '--kind', project.kind, '--source', project.source,
    '--id', project.id, '--version', target.version, '--line', String(target.line), '--contexts', '["Deep Work","Anna","Anna"]', '--json']);
  assert.equal(editFromCli.exitCode, 0);
  await edit('Measure the oak', { complete: true });
  assert.ok((await projectActions()).actions.some(action =>
    action.text === 'Measure the oak [[Contexts/Deep Work]] [[Contexts/Anna]]' && action.status === 'done'));
  assert.deepEqual((await browse()).actions.filter(action => action.next).map(body), ['Pick up the tools', 'Replace the filter']);
  const edited = await agentRead('gtd_edit_action', { ...project, ...await lineOf('Measure the oak'),
    text: 'Measure the oak [[Contexts/Deep Work]] [[Contexts/Anna]]', contexts: [] });
  assert.match(edited.operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok((await projectActions()).actions.some(action => action.text === 'Measure the oak' && action.status === 'done'));
  await harness.behavior.callRpc('changeNoteAction', { ...project, operationId: randomUUID(),
    change: { operation: 'add', text: 'Bring a tape measure', contexts: ['Errands', 'Anna'] } });
  assert.equal((await projectActions()).actions[0].text, 'Bring a tape measure [[Contexts/Errands]] [[Contexts/Anna]]');

  // Waiting For pages across a Project and an Area.
  const waitingFor = '[[Contexts/Waiting For]]';
  installation.notes.set('Contexts/Waiting For.md', '');
  for (const text of ['Receive the delivery date', 'Get the finish sample', 'Inspect the bench'])
    await harness.behavior.callRpc('changeNoteAction', { ...project, operationId: randomUUID(),
      change: { operation: 'add', text, contexts: text === 'Inspect the bench' ? [] : ['Waiting For'] } });
  await edit('Get the finish sample', { status: 'in_progress' });
  const areaRef = { kind: 'area' as const, source: 'vault', id: home.id };
  const homeActions = await harness.behavior.callRpc('readNoteActions', areaRef) as { version: string };
  await harness.behavior.callRpc('changeNoteAction', { ...areaRef, operationId: randomUUID(),
    change: { operation: 'edit', line: 1, version: homeActions.version, complete: true } });
  await harness.behavior.callRpc('changeNoteAction', { ...areaRef, operationId: randomUUID(),
    change: { operation: 'add', text: 'Receive the warranty', contexts: ['Waiting For'] } });
  const waitFilter = { context: 'Waiting For', limit: 2 };
  const nextWaits = await agentRead('gtd_browse_actions', waitFilter);
  assert.deepEqual(nextWaits.actions.map(({ text }: { text: string }) => text), ['Receive the warranty']);
  assert.equal(nextWaits.nextOffset, null);
  const allWaits = { ...waitFilter, mode: 'all' };
  const firstWaitPage = await agentRead('gtd_browse_actions', allWaits);
  assert.equal(firstWaitPage.complete, true);
  assert.equal(firstWaitPage.nextOffset, 2);
  const lastWaitPage = await agentRead('gtd_browse_actions', { ...allWaits, offset: firstWaitPage.nextOffset });
  assert.equal(lastWaitPage.complete, true);
  assert.equal(lastWaitPage.nextOffset, null);
  assert.deepEqual([...firstWaitPage.actions, ...lastWaitPage.actions]
    .map(({ id, text, status }) => [id, text, status]), [
    [project.id, 'Get the finish sample', 'in_progress'],
    [project.id, 'Receive the delivery date', 'todo'],
    [home.id, 'Receive the warranty', 'todo'],
  ]);
});

test('Area Action tools, CLI and RPC share one list in GTD and check its version before saving', async t => {
  const original = ['```', '- [ ] Example', '```', '', '- [ ] Buy **paint**', '- [x] Call the shop'].join('\n');
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.notes.set('Areas/Home.md', `## TODO\n\n${original}\n`);
  installation.notes.set('Areas/Workshop.md', '## TODO\n\n');
  await installation.imported();
  const { harness } = installation.host;
  const ids = Object.fromEntries((await harness.behavior.callRpc('listAreas', {}) as { areas: { id: string; title: string }[] })
    .areas.map(row => [row.title, row.id]));
  const area = { kind: 'area', source: 'vault', id: ids.Home };
  const workshop = { kind: 'area', source: 'vault', id: ids.Workshop };
  const areaRef = { source: area.source, id: area.id };
  const writes = installation.writes.length;
  const tool = async (name: string, input: unknown) => {
    const response = await harness.behavior.callAgentTool(`gtd_${name}`, input);
    assert.ok(typeof response !== 'string' && !response.isError);
    return JSON.parse((response.content[0] as { text: string }).text);
  };
  const list = await tool('list_actions', area);
  assert.deepEqual(await harness.behavior.callRpc('readAreaActions', areaRef), list);
  assert.deepEqual(await harness.behavior.callRpc('readNoteActions', area), list);
  assert.deepEqual(list.actions.map(({ text, status }: { text: string; status: string }) => [text, status]),
    [['Buy **paint**', 'todo'], ['Call the shop', 'done']]);
  const [paint, shop] = list.actions.map((action: { line: number }) => action.line);
  const help = await harness.behavior.runCli(['actions', '--help']);
  for (const word of ['list', 'add', 'edit', 'delete']) assert.match(help.stdout!, new RegExp(word));
  const add = await harness.behavior.runCli(['actions', 'add', '--kind', 'area', '--source', 'vault', '--id', workshop.id,
    '--text', 'Measure the boards', '--json']);
  assert.equal(add.exitCode, 0);
  const texts = async (target: object) => (await tool('list_actions', target)).actions
    .map(({ text, status }: { text: string; status: string }) => `${status}:${text}`);
  assert.deepEqual(await texts(workshop), ['todo:Measure the boards']);
  assert.equal((await tool('edit_action', { ...area, version: list.version, line: paint, text: 'Buy **primer**', complete: true })).outcome, 'saved_in_gtd');
  const { operationId: rejectedOperationId, ...rejected } = await tool('delete_action', { ...area, version: list.version, line: shop });
  assert.match(rejectedOperationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(rejected, { outcome: 'not_saved', reason: 'changed' });
  const latest = await tool('list_actions', area);
  assert.equal((await tool('delete_action', { ...area, version: latest.version, line: latest.actions.at(-1).line })).outcome, 'saved_in_gtd');
  assert.deepEqual(await texts(area), ['done:Buy **primer**']);
  await assert.rejects(() => harness.behavior.callRpc('readNoteActions', { kind: 'project', ...areaRef }), /Could not load/);
  const operationId = 'd3091c3e-00bb-4dc3-a52f-f1ba7f5069b6';
  const current = await tool('list_actions', area);
  const edit = { operation: 'edit', line: current.actions[0].line, version: current.version, complete: false };
  assert.deepEqual(await harness.behavior.callRpc('changeAreaAction', { ...areaRef, operationId, change: edit }), { outcome: 'saved_in_gtd' });
  assert.deepEqual(await harness.behavior.callRpc('changeAreaAction', { ...areaRef, operationId: randomUUID(), change: { ...edit, complete: true } }), {
    outcome: 'not_saved', reason: 'changed',
  });
  assert.deepEqual(await harness.behavior.callRpc('changeAreaAction', { ...areaRef, operationId: randomUUID(),
    change: { operation: 'add', text: 'Check the supplies' } }), { outcome: 'saved_in_gtd' });
  assert.deepEqual(await texts(area), ['todo:Check the supplies', 'todo:Buy **primer**']);
  // Completion offers an undo while the list is unchanged.
  const version = async () => (await tool('list_actions', workshop)).version as string;
  const setStatus = async (status: 'todo' | 'in_progress' | 'done') => harness.behavior.callRpc('changeNoteAction', {
    ...workshop, operationId: randomUUID(), change: { operation: 'edit', line: 1, version: await version(), status },
  }) as Promise<{ outcome: string; completionVersion: string; previousStatus?: 'todo' | 'in_progress' }>;
  const cliEdit = async (status: string) => harness.behavior.runCli(['actions', 'edit', '--kind', 'area', '--source', 'vault', '--id',
    workshop.id, '--line', '1', '--version', await version(), '--status', status]);
  assert.equal((await cliEdit('in_progress')).exitCode, 0);
  assert.match((await harness.behavior.runCli(['actions', 'list', '--kind', 'area', '--source', 'vault', '--id', workshop.id])).stdout!,
    /\[\/\] Measure the boards/);
  const undo = (sectionVersion: string, previousStatus?: 'todo' | 'in_progress') => harness.behavior.callRpc('changeNoteAction', {
    ...workshop, operationId: randomUUID(), change: { operation: 'undoCompletion', line: 1, sectionVersion, previousStatus },
  });
  const completion = await setStatus('done');
  assert.equal(completion.previousStatus, 'in_progress');
  assert.match(completion.completionVersion, /^[0-9a-f]{64}$/);
  assert.deepEqual(await undo(completion.completionVersion, completion.previousStatus), { outcome: 'saved_in_gtd' });
  assert.deepEqual(await texts(workshop), ['in_progress:Measure the boards']);
  const second = await setStatus('done');
  assert.equal((await tool('edit_action', { ...workshop, line: 1, version: await version(), text: 'Measure the oak boards' })).outcome, 'saved_in_gtd');
  assert.deepEqual(await undo(second.completionVersion), { outcome: 'not_saved', reason: 'changed' });
  assert.deepEqual(await texts(workshop), ['done:Measure the oak boards']);
  const latestVersion = await version();
  await assert.rejects(() => harness.behavior.callRpc('changeNoteAction', { ...workshop, operationId: randomUUID(),
    change: { operation: 'edit', line: 1, version: latestVersion, status: 'in_progress', complete: true } }), /rpc input validation failed/);
  // Every save stayed in GTD.
  assert.equal(installation.writes.length, writes);
});

test('an agent can inspect an Action save by its retained ID, including one Obsidian recorded before the upgrade', async t => {
  const legacy = '019b76da-a800-7000-8000-000000000009';
  const installation = new Installation({ rpc: ({ method, input }) => method === 'actionSaveReceipt' ? {
    receipt: input.operationId === legacy ? { source: 'obsidian_ledger', stage: 'terminal_receipt', outcome: 'saved_locally_pending_sync',
      at: '2026-01-01T00:00:00.000Z' } : null, coverage: 'available' } : undefined });
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.notes.set('Areas/Home.md', '## TODO\n\n- [ ] sentinel-private-text\n');
  await installation.imported();
  const { harness } = installation.host;
  const [home] = (await harness.behavior.callRpc('listAreas', {}) as { areas: { id: string }[] }).areas;
  const area = { kind: 'area', source: 'vault', id: home.id };
  const send = async (name: string, input: unknown) => {
    const result = await harness.behavior.callAgentTool(name, input, { threadId: 'reader' });
    assert.ok(typeof result !== 'string' && !result.isError);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  const inspect = (operationId: string) => send('gtd_inspect_action_save', { operationId });
  const operationId = (index: number) => `019b76da-a800-7000-8000-00000000000${index}`;
  const { version } = await send('gtd_list_actions', area);
  assert.equal((await send('gtd_edit_action', { ...area, operationId: operationId(1), line: 1, version, status: 'in_progress' })).outcome, 'saved_in_gtd');
  const saved = await inspect(operationId(1));
  assert.deepEqual([saved.domainCommit, saved.status], ['committed', 'saved_in_gtd']);
  assert.equal((await send('gtd_edit_action', { ...area, operationId: operationId(2), line: 1, version: 'b'.repeat(64), status: 'done' })).outcome, 'not_saved');
  assert.equal((await inspect(operationId(3))).missingEvidence, 'operation_record');
  const before = await inspect(legacy);
  assert.equal(before.status, 'confirmed_local_save');
  const cli = await harness.behavior.runCli(['actions', 'inspect-save', '--operation-id', legacy]);
  assert.deepEqual(JSON.parse(cli.stdout!), before);
  assert.doesNotMatch(JSON.stringify([saved, before, harness.inspection.logEntries]), /sentinel-private/);
});

test('a Project Action saved in GTD is confirmed thread-link evidence, as an Obsidian save is', async t => {
  const { harness, bb } = createFakePluginHost({ pluginId: 'gtd' });
  t.after(() => harness.lifecycle.dispose());
  const target = { kind: 'project' as const, source: 'vault', id: 'project-00000000-0000-4000-8000-000000000001' };
  const receipts: (string | undefined)[] = [];
  let outcome: 'saved_in_gtd' | 'saved_locally_pending_sync' = 'saved_in_gtd';
  registerActionTools(bb, {
    list: async () => assert.fail('not listed'),
    change: async () => ({ outcome, operationId: `${outcome}-receipt` }) as never,
  }, () => receipt => { receipts.push(receipt); });
  for (outcome of ['saved_in_gtd', 'saved_locally_pending_sync'] as const) {
    const result = await harness.behavior.callAgentTool('gtd_add_action', { ...target, text: 'Draft the follow-up' }, { threadId: 'thr_000test123' });
    assert.ok(typeof result !== 'string' && !result.isError);
  }
  assert.deepEqual(receipts, ['saved_in_gtd-receipt', 'saved_locally_pending_sync-receipt']);
});
