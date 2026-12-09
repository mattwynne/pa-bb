import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
  let failArea = false;
  const installation = new Installation({ rpc: ({ method, input }) => {
    if (failArea && method === 'readNoteSection' && input.path === area) throw new Error('private-note-sentinel');
  } });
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
  assert.deepEqual(result.actions[0]?.areas, [{ id: area, title: 'Home' }, { id: 'Areas/Folder/', title: 'Folder' }]);
  assert.deepEqual(result.actions.at(-1)?.areas, [{ id: area, title: 'Home' }]);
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
  installation.notes.set(area, `## TODO\n\n- [ ] Receive the warranty ${waitingFor}\n`);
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
    [area, 'Receive the warranty', 'todo'],
  ]);

  failArea = true;
  assert.equal((await browse()).nextComplete, false);
  assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /private-note-sentinel/);
});

test('action tools and CLI share the TODO section and check its note version before writing', async () => {
  const area = { kind: 'area', source: 'one', id: 'Life/Areas/Home.md' };
  // A second Area note exercises the same Obsidian TODO path that every Area uses. Imported Projects keep their Actions in GTD.
  const workshop = { kind: 'area', source: 'one', id: 'Life/Areas/Workshop.md' };
  const projectPath = 'Life/Projects/Active/Build a bench.md';
  const original = ['```', '- [ ] Example', '```', '', '- [ ] Buy **paint**', '- [x] Call the shop'].join('\r\n');
  const sections = new Map([[area.id, original], [workshop.id, '']]);
  const version = (path: string) => createHash('sha256').update(path + sections.get(path)).digest('hex');
  let writes = 0;
  let fail = false;
  const { bb, harness } = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Life' }, sdk: { plugins: {
    async callRpc(args: any) {
      if (args.method === 'vaultLocations') return { vaults: [{ id: 'one', root: 'Life', name: 'Vault' }], incomplete: false };
      const { path, heading, vaultId, operationId, expectedHash, text } = args.input;
      assert.equal(heading, 'TODO');
      assert.equal(vaultId, 'one');
      assert.ok(sections.has(path));
      if (args.method === 'readNoteSection') return { text: sections.get(path), hash: version(path) };
      assert.equal(args.method, 'writeNoteSection');
      assert.equal(expectedHash, version(path));
      writes++;
      if (fail) throw new Error('synthetic-private-note-body');
      sections.set(path, text.replace(/\s+$/u, ''));
      return { operationId, outcome: 'saved_locally_pending_sync' };
    },
  } } });
  await plugin(bb);
  const tool = async (name: string, input: unknown) => {
    const response = await harness.behavior.callAgentTool(`gtd_${name}`, input);
    assert.ok(typeof response !== 'string' && !response.isError);
    return JSON.parse((response.content[0] as { text: string }).text);
  };
  try {
    const list = await tool('list_actions', area);
    const areaRef = { source: area.source, id: area.id };
    assert.deepEqual(await harness.behavior.callRpc('readAreaActions', areaRef), list);
    assert.deepEqual(await harness.behavior.callRpc('readNoteActions', area), list);
    assert.deepEqual(list.actions, [
      { line: 5, text: 'Buy **paint**', status: 'todo', complete: false },
      { line: 6, text: 'Call the shop', status: 'done', complete: true },
    ]);
    const help = await harness.behavior.runCli(['actions', '--help']);
    assert.equal(help.exitCode, 0);
    for (const word of ['list', 'add', 'edit', 'delete']) assert.match(help.stdout!, new RegExp(word));
    const add = await harness.behavior.runCli(['actions', 'add', '--kind', 'area', '--source', 'one', '--id', workshop.id,
      '--text', 'Measure the boards', '--json']);
    assert.equal(add.exitCode, 0);
    assert.equal(sections.get(workshop.id), '- [ ] Measure the boards');
    assert.equal((await tool('edit_action', { ...area, version: list.version, line: 5, text: 'Buy **primer**', complete: true })).outcome, 'saved_locally_pending_sync');
    assert.equal(sections.get(area.id), original.replace('[ ] Buy **paint**', '[x] Buy **primer**'));
    const { operationId: rejectedOperationId, ...rejected } = await tool('delete_action', { ...area, version: list.version, line: 6 });
    assert.match(rejectedOperationId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(rejected, { outcome: 'not_saved', reason: 'changed' });
    assert.equal(writes, 2);
    const latest = await tool('list_actions', area);
    assert.equal((await tool('delete_action', { ...area, version: latest.version, line: 6 })).outcome, 'saved_locally_pending_sync');
    assert.equal(sections.get(area.id), original.replace('[ ] Buy **paint**', '[x] Buy **primer**').split('\r\n').slice(0, -1).join('\r\n'));
    await assert.rejects(() => harness.behavior.callRpc('readAreaActions', { source: 'one', id: projectPath }), /Could not load actions/);
    const operationId = 'd3091c3e-00bb-4dc3-a52f-f1ba7f5069b6';
    const edit = { operation: 'edit', line: 5, version: version(area.id), complete: false };
    assert.deepEqual(await harness.behavior.callRpc('changeAreaAction', { ...areaRef, operationId, change: edit }), { outcome: 'saved_locally_pending_sync' });
    assert.match(sections.get(area.id)!, /\[ \] Buy \*\*primer\*\*/);
    assert.deepEqual(await harness.behavior.callRpc('changeAreaAction', { ...areaRef, operationId: randomUUID(), change: { ...edit, complete: true } }), {
      outcome: 'not_saved', reason: 'changed',
    });
    const newAction = { operation: 'add', text: 'Check the supplies' };
    assert.deepEqual(await harness.behavior.callRpc('changeAreaAction', { ...areaRef,
      operationId: 'e66439a2-f72f-4c92-b007-99e244d689dd', change: newAction }), { outcome: 'saved_locally_pending_sync' });
    assert.match(sections.get(area.id)!, /^- \[ \] Check the supplies\r\n/);
    const projectList = await tool('list_actions', workshop);
    assert.deepEqual(await harness.behavior.callRpc('readNoteActions', workshop), projectList);
    const setProjectStatus = (status: 'todo' | 'in_progress' | 'done') => harness.behavior.callRpc('changeNoteAction', {
      ...workshop, operationId: randomUUID(), change: { operation: 'edit', line: 1, version: version(workshop.id), status },
    }) as Promise<{ outcome: string; completionVersion: string; previousStatus?: 'todo' | 'in_progress' }>;
    const cliEdit = (status: string) => harness.behavior.runCli(['actions', 'edit', '--kind', 'area', '--source', 'one', '--id',
      workshop.id, '--line', '1', '--version', version(workshop.id), '--status', status]);
    assert.equal((await cliEdit('in_progress')).exitCode, 0);
    assert.deepEqual((await tool('list_actions', workshop)).actions, [
      { line: 1, text: 'Measure the boards', status: 'in_progress', complete: false },
    ]);
    assert.match((await harness.behavior.runCli(['actions', 'list', '--kind', 'area', '--source', 'one', '--id', workshop.id])).stdout!,
      /\[\/\] Measure the boards/);
    assert.equal((await tool('edit_action', { ...workshop, line: 1, version: version(workshop.id), complete: false })).outcome, 'saved_locally_pending_sync');
    assert.equal(sections.get(workshop.id), '- [ ] Measure the boards');
    assert.equal((await tool('edit_action', { ...workshop, line: 1, version: version(workshop.id), status: 'in_progress' })).outcome, 'saved_locally_pending_sync');
    assert.equal(sections.get(workshop.id), '- [/] Measure the boards');
    await assert.rejects(() => harness.behavior.callRpc('changeNoteAction', { ...workshop, operationId: randomUUID(),
      change: { operation: 'edit', line: 1, version: version(workshop.id), status: 'in_progress', complete: true } }), /rpc input validation failed/);
    const undo = (sectionVersion: string, previousStatus?: 'todo' | 'in_progress') => harness.behavior.callRpc('changeNoteAction', {
      ...workshop, operationId: randomUUID(), change: { operation: 'undoCompletion', line: 1, sectionVersion, previousStatus },
    });
    const slashCompletion = await setProjectStatus('done');
    assert.equal(slashCompletion.previousStatus, 'in_progress');
    assert.equal(sections.get(workshop.id), '- [x] Measure the boards');
    assert.deepEqual(await undo(slashCompletion.completionVersion, slashCompletion.previousStatus), { outcome: 'saved_locally_pending_sync' });
    assert.equal(sections.get(workshop.id), '- [/] Measure the boards');
    assert.equal((await cliEdit('complete')).exitCode, 0);
    assert.equal(sections.get(workshop.id), '- [x] Measure the boards');
    assert.equal((await cliEdit('open')).exitCode, 0);
    assert.equal(sections.get(workshop.id), '- [ ] Measure the boards');
    const complete = () => setProjectStatus('done');
    const completion = await complete();
    assert.equal(completion.outcome, 'saved_locally_pending_sync');
    assert.match(completion.completionVersion, /^[0-9a-f]{64}$/);
    assert.equal(sections.get(workshop.id), '- [x] Measure the boards');
    assert.deepEqual(await undo(completion.completionVersion), { outcome: 'saved_locally_pending_sync' });
    assert.equal(sections.get(workshop.id), '- [ ] Measure the boards');
    const secondCompletion = await complete();
    const rename = { operation: 'edit', line: 1, text: 'Measure the oak boards', version: projectList.version };
    const renameAction = { ...workshop, operationId: '001a5b25-0998-4965-9ca5-a225ce1b4a10', change: rename };
    assert.deepEqual(await harness.behavior.callRpc('changeNoteAction', renameAction), { outcome: 'not_saved', reason: 'changed' });
    assert.deepEqual(await harness.behavior.callRpc('changeNoteAction', {
      ...renameAction, operationId: '07ecac7f-138c-4963-9178-8eb139ec9b90', change: { ...rename, version: version(workshop.id) },
    }), { outcome: 'saved_locally_pending_sync' });
    assert.equal(sections.get(workshop.id), '- [x] Measure the oak boards');
    const writesBeforeStaleUndo = writes;
    assert.deepEqual(await undo(secondCompletion.completionVersion), { outcome: 'not_saved', reason: 'changed' });
    assert.equal(writes, writesBeforeStaleUndo);
    assert.equal(sections.get(workshop.id), '- [x] Measure the oak boards');
    await assert.rejects(() => harness.behavior.callRpc('readNoteActions', { kind: 'project', source: 'one', id: area.id }), /Could not load/);
    fail = true;
    assert.deepEqual(await harness.behavior.callRpc('changeAreaAction', { ...areaRef,
      operationId: '8ea8d229-b352-4d4d-b001-c74167104724', change: newAction }), { outcome: 'uncertain' });
    const failed = await tool('add_action', { ...area, text: 'Check the supplies' });
    assert.equal(failed.outcome, 'uncertain');
    assert.match(failed.operationId, /^[0-9a-f-]{36}$/);
    const logs = JSON.stringify(harness.inspection.logEntries);
    assert.match(logs, /GTD actions_write reply_unavailable/);
    assert.doesNotMatch(logs, /synthetic-private-note-body|Check the supplies/);
  } finally { await harness.lifecycle.dispose(); }
});

