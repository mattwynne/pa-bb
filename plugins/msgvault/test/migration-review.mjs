// Requires Node 24, a BB app package, Chromium and MsgVault 0.26.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { retainOriginal, transferArchiveState } from '../migration/archive-state.mjs';
import { MsgVault } from '../msgvault.ts';

const app = process.env.BB_REVIEW_APP_ROOT;
const chrome = process.env.BB_REVIEW_CHROME;
assert.ok(app && chrome, 'Set BB_REVIEW_APP_ROOT and BB_REVIEW_CHROME');
const root = await mkdtemp(join(tmpdir(), 'msgvault-migration-review-'));
const data = join(root, 'data');
const packagePath = fileURLToPath(new URL('../', import.meta.url));
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}
const [port, daemonPort] = await Promise.all([freePort(), freePort()]);
const base = 'http://127.0.0.1:' + port;
const env = {
  PATH: process.env.PATH, HOME: join(root, 'home'), NODE_ENV: 'production',
  BB_DATA_DIR: data, BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1',
  BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(daemonPort),
};
await mkdir(env.HOME);
const exec = promisify(execFile);
const cli = async (...args) => JSON.parse((await exec(process.execPath,
  [join(app, 'host-daemon/dist/bb'), ...args, '--json'], { env, cwd: root, timeout: 60_000 })).stdout);
const rpc = async (id, method, input = null) => {
  const response = await fetch(base + '/api/v1/plugins/' + id + '/rpc/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  assert.ok(response.ok, 'Synthetic BB RPC failed: ' + method + ' (' + response.status + ')');
  const result = await response.json();
  return result.result ?? result;
};
const key = id => createHash('sha256').update('google-workspace:' + id).digest('hex');
const stateDir = id => join(data, 'plugins', id);
const archive = (id, account) => join(stateDir(id), 'msgvault', key(account));
async function eventually(read, matches) {
  for (let i = 0; i < 160; i++) {
    const value = await read();
    if (matches(value)) return value;
    await delay(250);
  }
  throw new Error('Timed out waiting for synthetic migration state');
}

let server;
let browser;
async function start() {
  server = spawn(process.execPath, [join(app, 'server/dist/index.js')], { env, cwd: root, stdio: 'ignore' });
  await eventually(() => {
    assert.equal(server.exitCode, null, 'Disposable BB exited during startup');
    return fetch(base).then(r => r.ok).catch(() => false);
  }, Boolean);
}
async function stop() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise(resolve => server.once('exit', resolve));
  const timer = setTimeout(() => server.kill('SIGKILL'), 8000);
  server.kill('SIGTERM');
  const code = await exited;
  clearTimeout(timer);
  assert.equal(code, 0, 'Disposable BB exit');
}
const install = path => cli('plugin', 'install', path, '--yes');
async function verifyManagedUpdateRefusal() {
  const repo = join(root, 'managed-update');
  const legacy = join(repo, 'plugins', 'email');
  const git = (...args) => exec('git', ['-C', repo, ...args], { env });
  await mkdir(legacy, { recursive: true });
  await git('init', '-q', '-b', 'main');
  const manifest = {
    name: 'bb-plugin-email', version: '1.0.0', type: 'module',
    bb: { name: 'Legacy fixture', description: 'Synthetic managed update fixture', branding: { icon: 'Mail' }, server: './server.js' },
  };
  const writeManifest = () => writeFile(join(legacy, 'package.json'), JSON.stringify(manifest));
  const commit = async message => {
    await git('add', '.');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', message);
  };
  await writeManifest();
  await writeFile(join(legacy, 'server.js'), 'export default bb => bb.storage.database().exec("CREATE TABLE IF NOT EXISTS retained (id INTEGER PRIMARY KEY)");\n');
  await commit('Legacy package');
  await cli('plugin', 'install', 'git:' + repo + '@main', '--subdirectory', 'plugins/email', '--yes');
  const before = await cli('plugin', 'source', 'email');
  assert.ok((await lstat(join(stateDir('email'), 'data.db'))).isFile());

  manifest.name = 'bb-plugin-msgvault';
  await writeManifest();
  await commit('Different package identity');
  const check = async reason => {
    const updates = await cli('plugin', 'outdated');
    const row = updates.find(update => update.id === 'email');
    assert.equal(row?.outcome, 'unavailable');
    assert.match(JSON.stringify(row), reason);
    assert.deepEqual(await cli('plugin', 'source', 'email'), before);
    assert.ok((await lstat(join(stateDir('email'), 'data.db'))).isFile());
    const inventory = await cli('plugin', 'list');
    assert.ok((inventory.plugins ?? inventory).some(plugin => plugin.id === 'email' && plugin.status === 'running'));
    assert.ok(!(inventory.plugins ?? inventory).some(plugin => plugin.id === 'msgvault'));
  };
  await check(/manifest id changed/);

  await git('mv', 'plugins/email', 'plugins/msgvault');
  await mkdir(legacy);
  await writeFile(join(legacy, 'README.md'), 'The package moved to plugins/msgvault.\n');
  await commit('Retire the legacy source directory');
  await check(/package\.json/);
  await cli('plugin', 'remove', 'email');
  await rm(stateDir('email'), { recursive: true, force: true });
}

