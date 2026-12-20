// Runs separately against a disposable stock BB install and a fake Codex model.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const self = fileURLToPath(import.meta.url);
const model = 'gpt-6.2-sol';
const marker = 'Synthetic native question: ';

async function codex() {
  if (process.argv.includes('--version')) return console.log('codex-cli 0.176.0');
  const send = message => console.log(JSON.stringify(message));
  for await (const input of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(input);
    if (id === undefined) continue;
    let result = {};
    if (method === 'model/list') result = { data: [{ id: model, model, displayName: 'Synthetic Sol',
      description: 'Synthetic Codex model', isDefault: true, defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }] }] };
    if (method === 'config/read') result = { config: { model } };
    if (method === 'skills/list') result = { skills: [], data: [] };
    if (method === 'account/read') result = { account: null, requiresOpenaiAuth: false };
    if (method === 'thread/start' || method === 'thread/resume')
      result = { thread: { id: params.threadId ?? randomUUID(), turns: [] }, model };
    send({ id, result: method === 'turn/start' ? { turn: { id: 'turn-' + id, status: 'inProgress' } } : result });
    if (method !== 'turn/start') continue;
    const threadId = params.threadId;
    const turn = { id: 'turn-' + id, status: 'inProgress' };
    send({ method: 'turn/started', params: { threadId, turn } });
    const text = params.input?.find(block => block.type === 'text' && block.text.startsWith(marker))?.text;
    if (text) {
      const { question, options } = JSON.parse(text.slice(marker.length));
      send({ method: 'item/completed', params: { threadId, turnId: turn.id, completedAtMs: Date.now(), item: {
        type: 'agentMessage', id: randomUUID(), phase: 'final_answer', text: 'The owner had to prompt a lookup that was already available.',
        delivery: 'async', questions: [{ title: question, options }], memoryCitation: null,
      } } });
    }
    send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
  }
}

