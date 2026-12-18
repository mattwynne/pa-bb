// Disposable stock BB with the production adapters, synthetic Desktop profile
// and loopback-only Workspace backend. Run as the deployment user.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const app = process.env.BB_REVIEW_APP_ROOT;
assert.ok(app, 'Set BB_REVIEW_APP_ROOT to the stock bb-app package');
const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../../', import.meta.url));
const root = await mkdtemp('/tmp/owned-helper-bb-');
const fixture = join(root, 'plugin');
const bin = join(root, 'bin');
const vault = join(root, 'synthetic-private-vault');
const processes = new Set();
const profiles = new Set();
const inits = new Map();
const prog = (name, body) => writeFile(join(bin, name), `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
const recordFile = 'owner.json';

function tracked(command, args, options) {
  const child = spawn(command, args, options);
  processes.add(child);
  child.once('close', () => processes.delete(child));
  return child;
}

async function until(check, description, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(60);
  }
  throw new Error(description);
}

async function freePort() {
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

async function boot(install) {
  const port = await freePort(), daemon = await freePort();
  const env = {
    PATH: bin + ':/usr/bin:/bin', HOME: join(install, 'home'), BB_DATA_DIR: join(install, 'data'),
    BB_SERVER_PORT: String(port), BB_HOST_DAEMON_PORT: String(daemon), BB_SERVER_BIND_HOST: '127.0.0.1',
    BB_SERVER_URL: `http://127.0.0.1:${port}`, NODE_ENV: 'production',
  };
  const child = tracked(process.execPath, [join(app, 'server/dist/index.js')], { env, cwd: install, stdio: 'ignore' });
  const cli = async (...args) => (await exec(process.execPath, [join(app, 'host-daemon/dist/bb'), ...args],
    { env, cwd: install, timeout: 90_000 })).stdout;
  await until(async () => {
    assert.equal(child.exitCode, null, 'Disposable server failed to boot');
    const response = await fetch(env.BB_SERVER_URL, { signal: AbortSignal.timeout(250) }).catch(() => null);
    if (response) await response.body?.cancel();
    return response?.ok;
  }, 'Disposable BB never became ready');
  return { child, cli };
}

async function ready(install) {
  return until(async () => {
    const saved = await readFile(join(install, 'proof.json'), 'utf8').catch(() => '');
    if (!saved) return false;
    const proof = JSON.parse(saved);
    if (proof.failure) throw new Error(`The disposable plugin failed to start its synthetic helpers (${proof.failure})`);
    const { workspace, desktop } = proof;
    const [google, obsidian] = await Promise.all([workspace, desktop].map(path => readFile(path, 'utf8').then(JSON.parse)));
    for (const record of [google, obsidian]) {
      const init = await identity(record.target[0]);
      assert.equal(Number(init?.start), record.target[1]);
      inits.set(record.launch, init);
    }
    const [response, profile] = await Promise.all([
      fetch(proof.url, { signal: AbortSignal.timeout(250) }),
      readFile(join(install, 'profile'), 'utf8'),
    ]);
    profiles.add(profile);
    assert.equal(await response.text(), 'synthetic workspace');
    return { google, obsidian, proof };
  }, 'Disposable plugin did not finish a Desktop read and Workspace HTTP probe', 30_000);
}

async function identity(pid) {
  const value = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
  if (!value) return null;
  const tail = value.slice(value.lastIndexOf(')') + 2).trim().split(/\s+/);
  return { pid, state: tail[0], parent: Number(tail[1]), start: tail[19] };
}

async function members(record) {
  const rows = await Promise.all((await readdir('/proc')).filter(name => /^\d+$/.test(name)).map(async name => {
    const ns = await readlink(`/proc/${name}/ns/pid`).catch(() => '');
    return ns === `pid:[${record.target[2]}]` ? identity(Number(name)) : null;
  }));
  return rows.filter(Boolean);
}

async function gone(rows) {
  return (await Promise.all(rows.map(async row => {
    const current = await identity(row.pid);
    return !current || current.state === 'Z' || current.start !== row.start;
  }))).every(Boolean);
}

async function killExact(row, sig) {
  assert.ok(row);
  await exec('/usr/bin/python3', ['-c', `
import os, signal, sys
pid = int(sys.argv[1])
fd = os.pidfd_open(pid)
with open(f"/proc/{pid}/stat") as stat:
    assert stat.read().rsplit(")", 1)[1].split()[19] == sys.argv[2]
signal.pidfd_send_signal(fd, getattr(signal, sys.argv[3]))
`, String(row.pid), row.start, sig]);
}

async function crash(bb) {
  const done = new Promise(resolve => bb.child.once('exit', resolve));
  bb.child.kill('SIGKILL');
  await done;
}

