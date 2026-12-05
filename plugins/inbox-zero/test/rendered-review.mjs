// Stock BB with disposable state, synthetic Fastmail and GTD, and a local ACP agent.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { renderedHistory } from './rendered-history.mjs';
import { renderedHistoryLoading } from './rendered-history-loading.mjs';
import { renderedHistoryTouch } from './rendered-history-touch.mjs';
import { deckRpc } from '../deck-contract.ts';

const fixtures = {
  account: 'u12345678',
  area: 'Community events',
  project: 'Organize the Repair Café',
  nextProject: 'Find a summer venue',
  subjects: ['Confirm the volunteer rota', 'Summer venue availability', 'Loading entrance and arrival time'],
  pitchSubject: 'Generic unsolicited service pitch',
  largeSubjects: ['Cedar procurement', 'Stadium insurance', 'Ceramics invoice', 'Winter athletics'],
  sender: { address: 'alex@library.example', name: 'Alex' },
};
const script = fileURLToPath(import.meta.url);
const pkg = fileURLToPath(new URL('../', import.meta.url));
const ref = (kind, title) => {
  const id = (kind === 'area' ? 'Areas/' : 'Projects/') + title + '.md';
  return { kind, id, source: 'one', title, href: '/plugins/gtd/' + kind + 's/' + Buffer.from(JSON.stringify(['one', id])).toString('base64url') };
};
const area = ref('area', fixtures.area);
const project = ref('project', fixtures.project);
const nextProject = ref('project', fixtures.nextProject);
const replyUrl = 'https://example.com/message';
const excerpt = 'Can you confirm the details for our visit? [Quoted email text](https://example.com/quoted)';
const example = index => ({
  context: [
    `A reply arrived. [Read the reply](${replyUrl})`,
    'The Area already coordinates the volunteer team. The venue still needs a project.',
    'The project note confirms that volunteers arrive at 9:30 and use the loading entrance.',
  ][index - 1],
  sender: fixtures.sender, area, ...(index === 2 ? { create: { title: nextProject.title, expectedId: nextProject.id } } : { project }),
  action: { title: ['Send the volunteer rota', 'Book a venue tour', 'Confirm the loading entrance and arrival time'][index - 1],
    destination: index === 2 ? 'area' : 'project', context: 'Email', due: '2026-12-12' },
  ...(index === 3 ? { draft: { title: 'Confirm arrival and the loading entrance',
    body: 'Hi Alex, we will arrive at 9:30 and use the loading entrance.' } } : {}),
  defaults: index === 3 ? ['action', 'draft'] : ['action'],
  options: index === 1 ? [{ label: 'Review unsubscribe', instruction: 'Open the unsubscribe review for this exact synthetic message.' }] : [],
});

async function checkActivity({ page, base, artifacts }) {
  const rpc = method => '**/api/v1/plugins/inbox-zero/rpc/' + method;
  const activity = page.locator('.deck-activity');
  const spinner = activity.locator('.deck-spinner');
  const results = page.getByRole('button', { name: 'Results', exact: true });
  const exampleRow = { conversationId: 'T1', subject: 'Synthetic current card', questionPending: false };
  const current = { ...exampleRow, status: 'current', card: {
    summary: 'Synthetic summary', recommendation: 'Synthetic recommendation', links: [],
    options: [{ label: 'Choose this', instruction: 'Choose this' }, { label: 'Choose another', instruction: 'Choose another' }],
  } };
  const session = {
    id: randomUUID(), scope: { accountId: fixtures.account, mailboxId: 'screener', order: 'oldest', lookAhead: 2 },
    phase: 'active', folder: 'Synthetic screening', current: null, reviewed: 0, lane: null, rows: [], results: [],
    startup: { stage: 'screening', screened: 4, total: 8, archived: 1, blocked: 1, uncertain: 1, settling: false },
  };
  let revision = 0;
  let snapshot = session;
  const respond = (route, value) => route.fulfill({
    json: { ok: true, result: deckRpc.deckRead.output.parse({ revision: ++revision, session: value }) },
  });
  const submission = Promise.withResolvers();
  const endpoint = base + '/plugins/inbox-zero/inbox-zero';
  await page.route(rpc('deckRead'), route => respond(route, snapshot));
  await page.route(rpc('deckSubmit'), async route => {
    await submission.promise;
    await respond(route, snapshot);
  });
  try {
    await page.setViewportSize({ width: 390, height: 740 });
    await page.goto(endpoint);
    await page.getByRole('progressbar', { name: 'Messages screened for standing rules' }).waitFor({ state: 'visible' });
    await spinner.waitFor({ state: 'visible' });
    await page.getByText('Standing cleanup could not verify 1 message.', { exact: false }).waitFor();
    await page.getByText('Subject details are unavailable for 1 archive.').waitFor();
    assert.equal(await page.locator('.deck').getByRole('alert').count(), 0);
    await page.screenshot({ path: join(artifacts, 'review-screening-warning-narrow.png') });
    await results.press('Enter');
    await page.getByRole('heading', { name: 'Results' }).waitFor();
    assert.ok(await spinner.isVisible());
    await page.getByRole('button', { name: 'Back to review' }).press('Enter');
    snapshot = { ...session, startup: undefined, current: current.conversationId, rows: [current,
      { ...exampleRow, conversationId: 'T2', subject: 'Next card', status: 'preparing' }] };
    await activity.filter({ hasText: 'Preparing upcoming cards' }).waitFor();
    await activity.getByText('Ready for your decision.').waitFor();
    const choose = page.getByRole('button', { name: 'Choose this', exact: true });
    assert.ok(await choose.isEnabled());
    await page.screenshot({ path: join(artifacts, 'review-look-ahead-narrow.png') });
    snapshot = { ...snapshot, rows: [current, { ...exampleRow, conversationId: 'T3', status: 'waiting' }] };
    await spinner.waitFor({ state: 'detached' });
    await choose.press('Enter');
    await activity.filter({ hasText: 'Submitting your request' }).waitFor();
    assert.ok(await spinner.isVisible());
    await results.press('Enter');
    assert.ok(await spinner.isVisible());
    snapshot = { ...session, startup: undefined, lane: { conversationId: 'T1', kind: 'decision' }, rows: [
      { ...exampleRow, status: 'working' }, { ...exampleRow, conversationId: 'T2', status: 'queued', questionPending: true },
    ] };
    submission.resolve();
    await activity.filter({ hasText: 'Applying decisions · Running a queued question' }).waitFor();
    assert.ok(await spinner.isVisible());
    snapshot = { ...session, phase: 'stopped', startup: { ...session.startup, settling: true } };
    await activity.filter({ hasText: 'Waiting for running work to settle.' }).waitFor();
    assert.ok(await spinner.isVisible());
    await page.getByRole('button', { name: 'Back to review' }).press('Enter');
    snapshot = { ...snapshot, startup: undefined,
      progress: { total: 8, moved: 0, discovery: 'verified', skim: 'scanning', settling: true } };
    await page.getByRole('progressbar', { name: 'Starting messages accounted for' }).waitFor();
    assert.ok(await spinner.isVisible());
    snapshot = { ...snapshot, progress: undefined };
    await page.getByText('Resume when you’re ready to continue.').waitFor();
    assert.equal(await spinner.count(), 0);
    snapshot = { ...session, startup: { ...session.startup, stage: 'first_card' },
      rows: [{ ...exampleRow, status: 'blocked', detail: 'Preparation ended without a card.' }] };
    await page.getByText('Open Results to follow up on messages that need attention.').waitFor();
    assert.equal(await spinner.count(), 0);
    assert.equal(await page.getByText('The next email will appear here.').count(), 0);
    await results.press('Enter');
    await page.getByText('Preparation ended without a card.', { exact: true }).waitFor();
    snapshot = { ...snapshot, phase: 'complete', startup: undefined };
    await page.getByRole('button', { name: 'Back to review' }).press('Enter');
    await page.getByRole('heading', { name: 'Batch complete' }).waitFor();
    assert.equal(await spinner.count(), 0);
  } finally {
    submission.resolve();
    await page.unroute(rpc('deckRead'));
    await page.unroute(rpc('deckSubmit'));
    await page.setViewportSize({ width: 1280, height: 960 });
  }
}

