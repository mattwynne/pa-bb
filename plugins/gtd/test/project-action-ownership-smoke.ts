// Stock BB, real GTD/Obsidian plugins, managed Desktop, and a generated mirror grant.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const bb = process.env.BB_REVIEW_APP_ROOT;
assert.ok(bb, 'Set BB_REVIEW_APP_ROOT to stock bb-app.');
assert.ok(!process.env.PA_GTD_DISPOSABLE_COHORT, 'Use the production control path.');
const gtd = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.env.BB_REVIEW_PORT ?? 43066);
for (const candidate of [port, port + 1]) {
  const socket = createServer().listen(candidate, '127.0.0.1');
  await once(socket, 'listening');
  await new Promise<void>((ok, fail) => socket.close(error => error ? fail(error) : ok()));
}
const root = await mkdtemp(join(tmpdir(), 'gtd-production-stock-'));
const vault = join(root, 'vault');
const home = join(root, 'home');
const checkout = resolve(gtd, '../..');
const pilotCommit = 'e5d10562af46db3619664610d4e9c347efb254fd';
const v2Commit = '24eadd1ba35bb7cb061096f3b85472c0db69d90c';
const deployedCommit = '3648024c71eface5809de11db6d857ca8d4ddba1';
const candidateCommit = process.env.BB_REVIEW_GTD_COMMIT;
const areaProviderCommit = process.env.BB_REVIEW_AREA_PROVIDER_COMMIT;
const areaBase = '4877ca91fa3ec873261e7d6d2c8700baa9947d3d';
const code = join(root, 'code');
const installPath = (plugin: string) => join(code, 'plugins', plugin);
const run = promisify(execFile);
const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? await mkdtemp(join(tmpdir(), 'gtd-production-evidence-'));
await mkdir(artifacts, { recursive: true, mode: 0o700 });
const base = `http://127.0.0.1:${port}`;
const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
  NODE_ENV: 'production', BB_DATA_DIR: join(root, 'bb'), BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1',
  BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
const source = 'generated';
const target = { source, kind: 'project', id: 'Projects/Active/Paint.md' };
const legacy = { source, kind: 'project', id: 'Projects/Active/Legacy.md' };
const second = { ...target, id: 'Projects/Active/Measure.md' };
const third = { ...target, id: 'Projects/Active/Prime.md' };
const heldPath = 'Projects/Active/Unreviewable.md';
const projectId = 'project-7502585e-65a4-4cf6-93d0-61af616d9336';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const areaNotes = ['Workshop', 'Reading', ...Array.from({ length: 10 }, (_, i) => 'Area ' + (i + 3))]
  .map((name, i) => ({
    source, id: 'Areas/' + name + '.md', kind: 'area' as const,
    stable: (i % 2 ? 'area-' : 'area_') + randomUUID(), taskCount: i < 6 ? 4 : i < 9 ? 3 : 0,
  }));
await Promise.all(['.obsidian', 'Projects/Active/Paint', 'Projects/Active/Prime', 'Projects/Deferred', 'Projects/Done', 'Areas/Workshop/Stores', 'Contexts']
  .map(path => mkdir(join(vault, path), { recursive: true })));
await mkdir(home);
const synthetic = [
  ['.obsidian/app.json', '{"alwaysUpdateLinks":true}'],
  [target.id, `---\nid: ${projectId}\narea: Areas/Workshop.md\n---\n\n## TODO\n\n- [ ] Sand boards\n\n## Journal\n\nKeep this.\n`],
  [legacy.id, '## TODO\n\n- [ ] Wash brushes\n'],
  [second.id, `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Measure shelves\n`],
  [third.id, `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Prime shelves\n`],
  [heldPath, `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Duplicate\n- [ ] Duplicate\n`],
  ['Projects/Deferred/Paint.md', '## TODO\n\n- [ ] Deferred namesake\n'],
  ['Projects/Deferred/Prime.md', '## TODO\n\n- [ ] Deferred namesake\n'],
  ['Areas/Reading.md', '## TODO\n\n- [ ] Shelve a book\n'],
  ['Areas/Workshop.md', '## TODO\n\n- [ ] Lock up\n'],
  ['Areas/Workshop/Stores/Index.md', '# Supplies\n'],
  ['Contexts/Errands.md', '# Errands\n'],
  ['Projects/Active/Prime/Coat.md', '# Coat\n'],
  ['Backlinks.md', '[[Projects/Active/Prime|prime]] and [[Projects/Active/Prime/Coat|coat]].\n'],
  ...Array.from({ length: 152 }, (_, i) => ['Projects/Active/Example ' + i + '.md', '## TODO\n\n- [ ] Example\n']),
  ...Array.from({ length: 320 }, (_, i) => ['Projects/Active/Paint/Support ' + i + '.md', '# Generated support\n']),
];
await Promise.all(synthetic.map(([path, text]) => writeFile(join(vault, path), text)));
if (areaProviderCommit) {
  await mkdir(join(vault, 'Areas/Folder only'));
  await Promise.all(areaNotes.map(({ id, stable, taskCount }, i) => writeFile(join(vault, id),
    `---\nid: ${stable}\n---\n\n## Standard\n\nGenerated standard.\n` + (taskCount ? '\n## TODO\n\n' +
      Array.from({ length: taskCount }, (_, j) => `- [${[' ', '/', 'x'][j % 3]}] Generated Area task ${i + 1}.${j + 1}\n`).join('') : ''))));
}
let server: ReturnType<typeof spawn> | undefined;
let stopped: Promise<unknown> | undefined;
function startServer() {
  const log = openSync(join(artifacts, 'stock-bb.log'), 'a', 0o600);
  server = spawn(process.execPath, [join(bb!, 'server/dist/index.js')], { env, cwd: root, stdio: ['ignore', log, log] });
  closeSync(log);
  stopped = once(server, 'close');
}
async function stopServer() {
  if (server?.exitCode === null) server.kill('SIGTERM');
  await stopped;
}
const cli = async (...args: string[]) => (await run(process.execPath, [join(bb, 'host-daemon/dist/bb'), ...args],
  { env, cwd: root, timeout: 120_000, maxBuffer: 1_000_000 })).stdout;
