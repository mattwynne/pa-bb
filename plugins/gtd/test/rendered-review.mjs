import { checkFlowStartup, renderedFlow, writeFlowNotes } from './rendered-flow.mjs';
import { importedCopy, installObsidianStandIn } from './obsidian-stand-in.mjs';
import { inStepView, renderedInStep } from './rendered-in-step.mjs';
import { bioSaved } from '../person-contract.ts';
import * as bioPeople from '../domain/people.ts';
import { doneWords } from '../domain/hold-words.ts';
// Actual disposable BB host + built GTD app; all account/thread writes are synthetic.
// Set BB_REVIEW_APP_ROOT to the installed bb-app package, BB_REVIEW_CHROME to Chrome.
// For panel-only reviews, BB_REVIEW_DIRECT=1 starts at the GTD deep link instead of the host rail.
import { chromium } from 'playwright';
import { makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, lstat, mkdtemp, mkdir, readFile, rename, symlink, unlink, writeFile, rm } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
const exec = promisify(execFile);
const bb = process.env.BB_REVIEW_APP_ROOT; assert.ok(bb);
const chrome = process.env.BB_REVIEW_CHROME; assert.ok(chrome);
const port = Number(process.env.BB_REVIEW_PORT ?? 42998);
for (const p of [port, port + 1]) await new Promise((ok, fail) => { const server = createServer(); server.once('error', fail); server.listen(p, '127.0.0.1', () => server.close(ok)); });
const root = await mkdtemp(join(tmpdir(), 'gtd-bb-review-'));
const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? await mkdtemp(join(tmpdir(), 'gtd-review-evidence-'));
await mkdir(join(root, 'home')); await mkdir(artifacts, { recursive: true });
const base = `http://127.0.0.1:${port}`;
const env = { PATH: process.env.PATH, HOME: join(root, 'home'), NODE_ENV: 'production', BB_DATA_DIR: join(root, 'data'), BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1', BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
const native = process.env.BB_REVIEW_MODE === 'native-refresh';
const flowPreview = process.env.BB_REVIEW_MODE?.split(',').includes('flow-history');
const peoplePreview = process.env.BB_REVIEW_MODE?.split(',').includes('person-avatar');
const avery = { source: 'one', id: 'People/Avery Chen.md' };
const averyReference = 'People/Avery Chen/Meeting notes.md';
const avatarBase64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const previewPhoto = color => {
  const bytes = Buffer.from(avatarBase64, 'base64');
  bytes[22] = 0;
  for (const offset of [13, 16]) Buffer.from(color).copy(bytes, offset);
  return bytes.toString('base64');
};
const exampleNote = '---\norganization: Example Robotics\n---\n\n# Avery Chen\n';
const vault = join(root, 'synthetic-vault');
if (native) {
  assert.ok(process.env.PA_OBSIDIAN_TEST_DESKTOP && process.env.PA_OBSIDIAN_TEST_CLI);
  env.PA_OBSIDIAN_DESKTOP = process.env.PA_OBSIDIAN_TEST_DESKTOP;
  env.PA_OBSIDIAN_CLI = process.env.PA_OBSIDIAN_TEST_CLI;
  env.PA_OBSIDIAN_DESKTOP_VAULT_ID = 'one';
}
const fd = openSync(join(root, 'server.log'), 'w', 0o600);
const server = spawn(process.execPath, [join(bb, 'server/dist/index.js')], { env, cwd: root, stdio: ['ignore', fd, fd] }); closeSync(fd);
const cli = async (...args) => (await exec(process.execPath, [join(bb, 'host-daemon/dist/bb'), ...args], { env, cwd: root, timeout: 120000 })).stdout;
let browser, daemon;
const ref = { source: 'one', id: 'Projects/Learn woodworking.md' };
const source = { backend: 'obsidian', id: 'one', name: 'Synthetic vault', obsidian: { vault: 'Synthetic vault', root: '' }, scope: 'Projects', observedAt: 'now', lastSuccessfulSync: null, sync: null };
const statusProjects = [
  { id: 'Projects/Measure the opening.md', title: 'Measure the opening', status: 'active', label: 'Active' },
  { id: 'Projects/Deferred/Order the trim.md', title: 'Order the trim', status: 'deferred', label: 'Deferred' },
  { id: 'Projects/Someday/Compare window treatments.md', title: 'Compare custom window treatments for the living room and both upstairs bedrooms', status: 'someday', label: 'Someday' },
  { id: 'Projects/Done/Replace the living room window.md', title: '🪟 Replace the living room window', status: 'done', label: 'Done' },
];
/**
 * Done Projects whose page says how they were marked Done (Plan 077): one per way and per thread outcome, the words from
 * GTD's own word source. The Done Project above has no record, as one made Done before GTD recorded why.
 */
const doneAt = Date.UTC(2026, 11, 12, 21, 2);
const doneCounts = (linked, archived, already = 0, leftOpen = 0) => ({ linked, archived, already, leftOpen });
const doneReasons = [
  { title: 'Repaint the fence', route: 'gtd', threads: doneCounts(3, 3) },
  { title: 'Plan the reunion', route: 'agent', threadId: 'fixture1', threads: doneCounts(3, 2, 0, 1) },
  { title: 'Book summer camp', route: 'note', threads: doneCounts(0, 0) },
  { title: 'Renew passport', route: 'note', threads: 'unconfirmed' },
  { title: 'Sell the bikes', route: 'gtd', threads: doneCounts(3, 1, 2) },
  { title: 'Tidy the garage', route: 'agent', threadId: 'fixture2' },
].map(({ title, route, threadId, threads }) => ({ id: `Projects/Done/${title}.md`, title, status: 'done', done: { at: new Date(doneAt).toISOString(), route,
  ...(threadId && { threadId }), ...(threads && { threads }),
  words: doneWords({ at: doneAt, route, threadId, threads: threads === 'unconfirmed' ? { unconfirmed: true }
    : threads ?? null }) } }));
const projectNote = legacyTitle => `---\ntitle: ${legacyTitle}\narea: Areas/Learning.md\n---\n`;
const sha = value => createHash('sha256').update(value).digest('hex');
let standIn, averyNote;
/**
 * The flow and People modes: the stand-in Obsidian replaces the real plugin after its runtime checks, over a synthetic
 * vault, and GTD fills its copy through its first-start import. Avery's note is then as GTD's import left it.
 */
async function standInVault() {
  await cli('plugin', 'uninstall', 'obsidian', '--json');
  for (const directory of ['Projects', 'Areas', 'People/Avery Chen']) await mkdir(join(vault, directory), { recursive: true });
  await writeFile(join(vault, avery.id), exampleNote);
  await writeFile(join(vault, averyReference), '# Meeting notes\n');
  if (flowPreview) await writeFlowNotes({ vault, project: ref.id });
  else {
    await writeFile(join(vault, 'Areas/Learning.md'), '# Learning\n\n## Standard\n\nPractice weekly.\n\n## TODO\n\n');
    await writeFile(join(vault, ref.id), `---\nid: project-${randomUUID()}\narea: Areas/Learning.md\n---\n\n## TODO\n\n`);
  }
  standIn = await installObsidianStandIn({ cli, root, vault });
  await cli('plugin', 'reload', 'gtd', '--json');
  await cli('plugin', 'config', 'gtd', 'set', 'vaultId', 'one');
  // Start again with the vault selected, so the first start imports it.
  await cli('plugin', 'reload', 'gtd', '--json');
  await importedCopy(cli, 'profiles');
  if (!peoplePreview) return;
  // The projection then writes each People note's ID; wait until nothing awaits Obsidian.
  for (let attempt = 0; attempt < 60 && JSON.parse(await cli('gtd', 'catalog', 'status')).people?.awaitingObsidian; attempt++)
    await new Promise(resolve => setTimeout(resolve, 1000));
  averyNote = await readFile(join(vault, avery.id), 'utf8');
  assert.ok(/^id: "?person-/m.test(averyNote), 'GTD wrote the Person ID into the People note');
  // GTD's copy takes in its own ID write at its next People version check.
  console.log(`person-avatar: GTD copied the People note with its ID after ${await untilCopied()}s`);
}
/**
 * Seconds until GTD's copy of Avery's note is the note now in the vault, with no photo or bio. GTD checks every People
 * note's version every five minutes, and at its first minute after it starts, so the review restarts GTD as BB would.
 */
async function untilCopied() {
  const input = join(root, 'read-person.json');
  await writeFile(input, JSON.stringify(avery));
  const expected = sha(averyNote);
  const started = Date.now();
  await cli('plugin', 'reload', 'gtd', '--json');
  for (;;) {
    const shown = JSON.parse(await cli('plugin', 'rpc', 'call', 'gtd', 'readPerson', '--input-file', input, '--json'));
    const person = shown.result ?? shown;
    if (person.version === expected && !person.avatar && !person.bio) return Math.round((Date.now() - started) / 1000);
    assert.ok(Date.now() - started < 3 * 60_000, 'GTD did not copy the People note at its first minute after starting');
    await new Promise(resolve => setTimeout(resolve, 5_000));
  }
}
async function connectSyntheticVault(pkg) {
  for (const directory of ['.obsidian', 'Projects/Done', 'Projects/Someday', 'Areas', 'Elsewhere']) await mkdir(join(vault, directory), { recursive: true });
  await writeFile(join(vault, '.obsidian/app.json'), '{"alwaysUpdateLinks":true}');
  await writeFile(join(vault, 'Areas/Learning.md'), '# Learning\n\n## Standard\n\nPractice weekly.\n');
  await writeFile(join(vault, ref.id), projectNote('Legacy label'));
  await mkdir(join(vault, 'People'));
  await writeFile(join(vault, avery.id), exampleNote);
  await mkdir(join(vault, 'People/Avery Chen'));
  await writeFile(join(vault, averyReference), '# Meeting notes\n');
  const fixture = join(root, 'mirror-fixture');
  await mkdir(fixture);
  await symlink(join(pkg, 'node_modules'), join(fixture, 'node_modules'));
  await writeFile(join(fixture, 'package.json'), JSON.stringify({
    name: 'bb-plugin-icloud', version: '0.0.1', type: 'module',
    engines: { node: '>=22', bb: '>=0.50', bbPluginSdk: '>=0.6.157 <1' },
    bb: { name: 'Synthetic mirror', description: 'Grants local access to the disposable fixture vault.',
      branding: { icon: 'Cloud' }, server: './server.js' },
  }));
  const stat = await lstat(vault, { bigint: true });
  const directory = { directory: vault };
  const replies = {
    status: { mirrorFileAccessVersion: 1, mirrorAccessVersion: 3, available: true, connected: false, challenge: null, mirrors: [{
      id: 'one', folder: { name: 'Synthetic vault' }, initialized: true, enabled: false, phase: 'paused', lastSuccess: null, failure: null, filesystem: 'ready',
      local: { available: true, reason: null, pendingAgeMs: null, applicationBlocker: null },
    }] },
    mirrorDirectoryGrant: { ...directory, rootDev: String(stat.dev), rootIno: String(stat.ino) }, mirrorDirectory: directory,
    fileReceipts: { ok: true, value: [] },
    fileMoveReceipts: { ok: true, value: [] },
  };
  await writeFile(join(fixture, 'server.js'), `
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
export default function (bb) {
  const replies = ${JSON.stringify(replies)};
  const handlers = { ...Object.fromEntries(Object.keys(replies).map(name => [name, () => replies[name]])),
    mirrorConfigure: input => ({ ok: true, value: { revision: input.revision } }) };
  const contract = defineRpcContract(Object.fromEntries(Object.keys(handlers).map(name => [name, { input: z.unknown(), output: z.unknown() }])));
  bb.rpc.register(contract, handlers);
}`);
  await cli('plugin', 'install', fixture, '--yes', '--json');
  const input = join(root, 'connect.json');
  await writeFile(input, '{"vaultId":"one"}');
  await cli('plugin', 'rpc', 'call', 'obsidian', 'connect', '--input-file', input, '--json');
  await cli('plugin', 'reload', 'gtd', '--json');
  await cli('plugin', 'config', 'gtd', 'set', 'vaultId', 'one');
  // Start again with the vault selected, so the first start imports the catalog.
  await cli('plugin', 'reload', 'gtd', '--json');
  if (!native) return;
  const inventory = JSON.parse(await cli('gtd', 'projects', '--status', 'active', '--json'));
  assert.equal(inventory.coverage, 'complete');
  assert.deepEqual(inventory.projects.map(({ id, status }) => ({ id, status })), [{ id: ref.id, status: 'active' }]);
}
try {
  let ready = false; for (let i = 0; i < 100; i++) { assert.equal(server.exitCode, null); try { ready = (await fetch(base)).ok; } catch {} if (ready) break; await new Promise(r => setTimeout(r, 100)); } assert.ok(ready);
  const pkg = resolve(fileURLToPath(new URL('../', import.meta.url)));
  await cli('plugin', 'install', pkg, '--yes', '--json');
  await cli('plugin', 'install', resolve(pkg, '../obsidian'), '--yes', '--json');
  const statusRead = JSON.parse(await cli('plugin', 'rpc', 'call', 'obsidian', 'status', '--json'));
  const state = statusRead.result ?? statusRead;
  assert.deepEqual(state.vaults, []);
  const refusedInput = join(root, 'title-probe.json');
  await writeFile(refusedInput, JSON.stringify({ vaultId: 'one', path: 'Projects/Woodworking.md', expectedHash: '0'.repeat(64), set: {title: 'Synthetic'} }), { mode: 0o600 });
  let refused = false;
  try { await cli('plugin', 'rpc', 'call', 'obsidian', 'writeProperties', '--input-file', refusedInput, '--json'); } catch (error) { refused = /forbidden/.test(error.stdout ?? ''); }
  assert.ok(refused, 'Checked property bridge must refuse ordinary clients before note access');
  await writeFile(refusedInput, JSON.stringify({ vaultId: 'one', path: 'Projects/Woodworking.md',
    operationId: '12345678-1234-4123-8123-123456789abc', text: '# Synthetic' }), { mode: 0o600 });
  await assert.rejects(cli('plugin', 'rpc', 'call', 'obsidian', 'createNote', '--input-file', refusedInput, '--json'),
    error => /forbidden/.test(error.stdout ?? ''));
  let unconfigured = false;
  try { await cli('gtd', 'projects', '--json'); } catch (error) { unconfigured = /unconfigured/.test(error.stdout ?? ''); }
  assert.ok(unconfigured, 'Harmless GTD read must fail honestly before vault selection');
  assert.match(await cli('plugin', 'logs', 'gtd', '-n', '5'), /GTD list unconfigured/);
  console.log('Runtime checks: Obsidian status and property-write caller refusal, GTD unconfigured guard and bounded diagnostic verified.');
  if (native) await connectSyntheticVault(pkg);
  else if (peoplePreview || flowPreview) await standInVault();
  if (flowPreview) await checkFlowStartup({ cli, root });
  if (peoplePreview) {
    const log = openSync(join(root, 'daemon.log'), 'w', 0o600);
    daemon = spawn(process.execPath, [join(bb, 'dist/bb-app.js'), 'host-daemon', 'join', '--server-url', base],
      { env, cwd: root, stdio: ['ignore', log, log] });
    closeSync(log);
    await cli('plugin', 'config', 'provider-acp', 'set', 'customAgents', JSON.stringify([{
      id: 'gtd-review', displayName: 'Synthetic GTD review', command: process.execPath,
      args: [fileURLToPath(new URL('./mention-review-agent.mjs', import.meta.url))],
    }]));
    await cli('settings', 'general', 'defaultProviderId', 'acp-gtd-review');
    let connected = false;
    for (let i = 0; i < 60; i++) {
      if (JSON.parse(await cli('machine', 'list', '--json')).some(host => host.status === 'connected')) { connected = true; break; }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.ok(connected, 'Synthetic BB host daemon connected');
  }
  // Skip first-run onboarding inside the disposable host.
  await cli('settings', 'general', 'onboardingCompletedAt', new Date().toISOString());
  const setPreference = (key, value) => cli('settings', 'ui', 'set', key, value);
  await setPreference('sidebar.chronologicalSort', 'updated');
  await setPreference('sidebar.sortDirection', 'ascending');
  console.log(`Evidence: ${artifacts}`);
  browser = await chromium.launch({ headless: true, executablePath: chrome });
  const modes = [...(flowPreview ? ['flow-history'] : []), 'browser-flow', 'normal', 'empty', 'error', 'loading', 'missing', 'malformed', 'area-boundary', 'relationships', 'people-relationships', 'people-directory', ...(peoplePreview ? ['person-avatar'] : []), 'project-actions', 'project-status', 'project-done-return', 'create-project', 'area-standard', 'area-actions', 'area-relationship-review', 'action-contexts', 'section-filters', 'auto-refresh', 'project-actions-list', 'correspondence', 'archived-window', 'area-mail', 'composer-project', 'in-step'];
  const selectedModes = process.env.BB_REVIEW_MODE?.split(',');
  const reviewedModes = native ? ['native-refresh'] : selectedModes ? modes.filter(mode => selectedModes.includes(mode)) : modes;
  assert.ok(reviewedModes.length, 'Unknown BB_REVIEW_MODE');
  for (const width of [1280, 390]) for (const mode of reviewedModes) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width === 390,
      colorScheme: width === 390 && (process.env.BB_REVIEW_DIRECT === '1'
        || ['project-actions', 'project-status', 'malformed'].includes(mode)) ? 'dark' : 'light' });
    page.setDefaultTimeout(12000);
    if (mode === 'flow-history') {
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await renderedFlow({ page, base, width, artifacts });
      assert.deepEqual(errors, []);
      await page.close();
      continue;
    }
    // Lets the review tell the page what GTD's server would: which reads a change made stale.
    await page.addInitScript(() => {
      const OriginalSocket = window.WebSocket;
      window.WebSocket = class extends OriginalSocket {
        send(message) {
          super.send(message);
          if (typeof message !== 'string') return;
          const { type, target, targets } = JSON.parse(message);
          if (type === 'subscribe' && (targets ?? [target]).some(item => item?.kind === 'plugin' && item.pluginId === 'gtd'))
            window.gtdFixtureSocket = this;
        }
      };
    });
    let avatarSearches = 0, bioSearches = 0;
    let directoryState = 'error', relationshipFailure = true, personWaiting = true;
    const longPerson = { id: 'People/Ana María + Lee.md', name: 'Ana María Lee',
      organization: 'Example Centre for Community Arts and Neighbourhood Learning with a Very Long Name' };
    const profilesWaiting = { stage: 'profiles', reason: 'profiles', categories: ['note_unreadable'] };
    const jo = { source: 'one', id: 'People/Jo Example.md' };
    if (mode === 'person-avatar' && await readFile(join(vault, avery.id), 'utf8') !== averyNote) {
      // Put the note back as an edit made in Obsidian. GTD shows it once its next version check copies it.
      await writeFile(join(vault, avery.id), averyNote);
      console.log(`person-avatar ${width}: an edit made in the vault was copied after ${await untilCopied()}s`);
    }
    const errors = []; const consoleErrors = []; page.on('pageerror', error => errors.push(error.message)); page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    const projectEmoji = mode === 'project-actions' && width === 390 ? '👩🏽‍🚀' : '';
    let title = projectEmoji ? `${projectEmoji} Learn woodworking` : 'Learn woodworking', creations = 0;
    let watchRevision = null, inventoryReads = 0, heldRead, failInventory = false;
    let extraProject = null;
    const publish = revision => { watchRevision = `12345678-1234-4123-8123-123456789abc:${revision}`; };
    const projectChanges = [], projectChangeTargets = [], areaCreations = [];
    const actionCreations = [], reviewCreations = [];
    const projectCreations = [];
    let releaseCreate, releaseConversion;
    const gmail = 'https://mail.google.com/mail/?authuser=example%40example.com#all/beef';
    const fastmail = 'https://app.fastmail.com/mail/Archive/S_anchor?u=1234abcd';
    const fastmailReply = 'https://app.fastmail.com/mail/Sent/T_one.S_reply?u=1234abcd';
    const fastmailOther = 'https://app.fastmail.com/mail/Archive/S_other?u=1234abcd';
    const fastmailUnresolved = 'https://app.fastmail.com/mail/Archive/S_missing?u=1234abcd';
    const archivedMail = 'https://mail.google.com/mail/?authuser=example%40example.com#all/abba';
    let heldCorrespondence, heldStatus, correspondenceReads = 0;
    const archiveTitle = 'Synthetic archive match';
    const archiveKeyA = 'a'.repeat(64), archiveKeyB = 'b'.repeat(64);
    const archiveUrl = 'https://mail.google.com/mail/?authuser=reader%40example.test#all/ac123';
    const attached = [];
    let archiveOutcome = 'unresolved';
    let workshopReturnDate, failCorrespondenceRead = false;
    let archivedFixture = 'ready', conversationHold, conversationsWaiting = false;
    // Days as GTD counts them, in Vancouver (UTC-7 all year), so the dates are right at any hour.
    const snoozeDate = offset => new Date(Date.now() - 7 * 3600000 + offset * 86400000).toISOString().slice(0, 10);
    let workshopArchived = false;
    // The Archived list GTD keeps whole, newest first, and an Active list that is full with its snoozed one.
    let windowArchived = 3, windowActiveFull = false;
    const fullWords = 'Nothing changed: Active is full. A project keeps at most 40 active and snoozed conversations together; archive one to make room.';
    const windowCorrespondence = () => ({
      active: { links: Array.from({ length: windowActiveFull ? 39 : 1 }, (_, n) => ({ title: `Active conversation ${n + 1}`,
        url: `https://mail.google.com/mail/u/0/#inbox/active${n + 1}` })) },
      archived: { links: Array.from({ length: windowArchived }, (_, n) => ({
        title: `Archived conversation ${windowArchived - n} about the workshop schedule and the supplies order`,
        url: `https://mail.google.com/mail/u/0/#all/archived${windowArchived - n}` })) },
      snoozed: { links: windowActiveFull ? [{ title: 'Snoozed conversation', url: 'https://mail.google.com/mail/u/0/#inbox/snoozed',
        returnDate: snoozeDate(30) }] : [] },
    });
    let unread = 2, areaUnread = true;
    const composerArea = { id: 'Areas/Practice/Café #50%.md', title: 'Café #50%' };
    const composerAreaRef = { source: 'one', id: composerArea.id };
    const garden = { id: 'area-11111111-1111-4111-8111-111111111111', title: 'Gardening', notePath: 'Areas/Gardening.md' };
    let directArea = composerAreaRef;
    const homeArea = mode === 'project-actions' ? { id: 'Areas/🏡 Home.md', title: '🏡 Home' } : { id: 'Areas/Home.md', title: 'Home' };
    let assignedAreas = ['Areas/Learning.md'], projectStatus = 'active', projectId = `Projects/${title}.md`;
    // The Obsidian view's state; every page's tab reads it, and only the in-step mode changes it.
    const inStep = { value: 'agree' };
    const standardSaves = [];
    let standardText = 'Practice weekly.', standardHash = 'a'.repeat(64);
    const standardReads = [];
    let homeStandard = '', homeReads = 0, learningHold;
    let actionState = 'loading', releaseActions;
    let actionVersion = 'a'.repeat(64);
    let actionBrowseFailure = false, actionBrowseEmpty = false, contextPickerEmpty = false, contextsFailure = false;
    const contextEdits = [];
    let areaActions = [
      { line: 1, text: mode === 'action-contexts'
        ? 'Bring the [workshop plan](https://example.com/plan) for [[People/Avery Chen|Avery]] and [[People/Sam Unknown|Sam]] [[Contexts/Errands]]'
        : 'Bring the [workshop plan](https://example.com/plan)', status: 'todo', complete: false },
      { line: 2, text: 'Book the room', status: 'done', complete: true },
      { line: 3, text: 'Pack the tools', status: 'todo', complete: false },
    ];
    let lostActionSaveId;
    let refuseAction = false, rejectActionSave = false, failProjectActions = false, releaseProjectName;
    let conversionRequests = 0, removedAction;
    const conversionUndo = 'd4b5ed18-7bf0-42f4-9983-e6f06e9ac119';
    const firstThreadTitle = () => mode === 'area-relationship-review' && reviewCreations.length > 1
      ? 'Update relationships · Learning' : 'Choose tools';
    const associations = new Map(['fixture1', 'fixture2'].map(id => [id, mode === 'missing' ? { ...ref, id: 'Projects/Deleted.md' } : ref]));
    let suggestion = null, suggestionFailure = false, acceptedArea = null;
    const suggestionDecisions = [];
    const thread = (id, projectId, title, updatedAt, archivedAt = null) => ({
      ...makeThreadResponse({ id, projectId, title, updatedAt, archivedAt, createdAt: 1,
        ...(mode === 'composer-project' && id === 'fixture2' ? { parentThreadId: 'fixture1' } : {}) }),
      activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
      queuedWork: 'none',
      workEnvironmentIds: [],
      failedTurn: null,
      hasPendingInteraction: false,
      pinSortKey: null,
      environmentHostId: null,
      environmentName: null,
      environmentBranchName: null,
      environmentPath: null,
      environmentProviderId: null,
      environmentIsWorktree: null,
      environmentWorkspaceDisplayKind: 'other',
    });
    await page.route('**/api/v1/sidebar-bootstrap', async route => {
      const response = await route.fetch(); const value = await response.json();
      value.personalProject.threads = [
        thread('fixture2', value.personalProject.id, 'Practice joints', 200),
        thread('fixture1', value.personalProject.id, firstThreadTitle(), 100),
      ];
      if (mode === 'browser-flow') value.personalProject.threads.push(thread('area1', value.personalProject.id, 'Practice plan', 100));
      if (mode === 'composer-project') value.personalProject.threads.push(
        thread('unlinked', value.personalProject.id, 'Unlinked thread', 100),
        thread('area1', value.personalProject.id, 'Area conversation', 90),
      );
      await route.fulfill({ response, json: value });
    });
    await page.route(/\/api\/v1\/threads\?.*archived=true/, route => {
      const params = new URL(route.request().url()).searchParams;
      if (Number(params.get('offset')) > 0) return route.fulfill({ json: [thread('fixture4', 'proj_personal', 'Earlier rehearsal', 10, 20)] });
      const archived = [thread('fixture3', 'proj_personal', 'Archived rehearsal', 300, 400)];
      if (mode === 'browser-flow') archived.push(thread('area2', 'proj_personal', 'Past practice plan', 100, 200));
      if (mode === 'browser-flow') for (let i = archived.length; i < Number(params.get('limit')); i++) {
        archived.push(thread(`old${i}`, 'proj_personal', `Unlinked archived ${i}`, 30, 40));
      }
      return route.fulfill({ json: archived });
    });
    await page.route(/\/api\/v1\/threads\/fixture1(?:\?|$)/, route =>
      route.fulfill({ json: thread('fixture1', 'proj_personal', firstThreadTitle(), 100) }));
    await page.route(/\/api\/v1\/threads\/fixture4(?:\?|$)/, route =>
      route.fulfill({ json: thread('fixture4', 'proj_personal', 'Earlier rehearsal', 10, 20) }));
    if (mode === 'composer-project') {
      await page.route(/\/api\/v1\/threads\/(?:fixture1|fixture2|unlinked|area1)\/tabs(?:\?|$)/, route => {
        const input = route.request().postDataJSON();
        return route.fulfill({ json: { revision: input ? input.expectedRevision + 1 : 0, tabs: input?.tabs ?? [] } });
      });
      await page.route(/\/api\/v1\/threads\/fixture2(?:\?|$)/, route =>
        route.fulfill({ json: thread('fixture2', 'proj_personal', 'Practice joints', 200) }));
      await page.route(/\/api\/v1\/threads\/unlinked(?:\?|$)/, route =>
        route.fulfill({ json: thread('unlinked', 'proj_personal', 'Unlinked thread', 100) }));
      await page.route(/\/api\/v1\/threads\/area1(?:\?|$)/, route =>
        route.fulfill({ json: thread('area1', 'proj_personal', 'Area conversation', 90) }));
    }
    await page.route(/\/api\/v1\/threads\/(?:fixture1|fixture2|fixture4|unlinked|area1)\/timeline(?:\?|$)/, route =>
      route.fulfill({ json: {
        rows: [], maxSeq: 0, contextBoundarySeq: null, completedTurnDisplay: 'collapse',
        activePromptMode: null, activeThinking: null, activeWorkflows: [], activeBackgroundCommands: [],
        pendingTodos: null, goal: null, providerCommands: null, sessionOptions: null, modelFallback: null,
        timelinePage: { returnedSegmentCount: 0, olderCursor: null, historySnapshot: 'fixture', olderRowsSourceSeqEnd: null },
      } }));
    associations.set('fixture3', ref);
    associations.set('fixture4', ref);
    // GTD's record of the threads linked to a Project or Area, with its copy of each title; BB's sidebar loads only some of them.
    let linkedThreadsState = 'ready';
    const day = (year, month, date) => Date.UTC(year, month - 1, date, 12);
    const recordedThreads = () => [
      { threadId: 'fixture1', title: firstThreadTitle(), archived: false, createdAt: day(2026, 11, 2) },
      { threadId: 'fixture2', title: 'Practice joints', archived: false, createdAt: day(2026, 11, 3) },
      { threadId: 'fixture3', title: 'Archived rehearsal', archived: true, createdAt: day(2026, 10, 1) },
      { threadId: 'fixture4', title: 'Earlier rehearsal', archived: true, createdAt: day(2025, 5, 6) },
      ...(mode === 'browser-flow' ? [
        { threadId: 'area1', title: 'Practice plan', archived: false, createdAt: day(2026, 11, 1) },
        { threadId: 'area2', title: 'Past practice plan', archived: true, createdAt: day(2026, 9, 1) },
      ] : []),
      ...(mode === 'composer-project' ? [
        { threadId: 'unlinked', title: 'Unlinked thread', archived: false, createdAt: day(2026, 11, 4) },
        { threadId: 'area1', title: 'Area conversation', archived: false, createdAt: day(2026, 11, 1) },
      ] : []),
    ];
    const threadLink = threadId => {
      if (mode === 'composer-project') {
        if (threadId === 'unlinked' && acceptedArea) return { area: acceptedArea };
        if (threadId === 'area1') return { area: directArea };
        if (threadId === 'fixture1' || threadId === 'fixture2') return { project: ref, area: composerAreaRef };
      }
      if (mode === 'area-relationship-review' && threadId === 'fixture1' && reviewCreations.length > 1) {
        const { source, id } = reviewCreations[1];
        return { area: { source, id } };
      }
      return ['area1', 'area2'].includes(threadId) ? { area: { source: 'one', id: 'Areas/Learning.md' } }
        : associations.has(threadId) ? { project: associations.get(threadId) } : {};
    };
    await page.route('**/api/v1/plugins/gtd/rpc/**', async route => {
      const method = new URL(route.request().url()).pathname.split('/').at(-1), input = route.request().postDataJSON();
      if (method === 'readInStep') return inStep.value === 'error'
        ? route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic failure' } } })
        : route.fulfill({ json: { ok: true, result: inStepView(['holds', 'long', 'note-edits', 'replaced', 'done-from-notes', 'unreadable'].includes(inStep.value) ? inStep.value : 'agree') } });
      if (method === 'readThreadLinks') return route.fulfill({ json: { ok: true,
        result: Object.fromEntries(input.threadIds.map(id => [id, threadLink(id)])) } });
      if (native) return route.continue();
      // GTD's copy of the People folder, as it resolves the links in action text.
      if (mode === 'action-contexts' && method === 'resolvePeople') return route.fulfill({ json: { ok: true, result: { source: 'one',
        people: input.links.filter(link => link === 'People/Avery Chen').map(link => ({ link, id: avery.id, name: 'Avery Chen',
          href: '/plugins/gtd/people/' + Buffer.from(JSON.stringify([avery.source, avery.id])).toString('base64url') })) } } });
      if (mode === 'person-avatar' && ['readPerson', 'readPersonPortrait', 'savePersonAvatar'].includes(method)) return route.continue();
      const portrait = { mime: 'image/gif', base64: previewPhoto([48, 120, 104]) };
      const readError = () => route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic read failure' } } });
      if (method === 'listAreas') {
        const next = '00000000-0000-4000-8000-000000000001';
        assert.ok(!input.cursor || input.cursor === next);
        return route.fulfill({ json: { ok: true, result: {
          source: { ...source, scope: 'Areas' }, coverage: 'complete', warnings: [], totalAreas: 2,
          consistency: 'Per-area local observations, not an atomic source snapshot. Sync timestamps do not verify cloud or device delivery.',
          areas: [input.cursor ? { id: 'Areas/Learning.md', title: 'Learning' } : { id: 'Areas/Home.md', title: 'Home' }],
          nextCursor: input.cursor ? null : next,
        } } });
      }
      if (method === 'listPeople') {
        if (directoryState === 'error') return readError();
        if (directoryState === 'waiting') return route.fulfill({ json: { ok: true, result: { waiting: profilesWaiting } } });
        if (input.area) assert.equal(input.area.source, 'one');
        if (input.offset === 50) {
          assert.equal(input.area, undefined);
          return route.fulfill({ json: { ok: true, result: { source: 'one', nextOffset: null, people: [longPerson] } } });
        }
        const people = directoryState === 'empty' || input.area?.id === 'Areas/Home.md' ? [] : [
          { id: avery.id, name: 'Avery Chen', organization: 'Example Robotics' },
          ...(input.area ? [] : [{ id: jo.id, name: 'Jo Example' }]),
        ];
        const nextOffset = directoryState === 'ready' && !input.area ? 50 : null;
        return route.fulfill({ json: { ok: true, result: { source: 'one', nextOffset, people } } });
      }
      if (method === 'readPersonPortrait') return route.fulfill({ json: { ok: true, result: input.id === avery.id ? portrait : null } });
      if (method === 'readPerson' && mode === 'people-directory') {
        if (personWaiting) return route.fulfill({ json: { ok: true, result: { waiting: profilesWaiting } } });
        const isAvery = input.id === avery.id;
        return route.fulfill({ json: { ok: true, result: {
          name: isAvery ? 'Avery Chen' : 'Jo Example', initials: isAvery ? 'AC' : 'JE',
          avatar: isAvery ? { ...portrait, path: 'People/avery.gif' } : null, version: 'a'.repeat(64), href: '/fixture',
          ...(isAvery ? {} : { noteMissing: true }),
        } } });
      }
      if (method === 'listPersonRelationships') {
        if (mode === 'people-directory' && relationshipFailure) return readError();
        const relationships = mode === 'people-directory' && input.id === avery.id ? [
          { kind: 'area', id: 'Areas/Learning.md', title: 'Learning', role: 'Workshop coordinator' },
          { kind: 'project', id: projectId, title, role: 'Trainer' },
        ] : [];
        return route.fulfill({ json: { ok: true, result: { relationships } } });
      }
      if (mode === 'person-avatar' && method === 'draftPersonBio') {
        if (++bioSearches === 1) return route.fulfill({ json: { ok: true, result: { outcome: 'insufficient_evidence' } } });
        return route.continue();
      }
      if (mode === 'person-avatar' && method === 'savePersonBio') return route.continue();
      if (mode === 'person-avatar' && method === 'lookupPersonAvatar') {
        assert.deepEqual(input, avery);
        const candidates = ++avatarSearches === 1 ? ['Staff profile', 'Conference profile'].map((label, index) => ({
          id: `00000000-0000-4000-8000-00000000000${index}`, provider: 'brave', label,
          thumbnail: { mime: 'image/gif', base64: index ? previewPhoto([122, 85, 153]) : 'AA==' }, source: `https://example.org/avery/${index}`,
        })) : [];
        return route.fulfill({ json: { ok: true, result: { version: sha(averyNote ?? exampleNote), candidates, providers: {
          contacts: 'unsupported', gravatar: 'no_match', brave: candidates.length ? 'ready' : 'unavailable',
        } } } });
      }
      if (method === 'inventoryRevision') return route.fulfill({ json: { ok: true, result: watchRevision } });
      // GTD's copy of the Contexts folder; it refuses when the copy is not of the configured vault and folder.
      if (method === 'listContexts' && contextsFailure) return route.fulfill({ json: { ok: false, error: { code: 'source_unavailable', message: 'Synthetic copy of another folder' } } });
      if (method === 'listContexts') return route.fulfill({ json: {
        ok: true, result: { source: 'one', names: contextPickerEmpty ? [] : ['Anna', 'Deep Work', 'Errands'],
          colors: contextPickerEmpty ? {} : { Anna: '#DB2777', 'Deep Work': '#7C3AED', Errands: '#EA580C' } },
      } });
      if (method === 'browseActions') {
        if (actionBrowseFailure) return route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic failure' } } });
        const learning = { id: 'Areas/Learning.md', title: 'Learning' };
        return route.fulfill({ json: { ok: true, result: { source: 'one', complete: true, nextComplete: true, actions: actionBrowseEmpty ? [] : [
          { kind: 'project', id: projectId, title, areas: [learning], line: 1, next: true, status: 'in_progress', text: 'Measure boards [[Contexts/Deep Work]]' },
          { kind: 'project', id: projectId, title, areas: [learning], line: 2, next: false, status: 'todo', text: 'Pick up tools [[Contexts/Errands]]' },
          { kind: 'area', ...learning, areas: [learning], line: 1, next: true, status: 'todo', text: 'Call the library' },
        ] } } });
      }
      if (mode === 'loading') { await new Promise(r => setTimeout(r, 15000)); if (page.isClosed()) return; }
      if (mode === 'error') return route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic failure' } } });
      let result;
      if (method === 'browseInventory') {
        inventoryReads++;
        await heldRead;
        if (failInventory) return route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic failure' } } });
        const projects = mode === 'empty' ? [] : [{ id: projectId, title, status: projectStatus, areaId: assignedAreas[0], ...(assignedAreas.length > 1 ? { areaIds: assignedAreas } : {}) }];
        if (mode === 'project-status') projects.push(...statusProjects.map(({ id, title, status }) => ({ id, title, status, areaId: assignedAreas[0] })),
          ...doneReasons.map(project => ({ ...project, areaId: assignedAreas[0] })));
        if (mode === 'in-step') projects.push({ id: 'project-fence', title: 'Fix the fence', status: 'done' });
        if (extraProject) projects.push(extraProject);
        if (mode === 'area-mail') projects.push(
          { id: 'Projects/Unknown.md', title: 'Unknown mail', status: 'active', areaId: assignedAreas[0] },
          { id: 'Projects/Clear.md', title: 'Read mail', status: 'active', areaId: assignedAreas[0] },
          { id: 'Projects/Skipped.md', title: 'Skipped check', status: 'active', areaId: assignedAreas[0] },
        );
        const areas = [{ id: 'Areas/Learning.md', title: 'Learning' }];
        if (mode === 'composer-project') areas.push(composerArea, garden);
        if (mode === 'empty') areas.length = 0;
        if (mode === 'project-actions' || mode === 'browser-flow') areas.push(homeArea);
        if (mode === 'area-standard' || mode === 'area-actions' || mode === 'people-relationships')
          areas.push({ id: 'Areas/Home.md', title: 'Home' }, { id: 'Areas/Folder/', title: 'Folder' });
        if (mode === 'create-project') areas.push({ id: 'Areas/Folder/', title: 'Folder' });
        if (mode === 'browser-flow') {
          areas.push({ id: 'Areas/Empty #50% 木/', title: 'Empty Area' });
          projects.push(
            { id: 'Projects/Someday/Bench.md', title: 'Build a bench', status: 'someday', areaId: assignedAreas[0] },
            { id: 'Projects/Done/Hammer.md', title: 'Find a hammer', status: 'done', areaId: 'Areas/Home.md' },
            { id: 'Projects/Deferred/Plane.md', title: 'Restore a plane', status: 'deferred', areaId: assignedAreas[0] },
          );
        }
        if (mode === 'area-boundary') {
          areas.push(...Array.from({ length: 8 }, (_, i) => ({ id: `Areas/Empty${i}/`, title: `Empty Area ${i}` })));
        }
        if (mode === 'relationships') {
          projects.push({ id: 'Projects/Unresolved.md', title: 'Unresolved project', status: 'active' });
        }
        // As GTD's catalog lists them: every Area with its note or folder path.
        for (const area of areas) area.notePath ??= area.id;
        const complete = mode !== 'malformed';
        result = {
          projects: { source, projects, complete, warnings: complete ? [] : ['invalid_project'],
            ...(!complete ? { malformedFrontmatter: ['Projects/Broken.md'] } : {}) },
          areas: (input.input ?? input).includeAreas ? { source, areas, complete: true, warnings: [] } : null,
        };
      }
      if (method === 'readAreaMailStatus') {
        assert.equal(input.source, 'one');
        result = mode === 'area-mail' && input.areaId === 'Areas/Learning.md' && input.status === 'active' ? [
          { id: projectId, state: areaUnread ? 'unread' : 'clear' },
          { id: 'Projects/Unknown.md', state: 'incomplete' },
          { id: 'Projects/Clear.md', state: 'clear' },
        ] : [];
      }
      if (method === 'createProject') {
        projectCreations.push(input);
        if (input.name === 'Build a shelf') await new Promise(resolve => { releaseCreate = resolve; });
        if (input.name === 'Uncertain') result = { state: 'uncertain' };
        else if (input.name === 'Existing') result = { state: 'exists' };
        else {
          const title = `🪚 ${input.name}`;
          extraProject = { id: `Projects/${title}.md`, title, status: 'active', areaId: input.id };
          result = { state: 'created', id: extraProject.id };
        }
      }
      if (method === 'suggestActionProjectName' || method === 'createProjectFromAction') {
        assert.equal(input.kind, 'area');
        assert.equal(input.id, assignedAreas[0]);
        assert.equal(input.version, actionVersion);
        const action = areaActions.find(action => action.line === input.line);
        assert.equal(action?.text, 'Prepare the [workshop](https://example.com/workshop)');
        if (method === 'suggestActionProjectName') {
          if (refuseAction) {
            await new Promise(resolve => { releaseProjectName = resolve; });
            result = { state: 'name_unavailable' };
          } else result = { state: 'suggested', name: 'Prepare the workshop' };
        } else {
          ++conversionRequests;
          assert.equal(input.name, 'Organize the workshop');
          await new Promise(resolve => { releaseConversion = resolve; });
          removedAction = action;
          extraProject = { id: 'Projects/🧰 Organize the workshop.md', title: '🧰 Organize the workshop', status: 'active', areaId: input.id };
          areaActions = areaActions.filter(item => item.line !== input.line);
          result = { state: 'converted', id: extraProject.id, undoToken: conversionUndo };
        }
      }
      if (method === 'undoActionProjectRemoval') {
        assert.equal(input.undoToken, conversionUndo);
        assert.ok(removedAction);
        areaActions.unshift(removedAction);
        result = { state: 'restored' };
      }
      if (method === 'readNoteActions') {
        if (mode === 'action-contexts') result = { version: actionVersion, actions: areaActions };
        if ((mode === 'area-actions' && input.kind === 'area') || (mode === 'project-actions-list' && input.kind === 'project')) {
          if (input.id === 'Areas/Folder/') throw new Error('Folder-only Area requested an action read');
          if (input.id === 'Areas/Home.md' || failProjectActions) return route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic read failure' } } });
          if (actionState === 'loading') await new Promise(resolve => { releaseActions = resolve; });
          if (actionState === 'ready') result = { version: actionVersion, actions: areaActions };
        }
        result ??= { version: actionVersion, actions: [] };
        if (inStep.value === 'page' && input.kind === 'project') result = { ...result, notUpdated: { id: input.id, reason: 'section_unreadable' } };
        if (inStep.value === 'page-unreadable' && input.kind === 'project') result = { ...result, notUpdated: { id: input.id, reason: 'properties_unreadable' } };
      }
      if (method === 'readRelationships') {
        assert.notEqual(input.id, 'Areas/Folder/');
        const roles = { 'Areas/Learning.md': 'Workshop coordinator', [projectId]: 'Trainer' };
        const role = ['people-relationships', 'person-avatar', 'people-directory'].includes(mode) ? roles[input.id] : undefined;
        const relationshipPerson = mode === 'people-relationships' ? jo : avery;
        const relationships = role ? [{ person: relationshipPerson.id, name: relationshipPerson === jo ? 'Jo Example' : 'Avery Chen',
          notePath: relationshipPerson === jo ? 'People/Jo Example.md' : 'People/Avery Chen.md', role }] : [];
        result = mode === 'people-relationships' && input.id === projectId && watchRevision ?
          { state: 'waiting', waiting: { stage: 'people', reason: 'people', categories: ['table_unreadable'] } }
          : { state: 'ready', peopleFolder: 'People', relationships,
            ...(inStep.value === 'page' && input.kind === 'project' && { notUpdated: { id: input.id, reason: 'relationships_edited' } }) };
      }
      if (method === 'changeNoteAction') {
        if (input.change.text === 'Synthetic lost reply') {
          lostActionSaveId = input.operationId;
          return route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic lost reply' } } });
        }
        assert.match(input.operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        const projectActions = mode === 'project-actions-list' || mode === 'action-contexts';
        assert.equal(input.kind, projectActions ? 'project' : 'area');
        assert.equal(input.id, projectActions ? projectId : 'Areas/Learning.md');
        if (rejectActionSave) result = { outcome: 'not_saved' };
        else if (refuseAction) result = { outcome: 'not_saved', reason: 'changed' };
        else {
          const { change } = input;
          const previousStatus = areaActions.find(action => action.line === change.line)?.status;
          if (mode === 'action-contexts') contextEdits.push(change);
          if (change.operation === 'undoCompletion') {
            if (change.sectionVersion !== actionVersion)
              return route.fulfill({ json: { ok: true, result: { outcome: 'not_saved', reason: 'changed' } } });
            areaActions = areaActions.map(action => action.line === change.line
              ? { ...action, status: change.previousStatus ?? 'todo', complete: false } : action);
          } else if (change.operation === 'edit') {
            assert.equal(change.version, actionVersion);
            areaActions = areaActions.map(action => action.line === change.line ? {
              ...action, status: change.status ?? action.status, complete: (change.status ?? action.status) === 'done',
              text: change.text === undefined ? action.text : change.text + (change.contexts ?? []).map(name => ` [[Contexts/${name}]]`).join(''),
            } : action);
          } else {
            areaActions = [{ line: 1, text: change.text, status: 'todo', complete: false },
              ...areaActions.map(action => ({ ...action, line: action.line + 2 }))];
          }
          actionVersion = actionVersion === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64);
          result = { outcome: 'saved_in_gtd',
            ...(change.operation === 'edit' && change.status === 'done' ? { completionVersion: actionVersion, previousStatus } : {}) };
        }
      }
      if (method === 'findArchivedMail') {
        const resultStatus = input.query === 'offline' ? 'unavailable' : input.query === 'setup' ? 'unconfigured' : 'ok';
        result = resultStatus === 'ok' ? { status: 'ok', partial: false, hasMore: false,
          matches: input.query === 'empty' ? [] : [archiveKeyA, archiveKeyB].map((account, index) => ({
            account, id: 1, subject: archiveTitle, email: ['reader@example.test', 'other@example.test'][index],
            from: 'sender@example.test', sentAt: '2026-11-25T12:00:00.000Z',
          })),
        } : { status: resultStatus };
      }
      if (method === 'verifyArchivedMail') {
        assert.equal(input.id, 1);
        if (input.account === archiveKeyA) result = { status: 'verified', url: archiveUrl, title: archiveTitle };
        else {
          assert.equal(input.account, archiveKeyB);
          result = { status: archiveOutcome };
        }
      }
      if (mode === 'archived-window' && ['readCorrespondence', 'refreshCorrespondence', 'addCorrespondence'].includes(method)) {
        const correspondence = windowCorrespondence(), ok = { status: 'ok', unread: 0, sender: 'Test Sender', latestAt: '2026-11-25T12:00:00.000Z' };
        result = method === 'readCorrespondence' ? correspondence : method === 'addCorrespondence' ? { code: 'invalid_section', nextAction: fullWords }
          : { correspondence, mail: correspondence.active.links.map(({ url }) => ({ url, mail: ok })), returned: [], snoozedMailIncomplete: false };
      } else if (method === 'addCorrespondence') {
        assert.deepEqual({ source: input.source, id: input.id, url: input.url, title: input.title },
          { source: 'one', id: projectId, url: archiveUrl, title: archiveTitle });
        assert.match(input.operationId, /^[0-9a-f-]{36}$/);
        attached.push({ url: input.url, title: input.title });
        result = { state: 'added', status: 'active', conversationId: 'a'.repeat(64), operationId: input.operationId };
      }
      else if (method === 'readCorrespondence' || method === 'refreshCorrespondence') {
        if (method === 'readCorrespondence') {
          correspondenceReads++;
          await heldCorrespondence;
          if (failCorrespondenceRead) return route.fulfill({ json: {
            ok: false, error: { code: 'handler_error', message: 'Synthetic correspondence read failure' },
          } });
          if (conversationsWaiting) return route.fulfill({ json: { ok: true,
            result: { waiting: { stage: 'correspondence', reason: 'unavailable', categories: [] } } } });
        } else await heldStatus;
        const workshop = { title: 'Workshop logistics', url: gmail };
        const returned = method === 'refreshCorrespondence' && workshopReturnDate && unread > 0
          ? [{ ...workshop, reason: 'unread' }] : [];
        if (returned.length) workshopReturnDate = undefined;
        const correspondence = {
          active: { links: mode === 'correspondence' ? [
            ...attached,
            ...(workshopArchived || workshopReturnDate ? [] : [workshop]),
            { title: 'Venue booking', url: fastmail },
            { title: 'Venue reply', url: fastmailReply },
            { title: 'Supplies', url: fastmailOther },
            { title: 'Unresolved venue message', url: fastmailUnresolved },
            { title: 'Lookalike', url: 'https://mail.google.com.example/mail/example' },
          ] : [] },
          archived: { links: mode === 'correspondence' && archivedFixture === 'ready' ? [
            { title: 'Previous booking', url: archivedMail }, ...(workshopArchived ? [workshop] : []),
          ] : [] },
          snoozed: { links: workshopReturnDate ? [{ ...workshop, returnDate: workshopReturnDate }] : [] },
          ...(conversationHold && { notUpdated: { id: 'project-learning', reason: conversationHold } }),
        };
        const known = { status: 'ok', sender: 'Test Sender', latestAt: '2026-11-25T12:00:00.000Z' };
        const mail = [
          ...(workshopArchived || workshopReturnDate ? [] : [{ url: gmail, mail: unread < 0 ? { status: 'unavailable' } : { ...known, unread } }]),
          { url: fastmail, mail: { ...known, unread: 3, threadKey: 'a'.repeat(64) } },
          { url: fastmailReply, mail: { ...known, unread: 3, threadKey: 'a'.repeat(64) } },
          { url: fastmailOther, mail: { ...known, unread: 1, threadKey: 'b'.repeat(64) } },
          { url: fastmailUnresolved, mail: { status: 'not_found' } },
        ];
        result = method === 'readCorrespondence' ? correspondence : { correspondence, mail, returned, snoozedMailIncomplete: false };
      }
      if (method === 'changeCorrespondenceSnooze') {
        assert.equal(input.url, gmail);
        if (input.change.kind === 'snooze' && unread > 0) result = { state: 'blocked', reason: 'unread' };
        else {
          workshopReturnDate = input.change.returnDate;
          result = { state: workshopReturnDate ? 'snoozed' : 'unsnoozed' };
        }
      }
      if (method === 'readAreaStandard') {
        standardReads.push(input.id);
        if (input.id === 'Areas/Home.md' && homeReads < 2) {
          homeReads++;
          if (homeReads === 1) return route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic read failure' } } });
          return route.fulfill({ json: { ok: true, result: { waiting: { stage: 'standards', reason: 'categories', categories: ['standard_unreadable'] } } } });
        }
        result = { text: input.id === 'Areas/Learning.md' ? standardText : homeStandard, hash: standardHash,
          ...(input.id === 'Areas/Learning.md' && learningHold && { notUpdated: { id: 'area-learning', reason: learningHold } }) };
      }
      if (method === 'saveAreaStandard') {
        standardSaves.push(input);
        result = { operationId: input.operationId, outcome: 'saved_in_gtd' };
        if (input.text === 'Conflicting draft') {
          standardText = 'Edit made in Obsidian.';
          standardHash = 'c'.repeat(64);
          result = { ...result, outcome: 'not_saved', reason: 'changed' };
        } else if (input.text === '## TODO') {
          result = { ...result, outcome: 'not_saved', reason: 'invalid_section' };
        } else if (input.text === 'Unconfirmed draft') {
          return route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic lost reply' } } });
        } else if (input.id === 'Areas/Home.md') {
          homeStandard = input.text;
        } else {
          standardText = input.text;
          standardHash = 'b'.repeat(64);
        }
      }
      if (method === 'newThread') { creations++; await new Promise(r => setTimeout(r, 250)); result = { threadId: 'fixture1' }; }
      if (method === 'newAreaThread') { areaCreations.push(input); result = { threadId: 'fixture1' }; }
      if (method === 'startAreaRelationshipReview') {
        reviewCreations.push(input);
        if (reviewCreations.length === 1) return route.fulfill({ json: { ok: false, error: { code: 'handler_error', message: 'Synthetic lost reply' } } });
        result = { threadId: 'fixture1' };
      }
      if (method === 'startActionThread') {
        actionCreations.push(input);
        result = actionCreations.length === 1 ? { changed: true } : {
          threadId: 'fixture1',
          ...(width === 390 ? { actionStatusWarning: 'Thread started. Refresh the action to check its status.' } : {}),
        };
      }
      if (method === 'changeProject') {
        projectChangeTargets.push({ source: input.source, id: input.id });
        projectChanges.push(input.change);
        if (input.change.kind === 'area') {
          assignedAreas = input.change.areaPaths;
          result = { state: 'assigned', message: 'Project Areas saved locally. iCloud sync is pending.' };
        } else if (input.change.kind === 'rename') {
          title = input.change.name;
          projectId = `${projectId.slice(0, projectId.lastIndexOf('/'))}/${title}.md`;
          result = { state: 'renamed', id: projectId, message: 'Project renamed in Obsidian.' };
        } else if (projectStatus === 'done') {
          result = { state: 'done', message: 'All linked threads are archived.' };
        } else {
          projectStatus = 'done';
          projectId = `Projects/Done/${title}.md`;
          result = { state: 'done', movedToDone: true, message: 'Project moved to Done locally and all linked threads archived.' };
        }
      }
      if (method === 'readLinkedThreads') {
        if (linkedThreadsState === 'error') return readError();
        result = linkedThreadsState === 'waiting' ? { waiting: 'thread_links' } : recordedThreads().filter(({ threadId }) => {
          const links = threadLink(threadId), target = links[input.kind];
          return target?.source === input.source && target.id === input.id && !(input.kind === 'area' && links.project);
        }).sort((left, right) => Number(left.archived) - Number(right.archived) || right.createdAt - left.createdAt);
      }
      if (method === 'associate') {
        if (input.project) associations.set(input.threadId, input.project); else associations.delete(input.threadId);
        // As GTD's server does, the link change makes that thread's link and the pages' lists stale.
        await route.fulfill({ json: { ok: true, result: null } });
        return page.evaluate(tags => window.gtdFixtureSocket?.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ type: 'changed', entity: 'plugin', pluginId: 'gtd', tags }),
        })), [`thread-link:${input.threadId}`, 'thread-links']);
      }
      if (method === 'readThreadSuggestion') result = input.threadId === 'unlinked' ? suggestion : null;
      if (method === 'decideThreadSuggestion') {
        assert.equal(input.threadId, 'unlinked');
        assert.deepEqual(input.target, { kind: suggestion.kind, source: suggestion.source, id: suggestion.id });
        if (suggestionFailure) return readError();
        suggestionDecisions.push(input.decision);
        if (input.decision === 'accept') acceptedArea = composerAreaRef;
        suggestion = null;
        result = null;
      }
      return route.fulfill({ json: { ok: true, result } });
    });
    const direct = process.env.BB_REVIEW_DIRECT === '1' && !['browser-flow', 'composer-project'].includes(mode);
    await page.goto(direct ? `${base}/plugins/gtd/areas` : base);
    const skip = page.getByRole('button', { name: 'Skip setup', exact: true });
    const entry = page.getByRole('button', { name: /^GTD(?: \(.*\))?$/ });
    const toggle = page.getByRole('button', { name: /Show sidebar|Open sidebar|Toggle sidebar/i }).first();
    const openSidebar = async () => {
      if (width === 390) {
        const open = page.locator('main[data-sidebar-shelf="open"]');
        if (await open.count() === 0) await toggle.click();
        await open.waitFor();
      }
      await entry.waitFor();
    };
    const nav = page.locator('.gtd-nav');
    const composerContext = page.getByLabel('Thread context before sending');
    const openComposerPill = async (link, path, heading, screenshot) => {
      await link.waitFor();
      assert.equal(await link.getAttribute('href'), path);
      for (let tab = 0; tab < 60 && !(await link.evaluate(el => el.matches(':focus'))); tab++) await page.keyboard.press('Tab');
      assert.equal(await link.evaluate(el => el.matches(':focus-visible')), true);
      assert.notEqual(await link.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
      const bounds = await link.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
      await page.screenshot({ path: join(artifacts, `${screenshot}-${width}.png`) });
      await page.keyboard.press('Enter');
      await page.waitForURL(`${base}${path}`);
      await nav.getByRole('heading', { name: heading, exact: true }).waitFor();
    };
    const areaPath = id => `/plugins/gtd/areas/${Buffer.from(JSON.stringify(['one', id])).toString('base64url')}`;
    const olderRow = page.getByRole('button', { name: /^Open Choose tools/ });
    const newerRow = page.getByRole('button', { name: /^Open Practice joints/ });
    const archivedRow = page.getByText('Archived rehearsal', { exact: true });
    const assertSavedSort = async () => {
      await olderRow.waitFor();
      await newerRow.waitFor();
      const older = await olderRow.elementHandle();
      assert.ok(await newerRow.evaluate((newer, earlier) =>
        earlier.compareDocumentPosition(newer) & Node.DOCUMENT_POSITION_FOLLOWING, older));
      await older.dispose();
    };
    if (direct) await nav.waitFor();
    else try {
      await Promise.race([skip.waitFor(), (width === 390 ? toggle : entry).waitFor()]);
      if (await skip.isVisible()) await skip.click();
      await openSidebar();
      if (mode === 'composer-project') {
        const projectLink = composerContext.getByRole('link', { name: 'Learn woodworking', exact: true });
        const assignedAreaLink = composerContext.getByRole('link', { name: 'Learning', exact: true });
        const areaLink = composerContext.getByRole('link', { name: composerArea.title, exact: true });
        const gtdLink = composerContext.locator('.gtd-composer-record');
        const projectPath = `/plugins/gtd/projects/${Buffer.from(JSON.stringify([ref.source, ref.id])).toString('base64url')}`;
        const openThread = async (id, title) => {
          await page.goto(`${base}/threads/${id}`);
          await page.getByTestId('app-page-header-content-row').getByText(title, { exact: true }).waitFor();
        };
        await openThread('fixture1', 'Choose tools');
        await assignedAreaLink.waitFor();
        assert.equal(await areaLink.count(), 0);
        assert.equal((await gtdLink.textContent()).trim(), 'Learning/Learn woodworking');
        await openComposerPill(assignedAreaLink, areaPath('Areas/Learning.md'), 'Learning', 'composer-project-area');
        await openThread('fixture1', 'Choose tools');
        await assignedAreaLink.waitFor();
        await openComposerPill(projectLink, projectPath, 'Learn woodworking', 'composer-project');
        assignedAreas = ['Areas/Learning.md', composerArea.id];
        await openThread('fixture1', 'Choose tools');
        await areaLink.waitFor();
        assert.equal((await gtdLink.textContent()).trim(), 'Learning·Café #50%/Learn woodworking');
        assignedAreas = [];
        title = 'Unassigned woodworking project';
        await openThread('fixture1', 'Choose tools');
        await composerContext.getByRole('link', { name: title, exact: true }).waitFor();
        assert.equal((await gtdLink.textContent()).trim(), title);
        await openThread('area1', 'Area conversation');
        await areaLink.waitFor();
        assert.equal(await areaLink.textContent(), composerArea.title);
        assert.equal(await areaLink.getAttribute('title'), composerArea.title);
        await page.reload();
        await openComposerPill(areaLink, areaPath(composerArea.id), composerArea.title, 'composer-area');
        directArea = { source: 'one', id: garden.id };
        let resume;
        heldRead = new Promise(resolve => { resume = resolve; });
        await openThread('area1', 'Area conversation');
        const gardenLink = gtdLink.getByRole('link');
        await gardenLink.waitFor();
        assert.equal(await gardenLink.textContent(), 'Area');
        assert.equal(await gardenLink.getAttribute('title'), 'Area');
        resume();
        heldRead = undefined;
        await gtdLink.getByRole('link', { name: garden.title, exact: true }).waitFor();
        assert.equal(await gardenLink.textContent(), garden.title);
        assert.equal(await gardenLink.getAttribute('title'), garden.title);
        await openComposerPill(gardenLink, areaPath(garden.id), garden.title, 'composer-stable-area');
        await openThread('fixture2', 'Practice joints');
        await composerContext.getByRole('link', { name: 'Choose tools' }).waitFor();
        assert.equal(await gtdLink.count(), 0);
        const unlinkedRead = page.waitForResponse(response => response.url().endsWith('/readThreadLinks') &&
          response.request().postDataJSON().threadIds.includes('unlinked'));
        await openThread('unlinked', 'Unlinked thread');
        await (await unlinkedRead).finished();
        assert.equal(await gtdLink.count(), 0);
        await page.waitForFunction(() => window.gtdFixtureSocket?.readyState === WebSocket.OPEN);
        associations.set('unlinked', ref);
        const linkedRead = page.waitForResponse(response => response.url().endsWith('/readThreadLinks') &&
          response.request().postDataJSON().threadIds.includes('unlinked'));
        await page.evaluate(() => window.gtdFixtureSocket.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ type: 'changed', entity: 'plugin', pluginId: 'gtd', tags: ['thread-link:unlinked'] }),
        })));
        assert.deepEqual((await (await linkedRead).json()).result.unlinked, { project: ref });
        const linked = composerContext.getByRole('link', { name: title, exact: true });
        await linked.waitFor();
        await linked.focus();
        assert.equal(await linked.evaluate(element => element.matches(':focus')), true);
        await page.screenshot({ path: join(artifacts, `gtd-automatic-link-${width}.png`) });
        await page.getByTestId('app-page-header-content-row').getByRole('button', { name: 'Thread actions' }).press('Enter');
        await page.getByRole('menuitem', { name: /GTD project/ }).click();
        await page.getByRole('menuitem', { name: 'No GTD project', exact: true }).press('Enter');
        await linked.waitFor({ state: 'hidden' });
        assert.equal(associations.has('unlinked'), false);
        suggestion = { kind: 'project', ...ref, title: 'Learn woodworking' };
        await page.reload();
        const proposal = composerContext.getByRole('group', { name: 'GTD suggestion' });
        await proposal.getByText('Learn woodworking', { exact: true }).waitFor();
        const dismiss = proposal.getByRole('button', { name: 'Dismiss', exact: true });
        await proposal.getByRole('button', { name: 'Accept link' }).focus();
        await page.keyboard.press('Tab');
        assert.equal(await dismiss.evaluate(button => button === document.activeElement && button.matches(':focus-visible')), true);
        await page.screenshot({ path: join(artifacts, `gtd-suggestion-${width}.png`) });
        await page.keyboard.press('Enter');
        await proposal.waitFor({ state: 'hidden' });
        assert.deepEqual(suggestionDecisions, ['dismiss']);
        suggestion = { kind: 'area', ...composerAreaRef, title: composerArea.title };
        suggestionFailure = true;
        await page.reload();
        const accept = proposal.getByRole('button', { name: 'Accept link' });
        await accept.click();
        await page.getByText('Could not confirm the GTD suggestion decision.', { exact: false }).waitFor();
        assert.deepEqual(suggestionDecisions, ['dismiss']);
        await accept.waitFor();
        suggestionFailure = false;
        await accept.click();
        await proposal.waitFor({ state: 'hidden' });
        await areaLink.waitFor();
        assert.deepEqual(suggestionDecisions, ['dismiss', 'accept']);
        assert.deepEqual(errors, []);
        console.log(`${mode} ${width}: rendered and checked`);
        await page.close();
        continue;
      }
      if (mode === 'normal') {
        await assertSavedSort();
        assert.equal(await archivedRow.count(), 0);
        const actions = page.getByRole('button', { name: /^Threads actions/ });
        if (width === 1280) await page.getByText('Threads', { exact: true }).hover();
        assert.equal(await actions.evaluate(button => button.disabled), false);
        // The fixed Threads section disables its drag handle via an ancestor.
        await actions.click({ force: true });
        await page.getByRole('menuitem', { name: 'Organize', exact: true }).waitFor();
        const filter = page.getByRole('menuitem', { name: 'Filter', exact: true });
        await filter.waitFor();
        if (width === 390) await filter.click();
        else await filter.hover();
        const archivedFilter = page.getByRole('menuitemcheckbox', { name: 'Archived', exact: true });
        await archivedFilter.click();
        await archivedRow.waitFor();
        await page.screenshot({ path: join(artifacts, `thread-list-${width}.png`) });
        await archivedFilter.click();
        await archivedRow.waitFor({ state: 'hidden' });
        await page.keyboard.press('Escape');
        if (width === 1280) await page.keyboard.press('Escape');
        if (width === 1280) {
          await setPreference('sidebar.threadListProvider', 'gtd/projects');
          await page.reload();
          await page.locator('[data-thread-list-placeholder="missing"]').waitFor();
          await entry.waitFor();
          await setPreference('sidebar.threadListProvider', 'thread-list/thread-list');
          await page.reload();
          await assertSavedSort();
          await setPreference('sidebar.threadListProvider', '__automatic__');
          await page.reload();
          await assertSavedSort();
          console.log('Retired explicit GTD provider leaves a placeholder; selecting the bundled provider restores the saved sort.');
        }
      }
      await openSidebar();
      await entry.click();
      await page.waitForURL('**/plugins/gtd/areas');
      await nav.waitFor();
    } catch (error) {
      await page.screenshot({ path: join(artifacts, `host-failure-${width}.png`), timeout: 3000 }).catch(() => {});
      console.error('Host diagnostics:', errors, consoleErrors);
      throw error;
    }
    const heading = name => nav.getByRole('heading', { name, exact: true, level: 1 });
    const assertDividers = async sectionCount => {
      const widths = await nav.locator('.gtd-detail-sections > section').evaluateAll(sections =>
        sections.map(section => [getComputedStyle(section).borderBlockStartWidth, getComputedStyle(section).borderBlockEndWidth]));
      assert.deepEqual(widths, Array.from({ length: sectionCount }, (_, i) => [i ? '1px' : '0px', '0px']));
    };
    const link = name => nav.getByRole('link', { name, exact: typeof name === 'string' });
    // An archived thread's row is named with BB's archive glyph when it is GTD's copy.
    const archivedLink = title => link(new RegExp(`^(Archived thread )?${title}$`));
    const breadcrumbs = nav.getByRole('navigation', { name: 'Breadcrumb' });
    const areasCrumb = breadcrumbs.getByRole('link', { name: 'Areas', exact: true });
    const filter = nav.getByLabel('Filter by project status', { exact: true });
    const threadFilter = nav.getByLabel('Filter by thread status', { exact: true });
    const selectActionFilter = async (section, name) => {
      const trigger = section.getByLabel('Filter by action status');
      await trigger.click();
      await section.getByRole('radio', { name, exact: true }).click();
      await trigger.press('Escape');
    };
    const switchArea = async name => {
      await areasCrumb.press('Enter');
      await heading('Areas').waitFor();
      if (name === undefined) return;
      await link(name).press('Enter');
      await heading(name).waitFor();
    };
    const people = () => nav.getByRole('region', { name: 'Relationships', exact: true });
    const openLearning = async () => {
      const learning = link('Learning');
      await learning.press('Enter');
      await heading('Learning').waitFor();
    };
    const menuItem = name => page.getByRole('menuitem', { name, exact: true });
    const focusMenuItem = async item => {
      await item.waitFor();
      if (width === 1280) await page.locator('[role="menuitem"]:focus').waitFor();
      for (let step = 0; step < 6 && !await item.evaluate(el => el.matches(':focus')); step++) {
        const previous = await page.evaluateHandle(() => document.activeElement);
        try {
          await page.keyboard.press(width === 390 ? 'Tab' : 'ArrowDown');
          await page.waitForFunction(el => document.activeElement !== el, previous);
        } finally { await previous.dispose(); }
      }
      await item.and(page.locator(':focus-visible')).waitFor();
    };
    const waitForFocus = locator => locator.and(page.locator(':focus')).waitFor();
    const verifyObsidianLink = async (trigger, path, screenshot) => {
      await trigger.press('Enter');
      const action = menuItem('Open in Obsidian');
      await focusMenuItem(action);
      if (screenshot) await page.screenshot({ path: join(artifacts, `${screenshot}-${width}.png`) });
      await page.keyboard.press('Escape');
      await waitForFocus(trigger);
      assert.equal(await action.isVisible(), false);
      await page.keyboard.press('Enter');
      if (width === 390) await action.tap();
      else {
        await focusMenuItem(action);
        await page.keyboard.press('Enter');
      }
      const dialog = page.getByRole('dialog', { name: 'Open this obsidian link?' });
      await dialog.getByText(`obsidian://open?vault=Synthetic%20vault&file=${path}`, { exact: true }).waitFor();
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await dialog.waitFor({ state: 'hidden' });
    };
    if (mode === 'person-avatar') {
      await openLearning();
      const personLink = people().getByRole('link', { name: 'Avery Chen', exact: true });
      await personLink.focus();
      assert.equal(await personLink.evaluate(el => el.matches(':focus-visible')), true);
      const href = await personLink.getAttribute('href');
      await personLink.press('Enter');
      const profile = page.locator('.gtd-person-page');
      await profile.getByRole('heading', { name: 'Avery Chen' }).waitFor();
      await profile.getByLabel('Initials').waitFor();
      await verifyObsidianLink(profile.getByLabel('Actions for Avery Chen'), encodeURIComponent(avery.id), 'person-obsidian-menu');
      const find = profile.getByRole('button', { name: 'Find photo' });
      await find.press('Enter');
      const save = profile.getByRole('button', { name: 'Save selected photo' });
      await save.waitFor();
      assert.equal(await save.isDisabled(), true);
      assert.equal(await profile.getByRole('link', { name: /Photo source for / }).count(), 2);
      const unavailableThumbnail = await profile.locator('.gtd-person-candidate img').first().elementHandle();
      await page.waitForFunction(img => img.complete && img.naturalWidth === 0, unavailableThumbnail);
      await unavailableThumbnail.dispose();
      await profile.getByRole('radio', { name: 'Conference profile' }).press('Space');
      assert.equal(await save.isEnabled(), true);
      assert.equal(await profile.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await page.screenshot({ path: join(artifacts, `person-candidates-${width}.png`) });
      await find.press('Enter');
      await profile.getByText('No photo candidates found.', { exact: false }).waitFor();
      await profile.getByText('Brave Image Search is unavailable.', { exact: false }).waitFor();
      await profile.getByLabel('Choose image file').setInputFiles({ name: 'avery.gif', mimeType: 'image/gif', buffer: Buffer.from(avatarBase64, 'base64') });
      await profile.getByLabel('Photo source page (optional)').fill('https://example.test/staff/avery');
      // The stand-in's record keeps the saves of earlier widths.
      let saves = (await standIn.personWrites()).length;
      await profile.getByRole('button', { name: 'Save image' }).press('Enter');
      await profile.getByText('Photo saved in Obsidian.').waitFor();
      const image = profile.locator('.gtd-person-heading img');
      await image.waitFor();
      assert.equal(await image.evaluate(el => el.complete && el.naturalWidth === 1), true);
      // What GTD asked Obsidian to save, as hashes and categories: the chosen photo, with its source page, at the version GTD held.
      // Each step sends exactly one save; the check reads the one it sent.
      const lastSave = async () => {
        const writes = await standIn.personWrites();
        assert.equal(writes.length, ++saves, 'GTD sent one save');
        const { method, outcome, path, expectedHash, photoSha, sourceSha, bioSha } = writes.at(-1);
        return { method, outcome, note: path === avery.id, version: expectedHash, ...(photoSha && { photoSha, sourceSha }), ...(bioSha && { bioSha }) };
      };
      assert.deepEqual(await lastSave(), { method: 'savePersonAvatar', outcome: 'saved_locally_pending_sync', note: true, version: sha(averyNote),
        photoSha: sha(Buffer.from(avatarBase64, 'base64')), sourceSha: sha('https://example.test/staff/avery') });
      const stored = await readFile(join(vault, avery.id), 'utf8');
      await page.screenshot({ path: join(artifacts, `person-saved-${width}.png`) });
      let uncertainPhoto;
      const photoSaveRoute = '**/api/v1/plugins/gtd/rpc/savePersonAvatar';
      await page.route(photoSaveRoute, async route => {
        assert.equal(uncertainPhoto, undefined, 'An unconfirmed photo save must issue one request');
        uncertainPhoto = route.request().postDataJSON();
        await route.abort();
      });
      const file = profile.getByLabel('Choose image file');
      await file.setInputFiles({ name: 'review.gif', mimeType: 'image/gif', buffer: Buffer.from(avatarBase64, 'base64') });
      const saveImage = profile.getByRole('button', { name: 'Save image', exact: true });
      await saveImage.waitFor();
      await file.dispatchEvent('cancel');
      await profile.getByAltText('Selected image preview').waitFor();
      assert.equal(uncertainPhoto, undefined);
      await saveImage.press('Enter');
      await profile.getByRole('status').filter({ hasText: 'Save unconfirmed. Check the People note' }).waitFor();
      assert.ok(await saveImage.isDisabled());
      assert.ok(await file.isDisabled());
      assert.equal(uncertainPhoto.id, avery.id);
      assert.equal(uncertainPhoto.expectedHash, sha(stored));
      await profile.getByText(uncertainPhoto.operationId, { exact: false }).waitFor();
      await profile.getByText(uncertainPhoto.attachmentOperationId, { exact: false }).waitFor();
      await page.screenshot({ path: join(artifacts, `person-photo-unconfirmed-${width}.png`) });
      await page.unroute(photoSaveRoute);
      const draftBio = profile.getByRole('button', { name: 'Draft bio' });
      const editor = profile.getByRole('textbox', { name: 'Bio draft' });
      const saveBio = profile.getByRole('button', { name: 'Save bio' });
      await draftBio.press('Enter');
      await profile.getByText(/Public sources did not establish a bio/).waitFor();
      assert.equal(await saveBio.count(), 0);
      await draftBio.press('Enter');
      await editor.waitFor({ timeout: 90000 });
      assert.equal(await editor.evaluate(el => el === document.activeElement), true);
      assert.equal(await profile.getByRole('link', { name: /Synthetic council board/ }).getAttribute('href'), 'https://example.org/board/avery');
      assert.equal(await profile.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await page.screenshot({ path: join(artifacts, `person-bio-review-${width}.png`) });
      const path = join(vault, avery.id);
      assert.equal(await readFile(path, 'utf8'), stored);
      // What the bio form shows after a save: his text, whether Save bio is offered, Close or Cancel, the status as a screen
      // reader reads it, and the focus. A build that keeps his text (Plan 072) is checked; an earlier build's is recorded.
      const keeps = Object.hasOwn(bioPeople, 'bioRetryable');
      const bioWords = /^(Bio saved|The People note changed|This draft expired|Obsidian is busy|Could not|Save unconfirmed)/;
      const bioStatus = profile.locator('.gtd-person-bio').getByRole('status').filter({ hasText: bioWords });
      const shown = async (state) => {
        const open = await editor.count() > 0;
        const result = { state, width, open, text: open ? await editor.inputValue() : null, readOnly: open ? await editor.evaluate(el => el.readOnly) : null,
          save: await saveBio.count() > 0, close: await profile.getByRole('button', { name: 'Close' }).count() > 0,
          status: await bioStatus.count() ? (await bioStatus.first().ariaSnapshot()).split('\n')[0].replace(/^- /, '') : null,
          focus: await page.evaluate(() => { const el = document.activeElement; return el?.getAttribute('aria-label') ?? el?.textContent?.trim().slice(0, 40) ?? el?.tagName; }) };
        console.log(`person bio ${state} ${width}: ${JSON.stringify(result)}`);
        await page.screenshot({ path: join(artifacts, `person-bio-${state}-${width}.png`) });
        return result;
      };
      const settledBio = () => bioStatus.first().waitFor();
      const edited = stored + '\nVerified synthetic edit.\n';
      await writeFile(path, edited);
      const drafted = await editor.inputValue();
      await saveBio.press('Enter');
      // Nothing is saved after the note changed: GTD sends the version it drafted from, Obsidian refuses, the note keeps the edit, and the page says so.
      await settledBio();
      assert.deepEqual(await lastSave(), { method: 'savePersonBio', outcome: 'not_saved', note: true, version: sha(stored), bioSha: sha(drafted) },
        'Nothing is saved: GTD sent the draft at the old version');
      assert.equal(await readFile(path, 'utf8'), edited, 'Nothing is saved: the note keeps the edit');
      const changed = await shown('changed');
      assert.match(changed.status, /The People note changed/, 'Nothing is saved: the page says so');
      if (keeps) {
        assert.deepEqual({ ...changed, status: undefined, focus: undefined }, { state: 'changed', width, open: true, text: drafted, readOnly: true, save: false, close: true,
          status: undefined, focus: undefined });
        assert.equal(changed.status, 'status: The People note changed. Draft a new bio to review the current note. Your text is still here to copy.');
        assert.equal(await editor.evaluate(el => el === document.activeElement), true);
        await profile.getByRole('button', { name: 'Close' }).press('Enter');
        await profile.getByRole('button', { name: 'Draft bio' }).waitFor();
        // Close moves focus on the next frame.
        await page.waitForFunction(() => document.activeElement?.textContent === 'Draft bio', null, { timeout: 5000 });
      }
      // Obsidian busy: nothing is saved, his text stays, and saving again saves exactly that text (Plan 071, 072). The busy
      // answer comes from the page's route, not from GTD; that GTD keeps the draft is proven by the node tests and scenarios.
      await draftBio.press('Enter');
      await editor.waitFor({ timeout: 90000 });
      const editedBio = 'Avery Chen is a director of the North Shore Arts Council.';
      await editor.fill(editedBio);
      await page.route('**/api/v1/plugins/gtd/rpc/savePersonBio', route => route.fulfill({ json: { ok: true,
        result: { operationId: route.request().postDataJSON().operationId, outcome: 'not_saved', reason: 'busy' } } }));
      await saveBio.press('Enter');
      await settledBio();
      const busy = await shown('busy');
      await page.unroute('**/api/v1/plugins/gtd/rpc/savePersonBio');
      assert.equal(await readFile(path, 'utf8'), edited, 'Nothing is saved while Obsidian is busy');
      if (keeps) {
        assert.deepEqual(busy, { state: 'busy', width, open: true, text: editedBio, readOnly: false, save: true, close: false,
          status: 'status: Obsidian is busy, so the bio was not saved. Save it again in a moment.', focus: 'Save bio' });
        await saveBio.press('Enter');
      } else {
        if (bioSaved.shape.reason.unwrap().options.includes('busy')) assert.match(busy.status, /Obsidian is busy, so the bio was not saved\. Draft it again in a moment\./);
        await draftBio.press('Enter');
        await editor.waitFor({ timeout: 90000 });
        await editor.fill(editedBio);
        await saveBio.press('Enter');
      }
      await profile.getByText('Bio saved in Obsidian.').waitFor();
      await profile.getByText(editedBio, { exact: true }).waitFor();
      assert.equal(await profile.getByLabel('Public organization or context').inputValue(), 'North Shore Arts Council');
      assert.deepEqual(await lastSave(), { method: 'savePersonBio', outcome: 'saved_locally_pending_sync', note: true, version: sha(edited),
        bioSha: sha(editedBio) });
      await shown('saved');
      // An unconfirmed save: his text stays to copy, no save is offered, and after Close Draft bio waits for a reload. The
      // answer comes from the page's route, not from GTD.
      const savedNote = await readFile(path, 'utf8');
      await draftBio.press('Enter');
      await editor.waitFor({ timeout: 90000 });
      await editor.fill('Avery Chen chairs the North Shore Arts Council.');
      let receipt;
      await page.route('**/api/v1/plugins/gtd/rpc/savePersonBio', route => { receipt = route.request().postDataJSON().operationId;
        return route.fulfill({ json: { ok: true, result: { operationId: receipt, outcome: 'uncertain' } } }); });
      await saveBio.press('Enter');
      await settledBio();
      const unconfirmed = await shown('unconfirmed');
      await page.unroute('**/api/v1/plugins/gtd/rpc/savePersonBio');
      assert.equal(await readFile(path, 'utf8'), savedNote, 'Nothing is saved by the page\'s answer');
      if (keeps) {
        assert.deepEqual({ ...unconfirmed, focus: undefined }, { state: 'unconfirmed', width, open: true, text: 'Avery Chen chairs the North Shore Arts Council.', readOnly: true,
          save: false, close: true, status: `status: Save unconfirmed. Check Obsidian receipt ${receipt}. Your text is still here to copy.`, focus: undefined });
        assert.equal(await editor.evaluate(el => el === document.activeElement), true);
        await profile.getByRole('button', { name: 'Close' }).press('Enter');
        const receiptLine = profile.getByText(`Save unconfirmed. Check Obsidian receipt ${receipt}.`, { exact: true });
        await receiptLine.waitFor();
        assert.equal(await draftBio.isDisabled(), true);
        // Draft bio is held, so Close leaves focus on the receipt rather than losing it.
        await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'status', null, { timeout: 5000 });
        assert.equal(await receiptLine.evaluate(el => el === document.activeElement), true);
      }
      assert.equal(await profile.evaluate(el => el.scrollWidth > el.clientWidth), false);
      // With Obsidian unreachable, the directory, pills and person page show GTD's copy unchanged.
      await cli('plugin', 'disable', 'obsidian', '--json');
      await page.reload();
      await profile.getByRole('heading', { name: 'Avery Chen' }).waitFor();
      await profile.getByText(editedBio, { exact: true }).waitFor();
      await image.waitFor();
      await page.screenshot({ path: join(artifacts, `person-unreachable-${width}.png`) });
      directoryState = 'ready';
      await profile.getByRole('link', { name: 'People', exact: true }).press('Enter');
      await link(/^Avery Chen/).locator('img').waitFor();
      await link('Areas').press('Enter');
      await openLearning();
      await link('Learn woodworking').press('Enter');
      await heading('Learn woodworking').waitFor();
      const projectPerson = people().getByRole('link', { name: 'Avery Chen', exact: true });
      await projectPerson.scrollIntoViewIfNeeded();
      await projectPerson.locator('img').waitFor();
      assert.equal(await projectPerson.getAttribute('href'), href);
      await projectPerson.press('Enter');
      await image.waitFor();
      assert.equal(await profile.evaluate(el => el.scrollWidth > el.clientWidth), false);
      await profile.getByText(editedBio, { exact: true }).waitFor();
      await cli('plugin', 'enable', 'obsidian', '--json');
      const nestedRoute = Buffer.from(JSON.stringify([avery.source, averyReference])).toString('base64url');
      await page.goto(`${base}/plugins/gtd/people/${nestedRoute}`);
      await profile.getByText('Could not open this People note.').waitFor();
      assert.equal(await profile.getByRole('heading', { name: 'Meeting notes' }).count(), 0);
      assert.deepEqual(errors, []);
      console.log(`person-avatar and bio ${width}: rendered and checked with a synthetic vault and research agent`);
      await page.close();
      continue;
    }
    if (mode === 'people-directory') {
      const tabs = nav.getByRole('navigation', { name: 'GTD views' });
      assert.deepEqual(await tabs.getByRole('link').allTextContents(), ['Areas', 'Actions', 'People', 'History', 'Obsidian']);
      await link('People').press('Enter');
      await heading('People').waitFor();
      assert.equal(await link('People').getAttribute('aria-current'), 'page');
      await nav.getByText('Could not load People.', { exact: false }).waitFor();
      directoryState = 'waiting';
      await nav.getByRole('button', { name: 'Retry', exact: true }).press('Enter');
      await nav.getByText('GTD is waiting to copy your People profiles from Obsidian. Some notes need attention: a People note GTD cannot read.', { exact: false }).waitFor();
      await page.screenshot({ path: join(artifacts, `people-waiting-${width}.png`) });
      directoryState = 'empty';
      await nav.getByRole('button', { name: 'Retry', exact: true }).press('Enter');
      await nav.getByText('No People notes found.').waitFor();
      directoryState = 'ready';
      await link('Areas').press('Enter');
      await heading('Areas').waitFor();
      await link('People').press('Enter');
      await heading('People').waitFor();
      const averyLink = link(/^Avery Chen/);
      const avatar = averyLink.locator('img');
      await avatar.waitFor();
      assert.equal(await avatar.evaluate(el => getComputedStyle(el).borderRadius), '50%');
      assert.equal(await link('Jo Example').locator('.gtd-person-avatar').textContent(), 'JE');
      await averyLink.focus();
      assert.ok(await averyLink.evaluate(el => el.matches(':focus-visible')));
      await page.screenshot({ path: join(artifacts, `people-index-${width}.png`) });
      const averyHref = await averyLink.getAttribute('href');
      const nextPage = nav.getByRole('button', { name: 'Next', exact: true });
      const previousPage = nav.getByRole('button', { name: 'Previous', exact: true });
      assert.ok(await previousPage.isDisabled());
      await nextPage.press('Enter');
      const longLink = link(/^Ana María Lee/);
      await longLink.waitFor();
      assert.equal(await longLink.getAttribute('href'),
        `/plugins/gtd/people/${Buffer.from(JSON.stringify(['one', longPerson.id])).toString('base64url')}`);
      assert.ok(await nextPage.isDisabled());
      assert.ok(await heading('People').evaluate(node => node === document.activeElement));
      assert.ok(await nav.evaluate(node => node.scrollWidth === node.clientWidth));
      await page.screenshot({ path: join(artifacts, `people-continuation-${width}.png`) });
      await previousPage.press('Enter');
      await averyLink.waitFor();
      assert.equal(await averyLink.getAttribute('href'), averyHref);
      const areaFilter = nav.getByLabel('Filter by area of focus');
      await areaFilter.press('Enter');
      const areaOptions = nav.getByRole('group', { name: 'Area of Focus' });
      await areaOptions.getByRole('radio', { name: 'Home', exact: true }).press('Space');
      await nav.getByText('No people linked to this Area.').waitFor();
      await areaOptions.getByRole('radio', { name: 'Learning', exact: true }).press('Space');
      await averyLink.waitFor();
      assert.equal(await link('Jo Example').count(), 0);
      assert.equal(await nextPage.count(), 0);
      assert.equal(await areaFilter.getAttribute('data-filter-active'), 'true');
      await page.screenshot({ path: join(artifacts, `people-area-filter-${width}.png`) });
      const allAreas = areaOptions.getByRole('radio', { name: 'All Areas' });
      await allAreas.press('Space');
      await link('Jo Example').waitFor();
      await allAreas.press('Escape');
      assert.equal(await areaFilter.getAttribute('data-filter-active'), null);
      await averyLink.press('Enter');
      await nav.getByText('GTD is waiting to copy your People profiles', { exact: false }).waitFor();
      personWaiting = false;
      await nav.getByRole('button', { name: 'Retry', exact: true }).press('Enter');
      await heading('Avery Chen').waitFor();
      await nav.getByText('Could not load relationships.', { exact: false }).waitFor();
      relationshipFailure = false;
      await nav.getByRole('button', { name: 'Retry relationships' }).press('Enter');
      const related = nav.getByRole('region', { name: 'Related Areas and projects' });
      await related.getByText('Workshop coordinator').waitFor();
      await related.getByText('Trainer').waitFor();
      await page.screenshot({ path: join(artifacts, `person-relationships-${width}.png`) });
      await related.getByRole('link', { name: 'Learn woodworking' }).press('Enter');
      await heading('Learn woodworking').waitFor();
      const relationshipLink = people().getByRole('link', { name: 'Avery Chen' });
      await relationshipLink.scrollIntoViewIfNeeded();
      await relationshipLink.locator('img').waitFor();
      await relationshipLink.press('Enter');
      await heading('Avery Chen').waitFor();
      await link('Learning').press('Enter');
      await heading('Learning').waitFor();
      await relationshipLink.scrollIntoViewIfNeeded();
      await relationshipLink.locator('img').waitFor();
      await areasCrumb.press('Enter');
      await heading('Areas').waitFor();
      await link('Actions').press('Enter');
      await heading('Actions').waitFor();
      await link('People').press('Enter');
      await link('Jo Example').press('Enter');
      await nav.getByText('No Area or project relationships recorded.').waitFor();
      await nav.getByText("This person's People note is missing. GTD shows the last copy it made.").waitFor();
      await page.screenshot({ path: join(artifacts, `person-note-missing-${width}.png`) });
    } else if (mode === 'people-relationships') {
      await openLearning();
      const section = people();
      const toggle = section.getByRole('button', { name: 'Relationships' });
      await section.getByText('Workshop coordinator').waitFor();
      assert.ok(await section.getByText('Jo Example').isVisible());
      assert.equal(await section.getByRole('button').count(), 1);
      await toggle.focus();
      assert.ok(await toggle.evaluate(el => el.matches(':focus-visible')));
      await toggle.press('Enter');
      assert.equal(await section.getByText('Jo Example').isVisible(), false);
      await toggle.press('Space');
      await section.getByText('Jo Example').waitFor();
      await page.screenshot({ path: join(artifacts, `people-relationships-${width}.png`) });
      await link('Learn woodworking').press('Enter');
      await people().getByText('Trainer', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, `project-people-relationships-${width}.png`) });
      publish(1);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await people().getByText(/GTD is waiting to import your People and their roles from Obsidian\. Some notes need attention: a Relationships table GTD cannot read exactly\./).waitFor();
      await switchArea('Home');
      await people().getByText('No relationships recorded.').waitFor();
      await switchArea('Folder');
      await people().getByText('This Area needs an Obsidian note to store relationships.').waitFor();
    } else if (mode === 'action-contexts') {
      contextsFailure = true;
      await link('Actions').press('Enter');
      await heading('Actions').waitFor();
      const contextsWarning = nav.getByRole('status').filter({ hasText: 'Some contexts could not be loaded. Use Refresh to try again.' });
      await contextsWarning.waitFor();
      await nav.getByText('Measure boards', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, `contexts-unavailable-actions-${width}.png`) });
      contextsFailure = false;
      await nav.getByRole('button', { name: 'Refresh', exact: true }).click();
      await contextsWarning.waitFor({ state: 'detached' });
      await nav.getByText('Measure boards', { exact: true }).waitFor();
      await nav.getByText('Call the library', { exact: true }).waitFor();
      const projectAction = nav.getByRole('listitem').filter({ hasText: 'Measure boards' }).first();
      await projectAction.getByText('In progress', { exact: true }).waitFor();
      await projectAction.getByRole('link', { name: 'Learning' }).waitFor();
      await projectAction.getByRole('link', { name: title }).waitFor();
      const pillColor = locator => locator.evaluate(el => getComputedStyle(el).borderTopColor);
      assert.equal(await pillColor(projectAction.locator('.gtd-context-pill')), 'rgb(124, 58, 237)');
      assert.equal(await nav.getByText('Pick up tools', { exact: true }).count(), 0);
      const filterTrigger = nav.getByLabel('Filter by actions', { exact: true });
      await filterTrigger.press('Enter');
      const filters = nav.getByRole('group', { name: 'actions', exact: true });
      await filters.getByRole('radio', { name: 'In progress' }).press('Space');
      await projectAction.waitFor();
      assert.equal(await nav.getByText('Call the library', { exact: true }).count(), 0);
      await filters.getByRole('radio', { name: 'Next Actions' }).press('Space');
      await nav.getByText('Call the library', { exact: true }).waitFor();
      await filters.getByRole('checkbox', { name: 'Errands' }).press('Space');
      await nav.getByText('No matching actions.').waitFor();
      await filters.getByRole('radio', { name: 'All Actions' }).press('Space');
      await nav.getByText('Pick up tools', { exact: true }).waitFor();
      await filters.getByRole('checkbox', { name: 'Deep Work' }).press('Space');
      await nav.getByText('Measure boards', { exact: true }).waitFor();
      assert.equal(await nav.getByText('Call the library', { exact: true }).count(), 0);
      await filters.getByRole('checkbox', { name: 'No context' }).press('Space');
      await nav.getByText('Call the library', { exact: true }).waitFor();
      assert.equal(await pillColor(filters.getByText('Deep Work', { exact: true })), 'rgb(124, 58, 237)');
      await page.screenshot({ path: join(artifacts, `context-filter-${width}.png`) });
      await filters.getByRole('checkbox', { name: 'No context' }).press('Escape');
      assert.equal(await filterTrigger.evaluate(el => el.matches(':focus')), true);
      assert.equal(await filters.isVisible(), false);
      actionBrowseFailure = true;
      await nav.getByRole('button', { name: 'Refresh', exact: true }).click();
      await nav.getByRole('alert').waitFor();
      actionBrowseFailure = false; actionBrowseEmpty = true;
      await nav.getByRole('button', { name: 'Refresh', exact: true }).click();
      await nav.getByText('No matching actions.').waitFor();
      actionBrowseEmpty = false;
      await nav.getByRole('button', { name: 'Refresh', exact: true }).click();
      await link(title).first().press('Enter');
      await heading(title).waitFor();
      const actions = nav.getByRole('region', { name: 'Actions' });
      const action = actions.locator('.gtd-action-row').filter({ hasText: 'Bring the workshop plan for Avery and Sam' });
      const form = action.getByRole('link', { name: 'workshop plan' });
      assert.equal(await form.getAttribute('href'), 'https://example.com/plan');
      const person = action.getByRole('list', { name: 'People' }).getByRole('link', { name: 'Avery Chen', exact: true });
      assert.equal(await person.getAttribute('href'), '/plugins/gtd/people/' + Buffer.from(JSON.stringify([avery.source, avery.id])).toString('base64url'));
      assert.equal(await action.getByRole('list', { name: 'People' }).getByRole('link').count(), 1);
      assert.equal(await pillColor(action.getByRole('list', { name: 'Contexts' }).getByText('Errands', { exact: true })), 'rgb(234, 88, 12)');
      await action.getByRole('checkbox').focus();
      for (const next of [form, person]) {
        await page.keyboard.press('Tab');
        assert.equal(await next.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).outlineStyle !== 'none'), true);
      }
      await page.screenshot({ path: join(artifacts, `action-text-${width}.png`) });
      await actions.getByLabel('Options for action Pack the tools').press('Enter');
      await menuItem('Edit…').click();
      await waitForFocus(actions.getByRole('textbox', { name: 'Edit action' }));
      assert.deepEqual(contextEdits, [], 'Selecting a portaled menu item must not toggle its action row');
      await actions.locator('.gtd-context-picker summary').press('Enter');
      await actions.getByRole('checkbox', { name: 'Anna', exact: true }).press('Space');
      await actions.getByRole('checkbox', { name: 'Errands', exact: true }).check();
      await actions.getByRole('button', { name: 'Save', exact: true }).click();
      await actions.getByText('Action updated.').waitFor();
      assert.deepEqual(contextEdits.at(-1)?.contexts, ['Anna', 'Errands']);
      assert.equal(await pillColor(actions.locator('.gtd-context-pill').getByText('Anna', { exact: true })), 'rgb(219, 39, 119)');
      contextsFailure = true;
      await page.reload();
      await heading(title).waitFor();
      await actions.getByRole('button', { name: 'Add action', exact: true }).click();
      await actions.locator('.gtd-context-picker summary').press('Enter');
      const unavailable = actions.locator('.gtd-context-picker').getByRole('status').filter({ hasText: 'Could not load contexts.' });
      await unavailable.waitFor();
      assert.equal(await actions.getByRole('checkbox', { name: 'Anna', exact: true }).count(), 0);
      await page.screenshot({ path: join(artifacts, `contexts-unavailable-picker-${width}.png`) });
      contextsFailure = false;
      await unavailable.getByRole('button', { name: 'Retry', exact: true }).press('Enter');
      await actions.getByRole('checkbox', { name: 'Anna', exact: true }).waitFor();
      contextPickerEmpty = true;
      await page.reload();
      await heading(title).waitFor();
      await actions.getByRole('button', { name: 'Add action', exact: true }).click();
      await actions.locator('.gtd-context-picker summary').press('Enter');
      await actions.getByText('Create context notes', { exact: false }).waitFor();
    } else if (mode === 'project-status') {
      const header = nav.locator('.gtd-page-heading');
      const badge = header.locator('.gtd-project-status');
      const pathFor = id => `/plugins/gtd/projects/${Buffer.from(JSON.stringify([ref.source, id])).toString('base64url')}`;
      const verifyBadge = async ({ title, status, label }) => {
        const titleHeading = heading(title);
        await titleHeading.waitFor();
        assert.equal(await badge.innerText(), label);
        assert.equal(await titleHeading.getByText(label, { exact: true }).count(), 0);
        assert.equal(await badge.locator('svg[aria-hidden="true"]').count(), status === 'done' ? 1 : 0);
        const overflow = header.getByLabel(`Actions for project ${title}`, { exact: true });
        const titleLines = await titleHeading.evaluate(el => [...el.getClientRects()].map(rect => rect.toJSON()));
        const lastLine = titleLines.at(-1);
        const pill = await badge.boundingBox();
        const menu = await overflow.boundingBox();
        const row = await header.boundingBox();
        assert.ok(Math.abs(menu.x + menu.width - row.x - row.width) < 1);
        assert.ok(pill.x + pill.width <= menu.x && pill.y >= row.y && pill.y + pill.height <= row.y + row.height);
        if (status === 'active' || (status === 'done' && width === 1280)) {
          assert.ok(pill.x >= lastLine.right && pill.x - lastLine.right <= 12);
          assert.ok(pill.y < lastLine.bottom && pill.y + pill.height > lastLine.top);
        }
        if (status === 'someday' && width === 390) assert.ok(titleLines.length > 1);
        return overflow;
      };
      await heading('Areas').waitFor();
      assert.equal(await badge.count(), 0);
      await openLearning();
      assert.equal(await badge.count(), 0);
      const done = statusProjects.find(project => project.status === 'done');
      await filter.press('Enter');
      await nav.getByRole('radio', { name: 'Done', exact: true }).press('Space');
      await page.keyboard.press('Escape');
      await link(done.title).press('Enter');
      const overflow = await verifyBadge(done);
      assert.ok(await heading(done.title).evaluate(el => el.matches(':focus')));
      await page.keyboard.press('Tab');
      assert.ok(await overflow.evaluate(el => el.matches(':focus-visible')));
      await page.keyboard.press('Enter');
      await nav.getByRole('button', { name: 'Archive linked threads', exact: true }).waitFor();
      await page.keyboard.press('Escape');
      assert.ok(await overflow.evaluate(el => el.matches(':focus')));
      const donePalette = await badge.evaluate(el => getComputedStyle(el).backgroundColor);
      await page.screenshot({ path: join(artifacts, `project-status-done-${width}.png`) });
      for (const project of statusProjects) {
        await page.goto(`${base}${pathFor(project.id)}`);
        await verifyBadge(project);
        if (project.status !== 'done') assert.notEqual(await badge.evaluate(el => getComputedStyle(el).backgroundColor), donePalette);
        if (project.status === 'someday') await page.screenshot({ path: join(artifacts, `project-status-long-${width}.png`) });
      }
      // A Done Project made Done before GTD recorded why says nothing of it; each recorded Done says how, in GTD's words.
      const reason = nav.locator('.gtd-done-reason');
      await page.goto(`${base}${pathFor(done.id)}`);
      await verifyBadge(done);
      assert.equal(await reason.count(), 0);
      for (const [index, project] of doneReasons.entries()) {
        await page.goto(`${base}${pathFor(project.id)}`);
        await verifyBadge({ ...project, label: 'Done' });
        assert.equal(await reason.innerText(), project.done.words);
        // An agent's thread is linked, not named, and opens in BB.
        if (project.done.threadId) assert.equal(await reason.getByRole('link', { name: 'a thread', exact: true }).getAttribute('href'),
          `/threads/${project.done.threadId}`);
        else assert.equal(await reason.getByRole('link').count(), 0);
        assert.equal(await nav.evaluate(el => el.scrollWidth > el.clientWidth), false);
        await page.screenshot({ path: join(artifacts, `project-done-reason-${index + 1}-${width}.png`) });
      }
      console.log(`project-status ${width}: done reasons as read: ${JSON.stringify(doneReasons.map(project => project.done.words))}`);
      await page.goto(`${base}${pathFor('Projects/Removed.md')}`);
      await nav.getByText('This project is unavailable in the current inventory.').waitFor();
      assert.equal(await badge.count(), 0);
    } else if (mode === 'browser-flow') {
      await heading('Areas').waitFor();
      const header = nav.locator('.gtd-page-header');
      const indexHeader = await header.boundingBox();
      const indexTitle = await heading('Areas').boundingBox();
      await link('Learning').getByText('1 project', { exact: true }).waitFor();
      await link('Home').getByText('0 projects', { exact: true }).waitFor();
      await link('Empty Area').getByText('0 projects', { exact: true }).waitFor();
      const count = await link('Learning').getByText('1 project', { exact: true }).boundingBox();
      const chevron = await link('Learning').locator('svg').boundingBox();
      assert.ok(Math.abs(chevron.x - count.x - count.width - 8) < 1);
      assert.ok(await nav.locator('.gtd-rows').evaluate(list => list.scrollWidth === list.clientWidth));
      await page.screenshot({ path: join(artifacts, `areas-index-${width}.png`) });
      const emptyHref = await link('Empty Area').getAttribute('href');
      await openLearning();
      const areaUrl = page.url();
      assert.equal((await header.boundingBox()).height, indexHeader.height);
      assert.equal((await heading('Learning').boundingBox()).y, indexTitle.y);
      assert.equal(await heading('Learning').evaluate(el => el.matches(':focus')), true);
      assert.equal(await nav.getByRole('combobox', { name: 'Area', exact: true }).count(), 0);
      assert.equal(await nav.getByRole('navigation', { name: 'Switch Area' }).count(), 0);
      assert.equal(await link('Home').count(), 0);
      await link('Learn woodworking').waitFor();
      await link('Practice plan').waitFor();
      // The Area lists every thread GTD records for it, archived ones included, without asking for more.
      await archivedLink('Past practice plan').waitFor();
      assert.equal(await link('Choose tools').isVisible(), false);
      await threadFilter.press('Enter');
      const active = nav.getByRole('checkbox', { name: 'Active' });
      const archived = nav.getByRole('checkbox', { name: 'Archived' });
      assert.equal(await active.isChecked(), true);
      assert.equal(await archived.isChecked(), true);
      await page.keyboard.press('Tab');
      assert.equal(await active.evaluate(el => el.matches(':focus-visible')), true);
      await page.keyboard.press('Tab');
      assert.equal(await archived.evaluate(el => el.matches(':focus-visible')), true);
      await page.keyboard.press('Space');
      await archivedLink('Past practice plan').waitFor({ state: 'hidden' });
      await link('Practice plan').waitFor();
      assert.equal(await active.isDisabled(), true);
      await page.keyboard.press('Space');
      await archivedLink('Past practice plan').waitFor();
      await link('Practice plan').waitFor();
      await page.screenshot({ path: join(artifacts, `area-thread-filter-${width}.png`) });
      await active.click();
      assert.equal(await link('Practice plan').isVisible(), false);
      await page.keyboard.press('Escape');
      await page.screenshot({ path: join(artifacts, `area-home-${width}.png`) });
      await filter.focus();
      await page.keyboard.press('Enter');
      assert.equal(await nav.getByRole('radio', { name: 'Active' }).isChecked(), true);
      await page.keyboard.press('Tab');
      assert.equal(await nav.getByRole('radio', { name: 'Active' }).evaluate(el => el.matches(':focus-visible')), true);
      await page.keyboard.press('ArrowRight');
      await link('Build a bench').waitFor();
      assert.equal(await link('Learn woodworking').isVisible(), false);
      await page.keyboard.press('Escape');
      assert.equal(await filter.evaluate(el => el.matches(':focus')), true);
      await switchArea('Home');
      await nav.getByText('No someday projects in this Area.').waitFor();
      await filter.click();
      assert.equal(await nav.getByRole('radio', { name: 'Someday' }).isChecked(), true);
      await nav.getByRole('radio', { name: 'Done' }).click();
      await link('Find a hammer').waitFor();
      await nav.getByRole('radio', { name: 'All' }).click();
      await page.keyboard.press('Escape');
      await switchArea('Learning');
      await link(/Restore a plane Deferred/).waitFor();
      const deferredHref = await link(/Restore a plane Deferred/).getAttribute('href');
      await filter.click();
      assert.equal(await nav.getByRole('radio', { name: 'All' }).isChecked(), true);
      await page.screenshot({ path: join(artifacts, `project-filter-${width}.png`) });
      await page.keyboard.press('Escape');
      const project = link(/Learn woodworking Active/);
      const projectHref = await project.getAttribute('href');
      assert.match(projectHref, /^\/plugins\/gtd\/projects\/[^/]+$/);
      await project.focus();
      await page.keyboard.press('Enter');
      await heading('Learn woodworking').waitFor();
      // Open threads first, then archived, each newest first; one BB's sidebar has not loaded shows GTD's copy and date.
      const projectThreads = nav.getByRole('region', { name: 'Threads', exact: true }).getByRole('list');
      await archivedLink('Earlier rehearsal').waitFor();
      assert.deepEqual(await projectThreads.getByRole('link').allTextContents(),
        ['Practice joints', 'Choose tools', 'Archived rehearsal', 'Earlier rehearsal']);
      assert.equal(await projectThreads.getByRole('listitem').last().textContent(), 'Earlier rehearsalArchivedMay 6, 2025');
      assert.equal(await nav.getByRole('button', { name: /Show more archived threads/ }).count(), 0);
      const copyRow = archivedLink('Earlier rehearsal');
      const copyBounds = await copyRow.locator('..').boundingBox();
      assert.ok(copyBounds && copyBounds.x >= 0 && copyBounds.x + copyBounds.width <= width);
      await page.screenshot({ path: join(artifacts, `project-archived-${width}.png`) });
      await threadFilter.press('Enter');
      assert.equal(await active.isChecked(), true);
      assert.equal(await archived.isChecked(), true);
      await page.keyboard.press('Tab');
      assert.equal(await active.evaluate(el => el.matches(':focus-visible')), true);
      await page.keyboard.press('Tab');
      assert.equal(await archived.evaluate(el => el.matches(':focus-visible')), true);
      await page.keyboard.press('Space');
      await archivedLink('Archived rehearsal').waitFor({ state: 'hidden' });
      assert.equal(await archivedLink('Earlier rehearsal').count(), 0);
      await link('Choose tools').waitFor();
      assert.equal(await active.isDisabled(), true);
      await page.screenshot({ path: join(artifacts, `thread-filter-${width}.png`) });
      await page.keyboard.press('Space');
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Space');
      assert.equal(await archived.isDisabled(), true);
      assert.equal(await link('Choose tools').isVisible(), false);
      await archivedLink('Earlier rehearsal').waitFor();
      await page.keyboard.press('Escape');
      assert.equal(await threadFilter.evaluate(el => el.matches(':focus')), true);
      // The copy row opens the thread in BB from the keyboard.
      for (let step = 0; step < 4 && !await copyRow.evaluate(el => el.matches(':focus')); step++) await page.keyboard.press('Tab');
      assert.equal(await copyRow.evaluate(el => el.matches(':focus-visible')), true);
      assert.notEqual(await copyRow.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
      await page.keyboard.press('Enter');
      await page.waitForURL('**/threads/fixture4');
      await page.getByTestId('app-page-header-content-row').getByText('Earlier rehearsal', { exact: true }).waitFor();
      await page.goBack();
      await heading('Learn woodworking').waitFor();
      await page.goBack();
      await page.waitForURL(areaUrl);
      await heading('Learning').waitFor();
      await link(/Restore a plane Deferred/).waitFor();
      await page.goForward();
      await heading('Learn woodworking').waitFor();
      await breadcrumbs.getByRole('link', { name: 'Learning' }).click();
      await heading('Learning').waitFor();
      await areasCrumb.press('Enter');
      await heading('Areas').waitFor();
      assert.equal(await breadcrumbs.count(), 0);
      await page.goto(new URL(projectHref, base).href);
      await heading('Learn woodworking').waitFor();
      await link('Choose tools').waitFor();
      await page.goto(new URL(deferredHref, base).href);
      await heading('Restore a plane').waitFor();
      await nav.getByText('No threads', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, `project-empty-threads-${width}.png`) });
      // Before GTD has recorded its links, and when the read fails.
      linkedThreadsState = 'waiting';
      await page.reload();
      await nav.getByText('GTD is still recording which threads belong here.', { exact: true }).waitFor();
      assert.equal(await nav.getByText('No threads', { exact: true }).count(), 0);
      await page.screenshot({ path: join(artifacts, `project-threads-waiting-${width}.png`) });
      linkedThreadsState = 'error';
      await page.reload();
      await nav.getByRole('alert').getByText('Linked threads could not load.', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, `project-threads-error-${width}.png`) });
      linkedThreadsState = 'ready';
      await nav.getByRole('button', { name: 'Retry linked threads' }).press('Enter');
      await nav.getByText('No threads', { exact: true }).waitFor();
      assert.ok(await heading('Restore a plane').evaluate(el => el.matches(':focus')));
      await page.goto(new URL(emptyHref, base).href);
      await heading('Empty Area').waitFor();
      await nav.getByText('No projects in this Area yet.').waitFor();
      await nav.getByText('No threads', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, `area-empty-threads-${width}.png`) });
      await threadFilter.click();
      assert.equal(await archived.isEnabled(), true);
      await page.goto(`${base}/plugins/gtd/projects`);
      await heading('Areas').waitFor();
      await link('Empty Area').waitFor();
    } else if (mode === 'normal') {
      await openLearning();
      await nav.getByLabel('Actions for Area Learning', { exact: true }).waitFor();
      const areaThreads = nav.getByRole('region', { name: 'Threads', exact: true });
      const newAreaThread = areaThreads.getByRole('button', { name: 'New thread for Area Learning' });
      await newAreaThread.focus();
      await page.keyboard.press('Tab');
      assert.equal(await threadFilter.evaluate(el => el.matches(':focus-visible')), true);
      await page.keyboard.press('Tab');
      assert.equal(await nav.getByRole('button', { name: 'Refresh GTD' }).count(), 0);
      assert.equal(await threadFilter.evaluate(el => el.matches(':focus')), false);
      const plus = nav.getByRole('button', { name: 'New thread for Learn woodworking' });
      await page.keyboard.press('Tab'); await plus.focus();
      assert.notEqual(await plus.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
      if (width === 390) assert.ok(await plus.evaluate(el => el.getBoundingClientRect().height >= 44));
      await page.screenshot({ path: join(artifacts, `focus-${width}.png`) });
      const projectMenu = nav.getByLabel('Actions for project Learn woodworking');
      await projectMenu.focus();
      await page.keyboard.press('Enter');
      assert.equal(await menuItem('Rename').count(), 0);
      const markDone = menuItem('Mark as done');
      await focusMenuItem(markDone);
      await page.keyboard.press('Enter');
      const confirm = page.getByRole('dialog', { name: 'Mark as done', exact: true });
      await confirm.waitFor();
      await waitForFocus(confirm.getByRole('button', { name: 'Cancel' }));
      await page.keyboard.press('Escape');
      await confirm.waitFor({ state: 'hidden' });
      await waitForFocus(projectMenu);
      assert.deepEqual(projectChanges, []);
      await link('Learn woodworking').click();
      const projectUrl = page.url();
      await heading('Learn woodworking').waitFor();
      await link('Choose tools').waitFor();
      await nav.getByRole('button', { name: 'Actions for Choose tools' }).focus();
      await page.keyboard.press('Enter');
      await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
      const nativeInput = page.getByRole('textbox', { name: 'Thread name' });
      await nativeInput.waitFor();
      await page.screenshot({ path: join(artifacts, `host-rename-${width}.png`) });
      await page.keyboard.press('Escape');
      await nativeInput.waitFor({ state: 'hidden' });
      // Native thread action submenu is the association/reassignment/unlink surface.
      await nav.getByRole('button', { name: 'Actions for Choose tools' }).click();
      await page.getByRole('menuitem', { name: /GTD project/ }).click();
      await page.getByRole('menuitem', { name: 'No GTD project', exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, `association-${width}.png`) });
      await page.getByRole('menuitem', { name: 'No GTD project', exact: true }).click();
      await link('Choose tools').waitFor({ state: 'hidden' });
      await areasCrumb.click();
      await heading('Areas').waitFor();
      await nav.getByText('Thread associations', { exact: true }).click();
      await nav.getByText('Unassigned threads (1)', { exact: true }).waitFor();
      await nav.getByText('Unassigned threads (1)', { exact: true }).click();
      await nav.getByRole('button', { name: 'Actions for Choose tools' }).click();
      await page.getByRole('menuitem', { name: /GTD project/ }).click();
      await page.getByRole('menuitem', { name: 'Learn woodworking', exact: true }).click();
      await nav.getByText('Unassigned threads (0)', { exact: true }).waitFor();
      await link('Learning').click();
      await link('Learn woodworking').click();
      await link('Choose tools').click();
      await page.waitForURL('**/threads/fixture1');
      await page.getByTestId('app-page-header-content-row').getByText('Choose tools', { exact: true }).waitFor();
      await nav.waitFor({ state: 'hidden' });
      await openSidebar();
      await assertSavedSort();
      await page.goto(projectUrl);
      await heading('Learn woodworking').waitFor();
      await page.reload();
      await heading('Learn woodworking').waitFor();
      const create = nav.getByRole('button', { name: 'New thread for Learn woodworking' }); await create.focus(); await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
      await page.waitForURL('**/threads/fixture1');
      assert.equal(creations, 1);
    } else if (native) {
      await openLearning();
      await link('Learn woodworking').focus();
      await page.waitForResponse(async response =>
        response.url().endsWith('/rpc/inventoryRevision') && typeof (await response.json()).result === 'string');
      assert.equal(await link('Legacy label').count(), 0);
      const someday = join(vault, 'Projects/Someday/Learn woodworking.md');
      await writeFile(join(vault, ref.id), projectNote('Edited in vault'));
      await rename(join(vault, ref.id), someday);
      await link('Learn woodworking').waitFor({ state: 'hidden' });
      assert.ok(await heading('Learning').evaluate(el => el.matches(':focus')));
      await filter.click();
      await nav.getByRole('radio', { name: 'Someday' }).click();
      await page.keyboard.press('Escape');
      await link('Learn woodworking').waitFor();
      assert.equal(await link('Edited in vault').count(), 0);
      await rename(someday, join(vault, ref.id));
      await link('Learn woodworking').waitFor({ state: 'hidden' });
      await filter.click();
      await nav.getByRole('radio', { name: 'Active' }).click();
      await page.keyboard.press('Escape');
      await link('Learn woodworking').waitFor();
      const added = join(vault, 'Projects/New.md');
      const outside = join(vault, 'Elsewhere/New.md');
      const renamed = join(vault, 'Projects/Renamed.md');
      await writeFile(added, projectNote('Created in vault'));
      await link('New').waitFor();
      await rename(added, outside);
      await link('New').waitFor({ state: 'hidden' });
      await rename(outside, renamed);
      await link('Renamed').waitFor();
      const href = await link('Renamed').getAttribute('href');
      assert.deepEqual(JSON.parse(Buffer.from(href.split('/').at(-1), 'base64url').toString()), ['one', 'Projects/Renamed.md']);
      await unlink(renamed);
      await link('Renamed').waitFor({ state: 'hidden' });
      await page.screenshot({ path: join(artifacts, `native-refresh-${width}.png`) });
      await switchArea();
      const areaNote = join(vault, 'Areas/Workshop.md');
      const renamedArea = join(vault, 'Areas/Studio.md');
      await writeFile(areaNote, '# Workshop');
      await link('Workshop').waitFor();
      await rename(areaNote, renamedArea);
      await link('Studio').waitFor();
      await link('Workshop').waitFor({ state: 'hidden' });
      await unlink(renamedArea);
      await link('Studio').waitFor({ state: 'hidden' });
    } else if (mode === 'auto-refresh') {
      await openLearning();
      const existing = link('Learn woodworking');
      await existing.focus();
      let resume;
      heldRead = new Promise(resolve => { resume = resolve; });
      const before = inventoryReads;
      extraProject = { id: 'Projects/New project.md', title: 'New project', status: 'active', areaId: assignedAreas[0] };
      publish(1);
      publish(2);
      for (let attempt = 0; inventoryReads === before && attempt < 60; attempt++)
        await new Promise(resolve => setTimeout(resolve, 100));
      assert.equal(inventoryReads, before + 1);
      assert.ok(await existing.isVisible());
      assert.ok(await existing.evaluate(el => el.matches(':focus')));
      heldRead = undefined;
      resume();
      await link('New project').waitFor();
      assert.ok(await existing.evaluate(el => el.matches(':focus')));
      extraProject = { ...extraProject, id: 'Projects/Renamed project.md', title: 'Renamed project' };
      publish(3);
      await link('Renamed project').waitFor();
      await link('New project').waitFor({ state: 'hidden' });
      extraProject = null;
      await link('Renamed project').focus();
      publish(4);
      await link('Renamed project').waitFor({ state: 'hidden' });
      assert.ok(await heading('Learning').evaluate(el => el.matches(':focus')));
      title = 'Reconciled on focus';
      projectId = 'Projects/Reconciled on focus.md';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await link('Reconciled on focus').waitFor();
      failInventory = true;
      publish(5);
      const retry = nav.getByRole('button', { name: 'Retry GTD inventory' });
      await retry.waitFor();
      assert.ok(await link('Reconciled on focus').isVisible());
      await retry.focus();
      await page.screenshot({ path: join(artifacts, `auto-refresh-retry-${width}.png`) });
      failInventory = false;
      title = 'Recovered project';
      projectId = 'Projects/Recovered project.md';
      await page.keyboard.press('Enter');
      await link('Recovered project').waitFor();
      await retry.waitFor({ state: 'hidden' });
      assert.ok(await heading('Learning').evaluate(el => el.matches(':focus')));
      await page.screenshot({ path: join(artifacts, `auto-refresh-${width}.png`) });
    } else if (mode === 'section-filters') {
      await openLearning();
      for (const [sectionName, addName, filterLabel] of [
        ['Actions', 'Add action', 'Action status'],
        ['Projects', 'Add project', 'Project status'],
        ['Threads', 'New thread for Area Learning', 'Thread status'],
      ]) {
        const section = nav.getByRole('region', { name: sectionName, exact: true });
        const add = section.getByRole('button', { name: addName, exact: true });
        const filter = section.getByLabel(`Filter by ${filterLabel.toLowerCase()}`, { exact: true });
        await add.waitFor();
        assert.ok(await filter.locator('svg').isVisible());
        assert.equal(await filter.innerText(), '');
        assert.equal(await filter.getAttribute('title'), 'Filter');
        const addBox = await add.boundingBox();
        const filterBox = await filter.boundingBox();
        assert.ok(addBox && filterBox && filterBox.x >= addBox.x + addBox.width);
        assert.equal(filterBox.y, addBox.y);
        await add.focus();
        await page.keyboard.press('Tab');
        assert.ok(await filter.evaluate(el => el.matches(':focus-visible')));
        await page.keyboard.press('Enter');
        const menu = section.getByRole('group', { name: filterLabel, exact: true });
        await menu.waitFor();
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
      }
    } else if (mode === 'area-actions') {
      const actions = nav.getByRole('region', { name: 'Actions', exact: true });
      const openArea = async title => {
        await nav.getByRole('link', { name: 'Areas', exact: true }).click();
        await nav.getByRole('link', { name: title, exact: true }).click();
      };
      await nav.getByRole('link', { name: 'Learning', exact: true }).click();
      await actions.getByText('Loading actions…').waitFor();
      for (let i = 0; i < 100 && !releaseActions; i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(releaseActions);
      actionState = 'ready';
      releaseActions();
      const actionLink = actions.getByRole('link', { name: 'workshop plan' });
      await actionLink.waitFor();
      assert.equal(await actionLink.getAttribute('href'), 'https://example.com/plan');
      assert.equal(await actions.getByText('Book the room').count(), 0);
      const boxes = actions.getByRole('checkbox');
      assert.equal(await boxes.count(), 2);
      const remaining = actions.getByRole('checkbox', { name: 'Bring the workshop plan' });
      const completing = actions.getByRole('checkbox', { name: 'Pack the tools' });
      assert.equal(await remaining.isChecked(), false);
      assert.equal(await completing.isChecked(), false);
      const completingMenu = actions.getByLabel('Options for action Pack the tools');
      const changeTaskState = async label => {
        await completingMenu.press('Enter');
        const item = menuItem(label);
        await focusMenuItem(item);
        await page.keyboard.press('Enter');
        await item.waitFor({ state: 'hidden' });
        await waitForFocus(completingMenu);
        await completing.locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      };
      await completing.click();
      await completing.locator('xpath=ancestor::li').getByText('In progress', { exact: true }).waitFor();
      await completing.locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      await selectActionFilter(actions, 'In progress');
      assert.equal(await remaining.count(), 0);
      assert.equal(await completing.isVisible(), true);
      await selectActionFilter(actions, 'Open');
      assert.equal(await completing.evaluate(el => el.indeterminate), true);
      await page.screenshot({ path: join(artifacts, `action-in-progress-${width}.png`) });
      await changeTaskState('Move to todo');
      assert.equal(await completing.evaluate(el => el.indeterminate), false);
      await changeTaskState('Mark in progress');
      assert.equal(await completing.evaluate(el => el.indeterminate), true);
      refuseAction = true;
      await completing.focus();
      await page.keyboard.press('Space');
      await actions.getByRole('alert').getByText(/Area note changed/).waitFor();
      assert.equal(await completing.isChecked(), false);
      assert.equal(await completing.evaluate(el => el.indeterminate), true);
      assert.equal(await page.getByText('Action marked done', { exact: true }).count(), 0);
      refuseAction = false;
      await completing.locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      await page.keyboard.press('Space');
      const exiting = actions.locator('.gtd-action-exiting');
      await exiting.waitFor();
      assert.equal(await exiting.evaluate(el => getComputedStyle(el).animationName), 'gtd-action-complete');
      await exiting.waitFor({ state: 'detached' });
      assert.equal(await actions.getByText('Pack the tools').count(), 0);
      assert.equal(await actions.getByText('Action completed.').count(), 0);
      assert.ok(await remaining.evaluate(el => el.matches(':focus')));
      const completionToast = page.locator('[data-sonner-toast]').filter({ hasText: 'Action marked done' });
      await completionToast.waitFor();
      const undo = completionToast.getByRole('button', { name: 'Undo', exact: true });
      await undo.waitFor();
      await page.screenshot({ path: join(artifacts, `action-undo-${width}.png`) });
      if (width === 390) await undo.tap();
      else { await undo.focus(); await page.keyboard.press('Enter'); }
      await completing.waitFor();
      assert.equal(await completing.isChecked(), false);
      assert.equal(await completing.evaluate(el => el.indeterminate), true);
      await completing.locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      await completing.press('Space');
      await completing.waitFor({ state: 'detached' });
      const add = actions.getByRole('button', { name: 'Add action' });
      const addProject = nav.getByRole('button', { name: 'Add project' });
      const projects = nav.getByRole('region', { name: 'Projects', exact: true });
      const toggleProjects = projects.getByRole('button', { name: 'Projects', exact: true });
      const toggleActions = actions.getByRole('button', { name: 'Actions', exact: true });
      for (const control of [add, addProject]) {
        assert.ok(await control.locator('svg').isVisible());
        assert.equal(await control.innerText(), '');
      }
      await add.click();
      const draft = actions.getByRole('textbox', { name: 'Action', exact: true });
      assert.ok(await draft.evaluate(el => el.matches(':focus')));
      await draft.fill('Check the supplies');
      await toggleActions.press('Space');
      assert.equal(await toggleActions.getAttribute('aria-expanded'), 'false');
      assert.equal(await add.count(), 0);
      assert.equal(await draft.count(), 0);
      assert.equal(await actions.getByLabel('Filter by action status').count(), 0);
      assert.ok(await addProject.isVisible());
      await toggleProjects.press('Enter');
      assert.equal(await toggleProjects.getAttribute('aria-expanded'), 'false');
      assert.equal(await addProject.count(), 0);
      assert.equal(await projects.getByLabel('Filter by project status').count(), 0);
      assert.equal(await projects.getByRole('link').count(), 0);
      const threads = nav.getByRole('region', { name: 'Threads', exact: true });
      const toggleThreads = threads.getByRole('button', { name: 'Threads', exact: true });
      const addThread = threads.getByRole('button', { name: 'New thread for Area Learning' });
      const filterThreads = threads.getByLabel('Filter by thread status');
      await addThread.waitFor();
      await toggleThreads.click();
      assert.equal(await toggleThreads.getAttribute('aria-expanded'), 'false');
      assert.equal(await toggleThreads.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
      assert.equal(await addThread.count(), 0);
      assert.equal(await filterThreads.count(), 0);
      await assertDividers(5);
      await page.screenshot({ path: join(artifacts, `area-sections-folded-${width}.png`) });
      await toggleThreads.press('Space');
      await addThread.waitFor();
      await filterThreads.waitFor();
      await toggleProjects.press('Enter');
      await addProject.waitFor();
      await toggleActions.press('Space');
      await draft.waitFor();
      await assertDividers(5);
      assert.equal(await draft.inputValue(), 'Check the supplies');
      await draft.focus();
      await page.screenshot({ path: join(artifacts, `area-actions-add-${width}.png`) });
      rejectActionSave = true;
      await draft.press('Enter');
      await actions.getByRole('alert').getByText('Could not save the action. Check the TODO section in Obsidian.').waitFor();
      assert.equal(await draft.inputValue(), 'Check the supplies');
      rejectActionSave = false;
      refuseAction = true;
      await draft.press('Enter');
      await actions.getByRole('alert').getByText(/Area note changed/).waitFor();
      assert.equal(await draft.inputValue(), 'Check the supplies');
      refuseAction = false;
      await actions.getByRole('button', { name: 'Add', exact: true }).locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      await draft.press('Enter');
      await actions.getByRole('checkbox', { name: 'Check the supplies' }).waitFor();
      assert.ok(await add.evaluate(el => el.matches(':focus')));
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const supplies = actions.getByRole('checkbox', { name: 'Check the supplies' });
      await supplies.click();
      await supplies.locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      assert.equal(await supplies.evaluate(el => el.indeterminate), true);
      await supplies.click();
      await supplies.waitFor({ state: 'detached' });
      await heading('Learning').focus();
      for (let i = 0; i < 8 && !await actionLink.evaluate(el => el.matches(':focus')); i++) await page.keyboard.press('Tab');
      assert.ok(await actionLink.evaluate(el => el.matches(':focus')));
      await page.screenshot({ path: join(artifacts, `area-actions-populated-${width}.png`) });
      const row = actions.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'workshop plan' }) });
      const bounds = await row.boundingBox();
      assert.ok(bounds);
      await row.click({ position: { x: bounds.width * 0.7, y: bounds.height / 2 } });
      await remaining.locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      assert.equal(await remaining.evaluate(el => el.indeterminate), true);
      await remaining.click();
      await actions.getByText('No open actions.').waitFor();
      await selectActionFilter(actions, 'Done');
      const done = actions.getByRole('checkbox', { name: 'Book the room' });
      assert.equal(await done.isChecked(), true);
      await done.click();
      await actions.getByText('Book the room').waitFor({ state: 'detached' });
      await selectActionFilter(actions, 'All');
      await done.waitFor();
      assert.equal(await done.isChecked(), false);
      await actions.getByText('Book the room', { exact: true }).click();
      await done.locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      assert.equal(await done.evaluate(el => el.indeterminate), true);
      await done.click();
      await actions.locator('.gtd-action-row').filter({ hasText: 'Book the room' }).locator('input:checked').waitFor();
      assert.ok(await done.isChecked());
      await add.click();
      await draft.fill('Prepare the [workshop](https://example.com/workshop)');
      await draft.press('Enter');
      const conversionMenu = actions.getByLabel('Options for action Prepare the [workshop](https://example.com/workshop)', { exact: true });
      const convert = menuItem('Create project');
      refuseAction = true;
      await conversionMenu.press('Enter');
      await focusMenuItem(convert);
      await page.screenshot({ path: join(artifacts, `create-project-from-action-${width}.png`) });
      await page.keyboard.press('Enter');
      await actions.getByRole('status').getByText('Preparing project title…').waitFor();
      for (let i = 0; i < 100 && !releaseProjectName; i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(releaseProjectName);
      releaseProjectName();
      const dialog = nav.getByRole('dialog', { name: 'Create project from action', exact: true });
      const projectName = dialog.getByRole('textbox', { name: 'Project name' });
      await dialog.getByRole('alert').getByText('The naming agent could not suggest a title. Enter a project name.').waitFor();
      assert.equal(await projectName.inputValue(), '');
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(conversionRequests, 0);
      await waitForFocus(conversionMenu);
      refuseAction = false;
      if (width === 390) {
        await conversionMenu.tap();
        await convert.tap();
      } else {
        await conversionMenu.press('Enter');
        await convert.press('Enter');
      }
      await dialog.waitFor();
      assert.equal(await projectName.inputValue(), 'Prepare the workshop');
      assert.ok(await projectName.evaluate(el => el.matches(':focus')));
      assert.equal(conversionRequests, 0);
      await projectName.fill('Organize the workshop');
      await page.screenshot({ path: join(artifacts, `confirm-project-from-action-${width}.png`) });
      await projectName.press('Enter');
      await dialog.getByRole('status').getByText('Saving in Obsidian…').waitFor();
      assert.equal(await projectName.getAttribute('readonly'), '');
      assert.ok(await dialog.getByRole('button', { name: 'Cancel' }).isDisabled());
      await projectName.press('Enter');
      await page.keyboard.press('Escape');
      if (width === 390) await page.touchscreen.tap(8, 8);
      else await page.mouse.click(8, 8);
      assert.ok(await dialog.isVisible());
      assert.equal(conversionRequests, 1);
      releaseConversion();
      const conversionToast = page.locator('[data-sonner-toast]').filter({ hasText: 'Created “🧰 Organize the workshop”' });
      await conversionToast.waitFor();
      await conversionMenu.waitFor({ state: 'detached' });
      await projects.getByRole('link', { name: '🧰 Organize the workshop', exact: true }).waitFor();
      assert.ok(await add.evaluate(el => el.matches(':focus')));
      await conversionToast.getByRole('button', { name: 'Undo', exact: true }).click();
      await conversionMenu.waitFor();
      await page.getByText('Action restored', { exact: true }).waitFor();
      await openArea('Home');
      await actions.getByRole('status').getByText('Could not load actions. Check the Area note in Obsidian.').waitFor();
      await openArea('Folder');
      await actions.getByText('Add an Area note in Obsidian to record actions.').waitFor();
      await page.screenshot({ path: join(artifacts, `area-folder-only-${width}.png`) });
      actionState = 'empty';
      await openArea('Learning');
      await actions.getByText('No actions recorded.').waitFor();
    } else if (mode === 'area-standard') {
      const standard = nav.getByRole('region', { name: 'Standard' });
      await nav.getByRole('link', { name: 'Learning', exact: true }).click();
      await standard.getByText('Practice weekly.', { exact: true }).waitFor();
      const edit = standard.getByRole('button', { name: 'Edit standard' });
      assert.equal(await edit.getAttribute('title'), 'Edit standard');
      assert.equal(await edit.innerText(), '');
      assert.ok(await edit.locator('svg').isVisible());
      const headingBox = await standard.getByRole('heading', { name: 'Standard' }).boundingBox();
      const editBox = await edit.boundingBox();
      const gap = editBox.x - (headingBox.x + headingBox.width);
      assert.ok(gap >= 0 && gap <= 8, 'Pencil belongs next to the Standard heading');
      if (width === 390) assert.ok(editBox.width >= 44 && editBox.height >= 44);
      await page.screenshot({ path: join(artifacts, `standard-pencil-${width}.png`) });
      const editor = standard.getByRole('textbox', { name: 'Standard' });
      const save = standard.getByRole('button', { name: 'Save', exact: true });
      await edit.focus();
      await page.keyboard.press('Enter');
      assert.ok(await editor.evaluate(el => el === document.activeElement));
      await editor.fill('Discarded draft');
      await standard.getByRole('button', { name: 'Cancel' }).click();
      assert.ok(await edit.evaluate(el => el === document.activeElement));
      assert.equal(standardSaves.length, 0);
      await edit.click();
      await editor.fill('Practice daily.\n\nKeep notes.');
      await page.screenshot({ path: join(artifacts, `standard-edit-${width}.png`) });
      await save.click();
      await standard.getByText('Standard saved.').waitFor();
      assert.equal(standardSaves[0].id, 'Areas/Learning.md');
      assert.equal(standardSaves[0].expectedHash, 'a'.repeat(64));
      assert.equal(standardSaves[0].text, 'Practice daily.\n\nKeep notes.');
      await standard.getByText('Practice daily. Keep notes.', { exact: true }).waitFor();
      await edit.press('Enter');
      await editor.fill('Conflicting draft');
      await save.click();
      await standard.getByRole('alert').filter({ hasText: /standard changed since you opened it/ }).waitFor();
      assert.equal(await editor.inputValue(), 'Conflicting draft');
      assert.ok(await save.isDisabled());
      await standard.getByRole('button', { name: 'Load current standard' }).click();
      await standard.getByText('Edit made in Obsidian.', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, `standard-view-${width}.png`) });
      await edit.click();
      await editor.fill('## TODO');
      await save.click();
      await standard.getByRole('alert').filter({ hasText: /This standard cannot be saved/ }).waitFor();
      assert.equal(await editor.inputValue(), '## TODO');
      await editor.fill('Unconfirmed draft');
      await save.click();
      await standard.getByRole('alert').filter({ hasText: /save is unconfirmed/ }).waitFor();
      await standard.getByText(standardSaves.at(-1).operationId, { exact: true }).waitFor();
      assert.ok(await save.isDisabled());
      await switchArea('Home');
      await standard.getByRole('alert').getByText(/Could not load the standard/).waitFor();
      assert.equal(await standard.count(), 1, 'Switching Areas must replace the previous Standard section');
      await standard.getByRole('button', { name: 'Try again' }).click();
      await standard.getByRole('status').getByText(/waiting to import your Area standards/).waitFor();
      await page.screenshot({ path: join(artifacts, `standard-waiting-${width}.png`) });
      await standard.getByRole('button', { name: 'Retry' }).click();
      await standard.getByRole('button', { name: 'Add standard' }).click();
      assert.equal(await editor.inputValue(), '');
      assert.ok(await save.isDisabled());
      await editor.fill('Review household tasks weekly.');
      await save.click();
      await standard.getByText('Review household tasks weekly.', { exact: true }).waitFor();
      await switchArea('Folder');
      await standard.getByText('Add an Area note in Obsidian to set a standard.').waitFor();
      await switchArea('Learning');
      await standard.getByText('Edit made in Obsidian.', { exact: true }).waitFor();
      assert.equal(await standard.count(), 1);
      // A Standard Obsidian's note does not show says why, in one status line a screen reader announces.
      for (const [reason, words] of [['standard_edited', /different standard.*until one of them is changed to match the other/], ['note_missing', /Area note is missing in Obsidian/]]) {
        learningHold = reason;
        await switchArea('Folder');
        await switchArea('Learning');
        const line = standard.getByRole('status').filter({ hasText: words });
        await line.waitFor();
        assert.ok(!/standard_edited|note_missing/.test(await standard.innerText()), 'The panel shows no category codes');
        await page.screenshot({ path: join(artifacts, `standard-hold-${reason}-${width}.png`) });
      }
      learningHold = undefined;
      await switchArea('Folder');
      await switchArea('Learning');
      await standard.getByText('Edit made in Obsidian.', { exact: true }).waitFor();
      assert.equal(await standard.getByRole('status').count(), 0);
      await switchArea();
      assert.equal(await standard.count(), 0);
      assert.ok(!standardReads.includes('Areas/Folder/'));
      assert.equal(standardSaves.length, 5);
    } else if (mode === 'area-mail') {
      await openLearning();
      const row = name => nav.getByRole('link', { name, exact: true }).locator('..');
      await row(title).getByText('Unread email', { exact: true }).waitFor();
      await row('Unknown mail').getByText('Mail status incomplete', { exact: true }).waitFor();
      await row('Skipped check').getByText('Mail status incomplete', { exact: true }).waitFor();
      assert.equal(await row('Read mail').locator('[data-mail]').count(), 0);
      await link(title).focus();
      assert.ok(await link(title).evaluate(node => node === document.activeElement));
      await page.screenshot({ path: join(artifacts, `area-mail-badges-${width}.png`) });
      areaUnread = false;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await row(title).getByText('Unread email', { exact: true }).waitFor({ state: 'detached' });
      await filter.click();
      await nav.getByRole('radio', { name: 'Done', exact: true }).click();
      await nav.getByText('No done projects in this Area.', { exact: true }).waitFor();
      assert.equal(await nav.locator('[data-mail]').count(), 0);
    } else if (mode === 'project-actions-list') {
      await openLearning();
      await link(title).click();
      const actions = nav.getByRole('region', { name: 'Actions', exact: true });
      await actions.getByText('Loading actions…').waitFor();
      for (let i = 0; i < 100 && !releaseActions; i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(releaseActions);
      actionState = 'ready';
      releaseActions();
      const plan = actions.getByRole('link', { name: 'workshop plan', exact: true });
      await plan.waitFor();
      assert.equal(await actions.getByRole('checkbox').count(), 2);
      assert.equal(await actions.getByText('Book the room').count(), 0);
      const add = actions.getByRole('button', { name: 'Add action', exact: true });
      const toggle = actions.getByRole('button', { name: 'Actions', exact: true });
      await toggle.press('Space');
      assert.equal(await plan.count(), 0);
      assert.equal(await add.count(), 0);
      await toggle.press('Space');
      await plan.waitFor();
      await add.click();
      const draft = actions.getByRole('textbox', { name: 'Action', exact: true });
      await draft.fill('Check the workbench');
      await draft.press('Enter');
      const task = actions.getByText('Check the workbench', { exact: true });
      await task.waitFor();
      await task.click();
      const taskBox = actions.getByRole('checkbox', { name: 'Check the workbench' });
      await taskBox.locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      assert.equal(await taskBox.evaluate(el => el.indeterminate), true);
      await task.click();
      await task.waitFor({ state: 'detached' });
      const completionToast = page.locator('[data-sonner-toast]').filter({ hasText: 'Action marked done' });
      await completionToast.getByRole('button', { name: 'Undo', exact: true }).click();
      await task.waitFor();
      await actions.getByRole('checkbox', { name: 'Check the workbench' }).locator('xpath=self::*[@aria-disabled="false"]').waitFor();
      await task.click();
      await task.waitFor({ state: 'detached' });
      assert.ok(await plan.isVisible());
      await selectActionFilter(actions, 'Done');
      const completed = actions.getByRole('checkbox', { name: 'Check the workbench' });
      assert.equal(await completed.isChecked(), true);
      assert.equal(await plan.count(), 0);
      const actionMenu = actions.getByLabel('Options for action Check the workbench');
      await actionMenu.press('Enter');
      await focusMenuItem(menuItem('Edit…'));
      await page.keyboard.press('Enter');
      const edit = actions.getByRole('textbox', { name: 'Edit action' });
      assert.equal(await edit.inputValue(), 'Check the workbench');
      assert.ok(await edit.evaluate(el => el.matches(':focus')));
      await page.screenshot({ path: join(artifacts, `edit-action-${width}.png`) });
      await edit.fill('Inspect the workbench');
      await edit.press('Enter');
      const renamed = actions.getByRole('checkbox', { name: 'Inspect the workbench' });
      await renamed.waitFor();
      assert.ok(await renamed.isChecked());
      await selectActionFilter(actions, 'All');
      assert.ok(await plan.isVisible());
      assert.ok(await renamed.isChecked());
      await selectActionFilter(actions, 'Open');
      assert.equal(await renamed.count(), 0);
      await add.press('Enter');
      await draft.fill('Synthetic lost reply');
      await draft.press('Enter');
      await actions.getByRole('alert').filter({ hasText: 'Save unconfirmed.' }).waitFor();
      const operation = actions.getByRole('textbox', { name: 'Operation ID' });
      assert.equal(await operation.inputValue(), lostActionSaveId);
      assert.ok(await operation.evaluate(el => el.readOnly && el.getBoundingClientRect().right <= window.innerWidth));
      const reloadActions = actions.getByRole('button', { name: 'Reload actions' });
      await reloadActions.focus();
      await page.keyboard.press('Shift+Tab');
      assert.ok(await operation.evaluate(el => el.matches(':focus') && el.selectionStart === 0 && el.selectionEnd === el.value.length));
      await page.screenshot({ path: join(artifacts, `action-save-unconfirmed-${width}.png`) });
      await reloadActions.press('Enter');
      await reloadActions.waitFor({ state: 'detached' });
      assert.equal(await operation.inputValue(), lostActionSaveId);
      await draft.press('Escape');
      const threads = nav.getByRole('region', { name: 'Threads', exact: true });
      const toggleThreads = threads.getByRole('button', { name: 'Threads', exact: true });
      const newThreadName = `New thread for ${title}`;
      const newThread = threads.getByRole('button', { name: newThreadName });
      await newThread.waitFor();
      assert.equal(await nav.locator('.gtd-page-heading').getByRole('button', { name: newThreadName }).count(), 0);
      const filterThreads = threads.getByLabel('Filter by thread status');
      await newThread.focus();
      await page.keyboard.press('Tab');
      assert.ok(await filterThreads.evaluate(el => el.matches(':focus')));
      await toggleThreads.press('Enter');
      assert.equal(await filterThreads.count(), 0);
      assert.equal(await newThread.count(), 0);
      await assertDividers(4);
      await toggleThreads.press('Enter');
      await newThread.waitFor();
      await page.screenshot({ path: join(artifacts, `project-actions-list-${width}.png`) });
      actionState = 'empty';
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await actions.getByText('No actions recorded.', { exact: true }).waitFor();
      failProjectActions = true;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await actions.getByText('Could not load actions. Check the project note in Obsidian.', { exact: true }).waitFor();
      actionState = 'ready';
      failProjectActions = false;
      await actions.getByRole('button', { name: 'Try again' }).click();
      const menu = actions.getByLabel('Options for action Inspect the workbench');
      await selectActionFilter(actions, 'Done');
      const start = menuItem('Start a thread');
      await menu.press('Enter');
      await focusMenuItem(start);
      await page.screenshot({ path: join(artifacts, `start-action-thread-${width}.png`) });
      await page.keyboard.press('Enter');
      await nav.getByText('The note changed. Review the refreshed action before starting a thread.', { exact: true }).waitFor();
      await menu.press('Enter');
      await start.press('Enter');
      await page.waitForURL('**/threads/fixture1');
      if (width === 390) await page.getByText('Thread started. Refresh the action to check its status.', { exact: true }).waitFor();
      assert.equal(actionCreations.length, 2);
      assert.deepEqual(actionCreations.map(({ requestId, ...input }) => input),
        Array(2).fill({ ...ref, kind: 'project', version: actionVersion, line: 1 }));
    } else if (mode === 'archived-window') {
      await openLearning();
      await link(title).click();
      const correspondence = nav.getByRole('region', { name: 'Correspondence' });
      const archived = () => correspondence.getByRole('link', { name: /^Archived conversation / });
      const newest = (count, shown) => Array.from({ length: shown }, (_, n) =>
        `Archived conversation ${count - n} about the workshop schedule and the supplies order`);
      for (const count of [3, 41, 200]) {
        windowArchived = count;
        await page.reload();
        await correspondence.getByRole('link', { name: 'Active conversation 1' }).waitFor();
        // The filter is reached and changed with the keyboard.
        const menu = correspondence.getByRole('group', { name: 'Conversation status' });
        await correspondence.getByLabel('Filter by conversation status', { exact: true }).focus();
        await page.keyboard.press('Enter');
        await page.keyboard.press('Tab');
        await page.keyboard.press('ArrowDown');
        assert.ok(await menu.getByRole('radio', { name: 'Archived', exact: true }).isChecked());
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
        await archived().first().waitFor();
        assert.deepEqual(await archived().allTextContents(), newest(count, Math.min(count, 40)));
        const older = correspondence.getByRole('button', { name: /^Show older conversations/ });
        for (let shown = 40; shown < count; shown += 40) {
          await archived().last().focus();
          await page.keyboard.press('Tab');
          assert.ok(await older.evaluate(node => node === document.activeElement && node.matches(':focus-visible')));
          assert.equal(await older.textContent(), `Show older conversations (${count - shown} more)`);
          if (shown === 40) await page.screenshot({ path: join(artifacts, `archived-window-${count}-${width}.png`) });
          await page.keyboard.press('Enter');
          // Focus moves to the first conversation the button showed.
          assert.equal(await page.evaluate(() => document.activeElement?.textContent), newest(count, shown + 1).at(-1));
          assert.equal(await archived().count(), Math.min(count, shown + 40));
        }
        assert.equal(await older.count(), 0);
        assert.deepEqual(await archived().allTextContents(), newest(count, count));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        await writeFile(join(artifacts, `archived-window-${count}-${width}.aria.txt`), await correspondence.ariaSnapshot());
        await page.screenshot({ path: join(artifacts, `archived-window-${count}-all-${width}.png`), fullPage: count < 200 });
      }
      // Active is full: attaching another is refused in words that say so.
      windowActiveFull = true;
      windowArchived = 41;
      await page.reload();
      await correspondence.getByRole('link', { name: 'Active conversation 39' }).waitFor();
      await correspondence.getByText('Find and attach', { exact: true }).press('Enter');
      const search = correspondence.getByRole('searchbox', { name: 'Search archived mail' });
      await search.fill(archiveTitle);
      await search.press('Enter');
      await correspondence.getByRole('button', { name: 'Verify ' + archiveTitle + ' in reader@example.test' }).press('Enter');
      await correspondence.getByRole('button', { name: 'Attach verified conversation' }).press('Enter');
      await correspondence.getByText(fullWords, { exact: true }).waitFor();
      assert.equal(await correspondence.getByRole('status').filter({ hasText: fullWords }).count(), 1);
      await page.screenshot({ path: join(artifacts, `archived-window-active-full-${width}.png`) });
    } else if (mode === 'correspondence') {
      await openLearning();
      const areaUrl = page.url();
      await page.evaluate(() => {
        window.duplicateCorrespondence = false;
        new MutationObserver(() => {
          const sections = [...document.querySelectorAll('.gtd-nav section')].filter(section =>
            section.querySelector(':scope > div > h2')?.textContent === 'Correspondence');
          const hrefs = sections.flatMap(section => [...section.querySelectorAll('a[href]')].map(link => link.href));
          if (sections.length > 1 || new Set(hrefs).size !== hrefs.length) window.duplicateCorrespondence = true;
        }).observe(document.body, { subtree: true, childList: true });
      });
      let showLinks, showStatus;
      heldCorrespondence = new Promise(resolve => { showLinks = resolve; });
      heldStatus = new Promise(resolve => { showStatus = resolve; });
      // The pending reads below are released after observing the loading state.
      await link(title).press('Enter');
      const correspondence = nav.getByRole('region', { name: 'Correspondence' });
      const assertSingle = async hrefs => {
        assert.equal(await correspondence.count(), 1);
        assert.equal(await nav.getByRole('heading', { name: 'Correspondence', exact: true }).count(), 1);
        assert.deepEqual(await correspondence.getByRole('link').evaluateAll(links => links.map(link => link.getAttribute('href'))), hrefs);
      };
      await correspondence.getByText('Loading correspondence…', { exact: true }).waitFor();
      await assertSingle([]);
      showLinks();
      await correspondence.getByText('Checking mail…', { exact: true }).first().waitFor();
      await assertSingle([gmail, fastmail, fastmailReply, fastmailOther, fastmailUnresolved]);
      showStatus();
      const workshop = correspondence.getByRole('link', { name: 'Workshop logistics' });
      await correspondence.getByText('2 unread', { exact: true }).waitFor();
      const visibleLinks = [gmail, fastmail, fastmailOther, fastmailUnresolved];
      await assertSingle(visibleLinks);
      assert.equal(await workshop.getAttribute('href'), gmail);
      assert.equal(await correspondence.getByRole('link', { name: 'Venue booking' }).getAttribute('href'), fastmail);
      assert.equal(await correspondence.getByRole('link', { name: 'Lookalike' }).count(), 0);
      assert.equal(await correspondence.getByText('3 unread', { exact: true }).count(), 1);
      await correspondence.getByText('Conversation not found', { exact: true }).waitFor();
      const refresh = correspondence.getByRole('button', { name: 'Refresh email' });
      const toggle = correspondence.getByRole('button', { name: 'Correspondence', exact: true });
      await toggle.press('Space');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(await refresh.count(), 0);
      await assertSingle([]);
      await page.screenshot({ path: join(artifacts, `project-correspondence-folded-${width}.png`) });
      await toggle.press('Space');
      await refresh.waitFor();
      await assertSingle(visibleLinks);
      const filter = correspondence.getByLabel('Filter by conversation status', { exact: true });
      const menu = correspondence.getByRole('group', { name: 'Conversation status' });
      const active = menu.getByRole('radio', { name: 'Active', exact: true });
      const archived = menu.getByRole('radio', { name: 'Archived', exact: true });
      const selectConversationStatus = async option => {
        await filter.click();
        await option.check();
        await option.press('Escape');
        await menu.waitFor({ state: 'hidden' });
      };
      await refresh.focus();
      await page.keyboard.press('Tab');
      assert.ok(await filter.evaluate(node => node.matches(':focus-visible')));
      await page.keyboard.press('Enter');
      await page.keyboard.press('Tab');
      assert.ok(await active.evaluate(node => node.checked && node === document.activeElement));
      await page.keyboard.press('ArrowDown');
      assert.ok(await archived.isChecked());
      await assertSingle([archivedMail]);
      await page.screenshot({ path: join(artifacts, `project-correspondence-filter-${width}.png`) });
      await page.keyboard.press('Escape');
      await page.keyboard.press('Tab');
      const previous = correspondence.getByRole('link', { name: 'Previous booking' });
      assert.ok(await previous.evaluate(node => node === document.activeElement));
      assert.equal(await previous.getAttribute('href'), archivedMail);
      assert.equal(await correspondence.locator('.gtd-correspondence-detail, .gtd-correspondence-controls').count(), 0);
      assert.ok(await correspondence.evaluate(node => node.scrollWidth === node.clientWidth));
      await page.screenshot({ path: join(artifacts, `project-correspondence-archived-${width}.png`) });
      await selectConversationStatus(active);
      await assertSingle(visibleLinks);
      await correspondence.getByText('2 unread', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, `project-correspondence-${width}.png`) });
      unread = 0;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await correspondence.getByText('2 unread', { exact: true }).waitFor({ state: 'detached' });
      await assertSingle(visibleLinks);
      const snooze = correspondence.getByRole('button', { name: 'Snooze Workshop logistics' });
      await snooze.focus();
      await page.keyboard.press('Enter');
      const dateForm = correspondence.getByRole('form', { name: 'Return date for Workshop logistics' });
      await dateForm.getByLabel('Return date').fill(snoozeDate(7));
      await dateForm.getByRole('button', { name: 'Snooze', exact: true }).click();
      const snoozed = correspondence.locator('details').filter({ hasText: 'Snoozed conversations' });
      const snoozedSummary = snoozed.locator('summary');
      await snoozedSummary.waitFor();
      await assertSingle(visibleLinks.slice(1));
      await snoozedSummary.focus();
      await page.keyboard.press('Enter');
      await snoozed.getByRole('link', { name: 'Workshop logistics' }).waitFor();
      const changeDate = snoozed.getByRole('button', { name: 'Change return date for Workshop logistics' });
      // The controls stay enabled while email refreshes, so focus stays where the keyboard put it.
      await changeDate.focus();
      await page.waitForTimeout(300);
      assert.equal(await changeDate.evaluate(el => document.activeElement === el), true);
      await page.keyboard.press('Enter');
      await dateForm.getByLabel('Return date').fill(snoozeDate(8));
      await dateForm.getByRole('button', { name: 'Save date' }).click();
      await snoozed.locator(`time[datetime="${snoozeDate(8)}"]`).waitFor();
      await selectConversationStatus(archived);
      await previous.waitFor();
      await snoozed.getByRole('button', { name: 'Unsnooze Workshop logistics' }).waitFor();
      await selectConversationStatus(active);
      assert.ok(await correspondence.evaluate(node => node.scrollWidth === node.clientWidth));
      await page.screenshot({ path: join(artifacts, `project-correspondence-snoozed-${width}.png`) });
      unread = 2;
      await refresh.click();
      await snoozed.waitFor({ state: 'detached' });
      await correspondence.getByText('1 conversation returned to Active.').waitFor();
      await correspondence.getByText('2 unread', { exact: true }).waitFor();
      await assertSingle(visibleLinks);
      assert.equal(await snooze.count(), 0);
      unread = 0;
      await refresh.click();
      await snooze.waitFor();
      await snooze.click();
      await dateForm.getByLabel('Return date').fill(snoozeDate(9));
      await dateForm.getByRole('button', { name: 'Snooze', exact: true }).click();
      await snoozedSummary.waitFor();
      await snoozedSummary.click();
      await snoozed.getByRole('button', { name: 'Unsnooze Workshop logistics' }).click();
      await snoozed.waitFor({ state: 'detached' });
      await workshop.waitFor();
      unread = -1;
      await refresh.click();
      await correspondence.getByText('Unread status unavailable', { exact: true }).waitFor();
      await assertSingle(visibleLinks);
      unread = 4;
      const beforeRevision = correspondenceReads;
      publish(1);
      await correspondence.getByText('4 unread', { exact: true }).waitFor();
      assert.ok(correspondenceReads > beforeRevision);
      await assertSingle(visibleLinks);
      await page.goBack();
      await page.waitForURL(areaUrl);
      await correspondence.waitFor({ state: 'detached' });
      await link(title).click();
      await correspondence.getByText('4 unread', { exact: true }).waitFor();
      await assertSingle(visibleLinks);
      workshopArchived = true;
      publish(2);
      await workshop.waitFor({ state: 'detached' });
      await assertSingle(visibleLinks.slice(1));
      assert.equal(await correspondence.getByText('4 unread', { exact: true }).count(), 0);
      await selectConversationStatus(archived);
      await workshop.waitFor();
      await assertSingle([archivedMail, gmail]);
      archivedFixture = 'empty';
      await refresh.click();
      const emptyArchive = correspondence.getByText('No archived conversations.', { exact: true });
      await emptyArchive.waitFor();
      archivedFixture = 'ready';
      conversationHold = 'conversations_edited';
      await refresh.click();
      const holdLine = correspondence.getByText('The project note in Obsidian has different conversations. GTD shows its own and leaves the note alone until one of them is changed to match the other.', { exact: true });
      await holdLine.waitFor();
      await assertSingle([archivedMail, gmail]);
      assert.ok(await correspondence.evaluate(node => node.scrollWidth === node.clientWidth));
      await page.screenshot({ path: join(artifacts, `project-correspondence-held-${width}.png`) });
      conversationHold = undefined;
      await refresh.click();
      await holdLine.waitFor({ state: 'detached' });
      failCorrespondenceRead = true;
      await refresh.click();
      const readError = correspondence.getByText('Email could not refresh.', { exact: true });
      await readError.waitFor();
      failCorrespondenceRead = false;
      archivedFixture = 'ready';
      await refresh.click();
      await readError.waitFor({ state: 'detached' });
      await assertSingle([archivedMail, gmail]);
      assert.equal(await page.evaluate(() => window.duplicateCorrespondence), false);
      const finder = correspondence.getByText('Find and attach', { exact: true });
      await workshop.focus();
      await page.keyboard.press('Tab');
      assert.ok(await finder.evaluate(node => node === document.activeElement && node.matches(':focus-visible')));
      await finder.press('Enter');
      const archiveInput = correspondence.getByRole('searchbox', { name: 'Search archived mail' });
      for (const [term, message] of [
        ['setup', 'Choose an account to index in MsgVault settings.'],
        ['offline', 'Archive search is unavailable. Check MsgVault settings.'],
        ['empty', 'No matching archived messages.'],
      ]) {
        await archiveInput.fill(term);
        await archiveInput.press('Enter');
        await correspondence.getByText(message, { exact: true }).waitFor();
      }
      await archiveInput.fill(archiveTitle);
      await archiveInput.press('Enter');
      await correspondence.getByText('Choose the matching message and account.').waitFor();
      const other = correspondence.getByRole('button', { name: 'Verify ' + archiveTitle + ' in other@example.test' });
      await other.click();
      await correspondence.getByText('This archived message could not be matched to a provider conversation.').waitFor();
      archiveOutcome = 'ambiguous';
      await other.click();
      await correspondence.getByText('More than one provider conversation could match. Choose another archived message.').waitFor();
      assert.equal(await correspondence.getByRole('button', { name: 'Attach verified conversation' }).count(), 0);
      assert.equal(attached.length, 0);
      await correspondence.getByRole('button', { name: 'Verify ' + archiveTitle + ' in reader@example.test' }).press('Enter');
      const attachArchive = correspondence.getByRole('button', { name: 'Attach verified conversation' });
      await attachArchive.waitFor();
      assert.ok(await correspondence.evaluate(node => node.scrollWidth === node.clientWidth));
      await page.screenshot({ path: join(artifacts, `project-correspondence-find-and-attach-${width}.png`) });
      await attachArchive.press('Enter');
      await correspondence.getByText('Conversation attached to Active.').waitFor();
      const savedArchive = correspondence.getByRole('link', { name: archiveTitle });
      await savedArchive.waitFor();
      assert.equal(await savedArchive.getAttribute('href'), archiveUrl);
      assert.equal(attached.length, 1);
      // Before GTD has imported the conversations (here because Obsidian is unreachable), the page says so and shows none.
      await page.goBack();
      await page.waitForURL(areaUrl);
      conversationsWaiting = true;
      await link(title).click();
      await correspondence.getByText(/^GTD is waiting to import your saved email conversations from Obsidian\. Obsidian is not available\./).waitFor();
      await assertSingle([]);
      assert.ok(await correspondence.evaluate(node => node.scrollWidth === node.clientWidth));
      await page.screenshot({ path: join(artifacts, `project-correspondence-waiting-${width}.png`) });
      conversationsWaiting = false;
      publish(3);
      await savedArchive.waitFor();
    } else if (mode === 'create-project') {
      await openLearning();
      await switchArea('Folder');
      await nav.getByText('No projects in this Area yet.').waitFor();
      const add = nav.getByRole('button', { name: 'Add project', exact: true });
      const dialog = nav.getByRole('dialog', { name: 'Add project' });
      const name = dialog.getByRole('textbox', { name: 'Project name' });
      const create = dialog.getByRole('button', { name: 'Create project' });
      await add.focus();
      await page.keyboard.press('Enter');
      await name.waitFor();
      assert.ok(await name.evaluate(element => element.getRootNode().activeElement === element));
      assert.ok(await create.isDisabled());
      await name.fill('../Invalid');
      assert.ok(await create.isDisabled());
      await page.keyboard.press('Escape');
      assert.ok(await add.evaluate(element => element.getRootNode().activeElement === element));
      await add.click();
      await name.fill('Existing');
      await create.click();
      const alert = dialog.getByRole('alert');
      await alert.waitFor();
      assert.match(await alert.innerText(), /already in use/);
      await name.fill('Build a shelf');
      await page.screenshot({ path: join(artifacts, `create-project-dialog-${width}.png`) });
      await page.keyboard.press('Enter');
      await dialog.getByRole('status').getByText('Saving in Obsidian…').waitFor();
      assert.ok(await create.isDisabled());
      assert.equal(await name.getAttribute('readonly'), '');
      await name.press('Enter');
      await page.keyboard.press('Escape');
      if (width === 390) await page.touchscreen.tap(8, 8);
      else await page.mouse.click(8, 8);
      assert.ok(await dialog.isVisible());
      assert.equal(projectCreations.length, 2);
      releaseCreate();
      await dialog.waitFor({ state: 'hidden' });
      await link('🪚 Build a shelf').waitFor();
      assert.deepEqual(projectCreations.map(({ source, id, name }) => [source, id, name]),
        [['one', 'Areas/Folder/', 'Existing'], ['one', 'Areas/Folder/', 'Build a shelf']]);
      await add.click();
      await name.fill('Uncertain');
      await create.click();
      await alert.waitFor();
      assert.match(await alert.innerText(), new RegExp(projectCreations[2].operationId));
      assert.equal(await create.count(), 0);
      await page.screenshot({ path: join(artifacts, `create-project-unconfirmed-${width}.png`) });
      await dialog.getByRole('button', { name: 'Close' }).click();
    } else if (mode === 'project-done-return') {
      await openLearning();
      await link(title).click();
      await heading(title).waitFor();
      const menu = nav.getByLabel(`Actions for project ${title}`);
      await menu.press('Enter');
      const markDone = menuItem('Mark as done');
      if (width === 390) await markDone.tap();
      else await markDone.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Mark as done', exact: true });
      await waitForFocus(dialog.getByRole('button', { name: 'Cancel' }));
      await dialog.getByRole('button', { name: 'Mark as done', exact: true }).evaluate(button => {
        button.form.requestSubmit(button);
        button.form.requestSubmit(button);
      });
      await heading('Learning').waitFor();
      await page.getByText('Project moved to Done locally and all linked threads archived.').waitFor();
      await nav.getByText('No active projects in this Area.').waitFor();
      assert.ok(await heading('Learning').evaluate(el => el.matches(':focus')));
      assert.deepEqual(projectChanges, [{ kind: 'done' }]);
      assert.deepEqual(projectChangeTargets, [ref]);
      await page.screenshot({ path: join(artifacts, `project-done-return-${width}.png`) });
    } else if (mode === 'project-actions') {
      await openLearning();
      const project = link(title);
      const menu = nav.getByLabel(`Actions for project ${title}`);
      await verifyObsidianLink(nav.getByLabel('Actions for Area Learning'), 'Areas%2FLearning.md', 'area-obsidian-menu');
      await verifyObsidianLink(menu, encodeURIComponent(projectId));
      await project.click();
      await heading(title).waitFor();
      await verifyObsidianLink(menu, encodeURIComponent(projectId), 'project-obsidian-menu');
      await switchArea('Learning');
      const activate = async name => {
        await menu.press('Enter');
        const action = menuItem(name);
        if (width === 390) await action.tap();
        else { await focusMenuItem(action); await page.keyboard.press('Enter'); }
      };
      const swipeDrawerHandle = async dialog => {
        const { x, y } = await dialog.locator('[data-persistent-drawer-handle]').evaluate(handle => {
          const rect = handle.getBoundingClientRect();
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        });
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x, Math.min(y + 170, 899), { steps: 6 });
        await page.mouse.up();
      };
      await project.waitFor();
      await activate('Edit Areas…');
      const areaEditor = page.getByRole('dialog', { name: 'Edit Areas', exact: true });
      const currentArea = areaEditor.getByRole('checkbox', { name: 'Learning' });
      const additionalArea = areaEditor.getByRole('checkbox', { name: homeArea.title });
      assert.ok(await currentArea.isChecked());
      assert.ok(await areaEditor.getByRole('button', { name: 'Save Areas' }).isDisabled());
      await waitForFocus(areaEditor.getByRole('button', { name: 'Cancel' }));
      if (width === 390) await additionalArea.check();
      else {
        await additionalArea.focus();
        await page.keyboard.press('Space');
      }
      await page.screenshot({ path: join(artifacts, `edit-areas-${width}.png`), animations: 'disabled' });
      await areaEditor.getByRole('button', { name: 'Save Areas', exact: true }).click();
      await nav.getByText('Project Areas saved locally. iCloud sync is pending.').waitFor();
      assert.deepEqual(projectChanges, [{ kind: 'area', areaPaths: ['Areas/Learning.md', homeArea.id] }]);
      await waitForFocus(menu);
      await project.waitFor();
      await switchArea(homeArea.title);
      await project.click();
      await nav.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Learning' }).waitFor();
      await nav.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: homeArea.title }).waitFor();
      await switchArea(homeArea.title);
      await project.waitFor();
      await activate('Edit Areas…');
      assert.ok(await additionalArea.isChecked());
      await currentArea.uncheck();
      await areaEditor.getByRole('button', { name: 'Save Areas' }).click();
      await areaEditor.waitFor({ state: 'hidden' });
      await page.waitForFunction(() => !document.querySelector('.gtd-project-row .gtd-row-action[disabled]'));
      assert.deepEqual(projectChanges.at(-1), { kind: 'area', areaPaths: [homeArea.id] });
      await activate('Mark as done');
      const confirm = page.getByRole('dialog', { name: 'Mark as done', exact: true });
      await confirm.getByText(/archive all its linked BB threads/).waitFor();
      if (width === 390) await page.touchscreen.tap(8, 8);
      else await page.mouse.click(8, 8);
      await confirm.waitFor({ state: 'hidden' });
      await waitForFocus(menu);
      assert.equal(projectChanges.length, 2);
      await activate('Mark as done');
      await waitForFocus(confirm.getByRole('button', { name: 'Cancel' }));
      if (width === 390) {
        await confirm.locator('[data-persistent-drawer-handle]').waitFor({ state: 'visible' });
        await swipeDrawerHandle(confirm);
        await confirm.waitFor({ state: 'hidden' });
        await waitForFocus(menu);
        assert.equal(projectChanges.length, 2);
        await activate('Mark as done');
        await waitForFocus(confirm.getByRole('button', { name: 'Cancel' }));
      }
      await page.screenshot({ path: join(artifacts, `done-confirm-${width}.png`), animations: 'disabled', timeout: 30000 });
      await page.evaluate(() => {
        window.gtdFireworksEmoji = [];
        const fillText = OffscreenCanvasRenderingContext2D.prototype.fillText;
        OffscreenCanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
          window.gtdFireworksEmoji.push(text);
          return fillText.call(this, text, ...args);
        };
      });
      const fireworks = page.locator('.gtd-fireworks');
      await fireworks.waitFor({ state: 'attached' });
      assert.equal(await fireworks.isVisible(), false);
      await confirm.getByRole('button', { name: 'Mark as done', exact: true }).click();
      await nav.getByText('Project moved to Done locally and all linked threads archived.').waitFor();
      assert.deepEqual(projectChanges.at(-1), { kind: 'done' });
      await fireworks.waitFor();
      assert.deepEqual(await page.evaluate(() => window.gtdFireworksEmoji), [projectEmoji || '🏡']);
      assert.deepEqual(await fireworks.evaluate(el => [el.clientWidth, el.clientHeight, getComputedStyle(el).pointerEvents]), [width, 900, 'none']);
      await page.waitForFunction(() => {
        const canvas = document.querySelector('.gtd-fireworks canvas');
        const color = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        return color.some((sample, index) => index % 4 === 3 && sample > 0);
      });
      await page.screenshot({ path: join(artifacts, `project-fireworks-${width}.png`) });
      await areasCrumb.click();
      await heading('Areas').waitFor();
      assert.equal(await fireworks.isVisible(), true);
      if (width === 390) await page.emulateMedia({ reducedMotion: 'reduce' });
      await fireworks.waitFor({ state: 'hidden' });
      if (width === 390) await page.emulateMedia({ reducedMotion: 'no-preference' });
      const projectPath = id => `/plugins/gtd/projects/${Buffer.from(JSON.stringify([ref.source, id])).toString('base64url')}`;
      await page.goto(`${base}${projectPath(projectId)}`);
      await heading(title).waitFor();
      await activate('Archive linked threads');
      await page.getByRole('dialog', { name: 'Archive linked threads', exact: true }).getByRole('button', { name: 'Archive linked threads' }).click();
      await nav.getByText('All linked threads are archived.').waitFor();
      assert.equal(await fireworks.isVisible(), false);
      await activate('Rename…');
      const rename = page.getByRole('dialog', { name: 'Rename project', exact: true });
      const name = rename.getByRole('textbox', { name: 'Project name' });
      await menuItem('Rename…').waitFor({ state: 'hidden' });
      await waitForFocus(name);
      await name.fill('Draft title');
      if (width === 390) {
        await page.touchscreen.tap(8, 8);
        assert.equal(await rename.locator('[data-persistent-drawer-handle]').isVisible(), false);
        await swipeDrawerHandle(rename);
      } else await page.mouse.click(8, 8);
      assert.ok(await rename.isVisible());
      assert.equal(await name.inputValue(), 'Draft title');
      await page.keyboard.press('Escape');
      await rename.waitFor({ state: 'hidden' });
      await waitForFocus(menu);
      await menu.press('Enter');
      await focusMenuItem(menuItem('Rename…'));
      await page.keyboard.press('Enter');
      await menuItem('Rename…').waitFor({ state: 'hidden' });
      await waitForFocus(name);
      assert.equal(await name.inputValue(), title);
      assert.ok(await name.evaluate(el => el.matches(':focus')));
      await name.fill('Invalid/name');
      assert.ok(await rename.getByRole('button', { name: 'Rename', exact: true }).isDisabled());
      await name.fill('Practice woodworking');
      await page.screenshot({ path: join(artifacts, `rename-project-${width}.png`), animations: 'disabled' });
      await name.press('Enter');
      await page.waitForURL(`**${projectPath('Projects/Done/Practice woodworking.md')}`);
      await heading('Practice woodworking').waitFor();
      assert.deepEqual(projectChanges.at(-1), { kind: 'rename', name: 'Practice woodworking' });
      const activeRef = { source: ref.source, id: `Projects/${projectEmoji ? `${projectEmoji} ` : ''}Learn woodworking.md` };
      const doneRef = { source: ref.source, id: `Projects/Done/${activeRef.id.split('/').at(-1)}` };
      assert.deepEqual(projectChangeTargets, [activeRef, activeRef, activeRef, doneRef, doneRef]);
      await switchArea('Learning');
      await nav.getByRole('button', { name: 'New thread for Area Learning' }).click();
      await page.waitForURL('**/threads/fixture1');
      assert.equal(areaCreations[0].id, 'Areas/Learning.md');
    } else if (mode === 'area-relationship-review') {
      await openLearning();
      const menu = nav.getByLabel('Actions for Area Learning', { exact: true });
      const update = menuItem('Update relationships');
      await menu.press('Enter');
      await update.waitFor();
      assert.equal(reviewCreations.length, 0);
      await page.screenshot({ path: join(artifacts, `area-relationship-menu-${width}.png`) });
      await update.press('Escape');
      await update.waitFor({ state: 'hidden' });
      await waitForFocus(menu);
      await menu.press('Enter');
      await update.press('Enter');
      await nav.getByText(/Change not confirmed/).waitFor();
      await page.reload();
      await heading('Learning').waitFor();
      await menu.click();
      await update.click();
      await page.waitForURL('**/threads/fixture1');
      assert.equal(reviewCreations.length, 2);
      assert.deepEqual(reviewCreations[1], reviewCreations[0]);
      assert.equal(reviewCreations[0].source, 'one');
      assert.equal(reviewCreations[0].id, 'Areas/Learning.md');
      assert.match(reviewCreations[0].requestId, /^[0-9a-f-]{36}$/);
      assert.deepEqual(areaCreations, []);
      const areaLink = composerContext.getByRole('link', { name: 'Learning', exact: true });
      await areaLink.waitFor();
      await page.reload();
      await page.getByTestId('app-page-header-content-row').getByText('Update relationships · Learning', { exact: true }).waitFor();
      await openComposerPill(areaLink, areaPath(reviewCreations[0].id), 'Learning', 'composer-area-review');
      assert.equal(reviewCreations.length, 2);
    } else if (mode === 'relationships') {
      await openLearning();
      await link('Learn woodworking').waitFor();
      await switchArea('Unassigned area');
      await link('Unresolved project').waitFor();
      await areasCrumb.click();
      await heading('Areas').waitFor();
    } else if (mode === 'area-boundary') {
      await openLearning();
      await link('Learn woodworking').waitFor();
      await switchArea('Empty Area 0');
      await nav.getByText('No projects in this Area yet.').waitFor();
      await switchArea();
      assert.equal(await nav.getByRole('link', { name: /^Empty Area \d$/ }).count(), 8);
    } else if (mode === 'malformed') {
      await nav.getByText('Some projects or Areas could not be loaded. Inventory totals are unconfirmed.').waitFor();
      const details = nav.getByText('Notes with invalid frontmatter');
      await details.focus();
      await page.keyboard.press('Enter');
      await nav.getByText('Projects/Broken.md', { exact: true }).waitFor();
      await openLearning();
      const menu = nav.getByRole('button', { name: 'Actions for project Learn woodworking' });
      await menu.press('Enter');
      const unavailable = menuItem('Edit Areas…');
      const done = menuItem('Mark as done');
      assert.ok(await unavailable.isDisabled());
      const items = page.getByRole('menuitem');
      assert.deepEqual(await items.allTextContents(), ['Open in Obsidian', 'Rename…', 'Edit Areas…', 'Mark as done']);
      assert.deepEqual(await items.evaluateAll(nodes => nodes.map(item => {
        const icon = item.firstElementChild;
        return [icon?.hasAttribute('data-icon-root'), icon?.getAttribute('aria-hidden'), icon?.checkVisibility()];
      })), Array(4).fill([true, 'true', true]));
      await focusMenuItem(menuItem('Rename…'));
      await page.keyboard.press(width === 390 ? 'Tab' : 'ArrowDown');
      await waitForFocus(done);
      await page.keyboard.press(width === 390 ? 'Shift+Tab' : 'ArrowUp');
      await waitForFocus(menuItem('Rename…'));
      await page.screenshot({ path: join(artifacts, `project-menu-disabled-${width}.png`) });
      await page.keyboard.press('Escape');
      await unavailable.waitFor({ state: 'hidden' });
      await waitForFocus(menu);
      await menu.press('Enter');
      await unavailable.waitFor();
      if (width === 390) await page.locator('[data-persistent-drawer-backdrop][data-state="open"]').click({ position: { x: 30, y: 30 } });
      else await heading('Learning').click();
      await unavailable.waitFor({ state: 'hidden' });
      assert.equal(projectChanges.length, 0);
    } else if (mode === 'in-step') await renderedInStep({ page, base, width, artifacts, nav, state: inStep,
      projectPath: `/plugins/gtd/projects/${Buffer.from(JSON.stringify([ref.source, projectId])).toString('base64url')}` });
    else if (mode === 'empty') await nav.getByText('No Areas yet.').waitFor();
    else if (mode === 'error') await nav.getByRole('alert').waitFor();
    else if (mode === 'loading') await nav.getByText('Loading GTD…').waitFor();
    else {
      await nav.getByText('Thread associations', { exact: true }).click();
      await nav.getByText('Unavailable project (2)', { exact: true }).waitFor();
      await page.goto(`${base}/plugins/gtd/projects/${Buffer.from(JSON.stringify([ref.source, 'Projects/Deleted.md'])).toString('base64url')}`);
      await nav.getByText('This project is unavailable in the current inventory.').waitFor();
    }
    assert.equal(await nav.evaluate(el => el.scrollWidth > el.clientWidth), false);
    assert.deepEqual(errors, []);
    await page.screenshot({ path: join(artifacts, `${mode}-${width}.png`) });
    console.log(`${mode} ${width}: rendered and checked`); await page.close();
  }
  await standIn?.noLimits();
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({
    rendered: true, reviewedModes, widths: [1280, 390],
    runtimeReads: ['obsidian.status (empty vaults)', 'obsidian.writeProperties caller refusal before note access', 'gtd.projects (unconfigured)', 'bounded GTD read diagnostic'],
    accountWrites: false, providerRuns: peoplePreview ? 'synthetic only' : false,
  }));
  console.log(`Evidence: ${artifacts}`);
} catch (error) {
  await copyFile(join(root, 'server.log'), join(artifacts, 'server.log'));
  if (daemon) await copyFile(join(root, 'daemon.log'), join(artifacts, 'daemon.log'));
  for (const [index, open] of (browser?.contexts().flatMap(context => context.pages()) ?? []).entries())
    await open.screenshot({ path: join(artifacts, `failure-${index}.png`) }).catch(() => {});
  await writeFile(join(artifacts, 'gtd.log'), await cli('plugin', 'logs', 'gtd', '-n', '300').catch(failure => String(failure)));
  console.error(`Disposable BB diagnostics: ${artifacts}`);
  console.error(error);
  throw error;
} finally {
  await browser?.close();
  daemon?.kill('SIGTERM');
  server.kill('SIGTERM'); await Promise.race([new Promise(r => server.once('exit', r)), new Promise(r => setTimeout(r, 10000))]);
  if (server.exitCode !== 0) console.error('Retained disposable root:', root);
  else await rm(root, { recursive: true, force: true }).catch(error => console.error('Could not remove the disposable root:', error.code));
}
