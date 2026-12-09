// Stock BB, exact Plan 033 source and a generated file-backed vault peer.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { access, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';

const app = process.env.BB_REVIEW_APP_ROOT;
assert.ok(app, 'Set BB_REVIEW_APP_ROOT to stock BB.');
const port = Number(process.env.BB_REVIEW_PORT ?? 43135);
const base = 'http://127.0.0.1:' + port;
for (const reserved of [port, port + 1]) {
  await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject).listen(reserved, '127.0.0.1', () => server.close(resolve));
  });
}
const gtd = fileURLToPath(new URL('../', import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'gtd-035-stock-'));
const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? await mkdtemp(join(tmpdir(), 'gtd-035-evidence-'));
await mkdir(artifacts, { recursive: true });
const generated = join(root, 'provider');
const vault = join(generated, 'vault');
const legacy = join(root, 'code/plugins/gtd');
const priorBuild = '7017903189242bd1dd03a36f404abadfc7096a72';
const source = 'generated';
const title = 'Paint the bench';
const path = 'Projects/Active/' + title + '.md';
const donePath = 'Projects/Done/' + title + '.md';
const id = 'project-7502585e-65a4-4cf6-93d0-61af616d9336';
const legacyTarget = { kind: 'project', source, id: path };
const target = { kind: 'project', source, id };
const stableRef = { source, id };
const workshop = 'Areas/Workshop.md';
const importedDate = '2000-01-01';
const localLifecycle = process.env.BB_REVIEW_MODE === 'local-lifecycle';
const url = (id) => base + '/plugins/gtd/projects/' + Buffer.from(JSON.stringify([source, id])).toString('base64url');
const hash = text => createHash('sha256').update(text).digest('hex');
const exec = promisify(execFile);
const env = { PATH: process.env.PATH, HOME: join(root, 'home'), BB_DATA_DIR: join(root, 'before'),
  XDG_CACHE_HOME: join(root, 'home/cache'), XDG_CONFIG_HOME: join(root, 'home/config'), NODE_ENV: 'production',
  BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1', BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
const database = () => join(env.BB_DATA_DIR, 'plugins/gtd/data.db');
const cli = async (...args) => (await exec(process.execPath, [join(app, 'host-daemon/dist/bb'), ...args],
  { env, cwd: root, timeout: 120_000, maxBuffer: 1_000_000 })).stdout;
const command = async (...args) => {
  try { return JSON.parse(await cli(...args)); }
  catch (error) {
    if (error.stdout?.trim()) return JSON.parse(error.stdout);
    throw error;
  }
};
const rpc = async (plugin, method, input = null) => {
  const file = join(root, 'rpc-' + randomUUID() + '.json');
  await writeFile(file, JSON.stringify(input));
  const result = await command('plugin', 'rpc', 'call', plugin, method, '--input-file', file, '--json');
  return result && Object.hasOwn(result, 'result') ? result.result : result;
};
const present = file => access(file).then(() => true, () => false);
async function until(read, accept = Boolean, duration = 30_000) {
  const deadline = performance.now() + duration;
  let value;
  do {
    try { value = await read(); if (accept(value)) return value; }
    catch (error) { value = error; }
    await setTimeout(180);
  } while (performance.now() < deadline);
  throw new Error('Rehearsal timed out: ' + (value instanceof Error ? value.message : JSON.stringify(value)));
}
const processes = new Map();
function start(kind, entry, ...args) {
  const log = openSync(join(artifacts, kind + '.log'), 'a', 0o600);
  const process = spawn(processExec, [join(app, entry), ...args], { env, cwd: root, stdio: ['ignore', log, log] });
  closeSync(log);
  processes.set(kind, { process, finished: once(process, 'close') });
}
const processExec = process.execPath;
async function stop(kind) {
  const row = processes.get(kind);
  if (!row) return;
  if (row.process.exitCode === null) row.process.kill('SIGTERM');
  await row.finished;
  processes.delete(kind);
}
async function startServer() {
  start('server', 'server/dist/index.js');
  await until(() => processes.get('server').process.exitCode === null && fetch(base).then(result => result.ok));
}
async function startDaemon() {
  start('daemon', 'dist/bb-app.js', 'host-daemon', 'join', '--server-url', base);
  await until(async () => (await command('machine', 'list', '--json')).some(host => host.status === 'connected'));
}
async function fixture(id, code) {
  const dir = id === 'obsidian' ? generated : join(root, id);
  await mkdir(dir, { recursive: true });
  await symlink(join(gtd, 'node_modules'), join(dir, 'node_modules'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'bb-plugin-' + id, version: '0.0.1',
    type: 'module', engines: { node: '>=22', bb: '>=0.50', bbPluginSdk: '>=0.6.157 <1' },
    bb: { name: 'Generated ' + id, description: 'Generated test peer.', branding: { icon: 'FileText' }, server: './server.mjs' } }));
  await writeFile(join(dir, 'server.mjs'), code);
  await cli('plugin', 'install', dir, '--yes', '--json');
}
async function agent(name, args, errorPattern) {
  const { personalProject } = await (await fetch(base + '/api/v1/sidebar-bootstrap')).json();
  const file = join(root, randomUUID() + '.result');
  const prompt = 'Run generated standalone rehearsal ' + Buffer.from(JSON.stringify({ name, args, file })).toString('base64url');
  const created = await command('thread', 'spawn', '--project', personalProject.id, '--new-environment', 'personal',
    '--provider', 'acp-standalone-review', '--title', 'Generated agent · ' + name, '--prompt', prompt, '--json');
  assert.ok(created.threadId ?? created.thread?.id ?? created.id, JSON.stringify(created));
  const outcome = await until(async () => present(file).then(async exists => exists && JSON.parse(await readFile(file, 'utf8'))));
  if (errorPattern) assert.match(outcome.error ?? '', errorPattern);
  else assert.equal(outcome.error, undefined, name + ': ' + outcome.error);
  return { value: outcome.result, threadId: created.threadId ?? created.thread?.id ?? created.id };
}
const projectList = () => rpc('gtd', 'listProjects', {});
const actions = () => rpc('gtd', 'readNoteActions', target);
const status = async () => (await projectList()).projects.find(project => project.id === id)?.status;
const sync = () => command('gtd', 'standalone', 'sync');
const inbox = (method, input) => rpc('inbox-zero', 'forward', { method, input });
const fileText = path => readFile(join(vault, path), 'utf8');
const pathExists = path => present(join(vault, path));
const reviewed = (...args) => command('gtd', 'standalone', 'import', ...args);
const statusFromAgent = status => agent('gtd_change_project', { ...stableRef, status, requestId: randomUUID() });
const checkMove = (planId, options = {}, errorPattern) => agent('gtd_check_project_change', { planId, ...options }, errorPattern);
const moveEvidence = (planId, from = path, destination = donePath) => ({ operationId: planId, vaultId: source,
  path: from, destination, physical: 'moved_locally_pending_sync', outcome: 'moved_supported_links_updated' });
