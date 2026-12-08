import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { productionActionRegistry } from '../adapters/project-action-registry.ts';
import { plugin } from '../server.ts';

// Run with the intended Obsidian provider at plugins/obsidian in a disposable checkout.
// Each plugin retains its own TypeScript dependency graph.
test('production TODO recovery uses checked saves from native Obsidian Desktop', {
  skip: process.env.PA_GTD_TEST_NATIVE !== '1', timeout: 220_000,
}, async t => {
  const { plugin: obsidian } = await import('../../obsidian/server.ts');
  const directory = await mkdtemp(join(tmpdir(), 'gtd-production-native-'));
  const source = 'generated';
  const target = name => ({ source, kind: 'project', id: 'Projects/' + name + '.md' });
  const first = target('First');
  const deletion = target('Delete');
  const header = () => `---\r\nid: project-${randomUUID()}\r\n---\r\n\r\n`;
  const originalFirst = header() + '## Journal\r\n\r\nKeep this.\r\n';
  const originalDelete = header() + '## TODO\r\n\r\n- [ ] Parent\r\n- [ ] Other\r\n\r\n## Journal\r\n\r\nKeep this.\r\n';
  await Promise.all(['.obsidian', 'Projects/Active', 'Projects/Done', 'Areas']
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
  let drop;
  const gtd = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: source }, sdk: {
    threads: { async list() { return []; } }, plugins: {
    async callRpc({ pluginId, method, input }) {
      assert.equal(pluginId, 'obsidian');
      const fault = method === 'writeNoteSection' ? drop : undefined;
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
  const own = async id => {
    const preview = await cli('ownership', 'preview', '--project', id);
    assert.equal(preview.state, 'reviewed', JSON.stringify(preview));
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