try {
  await Promise.all([fixture, bin, vault].map(path => mkdir(path)));
  const detached = `
const child = require('node:child_process').spawn(process.execPath, ['-e',
  "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { detached:true, stdio:'ignore' });
child.unref();
`;
  await prog('uvx', `if (!process.argv.includes('--independent')) {${detached}}` + `
require('node:http').createServer((_,response) => response.end('synthetic workspace'))
  .listen(Number(process.env.WORKSPACE_MCP_PORT), '127.0.0.1');
`);
  await prog('desktop', detached + `
const fs = require('node:fs'), path = require('node:path');
const config = JSON.parse(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME,'obsidian/obsidian.json')));
if (config.vaults.fixture.path !== ${JSON.stringify(vault)}) process.exit(1);
require('node:net').createServer(connection => connection.end(JSON.stringify({
  directory: config.vaults.fixture.path, restricted:true, updateLinks:true
}))).listen(path.join(process.env.XDG_RUNTIME_DIR,'.obsidian-cli.sock'));
fs.writeFileSync(path.join(process.env.XDG_RUNTIME_DIR, 'ready'), process.cwd());
`);
  await prog('cli', `
const path = require('node:path');
const socket = require('node:net').connect(path.join(process.env.XDG_RUNTIME_DIR, '.obsidian-cli.sock'));
const closing = process.argv.some(arg => arg.includes('window.close'));
let reply = '';
socket.on('data', chunk => reply += chunk);
socket.on('end', () => console.log(closing ? '=> closing' : '=> ' + reply));
`);
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name: 'bb-plugin-owned-helper-preview', version: '0.0.1', type: 'module',
    engines: { bbPluginSdk: '>=0.6.157 <1' }, bb: { name: 'Owned helper preview', description: 'Synthetic process ownership verification', branding: { icon: 'Box' }, server: './server.ts' },
  }));
  const obsidian = join(repo, 'plugins/obsidian');
  const workspace = join(repo, 'plugins/google-workspace');
  await mkdir(join(fixture, 'workspace'));
  await Promise.all([
    cp(join(obsidian, 'adapters'), join(fixture, 'adapters'), { recursive: true }),
    cp(join(obsidian, 'core'), join(fixture, 'core'), { recursive: true }),
    cp(join(workspace, 'adapters'), join(fixture, 'workspace/adapters'), { recursive: true }),
    cp(join(workspace, 'diagnostic.mjs'), join(fixture, 'workspace/diagnostic.mjs')),
    symlink(join(obsidian, 'node_modules'), join(fixture, 'node_modules'), 'dir'),
  ]);
  await writeFile(join(fixture, 'server.ts'), `
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { DesktopLinks } from './adapters/desktop-links.ts';
import { createRuntime } from './workspace/adapters/runtime.mjs';
export default function plugin(bb) {
  const storage = dirname(bb.storage.database().name);
  const desktopStore = join(storage, 'desktop-fixture');
  const workspaceStore = join(storage, 'workspace-fixture');
  const outcomes = [];
  const log = (stage, outcome) => {
    outcomes.push(stage + ' ' + outcome);
    bb.log.warn(stage + ' ' + outcome);
  };
  const desktop = new DesktopLinks({ desktop: ${JSON.stringify(join(bin, 'desktop'))}, cli: ${JSON.stringify(join(bin, 'cli'))} },
    log, false, desktopStore);
  const workspace = createRuntime({ helperStorage: workspaceStore,
    diagnose: (stage, error) => log(stage, error.workspaceCategory) });
  const install = dirname(process.env.BB_DATA_DIR);
  bb.onDispose(() => Promise.all([desktop.stop(), workspace.close()]));
  void (async () => {
    await Promise.all([mkdir(desktopStore, { recursive: true }), mkdir(workspaceStore, { recursive: true })]);
    const [url] = await Promise.all([workspace.start(), desktop.run({ id: 'fixture', directory: ${JSON.stringify(vault)},
      identity: 'synthetic' }, { kind: 'eval', code: 'synthetic harmless read' }, async () => {})]);
    // The Desktop transport returns its own profile path via the launch record's namespace init cwd.
    const desktopRecord = join(desktopStore, 'owned-helper', '${recordFile}');
    const record = JSON.parse(await readFile(desktopRecord, 'utf8'));
    const { readlink } = await import('node:fs/promises');
    await writeFile(join(install, 'profile'), await readlink('/proc/' + record.target[0] + '/cwd'));
    await writeFile(join(install, 'proof.json'), JSON.stringify({ url: String(url),
      desktop: desktopRecord, workspace: join(workspaceStore, 'owned-helper', '${recordFile}') }));
  })().catch(() => writeFile(join(install, 'proof.json'), JSON.stringify({ failure: outcomes.join(', ') || 'unavailable' })));
}
`);
  const buildEnv = { PATH: process.env.PATH, NODE_ENV: 'production', HOME: root };
  await exec(process.execPath, [join(app, 'host-daemon/dist/bb'), 'plugin', 'build', fixture], { env: buildEnv, cwd: root });
  const install = async name => {
    const path = join(root, name);
    await Promise.all(['home', 'data'].map(child => mkdir(join(path, child), { recursive: true })));
    const bb = await boot(path);
    const result = JSON.parse(await bb.cli('plugin', 'install', fixture, '--yes', '--json'));
    assert.equal(result.ok, true);
    assert.equal(result.plugin.status, 'running');
    return { path, bb };
  };
  const outsidePort = await freePort();
  const outside = tracked(join(bin, 'uvx'), ['--independent'], {
    env: { WORKSPACE_MCP_PORT: String(outsidePort) }, stdio: 'ignore',
  });
  const outsideUrl = `http://127.0.0.1:${outsidePort}/mcp`;
  const outsideReady = async () => {
    const response = await fetch(outsideUrl, { signal: AbortSignal.timeout(250) }).catch(() => null);
    return response && await response.text() === 'synthetic workspace';
  };
  await until(outsideReady, 'Independent Workspace stand-in did not start');
  const one = await install('first'), two = await install('independent');
  let first = await ready(one.path);
  const other = await ready(two.path);
  for (let cycle = 0; cycle < 2; cycle++) {
    const old = (await Promise.all([first.google, first.obsidian].map(members))).flat();
    assert.ok(old.length >= 6, 'Expected both namespace inits, leaders and detached descendants');
    if (cycle === 1) {
      const init = await identity(first.obsidian.target[0]);
      const creator = await identity(init.parent);
      const controller = await identity(creator.parent);
      await killExact(init, 'SIGSTOP');
      await killExact(controller, 'SIGKILL');
    }
    await rm(join(one.path, 'proof.json'));
    await crash(one.bb);
    if (!cycle) await until(() => gone(old), 'Owner death left an owned process behind', 10_000);
    one.bb = await boot(one.path);
    first = await ready(one.path);
    assert.equal(await gone(old), true, 'A replacement started with an old tree still live');
    assert.equal(outside.exitCode, null);
    assert.equal(await outsideReady(), true);
    for (const record of [other.obsidian, other.google]) {
      const membersNow = await members(record);
      assert.ok(membersNow.length >= 3, 'An independent BB installation lost its tree');
    }
  }
  for (const current of [one, two]) {
    const proof = await ready(current.path);
    const logs = await current.bb.cli('plugin', 'logs', 'owned-helper-preview');
    assert.doesNotMatch(logs, /synthetic-private|\/tmp\/|FAST_MCP/);
    await current.bb.cli('plugin', 'disable', 'owned-helper-preview');
    await until(async () => !(await stat(proof.proof.desktop).catch(() => null)) &&
      !(await stat(proof.proof.workspace).catch(() => null)), 'Disposal did not retire its ownership records');
  }
  // Fail closed on corrupt evidence and check the BB logger with a private sentinel.
  await writeFile(first.proof.workspace, 'synthetic-private-corrupt-evidence', { mode: 0o600 });
  await rm(join(one.path, 'proof.json'));
  await one.bb.cli('plugin', 'enable', 'owned-helper-preview');
  const failure = await until(async () => readFile(join(one.path, 'proof.json'), 'utf8').catch(() => ''),
    'The corrupt record did not produce a bounded failure');
  assert.match(JSON.parse(failure).failure, /workspace_runtime identity_unverified/);
  const logs = await one.bb.cli('plugin', 'logs', 'owned-helper-preview');
  assert.match(logs, /workspace_runtime identity_unverified/);
  assert.doesNotMatch(logs, /synthetic-private|\/tmp\/|SIGNING_KEY/);
  assert.equal(await readFile(first.proof.workspace, 'utf8'), 'synthetic-private-corrupt-evidence');
  await one.bb.cli('plugin', 'disable', 'owned-helper-preview');
  console.log('Disposable BB verified two crashes, interrupted supervision, install and process isolation, harmless reads, disposal and log privacy.');
} finally {
  for (const child of processes) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  }
  await until(() => processes.size === 0, 'Disposable servers still running', 15_000);
  for (const init of inits.values()) {
    if (!await gone([init])) {
      // Recovery for the fixture that intentionally stops a recorded init.
      await killExact(init, 'SIGKILL');
      await until(() => gone([init]), 'Preserving fixture files because its helper is still live');
    }
  }
  for (const profile of profiles) {
    if (/^\/tmp\/pa-obsidian-[A-Za-z0-9]+$/.test(profile)) await rm(profile, { recursive: true, force: true });
  }
  await rm(root, { recursive: true, force: true });
}