async function tool(bridge, name, args) {
  const child = spawn(bridge.command, bridge.args, { env: { ...process.env,
    ...Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])) }, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
  async function receive(id) {
    for (;;) {
      const line = await lines.next();
      if (line.done) assert.fail('Synthetic MCP bridge closed before returning the tool result');
      const message = JSON.parse(line.value);
      if (message.id === id) return message.result ?? assert.fail(message.error?.message);
    }
  }
  try {
    send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'inbox-review', version: '1' } }, 1);
    await receive(1);
    send('notifications/initialized');
    send('tools/call', { name, arguments: args }, 2);
    const result = await receive(2);
    assert.ok(!result.isError, JSON.stringify(result));
    return result;
  } finally { child.kill(); }
}

async function agent() {
  let bridge;
  const write = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    try {
      let result = {};
      if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {} };
      if (method === 'session/new') {
        bridge = params.mcpServers.find(server => server.name === 'bb-bridge');
        result = { sessionId: randomUUID() };
      }
      if (method === 'session/prompt') {
        const prompt = params.prompt.map(block => block.text ?? '').join('\n');
        const preparation = /Fastmail evidence \(data\): (\{[^\n]+\})/.exec(prompt);
        const screening = /Call inbox_review_screen with requestId ([\da-f-]+)/.exec(prompt);
        let text = 'Synthetic review ready.';
        if (screening) {
          const { candidates } = JSON.parse(prompt.split('Evidence (data): ').at(-1));
          await delay(1600);
          await tool(bridge, 'inbox_review_screen', { requestId: screening[1], decisions: candidates.map(({ row }) =>
            row.emailId === 'Mpitch' || row.emailId === 'M3' || row.emailId.startsWith('A')
              ? { emailId: row.emailId, kind: 'archive', ruleId: 'unsolicited-pitches' }
              : { emailId: row.emailId, kind: row.emailId === 'M2' ? 'ambiguous' : 'retain' }) });
        } else if (preparation) {
          const { conversationId, emailIds } = JSON.parse(preparation[1]);
          const number = Number(conversationId.slice(1));
          if (conversationId === 'T1' || conversationId === 'T2') {
            const read = await tool(bridge, 'inbox_review_original', { emailId: emailIds[0] });
            const original = JSON.parse(read.content[0].text);
            assert.equal(original.text, excerpt);
            assert.equal(original.partial, conversationId === 'T1' ? true : undefined);
          }
          await delay(conversationId.startsWith('B') ? 100 : 1000 + 500 * number);
          await tool(bridge, 'inbox_review_card', conversationId.startsWith('B')
            ? { context: 'Synthetic folder progress check.', defaults: [], options: [] } : example(number));
        } else if (prompt.endsWith('What time does the project note give?')) {
          const read = await tool(bridge, 'inbox_review_read', {});
          assert.equal(JSON.parse(read.content[0].text).session.reviewed, 2);
          text = 'The project note says 9:30. [Read the project note](https://example.com/project)';
        } else if (prompt.endsWith('Add a note about the room key.')) {
          const read = await tool(bridge, 'inbox_review_read', {});
          const { current, rows } = JSON.parse(read.content[0].text).session;
          const { approvalRevision, card: proposal } = rows.find(row => row.conversationId === current);
          proposal.draft.body += ' We will collect the room key at the front desk.';
          await tool(bridge, 'inbox_review_revise', { approvalRevision, proposal });
          text = 'I added the room key to the draft.';
        } else if (prompt.endsWith('/review-probe')) {
          text = 'The native command reached the review thread.';
        }
        write({ method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'available_commands_update', availableCommands: [
            { name: 'review-probe', description: 'Check native commands in this thread' },
          ] } } });
        write({ method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
        result = { stopReason: 'end_turn' };
      }
      write({ id, result });
    } catch (error) { write({ id, error: { code: -32603, message: String(error) } }); }
  }
}

