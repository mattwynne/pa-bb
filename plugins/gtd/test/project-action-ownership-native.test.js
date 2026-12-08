import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { productionActionRegistry } from '../adapters/project-action-registry.ts';
import { plugin } from '../server.ts';

// Run with the intended Obsidian provider and Inbox Zero dependencies in a disposable checkout.
// Each plugin retains its own TypeScript dependency graph.
test('production TODO recovery uses checked saves from native Obsidian Desktop', {
  skip: process.env.PA_GTD_TEST_NATIVE !== '1', timeout: 220_000,
}, async t => {
  const { plugin: obsidian } = await import('../../obsidian/server.ts');
  const { reviewExecution } = await import('../../inbox-zero/review-execution.ts');
  const directory = await mkdtemp(join(tmpdir(), 'gtd-production-native-'));
  const source = 'generated';
  const target = name => ({ source, kind: 'project', id: 'Projects/' + name + '.md' });
  const first = target('First');
  const deletion = target('Delete');
  const header = () => `---\r\nid: project-${randomUUID()}\r\n---\r\n\r\n`;
  const originalFirst = header() + '## Journal\r\n\r\nKeep this.\r\n';
  const originalDelete = header() + '## TODO\r\n\r\n- [ ] Parent\r\n- [ ] Other\r\n\r\n## Journal\r\n\r\nKeep this.\r\n';
  await Promise.all(['.obsidian', 'Projects/Active', 'Projects/Done', 'Areas', 'People']
    .map(folder => mkdir(join(directory, folder), { recursive: true })));
  await writeFile(join(directory, '.obsidian/app.json'), '{"alwaysUpdateLinks":true}');
  const bytes = path => readFile(join(directory, path), 'utf8');
  const edit = (path, text) => writeFile(join(directory, path), text);
  await edit(first.id, originalFirst);
  await edit(deletion.id, originalDelete);
  const info = await lstat(directory, { bigint: true });
  const replies = {
    status: { mirrorFileAccessVersion: 1, mirrorAccessVersion: 3, available: true, connected: false, challenge: null, mirrors: [
      { id: source, folder: { name: 'Generated' }, initialized: true, enabled: false, phase: 'paused', lastSuccess: null, failure: null,
        filesystem: 'ready', local: { available: true, reason: null, pendingAgeMs: null, applicationBlocker: null } },
    ] },
    mirrorDirectory: { directory },
    mirrorDirectoryGrant: { directory, rootDev: String(info.dev), rootIno: String(info.ino) },
    mirrorWriteCheck: { ok: true, value: null }, pushChange: null,
    fileReceipts: { ok: true, value: [] }, fileMoveReceipts: { ok: true, value: [] },
  };
  const vault = createFakePluginHost({ pluginId: 'obsidian', sdk: { plugins: {
    async list() { return { plugins: [{ id: 'icloud', enabled: true, status: 'running' }] }; },
    async callRpc({ method, input, outputSchema }) {
      return outputSchema.parse(method === 'mirrorConfigure' ? { ok: true, value: { revision: input.revision } } : replies[method]);
    },
  } } });
  const peer = { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } };
  const writes = [];
  let drop;
  let scopeRevoked = false;
  let receiptFault;
  let beforeLegacyEvidence;
  const gtd = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: source }, sdk: {
    threads: { async list() { return []; } }, plugins: {
    async callRpc({ pluginId, method, input }) {
      assert.equal(pluginId, 'obsidian');
      if (['writeNoteSection', 'replayLocalMutation', 'applyNoteChange', 'createNote'].includes(method)) writes.push({ method, input });
      if (method === 'gtdOwnershipScope' && scopeRevoked) return { state: 'denied' };
      if (method === 'noteSaveReceipt' && receiptFault) return receiptFault(input);
      if (method === 'noteEvidence' && input.requireUnconflicted && !input.reportMissing) await beforeLegacyEvidence?.(input);
      const fault = method === 'writeNoteSection' || method === 'applyNoteChange' ? drop : undefined;
      if (fault) drop = undefined;
      if (fault === 'before') throw new Error('Generated failure before provider dispatch');
      const result = await vault.harness.behavior.callRpc(method, input, peer);
      if (fault === 'after') throw new Error('Generated failure after provider commit');
      return result;
    },
  } } });
  t.after(async () => {
    await gtd.harness.lifecycle.dispose();
    await vault.harness.lifecycle.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  await obsidian(vault.bb);
  const connected = await vault.harness.behavior.callRpc('connect', { vaultId: source });
  assert.equal(connected.desktop.mode, 'managed');
  await plugin(gtd.bb);
  const cli = async (...args) => JSON.parse((await gtd.harness.behavior.runCli(args)).stdout);
  const poll = async (read, ready) => {
    const deadline = performance.now() + 10_000;
    let result;
    do {
      result = await read();
      if (ready(result)) return result;
      await setTimeout(100);
    } while (performance.now() < deadline);
    assert.fail(JSON.stringify(result));
  };
  const own = async id => {
    const preview = await poll(() => cli('ownership', 'preview', '--project', id), result => result.state === 'reviewed');
    assert.equal((await cli('ownership', 'activate', '--project', id, '--revision', preview.reviewRevision)).state, 'owned');
  };
  const sync = id => cli('ownership', 'sync', '--project', id);
  const rpc = gtd.harness.behavior.callRpc;
  const db = gtd.bb.storage.database();
  const owner = id => productionActionRegistry(db).activePath(source, id.toLowerCase());
  const ids = id => db.prepare('SELECT id FROM gtd_production_action_rows WHERE owner_id = ? AND present = 1 ORDER BY id')
    .pluck().all(owner(id).generation);
  const state = request => db.prepare('SELECT state FROM gtd_production_requests WHERE id = ?').pluck().get('direct:' + request);
  await own(first.id);

  const area = { source, kind: 'area', id: 'Areas/Workshop.md' };
  const areaRef = { source, id: area.id };
  const areaId = 'area_' + randomUUID();
  const originalArea = `---\nid: ${areaId}\n---\n\n## TODO\n\n- [ ] Arrange shelves\n\n## Standard\n\nCheck the shelves.\n\n## relationships\n\n| Person | Role |\n|---|---|\n`;
  await edit(area.id, originalArea);
  await edit('People/Helper.md', '# Helper\n');
  const controlArea = (id, verb, ...args) => cli('ownership', verb, '--area', id, ...args);
  const ownArea = async id => {
    const preview = await poll(() => controlArea(id, 'preview'), result => result.state === 'reviewed');
    const activated = await controlArea(id, 'activate', '--revision', preview.reviewRevision);
    assert.equal(activated.state, 'owned', JSON.stringify(activated));
    return activated;
  };
  const areaControl = (verb, ...args) => controlArea(area.id, verb, ...args);
  const reviewed = await areaControl('preview');
  assert.equal(reviewed.state, 'reviewed', JSON.stringify(reviewed));
  assert.equal(reviewed.areaId, areaId);
  const importedArea = await areaControl('activate', '--revision', reviewed.reviewRevision);
  assert.equal(importedArea.state, 'owned');
  assert.equal(await bytes(area.id), originalArea);
  const areaActions = () => rpc('readAreaActions', areaRef);
  const imported = await areaActions();
  const importedIds = ids(area.id);
  const renameArea = await gtd.harness.behavior.callAgentTool('gtd_rename_area', { ...areaRef, newFilename: 'New Workshop.md' }, { threadId: 'synthetic' });
  assert.equal(JSON.parse(renameArea.content[0].text).stage, 'todo_ownership');
  assert.equal(await bytes(area.id), originalArea);
  const standard = await rpc('readAreaStandard', areaRef);
  const saveStandard = await rpc('saveAreaStandard', { ...areaRef, expectedHash: standard.hash,
    operationId: randomUUID(), text: 'Check the top shelf.' });
  assert.equal(saveStandard.outcome, 'saved_locally_pending_sync');
  assert.equal(writes.at(-1).input.preserveTodo, true);
  const relationships = await rpc('readRelationships', area);
  const role = await gtd.harness.behavior.callAgentTool('gtd_update_relationships', { ...area, version: relationships.version,
    operationId: randomUUID(), changes: [{ operation: 'set', person: 'People/Helper.md', role: 'Keeper' }] }, { threadId: 'synthetic' });
  assert.equal(JSON.parse(role.content[0].text).outcome, 'saved_locally_pending_sync');
  assert.equal(writes.at(-1).input.preserveTodo, true);
  assert.equal((await rpc('readAreaStandard', areaRef)).text, 'Check the top shelf.');
  assert.equal((await rpc('readRelationships', area)).relationships[0].role, 'Keeper');
  assert.deepEqual(await areaActions(), imported);
  const beforeAreaChange = await bytes(area.id);
  const malformedId = randomUUID();
  assert.deepEqual(await rpc('saveAreaStandard', { ...areaRef, expectedHash: (await rpc('readAreaStandard', areaRef)).hash,
    operationId: malformedId, text: 'A second TODO\n\n## TODO\n\n- [ ] Do not introduce this' }),
  { operationId: malformedId, outcome: 'not_saved', reason: 'invalid_section' });
  assert.equal(await bytes(area.id), beforeAreaChange);
  const nestedArea = { source, id: 'Areas/Nested TODO.md' };
  const nestedBytes = `---\nid: area-${randomUUID()}\n---\n\n# Standard\n\nCheck tools.\n\n## TODO\n\n- [ ] Keep this task\n`;
  await edit(nestedArea.id, nestedBytes);
  await ownArea(nestedArea.id);
  const nestedOp = randomUUID();
  assert.deepEqual(await rpc('saveAreaStandard', { ...nestedArea, expectedHash: (await rpc('readAreaStandard', nestedArea)).hash,
    operationId: nestedOp, text: 'New standard' }), { operationId: nestedOp, outcome: 'not_saved', reason: 'invalid_section' });
  assert.equal(await bytes(nestedArea.id), nestedBytes);
  const areaChange = { ...areaRef, operationId: randomUUID(), change: { operation: 'edit', version: imported.version,
    line: imported.actions[0].line, status: 'done' } };
  drop = 'after';
  assert.equal((await rpc('changeAreaAction', areaChange)).outcome, 'uncertain');
  assert.equal(writes.at(-1).input.preserveTodo, undefined);
  const projected = beforeAreaChange.replace('- [ ] Arrange shelves', '- [x] Arrange shelves');
  assert.equal(await bytes(area.id), projected);
  assert.equal(state(areaChange.operationId), 'pending');
  assert.equal((await areaControl('release-preview')).reason, 'pending');
  assert.equal((await rpc('changeAreaAction', areaChange)).outcome, 'saved_locally_pending_sync');
  assert.equal(state(areaChange.operationId), 'applied');
  assert.deepEqual(ids(area.id), importedIds);
  assert.equal(await bytes(area.id), projected);

  const adjacent = { ...area, id: 'Areas/Adjacent.md' };
  await edit(adjacent.id, '## TODO\n\n- [ ] Adjacent legacy task\n');
  const adjacentRef = { source, id: adjacent.id };
  const firstStandard = await rpc('readAreaStandard', adjacentRef);
  assert.equal((await rpc('saveAreaStandard', { ...adjacentRef, expectedHash: firstStandard.hash, operationId: randomUUID(),
    text: 'An adjacent standard' })).outcome, 'saved_locally_pending_sync');
  assert.equal(writes.at(-1).input.preserveTodo, undefined);
  const caller = { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } };
  const addAdjacent = { requestId: randomUUID(), target: adjacent, text: 'Save in the adjacent note' };
  const adjacentOutcome = () => gtd.harness.behavior.callRpc('mutationOutcome', { requestId: addAdjacent.requestId }, caller);
  assert.equal(await gtd.harness.behavior.callRpc('addAction', addAdjacent, caller), 'accepted');
  drop = 'after';
  await gtd.harness.behavior.runSchedule('deliver-mutations');
  assert.equal(await adjacentOutcome(), 'pending');
  const adjacentSaved = await bytes(adjacent.id);
  assert.match(adjacentSaved, /Save in the adjacent note/);
  db.exec('UPDATE gtd_mutations SET retry_at = 0');
  await gtd.harness.behavior.runSchedule('deliver-mutations');
  assert.equal(await adjacentOutcome(), 'applied');
  assert.equal(await bytes(adjacent.id), adjacentSaved);

  const clone = { ...area, id: 'Areas/Workshop copy.md' };
  await edit(clone.id, projected);
  const convert = async (target, name) => {
    const listed = await rpc('readAreaActions', { source, id: target.id });
    return rpc('createProjectFromAction', { ...target, name, version: listed.version, line: listed.actions[0].line });
  };
  const createWritesBefore = writes.filter(row => row.method === 'createNote').length;
  assert.equal((await convert(clone, 'From copied Area')).state, 'blocked');
  await rm(join(directory, area.id));
  assert.equal((await convert(clone, 'From moved Area')).state, 'blocked');
  assert.equal(writes.filter(row => row.method === 'createNote').length, createWritesBefore);
  await edit(area.id, projected);
  assert.equal((await areaControl('sync')).reason, 'binding');
  const add = target => rpc('changeNoteAction', { ...target, operationId: randomUUID(), change: { operation: 'add', text: 'Blocked synthetic Area action' } });
  assert.equal((await add(area)).outcome, 'not_saved');
  assert.equal((await add(clone)).outcome, 'not_saved');
  const cloneRequest = { requestId: randomUUID(), target: clone, text: 'Blocked Area approval' };
  assert.equal(await gtd.harness.behavior.callRpc('addAction', cloneRequest, caller), 'accepted');
  await gtd.harness.behavior.runSchedule('deliver-mutations');
  assert.equal(await gtd.harness.behavior.callRpc('mutationOutcome', { requestId: cloneRequest.requestId }, caller), 'needs_attention');
  assert.match(JSON.stringify(vault.harness.inspection.logEntries), /area_identity_bound/);
  assert.doesNotMatch(JSON.stringify(vault.harness.inspection.logEntries), /Blocked Area approval|Arrange shelves|Workshop copy/);
  assert.equal(await bytes(clone.id), projected);
  await rm(join(directory, clone.id));
  await poll(() => areaControl('sync'), result => result.state === 'owned');
  beforeLegacyEvidence = input => {
    assert.equal(input.path, adjacent.id);
    beforeLegacyEvidence = undefined;
    return edit(adjacent.id, adjacentSaved + '\n## Journal\n\nChanged during conversion.\n');
  };
  assert.equal((await convert(adjacent, 'From changed Area')).state, 'changed');
  assert.equal(writes.filter(row => row.method === 'createNote').length, createWritesBefore);
  assert.equal((await convert(adjacent, 'From unowned Area')).state, 'converted');
  const external = projected.replace('Arrange shelves', 'Independent TODO text');
  await edit(area.id, external);
  assert.equal((await areaControl('sync')).reason, 'observation');
  assert.equal((await areaControl('release-preview')).reason, 'observation');
  assert.equal((await add(area)).outcome, 'not_saved');
  assert.equal((await areaActions()).actions[0].text, 'Arrange shelves');
  assert.equal(await bytes(area.id), external);
  await edit(area.id, projected);
  await poll(() => areaControl('sync'), result => result.state === 'owned');
  await gtd.harness.behavior.runSchedule('flow-history');
  const history = await rpc('readFlow', { dataset: 'actions', areaId: area.id });
  assert.deepEqual(history.samples.at(-1)?.counts, { todo: 0, in_progress: 0, done: 1 });
  const agentAdd = await gtd.harness.behavior.callAgentTool('gtd_add_action', { ...area, text: 'Generated agent task' }, { threadId: 'synthetic' });
  assert.notEqual(agentAdd.isError, true, JSON.stringify(agentAdd));
  const withAgentAction = await areaActions();
  const newAction = withAgentAction.actions.find(row => row.text === 'Generated agent task');
  const deleted = await cli('actions', 'delete', '--kind', 'area', '--source', source, '--id', area.id,
    '--line', String(newAction.line), '--version', withAgentAction.version, '--json');
  assert.equal(deleted.outcome, 'saved_locally_pending_sync');
  assert.equal(await bytes(area.id), projected);
  const releaseReview = await areaControl('release-preview');
  assert.equal(releaseReview.state, 'reviewed', JSON.stringify(releaseReview));
  await edit(area.id, projected + '\n## Journal\n\nAdded during review.\n');
  assert.equal((await areaControl('release', '--revision', releaseReview.reviewRevision)).reason, 'revision_changed');
  await edit(area.id, projected);
  const released = await areaControl('release', '--revision', releaseReview.reviewRevision);
  assert.equal(released.state, 'released', JSON.stringify(released));
  assert.equal(released.generation, importedArea.generation);
  assert.equal(await bytes(area.id), projected);
  assert.equal((await areaActions()).version, released.baselineHash);
  assert.equal((await rpc('changeAreaAction', areaChange)).outcome, 'saved_locally_pending_sync');
  const releasedRename = await gtd.harness.behavior.callAgentTool('gtd_rename_area', { ...areaRef, newFilename: 'New Workshop.md' }, { threadId: 'synthetic' });
  assert.equal(JSON.parse(releasedRename.content[0].text).state, 'renamed');
  assert.equal(await bytes('Areas/New Workshop.md'), projected);

  const inbox = (method, input) => rpc(method, input, caller);
  const review = reviewExecution(() => assert.fail('Archive checking must not contact mail'),
    async (method, input, schema) => schema.parse(await inbox(method, input)), () => {});
  const deliver = async () => {
    db.exec('UPDATE gtd_mutations SET retry_at = 0');
    await gtd.harness.behavior.runSchedule('deliver-mutations');
  };
  for (const displacement of ['gone', 'moved', 'copied']) {
    await t.test('certified Area save settles with original identity ' + displacement, async scenario => {
      const target = { ...area, id: `Areas/Historical ${displacement}.md` };
      const alternate = `Areas/Alternate ${displacement}.md`;
      scenario.after(() => {
        receiptFault = undefined;
        scopeRevoked = false;
      });
      await edit(target.id, `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Original task\n`);
      await ownArea(target.id);
      const ref = { source, id: target.id };
      const firstStandard = await rpc('readAreaStandard', ref);
      assert.equal((await rpc('saveAreaStandard', { ...ref, expectedHash: firstStandard.hash, operationId: randomUUID(),
        text: 'First owned Standard' })).outcome, 'saved_locally_pending_sync');
      assert.equal(writes.at(-1).input.preserveTodo, true);

      const requestId = randomUUID();
      const request = { requestId, target, text: 'One approved follow-up' };
      const archiveGate = () => review.checkGtdArchive([{ requestId, rowId: 'synthetic' }]);
      assert.equal(await inbox('addAction', request), 'accepted');
      drop = 'after';
      const writeCount = writes.length;
      await deliver();
      assert.equal(writes.length, writeCount + 1);
      assert.equal(writes.at(-1).method, 'writeNoteSection');
      const { operationId, expectedHash } = writes.at(-1).input;
      const bytesAfter = await bytes(target.id);
      assert.equal(bytesAfter.match(/One approved follow-up/g)?.length, 1);
      assert.equal(await archiveGate(), 'pending');

      const exact = { vaultId: source, path: target.id, operationId };
      const providerReceipt = input => vault.harness.behavior.callRpc('noteSaveReceipt', input, peer);
      const certified = { outcome: 'saved_locally_pending_sync', previousHash: expectedHash,
        hash: createHash('sha256').update(bytesAfter).digest('hex') };
      const audit = () => controlArea(target.id, 'sync');
      if (displacement === 'gone') {
        const setPendingSave = db.prepare('UPDATE gtd_production_requests SET save_id = ? WHERE id = ?');
        const wrongOperation = randomUUID();
        setPendingSave.run(wrongOperation, 'plugin:' + requestId);
        assert.equal((await poll(audit, result => result.reason === 'receipt')).pending.saveOperationId, wrongOperation);
        assert.equal(await archiveGate(), 'pending');
        setPendingSave.run(operationId, 'plugin:' + requestId);
      }
      if (displacement === 'gone') await rm(join(directory, target.id));
      if (displacement === 'moved') await rename(join(directory, target.id), join(directory, alternate));
      if (displacement === 'copied') await edit(alternate, bytesAfter);
      assert.deepEqual(await providerReceipt(exact), certified);
      assert.equal(await providerReceipt({ ...exact, path: alternate }), null);

      receiptFault = input => {
        assert.deepEqual(input, exact);
        return displacement === 'gone' ? providerReceipt({ ...input, operationId: randomUUID() })
          : { ...certified, previousHash: '0'.repeat(64) };
      };
      const held = await poll(audit, result => result.reason === 'binding');
      assert.equal(held.pending.saveOperationId, operationId);
      assert.equal(await archiveGate(), 'pending');
      assert.equal(writes.length, writeCount + 1);
      await assert.rejects(() => rpc('readAreaActions', ref), /Could not load actions/);

      let revokedReads = 0;
      receiptFault = () => { revokedReads++; return null; };
      scopeRevoked = true;
      assert.equal((await audit()).reason, 'scope');
      assert.equal(await archiveGate(), 'pending');
      assert.equal(revokedReads, 0);
      scopeRevoked = false;
      receiptFault = input => {
        assert.deepEqual(input, exact);
        return providerReceipt(input);
      };

      // Both scheduled observation and an exact queue retry can settle a prior save.
      if (displacement !== 'moved') {
        await gtd.harness.behavior.runSchedule('production-action-delivery');
        assert.equal((await controlArea(target.id, 'status')).pending, null);
        assert.equal(await archiveGate(), 'pending');
      }
      await deliver();
      receiptFault = undefined;
      assert.equal(await archiveGate(), 'applied');
      const settled = await controlArea(target.id, 'status');
      assert.equal(settled.reason, 'binding');
      assert.equal(settled.baselineHash, certified.hash);
      assert.equal(settled.pending, null);
      await assert.rejects(() => rpc('readAreaActions', ref), /Could not load actions/);
      assert.equal((await add(target)).outcome, 'not_saved');
      assert.equal(await inbox('addAction', request), 'accepted');
      await deliver();
      assert.equal(writes.length, writeCount + 1);
      if (displacement === 'copied') assert.equal(await bytes(target.id), bytesAfter);
      else await assert.rejects(() => bytes(target.id), { code: 'ENOENT' });
      if (displacement !== 'gone') {
        assert.equal(await bytes(alternate), bytesAfter);
        await rm(join(directory, alternate));
      }
      await edit(target.id, bytesAfter);
      await poll(audit, result => result.state === 'owned');
      assert.equal((await rpc('readAreaActions', ref)).actions.filter(row => row.text === request.text).length, 1);
    });
  }

  assert.equal(owner(first.id).baseline.missing, true);
  const addId = randomUUID();
  drop = 'after';
  assert.deepEqual(await rpc('changeNoteAction', { ...first, operationId: addId, change: { operation: 'add', text: 'First action' } }),
    { outcome: 'uncertain' });
  const saved = originalFirst + '\r\n## TODO\r\n\r\n- [ ] First action\r\n';
  assert.equal(await bytes(first.id), saved);
  const firstIds = ids(first.id);
  assert.equal(firstIds.length, 1);
  const renamed = saved.replace('## TODO', '## Tasks');
  await edit(first.id, renamed);
  assert.equal((await sync(first.id)).reason, 'section');
  assert.equal(await bytes(first.id), renamed);
  assert.equal(state(addId), 'applied');
  assert.deepEqual(ids(first.id), firstIds);
  await edit(first.id, saved);
  assert.equal((await sync(first.id)).state, 'owned');
  assert.deepEqual(ids(first.id), firstIds);

  await own(deletion.id);
  const originalIds = ids(deletion.id);
  assert.equal(originalIds.length, 2);
  const deleteParent = async () => {
    const listed = await rpc('readNoteActions', deletion);
    return cli('actions', 'delete', '--kind', 'project', '--source', source, '--id', deletion.id,
      '--line', String(listed.actions[0].line), '--version', listed.version, '--json');
  };
  for (const detail of ['  Call Bob first', '  + Details']) {
    drop = 'before';
    const { operationId, outcome } = await deleteParent();
    assert.equal(outcome, 'uncertain');
    const edited = originalDelete.replace('- [ ] Parent', '- [ ] Parent\r\n' + detail);
    await edit(deletion.id, edited);
    assert.equal((await sync(deletion.id)).state, 'owned');
    assert.equal(state(operationId), 'needs_attention');
    assert.equal(await bytes(deletion.id), edited);
    assert.deepEqual(ids(deletion.id), originalIds);
    await edit(deletion.id, originalDelete);
    assert.equal((await sync(deletion.id)).state, 'owned');
  }
  const other = owner(deletion.id).baseline.actions[1];
  const { operationId, outcome } = await deleteParent();
  assert.equal(outcome, 'saved_locally_pending_sync');
  assert.equal(state(operationId), 'applied');
  assert.equal(await bytes(deletion.id), originalDelete.replace('- [ ] Parent\r\n', ''));
  assert.deepEqual(ids(deletion.id), [other.id]);

  const paired = target('Active/Pair');
  const pairedDone = target('Done/Pair');
  const companion = 'Projects/Active/Pair/Companion target.md';
  const companionDone = 'Projects/Done/Pair/Companion target.md';
  await mkdir(join(directory, 'Projects/Active/Pair'));
  await edit(companion, '# Companion');
  await edit(paired.id, header() + '## TODO\r\n\r\n- [ ] Sort contents\r\n');
  const referrer = 'Reference.md';
  await edit(referrer, '[[Projects/Active/Pair|project]] and [[Projects/Active/Pair/Companion target|companion]].\n');
  await own(paired.id);
  const pairedIds = ids(paired.id);
  const moved = await rpc('changeProject', { source, id: paired.id, change: { kind: 'done' } });
  assert.equal(moved.state, 'done', JSON.stringify(moved));
  assert.deepEqual(ids(pairedDone.id), pairedIds);
  const repaired = await bytes(referrer);
  const links = repaired.match(/\[\[[^\]]+\]\]/g);
  assert.equal(links.length, 2);
  assert.match(links[1], /\[\[Companion target\|companion\]\]/);
  for (const [index, path] of [pairedDone.id, companionDone].entries()) {
    const reply = await vault.harness.behavior.callAgentTool('obsidian_resolve_link', {
      vaultId: source, path: referrer, link: links[index],
    }, { threadId: 'synthetic' });
    assert.notEqual(reply.isError, true, JSON.stringify(reply));
    const resolved = JSON.parse(reply.content[0].text);
    assert.equal(resolved.status, 'resolved');
    assert.equal(resolved.target, path);
  }

  const linked = target('Active/Linked task');
  const linkedDone = target('Done/Linked task');
  await mkdir(join(directory, 'Projects/Active/Linked task'));
  await edit('Projects/Active/Linked task/Checklist target.md', '# Checklist target');
  await edit(linked.id, header() +
    '## TODO\r\n\r\n- [ ] See [[Projects/Active/Linked task/Checklist target]]\r\n');
  await own(linked.id);
  const linkedIds = ids(linked.id);
  const result = await rpc('changeProject', { source, id: linked.id, change: { kind: 'done' } });
  assert.equal(result.state, 'unconfirmed', JSON.stringify(result));
  assert.match(await bytes(linkedDone.id), /- \[ \] See \[\[Checklist target\]\]/);
  assert.deepEqual(ids(linked.id), linkedIds);
  assert.equal(owner(linkedDone.id), undefined);
  for (const endpoint of [linked, linkedDone]) {
    const write = await rpc('changeNoteAction', { ...endpoint, operationId: randomUUID(),
      change: { operation: 'add', text: 'Do not write during unsettled move' } });
    assert.equal(write.outcome, 'not_saved');
  }
});
