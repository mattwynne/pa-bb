// Stock BB, real GTD/Obsidian plugins, managed Desktop, and a generated mirror grant.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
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
const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? await mkdtemp(join(tmpdir(), 'gtd-production-evidence-'));
await mkdir(artifacts, { recursive: true, mode: 0o700 });
const base = `http://127.0.0.1:${port}`;
const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
  NODE_ENV: 'production', BB_DATA_DIR: join(root, 'bb'), BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1',
  BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
const source = 'generated';
const target = { source, kind: 'project', id: 'Projects/Active/Paint.md' };
const legacy = { source, kind: 'project', id: 'Projects/Active/Legacy.md' };
const projectId = 'project-7502585e-65a4-4cf6-93d0-61af616d9336';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
await Promise.all(['.obsidian', 'Projects/Active/Paint', 'Projects/Deferred', 'Projects/Done', 'Areas/Workshop/Stores', 'Contexts']
  .map(path => mkdir(join(vault, path), { recursive: true })));
await mkdir(home);
const synthetic = [
  ['.obsidian/app.json', '{"alwaysUpdateLinks":true}'],
  [target.id, `---\nid: ${projectId}\narea: Areas/Workshop.md\n---\n\n## TODO\n\n- [ ] Sand boards\n\n## Journal\n\nKeep this.\n`],
  [legacy.id, '## TODO\n\n- [ ] Wash brushes\n'],
  ['Projects/Deferred/Paint.md', '## TODO\n\n- [ ] Deferred namesake\n'],
  ['Areas/Reading.md', '## TODO\n\n- [ ] Shelve a book\n'],
  ['Areas/Workshop.md', '## TODO\n\n- [ ] Lock up\n'],
  ['Areas/Workshop/Stores/Index.md', '# Supplies\n'],
  ['Contexts/Errands.md', '# Errands\n'],
  ...Array.from({ length: 152 }, (_, i) => ['Projects/Active/Example ' + i + '.md', '## TODO\n\n- [ ] Example\n']),
  ...Array.from({ length: 320 }, (_, i) => ['Projects/Active/Paint/Support ' + i + '.md', '# Generated support\n']),
];
await Promise.all(synthetic.map(([path, text]) => writeFile(join(vault, path), text)));
const log = openSync(join(artifacts, 'stock-bb.log'), 'w', 0o600);
const server = spawn(process.execPath, [join(bb, 'server/dist/index.js')], { env, cwd: root, stdio: ['ignore', log, log] });
closeSync(log);
const stopped = once(server, 'close');
const run = promisify(execFile);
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
import { z } from 'zod';
export default bb => {
  ${code}
  bb.rpc.register(defineRpcContract(Object.fromEntries(Object.keys(handlers).map(
    name => [name, { input: z.unknown(), output: z.unknown() }]))), handlers);
};
`);
  await cli('plugin', 'install', folder, '--yes', '--json');
}
async function waitFor(read: () => Promise<unknown>, expected: (result: any) => boolean) {
  let last: unknown;
  for (let i = 0; i < 100; i++) {
    try { last = await read(); if (expected(last)) return last; }
    catch (error) { last = error; }
    await setTimeout(150);
  }
  throw new Error('Disposable readiness check timed out: ' + JSON.stringify(last));
}
const control = (verb: string, revision?: string) => command('gtd', 'ownership', verb, '--project', target.id,
  ...(revision ? ['--revision', revision] : []));
const ownership = (verb: string) => command('gtd', 'ownership', verb);
const list = (id = target.id) => command('gtd', 'actions', 'list', '--kind', 'project', '--source', source, '--id', id, '--json');

try {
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
  await fixture('icloud', `
  const replies = ${JSON.stringify(mirror)};
  const handlers = { ...Object.fromEntries(Object.keys(replies).map(key => [key, () => replies[key]])),
    mirrorConfigure: input => ({ ok: true, value: { revision: input.revision } }) };
  `);
  await cli('plugin', 'install', resolve(gtd, '../obsidian'), '--yes', '--json');
  await rpc('obsidian', 'connect', { vaultId: source });
  await cli('plugin', 'install', gtd, '--yes', '--json');
  await cli('plugin', 'config', 'gtd', 'set', 'vaultId', source);
  await fixture('inbox-zero', `
  const permitted = new Set(['addAction', 'changeAction', 'mutationOutcome', 'mutationCommitState', 'inboxZeroPreviewStatus']);
  const handlers = { forward({ method, input }, context) {
    if (!permitted.has(method)) throw new Error('Unexpected synthetic peer method');
    return bb.sdk.plugins.callRpc({ pluginId: 'gtd', method, input, outputSchema: z.unknown(), signal: context.experimental_signal });
  } };
  `);
  const inbox = (method: string, input: unknown) => rpc('inbox-zero', 'forward', { method, input });
  const desktop = await waitFor(() => rpc('obsidian', 'status'), data => data.desktop?.state === 'ready') as any;
  assert.equal(desktop.desktop.mode, 'managed');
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
  await cli('plugin', 'reload', 'gtd', '--json');
  assert.deepEqual(await ownership('status'), baseline);
  assert.equal(await inbox('addAction', action), 'accepted');
  assert.equal(await inbox('mutationOutcome', { requestId: action.requestId }), 'applied');
  assert.equal(await readFile(join(vault, target.id), 'utf8'), saved);

  const moved = { ...target, id: 'Projects/Done/Externally moved.md' };
  const alternatePath = join(vault, moved.id);
  await writeFile(alternatePath, saved);
  const alternateAdd = () => command('gtd', 'actions', 'add', '--kind', 'project', '--source', source,
    '--id', moved.id, '--text', 'Blocked alternate action', '--json');
  assert.equal((await alternateAdd()).outcome, 'not_saved');
  await rm(alternatePath);
  await rename(join(vault, target.id), alternatePath);
  assert.equal((await ownership('sync')).reason, 'binding');
  assert.equal((await alternateAdd()).outcome, 'not_saved');
  const alternate = { requestId: randomUUID(), target: moved, text: 'Blocked Inbox Zero action' };
  assert.equal(await inbox('addAction', alternate), 'accepted');
  await waitFor(() => inbox('mutationOutcome', { requestId: alternate.requestId }), value => value === 'needs_attention');
  assert.equal(await readFile(alternatePath, 'utf8'), saved);

  const beforeLegacy = await list(legacy.id);
  await cli('gtd', 'actions', 'edit', '--kind', 'project', '--source', source, '--id', legacy.id, '--line', '1',
    '--version', beforeLegacy.version, '--status', 'done', '--json');
  assert.match(await readFile(join(vault, legacy.id), 'utf8'), /- \[x\] Wash brushes/);
  const adjacent = { requestId: randomUUID(), target: legacy, text: 'Continue adjacent Inbox Zero work' };
  assert.equal(await inbox('addAction', adjacent), 'accepted');
  await waitFor(() => inbox('mutationOutcome', { requestId: adjacent.requestId }), value => value === 'applied');
  assert.match(await readFile(join(vault, legacy.id), 'utf8'), /Continue adjacent Inbox Zero work/);
  await rename(alternatePath, join(vault, target.id));
  assert.equal((await ownership('sync')).state, 'owned');
  await waitFor(() => control('release-preview'), value => value.state === 'reviewed');
  const pair = await control('release-preview');
  assert.equal(pair.state, 'reviewed', JSON.stringify(pair));
  assert.equal((await control('release', pair.reviewRevision)).state, 'released');
  assert.equal(await readFile(join(vault, target.id), 'utf8'), saved);
  assert.equal((await list()).version, sha(saved));
  const evidence = { stockBb: '0.50.1', desktop: desktop.desktop, generatedFiles: synthetic.length, project: target.id,
    generation: active.generation, activationRevision: preview.reviewRevision, releaseRevision: pair.reviewRevision,
    queuedAdd: action.requestId, queuedFollowup: follow.requestId, savedHash: sha(saved), status: 'released',
    alternatePath: { duplicateDirect: 'not_saved', movedDirect: 'not_saved', movedInboxZero: 'needs_attention', canonical: 'binding' },
    adjacent: { direct: 'saved_locally_pending_sync', inboxZero: 'applied' } };
  const logs = await cli('plugin', 'logs', 'gtd', '--lines', '40') + await cli('plugin', 'logs', 'obsidian', '--lines', '40');
  await writeFile(join(artifacts, 'plugin.log'), logs, { mode: 0o600 });
  assert.match(logs, /stage=legacy_todo outcome=blocked reason=binding/);
  assert.match(logs, /stage=sync outcome=held reason=binding/);
  assert.match(logs, /Obsidian rpc project_identity_bound/);
  assert.doesNotMatch(logs, /Blocked alternate action|Blocked Inbox Zero action|Continue adjacent Inbox Zero work/);
  await writeFile(join(artifacts, 'verified.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence));
  console.log('Evidence: ' + artifacts);
} finally {
  if (server.exitCode === null) server.kill('SIGTERM');
  await stopped;
  await rm(root, { force: true, recursive: true });
}