async function renderedReview() {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const bb = process.env.BB_REVIEW_APP_ROOT;
  const chrome = process.env.BB_REVIEW_CHROME;
  assert.ok(bb && chrome, 'Set BB_REVIEW_APP_ROOT and BB_REVIEW_CHROME');
  const port = Number(process.env.BB_REVIEW_PORT ?? 43014);
  const root = await mkdtemp(join(tmpdir(), 'inbox-bb-review-'));
  const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? await mkdtemp(join(tmpdir(), 'inbox-review-evidence-'));
  const base = 'http://127.0.0.1:' + port;
  const home = join(root, 'home');
  const effects = join(root, 'effects.jsonl');
  const releasePage = join(root, 'release-review-page');
  await Promise.all([mkdir(home), mkdir(artifacts, { recursive: true })]);
  const env = { PATH: '/usr/bin:/bin', HOME: home, NODE_ENV: 'production', BB_DATA_DIR: join(root, 'data'),
    BB_SERVER_PORT: String(port), BB_SERVER_BIND_HOST: '127.0.0.1', BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
  const cli = async (...args) => (await promisify(execFile)(process.execPath, [join(bb, 'host-daemon/dist/bb'), ...args],
    { cwd: root, env, timeout: 120000 })).stdout;
  const processes = [];
  function start(name, entry, ...args) {
    const file = openSync(join(root, name + '.log'), 'w', 0o600);
    const child = spawn(process.execPath, [join(bb, entry), ...args], { cwd: root, env, stdio: ['ignore', file, file] });
    closeSync(file);
    processes.push(child);
    return child;
  }
  async function install(id, handlers) {
    const directory = join(root, id);
    await mkdir(directory);
    await symlink(join(pkg, 'node_modules'), join(directory, 'node_modules'));
    await writeFile(join(directory, 'package.json'), JSON.stringify({
      name: 'bb-plugin-' + id, version: '0.0.1', type: 'module',
      engines: { bb: '>=0.50.1', bbPluginSdk: '>=0.6.157 <1' },
      bb: { name: 'Synthetic ' + id, description: 'Fixture for Inbox Zero Review', branding: { icon: 'Inbox' }, server: './server.js' },
    }));
    await writeFile(join(directory, 'server.js'), `
import { z } from 'zod';
import { appendFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const effect = (method, input) => appendFile(${JSON.stringify(effects)}, JSON.stringify({ method, input }) + '\\n');
const { account, sender, subjects, largeSubjects, pitchSubject } = ${JSON.stringify(fixtures)};
const area = ${JSON.stringify(area)};
const project = ${JSON.stringify(project)};
const nextProject = ${JSON.stringify(nextProject)};
const rows = subjects.map((subject, i) => ({ emailId: 'M' + (i + 1), conversationId: 'T' + (i + 1), subject }));
const large = Array.from({ length: 116 }, (_, i) => {
  const conversation = i < 2 || i === 26 ? 1 : i === 115 ? 4 : i < 58 ? 2 : 3;
  return { emailId: 'X' + (i + 1), conversationId: 'B' + conversation, subject: largeSubjects[conversation - 1] };
});
const pitch = { emailId: 'Mpitch', conversationId: 'T1', subject: pitchSubject };
const autoOnly = ['Earlier pitch', 'Another pitch', '<strong>Last pitch</strong>', '  '].map((subject, i) =>
  ({ emailId: 'A' + i, conversationId: 'A' + i, subject }));
const all = [...rows, ...large, pitch, ...autoOnly];
const archived = new Set();
const rulePath = 'Rules/Unsolicited pitches.md';
const ruleProperties = { 'inbox-zero-rule': true, 'rule-id': 'unsolicited-pitches', mode: 'preview',
  action: 'archive', 'match-mailboxes': ['Screener', 'Automatic only'], 'match-from': sender.address };
const ruleText = '## When it matches\\nGeneric unsolicited service pitch. Exclude known correspondents.\\n## What to do\\nArchive the exact pitch.';
const journal = new Map();
const ruleNote = { hash: hash(ruleText), text: ruleText, properties: ruleProperties,
  headings: ['When it matches', 'What to do'].map(title => ({ title, depth: 2, start: ruleText.indexOf('## ' + title), end: 0 })) };
const rowById = new Map(all.map(row => [row.emailId, row]));
const original = row => ({ id: row.emailId, subject: row.subject, receivedAt: '2026-12-04T17:00:00Z',
  url: 'https://app.fastmail.com/mail/Archive/' + row.conversationId + '.' + row.emailId + '?u=12345678' });
const notes = new Map([[area.id, []], [project.id, []]]);
const projects = [{ ...project, areaId: area.id }];
let draftSaved = false;
let contactSaved = false;
let brokenAttempt = 0;
const mailboxOf = id => id.startsWith('A') ? 'auto' : id.startsWith('X') ? 'large' : 'screener';
const source = input => ({ accountId: account, emailId: input.emailId, mailboxIds: [mailboxOf(input.emailId)],
  identity: hash(input.emailId), version: hash(rowById.get(input.emailId).conversationId + (draftSaved && input.emailId === 'M3' ? 'draft' : '')) });
export default bb => {
  const handlers = { ${handlers} };
  bb.rpc.register(Object.fromEntries(Object.keys(handlers).map(method => [method, { input: z.unknown(), output: z.unknown() }])), handlers);
};`);
    await cli('plugin', 'install', directory, '--yes', '--json');
  }
  let browser;
  try {
    const server = start('server', 'server/dist/index.js');
    for (let attempt = 0; ; attempt++) {
      assert.equal(server.exitCode, null);
      if (await fetch(base).then(response => response.ok).catch(() => false)) break;
      assert.ok(attempt < 100, 'Disposable BB did not start');
      await delay(200);
    }
    start('daemon', 'dist/bb-app.js', 'host-daemon', 'join', '--server-url', base);
    await install('fastmail', `
      inboxZeroFolders: () => ({ accountId: account, folders: [
        { id: 'screener', path: 'Screener', inbox: false }, { id: 'empty', path: 'Empty folder', inbox: false },
        { id: 'broken', path: 'Unavailable folder', inbox: false },
        { id: 'large', path: 'Synthetic folder', inbox: false },
        { id: 'auto', path: 'Automatic only', inbox: false },
      ] }),
      inboxZeroReviewPage: async ({ mailboxId, order, cursor }) => {
        if (mailboxId === 'broken' && !brokenAttempt++) throw new Error('SYNTHETIC_PROVIDER_BODY');
        if (mailboxId === 'large' && cursor) {
          for (let attempts = 0; ; attempts++) {
            if (await stat(${JSON.stringify(releasePage)}).then(() => true, () => false)) break;
            if (attempts >= 220) throw new Error('Synthetic page was not released');
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }
        await new Promise(resolve => setTimeout(resolve, 800));
        const inventory = mailboxId === 'large' ? large : mailboxId === 'auto' ? autoOnly
          : mailboxId === 'screener' ? [rows[0], pitch, ...rows.slice(1)] : [];
        const pending = inventory.filter(row => !archived.has(row.emailId));
        const sorted = order === 'oldest' ? pending : [...pending].reverse();
        const offset = cursor?.offset ?? 0;
        return { status: 'page', state: 'stable', total: sorted.length, rows: sorted.slice(offset, offset + 25) };
      },
      inboxZeroReviewConversation: ({ mailboxId, conversationId, order }) => {
        const members = all.filter(row => row.conversationId === conversationId &&
          mailboxOf(row.emailId) === mailboxId && !archived.has(row.emailId));
        return { rows: order === 'oldest' ? members : members.reverse() };
      },
      inboxZeroReviewMetadata: ({ emailIds, skim }) => ({ rows: emailIds.map(emailId => {
        const row = rowById.get(emailId);
        return { ...row, inFolder: emailId !== 'X116' && !archived.has(emailId), ...(skim ? { skim: {
          subject: row.subject, sender: sender.address, receivedAt: '2026-12-04T17:00:00Z', preview: 'Synthetic preview',
        } } : {}) };
      }) }),
      inboxZeroOriginal: input => ({ original: original(rowById.get(input.emailId)), sender: sender.address }),
      inboxZeroEvidence: input => {
        const row = rowById.get(input.emailId);
        const wrap = (id, text) => ({ ...original({ ...row, emailId: id }), text });
        const messages = [wrap(row.emailId, row.emailId === 'Mpitch'
          ? 'We sell generic marketing services. Would you like a demo?' : ${JSON.stringify(excerpt)})];
        if (row.emailId === 'M1') messages[0].partial = true;
        if (row.emailId === 'M1') messages.unshift(wrap('Mearlier', 'Volunteers requested a rota last week. ' +
          'Please confirm the shift lead and the arrival time for each team. '.repeat(8)));
        if (draftSaved && row.emailId === 'M3') messages.push(wrap('Mdraft', 'Verified reply draft.'));
        return { ...source(input), ...(input.standing ? { standingMetadata: { to: [], attachments: [] } } : {}), messages,
          coverage: { total: messages.length, incomplete: messages.some(message => message.partial) }, sender: sender.address };
      },
      inboxZeroArchivePreview: input => source(input),
      inboxZeroRouteState: () => ({
        email: sender.address, contact: contactSaved ? { name: sender.name } : null,
        available: true, proof: hash([sender.address, contactSaved]),
      }),
      inboxZeroRouteWrite: async input => {
        if (input.accountId !== account || input.emailId !== 'M1' || input.name !== sender.name ||
            input.group !== undefined || contactSaved || input.expected !== hash([sender.address, false]))
          throw new Error('Unexpected contact scope');
        await effect('contact', input);
        contactSaved = true;
        return { state: 'confirmed' };
      },
      inboxZeroReplySource: input => ({ source: { ...original(rows[2]), identity: source(input).identity, correspondent: sender.address } }),
      inboxZeroReplyTrace: () => ({ drafts: [], sent: [], incomplete: false }),
      inboxZeroReplyDraft: async input => {
        await effect('draft', input);
        draftSaved = true;
        return { outcome: 'confirmed', confirmedDraftId: 'Mdraft' };
      },
      inboxZeroStandingMetadata: input => ({ ...source(input), sender: sender.address, standingMetadata: { to: [], attachments: [] } }),
      inboxZeroStandingSource: input => ({ ...source(input), version: source(input).identity,
        conversationId: rowById.get(input.emailId).conversationId, expectedMailboxIds: [mailboxOf(input.emailId)] }),
      inboxZeroArchive: async input => {
        await effect('archive', input);
        if (input.filing === 'standing') {
          if (input.emailId === 'M3') {
            await new Promise(resolve => setTimeout(resolve, 3000));
            return 'uncertain';
          }
          archived.add(input.emailId);
        }
        return 'confirmed';
      },
    `);
    await install('gtd', `
      browseInventory: () => ({ projects: { source: { id: 'one', scope: 'Projects' }, projects, complete: true },
        areas: { source: { id: 'one' }, areas: [area] } }),
      listContexts: () => ({ source: 'one', names: ['Email'] }),
      readNoteActions: ({ id }) => ({ version: hash(notes.get(id)), actions: notes.get(id) }),
      inboxZeroCreateProject: async input => {
        await effect('project', input);
        notes.set(nextProject.id, []);
        projects.push({ ...nextProject, areaId: area.id });
        return { state: 'created', id: nextProject.id };
      },
      changeNoteAction: async input => {
        await effect(input.change.operation, input);
        const items = notes.get(input.id);
        if (input.change.operation === 'add') items.push({ line: items.length + 1, status: 'todo',
          text: input.change.text + ' [[Contexts/Email]]' });
        else items.find(item => item.line === input.change.line).status = input.change.status;
        return { outcome: 'saved_locally_pending_sync' };
      },
    `);
    await install('obsidian', `
      vaultLocations: () => ({ vaults: [{ id: 'synthetic', name: 'Synthetic vault', root: '' }], incomplete: false }),
      vaultInventory: async () => {
        await new Promise(resolve => setTimeout(resolve, 1300));
        return { notes: [{ path: rulePath, properties: ruleProperties, malformed: false }], folders: ['Rules'], incomplete: false };
      },
      listChildren: () => ({ incomplete: false, entries: [...journal.keys()].map(path =>
        ({ name: path.split('/').at(-1), kind: 'markdown' })) }),
      inboxZeroReadNote: ({ path }) => {
        if (path === rulePath) return ruleNote;
        if (!journal.has(path)) return null;
        const text = journal.get(path);
        return { hash: hash(text), text, properties: {}, headings: [] };
      },
      createNote: ({ path, text, operationId }) => {
        if (journal.has(path)) throw new Error('Already exists');
        journal.set(path, text);
        return { outcome: 'saved_locally_pending_sync', operationId };
      },
      inboxZeroAppendDecision: async ({ path, text, expectedHash, operationId }) => {
        if (expectedHash !== hash(journal.get(path))) throw new Error('Journal changed');
        journal.set(path, journal.get(path) + text + '\\n');
        await effect(text.includes('execution pending') ? 'pending' : 'outcome', {});
        return { outcome: 'saved_locally_pending_sync', operationId };
      },
    `);
    await cli('plugin', 'install', pkg, '--yes', '--json');
    await cli('plugin', 'config', 'inbox-zero', 'set', 'vault', 'synthetic');
    await cli('plugin', 'config', 'inbox-zero', 'set', 'rulesPath', 'Rules');
    await cli('plugin', 'config', 'inbox-zero', 'set', 'logPath', 'Journal');
    await cli('plugin', 'config', 'provider-acp', 'set', 'customAgents', JSON.stringify([{
      id: 'inbox-review', displayName: 'Synthetic review', command: process.execPath, args: [script, '--agent'],
    }]));
    await cli('settings', 'general', 'defaultProviderId', 'acp-inbox-review');
    await cli('settings', 'general', 'onboardingCompletedAt', new Date().toISOString());
    const initial = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckRead', '--json'));
    assert.equal((initial.result ?? initial).session, null);
    browser = await chromium.launch({ headless: true, executablePath: chrome,
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
    const page = await browser.newPage({ viewport: { width: 1280, height: 960 }, permissions: ['microphone'] });
    page.setDefaultTimeout(40000);
    const deck = page.locator('.deck');
    async function wheelToBottom(target) {
      const panel = await page.getByTestId('plugin-panel-body').boundingBox();
      const before = await target.boundingBox();
      assert.ok(panel && before && before.y + before.height > panel.y + panel.height,
        'The bottom of the fixture starts below the visible BB panel');
      const scrollTop = await deck.evaluate(node => node.scrollTop);
      await page.mouse.move(panel.x + 8, panel.y + panel.height / 2);
      await page.mouse.wheel(0, 4000);
      await page.waitForFunction(start => {
        const node = document.querySelector('.deck');
        return node.scrollTop > start && node.scrollHeight - node.clientHeight - node.scrollTop <= 1;
      }, scrollTop, { timeout: 5000 });
      const after = await target.boundingBox();
      assert.ok(after && after.y >= panel.y && after.y + after.height <= panel.y + panel.height,
        'Wheel scrolling reveals the bottom of the fixture inside the BB panel');
    }
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    if (process.argv.includes('--history')) {
      await renderedHistory({ page, base, root, artifacts, cli });
      const historyChecks = await Promise.allSettled([
        renderedHistoryLoading({ browser, base, artifacts }),
        renderedHistoryTouch({ browser, base, artifacts }),
      ]);
      const failures = historyChecks.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, 'Mail flow loading or touch checks failed');
      assert.deepEqual(errors, []);
      return;
    }
    await checkActivity({ page, base, artifacts });
    await page.goto(base + '/plugins/inbox-zero/inbox-zero');
    await page.getByRole('button', { name: 'Start review' }).click();
    await page.getByRole('status').filter({ hasText: 'Loading standing rules' }).waitFor();
    await page.screenshot({ path: join(artifacts, 'review-loading.png') });
    await page.getByRole('progressbar', { name: 'Messages screened for standing rules' }).waitFor();
    await deck.locator('.deck-spinner').waitFor({ state: 'visible' });
    await page.screenshot({ path: join(artifacts, 'review-screening.png') });
    await page.getByRole('button', { name: 'Stop', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: 'Review stopped' }).waitFor();
    const resume = page.getByRole('button', { name: 'Resume', exact: true });
    await resume.and(page.locator(':enabled')).waitFor();
    await resume.press('Enter');
    await page.getByRole('progressbar', { name: 'Messages screened for standing rules' }).waitFor();
    const autoArchives = page.getByRole('region', { name: 'Automatic archives' });
    const pitchOutcome = autoArchives.getByRole('listitem').filter({ hasText: fixtures.pitchSubject });
    await pitchOutcome.getByText('Automatically archived · Unsolicited pitches').waitFor();
    await page.screenshot({ path: join(artifacts, 'review-automatic-screening.png') });
    await page.getByRole('heading', { name: fixtures.subjects[0] }).waitFor();
    await page.getByText(/1 archived by standing rules/).waitFor();
    await page.getByText(/1 left for review because the rule match was unclear/).waitFor();
    await page.getByText(/1 archive or decision log outcome is unconfirmed/).waitFor();
    assert.equal(await autoArchives.getByRole('listitem').count(), 1);
    assert.ok(await pitchOutcome.isVisible());
    const firstDecision = deck.getByRole('button', { name: 'Add action and archive' });
    await firstDecision.and(page.locator(':enabled')).waitFor();
    const checklist = deck.getByRole('group', { name: 'Review checklist' });
    const contact = checklist.getByRole('checkbox', { name: 'Add Alex to Fastmail Contacts', exact: true });
    const requiredArchive = checklist.getByRole('checkbox', { name: 'Archive reviewed email', exact: true });
    assert.equal(await contact.isChecked(), false);
    assert.match(await contact.getAttribute('aria-describedby'), /details$/);
    assert.ok(await requiredArchive.isChecked());
    assert.ok(await requiredArchive.isDisabled());
    await requiredArchive.press('Space');
    assert.ok(await requiredArchive.isChecked());
    assert.ok(await checklist.getByText('Required final step when you apply this checklist.').isVisible());
    assert.ok(await deck.getByRole('button', { name: 'Review unsubscribe' }).isVisible());
    assert.equal(await deck.getByText('Other choices', { exact: true }).count(), 0);
    await page.screenshot({ path: join(artifacts, 'review-automatic-and-first-decision.png') });
    await page.getByRole('link', { name: fixtures.area }).waitFor();
    const contextLink = deck.getByRole('link', { name: 'Read the reply', exact: true });
    await contextLink.waitFor();
    assert.equal(await contextLink.getAttribute('href'), replyUrl);
    await deck.getByText('A reply arrived. Read the reply', { exact: true }).waitFor();
    await deck.getByText(excerpt, { exact: true }).waitFor();
    const partialExcerpt = deck.getByText('Partial email excerpt. Open the original for the full message.', { exact: true });
    await partialExcerpt.waitFor();
    assert.equal(await deck.getByRole('link', { name: 'Quoted email text' }).count(), 0);
    assert.equal(await page.locator('.prompt-mention-pill svg').count(), 2);
    const reviewChat = deck.getByRole('region', { name: 'BB conversation' });
    const composer = reviewChat.locator('[contenteditable=true]');
    await composer.waitFor();
    assert.equal(await deck.getByText('Prepare one Inbox Zero decision card', { exact: false }).count(), 0);
    await page.setViewportSize({ width: 390, height: 600 });
    await page.context().route(replyUrl, route => route.fulfill({ body: 'Synthetic reply destination' }));
    const [openedReply] = await Promise.all([page.context().waitForEvent('page'), contextLink.press('Enter')]);
    await openedReply.getByText('Synthetic reply destination').waitFor();
    assert.equal(openedReply.url(), replyUrl);
    await openedReply.close();
    await partialExcerpt.waitFor();
    await page.getByRole('link', { name: 'Open original in Fastmail' }).focus();
    await page.keyboard.press('Tab');
    await page.getByText('2 messages in this conversation').and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Enter');
    await page.getByText('Volunteers requested a rota last week.').waitFor();
    await composer.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(artifacts, 'review-scrolled-narrow.png') });
    await page.setViewportSize({ width: 1280, height: 960 });
    await page.screenshot({ path: join(artifacts, 'review-project-desktop.png') });
    const readSession = async () => {
      const read = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckRead', '--json'));
      return (read.result ?? read).session;
    };
    const showThread = async id => JSON.parse(await cli('thread', 'show', id, '--json')).thread;
    const beforeArchive = await readSession();
    const currentBeforeArchive = beforeArchive.rows.find(row => row.status === 'current');
    const parentId = beforeArchive.parentThreadId;
    const beforeEffects = await readFile(effects, 'utf8');
    await cli('thread', 'archive', currentBeforeArchive.threadId);
    assert.equal((await readSession()).phase, 'active');
    assert.equal((await showThread(parentId)).archivedAt, null);
    await cli('thread', 'unarchive', currentBeforeArchive.threadId);
    await cli('thread', 'archive', parentId);
    await page.getByText('Review stopped').waitFor();
    assert.notEqual((await showThread(currentBeforeArchive.threadId)).archivedAt, null);
    await cli('thread', 'unarchive', parentId);
    assert.equal((await readSession()).phase, 'stopped');
    await page.setViewportSize({ width: 390, height: 740 });
    await page.screenshot({ path: join(artifacts, 'review-parent-archived-narrow.png') });
    await resume.and(page.locator(':enabled')).press('Enter');
    await page.getByRole('heading', { name: fixtures.subjects[0] }).waitFor();
    const resumed = await readSession();
    assert.equal(resumed.id, beforeArchive.id);
    assert.equal(resumed.parentThreadId, parentId);
    assert.equal(resumed.progress.total, beforeArchive.progress.total);
    assert.equal(resumed.rows.find(row => row.status === 'current').approvalRevision, currentBeforeArchive.approvalRevision);
    assert.equal((await showThread(currentBeforeArchive.threadId)).archivedAt, null);
    assert.equal(await readFile(effects, 'utf8'), beforeEffects);
    await requiredArchive.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(artifacts, 'review-contact-narrow.png') });
    await page.setViewportSize({ width: 1280, height: 960 });
    const capture = page.getByRole('checkbox', { name: 'Add a GTD action', exact: false });
    await capture.press('Space');
    await deck.getByRole('button', { name: 'Archive', exact: true }).waitFor();
    await capture.press('Space');
    await contact.press('Space');
    assert.ok(await contact.isChecked());
    assert.ok(await requiredArchive.isChecked());
    await page.getByRole('button', { name: 'Add action, add contact, and archive', exact: true }).press('Enter');
    await page.getByText('1 of 3 messages reviewed').waitFor();
    await page.getByRole('heading', { name: fixtures.subjects[1] }).waitFor();
    // The stock host may focus the newly mounted native composer after the heading.
    await page.getByRole('heading', { name: fixtures.subjects[1] }).or(composer).and(page.locator(':focus')).waitFor();
    const beforeReload = await readSession();
    await cli('plugin', 'disable', 'inbox-zero');
    await cli('thread', 'archive', parentId);
    await cli('plugin', 'enable', 'inbox-zero');
    await page.getByText('Review stopped').waitFor();
    const stoppedAfterReload = await readSession();
    assert.equal(stoppedAfterReload.id, beforeReload.id);
    assert.deepEqual(stoppedAfterReload.results, beforeReload.results);
    assert.deepEqual(stoppedAfterReload.startup.automaticArchives, [
      { emailId: 'Mpitch', subject: fixtures.pitchSubject, ruleTitle: 'Unsolicited pitches' },
    ]);
    await pitchOutcome.waitFor();
    await resume.and(page.locator(':enabled')).press('Enter');
    await page.getByRole('heading', { name: fixtures.subjects[1] }).waitFor();
    const afterReload = await readSession();
    assert.equal(afterReload.id, beforeReload.id);
    assert.equal(afterReload.reviewed, 1);
    assert.equal(afterReload.current, beforeReload.current);
    assert.equal(afterReload.rows.find(row => row.status === 'current').approvalRevision,
      beforeReload.rows.find(row => row.status === 'current').approvalRevision);
    assert.equal((await showThread(parentId)).archivedAt, null);
    assert.notEqual((await showThread(currentBeforeArchive.threadId)).archivedAt, null);
    await page.setViewportSize({ width: 390, height: 860 });
    await page.getByText('In ' + fixtures.area + ' · Context Email · Due 2026-12-12').waitFor();
    await page.getByRole('checkbox', { name: 'Create a GTD project', exact: false }).press('Space');
    await page.getByText('In ' + fixtures.nextProject + ' · Context Email · Due 2026-12-12').waitFor();
    assert.equal(await page.locator('.deck').evaluate(node => node.scrollWidth <= node.clientWidth), true);
    await page.screenshot({ path: join(artifacts, 'review-new-project-narrow.png') });
    await page.getByRole('button', { name: 'Create project, add action, and archive' }).press('Enter');
    await page.getByRole('heading', { name: fixtures.subjects[2] }).waitFor();
    const deckState = await readSession();
    const current = deckState.rows.find(row => row.conversationId === deckState.current);
    await page.waitForFunction(async () => {
      const data = await fetch('/api/v1/plugins/inbox-zero/rpc/deckRead', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null',
      }).then(response => response.json());
      return data.result?.session?.results.length === 2 && !data.result.session.archivePending;
    });
    const prepared = await Promise.all(deckState.rows.map(row => showThread(row.threadId)));
    assert.equal(new Set(prepared.map(thread => thread.id)).size, 3);
    const parent = await showThread(deckState.parentThreadId);
    assert.equal(parent.visibility, 'visible');
    assert.ok(prepared.every(thread => thread.visibility === 'visible' && thread.parentThreadId === parent.id && thread.projectId === parent.projectId));
    assert.ok(prepared.filter(thread => thread.id !== current.threadId).every(thread => thread.archivedAt !== null));
    const sendPrompt = async (editor, text) => {
      await editor.fill(text);
      await editor.press('Enter');
    };
    await sendPrompt(composer, 'What time does the project note give?');
    const noteLink = reviewChat.getByRole('link', { name: 'Read the project note', exact: true });
    await noteLink.waitFor();
    assert.equal(await noteLink.getAttribute('href'), 'https://example.com/project');
    const openThread = reviewChat.getByRole('link', { name: 'Open in BB' });
    assert.equal(await openThread.getAttribute('href'), '/threads/' + current.threadId);
    await openThread.press('Enter');
    await page.waitForURL('**/threads/' + current.threadId);
    await page.getByText('What time does the project note give?', { exact: true }).waitFor();
    const nativeComposer = page.locator('[data-follow-up-composer]');
    await nativeComposer.locator('[contenteditable=true]').fill('Add a note about the room key.');
    await nativeComposer.locator('[data-promptbox-submit-action]').click();
    await page.getByText('I added the room key to the draft.', { exact: true }).waitFor();
    await page.goto(base + '/plugins/inbox-zero/inbox-zero');
    await reviewChat.getByText('I added the room key to the draft.', { exact: true }).waitFor();
    await page.getByText('2 of 3 messages reviewed').waitFor();
    await page.getByText('Preview reply draft').press('Enter');
    await page.getByText(/We will collect the room key/).waitFor();
    await page.screenshot({ path: join(artifacts, 'review-revised-draft-narrow.png') });
    await composer.fill('/review-probe');
    await page.getByText('Check native commands in this thread', { exact: true }).waitFor();
    await composer.press('Escape');
    await composer.press('Enter');
    await reviewChat.getByText('The native command reached the review thread.', { exact: true }).waitFor();
    await page.screenshot({ path: join(artifacts, 'review-chat-narrow.png') });
    await page.getByRole('button', { name: 'Add action, save draft, and archive', exact: true }).press('Enter');
    await page.getByText('3 of 3 messages reviewed').waitFor();
    await page.getByRole('heading', { name: 'Folder review complete' }).waitFor();
    assert.ok((await showThread(current.threadId)).archivedAt !== null);
    assert.equal((await showThread(parent.id)).archivedAt, null);
    await page.setViewportSize({ width: 390, height: 490 });
    await page.getByRole('button', { name: 'Results', exact: true }).press('Enter');
    await page.getByText(/marked the action In progress/).waitFor();
    await page.getByText(/added the sender to Fastmail Contacts/).waitFor();
    const results = page.getByRole('region', { name: 'Results' });
    await results.getByRole('heading', { name: 'Results' }).and(page.locator(':focus')).waitFor();
    await wheelToBottom(results.locator('li').last());
    await page.screenshot({ path: join(artifacts, 'review-results-scrolled-narrow.png') });
    for (const subject of fixtures.subjects) {
      await page.keyboard.press('Tab');
      await results.getByRole('button', { name: subject }).and(page.locator(':focus')).waitFor();
    }
    await page.setViewportSize({ width: 390, height: 860 });
    await page.screenshot({ path: join(artifacts, 'review-results-narrow.png') });
    const writes = (await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(writes.splice(0, 6).map(write => [write.method, write.input.emailId]), [
      ['pending', undefined], ['archive', 'Mpitch'], ['outcome', undefined],
      ['pending', undefined], ['archive', 'M3'], ['outcome', undefined],
    ]);
    assert.deepEqual(writes.map(write => write.method), ['add', 'contact', 'archive', 'project', 'add', 'archive', 'add', 'draft', 'edit', 'archive']);
    assert.equal(writes[1].input.name, 'Alex');
    assert.equal(writes[4].input.id, nextProject.id);
    assert.equal(writes[8].input.change.status, 'in_progress');
    assert.ok(await page.getByRole('region', { name: 'Results' }).getByText(fixtures.pitchSubject).isVisible());
    await page.getByLabel('Folder').selectOption('empty');
    await page.getByRole('button', { name: 'Start review' }).press('Enter');
    await page.getByText('No emails to review in this folder.').waitFor();
    await page.screenshot({ path: join(artifacts, 'review-empty-narrow.png') });
    await page.getByLabel('Folder').selectOption('broken');
    await page.getByRole('button', { name: 'Start review' }).press('Enter');
    await page.getByRole('status').filter({ hasText: 'Could not read the folder. Retrying' }).waitFor();
    await page.screenshot({ path: join(artifacts, 'review-retrying-narrow.png') });
    await page.getByText('No emails to review in this folder.').waitFor();
    await page.getByLabel('Folder').selectOption('large');
    await page.getByRole('button', { name: 'Start review' }).press('Enter');
    const archive = page.locator('.deck').getByRole('button', { name: 'Archive', exact: true });
    await page.getByRole('heading', { name: fixtures.largeSubjects[0] }).waitFor();
    await page.getByText(/0 messages reviewed · \d+ found so far/).waitFor();
    assert.equal((await readSession()).progress.total, null);
    assert.ok(await archive.isEnabled());
    await page.screenshot({ path: join(artifacts, 'review-card-before-later-page-narrow.png') });
    await writeFile(releasePage, '');
    await page.getByText('0 of 116 messages reviewed').waitFor();
    assert.ok(await checklist.getByRole('checkbox', { name: 'Archive reviewed emails', exact: true }).isChecked());
    assert.equal(await page.getByRole('progressbar').getAttribute('max'), '116');
    await archive.press('Enter');
    await page.getByText('3 of 116 messages reviewed').waitFor();
    await page.getByRole('heading', { name: fixtures.largeSubjects[1] }).waitFor();
    await page.screenshot({ path: join(artifacts, 'review-folder-progress-narrow.png') });
    await archive.press('Enter');
    await page.getByRole('heading', { name: fixtures.largeSubjects[2] }).waitFor();
    await archive.press('Enter');
    await page.getByRole('heading', { name: 'Folder review complete' }).waitFor();
    await page.getByText('115 of 116 messages reviewed · 1 moved during review').waitFor();
    assert.equal(await page.getByRole('progressbar').getAttribute('value'), '116');
    await page.screenshot({ path: join(artifacts, 'review-folder-complete-narrow.png') });
    await page.getByLabel('Folder').selectOption('auto');
    await page.getByRole('button', { name: 'Start review' }).press('Enter');
    await page.getByText('Standing rules archived every email in this review.').waitFor();
    assert.equal(await autoArchives.getByRole('listitem').count(), 2);
    await autoArchives.getByText('4 archived by standing rules. 2 more in Results.').waitFor();
    await autoArchives.getByText('<strong>Last pitch</strong>', { exact: true }).waitFor();
    await autoArchives.getByText('(No subject)', { exact: true }).waitFor();
    assert.equal((await readSession()).rows.length, 0);
    await page.screenshot({ path: join(artifacts, 'review-automatic-complete-narrow.png') });
    await page.getByRole('button', { name: 'Results', exact: true }).press('Enter');
    const autoResults = page.getByRole('region', { name: 'Results' }).getByRole('region', { name: 'Automatic archives' });
    await autoResults.getByText('Earlier pitch', { exact: true }).waitFor();
    assert.equal(await autoResults.getByRole('listitem').count(), 4);
    await page.screenshot({ path: join(artifacts, 'review-automatic-results-narrow.png') });
    const logs = await cli('plugin', 'logs', 'inbox-zero');
    assert.match(logs, /inboxZeroReviewPage unavailable/);
    assert.doesNotMatch(logs, /SYNTHETIC_PROVIDER_BODY|alex@library.example/);
    assert.deepEqual(errors, []);
    console.log('Rendered synthetic Inbox Zero review passed. Screenshots: ' + artifacts);
  } finally {
    await browser?.close();
    await Promise.all(processes.reverse().map(child => new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill();
    })));
    if (process.env.BB_REVIEW_KEEP_STATE) console.log('Disposable BB state: ' + root);
    else await rm(root, { recursive: true, force: true });
  }
}

if (process.argv.includes('--agent')) await agent();
else await renderedReview();