const receiptMismatch = /receipt does not match this project plan/i;
async function explicitMove(from = path, to = donePath) {
  const operationId = randomUUID();
  const folderOperationId = randomUUID();
  await rpc('obsidian', 'manualMove', { vaultId: source, path: from, destination: to, operationId, kind: 'note',
    expectedHash: hash(await fileText(from)) });
  await rpc('obsidian', 'manualMove', { vaultId: source, path: from.slice(0, -3), destination: to.slice(0, -3),
    operationId: folderOperationId, kind: 'folder' });
  return { ...stableRef, operationId, folderOperationId };
}
const acceptMove = input => agent('gtd_accept_obsidian_project_move', input);

async function verifyPublishedCatalog(browser, projectId) {
  // Reopen an actual catalog imported by the published 035 build. Its note
  // hash alone cannot recover a defer-until value when the vault is absent.
  await stop('daemon');
  await stop('server');
  await rm(vault, { recursive: true });
  await cp(join(root, 'original-vault'), vault, { recursive: true });
  await cp(join(root, 'before'), join(root, '035-catalog'), { recursive: true });
  env.BB_DATA_DIR = join(root, '035-catalog');
  env.PA_GTD_STANDALONE_REHEARSAL = '1';
  const published035 = '902da43';
  const publishedArchive = (await exec('git', ['archive', published035, 'plugins/gtd'],
    { cwd: resolve(gtd, '../..'), encoding: 'buffer', maxBuffer: 16_000_000 })).stdout;
  await writeFile(join(root, '035.tar'), publishedArchive);
  await exec('tar', ['-xf', join(root, '035.tar'), '-C', join(root, 'code')]);
  await cli('plugin', 'build', legacy);
  await startServer();
  await until(projectList, value => Array.isArray(value.projects));
  const review035 = await reviewed();
  assert.equal(review035.state, 'reviewed');
  assert.equal((await reviewed('--revision', review035.revision)).state, 'imported');
  const oldDeferred = (await projectList()).projects.find(project => project.id === projectId);
  assert.equal(oldDeferred.status, 'deferred');
  assert.equal(oldDeferred.deferUntil, undefined);
  await cli('plugin', 'remove', 'obsidian', '--json');
  await cli('plugin', 'config', 'gtd', 'set', 'automaticReactivation', 'true');
  await stop('server');
  delete env.PA_GTD_STANDALONE_REHEARSAL;
  await cp(gtd, legacy, { recursive: true, filter: src => !['node_modules', 'dist'].includes(src.split('/').at(-1)) });
  await cli('plugin', 'build', legacy);
  await startServer();
  const reopened = await until(projectList, value => Array.isArray(value.projects));
  assert.ok(!(await command('plugin', 'list', '--json')).plugins.some(plugin => plugin.id === 'obsidian'));
  assert.deepEqual(reopened.projects.find(project => project.id === projectId), oldDeferred);
  assert.equal((await rpc('gtd', 'browseActions')).actions.some(action => action.id === oldDeferred.id), false);
  const unknownPage = await browser.newPage({ viewport: { width: 390, height: 880 } });
  await unknownPage.goto(url(oldDeferred.id));
  await unknownPage.getByText('Deferral date unknown', { exact: true }).waitFor();
  await unknownPage.screenshot({ path: join(artifacts, 'local-unknown-date-390.png') });
  await unknownPage.close();
}
async function report(evidence) {
  await writeFile(join(artifacts, 'verified.json'), JSON.stringify(evidence, null, 2) + '\n');
  console.log(JSON.stringify(evidence));
  console.log('Evidence: ' + artifacts);
}