const fixtureServer = `
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { coachingMigration, registerCoaching } from './coaching.ts';
const execution = { providerId: 'codex', model: '${model}', reasoningLevel: 'medium' };
export default bb => {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    'CREATE TABLE iz_review_sessions(seq INTEGER PRIMARY KEY, session TEXT, started INTEGER, parent TEXT);' +
    'CREATE TABLE iz_review_history(seq INTEGER PRIMARY KEY, session TEXT, body TEXT);',
    coachingMigration,
  ]);
  const lifetime = new AbortController();
  const scope = async () => ({ vaultId: 'synthetic', rulesFolder: 'Reference/Rules' });
  const coach = registerCoaching(bb, db, scope, () => AbortSignal.timeout(5000), lifetime.signal, (...fields) => bb.log.warn(fields.join(' ')));
  bb.onDispose(async () => { lifetime.abort(); await coach.dispose(); });
  const handlers = {
    async make() {
      const project = (await bb.sdk.projects.list({ includePersonal: true })).find(project => project.kind === 'personal');
      const session = randomUUID();
      const parent = await bb.sdk.threads.spawn({ ...execution, projectId: project.id, visibility: 'visible',
        environment: { type: 'project-default' }, title: 'Inbox Zero Mailbox',
        input: [{ type: 'text', text: 'Synthetic setup', mentions: [], visibility: 'agent-only' }],
        pluginMetadata: { inboxReviewParent: session } });
      await bb.sdk.threads.wait({ threadId: parent.id, status: 'idle', timeoutMs: 20000 });
      const child = await bb.sdk.threads.spawn({ ...execution, projectId: project.id, visibility: 'visible', parentThreadId: parent.id,
        parentNotifications: 'off', environment: { type: 'project-default' }, title: 'Workshop booking',
        input: [{ type: 'text', text: 'Synthetic preparation', mentions: [], visibility: 'agent-only' }],
        pluginMetadata: { inboxReviewSession: session, inboxReviewConversation: 'synthetic' } });
      db.prepare('INSERT INTO iz_review_sessions(session,started,parent) VALUES (?,?,?)').run(session, Date.now(), parent.id);
      db.prepare('INSERT INTO iz_review_history(session,body) VALUES (?,?)').run(session, JSON.stringify({
        at: Date.now() - 120000, event: 'plan_revised', ownerEdit: true, threadId: child.id,
        previousSteps: ['Ask the owner.'], steps: ['Read Contacts before asking.'],
      }));
      return { session, parent: parent.id, child: child.id, project: project.id };
    },
    enable: ({ session }) => coach.settings({ action: 'enable' }, session),
    coach: ({ parent, ...input }) => coach.coach(input, parent),
    askNative: ({ parent, confirmation }) => bb.sdk.threads.send({ threadId: parent, mode: 'queue-if-active',
      input: [{ type: 'text', text: '${marker}' + JSON.stringify(confirmation), mentions: [], visibility: 'agent-only' }] }),
    injectPluginText: ({ child, text }) => bb.sdk.threads.send({ threadId: child, mode: 'queue-if-active',
      input: [{ type: 'text', text, mentions: [] }] }),
  };
  bb.rpc.register(Object.fromEntries(Object.keys(handlers).map(key => [key, { input: z.unknown(), output: z.unknown() }])), handlers);
};
`;
const toolsmithServer = `
import { z } from 'zod';
export default bb => {
  bb.settings.define({ project: { type: 'project', label: 'Synthetic PA project' } });
  bb.rpc.register({ inboxZeroCompletion: {
    input: z.strictObject({ threadId: z.string() }), output: z.strictObject({ completed: z.boolean() }),
  } }, { inboxZeroCompletion: () => ({ completed: false }) });
};
`;
const obServer = `
import { createHash } from 'node:crypto';
import { z } from 'zod';
const notes = new Map();
const hash = text => createHash('sha256').update(text).digest('hex');
const handlers = {
  listChildren: input => {
    if (input.vaultId !== 'synthetic' || input.folder !== 'Reference') throw new Error('outside fixture');
    return { entries: ['Rules', 'Improvements'].map(name => ({ kind: 'directory', name })), incomplete: false };
  },
  inboxZeroReadNote: input => {
    const text = notes.get(input.path);
    if (!text) throw new Error('missing synthetic note');
    return { text, hash: hash(text) };
  },
  createNote: input => {
    if (!input.path.startsWith('Reference/Improvements/Improvement - ') || notes.has(input.path)) throw new Error('unexpected destination');
    notes.set(input.path, input.text);
    return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
  },
  inboxZeroAppendDecision: input => {
    const prior = notes.get(input.path);
    if (hash(prior) !== input.expectedHash) throw new Error('stale note');
    notes.set(input.path, prior + '\\n' + input.text + '\\n');
    return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
  },
};
export default bb => bb.rpc.register(Object.fromEntries(Object.keys(handlers).map(key => [key, { input: z.unknown(), output: z.unknown() }])), handlers);
`;

