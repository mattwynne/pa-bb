import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { registerActionTools } from '../core/action-tools.ts';
import { splitActionContexts } from '../core/contexts.ts';

test('the Actions view reads active projects and Areas and preserves context suffixes across edits', async () => {
  const root = 'Life';
  const project = { kind: 'project', source: 'one', id: 'Life/Projects/Bench.md' };
  const area = 'Life/Areas/Home.md';
  const section = [
    '- [X] Buy timber', '  - [/] Nested task', '- [/] Measure the boards [[Contexts/Deep Work]]',
    '- [ ] Pick up the tools [[Contexts/Errands]]',
  ].join('\n');
  const sections = new Map([[project.id, section], [area, '- [/] Replace the filter']]);
  const hash = 'a'.repeat(64);
  const attempted: string[] = [];
  let savedOperationId: string | undefined;
  let rejectSave = false;
  let failArea = false;
  let limitProject = false;
  const { bb, harness } = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Life' }, sdk: { plugins: {
    async callRpc({ method, input }: any) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', root, name: 'Vault' }], incomplete: false };
      if (method === 'vaultInventory') {
        assert.equal(input.root, root);
        const paths = input.folders?.includes('Life/Contexts')
          ? ['Life/Contexts/Anna.md', 'Life/Contexts/Deep Work.md', 'Life/Contexts/Errands.md', 'Life/Contexts/Nested/Other.md']
          : [project.id, area, 'Life/Projects/Deferred/Tools.md', 'Life/Projects/Done/Finished.md'];
        return {
          source: { vaultId: 'one', name: 'Vault', cloudConnected: false, enabled: false, phase: 'paused', lastSuccess: null, failure: null },
          folders: ['Life/Projects', 'Life/Areas', 'Life/Areas/Folder', 'Life/Contexts'], incomplete: false,
          notes: paths.map(path => ({ path, properties: path === project.id ? { area: [area, 'Life/Areas/Folder/'] }
            : path.endsWith('/Deep Work.md') ? { color: '#7C3AED' } : path.endsWith('/Errands.md') ? { color: 'red' } : {}, malformed: false })),
        };
      }
      assert.equal(input.heading, 'TODO');
      assert.ok(sections.has(input.path));
      if (method === 'readSectionTask') {
        assert.equal(input.path, project.id);
        return { text: 'Bring a tape measure [[Contexts/Errands]] [[Contexts/Anna]]' };
      }
      if (method === 'readNoteSection') {
        attempted.push(input.path);
        if (failArea && input.path === area) throw new Error('private-note-sentinel');
        if (limitProject && input.path === project.id) throw new Error('synthetic oversized section');
        return { hash, text: sections.get(input.path) };
      }
      assert.equal(method, 'writeNoteSection');
      assert.equal(input.expectedHash, hash);
      savedOperationId = input.operationId;
      if (rejectSave) return { operationId: input.operationId, outcome: 'not_saved' };
      sections.set(input.path, input.text);
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
    },
  } } });
  await plugin(bb);
  try {
    assert.deepEqual(await harness.behavior.callRpc('listContexts', null),
      { source: 'one', names: ['Anna', 'Deep Work', 'Errands'], colors: { 'Deep Work': '#7C3AED' }, complete: true });
    const browse = () => harness.behavior.callRpc('browseActions', null) as Promise<{
      complete: boolean; nextComplete: boolean; actions: { text: string; next: boolean; areas: { id: string; title: string }[] }[];
    }>;
    const result = await browse();
    assert.equal(result.complete, true);
    assert.deepEqual(attempted.sort(), [area, project.id].sort());
    assert.deepEqual(result.actions[0]?.areas, [{ id: area, title: 'Home' }, { id: 'Life/Areas/Folder/', title: 'Folder' }]);
    assert.deepEqual(result.actions.at(-1)?.areas, [{ id: area, title: 'Home' }]);
    assert.deepEqual(result.actions.map(({ text, next }) => [splitActionContexts(text).body, next]), [
      ['Nested task', false], ['Measure the boards', true], ['Pick up the tools', false], ['Replace the filter', true],
    ]);
    const agentRead = async (name: string, input: object) => {
      const value = await harness.behavior.callAgentTool(name, input);
      assert.ok(typeof value !== 'string' && !value.isError);
      return JSON.parse((value.content[0] as { text: string }).text);
    };
    const firstContextPage = await agentRead('gtd_list_contexts', { limit: 2 });
    assert.deepEqual(firstContextPage, { source: 'one', complete: true, names: ['Anna', 'Deep Work'], colors: { 'Deep Work': '#7C3AED' }, nextOffset: 2 });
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
    const waitingFor = '[[Contexts/Waiting For]]';
    sections.set(project.id, [
      '- [ ] Inspect the bench',
      `- [/] Get the finish sample ${waitingFor}`,
      `- [ ] Receive the delivery date ${waitingFor}`,
      `- [x] Receive the quote ${waitingFor}`,
    ].join('\n'));
    sections.set(area, `- [ ] Receive the warranty ${waitingFor}`);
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
    sections.set(project.id, section);
    sections.set(area, '- [/] Replace the filter');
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
    const edit = (fields: object) => harness.behavior.callRpc('changeNoteAction', {
      ...project, operationId: randomUUID(), change: { operation: 'edit', line: 3, version: hash, ...fields },
    });
    rejectSave = true;
    assert.deepEqual(await edit({ text: 'Measure the oak' }), { outcome: 'not_saved' });
    assert.equal(sections.get(project.id), section);
    rejectSave = false;
    await edit({ text: 'Measure the oak' });
    assert.match(sections.get(project.id)!, /\[\/\] Measure the oak \[\[Contexts\/Deep Work\]\]/);
    assert.match(sections.get(project.id)!, /^- \[X\] Buy timber/);
    const editFromCli = await harness.behavior.runCli(['actions', 'edit', '--kind', project.kind, '--source', project.source,
      '--id', project.id, '--version', hash, '--line', '3', '--contexts', '["Deep Work","Anna","Anna"]', '--json']);
    assert.equal(editFromCli.exitCode, 0);
    await edit({ complete: true });
    assert.match(sections.get(project.id)!, /\[x\] Measure the oak \[\[Contexts\/Deep Work\]\] \[\[Contexts\/Anna\]\]/);
    assert.deepEqual((await browse()).actions.filter(action => action.next).map(action => splitActionContexts(action.text).body),
      ['Pick up the tools', 'Replace the filter']);
    const edited = await agentRead('gtd_edit_action', { ...project, line: 3, version: hash,
      text: 'Measure the oak [[Contexts/Deep Work]] [[Contexts/Anna]]', contexts: [] });
    assert.match(edited.operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(edited.operationId, savedOperationId);
    assert.equal(sections.get(project.id)!.split('\n')[2], '- [x] Measure the oak');
    await harness.behavior.callRpc('changeNoteAction', { ...project, operationId: randomUUID(),
      change: { operation: 'add', text: 'Bring a tape measure', contexts: ['Errands', 'Anna'] } });
    assert.match(sections.get(project.id)!, /^- \[ \] Bring a tape measure \[\[Contexts\/Errands\]\] \[\[Contexts\/Anna\]\]/);
    limitProject = true;
    const recovered = await browse();
    assert.equal(recovered.complete, false);
    assert.equal(recovered.nextComplete, true);
    assert.deepEqual(recovered.actions.map(action => splitActionContexts(action.text).body),
      ['Bring a tape measure', 'Replace the filter']);
    limitProject = false;
    failArea = true;
    assert.equal((await browse()).nextComplete, false);
    const logs = JSON.stringify(harness.inspection.logEntries);
    assert.match(logs, /GTD actions_browse_notes partial/);
    assert.doesNotMatch(logs, /private-note-sentinel/);
  } finally { await harness.lifecycle.dispose(); }
});