let browser;
rehearsal: try {
  await mkdir(join(root, 'home'));
  await Promise.all(['Projects/Active/' + title, 'Projects/Done', 'Projects/Someday', 'Projects/Deferred', 'Areas']
    .map(folder => mkdir(join(vault, folder), { recursive: true })));
  await writeFile(join(vault, path), `---\nid: ${id}\n---\n\n## TODO\n\n- [ ] Sand the wood\n\n## Notes\n\nKeep this.\n`);
  await writeFile(join(vault, path.slice(0, -3), 'Supplies.md'), '# Supplies\n');
  await writeFile(join(vault, workshop), '# Workshop\n');
  for (const [folder, title] of [['Deferred', 'Order stain'], ['Someday', 'Make a side table'], ['Done', 'Polish the seat']]) {
    const date = folder === 'Deferred' ? `defer-until: ${importedDate}\n` : '';
    await writeFile(join(vault, 'Projects', folder, title + '.md'), `---\nid: project-${randomUUID()}\n${date}---\n\n## TODO\n\n- [ ] Generated task\n`);
  }
  await mkdir(join(root, 'code'));
  const archive = (await exec('git', ['archive', priorBuild, 'plugins/gtd', 'shared'],
    { cwd: resolve(gtd, '../..'), encoding: 'buffer', maxBuffer: 16_000_000 })).stdout;
  await writeFile(join(root, 'prior.tar'), archive);
  await exec('tar', ['-xf', join(root, 'prior.tar'), '-C', join(root, 'code')]);
  await symlink(join(gtd, 'node_modules'), join(legacy, 'node_modules'));
  await startServer();
  await fixture('obsidian', await readFile(new URL('./standalone-provider.mjs', import.meta.url), 'utf8'));
  await fixture('inbox-zero', `
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
export default bb => bb.rpc.register(defineRpcContract({ forward: { input: z.unknown(), output: z.unknown() } }), {
  forward({ method, input }, context) {
    if (!['addAction', 'changeAction', 'mutationOutcome', 'mutationCommitState', 'inboxZeroPreviewStatus',
      'inboxZeroPrepareStatus', 'inboxZeroApplyStatus', 'inboxZeroCheckStatus'].includes(method)) throw new Error('Unexpected rehearsal RPC');
    return bb.sdk.plugins.callRpc({ pluginId: 'gtd', method, input, signal: context.experimental_signal, outputSchema: z.unknown() });
  },
});`);
  await cli('plugin', 'install', legacy, '--yes', '--json');
  await cli('plugin', 'config', 'gtd', 'set', 'vaultId', source);
  const preview = await command('gtd', 'ownership', 'preview', '--project', path);
  assert.equal(preview.state, 'reviewed', JSON.stringify(preview));
  const oldOwner = await command('gtd', 'ownership', 'activate', '--project', path, '--revision', preview.reviewRevision);
  assert.equal(oldOwner.state, 'owned', JSON.stringify(oldOwner));
  const historic = { requestId: randomUUID(), target: legacyTarget, text: 'Check the brush' };
  assert.equal(await inbox('addAction', historic), 'accepted');
  await until(() => inbox('mutationOutcome', { requestId: historic.requestId }), result => result === 'applied');
  await cli('plugin', 'config', 'provider-acp', 'set', 'customAgents', JSON.stringify([{
    id: 'standalone-review', displayName: 'Generated standalone review', command: process.execPath,
    args: [fileURLToPath(new URL('./standalone-review-agent.mjs', import.meta.url))],
  }]));
  await cli('settings', 'general', 'onboardingCompletedAt', new Date().toISOString());
  await startDaemon();
  const linked = await agent('gtd_link_thread', { project: { source, id: path } });
  const prepareStatus = async (id, status) => {
    const plan = await inbox('inboxZeroPrepareStatus', { source, id, status, expectedHash: hash(await fileText(id)) });
    assert.equal(plan.state, 'prepared', JSON.stringify(plan));
    return plan.planId;
  };
  const historicalPlan = await prepareStatus(path, 'done');
  assert.equal((await inbox('inboxZeroApplyStatus', { planId: historicalPlan })).state, 'links_verified');
  const historicalReopen = await prepareStatus(donePath, 'active');
  assert.equal((await inbox('inboxZeroApplyStatus', { planId: historicalReopen })).state, 'links_verified');
  const neverApplied = await prepareStatus(path, 'done');
  const originalInventory = await projectList();
  const originalTasks = await rpc('gtd', 'readNoteActions', legacyTarget);
  await stop('daemon');
  await stop('server');
  await cp(vault, join(root, 'original-vault'), { recursive: true });
  const oldDb = new Database(database(), { readonly: true });
  const oldIds = oldDb.prepare('SELECT id FROM gtd_production_action_rows WHERE owner_id = ? AND present = 1 ORDER BY id')
    .pluck().all(oldOwner.generation);
  oldDb.close();
  await cp(env.BB_DATA_DIR, join(root, 'upgraded'), { recursive: true });
  env.BB_DATA_DIR = join(root, 'upgraded');
  env.PA_GTD_STANDALONE_REHEARSAL = '1';
  await cp(gtd, legacy, { recursive: true, filter: src => !['node_modules', 'dist'].includes(src.split('/').at(-1)) });
  await cli('plugin', 'build', legacy);
  await startServer();
  const unchanged = await until(projectList, value => Array.isArray(value.projects));
  assert.deepEqual(unchanged.projects, originalInventory.projects, 'Upgrade keeps legacy authority before import');
  const review = await reviewed();
  assert.equal(review.state, 'reviewed', JSON.stringify(review));
  assert.equal(review.projects, 4);
  assert.equal((await reviewed('--revision', '0'.repeat(64))).state, 'held');
  assert.equal((await reviewed('--revision', review.revision)).state, 'imported');
  assert.equal((await reviewed('--revision', review.revision)).state, 'imported');
  const imported = await actions();
  assert.deepEqual(imported.actions.map(({ id, ...rest }) => rest), originalTasks.actions);
  assert.deepEqual(imported.actions.map(action => action.id).sort(), oldIds);
  const importedInventory = await projectList();
  assert.deepEqual(importedInventory.projects.map(({ title, status }) => [title, status]),
    originalInventory.projects.map(({ title, status }) => [title, status]));
  const importedDeferred = importedInventory.projects.find(project => project.title === 'Order stain');
  assert.equal(importedDeferred.deferUntil, importedDate);
  const liveOnlyArea = 'Areas/Finishing.md';
  if (localLifecycle) {
    await rename(join(vault, workshop), join(vault, liveOnlyArea));
    assert.deepEqual((await rpc('gtd', 'listAreas', {})).areas.map(area => area.id), [liveOnlyArea]);
    assert.equal((await rpc('gtd', 'createProject', { source, areaId: workshop, name: 'Stale Area', operationId: randomUUID() })).state, 'blocked');
    assert.equal((await rpc('gtd', 'createProject', { source, areaId: liveOnlyArea, name: 'Check Area ventilation', operationId: randomUUID() })).state, 'created');
    await rename(join(vault, liveOnlyArea), join(vault, workshop));
  }
  assert.equal(await inbox('mutationOutcome', { requestId: historic.requestId }), 'applied');
  assert.deepEqual(await rpc('gtd', 'readThreadLinks', { threadIds: [linked.threadId] }),
    { [linked.threadId]: { project: stableRef } });

  const fenced = await inbox('inboxZeroApplyStatus', { planId: neverApplied });
  assert.equal(fenced.ok, false, JSON.stringify(fenced));
  assert.equal(await pathExists(path), true);
  assert.equal(await pathExists(donePath), false);
  assert.equal(await rpc('obsidian', 'moveReceipt', { vaultId: source, operationId: neverApplied }), null);
  await cli('plugin', 'remove', 'obsidian', '--json');
  await stop('server');
  delete env.PA_GTD_STANDALONE_REHEARSAL;
  await startServer();
  await startDaemon();
  assert.ok(!(await command('plugin', 'list', '--json')).plugins.some(plugin => plugin.id === 'obsidian'));
  if (localLifecycle)
    assert.equal((await rpc('gtd', 'createProject', { source, name: title, operationId: randomUUID() })).state, 'exists');
  assert.deepEqual(await inbox('inboxZeroCheckStatus', { planId: historicalPlan }), { state: 'links_verified', destination: donePath });
  const historicalCheck = (await agent('gtd_check_project_change', { planId: historicalPlan, finishLinks: true })).value;
  assert.equal(historicalCheck.state, 'links_verified');
  assert.equal(historicalCheck.operationId, historicalPlan);
  assert.equal(historicalCheck.destination, donePath);
  assert.equal(await status(), 'active');

  assert.ok((await agent('gtd_list_projects', { status: 'active' })).value.projects.some(project => project.id === id));
  const legacyLink = await agent('gtd_resolve_detail_link', legacyTarget);
  assert.equal(base + legacyLink.value.href, url(id));
  assert.equal((await agent('gtd_browse_actions', {})).value.actions[0].actionId, imported.actions[0].id);
  assert.equal((await agent('gtd_add_action', { ...target, text: 'Buy masking tape' })).value.outcome, 'saved_in_gtd');
  const edits = (await agent('gtd_list_actions', target)).value;
  const tape = edits.actions.find(action => action.text === 'Buy masking tape');
  assert.equal((await agent('gtd_edit_action', { ...target, line: tape.line, version: edits.version, status: 'done' })).value.outcome, 'saved_in_gtd');
  const marked = await statusFromAgent('done');
  assert.equal(marked.value.state, 'committed');
  const reopened = await statusFromAgent('active');
  assert.equal(reopened.value.state, 'committed');
  assert.equal((await agent('gtd_check_project_change', { planId: marked.value.requestId })).value.currentStatus, 'active');

  browser = await chromium.launch({ executablePath: process.env.BB_REVIEW_CHROME, headless: true });
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 880 }, hasTouch: width === 390 });
    page.setDefaultTimeout(18_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(url(path));
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
      await page.getByText('Sand the wood', { exact: true }).waitFor();
      const draft = 'Check the finish ' + width;
      const revised = 'Check the finish in daylight ' + width;
      await page.getByRole('button', { name: 'Add action', exact: true }).press('Enter');
      await page.getByRole('textbox', { name: 'Action', exact: true }).fill(draft);
      await page.getByRole('button', { name: 'Add', exact: true }).press('Enter');
      await until(actions, value => value.actions?.some(action => action.text === draft));
      await page.getByLabel('Options for action ' + draft, { exact: true }).press('Enter');
      await page.getByRole('button', { name: 'Edit…', exact: true }).press('Enter');
      await page.getByRole('textbox', { name: 'Edit action', exact: true }).fill(revised);
      await page.getByRole('button', { name: 'Save', exact: true }).press('Enter');
      await until(actions, value => value.actions?.some(action => action.text === revised));
      const checkbox = page.getByRole('checkbox', { name: revised });
      await checkbox.press('Space');
      await until(actions, value => value.actions?.find(action => action.text === revised)?.status === 'in_progress');
      await checkbox.press('Space');
      assert.equal((await until(actions, value => value.actions?.find(action => action.text === revised)?.status === 'done'))
        .actions.find(action => action.text === revised).text, revised);
      const menu = page.getByLabel('Actions for project ' + title, { exact: true });
      await menu.press('Enter');
      await page.getByRole('button', { name: 'Mark as done', exact: true }).press('Enter');
      const confirmation = page.getByRole('dialog', { name: 'Mark as done' });
      await confirmation.getByRole('button', { name: 'Mark as done' }).press('Enter');
      await until(status, value => value === 'done');
      await page.getByText('Project marked Done in GTD.').waitFor();
      await page.screenshot({ path: join(artifacts, 'done-' + width + '.png') });
      await menu.press('Enter');
      await page.getByRole('button', { name: 'Reopen project', exact: true }).press('Enter');
      await page.getByRole('dialog', { name: 'Reopen project' }).getByRole('button', { name: 'Reopen project' }).press('Enter');
      await until(status, value => value === 'active');
      await page.getByText('Project reopened in GTD.').waitFor();
      await page.goto(base + '/plugins/gtd/actions');
      await page.getByText('Check the brush', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, 'next-actions-' + width + '.png') });

      if (localLifecycle) {
        const unassigned = base + '/plugins/gtd/areas/unassigned';
        const projectName = 'Paint the porch seat ' + width;
        const revisedName = projectName + ' / finish';
        await page.goto(base + '/plugins/gtd/areas');
        await page.getByRole('link', { name: 'Unassigned area', exact: true }).click();
        await page.waitForURL(unassigned);
        const add = page.getByRole('button', { name: 'Add project', exact: true });
        await add.press('Enter');
        const projectNameInput = page.getByRole('textbox', { name: 'Project name' });
        assert.equal(await projectNameInput.evaluate(element => element.matches(':focus')), true);
        await projectNameInput.fill(title);
        await page.getByRole('button', { name: 'Create project', exact: true }).press('Enter');
        await page.getByRole('alert').filter({ hasText: 'This name is already in use' }).waitFor();
        await page.screenshot({ path: join(artifacts, 'local-create-error-' + width + '.png') });
        await projectNameInput.fill(projectName);
        await page.getByRole('button', { name: 'Create project', exact: true }).press('Enter');
        await page.getByText('Project created in GTD.', { exact: true }).waitFor();
        await page.getByRole('link', { name: projectName, exact: true }).click();
        const projectUrl = page.url();
        await page.getByRole('heading', { name: projectName, exact: true }).waitFor();
        await page.getByLabel('Actions for project ' + projectName, { exact: true }).press('Enter');
        await page.getByRole('button', { name: 'Rename…', exact: true }).press('Enter');
        await page.getByRole('textbox', { name: 'Project name' }).fill(revisedName);
        await page.getByRole('button', { name: 'Rename', exact: true }).press('Enter');
        await page.getByRole('heading', { name: revisedName, exact: true }).waitFor();
        assert.equal(page.url(), projectUrl);
        await page.getByRole('button', { name: 'Add action', exact: true }).press('Enter');
        await page.getByRole('textbox', { name: 'Action', exact: true }).fill('Apply a test finish ' + width);
        await page.getByRole('button', { name: 'Add', exact: true }).press('Enter');
        await page.getByText('Apply a test finish ' + width, { exact: true }).waitFor();
        await page.screenshot({ path: join(artifacts, 'local-rename-and-task-' + width + '.png') });
      }
      assert.deepEqual(errors, []);
    } catch (error) {
      await page.screenshot({ path: join(artifacts, 'ui-failed-' + width + '.png'), timeout: 3_000 }).catch(() => {});
      await writeFile(join(artifacts, 'ui-failed-' + width + '.txt'), await page.locator('body').innerText().catch(() => ''));
      throw error;
    } finally { await page.close(); }
  }
  const beforeRestart = await actions();
  await stop('daemon');
  await stop('server');
  await startServer();
  await startDaemon();
  if (localLifecycle) {
    const areaCreate = { source, id: workshop, name: 'Paint the bench stand' };
    assert.deepEqual((await agent('gtd_list_areas', {})).value.areas.map(area => area.id).sort(), [liveOnlyArea, workshop].sort());
    const localCreated = (await agent('gtd_create_project_in_area', areaCreate)).value;
    assert.equal(localCreated.state, 'created');
    const localRef = { source, id: localCreated.id };
    const localTarget = { ...localRef, kind: 'project' };
    const exactCreation = { ...areaCreate, operationId: localCreated.operationId };
    assert.deepEqual((await agent('gtd_create_project_in_area', exactCreation)).value, localCreated);
    assert.equal((await agent('gtd_create_project', { source, name: 'Choose a brush / outdoor use' })).value.state, 'created');
    assert.equal((await agent('gtd_add_action', { ...localTarget, text: 'Sand the stand' })).value.outcome, 'saved_in_gtd');
    assert.equal(await inbox('addAction', { requestId: randomUUID(), target: localTarget, text: 'Requires a saved note' }), 'rejected');
    const localTasks = await rpc('gtd', 'readNoteActions', localTarget);
    const localLinked = await agent('gtd_link_thread', { project: localRef });
    const renameLocal = { ...localRef, name: 'Paint the bench stand / final coat', requestId: randomUUID() };
    const renamed = (await agent('gtd_change_project', renameLocal)).value;
    assert.equal(renamed.id, localRef.id);
    assert.equal(renamed.projection, 'not_attempted');
    const listLocal = async () => (await projectList()).projects.find(project => project.id === localRef.id);
    assert.equal((await listLocal()).areaId, workshop);
    assert.deepEqual(await rpc('gtd', 'readNoteActions', localTarget), localTasks);
    assert.deepEqual(await rpc('gtd', 'readThreadLinks', { threadIds: [localLinked.threadId] }), { [localLinked.threadId]: { project: localRef } });
    const hasNext = async () => (await rpc('gtd', 'browseActions')).actions.some(action => action.id === localRef.id && action.next);
    assert.equal(await hasNext(), true);
    const deferLocal = { ...localRef, deferUntil: importedDate, requestId: randomUUID() };
    const deferred = (await agent('gtd_defer_project', deferLocal)).value;
    assert.equal(deferred.state, 'deferred');
    assert.equal(deferred.projection, 'not_attempted');
    assert.equal((await listLocal()).deferUntil, importedDate);
    assert.equal(await hasNext(), false);
    assert.deepEqual(await rpc('gtd', 'readNextAction', localRef), { text: null });
    const deferredPage = await browser.newPage({ viewport: { width: 390, height: 880 }, hasTouch: true });
    await deferredPage.goto(url(localRef.id));
    await deferredPage.locator(`time[datetime="${importedDate}"]`).waitFor();
    await deferredPage.screenshot({ path: join(artifacts, 'local-deferred-390.png') });
    await deferredPage.close();

    await stop('daemon');
    await stop('server');
    await startServer();
    await startDaemon();
    assert.equal((await listLocal()).status, 'deferred', 'The setting is disabled by default');
    assert.equal(await hasNext(), false);
    await cli('plugin', 'config', 'gtd', 'set', 'automaticReactivation', 'true');
    await stop('daemon');
    await stop('server');
    await startServer();
    await startDaemon();
    await until(listLocal, value => value?.status === 'active');
    assert.equal((await listLocal()).deferUntil, null);
    assert.equal((await projectList()).projects.find(project => project.id === importedDeferred.id).status, 'active');
    assert.equal(await hasNext(), true);
    assert.deepEqual(await rpc('gtd', 'readNoteActions', localTarget), localTasks);
    assert.deepEqual((await agent('gtd_create_project_in_area', exactCreation)).value, localCreated);
    assert.deepEqual((await agent('gtd_change_project', renameLocal)).value, renamed);
    assert.deepEqual((await agent('gtd_defer_project', deferLocal)).value, deferred);
    assert.equal((await listLocal()).status, 'active');
    await cli('plugin', 'config', 'gtd', 'set', 'automaticReactivation', 'false');
  }
  assert.deepEqual(await actions(), beforeRestart);
  assert.equal(await status(), 'active');
  assert.equal(await inbox('mutationOutcome', { requestId: historic.requestId }), 'applied');
  assert.equal(await pathExists(path), true);

  const evidence = { stockBB: (await cli('--version')).trim(), upgradedFrom: priorBuild, generatedProjects: 4,
    taskIds: oldIds, projectId: id, oldBookmark: 'resolved', threadAssociation: 'preserved', historicalStatusReceipt: historicalPlan,
    widths: [1280, 390], renderedTaskControls: ['add', 'edit', 'in progress', 'complete'], standaloneRestart: 'verified' };
  if (localLifecycle) {
    assert.match(await fileText('Projects/Deferred/Order stain.md'), /defer-until: 2000-01-01/);
    await verifyPublishedCatalog(browser, importedDeferred.id);
    await report({ ...evidence, localLifecycle: 'rendered and agent routes with Obsidian absent, stable IDs and restart',
      priorCatalog: '035 Deferred without date held across offline restart', verifiedImportDate: importedDate });
    break rehearsal;
  }

  await cli('plugin', 'install', generated, '--yes', '--json');
  await sync();
  assert.match(await fileText(path), /- \[x\] Buy masking tape/);
  await writeFile(join(generated, 'hold-note-receipt'), '');
  const first = await statusFromAgent('done');
  assert.equal(first.value.state, 'committed');
  const pending = await sync();
  assert.equal(pending.deliveries[0].state, 'needs_attention');
  assert.ok(pending.deliveries[0].planId);
  assert.equal(await pathExists(donePath), true, 'The physical note moved before the support folder');
  assert.equal(await pathExists(path.slice(0, -3)), true);
  assert.equal(await status(), 'done');
  const reverse = await statusFromAgent('active');
  assert.equal(reverse.value.state, 'committed');
  assert.equal(await status(), 'active');
  assert.deepEqual(await actions(), beforeRestart);
  await stop('daemon');
  await stop('server');
  await rm(join(generated, 'hold-note-receipt'));
  await startServer();
  await startDaemon();
  await sync();
  assert.equal(await pathExists(donePath.slice(0, -3)), true, 'Restart completed the original companion step');
  assert.equal(await status(), 'active', 'Late Done receipt left the committed Active status alone');
  await sync();
  assert.equal(await pathExists(path), true);
  assert.equal(await pathExists(path.slice(0, -3) + '/Supplies.md'), true);
  assert.equal(await pathExists(donePath), false);
  assert.deepEqual((await actions()).actions, beforeRestart.actions);
  const deliveredPlan = pending.deliveries[0].planId;
  const deliveredReceipt = moveEvidence(deliveredPlan);
  assert.equal((await checkMove(deliveredPlan, { receipt: deliveredReceipt })).value.state, 'links_verified');
  for (const mismatch of [{ operationId: randomUUID() }, { vaultId: 'other' }, { path: donePath }, { destination: path }])
    await checkMove(deliveredPlan, { receipt: { ...deliveredReceipt, ...mismatch } }, receiptMismatch);
  await checkMove(first.value.requestId, { receipt: deliveredReceipt }, receiptMismatch);
  assert.equal(await status(), 'active');

  await writeFile(join(generated, 'refuse-note'), '');
  await statusFromAgent('done');
  const refused = (await sync()).deliveries[0];
  const countReceipts = () => readdir(join(generated, 'receipts')).then(files => files.length);
  const receiptCount = await countReceipts();
  assert.ok(refused.planId);
  assert.equal(refused.state, 'needs_attention');
  assert.equal((await checkMove(refused.planId)).value.moveOutcome, 'not_moved');
  await checkMove(refused.planId, { receipt: moveEvidence(refused.planId), finishLinks: true }, receiptMismatch);
  for (let i = 0; i < 3; i++) assert.deepEqual((await sync()).deliveries, [refused]);
  assert.equal(await countReceipts(), receiptCount);
  await rm(join(generated, 'refuse-note'));
  assert.equal((await checkMove(refused.planId, { finishLinks: true })).value.moveOutcome, 'not_moved');
  assert.equal(await pathExists(donePath), true);
  assert.equal(await countReceipts(), receiptCount + 2);
  await statusFromAgent('active');
  await sync();

  const adoption = await explicitMove();
  await writeFile(join(vault, path), await fileText(donePath));
  assert.equal((await acceptMove(adoption)).value.state, 'needs_attention');
  assert.equal(await status(), 'active');
  await rm(join(vault, path));
  assert.equal((await acceptMove(adoption)).value.state, 'committed');
  assert.equal(await status(), 'done');
  assert.equal((await acceptMove(adoption)).value.state, 'already_recorded');
  assert.equal((await statusFromAgent('active')).value.state, 'committed');
  assert.deepEqual(await sync(), { deliveries: [] });
  assert.equal(await pathExists(path), true);
  assert.deepEqual(await rpc('gtd', 'readThreadLinks', { threadIds: [linked.threadId] }),
    { [linked.threadId]: { project: stableRef } });
  async function relocate(from, to) {
    await rename(join(vault, from), join(vault, to));
    await rename(join(vault, from.slice(0, -3)), join(vault, to.slice(0, -3)));
  }
  await relocate(path, donePath);
  const lookup = join(generated, 'origin-lookup.json');
  await writeFile(lookup, JSON.stringify({ [path]: adoption.operationId, [path.slice(0, -3)]: adoption.folderOperationId }));
  // The provider deliberately offers the old proof so this exercises the GTD
  // duplicate check even on a filesystem without a usable move witness.
  await sync();
  assert.equal(await status(), 'active');
  assert.deepEqual((await actions()).actions, beforeRestart.actions);
  await rm(lookup);
  await relocate(donePath, path);

  const competing = await explicitMove();
  const localEdit = (await agent('gtd_list_actions', target)).value;
  const brush = localEdit.actions.find(action => action.text === 'Check the brush');
  const revised = 'Check the clean brush';
  assert.equal((await agent('gtd_edit_action', { ...target, line: brush.line, version: localEdit.version, text: revised })).value.outcome, 'saved_in_gtd');
  assert.doesNotMatch(await fileText(donePath), new RegExp(revised));
  await statusFromAgent('done');
  assert.equal((await sync()).deliveries[0].planId, null, 'Missing source blocks dispatch before adoption');
  await statusFromAgent('active');
  const rebound = (await acceptMove(competing)).value;
  assert.equal(rebound.state, 'unchanged');
  assert.equal(rebound.status, 'active');
  assert.equal(await status(), 'active');
  assert.ok((await actions()).actions.some(action => action.id === brush.id && action.text === revised));
  assert.equal((await sync()).deliveries.length, 0);
  assert.equal(await pathExists(donePath), false);
  assert.match(await fileText(path), new RegExp(revised));

  const matching = await explicitMove();
  await statusFromAgent('done');
  await writeFile(lookup, JSON.stringify({ [path]: matching.operationId, [path.slice(0, -3)]: matching.folderOperationId }));
  assert.equal((await sync()).deliveries.length, 0);
  assert.equal(await pathExists(donePath), true);
  assert.equal(await status(), 'done');
  assert.equal((await acceptMove(matching)).value.state, 'already_recorded');
  await rm(lookup);

  const save = { requestId: randomUUID(), target, text: 'Send the updated plan' };
  await writeFile(join(generated, 'hold-save'), '');
  assert.equal(await inbox('addAction', save), 'accepted');
  await until(() => inbox('mutationCommitState', { requestId: save.requestId }), value => value === 'committed');
  assert.equal(await inbox('mutationOutcome', { requestId: save.requestId }), 'pending');
  assert.ok((await actions()).actions.some(action => action.text === save.text));
  assert.doesNotMatch(await fileText(donePath), /Send the updated plan/);
  await sync();
  const ownership = () => command('gtd', 'ownership', 'status', '--source', source, '--project', donePath);
  const gated = await until(ownership, row => !!row.pending?.saveOperationId);
  const blockedBySave = (await acceptMove(await explicitMove(donePath, path))).value;
  assert.deepEqual(blockedBySave, { state: 'needs_attention', reason: 'pending' });
  assert.equal(await status(), 'done');
  assert.equal((await ownership()).pending.saveOperationId, gated.pending.saveOperationId);
  await relocate(path, donePath);
  await rm(join(generated, 'hold-save'));
  await sync();
  await until(() => inbox('mutationOutcome', { requestId: save.requestId }), value => value === 'applied', 85_000);
  assert.equal((await fileText(donePath)).match(/Send the updated plan/g)?.length, 1);
  assert.equal(await inbox('addAction', save), 'accepted');
  assert.equal(await inbox('mutationOutcome', { requestId: save.requestId }), 'applied');
  const logs = await cli('plugin', 'logs', 'gtd', '--lines', '30');
  assert.match(logs, /GTD standalone stage=move_delivery outcome=held/);
  assert.doesNotMatch(logs, /synthetic private|Send the updated plan/);
  await report({
    ...evidence, receipt: pending.deliveries[0].planId, lateDoneReceipt: 'Active', manualStatus: 'Done once',
    moveRecovery: { staleNotification: 'ignored', competingStatus: 'Active with TODO edit', matchingStatus: 'delivery cleared',
      refusal: 'checked retry only', suppliedReceipt: 'exact plan and success required' }, saveGate: 'held rebind, then applied',
  });
} catch (error) {
  if (processes.has('server')) {
    await writeFile(join(artifacts, 'plugins.json'), await cli('plugin', 'list', '--json').catch(failure => failure.stdout ?? ''));
    await writeFile(join(artifacts, 'gtd.log'), await cli('plugin', 'logs', 'gtd', '--lines', '30').catch(failure => failure.stdout ?? ''));
  }
  console.error('Rehearsal diagnostics: ' + artifacts);
  throw error;
} finally {
  await browser?.close();
  await stop('daemon');
  await stop('server');
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