const command = async (...args: string[]) => {
  try { return JSON.parse(await cli(...args)); }
  catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    if (stdout?.trim()) return JSON.parse(stdout);
    throw error;
  }
};
async function rpc(plugin: string, method: string, input: unknown = null) {
  const path = join(root, 'input-' + randomUUID() + '.json');
  await writeFile(path, JSON.stringify(input));
  const result = await command('plugin', 'rpc', 'call', plugin, method, '--input-file', path, '--json');
  return result.result ?? result;
}
async function fixture(id: string, code: string) {
  const folder = join(root, 'fixture-' + id);
  await mkdir(folder);
  await symlink(join(gtd, 'node_modules'), join(folder, 'node_modules'));
  await writeFile(join(folder, 'package.json'), JSON.stringify({
    name: 'bb-plugin-' + id, version: '0.0.1', type: 'module',
    engines: { node: '>=22', bb: '>=0.50', bbPluginSdk: '>=0.6.157 <1' },
    bb: { name: 'Synthetic ' + id, description: 'Generated scope for the production ownership smoke test.',
      branding: { icon: 'FileText' }, server: './server.js' },
  }));
  await writeFile(join(folder, 'server.js'), `
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { access, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
export default bb => {
  ${code}
  bb.rpc.register(defineRpcContract(Object.fromEntries(Object.keys(handlers).map(
    name => [name, { input: z.unknown(), output: z.unknown() }]))), handlers);
};
`);
  await cli('plugin', 'install', folder, '--yes', '--json');
}
async function waitFor(read: () => Promise<unknown>, expected: (result: any) => boolean, timeoutMs?: number) {
  let last: unknown;
  const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  for (let i = 0; deadline === undefined ? i < 100 : performance.now() < deadline; i++) {
    try { last = await read(); if (expected(last)) return last; }
    catch (error) { last = error; }
    await setTimeout(150);
  }
  throw new Error('Disposable readiness check timed out: ' + JSON.stringify(last));
}
const control = (verb: string, revision?: string) => command('gtd', 'ownership', verb, '--project', target.id,
  ...(revision ? ['--revision', revision] : []));
const ownership = (verb: string, path?: string) => command('gtd', 'ownership', verb, ...(path ? ['--project', path] : []));
const list = (id = target.id) => command('gtd', 'actions', 'list', '--kind', 'project', '--source', source, '--id', id, '--json');

async function extract(commit: string, ...paths: string[]) {
  const archive = (await run('git', ['archive', commit, ...paths],
    { cwd: checkout, encoding: 'buffer', maxBuffer: 32_000_000 })).stdout;
  const path = join(root, commit + '.tar');
  await writeFile(path, archive);
  await run('tar', ['-xf', path, '-C', code]);
}

async function loadCandidate() {
  if (candidateCommit) {
    await rm(installPath('gtd'), { recursive: true, force: true });
    await extract(candidateCommit, 'plugins/gtd');
    await symlink(join(gtd, 'node_modules'), join(installPath('gtd'), 'node_modules'));
  } else {
    await cp(join(checkout, 'plugins/gtd'), installPath('gtd'), { recursive: true,
      filter: path => !['node_modules', 'dist'].includes(path.split('/').at(-1)!) });
  }
}