test('action tools and CLI share the TODO section and check its note version before writing', async () => {
  const area = { kind: 'area', source: 'one', id: 'Life/Areas/Home.md' };
  const project = { kind: 'project', source: 'one', id: 'Life/Projects/Active/Build a bench.md' };
  const original = ['```', '- [ ] Example', '```', '', '- [ ] Buy **paint**', '- [x] Call the shop'].join('\r\n');
  const sections = new Map([[area.id, original], [project.id, '']]);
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
    const add = await harness.behavior.runCli(['actions', 'add', '--kind', 'project', '--source', 'one', '--id', project.id,
      '--text', 'Measure the boards', '--json']);
    assert.equal(add.exitCode, 0);
    assert.equal(sections.get(project.id), '- [ ] Measure the boards');
    assert.equal((await tool('edit_action', { ...area, version: list.version, line: 5, text: 'Buy **primer**', complete: true })).outcome, 'saved_locally_pending_sync');
    assert.equal(sections.get(area.id), original.replace('[ ] Buy **paint**', '[x] Buy **primer**'));
    const { operationId: rejectedOperationId, ...rejected } = await tool('delete_action', { ...area, version: list.version, line: 6 });
    assert.match(rejectedOperationId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(rejected, { outcome: 'not_saved', reason: 'changed' });
    assert.equal(writes, 2);
    const latest = await tool('list_actions', area);
    assert.equal((await tool('delete_action', { ...area, version: latest.version, line: 6 })).outcome, 'saved_locally_pending_sync');
    assert.equal(sections.get(area.id), original.replace('[ ] Buy **paint**', '[x] Buy **primer**').split('\r\n').slice(0, -1).join('\r\n'));
    await assert.rejects(() => harness.behavior.callRpc('readAreaActions', { source: 'one', id: project.id }), /Could not load actions/);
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
    const projectList = await tool('list_actions', project);
    assert.deepEqual(await harness.behavior.callRpc('readNoteActions', project), projectList);
    const setProjectStatus = (status: 'todo' | 'in_progress' | 'done') => harness.behavior.callRpc('changeNoteAction', {
      ...project, operationId: randomUUID(), change: { operation: 'edit', line: 1, version: version(project.id), status },
    }) as Promise<{ outcome: string; completionVersion: string; previousStatus?: 'todo' | 'in_progress' }>;
    const cliEdit = (status: string) => harness.behavior.runCli(['actions', 'edit', '--kind', 'project', '--source', 'one', '--id',
      project.id, '--line', '1', '--version', version(project.id), '--status', status]);
    assert.equal((await cliEdit('in_progress')).exitCode, 0);
    assert.deepEqual((await tool('list_actions', project)).actions, [
      { line: 1, text: 'Measure the boards', status: 'in_progress', complete: false },
    ]);
    assert.match((await harness.behavior.runCli(['actions', 'list', '--kind', 'project', '--source', 'one', '--id', project.id])).stdout!,
      /\[\/\] Measure the boards/);
    assert.equal((await tool('edit_action', { ...project, line: 1, version: version(project.id), complete: false })).outcome, 'saved_locally_pending_sync');
    assert.equal(sections.get(project.id), '- [ ] Measure the boards');
    assert.equal((await tool('edit_action', { ...project, line: 1, version: version(project.id), status: 'in_progress' })).outcome, 'saved_locally_pending_sync');
    assert.equal(sections.get(project.id), '- [/] Measure the boards');
    await assert.rejects(() => harness.behavior.callRpc('changeNoteAction', { ...project, operationId: randomUUID(),
      change: { operation: 'edit', line: 1, version: version(project.id), status: 'in_progress', complete: true } }), /rpc input validation failed/);
    const undo = (sectionVersion: string, previousStatus?: 'todo' | 'in_progress') => harness.behavior.callRpc('changeNoteAction', {
      ...project, operationId: randomUUID(), change: { operation: 'undoCompletion', line: 1, sectionVersion, previousStatus },
    });
    const slashCompletion = await setProjectStatus('done');
    assert.equal(slashCompletion.previousStatus, 'in_progress');
    assert.equal(sections.get(project.id), '- [x] Measure the boards');
    assert.deepEqual(await undo(slashCompletion.completionVersion, slashCompletion.previousStatus), { outcome: 'saved_locally_pending_sync' });
    assert.equal(sections.get(project.id), '- [/] Measure the boards');
    assert.equal((await cliEdit('complete')).exitCode, 0);
    assert.equal(sections.get(project.id), '- [x] Measure the boards');
    assert.equal((await cliEdit('open')).exitCode, 0);
    assert.equal(sections.get(project.id), '- [ ] Measure the boards');
    const complete = () => setProjectStatus('done');
    const completion = await complete();
    assert.equal(completion.outcome, 'saved_locally_pending_sync');
    assert.match(completion.completionVersion, /^[0-9a-f]{64}$/);
    assert.equal(sections.get(project.id), '- [x] Measure the boards');
    assert.deepEqual(await undo(completion.completionVersion), { outcome: 'saved_locally_pending_sync' });
    assert.equal(sections.get(project.id), '- [ ] Measure the boards');
    const secondCompletion = await complete();
    const rename = { operation: 'edit', line: 1, text: 'Measure the oak boards', version: projectList.version };
    const renameAction = { ...project, operationId: '001a5b25-0998-4965-9ca5-a225ce1b4a10', change: rename };
    assert.deepEqual(await harness.behavior.callRpc('changeNoteAction', renameAction), { outcome: 'not_saved', reason: 'changed' });
    assert.deepEqual(await harness.behavior.callRpc('changeNoteAction', {
      ...renameAction, operationId: '07ecac7f-138c-4963-9178-8eb139ec9b90', change: { ...rename, version: version(project.id) },
    }), { outcome: 'saved_locally_pending_sync' });
    assert.equal(sections.get(project.id), '- [x] Measure the oak boards');
    const writesBeforeStaleUndo = writes;
    assert.deepEqual(await undo(secondCompletion.completionVersion), { outcome: 'not_saved', reason: 'changed' });
    assert.equal(writes, writesBeforeStaleUndo);
    assert.equal(sections.get(project.id), '- [x] Measure the oak boards');
    await assert.rejects(() => harness.behavior.callRpc('readNoteActions', { ...project, id: area.id }), /Could not load actions/);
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
  const project = { kind: 'project', source: 'one', id: 'Projects/sentinel-private-path.md' };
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
    { ...project, operationId: operationId(index), line: 1, version, status: 'in_progress' });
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
      ...project, operationId: operationId(4), change: { operation: 'edit', line: 1, version: hash, status: 'in_progress' },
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
