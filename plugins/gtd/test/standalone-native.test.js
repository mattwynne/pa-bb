import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { noteOperationId } from '../core/operation-id.ts';
import { plugin as gtdPlugin } from '../server.ts';

const hash = value => createHash('sha256').update(value).digest('hex');

test('standalone Projects accept explicit Desktop moves and Inbox Zero archives after the exact TODO save', {
  skip: process.env.PA_GTD_TEST_NATIVE !== '1', timeout: 150_000,
}, async t => {
  const { plugin: obsidianPlugin } = await import('../../obsidian/server.ts');
  const { reviewExecution } = await import('../../inbox-zero/review-execution.ts');
  const { proposal } = await import('../../inbox-zero/deck-contract.ts');
  const directory = await mkdtemp(join(tmpdir(), 'gtd-035-native-'));
  const vaultId = 'generated';
  const from = 'Projects/Active/Paint the bench.md';
  const to = 'Projects/Done/Paint the bench.md';
  const id = 'project-' + randomUUID();
  const target = { kind: 'project', source: vaultId, id };
  const bytes = (path = from) => readFile(join(directory, path), 'utf8');
  const support = path => path.slice(0, -3);
  await Promise.all(['.obsidian', 'Projects/Active', 'Projects/Done', 'Areas'].map(path => mkdir(join(directory, path), { recursive: true })));
  await mkdir(join(directory, support(from)));
  await writeFile(join(directory, support(from), 'Supplies.md'), '# Supplies\n');
  await writeFile(join(directory, '.obsidian/app.json'), '{"alwaysUpdateLinks":true}');
  await writeFile(join(directory, from), `---\nid: ${id}\n---\n\n## TODO\n\n- [ ] Sand the bench\n`);
  const info = await lstat(directory, { bigint: true });
  const mirror = {
    status: { available: true, connected: false, mirrorFileAccessVersion: 1, mirrorAccessVersion: 3, challenge: null, mirrors: [{
      id: vaultId, folder: { name: 'Generated vault' }, initialized: true, enabled: false, phase: 'paused',
      lastSuccess: null, failure: null, filesystem: 'ready',
      local: { available: true, reason: null, pendingAgeMs: null, applicationBlocker: null },
    }] },
    mirrorDirectory: { directory },
    mirrorDirectoryGrant: { directory, rootDev: String(info.dev), rootIno: String(info.ino) },
    mirrorWriteCheck: { ok: true, value: null }, pushChange: null,
    fileReceipts: { ok: true, value: [] }, fileMoveReceipts: { ok: true, value: [] },
  };
  const providerCaller = { experimental_caller: { kind: 'plugin', pluginId: 'obsidian' } };
  const notices = [];
  let holdNotices = false;
  const obsidian = createFakePluginHost({ pluginId: 'obsidian', sdk: { plugins: {
    async list() { return { plugins: [{ id: 'icloud', enabled: true, status: 'running' }] }; },
    async callRpc({ pluginId, method, input, outputSchema }) {
      if (pluginId === 'gtd') {
        if (holdNotices) {
          notices.push({ method, input });
          return outputSchema.parse(null);
        }
        return outputSchema.parse(await gtd.harness.behavior.callRpc(method, input, providerCaller));
      }
      return outputSchema.parse(method === 'mirrorConfigure' ? { ok: true, value: { revision: input.revision } } : mirror[method]);
    },
  } } });
  const obsidianCaller = { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } };
  const inboxCaller = { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } };
  let withhold = true;
  let dropped;
  let holdMoveReceipt = false;
  const replays = [];
  const gtd = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId }, sdk: {
    threads: { async list() { return []; } },
    plugins: { async callRpc({ pluginId, method, input, outputSchema }) {
      assert.equal(pluginId, 'obsidian');
      if (method === 'writeNoteSection' && withhold) {
        dropped = input;
        throw new Error('generated secret: failed before the approved save');
      }
      if (method === 'replayLocalMutation') {
        if (withhold) throw new Error('generated secret: save still unavailable');
        replays.push(input);
      }
      const result = await obsidian.harness.behavior.callRpc(method, input, obsidianCaller);
      if (holdMoveReceipt && method === 'moveReceipt' && result?.destination === to) return outputSchema.parse(null);
      return outputSchema.parse(result);
    } },
  } });
  t.after(async () => {
    await gtd.harness.lifecycle.dispose();
    await obsidian.harness.lifecycle.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  await obsidianPlugin(obsidian.bb);
  const connection = await obsidian.harness.behavior.callRpc('connect', { vaultId });
  assert.equal(connection.desktop.mode, 'managed');
  const original = process.env.PA_GTD_STANDALONE_REHEARSAL;
  process.env.PA_GTD_STANDALONE_REHEARSAL = '1';
  try { await gtdPlugin(gtd.bb); }
  finally {
    if (original === undefined) delete process.env.PA_GTD_STANDALONE_REHEARSAL;
    else process.env.PA_GTD_STANDALONE_REHEARSAL = original;
  }
  const cli = async (...args) => JSON.parse((await gtd.harness.behavior.runCli(args)).stdout);
  let checked;
  const deadline = performance.now() + 15_000;
  do {
    checked = await cli('standalone', 'import');
    if (checked.state === 'reviewed') break;
    await setTimeout(100);
  } while (performance.now() < deadline);
  assert.equal(checked.state, 'reviewed', JSON.stringify(checked));
  assert.equal((await cli('standalone', 'import', '--revision', checked.revision)).state, 'imported');

  const agent = async (name, input) => {
    const output = await gtd.harness.behavior.callAgentTool(name, input, { threadId: 'synthetic' });
    assert.notEqual(output.isError, true, JSON.stringify(output));
    return JSON.parse(output.content[0].text);
  };
  const projects = async () => (await gtd.harness.behavior.callRpc('listProjects', {})).projects;
  const status = () => projects().then(rows => rows.find(project => project.id === id)?.status);
  holdMoveReceipt = true;
  assert.equal((await agent('gtd_change_project', { source: vaultId, id, status: 'done' })).state, 'committed');
  const partial = await cli('standalone', 'sync');
  assert.equal(partial.deliveries[0].state, 'needs_attention');
  assert.ok(partial.deliveries[0].planId);
  assert.match(await bytes(to), /Sand the bench/);
  assert.equal(await bytes(support(from) + '/Supplies.md'), '# Supplies\n');
  assert.equal(await status(), 'done');
  assert.equal((await agent('gtd_change_project', { source: vaultId, id, status: 'active' })).state, 'committed');
  holdMoveReceipt = false;
  await cli('standalone', 'sync');
  assert.equal(await bytes(support(to) + '/Supplies.md'), '# Supplies\n');
  assert.equal(await status(), 'active');
  await cli('standalone', 'sync');
  assert.equal(await bytes(support(from) + '/Supplies.md'), '# Supplies\n');
  assert.equal(await status(), 'active');

  const desktopMove = async (kind, path, destination, explicit = false) => {
    // The test also uses raw filesystem renames. Let Desktop index the
    // exact source and empty destination before issuing a checked move.
    const deadline = performance.now() + 8_000;
    let ready = false;
    do {
      const observed = await obsidian.harness.behavior.callRpc('vaultInventory', {
        vaultId, root: '', folders: ['Projects'], fields: [],
      }, obsidianCaller).catch(() => undefined);
      const entries = kind === 'folder' ? observed?.folders : observed?.notes.map(note => note.path);
      ready = !!entries?.includes(path) && !entries?.includes(destination);
      if (!ready) await setTimeout(120);
    } while (!ready && performance.now() < deadline);
    assert.ok(ready, 'Desktop indexed ' + path);
    const operationId = noteOperationId();
    const reply = await obsidian.harness.behavior.callAgentTool(kind === 'note' ? 'obsidian_move_note' : 'obsidian_move_folder',
      { vaultId, path, destination, operationId, ...(kind === 'note' && { expectedHash: hash(await bytes(path)) }),
        ...(explicit && { gtdStatusChange: true }) }, { threadId: 'synthetic' });
    assert.equal(JSON.parse(reply.content[0].text).outcome, 'moved_locally_pending_sync',
      JSON.stringify({ reply, path, destination, notices: notices.length, logs: obsidian.harness.inspection.logEntries.slice(-5) }));
    return operationId;
  };
  const explicitReceipt = (path, operationId) => obsidian.harness.behavior.callRpc('gtdExplicitMove', { vaultId, path, operationId }, obsidianCaller);
  const acceptMove = (operationId, folderOperationId) => cli('standalone', 'accept-move', '--source', vaultId, '--id', id,
    '--operation-id', operationId, '--folder-operation-id', folderOperationId);

  for (const laterMove of ['recorded', 'external']) {
    holdNotices = true;
    const operationId = await desktopMove('note', from, to, true);
    const folderOperationId = await desktopMove('folder', support(from), support(to), true);
    assert.equal((await explicitReceipt(from, operationId)).operationId, operationId);
    const original = await bytes(to);
    if (laterMove === 'recorded') {
      await desktopMove('note', to, from);
      await desktopMove('note', from, to);
    } else {
      await rename(join(directory, to), join(directory, from));
      await setTimeout(5);
      await rename(join(directory, from), join(directory, to));
    }
    assert.equal(await bytes(to), original);
    const physicalReceipt = await obsidian.harness.behavior.callRpc('moveReceipt', { vaultId, operationId }, obsidianCaller);
    assert.equal(physicalReceipt.outcome, 'moved_locally_pending_sync', 'The old receipt still matches the same physical note');
    assert.equal(await explicitReceipt(from, operationId), null, 'The old explicit origin no longer applies to the current move');

    holdNotices = false;
    for (const { method, input } of notices.splice(0)) await gtd.harness.behavior.callRpc(method, input, providerCaller);
    assert.equal((await acceptMove(operationId, folderOperationId)).state, 'needs_attention');
    assert.equal(await status(), 'active');
    assert.equal(gtd.bb.storage.database().prepare('SELECT 1 FROM gtd_standalone_status_requests WHERE request_id = ?').get(operationId), undefined);
    await rename(join(directory, to), join(directory, from));
    await rename(join(directory, support(to)), join(directory, support(from)));
    await setTimeout(200);
    await cli('ownership', 'sync', '--project', from);
  }

  const operationId = await desktopMove('note', from, to, true);
  await assert.rejects(() => obsidian.harness.behavior.callRpc('gtdExplicitMove', { vaultId, path: from, operationId }, inboxCaller), /Only GTD/);
  const folderOperationId = await desktopMove('folder', support(from), support(to), true);
  const observedDeadline = performance.now() + 10_000;
  while (await status() !== 'done' && performance.now() < observedDeadline) await setTimeout(100);
  assert.equal(await status(), 'done', 'The explicit Desktop notification entered the normal status command');
  assert.equal((await acceptMove(operationId, folderOperationId)).state, 'already_recorded');

  const mailTarget = { accountId: 'u12345678', mailboxId: 'review', conversationId: 'T1', emailIds: ['M1'], anchorId: 'M1' };
  const message = { id: 'M1', subject: 'Paint delivery', url: 'https://app.fastmail.com/mail/Archive/T1.M1?u=12345678',
    receivedAt: '2026-12-01T17:00:00Z' };
  const sender = 'neighbor@example.org';
  const envelope = { mode: 'explicit_cc', from: 'organizer@example.org', to: [sender], cc: ['coordinator@example.org'] };
  const mail = { accountId: mailTarget.accountId, emailId: message.id, identity: hash('generated mail'), version: hash('version'),
    mailboxIds: [mailTarget.mailboxId] };
  let archives = 0, drafts = 0;
  const mailPeer = async (method, input, schema) => {
    const responses = {
      inboxZeroOriginal: { ...mail, original: message, sender },
      previewArchive: { ...mail, conversationId: 'T1' },
      readMailConversation: { ...mail, conversationId: 'T1', memberIds: drafts ? ['M1', 'MD1'] : ['M1'] },
      prepareReplyDraft: { state: 'ready', envelope, proof: hash(JSON.stringify(envelope)) },
      inspectReplyDraft: { state: 'confirmed', draft: { emailId: 'MD1', threadId: 'T1',
        url: 'https://app.fastmail.com/mail/Archive/T1.MD1?u=12345678' } },
    };
    if (method === 'archive') {
      if (!input.reconcile) archives++;
      return schema.parse(input.reconcile && !archives ? 'skipped' : 'confirmed');
    }
    if (method === 'saveReplyDraft') { drafts++; return schema.parse('accepted'); }
    assert.ok(method in responses, method);
    return schema.parse(responses[method]);
  };
  const requests = new Map();
  const inbox = (method, input) => gtd.harness.behavior.callRpc(method, input, inboxCaller);
  const review = reviewExecution(mailPeer, async (method, input, schema) => {
    if (method === 'addAction' || method === 'changeAction') requests.set(method, input);
    return schema.parse(await inbox(method, input));
  }, () => {});
  const project = { ...target, id: from, title: 'Paint the bench',
    href: '/plugins/gtd/projects/' + Buffer.from(JSON.stringify([vaultId, from])).toString('base64url') };
  const source = await review.readMail(mailTarget);
  const rows = await review.prepare(mailTarget, source, proposal.parse({
    context: 'Confirm paint delivery.', project, items: [
      { type: 'action', target: project, title: 'Confirm the delivery window', recommended: true, archiveAfterGtd: 'applied' },
      { type: 'draft', title: 'Confirm delivery', body: 'The bench is ready.', cc: envelope.cc, archiveAfterGtd: 'applied' },
    ],
  }));
  assert.ok(rows.every(row => row.available), JSON.stringify(rows));
  let progress;
  const approval = randomUUID();
  const execute = () => review.execute(mailTarget, source, rows, new AbortController().signal, undefined, undefined, undefined,
    { approval, resume: progress, checkpoint: value => { progress = structuredClone(value); } });
  const deliver = async () => {
    gtd.bb.storage.database().exec('UPDATE gtd_mutations SET retry_at = 0');
    await gtd.harness.behavior.runSchedule('deliver-mutations');
  };
  assert.deepEqual(await execute(), { retry: true });
  await deliver();
  const { requestId } = requests.get('addAction');
  assert.equal(await inbox('mutationCommitState', { requestId }), 'committed');
  assert.equal(await inbox('mutationOutcome', { requestId }), 'pending');
  assert.match(JSON.stringify(await inbox('listActions', target)), /Confirm the delivery window/);
  assert.doesNotMatch(await bytes(to), /Confirm the delivery window/);
  assert.deepEqual(await execute(), { retry: true });
  assert.equal(archives, 0);
  const originalSave = dropped;
  withhold = false;
  await deliver();
  assert.deepEqual(replays[0], { ...originalSave, type: 'section' });
  assert.equal(await inbox('mutationOutcome', { requestId }), 'applied');
  assert.equal(await inbox('mutationOutcome', { requestId: requests.get('changeAction').requestId }), 'applied');
  assert.equal((await execute()).result.archiveState, 'confirmed');
  assert.equal((await execute()).result.archiveState, 'confirmed');
  assert.equal(archives, 1);
  assert.equal(drafts, 1);
  assert.equal((await bytes(to)).match(/Confirm the delivery window/g)?.length, 1);
  assert.doesNotMatch(JSON.stringify(gtd.harness.inspection.logEntries), /generated secret|Confirm the delivery window/);
});