async function runSmoke() {
  await mkdir(code);
  await extract(areaProviderCommit ? areaBase : pilotCommit, 'plugins/gtd', 'plugins/obsidian', 'shared');
  for (const plugin of ['gtd', 'obsidian']) {
    await symlink(join(checkout, 'plugins', plugin, 'node_modules'), join(installPath(plugin), 'node_modules'));
  }
  startServer();
  await waitFor(() => fetch(base).then(result => result.ok), value => value === true);
  const stat = await lstat(vault, { bigint: true });
  const ready = { mirrorFileAccessVersion: 1, mirrorAccessVersion: 3, available: true, connected: false, challenge: null, mirrors: [{
    id: source, folder: { name: 'Generated vault' }, initialized: true, enabled: false, phase: 'paused', lastSuccess: null, failure: null,
    filesystem: 'ready', local: { available: true, reason: null, pendingAgeMs: null, applicationBlocker: null },
  }] };
  const directory = { directory: vault };
  const mirror = { status: ready, mirrorDirectoryGrant: { ...directory, rootDev: String(stat.dev), rootIno: String(stat.ino) },
    mirrorDirectory: directory, mirrorWriteCheck: { ok: true, value: null }, pushChange: null,
    fileReceipts: { ok: true, value: [] }, fileMoveReceipts: { ok: true, value: [] } };
  const pauseMove = join(root, 'pause-native-move');
  const moveEntered = join(root, 'native-move-entered');
  await fixture('icloud', `
  const replies = ${JSON.stringify(mirror)};
  const paused = () => access(${JSON.stringify(pauseMove)}).then(() => true, () => false);
  const handlers = { ...Object.fromEntries(Object.keys(replies).map(key => [key, () => replies[key]])),
    async fileMoveReceipts(_input, context) {
      if (await paused()) {
        await writeFile(${JSON.stringify(moveEntered)}, 'entered');
        while (await paused()) await setTimeout(25, undefined, { signal: context.experimental_signal });
      }
      return replies.fileMoveReceipts;
    },
    mirrorConfigure: input => ({ ok: true, value: { revision: input.revision } }) };
  `);
  await cli('plugin', 'install', installPath('obsidian'), '--yes', '--json');
  await rpc('obsidian', 'connect', { vaultId: source });
  await cli('plugin', 'install', installPath('gtd'), '--yes', '--json');
  await cli('plugin', 'config', 'gtd', 'set', 'vaultId', source);
  await fixture('inbox-zero', `
  const permitted = new Set(['addAction', 'changeAction', 'mutationOutcome', 'mutationCommitState', 'inboxZeroPreviewStatus']);
  const handlers = { async forward({ method, input }, context) {
    if (!permitted.has(method)) throw new Error('Unexpected synthetic peer method');
    try { return await bb.sdk.plugins.callRpc({ pluginId: 'gtd', method, input, outputSchema: z.unknown(), signal: context.experimental_signal }); }
    catch (error) {
      if (error?.code === 'conflict') return { code: error.code };
      throw error;
    }
  } };
  `);
  const inbox = (method: string, input: unknown) => rpc('inbox-zero', 'forward', { method, input });
  const desktop = await waitFor(() => rpc('obsidian', 'status'), data => data.desktop?.state === 'ready') as any;
  assert.equal(desktop.desktop.mode, 'managed');
  if (areaProviderCommit) {
    const projectPreview = await control('preview');
    assert.equal(projectPreview.state, 'reviewed', JSON.stringify(projectPreview));
    const projectCheckpoint = await control('activate', projectPreview.reviewRevision);
    assert.equal(projectCheckpoint.state, 'owned');
    const projectActions = await list();
    const areaPaths = areaNotes.flatMap(note => ['--area', note.id]);
    const checkArea = (verb: string, id: string) => command('gtd', 'ownership', verb, '--area', id);
    const workshop = { source, id: areaNotes[0].id, kind: 'area' as const };
    const restart = async () => {
      startServer();
      await waitFor(() => fetch(base).then(result => result.ok), value => value === true);
      await waitFor(() => rpc('obsidian', 'status'), data => data.desktop?.state === 'ready');
    };
    await stopServer();
    await loadCandidate();
    await cli('plugin', 'build', installPath('gtd'));
    await restart();
    assert.deepEqual(await ownership('status', target.id), projectCheckpoint);
    assert.equal((await checkArea('preview', workshop.id)).reason, 'unavailable');
    await stopServer();
    await extract(areaProviderCommit, 'plugins/obsidian');
    await cli('plugin', 'build', installPath('obsidian'));
    await restart();

    const areaBytes = () => Promise.all(areaNotes.map(({ id }) => readFile(join(vault, id), 'utf8')));
    const originals = await areaBytes();
    const reviewed = await command('gtd', 'ownership', 'preview', ...areaPaths);
    assert.deepEqual(reviewed.results.map((row: any) => row.state), areaNotes.map(() => 'reviewed'));
    assert.deepEqual(reviewed.results.map((row: any) => row.areaId), areaNotes.map(note => note.stable));
    const revisions = reviewed.results.flatMap((row: any) => ['--revision', row.reviewRevision]);
    await writeFile(join(vault, workshop.id), originals[0] + '\nChanged during review.\n');
    assert.equal((await command('gtd', 'ownership', 'activate', '--area', workshop.id, ...revisions.slice(0, 2))).reason, 'revision_changed');
    await writeFile(join(vault, workshop.id), originals[0]);
    const imported = await command('gtd', 'ownership', 'activate', ...areaPaths, ...revisions);
    assert.deepEqual(imported.results.map((row: any) => row.state), areaNotes.map(() => 'owned'));
    assert.deepEqual(await areaBytes(), originals);
    assert.equal((await checkArea('preview', 'Areas/Folder only/')).reason, 'binding');
    assert.equal((await checkArea('preview', 'Areas/Workshop/Stores/Index.md')).reason, 'binding');
    const areasActions = () => Promise.all(areaNotes.map(({ source, id }) => rpc('gtd', 'readAreaActions', { source, id })));
    const snapshots = await areasActions();
    assert.deepEqual(snapshots.map(row => row.actions.length), areaNotes.map(note => note.taskCount));
    assert.equal(snapshots.reduce((count, row) => count + row.actions.length, 0), 33);
    const browse = await rpc('gtd', 'browseActions');
    assert.equal(browse.complete, true);
    assert.equal(browse.actions.filter((row: any) => row.kind === 'area' && row.next).length, 24);

    const request = { requestId: randomUUID(), target: workshop, text: 'Approved Area follow-up' };
    assert.equal(await inbox('addAction', request), 'accepted');
    await waitFor(() => inbox('mutationOutcome', { requestId: request.requestId }), value => value === 'applied', 85_000);
    const follow = { requestId: randomUUID(), action: { addedBy: request.requestId }, status: 'done' };
    assert.equal(await inbox('changeAction', follow), 'accepted');
    await waitFor(() => inbox('mutationOutcome', { requestId: follow.requestId }), value => value === 'applied', 85_000);
    assert.match((await areaBytes())[0], /- \[x\] Approved Area follow-up/);
    const projected = await areaBytes();
    const afterActions = await areasActions();
    const afterStatus = await checkArea('status', workshop.id);
    await stopServer();
    await restart();
    assert.deepEqual(await ownership('status', target.id), projectCheckpoint);
    assert.deepEqual(await list(), projectActions);
    assert.deepEqual(await checkArea('status', workshop.id), afterStatus);
    assert.deepEqual(await areasActions(), afterActions);
    for (const [method, command] of [['addAction', request], ['changeAction', follow]] as const) {
      assert.equal(await inbox(method, command), 'accepted');
      assert.equal(await inbox('mutationOutcome', { requestId: command.requestId }), 'applied');
    }
    assert.deepEqual(await areaBytes(), projected);
    const backup = await ownership('backup');
    assert.equal(backup.verification, 'verified');
    assert.equal(backup.activeOwners, 13);
    assert.equal(backup.pendingProduction, 0);
    const database = join(env.BB_DATA_DIR, 'plugins', 'gtd', 'data.db');
    const original = join(root, 'original.db');
    await stopServer();
    await rename(database, original);
    await copyFile(backup.path, database);
    await restart();
    assert.deepEqual((await ownership('recovery-status')).receipt, backup.receipt);
    const unknown = { ...request, requestId: randomUUID() };
    assert.deepEqual(await inbox('addAction', unknown), { code: 'conflict' });
    assert.deepEqual(await areaBytes(), projected);
    await stopServer();
    await rm(database);
    await rename(original, database);
    await restart();
    assert.equal(await inbox('mutationOutcome', { requestId: request.requestId }), 'applied');
    assert.deepEqual(await checkArea('status', workshop.id), afterStatus);
    const evidence = { base: areaBase, gtd: candidateCommit, provider: areaProviderCommit, areas: 12, importedTasks: 33, projectCheckpointPreserved: true,
      sameRequestsAfterColdRestart: true, confirmedLocalDelivery: true, backup: 'verified and fenced on cold open' };
    await writeFile(join(artifacts, 'verified.json'), JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify(evidence));
    console.log('Evidence: ' + artifacts);
    return;
  }
  const initial = await list();
  assert.equal(initial.actions[0].text, 'Sand boards');
  const preview = await control('preview');
  assert.equal(preview.state, 'reviewed', JSON.stringify(preview));
  assert.equal(preview.projectId, projectId);
  const active = await control('activate', preview.reviewRevision);
  assert.equal(active.state, 'owned', JSON.stringify(active));
  assert.equal(active.generation.length, 36);
  const move = await rpc('gtd', 'changeProject', { source, id: target.id, change: { kind: 'done' } });
  assert.match(JSON.stringify(move), /Release GTD TODO ownership/);
  const namesake = 'Projects/Deferred/Paint.md';
  const inbound = await rpc('inbox-zero', 'forward', { method: 'inboxZeroPreviewStatus',
    input: { source, id: namesake, status: 'active', expectedHash: sha(await readFile(join(vault, namesake), 'utf8')) } });
  assert.match(JSON.stringify(inbound), /Release GTD TODO ownership/);
  const action = { requestId: randomUUID(), target, text: 'Reserve a roller', contexts: ['Errands'] };
  assert.equal(await inbox('addAction', action), 'accepted');
  await waitFor(() => inbox('mutationOutcome', { requestId: action.requestId }), value => value === 'applied');
  assert.equal(await inbox('mutationCommitState', { requestId: action.requestId }), 'committed');
  const follow = { requestId: randomUUID(), action: { addedBy: action.requestId }, status: 'in_progress' };
  assert.equal(await inbox('changeAction', follow), 'accepted');
  await waitFor(() => inbox('mutationOutcome', { requestId: follow.requestId }), value => value === 'applied');
  const ownedList = await list();
  const boards = ownedList.actions.find((entry: { text: string }) => entry.text === 'Sand boards');
  const assignment = await rpc('gtd', 'changeProject', { source, id: target.id, change: { kind: 'area', areaPaths: ['Areas/Reading.md'] } });
  assert.equal(assignment.state, 'assigned', JSON.stringify(assignment));
  await cli('gtd', 'actions', 'edit', '--kind', 'project', '--source', source, '--id', target.id, '--line', String(boards.line),
    '--version', (await list()).version, '--status', 'done', '--json');
  const saved = await readFile(join(vault, target.id), 'utf8');
  assert.match(saved, /- \[\/\] Reserve a roller \[\[Contexts\/Errands\]\]/);
  assert.match(saved, /- \[x\] Sand boards/);
  assert.match(saved, /Areas\/Reading\.md/);
  assert.match(saved, /## Journal\n\nKeep this./);
  const baseline = await ownership('status');
  assert.equal(baseline.baselineHash, sha(saved));
  assert.deepEqual(await ownership('sync'), baseline);
  const pilotLogs = await cli('plugin', 'logs', 'gtd', '--lines', '40');
  await stopServer();
  // Advance the disposable local source at the same path, retaining BB's
  // installation, settings, and file-backed SQLite database.
  await extract(deployedCommit, 'plugins/gtd', 'plugins/obsidian', 'shared');
  for (const plugin of ['obsidian', 'gtd']) {
    await cli('plugin', 'build', installPath(plugin));
  }
  startServer();
  await waitFor(() => fetch(base).then(result => result.ok), value => value === true);
  await waitFor(() => rpc('obsidian', 'status'), data => data.desktop?.state === 'ready');
  assert.deepEqual(await ownership('status', target.id), baseline);
  assert.equal(await inbox('addAction', action), 'accepted');
  assert.equal(await inbox('mutationOutcome', { requestId: action.requestId }), 'applied');
  assert.equal(await inbox('mutationOutcome', { requestId: follow.requestId }), 'applied');
  assert.equal(await readFile(join(vault, target.id), 'utf8'), saved);

  const batchPreview = await command('gtd', 'ownership', 'preview', '--project', second.id,
    '--project', heldPath, '--project', third.id);
  assert.deepEqual(batchPreview.results.map((row: any) => [row.path, row.state, row.reason]),
    [[second.id, 'reviewed', undefined], [heldPath, 'held', 'section'], [third.id, 'reviewed', undefined]]);
  const [reviewedSecond, , reviewedThird] = batchPreview.results;
  const batch = await command('gtd', 'ownership', 'activate', '--project', second.id, '--project', third.id,
    '--revision', reviewedSecond.reviewRevision, '--revision', reviewedThird.reviewRevision);
  assert.deepEqual(batch.results.map((row: any) => row.state), ['owned', 'owned']);
  assert.equal((await ownership('status')).owners.length, 3);
  const interleaved = [target, second, third].map((owner, index) =>
    ({ requestId: randomUUID(), target: owner, text: 'Project delivery ' + (index + 1) }));
  const dependent = interleaved.map(add => ({ requestId: randomUUID(), action: { addedBy: add.requestId }, status: 'in_progress' }));
  for (const add of interleaved) assert.equal(await inbox('addAction', add), 'accepted');
  for (const change of [...dependent].reverse()) assert.equal(await inbox('changeAction', change), 'accepted');
  for (const [index, add] of interleaved.entries()) {
    await waitFor(() => inbox('mutationOutcome', { requestId: add.requestId }), value => value === 'applied');
    assert.match(await readFile(join(vault, add.target.id), 'utf8'), new RegExp(add.text), 'Applied gate requires the selected note save');
    await waitFor(() => inbox('mutationOutcome', { requestId: dependent[index].requestId }), value => value === 'applied');
    assert.match(await readFile(join(vault, add.target.id), 'utf8'), new RegExp('\\[/\\] ' + add.text));
    assert.equal(await inbox('addAction', add), 'accepted');
  }
  const beforeRelease = await readFile(join(vault, target.id), 'utf8');

  const moved = { ...target, id: 'Projects/Done/Externally moved.md' };
  const alternatePath = join(vault, moved.id);
  await writeFile(alternatePath, beforeRelease);
  const alternateAdd = () => command('gtd', 'actions', 'add', '--kind', 'project', '--source', source,
    '--id', moved.id, '--text', 'Blocked alternate action', '--json');
  assert.equal((await alternateAdd()).outcome, 'not_saved');
  await waitFor(() => ownership('sync', target.id), result => result.reason === 'binding');
  assert.equal((await ownership('sync', second.id)).state, 'owned');
  await rm(alternatePath);
  await rename(join(vault, target.id), alternatePath);
  await waitFor(() => ownership('sync', target.id), result => result.reason === 'binding');
  assert.equal((await alternateAdd()).outcome, 'not_saved');
  const alternate = { requestId: randomUUID(), target: moved, text: 'Blocked Inbox Zero action' };
  assert.equal(await inbox('addAction', alternate), 'accepted');
  await waitFor(() => inbox('mutationOutcome', { requestId: alternate.requestId }), value => value === 'needs_attention');
  assert.equal(await readFile(alternatePath, 'utf8'), beforeRelease);

  const beforeLegacy = await list(legacy.id);
  await cli('gtd', 'actions', 'edit', '--kind', 'project', '--source', source, '--id', legacy.id, '--line', '1',
    '--version', beforeLegacy.version, '--status', 'done', '--json');
  assert.match(await readFile(join(vault, legacy.id), 'utf8'), /- \[x\] Wash brushes/);
  const adjacent = { requestId: randomUUID(), target: legacy, text: 'Continue adjacent Inbox Zero work' };
  assert.equal(await inbox('addAction', adjacent), 'accepted');
  await waitFor(() => inbox('mutationOutcome', { requestId: adjacent.requestId }), value => value === 'applied');
  assert.match(await readFile(join(vault, legacy.id), 'utf8'), /Continue adjacent Inbox Zero work/);
  await rename(alternatePath, join(vault, target.id));
  await waitFor(() => ownership('sync', target.id), result => result.state === 'owned');
  await waitFor(() => control('release-preview'), value => value.state === 'reviewed');
  const pair = await control('release-preview');
  assert.equal(pair.state, 'reviewed', JSON.stringify(pair));
  assert.equal((await control('release', pair.reviewRevision)).state, 'released');
  assert.equal(await readFile(join(vault, target.id), 'utf8'), beforeRelease);
  assert.equal((await list()).version, sha(beforeRelease));
  assert.equal((await ownership('status', second.id)).generation, batch.results[0].generation);
  assert.equal((await ownership('status', third.id)).generation, batch.results[1].generation);
  await rpc('obsidian', 'remove', { vaultId: source });
  assert.equal((await ownership('sync', second.id)).reason, 'scope');
  const inaccessible = await rpc('gtd', 'readNoteActions', third);
  assert.equal(inaccessible.actions, undefined);
  await rpc('obsidian', 'connect', { vaultId: source });
  await waitFor(() => ownership('sync', second.id), result => result.state === 'owned');
  await waitFor(() => ownership('sync', third.id), result => result.state === 'owned');
  assert.equal((await list(third.id)).actions[0].text, 'Project delivery 3');
  const logs = pilotLogs + await cli('plugin', 'logs', 'gtd', '--lines', '40') + await cli('plugin', 'logs', 'obsidian', '--lines', '40');

  // Open the same upgraded database using the exact historical GTD server.
  // An active owner and original receipts must survive returning to this build.
  const beforeDowngrade = await ownership('status');
  const ownerTargets = [target, second, third];
  const readNotes = () => Promise.all(ownerTargets.map(owner => readFile(join(vault, owner.id), 'utf8')));
  const beforeDowngradeNotes = await readNotes();
  const beforeDowngradeActions = await Promise.all(ownerTargets.map(owner => list(owner.id)));
  await stopServer();
  await extract(pilotCommit, 'plugins/gtd');
  await cli('plugin', 'build', installPath('gtd'));
  startServer();
  await waitFor(() => fetch(base).then(result => result.ok), value => value === true);
  const gtdStatus = async () => (await command('plugin', 'list', '--json')).plugins.find((plugin: { id: string }) => plugin.id === 'gtd');
  const refused = await waitFor(gtdStatus, plugin => plugin?.status === 'error') as { statusDetail: string };
  assert.match(refused.statusDetail, /there is already an index named gtd_production_owner/);
  await assert.rejects(cli('plugin', 'run', 'gtd', 'actions', 'list', '--kind', 'project', '--source', source, '--id', second.id, '--json'));
  assert.deepEqual(await readNotes(), beforeDowngradeNotes);
  await stopServer();

  await loadCandidate();
  await cli('plugin', 'build', installPath('gtd'));
  startServer();
  await waitFor(() => fetch(base).then(result => result.ok), value => value === true);
  await waitFor(gtdStatus, plugin => plugin?.status === 'running');
  await waitFor(() => rpc('obsidian', 'status'), data => data.desktop?.state === 'ready');
  assert.deepEqual(await ownership('status'), beforeDowngrade);
  assert.deepEqual(await Promise.all(ownerTargets.map(owner => list(owner.id))), beforeDowngradeActions);
  assert.equal(await inbox('mutationOutcome', { requestId: action.requestId }), 'applied');
  assert.equal(await inbox('mutationOutcome', { requestId: follow.requestId }), 'applied');
  const moveReadiness = (id: string, status = 'done') =>
    command('gtd', 'ownership', 'move-readiness', '--project', id, '--status', status);
  assert.deepEqual(await moveReadiness(third.id), { state: 'ready', provider: 'ok', companion: 'present' });
  assert.deepEqual(await moveReadiness(second.id), { state: 'ready', provider: 'ok', companion: 'absent' });
  assert.deepEqual(await moveReadiness(third.id, 'deferred'), { state: 'held', reason: 'destination_occupied' });
  // The stock native route stays available above the separate whole-tree evidence limit.
  await Promise.all(Array.from({ length: 80 }, (_, index) =>
    writeFile(join(vault, 'Projects/Active/Paint', 'Additional ' + index + '.md'), '# Generated support\n')));
  assert.deepEqual(await moveReadiness(third.id), { state: 'ready', provider: 'ok', companion: 'present' });
  assert.deepEqual(await ownership('status'), beforeDowngrade);
  assert.deepEqual(await readNotes(), beforeDowngradeNotes);
  assert.ok((await lstat(join(vault, third.id.slice(0, -3)))).isDirectory());
  await assert.rejects(lstat(join(vault, 'Projects/Done/Prime.md')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(vault, 'Projects/Done/Prime')), { code: 'ENOENT' });
  console.log('Verified stock BB managed Desktop move readiness above the whole-tree evidence limit.');
  const restoredRelease = await ownership('release-preview', second.id);
  assert.equal(restoredRelease.state, 'reviewed');
  assert.equal((await command('gtd', 'ownership', 'release', '--project', second.id, '--revision', restoredRelease.reviewRevision)).state, 'released');
  assert.deepEqual(await readNotes(), beforeDowngradeNotes);

  const backup = await ownership('backup');
  assert.equal(backup.verification, 'verified', JSON.stringify(backup));
  assert.equal(backup.receipt.version, 1);
  assert.equal(backup.activeOwners, 1);
  assert.equal(backup.pendingProduction, 0);
  assert.equal(backup.unsettledAdmissions, true, 'The held alternate-path admission survives the backup');
  const database = join(env.BB_DATA_DIR, 'plugins', 'gtd', 'data.db');
  const original = join(root, 'original.db');
  await stopServer();
  await rename(database, original);
  await copyFile(backup.path, database);
  startServer();
  await waitFor(gtdStatus, plugin => plugin?.status === 'running');
  await waitFor(() => rpc('obsidian', 'status'), data => data.desktop?.state === 'ready');
  const inspected = await ownership('recovery-status');
  assert.deepEqual(inspected.receipt, backup.receipt);
  assert.equal(inspected.verification, 'verified');
  const unknown = { requestId: randomUUID(), target: third, text: 'Fenced generated delivery' };
  for (const [method, input] of [['addAction', action], ['addAction', unknown], ['changeAction', follow],
    ['mutationOutcome', { requestId: action.requestId }], ['mutationCommitState', { requestId: unknown.requestId }]] as const) {
    const result = await inbox(method, input);
    assert.equal(result.code, 'conflict', JSON.stringify(result));
  }
  await assert.rejects(cli('gtd', 'ownership', 'sync', '--project', third.id));
  assert.deepEqual(await readNotes(), beforeDowngradeNotes);
  await stopServer();

  // A marked inspection file must also fail closed with the exact older loaders.
  for (const commit of [pilotCommit, v2Commit, deployedCommit]) {
    await extract(commit, 'plugins/gtd');
    await cli('plugin', 'build', installPath('gtd'));
    startServer();
    const rejected = await waitFor(gtdStatus, plugin => plugin?.status === 'error') as { statusDetail: string };
    assert.match(rejected.statusDetail, /no such table: gtd_cohort_scope/);
    await assert.rejects(cli('gtd', 'ownership', 'sync', '--project', third.id));
    assert.deepEqual(await readNotes(), beforeDowngradeNotes);
    await stopServer();
  }

  await loadCandidate();
  await cli('plugin', 'build', installPath('gtd'));
  await rm(database);
  await rename(original, database);
  startServer();
  await waitFor(gtdStatus, plugin => plugin?.status === 'running');
  await waitFor(() => rpc('obsidian', 'status'), data => data.desktop?.state === 'ready');
  assert.equal(await inbox('addAction', action), 'accepted');
  assert.equal(await inbox('mutationOutcome', { requestId: action.requestId }), 'applied');
  assert.deepEqual(await readNotes(), beforeDowngradeNotes);
  assert.equal(await inbox('addAction', unknown), 'accepted');
  await waitFor(() => inbox('mutationOutcome', { requestId: unknown.requestId }), value => value === 'applied');
  assert.match(await readFile(join(vault, third.id), 'utf8'), /Fenced generated delivery/);

  const sourceBefore = await readFile(join(vault, third.id), 'utf8');
  const actionsBefore = await list(third.id);
  const ownerBefore = await ownership('status', third.id);
  const donePath = 'Projects/Done/Prime.md';
  const followMoved = { requestId: randomUUID(), action: { addedBy: unknown.requestId }, status: 'done' };
  await writeFile(pauseMove, 'pause');
  const moving = rpc('gtd', 'changeProject', { source, id: third.id, change: { kind: 'done' } });
  try {
    await Promise.race([
      waitFor(() => readFile(moveEntered, 'utf8'), value => value === 'entered'),
      moving.then(result => { throw new Error('Move finished before the synthetic receipt pause: ' + JSON.stringify(result)); }),
    ]);
    assert.equal((await ownership('status', third.id)).state, 'held');
    assert.equal(await inbox('changeAction', followMoved), 'accepted');
    assert.equal(await inbox('mutationOutcome', { requestId: followMoved.requestId }), 'pending');
    assert.equal(await inbox('mutationCommitState', { requestId: followMoved.requestId }), 'not_found');
    assert.equal(await readFile(join(vault, third.id), 'utf8'), sourceBefore);
  } finally { await rm(pauseMove, { force: true }); }
  const done = await moving;
  assert.equal(done.state, 'done', JSON.stringify(done));
  assert.equal(done.movedToDone, true);
  await assert.rejects(lstat(join(vault, third.id)), { code: 'ENOENT' });
  await assert.rejects(lstat(join(vault, third.id.slice(0, -3))), { code: 'ENOENT' });
  assert.equal(await readFile(join(vault, 'Projects/Done/Prime/Coat.md'), 'utf8'), '# Coat\n');
  assert.equal(await readFile(join(vault, 'Backlinks.md'), 'utf8'),
    '[[Projects/Done/Prime|prime]] and [[Coat|coat]].\n');
  const ownerAfter = await ownership('status', donePath);
  assert.equal(ownerAfter.generation, ownerBefore.generation);
  assert.equal(ownerAfter.projectId, ownerBefore.projectId);
  assert.equal((await command('gtd', 'projects', '--status', 'done', '--json')).projects.some((project: { id: string }) => project.id === donePath), true);
  assert.equal(await inbox('addAction', unknown), 'accepted');
  assert.equal(await inbox('mutationOutcome', { requestId: unknown.requestId }), 'applied');
  assert.equal(await inbox('changeAction', followMoved), 'accepted');
  // A worker that observes the fence backs off until its next scheduled pass.
  await setTimeout(5000);
  await stopServer();
  startServer();
  await waitFor(gtdStatus, plugin => plugin?.status === 'running');
  assert.equal(await inbox('changeAction', followMoved), 'accepted');
  await waitFor(() => inbox('mutationOutcome', { requestId: followMoved.requestId }), value => value === 'applied', 85_000);
  const delivered = await readFile(join(vault, donePath), 'utf8');
  assert.equal(delivered, sourceBefore.replace('- [ ] Fenced generated delivery', '- [x] Fenced generated delivery'));
  assert.deepEqual((await list(donePath)).actions, actionsBefore.actions.map((row: { text: string }) =>
    row.text === unknown.text ? { ...row, status: 'done', complete: true } : row));
  console.log('Verified native Panel Done, companion, backlinks, TODO identity and Inbox Zero follow-up.');

  const evidence = { stockBb: '0.50.1', desktop: desktop.desktop, generatedFiles: synthetic.length, project: target.id,
    generation: active.generation, activationRevision: preview.reviewRevision, releaseRevision: pair.reviewRevision,
    upgradedFrom: pilotCommit, additionalOwners: batch.results.map((row: any) => ({ path: row.path, generation: row.generation })),
    heldDuringReview: batchPreview.results[1], interleaved: interleaved.map(({ target, requestId }, index) =>
      ({ path: target.id, requestId, dependentRequestId: dependent[index].requestId })), savedHash: sha(beforeRelease), status: 'released',
    alternatePath: { duplicateDirect: 'not_saved', movedDirect: 'not_saved', movedInboxZero: 'needs_attention', canonical: 'binding' },
    adjacent: { direct: 'saved_locally_pending_sync', inboxZero: 'applied' }, scope: 'disconnected then restored',
    downgrade: { build: pilotCommit, startup: 'refused', restored: 'owners, actions, receipts and release verified' },
    move: { from: third.id, to: donePath, generation: ownerAfter.generation, projectId: ownerAfter.projectId },
    inspection: { receipt: inspected.receipt, originalColdOpen: 'known and fresh requests verified',
      copyColdOpen: 'verified and retryable conflict', copyDowngrades: [pilotCommit, v2Commit, deployedCommit] } };
  await writeFile(join(artifacts, 'plugin.log'), logs, { mode: 0o600 });
  assert.match(logs, /stage=legacy_todo outcome=blocked reason=binding/);
  assert.match(logs, /stage=sync outcome=held reason=binding/);
  assert.match(logs, /Obsidian rpc project_identity_bound/);
  assert.doesNotMatch(logs, /Blocked alternate action|Blocked Inbox Zero action|Continue adjacent Inbox Zero work/);
  await writeFile(join(artifacts, 'verified.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence));
  console.log('Evidence: ' + artifacts);
}
try {
  await runSmoke();
} finally {
  await stopServer();
  await rm(root, { force: true, recursive: true });
}
