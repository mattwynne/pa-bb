// Stock BB CLI smoke with a synthetic Obsidian RPC fixture. Isolated data and ports.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { areaPath, identityFixture, nestedPath, projectPath, syntheticDirectory, syntheticLocations,
  syntheticSettings, syntheticSource, unresolved } from './identity-fixture.ts';

const bb = process.env.BB_REVIEW_APP_ROOT;
assert.ok(bb, 'Set BB_REVIEW_APP_ROOT to the stock bb-app package directory.');
const port = Number(process.env.BB_REVIEW_PORT ?? 42998);
for (const candidate of [port, port + 1]) {
  const server = createServer().listen(candidate, '127.0.0.1');
  await once(server, 'listening');
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

const root = await mkdtemp(join(tmpdir(), 'gtd-identity-smoke-'));
const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? join(root, 'evidence');
await mkdir(artifacts, { recursive: true, mode: 0o700 });
await mkdir(join(root, 'home'));
const base = `http://127.0.0.1:${port}`;
const env = { PATH: process.env.PATH, HOME: join(root, 'home'), NODE_ENV: 'production',
  BB_DATA_DIR: join(root, 'data'), BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1',
  BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
const log = openSync(join(artifacts, 'stock-bb-server.log'), 'w', 0o600);
const server = spawn(process.execPath, [join(bb, 'server/dist/index.js')], { env, cwd: root, stdio: ['ignore', log, log] });
const closed = once(server, 'close');
closeSync(log);

const runCli = async (args: string[], input?: string) => {
  const running = promisify(execFile)(process.execPath,
    [join(bb, 'host-daemon/dist/bb'), ...args], { env, cwd: root, timeout: 120_000, maxBuffer: 2_100_000 });
  running.child.stdin?.end(input);
  return (await running).stdout;
};
const cli = (...args: string[]) => runCli(args);

try {
  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt++) {
    assert.equal(server.exitCode, null);
    ready = await fetch(base).then(result => result.ok, () => false);
    if (!ready) await setTimeout(100);
  }
  assert.ok(ready, 'Disposable BB failed to start.');

  const gtd = fileURLToPath(new URL('../', import.meta.url));
  const fixture = join(root, 'synthetic-obsidian');
  await mkdir(fixture);
  await symlink(join(gtd, 'node_modules'), join(fixture, 'node_modules'));
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name: 'bb-plugin-obsidian', version: '0.0.1', type: 'module',
    engines: { node: '>=22', bb: '>=0.50', bbPluginSdk: '>=0.6.157 <1' },
    bb: { name: 'Synthetic Obsidian RPC fixture', description: 'Supplies generated identity review evidence.',
      branding: { icon: 'FileText' }, server: './server.js' },
  }));

  const { notes, folders } = identityFixture();
  await writeFile(join(fixture, 'server.js'), `
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
const notes = new Map(${JSON.stringify([...notes])});
const folders = ${JSON.stringify([...folders])};
const handlers = {
  vaultLocations: () => (${JSON.stringify(syntheticLocations)}),
  vaultDirectoryEvidence: () => (${JSON.stringify(syntheticDirectory)}),
  inventoryRevision: () => null,
  vaultInventory(input) {
    const within = (path, folder) => path === folder || path.startsWith(folder + '/');
    const selected = path => path.startsWith(input.root + '/') &&
      (!input.folders || input.folders.some(folder => within(path, folder)));
    const selectedMetadata = path => (input.metadataFolders ?? [input.root]).some(folder =>
      within(path, folder) && (!input.metadataDepth || path.slice(folder.length + 1).split('/').length <= input.metadataDepth));
    const incomplete = input.folders?.includes(input.root + '/People') && input.fields.length > 0 && input.metadataDepth === undefined;
    return { source: ${JSON.stringify(syntheticSource)}, incomplete: !!incomplete,
      folders: input.folders?.length === 0 ? [] : [input.root, ...folders.filter(selected)],
      notes: [...notes].filter(([path]) => selected(path)).map(([path, {properties}]) => ({path, malformed: false,
        properties: selectedMetadata(path) ? Object.fromEntries(Object.entries(properties).filter(([key]) => input.fields.includes(key))) : {}})) };
  },
  noteEvidence(input) {
    if (!input.requireUnconflicted) throw new Error('Expected conflict-checked note evidence.');
    return { ...notes.get(input.path), receipt: null };
  },
};
export default bb => bb.rpc.register(defineRpcContract(Object.fromEntries(Object.keys(handlers).map(
  name => [name, { input: z.unknown(), output: z.unknown() }]))), handlers);
`);
  await cli('plugin', 'install', fixture, '--yes', '--json');
  const locations = JSON.parse(await cli('plugin', 'rpc', 'call', 'obsidian', 'vaultLocations', '--json'));
  assert.deepEqual(locations.result ?? locations, syntheticLocations);
  await cli('plugin', 'install', gtd, '--yes', '--json');
  for (const [key, value] of Object.entries(syntheticSettings)) await cli('plugin', 'config', 'gtd', 'set', key, value);

  const args = ['gtd', 'cutover', 'identity-preview', '--json'];
  const json = await cli(...args);
  const report = JSON.parse(json);
  assert.equal(report.state, 'reviewed', JSON.stringify(report.findings));
  assert.equal(report.checked, 330);
  assert.equal(report.rows.length, 330);
  assert.equal(report.identityCandidates, 167);
  assert.equal(report.inventory.folderCount, folders.size);
  assert.equal(report.inventory.dependencyMetadataDepth, 1);
  const nestedRows = report.rows.filter((row: { target: string }) => row.target === 'nested_target');
  assert.equal(nestedRows.length, 5);
  assert.ok(nestedRows.every((row: { identity: string; reservedId: string | null }) =>
    row.identity === 'held' && row.reservedId === null));
  assert.equal(report.assignments.filter((row: { state: string }) => row.state === 'partial').length, 1);
  assert.equal(JSON.parse(await cli(...args)).revision, report.revision);
  await writeFile(join(artifacts, 'stock-bb-identity-review.json'), json, { mode: 0o600 });

  const review = { areaChoice: { projectPath: projectPath(7), expectedDeclaration: unresolved, targetAreaPath: areaPath(8) } };
  const chosen = JSON.parse(await runCli([...args, '--review-stdin'], JSON.stringify(review) + '\n'));
  assert.equal(chosen.areaChoice.outcome, 'preview_only');
  const nestedChoice = { ...review.areaChoice, targetAreaPath: nestedPath(0) };
  const held = JSON.parse(await runCli([...args, '--review-stdin'], JSON.stringify({ areaChoice: nestedChoice }) + '\n'));
  assert.deepEqual(held.areaChoice, { ...nestedChoice, outcome: 'held_nested_target' });
  assert.equal(held.identityCandidates, 167);
  assert.deepEqual(held.rows, report.rows);

  await assert.rejects(cli('gtd', 'cutover', 'preview'),
    (error: { code?: number; stdout?: string }) => error.code === 2 && JSON.parse(error.stdout!).category === 'note_limit');
  const legacy = JSON.parse(await cli('gtd', 'projects', '--json', '--limit', '20'));
  assert.equal(legacy.totalProjects, 155);
  assert.ok(legacy.projects.every((row: { id: string }) => row.id.startsWith('Sample/Plans/')));
  console.log('Stock BB CLI verified 330 generated notes, 167 identity candidates, five held nested targets, repeat revision, Area choices and legacy routes.');
} catch (error) {
  for (const name of ['obsidian', 'gtd']) {
    const logs = await cli('plugin', 'logs', name, '-n', '20').catch(() => 'Plugin logs unavailable.');
    await writeFile(join(artifacts, `stock-bb-${name}.log`), logs, { mode: 0o600 });
  }
  throw error;
} finally {
  server.kill('SIGTERM');
  await closed;
  await rm(root, { recursive: true, force: true });
}