async function stock() {
  const app = process.env.BB_REVIEW_APP_ROOT;
  assert.ok(app, 'Set BB_REVIEW_APP_ROOT to the stock BB app package');
  const root = await mkdtemp(join(tmpdir(), 'bb-iz-coach-'));
  const port = Number(process.env.BB_REVIEW_PORT ?? 43137);
  const url = 'http://127.0.0.1:' + port;
  const home = join(root, 'home'), bin = join(root, 'bin');
  await Promise.all([mkdir(home), mkdir(bin)]);
  await writeFile(join(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${self}" --fake-codex "$@"\n`, { mode: 0o700 });
  const env = { PATH: bin + ':/usr/bin:/bin', HOME: home, NODE_ENV: 'production', BB_DATA_DIR: join(root, 'data'),
    BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1', BB_SERVER_URL: url, BB_HOST_DAEMON_PORT: String(port + 1) };
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [join(app, 'host-daemon/dist/bb'), ...args],
    { cwd: root, env, timeout: 70_000 })).stdout;
  const processes = [];
  async function launch(name, entry, ...args) {
    const file = await open(join(root, name + '.log'), 'w', 0o600);
    const child = spawn(process.execPath, [join(app, entry), ...args], { cwd: root, env, stdio: ['ignore', file.fd, file.fd] });
    processes.push(child);
    await file.close();
    return child;
  }
  async function until(job, label) {
    for (let attempt = 0; attempt < 130; attempt++) {
      const result = await job();
      if (result) return result;
      await wait(350);
    }
    assert.fail(label);
  }
  async function plugin(id, server, files = []) {
    const directory = join(root, id);
    await mkdir(directory);
    const pkg = fileURLToPath(new URL('../', import.meta.url));
    await symlink(join(pkg, 'node_modules'), join(directory, 'node_modules'));
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'bb-plugin-' + id, version: '0.0.1', type: 'module',
      engines: { bb: '>=0.52.0', bbPluginSdk: '>=0.6.157 <1' },
      bb: { name: 'Synthetic ' + id, description: 'Disposable fixture', branding: { icon: 'Inbox' }, server: './server.ts' } }));
    await writeFile(join(directory, 'server.ts'), server);
    for (const file of files) await cp(join(pkg, file), join(directory, file));
    await cli('plugin', 'install', directory, '--yes', '--json');
  }
  async function call(method, input = {}) {
    const path = join(root, 'rpc.json');
    await writeFile(path, JSON.stringify(input));
    const result = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', method, '--input-file', path, '--json'));
    return result.result ?? result;
  }
  let browser;
  try {
    const server = await launch('server', 'server/dist/index.js');
    await until(() => fetch(url).then(response => response.ok).catch(() => false), 'Stock BB did not start');
    assert.equal(server.exitCode, null);
    await launch('daemon', 'dist/bb-app.js', 'host-daemon', 'join', '--server-url', url);
    await plugin('obsidian', obServer);
    await plugin('toolsmith', toolsmithServer);
    const checkout = join(root, 'synthetic-project');
    await mkdir(checkout);
    const git = async (cwd, ...args) => (await promisify(execFile)('git', args, { cwd, env, timeout: 10000 })).stdout.trim();
    await git(checkout, 'init', '-b', 'main');
    await git(checkout, '-c', 'user.email=fixture@example.test', '-c', 'user.name=Fixture', 'commit', '--allow-empty', '-m', 'Synthetic baseline');
    const createdProject = JSON.parse(await cli('project', 'create', '--name', 'Synthetic PA', '--root', checkout, '--json'));
    const projectId = (createdProject.project ?? createdProject).id;
    assert.match(projectId, /^proj_/);
    await cli('plugin', 'config', 'toolsmith', 'set', 'project', projectId);
    await plugin('inbox-zero', fixtureServer, ['coaching.ts', 'coaching-notes.ts', 'coaching-evidence.ts',
      'review-model-contract.ts']);
    await cli('settings', 'general', 'onboardingCompletedAt', new Date().toISOString());
    const { session, parent, child, project } = await call('make');
    assert.ok(parent && child && session);
    assert.notEqual(project, projectId);
    const enabled = await call('enable', { session });
    assert.equal(enabled.notesFolder, 'Reference/Improvements');
    await call('injectPluginText', { child, text: 'Why did you not check the wrong synthetic record?' });
    const source = (await call('coach', { parent, action: 'read' })).evidence.find(item => item.kind === 'owner_edit');
    assert.ok(source);
    const draft = {
      key: 'check-contacts-first', title: 'Check Contacts before asking', scope: 'Synthetic mailbox preparation',
      observation: 'The owner revised the Plan to check Contacts.', hypothesis: 'Preparation missed the record lookup.',
      expected: 'Read the existing Contacts record before asking the owner.', sources: [source.key],
      change: { kind: 'lookup', source: 'Contacts', before: 'asking the owner' },
    };
    const proposal = await call('coach', { parent, action: 'propose', proposal: draft });
    assert.equal(proposal.state, 'recorded');
    const { confirmation } = await call('coach', { parent, action: 'present', id: proposal.id });
    await call('askNative', { parent, confirmation });
    const interactions = async () => {
      const value = JSON.parse(await cli('thread', 'interactions', 'list', parent, '--json'));
      return Array.isArray(value) ? value : value.interactions;
    };
    const card = await until(async () => (await interactions())?.find(item => item.status === 'pending' &&
      item.origin?.pluginId === 'provider-codex'), 'The native Codex question did not open');
    assert.ok(card.payload.data.questions[0].title.includes(confirmation.question));
    assert.deepEqual(card.payload.data.questions[0].options, ['Discuss', 'Approve', 'Decline']);
    if (process.env.BB_REVIEW_PLAYWRIGHT && process.env.BB_REVIEW_CHROME && process.env.BB_REVIEW_ARTIFACTS) {
      const { chromium } = await import(process.env.BB_REVIEW_PLAYWRIGHT);
      browser = await chromium.launch({ headless: true, executablePath: process.env.BB_REVIEW_CHROME, args: ['--no-sandbox'] });
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.goto(url + '/threads/' + parent);
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 900 });
        try { await page.getByRole('button', { name: /^Decline\b/ }).waitFor({ timeout: 20000 }); }
        catch (error) {
          console.log((await page.locator('body').innerText()).slice(-4000));
          await page.screenshot({ path: join(process.env.BB_REVIEW_ARTIFACTS, 'inbox-zero-coaching-diagnostic.png') });
          throw error;
        }
        assert.ok(await page.getByRole('button', { name: /^Discuss\b/ }).isVisible());
        await page.keyboard.press('Tab');
        await page.screenshot({ path: join(process.env.BB_REVIEW_ARTIFACTS, 'inbox-zero-coaching-' + width + '.png') });
      }
      await page.close();
    }
    await cli('thread', 'interactions', 'respond', card.id, parent, '--value',
      JSON.stringify({ answers: { 'question-1': { selected: ['option-3'] } } }), '--json');
    await until(async () => (await call('coach', { parent, action: 'settle' })).improvements[0].decision === 'declined',
      'The real native answer did not settle the exact proposal');
    console.log('Stock BB native Codex question and owner decline verified.');
    const accepted = await call('coach', { parent, action: 'propose', proposal: {
      ...draft, key: 'check-sent-first', title: 'Check Sent mail before proposing a reply',
      change: { kind: 'lookup', source: 'Sent mail', before: 'proposing a reply' },
    } });
    const positive = (await call('coach', { parent, action: 'present', id: accepted.id })).confirmation;
    await call('askNative', { parent, confirmation: positive });
    const positiveCard = await until(async () => (await interactions())?.find(item => item.status === 'pending' &&
      item.payload.data.questions[0].title === positive.question), 'The positive native question did not open');
    const reply = JSON.stringify({ answers: { 'question-1': { selected: ['option-2'] } } });
    await cli('thread', 'interactions', 'respond', positiveCard.id, parent, '--value', reply, '--json');
    const handedOff = await until(async () => {
      const settled = await call('coach', { parent, action: 'settle' });
      const result = settled.improvements.find(item => item.id === accepted.id);
      assert.notEqual(result.state, 'launch_blocked', JSON.stringify(result));
      return result.worker && result;
    }, 'The approved synthetic worker did not start');
    const workerId = handedOff.worker.replace('@thread:', '');
    const shown = await until(async () => {
      const value = JSON.parse(await cli('thread', 'show', workerId, '--json'));
      return value.environment?.status === 'ready' && value;
    }, 'The disposable worker did not get its worktree');
    assert.equal(shown.thread.projectId, projectId);
    assert.equal(shown.thread.parentThreadId, parent);
    assert.equal(shown.thread.visibility, 'visible');
    assert.equal(shown.environment.environmentProviderId, 'git-worktree');
    assert.equal(shown.environment.isWorktree, true);
    assert.equal(await git(shown.environment.path, 'rev-parse', '--path-format=absolute', '--git-common-dir'), join(checkout, '.git'));
    assert.equal(await git(shown.environment.path, 'rev-parse', 'HEAD'), await git(checkout, 'rev-parse', 'HEAD'));
    await cli('thread', 'interactions', 'respond', positiveCard.id, parent, '--value', reply, '--json').then(
      () => assert.fail('BB accepted a resolved native question again'), () => undefined);
    await cli('thread', 'tell', parent, positive.approve, '--json');
    assert.equal((await call('coach', { parent, action: 'settle' })).improvements.find(item => item.id === accepted.id).worker, handedOff.worker);
    const list = JSON.parse(await cli('thread', 'list', '--project', projectId, '--json'));
    const threads = Array.isArray(list) ? list : list.threads;
    assert.equal(threads.filter(thread => thread.parentThreadId === parent).length, 1);
    console.log('Stock BB native approval created one visible cross-project Git worktree with fake Sol. Replay did not create another child.');
  } finally {
    await browser?.close();
    for (const child of processes) child.kill();
    await Promise.all(processes.map(child => child.exitCode !== null || child.signalCode ? undefined :
      new Promise(resolve => child.once('exit', resolve))));
    if (!process.env.BB_REVIEW_KEEP) await rm(root, { recursive: true, force: true });
    else console.log('Disposable fixture directory: ' + root);
  }
}

if (process.argv.includes('--fake-codex')) await codex();
else await stock();