const disable = async id => {
  const value = await cli('plugin', 'disable', id);
  assert.equal(value.plugin?.status ?? value.status, 'disabled');
};
async function capabilities(id) {
  const result = await cli('plugin', 'list');
  const row = (result.plugins ?? result).find(plugin => plugin.id === id);
  assert.equal(row.status, 'running', row.statusDetail ?? id);
  return row.capabilities.filter(capability => capability.kind === 'agent-tool').map(capability => capability.id).sort();
}
async function enable(id) {
  const receipt = await cli('plugin', 'enable', id);
  assert.equal(receipt.plugin.enabled, true);
  // BB can still be finishing startup after the listener opens.
  const result = await cli('plugin', 'list');
  const current = (result.plugins ?? result).find(plugin => plugin.id === id);
  if (current.status !== 'running') await cli('plugin', 'reload', id);
  await eventually(async () => {
    const result = await cli('plugin', 'list');
    return (result.plugins ?? result).find(plugin => plugin.id === id)?.status;
  }, status => status === 'running');
}
async function bookkeeping(id) {
  // Opening a WAL database, even read-only, can create new sidecar files.
  const directory = await mkdtemp(join(root, 'verify-'));
  const path = join(directory, 'data.db');
  await copyFile(join(stateDir(id), 'data.db'), path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return {
      accounts: db.prepare('SELECT * FROM email_accounts ORDER BY key').all(),
      messages: db.prepare('SELECT * FROM email_messages ORDER BY account, id').all(),
    };
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}
const signal = () => AbortSignal.timeout(30_000);
async function native(vault, home, tool, args, write = false) {
  const call = () => vault.nativeCall(home, signal(), tool, args, write);
  // The daemon opens MCP before its analytics cache is available.
  const result = write ? await call() : await eventually(call, value =>
    !value?.isError || !value.content.some(part => part.type === 'text' && part.text.includes('analytical_cache_unavailable')));
  assert.ok(result && !result.isError, 'Synthetic MsgVault call failed: ' + tool);
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}
async function inspectArchive(id, expected) {
  const vault = new MsgVault(category => assert.fail(category));
  try {
    const primary = archive(id, 'primary');
    const paused = archive(id, 'paused');
    const [original] = await vault.search(primary, 'originalpenguin', 10, signal());
    const [other] = await vault.search(paused, 'pausedpenguin', 10, signal());
    assert.ok(original && other);
    if (!expected) {
      const people = await native(vault, primary, 'search_people', { query: 'sender@example.test' });
      const participant = people.rows[0].id;
      const person = await native(vault, primary, 'promote_person', { participant_id: participant }, true);
      expected = { message: original.id, paused: other.id, participant, person: person.id, uid: person.vcard_uid };
    }
    assert.equal(original.id, expected.message);
    assert.equal(other.id, expected.paused);
    assert.match((await vault.read(primary, expected.message, signal())).body, /originalpenguin/);
    assert.match((await vault.read(paused, expected.paused, signal())).body, /pausedpenguin/);
    const participant = await native(vault, primary, 'get_participant_identity', { participant_id: expected.participant });
    assert.equal(participant.id, expected.participant);
    assert.equal(participant.profile.id, expected.person);
    const profile = await native(vault, primary, 'get_person_profile', { person_id: expected.person });
    assert.equal(profile.person_id, expected.person);
    assert.equal(profile.vcard_uid, expected.uid);
    const [resumed] = await vault.search(primary, 'resumedpenguin', 10, signal());
    return { ...expected, resumed: resumed?.id };
  } finally { await vault.close(); }
}
function mime(word, id) {
  return Buffer.from([
    'From: Sender <sender@example.test>', 'To: Reader <reader@example.test>',
    'Date: Tue, 10 Nov 2026 11:22:33 +0000', 'Message-ID: <' + id + '@example.test>',
    'Subject: Synthetic fixture', '', word, '',
  ].join('\r\n')).toString('base64');
}

try {
  const fixture = join(root, 'provider');
  const legacy = join(root, 'legacy');
  const ledger = join(root, 'provider-ledger');
  const gate = join(root, 'allow-resume');
  await mkdir(fixture);
  await cp(packagePath, legacy, {
    recursive: true, verbatimSymlinks: true,
    filter: source => {
      const topLevel = source.slice(packagePath.length).replace(/^\//, '').split('/')[0];
      return !['.gitignore', 'dist', 'test', 'migration'].includes(topLevel);
    },
  });
  const manifest = JSON.parse(await readFile(join(legacy, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(legacy, 'package-lock.json'), 'utf8'));
  assert.equal(manifest.name, 'bb-plugin-msgvault');
  manifest.name = lock.name = lock.packages[''].name = 'bb-plugin-email';
  await writeFile(join(legacy, 'package.json'), JSON.stringify(manifest));
  await writeFile(join(legacy, 'package-lock.json'), JSON.stringify(lock));
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name: 'bb-plugin-google-workspace', type: 'module', version: '0.0.0',
    bb: { name: 'Synthetic Workspace', description: 'Synthetic archive provider.', branding: { icon: 'Mail' }, server: './server.ts' },
    dependencies: { zod: '4.6.7' },
  }));
  await writeFile(join(fixture, 'server.ts'), `
    import { z } from 'zod';
    import { appendFile, access } from 'node:fs/promises';
    import { setTimeout } from 'node:timers/promises';
    const record = (entry) => appendFile(${JSON.stringify(ledger)}, JSON.stringify(entry) + '\\n');
    const resumed = () => access(${JSON.stringify(gate)}).then(() => true, () => false);
    export default bb => {
      function caller(ctx) {
        const id = ctx.experimental_caller.pluginId;
        if (ctx.experimental_caller.kind !== 'plugin' || !['email', 'msgvault'].includes(id)) throw Error('Bad caller');
        return id;
      }
      bb.rpc.register({
        emailArchiveAccounts: { input: z.null(), output: z.unknown() },
        emailArchivePage: { input: z.object({accountId: z.string(), cursor: z.string().nullable()}), output: z.unknown() },
        emailArchiveMessage: { input: z.object({accountId: z.string(), messageId: z.string()}), output: z.unknown() },
      }, {
        emailArchiveAccounts: (_, ctx) => {
          caller(ctx);
          return ['primary', 'paused'].map(id => ({id, email: id + '@example.test'}));
        },
        emailArchivePage: async ({accountId, cursor}, ctx) => {
          const id = caller(ctx);
          await record({id, accountId, cursor});
          if (accountId === 'paused') return {ids:['paused-1'], next:null};
          if (cursor === null) return {ids:['original-1','oversize'], next:'resume-here'};
          while (!await resumed()) await setTimeout(50, undefined, { signal: ctx.experimental_signal });
          return {ids:['original-1','oversize','resumed-1'], next:null};
        },
        emailArchiveMessage: async ({messageId}, ctx) => {
          await record({id: caller(ctx), messageId});
          if (messageId === 'oversize') return {status:'too_large'};
          const data = ${JSON.stringify({
            'original-1': mime('originalpenguin', 'original-1'),
            'paused-1': mime('pausedpenguin', 'paused-1'),
            'resumed-1': mime('resumedpenguin', 'resumed-1'),
          })};
          return {status:'ok', mime:data[messageId]};
        },
      });
    };
  `);
  const reads = async () => (await readFile(ledger, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  await start();
  await verifyManagedUpdateRefusal();
  await install(fixture);
  await install(legacy);
  const tools = await capabilities('email');
  assert.equal(tools.length, 6);
  await rpc('email', 'selectAccount', { key: key('paused'), selected: true });
  await eventually(() => rpc('email', 'status'), state => state.accounts.some(account => account.key === key('paused') && account.indexed === 1));
  await rpc('email', 'selectAccount', { key: key('paused'), selected: false });
  await rpc('email', 'selectAccount', { key: key('primary'), selected: true });
  await eventually(reads, rows => rows.some(row => row.cursor === 'resume-here'));
  const { stdout: daemonStatus } = await exec('msgvault', [
    '--home', archive('email', 'primary'), '--config', join(archive('email', 'primary'), 'bb.toml'),
    '--no-log-file', 'daemon', 'status',
  ]);
  const daemonPid = Number(/^  pid: +([0-9]+)$/m.exec(daemonStatus)?.[1]);
  assert.ok(Number.isSafeInteger(daemonPid) && daemonPid > 0);
  await disable('email');
  assert.throws(() => process.kill(daemonPid, 0), { code: 'ESRCH' });
  await stop();

  const original = await bookkeeping('email');
  assert.equal(original.accounts.find(row => row.key === key('primary')).cursor, 'resume-here');
  assert.equal(original.accounts.find(row => row.key === key('paused')).selected, 0);
  assert.equal(original.accounts.find(row => row.key === key('primary')).omitted, 1);
  const identifiers = await inspectArchive('email');
  await transferArchiveState(data, 'forward');
  assert.deepEqual(await bookkeeping('msgvault'), original);
  assert.deepEqual(await bookkeeping('email'), original);
  await assert.rejects(transferArchiveState(data, 'forward'), /destinationExists/);
  assert.deepEqual(await inspectArchive('msgvault', identifiers), identifiers);
  await writeFile(gate, '');
  await start();
  await install(packagePath);
  assert.deepEqual(await capabilities('msgvault'), tools);
  const first = await rpc('msgvault', 'status');
  assert.equal(first.accounts.find(account => account.key === key('paused')).phase, 'paused');
  await rpc('msgvault', 'refreshAccount', { key: key('primary') });
  await eventually(() => rpc('msgvault', 'status'), state => state.accounts.some(account => account.indexed === 2 && account.phase === 'searchable'));
  const candidateCalls = (await reads()).filter(row => row.id === 'msgvault');
  assert.deepEqual(candidateCalls.filter(row => 'cursor' in row).map(row => row.cursor), ['resume-here']);
  assert.deepEqual(candidateCalls.filter(row => 'messageId' in row).map(row => row.messageId), ['resumed-1']);
  const log = await readFile(join(stateDir('msgvault'), 'logs', 'plugin.log'), 'utf8');
  assert.match(log, /MsgVault discover provider_unavailable provider=fastmail/);
  assert.doesNotMatch(log, /@example\.test|resume-here|penguin/);

  const configuration = await (await fetch(base + '/api/v1/system/config')).json();
  const onboarding = await fetch(base + '/api/v1/settings/general', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...configuration.generalSettings, onboardingCompletedAt: new Date().toISOString() }),
  });
  assert.ok(onboarding.ok);
  browser = await chromium.launch({ headless: true, executablePath: chrome });
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 880 } });
    await page.goto(base + '/plugins/msgvault?configure=msgvault');
    const region = page.getByRole('region', { name: 'MsgVault accounts' });
    const resume = region.getByRole('button', { name: 'Resume paused@example.test' });
    await resume.waitFor();
    await resume.focus();
    assert.ok(await resume.evaluate(el => el === document.activeElement && el.matches(':focus-visible')));
    assert.ok(await region.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await page.close();
  }

  const relocated = join(root, 'relocated');
  await cp(packagePath, relocated, { recursive: true, verbatimSymlinks: true });
  await install(relocated);
  assert.deepEqual(await capabilities('msgvault'), tools);
  assert.equal((await rpc('msgvault', 'status')).accounts.find(account => account.key === key('primary')).indexed, 2);

  await disable('msgvault');
  await stop();
  const updated = await bookkeeping('msgvault');
  assert.equal(updated.messages.length, original.messages.length + 1);
  const afterResume = await inspectArchive('msgvault', identifiers);
  assert.ok(afterResume.resumed);
  await transferArchiveState(data, 'rollback-move');
  assert.deepEqual(await bookkeeping('email'), updated);
  await assert.rejects(lstat(stateDir('msgvault')), { code: 'ENOENT' });
  assert.deepEqual(await inspectArchive('email', identifiers), afterResume);
  const recovery = (await readdir(join(data, 'plugins'))).filter(name => name.startsWith('.msgvault-migration-'));
  assert.equal(recovery.length, 1);
  assert.ok((await lstat(join(data, 'plugins', recovery[0], 'original-email', 'data.db'))).isFile());
  await start();
  await enable('email');
  assert.deepEqual(await capabilities('email'), tools);
  const final = await rpc('email', 'status');
  assert.equal(final.accounts.find(account => account.key === key('primary')).indexed, 2);
  assert.equal(final.accounts.find(account => account.key === key('paused')).phase, 'paused');

  await disable('email');
  await stop();
  await transferArchiveState(data, 'forward');
  await start();
  const backup = join(await retainOriginal(data), 'email');
  const backupDatabase = await readFile(join(backup, 'data.db'));
  await enable('msgvault');
  assert.deepEqual(await capabilities('msgvault'), tools);
  await cli('plugin', 'remove', 'email');
  const inventory = await cli('plugin', 'list');
  assert.ok(!(inventory.plugins ?? inventory).some(plugin => plugin.id === 'email'));
  assert.deepEqual(await capabilities('msgvault'), tools);
  assert.deepEqual(await readFile(join(backup, 'data.db')), backupDatabase);
  await disable('msgvault');
  assert.deepEqual(await inspectArchive('msgvault', identifiers), afterResume);
  console.log('Stock BB rehearsal passed: managed update refusal, transfer, incremental resume, same-ID source move, rollback, and archive retention after removal.');
} finally {
  await browser?.close();
  await stop();
  await rm(root, { recursive: true, force: true });
}