test('an agent can inspect successful, rejected and interrupted action saves by retained ID', async () => {
  // Obsidian save receipts exist for Obsidian-backed TODO sections, which are Area notes.
  const area = { kind: 'area', source: 'one', id: 'Areas/sentinel-private-path.md' };
  const hash = 'a'.repeat(64);
  const at = '2026-01-01T00:00:00.000Z';
  const receipts = new Map<string, { stage: string; outcome: string }>();
  let mode = 'normal';
  let writes = 0;
  const { bb, harness } = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one' }, sdk: { plugins: {
    async callRpc({ method, input }: any) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', root: '', name: 'Vault' }], incomplete: false };
      if (method === 'readNoteSection') return { hash, text: '- [ ] sentinel-private-text' };
      if (method === 'actionSaveReceipt') {
        const receipt = receipts.get(input.operationId);
        return { receipt: receipt ? { source: 'obsidian_ledger', ...receipt, at } : null, coverage: 'available' };
      }
      assert.equal(method, 'writeNoteSection');
      writes++;
      const { operationId } = input;
      if (mode === 'busy') return { operationId, outcome: 'not_saved', reason: 'busy' };
      receipts.set(operationId, mode === 'interrupted' ? { stage: 'publication_dispatched', outcome: 'uncertain' }
        : { stage: 'terminal_receipt', outcome: 'saved_locally_pending_sync' });
      if (mode !== 'normal') throw new Error('sentinel-private-rpc-failure');
      return { operationId, outcome: 'saved_locally_pending_sync' };
    },
  } } });
  await plugin(bb);
  const send = async (name: string, input: unknown) => {
    const result = await harness.behavior.callAgentTool(name, input, { threadId: 'reader' });
    assert.ok(typeof result !== 'string' && !result.isError);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  const inspect = (operationId: string) => send('gtd_inspect_action_save', { operationId });
  const operationId = (index: number) => `019b76da-a800-7000-8000-00000000000${index}`;
  const edit = (index: number, version = hash) => send('gtd_edit_action',
    { ...area, operationId: operationId(index), line: 1, version, status: 'in_progress' });
  try {
    assert.equal((await edit(1)).operationId, operationId(1));
    const normal = await inspect(operationId(1));
    assert.equal(normal.status, 'confirmed_local_save');
    assert.equal(normal.gtd.stage, 'obsidian_reply');
    assert.equal(normal.obsidian.receipt.stage, 'terminal_receipt');

    assert.equal((await edit(2, 'b'.repeat(64))).outcome, 'not_saved');
    const stale = await inspect(operationId(2));
    assert.equal(stale.status, 'rejected_before_publication');
    assert.equal(stale.lastKnownStage, 'preparing');
    assert.equal(stale.gtd.category, 'changed');
    assert.equal(stale.obsidian, null);
    assert.equal(writes, 1);

    mode = 'busy';
    assert.equal((await edit(3)).outcome, 'not_saved');
    const busy = await inspect(operationId(3));
    assert.equal(busy.status, 'rejected_before_publication');
    assert.equal(busy.gtd.category, 'busy');

    mode = 'lost_reply';
    const lost = await harness.behavior.callRpc('changeNoteAction', {
      ...area, operationId: operationId(4), change: { operation: 'edit', line: 1, version: hash, status: 'in_progress' },
    });
    assert.deepEqual(lost, { outcome: 'uncertain' });
    const recovered = await inspect(operationId(4));
    assert.equal(recovered.status, 'confirmed_local_save');
    assert.equal(recovered.gtd.category, 'reply_unavailable');
    assert.equal(recovered.obsidian.receipt.stage, 'terminal_receipt');

    mode = 'interrupted';
    assert.equal((await edit(5)).outcome, 'uncertain');
    const interrupted = await inspect(operationId(5));
    assert.equal(interrupted.status, 'unresolved');
    assert.equal(interrupted.lastKnownStage, 'publication_dispatched');
    assert.equal(interrupted.missingEvidence, 'terminal_publication_or_rejection_evidence');
    const cli = await harness.behavior.runCli(['actions', 'inspect-save', '--operation-id', operationId(5)]);
    assert.deepEqual(JSON.parse(cli.stdout!), interrupted);
    assert.equal((await inspect(operationId(6))).missingEvidence, 'operation_record');
    assert.equal((await edit(5)).outcome, 'uncertain');
    assert.equal(writes, 4);
    const logs = JSON.stringify(harness.inspection.logEntries);
    assert.match(logs, new RegExp(`reply_unavailable stage=obsidian_request operationId=${operationId(5)}`));
    assert.doesNotMatch(JSON.stringify([normal, stale, busy, recovered, interrupted, logs]), /sentinel-private/);
  } finally { await harness.lifecycle.dispose(); }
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
