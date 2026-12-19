// Stock BB, the shipped Checklist plugin, and a synthetic Fastmail service and ACP agent.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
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
import { boardContainment, reviewAdvice, reviewViewportAndReturn, reviewQueue, reviewPlanEditor } from './rendered-review-interactions.mjs';
import { venue } from './plan-fixture.mjs';

const script = fileURLToPath(import.meta.url);
const pkg = fileURLToPath(new URL('../', import.meta.url));
const accountId = 'u12345678';
const subject = 'Spring workshop venue';
const relatedSubject = 'Venue confirmation from the workshop coordinator';
const otherSubject = 'March venue newsletter';
const topicsQuestion = 'Record the agreed studio layout for 14 March?';
const layoutSteps = [
  'Record the agreed studio layout.', 'Add the maximum occupancy to the venue notes.',
  'Record the agreed arrival time.', 'Record the step-free entrance location.',
  'Record where the projector is stored.', 'Record the room key collection point.',
  'Record the agreed seating arrangement.', 'Record how to access the workshop supplies.',
  'Record the room reset instructions.', 'Record the coordinator’s contact details.',
  'Add the layout confirmation to the workshop records.',
];
const layoutStep = layoutSteps[0];
const renewalStep = 'Draft a reply about venue membership renewal.';
const renewalTitle = 'Venue membership renewal';
const renewalQuestion = 'Draft a renewal reply?';
const newsletterStep = 'Save the venue newsletter to the workshop reference folder.';
const movedSubject = 'Venue deposit receipt';
const repliedSubject = 'Workshop catering update';
const refundBrief = 'You confirmed the catering refund.';
const refundStep = 'Close the catering refund action.';
const standingSubjects = { archive: 'Workshop digest', trash: 'Unsolicited promotion' };
const standingRules = { archive: 'Workshop digests', trash: 'Promotions' };
const fallbackModel = 'claude-fable-5-2';
const chosenModel = 'synthetic-alternate';
const revised = [venue[0], 'Add the deposit call and reply reminder to Spring workshop venue.', venue[2]];
const argument = name => process.argv[process.argv.indexOf(name) + 1];

async function waitFor(check, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(200);
  }
  assert.fail(label);
}
// Browser screenshots and provider-bridge startup can delay the harness on a busy host.
const waitForFile = path => waitFor(() => readFile(path).then(() => true, () => false), 'Missing synthetic release file', 120000);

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

const json = async (bridge, name, input) => JSON.parse((await tool(bridge, name, input)).content[0].text);
async function syntheticEffect(stage) {
  const cli = process.env.BB_CLI;
  assert.ok(cli && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.BB_SERVER_URL));
  const root = await mkdtemp(join(tmpdir(), 'inbox-006-effect-'));
  try {
    const input = join(root, 'input.json');
    await writeFile(input, JSON.stringify({ stage }));
    await promisify(execFile)(process.execPath, [cli, 'plugin', 'rpc', 'call', 'fastmail', 'syntheticVenueEffect',
      '--input-file', input, '--json']);
  } finally { await rm(root, { recursive: true, force: true }); }
}
const list = (contents, statuses = []) => contents.map((content, index) => ({ content, status: statuses[index] ?? 'pending' }));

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
        bridge = params.mcpServers?.find(server => server.name === 'bb-bridge');
        result = { sessionId: randomUUID(), models: { currentModelId: fallbackModel,
          availableModels: [{ modelId: fallbackModel, name: 'Synthetic Fable 5.2' },
            { modelId: chosenModel, name: 'Synthetic alternate' }] } };
      }
      if (method === 'session/prompt') {
        const prompt = params.prompt.map(block => block.text ?? '').join('\n');
        const assignment = /^Review assignment \(data\): (.+)$/m.exec(prompt);
        const approved = /^Approved plan \(data\): (.+)$/m.exec(prompt);
        const screening = /^Call inbox_review_screen with requestId ([0-9a-f-]+)/m.exec(prompt);
        let text = 'Synthetic review ready.';
        if (screening) {
          assert.doesNotMatch(prompt, /Email Triage Decisions\.md|earlier decision notes/i);
          const data = JSON.parse(/^Evidence \(data\): (.+)$/m.exec(prompt)[1]);
          await json(bridge, 'inbox_review_screen', { requestId: screening[1], decisions: data.candidates.map(({ row, applicableRuleIds, earlierDecisions }) => {
            assert.deepEqual(earlierDecisions, { entries: [], more: false, legacy: [] });
            assert.equal(applicableRuleIds.length, 1);
            const rule = data.rules.find(rule => rule.id === applicableRuleIds[0]);
            return { emailId: row.emailId, kind: rule.action, ruleId: rule.id };
          }) });
        } else if (assignment) {
          const { emailIds, refreshId, recheckKey, newMail, ownerReply, discovery } = JSON.parse(assignment[1]);
          if (process.argv.includes('--topics')) {
            await waitForFile(argument('--prepare'));
            const independent = discovery?.assigned?.title === renewalTitle;
            const topic = { title: independent ? renewalTitle : subject,
              question: independent ? renewalQuestion : topicsQuestion,
              reason: 'Dana confirmed the room and asked separately about membership renewal.',
              evidenceIds: ['Mvenue', 'Mprevious'],
              screening: { handling: 'Review the room confirmation.', routing: 'Keep the current routing.',
                responsible: 'The owner confirms the venue.', remaining: independent ? renewalStep : layoutStep } };
            await json(bridge, 'inbox_review_search', { filter: { text: 'venue' } });
            for (const emailId of [...new Set([...emailIds, 'Mvenue', 'Mprevious', ...(independent ? [] : ['Mrelay'])])])
              await json(bridge, 'inbox_review_original', { emailId });
            const group = await json(bridge, 'inbox_review_select_group', {
              conversationIds: independent ? [] : ['Trelay'], topic,
              ...(!independent && { independent: [{ ...topic, title: renewalTitle, question: renewalQuestion,
                conversationIds: ['Tvenue'], screening: { ...topic.screening, remaining: renewalStep } }] }),
            });
            for (const member of group.covered) for (const emailId of member.emailIds)
              await json(bridge, 'inbox_review_original', { emailId });
            await tool(bridge, 'todo_write', { todos: list(independent ? [renewalStep] : layoutSteps) });
            await json(bridge, 'inbox_review_plan_ready', { brief: independent ?
              'Dana asked whether to renew the venue membership. The reply can be drafted separately.' :
              'Dana confirmed that the studio is free on 14 March and fits all 24 people. The coordinator sent the layout separately.',
              ...(refreshId && { refreshId }), ...(recheckKey && { recheckKey }) });
            write({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
            continue;
          }
          const venueMail = emailIds.includes('Mvenue');
          await waitForFile(argument('--prepare'));
          if (newMail) await waitForFile(argument('--requeued'));
          if (!venueMail && !process.argv.includes('--updates')) await waitFor(async () =>
            (await json(bridge, 'inbox_review_read', {})).session.conversations.some(row =>
              row.conversationId === 'Tvenue' && ['ready', 'applying', 'done'].includes(row.status)), 'The earlier fixture should be ready first');
          const original = await json(bridge, 'inbox_review_original', { emailId: emailIds[0] });
          const search = await json(bridge, 'inbox_review_search', { filter: { text: 'venue' } });
          assert.ok(search.rows.some(row => row.emailId === 'Mprevious' && !row.inFolder));
          await json(bridge, 'inbox_review_original', { emailId: 'Mprevious' });
          if (venueMail) await json(bridge, 'inbox_review_original', { emailId: 'Mrelay' });
          const group = await json(bridge, 'inbox_review_select_group', { conversationIds: venueMail ? ['Trelay'] : [] });
          for (const member of group.covered) {
            for (const emailId of member.emailIds) await json(bridge, 'inbox_review_original', { emailId });
          }
          if (venueMail) assert.deepEqual(group.covered.map(row => row.conversationId), ['Tvenue', 'Trelay']);
          if (newMail && !process.argv.includes('--current')) {
            const { entries } = await json(bridge, 'inbox_zero_triage_read', { action: 'list', emailIds });
            assert.equal(entries[0].status, 'requeued');
          }
          if (ownerReply) {
            const reply = await json(bridge, 'inbox_review_original', { emailId: ownerReply.id });
            assert.deepEqual(reply.ownerReply, ownerReply);
            assert.equal(reply.text, 'The catering refund came through.');
          }
          const news = emailIds.includes('Mnews');
          await tool(bridge, 'todo_write', { todos: list(venueMail ? venue : ownerReply ? [refundStep] : news ? [newsletterStep] : []) });
          await json(bridge, 'inbox_review_plan_ready', {
            brief: venueMail ? '**Confirm 14 March** for the spring workshop.\n\nThe coordinator followed up separately. [See the venue guide](https://example.com/venue).' : ownerReply ? refundBrief :
              newMail ? 'The catering conversation has another message.' : 'Read the venue newsletter.',
            ...(venueMail ? { project: { source: 'synthetic', id: 'project-fixture' } } : {}), excerpt: original.text, ...(refreshId ? { refreshId } : {}), ...(recheckKey ? { recheckKey } : {}),
          });
        } else if (approved) {
          const plan = JSON.parse(approved[1]);
          if (process.argv.includes('--topics')) {
            await tool(bridge, 'todo_write', { todos: list(plan.steps, plan.steps.map(() => 'completed')) });
          } else if (prompt.includes('revised plan supersedes')) {
            assert.deepEqual(plan, { steps: [], archive: true });
            await tool(bridge, 'todo_write', { todos: [] });
          } else if (plan.steps.length) {
            assert.deepEqual(plan, { steps: venue, archive: true, covered: [
              { conversationId: 'Tvenue', emailIds: ['Mvenue'] }, { conversationId: 'Trelay', emailIds: ['Mrelay'] },
            ] });
            const { entries } = await json(bridge, 'inbox_zero_triage_read', { action: 'list', emailIds: ['Mrelay'] });
            assert.equal(entries[0].status, 'applying');
            assert.deepEqual(entries[0].covered, plan.covered);
            assert.deepEqual(entries[0].steps, plan.steps);
            await syntheticEffect('project');
            await tool(bridge, 'todo_write', { todos: list(venue, ['completed', 'in_progress']) });
            await waitForFile(argument('--drift'));
            await tool(bridge, 'todo_write', { todos: list(revised, ['completed', 'in_progress']) });
            await waitForFile(argument('--needs-owner'));
            await json(bridge, 'inbox_review_wait_for_owner', { action: {
              reason: 'Adding guests would change the approved work.', nextStep: 'Decide whether to invite guests.',
            } });
            text = 'Should guests be invited?';
          }
        } else if (prompt.includes('Continue the approved plan without inviting anyone')) {
          await json(bridge, 'inbox_review_wait_for_owner', {});
          await syntheticEffect('action');
          await tool(bridge, 'todo_write', { todos: list(revised, ['completed', 'completed', 'in_progress']) });
          await syntheticEffect('draft');
          await tool(bridge, 'todo_write', { todos: list(revised, ['completed', 'completed', 'completed']) });
          text = 'Saved the reply draft.';
        }
        write({ method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
        result = { stopReason: 'end_turn' };
      }
      write({ id, result });
    } catch (error) { write({ id, error: { code: -32603, message: String(error) } }); }
  }
}

async function renderedMailboxes({ page, base, artifacts }) {
  await page.goto(base + '/plugins/inbox-zero/inbox-zero');
  await page.getByText('Add a Fastmail mailbox to start reviewing email.').waitFor();

  const rpc = '**/api/v1/plugins/inbox-zero/rpc/deckMailboxes';
  const inboxId = '12f24e01-756d-4d7c-9490-160e66f74dee';
  const receiptsId = '12f24e01-756d-4d7c-9490-160e66f74def';
  const row = (id, folder, counts, total) => ({ id, folder, counts, total, enabled: true, discovery: 'verified',
    mailbox: { accountId, mailboxId: folder.toLowerCase() } });
  const counts = { up_next: 0, preparing: 0, now: 1, applying: 0, done: 1 };
  const receiptRow = row(receiptsId, 'Receipts', { ...counts, up_next: 1, preparing: 1, applying: 1, done: 0 }, 4);
  let inbox = row(inboxId, 'Inbox', counts, 2);
  await page.route(rpc, route => route.fulfill({ json: { ok: true, result: {
    selected: inbox.id, mailboxes: [inbox, receiptRow],
  } } }));
  const headline = page.getByRole('button', { name: /^Inbox, .* remaining\. Show all stage counts$/ });
  const meter = page.getByRole('group', { name: 'Inbox stage counts' });
  const done = meter.locator('[data-stage="done"]');
  const disclosedDone = page.locator('#deck-counts-' + inboxId).getByRole('listitem').filter({ hasText: /^Done/ });
  async function checkHeadline(label, doneCount, width) {
    await page.getByRole('button', { name: `Inbox, ${label}. Show all stage counts`, exact: true }).waitFor();
    assert.equal(await headline.innerText(), label);
    await meter.getByRole('button', { name: new RegExp(`^Done, ${doneCount} emails?$`) }).waitFor();
    assert.equal(await done.evaluate(node => node.style.width), width);
  }

  await checkHeadline('1 email remaining', 1, '25%');
  await page.getByRole('button', { name: 'Inbox', exact: true }).focus();
  await page.keyboard.press('Tab');
  await headline.and(page.locator(':focus-visible')).waitFor();
  await page.keyboard.press('Enter');
  await disclosedDone.getByText('1', { exact: true }).waitFor();

  inbox = row(inboxId, 'Inbox', { ...counts, now: 0, done: 2 }, 2);
  await checkHeadline('0 emails remaining', 2, '50%');
  await disclosedDone.getByText('2', { exact: true }).waitFor();
  await page.screenshot({ path: join(artifacts, 'mailboxes-remaining-desktop.png') });

  inbox = row(inboxId, 'Inbox', { ...counts, now: 0, done: 1 }, 1);
  await checkHeadline('0 emails remaining', 1, '25%');
  await disclosedDone.getByText('1', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await headline.getAttribute('aria-expanded'), 'false');
  await page.setViewportSize({ width: 390, height: 844 });
  await checkHeadline('0 emails remaining', 1, '25%');
  assert.ok(await page.locator('.deck').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await page.screenshot({ path: join(artifacts, 'mailboxes-remaining-narrow.png') });
}

async function renderedReview() {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const bb = process.env.BB_REVIEW_APP_ROOT;
  const chrome = process.env.BB_REVIEW_CHROME;
  const checklist = process.env.BB_REVIEW_CHECKLIST_ROOT;
  const updateKind = process.env.BB_REVIEW_UPDATE ?? 'incoming';
  assert.ok(['incoming', 'owner', 'uncertain'].includes(updateKind));
  const topicsOnly = process.argv.includes('--topics') || process.argv.length === 2;
  const historyOnly = process.argv.includes('--history');
  const mailboxesOnly = process.argv.includes('--mailboxes');
  const updatesOnly = process.argv.includes('--updates');
  const threadReturnOnly = process.argv.includes('--thread-return');
  // Opening a card checks its email against Fastmail.
  const currentOnly = process.argv.includes('--current');
  const unsubscribeOnly = process.argv.includes('--unsubscribe');
  const useChecklist = !historyOnly && !mailboxesOnly && !unsubscribeOnly;
  assert.ok(bb && chrome && (checklist || !useChecklist), 'Set BB_REVIEW_APP_ROOT, BB_REVIEW_CHROME and BB_REVIEW_CHECKLIST_ROOT');
  const port = Number(process.env.BB_REVIEW_PORT ?? 43014);
  const root = await mkdtemp(join(tmpdir(), 'inbox-bb-review-'));
  const artifacts = process.env.BB_REVIEW_ARTIFACTS ?? await mkdtemp(join(tmpdir(), 'inbox-review-evidence-'));
  const base = 'http://127.0.0.1:' + port;
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const codexStarts = join(root, 'codex-starts.jsonl');
  const effects = join(root, 'effects.jsonl');
  const journal = join(root, 'journal.md');
  const prepare = join(root, 'prepare');
  const drift = join(root, 'drift');
  const needsOwner = join(root, 'needs-owner');
  const moved = join(root, 'moved');
  const replied = join(root, 'replied');
  const requeued = join(root, 'requeued');
  const labelled = join(root, 'labelled');
  const departed = join(root, 'departed');
  const offline = join(root, 'offline');
  await Promise.all([mkdir(home), mkdir(bin), mkdir(artifacts, { recursive: true })]);
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(join(bin, 'codex'), '#!/bin/sh\nexec ' + [process.execPath,
    fileURLToPath(new URL('./review-codex.mjs', import.meta.url)), codexStarts].map(quote).join(' ') + ' "$@"\n', { mode: 0o700 });
  const env = { PATH: bin + ':/usr/bin:/bin', HOME: home, NODE_ENV: 'production', BB_DATA_DIR: join(root, 'data'),
    ...(process.env.npm_config_cache ? { npm_config_cache: process.env.npm_config_cache } : {}), BB_SERVER_PORT: String(port),
    BB_SERVER_BIND_HOST: '127.0.0.1', BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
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
  async function installFastmail() {
    const directory = join(root, 'fastmail');
    await mkdir(directory);
    await symlink(join(pkg, 'node_modules'), join(directory, 'node_modules'));
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'bb-plugin-fastmail', version: '0.0.1', type: 'module',
      engines: { bb: '>=0.50.1', bbPluginSdk: '>=0.6.157 <1' },
      bb: { name: 'Synthetic Fastmail', description: 'Fixture for Inbox Zero Review', branding: { icon: 'Inbox' }, server: './server.js' },
    }));
    await writeFile(join(directory, 'server.js'), `
import { z } from 'zod';
import { appendFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const effect = operation => appendFile(${JSON.stringify(effects)}, JSON.stringify(operation) + '\\n');
const accountId = ${JSON.stringify(accountId)};
const updateKind = ${JSON.stringify(updateKind)};
const rows = [...Object.entries(${JSON.stringify(standingSubjects)}).map(([action, subject]) =>
    ({ emailId: 'M-' + action, conversationId: 'T-' + action, subject })),
  { emailId: 'Mvenue', conversationId: 'Tvenue', subject: ${JSON.stringify(subject)} },
  { emailId: 'Mrelay', conversationId: 'Trelay', subject: ${JSON.stringify(relatedSubject)} },
  { emailId: 'Mprevious', conversationId: 'Tprevious', subject: 'Existing venue correspondence' },
  { emailId: 'Mnews', conversationId: 'Tnews', subject: ${JSON.stringify(otherSubject)} },
  { emailId: 'Mmoved', conversationId: 'Tmoved', subject: ${JSON.stringify(movedSubject)} },
  { emailId: 'Mupdate', conversationId: 'Tupdate', subject: ${JSON.stringify(repliedSubject)} },
  { emailId: 'Mupdate-reply', conversationId: 'Tupdate', subject: 'Re: Workshop catering update' },
  { emailId: 'Mmodel', conversationId: 'Tmodel', subject: 'Model check message' }];
const sourceRow = id => rows.find(row => row.emailId === id);
const archived = new Set();
const trashed = new Set();
// The owner moves the receipt out of the folder in Fastmail before Review archives it.
const gone = id => ['Mprevious', 'Mupdate-reply'].includes(id) || archived.has(id) || trashed.has(id) ||
  id === 'Mmoved' && existsSync(${JSON.stringify(moved)}) ||
  ['Mvenue', 'Mrelay'].includes(id) && existsSync(${JSON.stringify(departed)});
// A Fastmail rule adds a label to the venue email, or Fastmail cannot be reached.
const labels = id => id === 'Mvenue' && existsSync(${JSON.stringify(labelled)}) ? ['events'] : [];
const reachable = () => { if (existsSync(${JSON.stringify(offline)})) throw new Error('Synthetic Fastmail is unreachable'); };
const applied = [];
let drafted = false;
// A reply joins the catering conversation while its reviewed email stays in the folder.
const members = id => drafted && id === 'Mvenue' ? [id, 'Mdraft'] :
  id === 'Mupdate' && existsSync(${JSON.stringify(replied)}) ? [id, 'Mupdate-reply'] : [id];
const time = '2026-03-01T17:00:00Z';
const original = emailId => ({ id: emailId, subject: sourceRow(emailId)?.subject ?? 'Re: Venue', receivedAt: time,
  url: 'https://app.fastmail.com/mail/Archive/' + (sourceRow(emailId)?.conversationId ?? 'Tvenue') + '.' + emailId + '?u=12345678' });
const source = ({ emailId }) => ({ accountId, emailId, mailboxIds: [...labels(emailId), gone(emailId) && ['Mvenue', 'Mrelay'].includes(emailId) ? 'events' : emailId === 'Mmodel' ? 'model-check' : emailId === 'Mprevious' ? 'sent' : trashed.has(emailId) ? 'trash' : archived.has(emailId) ? 'archive' : 'screener'],
  identity: hash(emailId), version: hash(members(emailId)) });
const standingMetadata = ({ emailId }) => ({ sender: (emailId === 'M-trash' ? 'trash' : emailId === 'M-archive' ? 'archive' : 'regular') + '@example.test',
  standingMetadata: { to: [], attachments: emailId === 'Mrelay' ? [{ name: 'Venue layout.pdf' }] : [] } });
const handlers = {
  inboxZeroFolders: () => ({ accountId, folders: [{ id: 'screener', path: 'Screener', inbox: false },
    { id: 'empty', path: 'Empty folder', inbox: false }, { id: 'model-check', path: 'Model check', inbox: false }] }),
  inboxZeroReviewPage: ({ mailboxId }) => {
    const eligible = mailboxId === 'empty' ? [] : rows.filter(row => !gone(row.emailId) &&
      (!${updatesOnly} || row.emailId === 'Mupdate') &&
      (!${topicsOnly} || ['Mvenue', 'Mrelay', 'M-archive', 'M-trash'].includes(row.emailId)) &&
      (row.emailId === 'Mmodel') === (mailboxId === 'model-check'));
    return { status: 'page', state: 'fixed', total: eligible.length, rows: eligible };
  },
  inboxZeroReviewConversation: ({ conversationId }) => ({ rows: rows.filter(row => row.conversationId === conversationId && !gone(row.emailId)) }),
  inboxZeroReviewMetadata: ({ emailIds, skim }) => reachable() ?? ({ rows: emailIds.map(sourceRow).map(row => ({ ...row, inFolder: !gone(row.emailId),
    ...(skim ? { skim: { subject: row.subject, receivedAt: time, sender: 'dana@example.com', preview: 'Can you confirm 14 March?' } } : {}) })) }),
  inboxZeroOriginal: input => ({ ...source(input), original: original(input.emailId), sender: 'dana@example.com' }),
  searchReviewMail: () => ({ status: 'page', next: null, rows: rows.filter(row =>
    row.emailId !== 'Mupdate-reply' || existsSync(${JSON.stringify(replied)})).map(row => ({
    ...row, inFolder: !gone(row.emailId), roles: row.emailId === 'Mprevious' ||
      row.emailId === 'Mupdate-reply' && updateKind === 'owner' ? ['sent'] : [], receivedAt: time, sender: 'dana@example.com',
  })) }),
  previewArchive: input => ({ ...source(input), conversationId: sourceRow(input.emailId).conversationId }),
  readMailConversation: input => ({ ...source(input), conversationId: sourceRow(input.emailId).conversationId, memberIds: members(input.emailId) }),
  readMailEvidence: input => ({ ...source(input), messages: [{ ...original(input.emailId),
    text: input.emailId === 'Mupdate-reply' ? 'The catering refund came through.' : input.emailId === 'Mrelay' ?
      Array.from({ length: 45 }, (_, index) => 'Synthetic venue detail ' + (index + 1) + '.').join('\\n\\n') :
      'Can you confirm 14 March?' }],
    coverage: { total: 1, incomplete: false }, sender: 'dana@example.com' }),
  inboxZeroStandingMetadata: input => ({ ...source(input), ...standingMetadata(input) }),
  inboxZeroEvidence: input => ({ ...handlers.readMailEvidence(input), ...standingMetadata(input) }),
  inboxZeroStandingSource: input => ({ ...source(input), expectedMailboxIds: ['screener'],
    conversationId: sourceRow(input.emailId).conversationId }),
  inboxZeroStandingMove: async ({ emailId, action, identity, threadVersion, removeMailboxIds }) => {
    const pending = await readFile(${JSON.stringify(journal)}, 'utf8');
    if (!pending.includes('Fastmail message ' + String.fromCharCode(96) + emailId) ||
      !pending.includes('execution pending · ' + action) || emailId !== 'M-' + action ||
      identity !== hash(emailId) || threadVersion !== hash(members(emailId)) ||
      removeMailboxIds.join() !== 'screener' || gone(emailId)) return 'changed';
    (action === 'trash' ? trashed : archived).add(emailId);
    await effect('standing-' + action);
    return 'confirmed';
  },
  inboxZeroOwnMessages: input => ({ own: drafted ? input.emailIds.filter(id => id === 'Mdraft') : [],
    others: updateKind === 'owner' ? [] : input.emailIds.filter(id => id === 'Mupdate-reply').map(id => updateKind === 'incoming' ?
      { id, incoming: true, sender: { email: 'sam@example.com', name: 'Sam Example' } } : { id, sender: null }),
    sentReplies: updateKind === 'owner' ? input.emailIds.filter(id => id === 'Mupdate-reply').map(id => ({ id, sentAt: time })) : [] }),
  syntheticVenueEffect: async ({ stage }) => {
    if (stage !== ['project', 'action', 'draft'][applied.length]) throw new Error('Wrong plan order');
    await effect(stage);
    applied.push(stage);
    if (stage === 'draft') drafted = true;
    return 'Verified synthetic effect.';
  },
  archive: async ({ emailId, threadVersion, removeMailboxIds, identity }) => {
    const stage = { Mvenue: 'archive', Mrelay: 'archive-related', Mnews: 'archive-news' }[emailId];
    if (!stage || !${topicsOnly} && emailId !== 'Mnews' && !drafted || archived.has(emailId) || identity !== hash(emailId) ||
      threadVersion !== hash(members(emailId)) || removeMailboxIds.join() !== 'screener') return 'changed';
    await effect(stage);
    archived.add(emailId);
    return 'confirmed';
  },
};
export default bb => {
  bb.rpc.register(Object.fromEntries(Object.keys(handlers).map(method => [method, { input: z.unknown(), output: z.unknown() }])), handlers);
};`);
    await cli('plugin', 'install', directory, '--yes', '--json');
  }
  async function installObsidian() {
    const directory = join(root, 'obsidian');
    await mkdir(directory);
    await symlink(join(pkg, 'node_modules'), join(directory, 'node_modules'));
    await writeFile(journal, '# Synthetic journal\n');
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'bb-plugin-obsidian', version: '0.0.1', type: 'module',
      engines: { bb: '>=0.50.1', bbPluginSdk: '>=0.6.157 <1' },
      bb: { name: 'Synthetic Obsidian', description: 'Standing rule fixture', branding: { icon: 'Notebook' }, server: './server.js' },
    }));
    await writeFile(join(directory, 'server.js'), `
import { z } from 'zod';
import { appendFile, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const hash = value => createHash('sha256').update(value).digest('hex');
const journal = ${JSON.stringify(journal)};
const name = '2026-03-01 Inbox Zero.md';
const rules = Object.fromEntries(Object.entries(${JSON.stringify(standingRules)}).map(([action, title]) =>
  ['Rules/' + title + '.md', { 'inbox-zero-rule': true, 'rule-id': action, mode: 'apply', action,
    'match-from': action + '@example.test', 'match-mailboxes': ['Screener'] }]));
const ruleText = '## When it matches\\nExact synthetic sender.\\n## What to do\\nApply the declared action.';
const handlers = {
  vaultLocations: () => ({ vaults: [{ id: 'synthetic', root: '', name: 'Test vault' }], incomplete: false }),
  vaultInventory: () => ({ incomplete: false, folders: ['Rules'], notes: Object.entries(rules).map(([path, properties]) =>
    ({ path, properties, malformed: false })) }),
  listChildren: () => ({ incomplete: false, entries: [{ name, kind: 'markdown' }] }),
  inboxZeroReadNote: async ({ path }) => path === 'Journal/' + name
    ? readFile(journal, 'utf8').then(text => ({ text, hash: hash(text), properties: {}, headings: [] }))
    : { text: ruleText, hash: hash(ruleText), properties: rules[path], headings: ['When it matches', 'What to do'].map(title =>
      ({ title, depth: 2, start: ruleText.indexOf('## ' + title), end: 0 })) },
  inboxZeroAppendDecision: async ({ operationId, expectedHash, text }) => {
    if (hash(await readFile(journal, 'utf8')) !== expectedHash) return { operationId, outcome: 'not_saved' };
    await appendFile(journal, text + '\\n');
    return { operationId, outcome: 'saved_locally_pending_sync' };
  },
};
export default bb => {
  bb.rpc.register(Object.fromEntries(Object.keys(handlers).map(method => [method, { input: z.unknown(), output: z.unknown() }])), handlers);
};`);
    await cli('plugin', 'install', directory, '--yes', '--json');
  }
  async function installReferences() {
    const directory = join(root, 'gtd');
    await mkdir(directory);
    await symlink(join(pkg, 'node_modules'), join(directory, 'node_modules'));
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'bb-plugin-gtd', version: '0.0.1', type: 'module',
      engines: { bb: '>=0.50.1', bbPluginSdk: '>=0.6.157 <1' },
      bb: { name: 'Synthetic GTD references', description: 'Fixture for GTD reference rendering', branding: { icon: 'ListTodo' }, server: './server.js' },
    }));
    await writeFile(join(directory, 'server.js'), `
import { z } from 'zod';
const methods = ['readReviewReferences', 'browseInventory', 'inventoryRevision', 'readCorrespondence'];
export default bb => bb.rpc.register(Object.fromEntries(methods.map(method => [method, { input: z.unknown(), output: z.unknown() }])), {
  inventoryRevision: () => 'b588cf30-6bbe-4da1-b20e-3785b7191a67:1',
  browseInventory: () => ({ projects: { source: { id: 'synthetic' }, projects: [{ id: 'project-fixture', title: 'Spring workshop venue' }], complete: true },
    areas: { source: { id: 'synthetic' }, areas: [{ id: 'area-fixture', title: 'Workshops' }], complete: true } }),
  readCorrespondence: () => ({ active: { links: [] }, archived: { links: [] }, snoozed: { links: [] } }),
  readReviewReferences: ({ rows }) => Object.fromEntries(rows.map(row => [row.threadId, row.project ? {
    areas: [{ title: 'Workshops', href: '/plugins/gtd/areas/area_fixture' }],
    project: { title: 'Spring workshop', href: '/plugins/gtd/projects/project_fixture' },
  } : { areas: [] }])),
});`);
    await cli('plugin', 'install', directory, '--yes', '--json');
  }
  let browser;
  try {
    const server = start('server', 'server/dist/index.js');
    await waitFor(async () => {
      assert.equal(server.exitCode, null);
      return fetch(base).then(response => response.ok).catch(() => false);
    }, 'Disposable BB did not start');
    start('daemon', 'dist/bb-app.js', 'host-daemon', 'join', '--server-url', base);
    const unsubscribe = unsubscribeOnly ? await import('../../email-unsubscribe/test/rendered-review.mjs') : undefined;
    if (unsubscribe) await unsubscribe.installUnsubscribeReview({ root, cli });
    else if (!mailboxesOnly) await installFastmail();
    if (useChecklist) {
      if (!updatesOnly) { await installObsidian(); await installReferences(); }
      const target = join(root, 'checklist');
      await mkdir(target);
      for (const path of ['package.json', 'package-lock.json', 'dist', 'skills', 'server.ts', 'app.tsx', 'lib', 'components', 'tsconfig.json'])
        await cp(join(checklist, path), join(target, path), { recursive: true });
      await symlink(join(checklist, 'node_modules'), join(target, 'node_modules'));
      await cli('plugin', 'install', target, '--yes', '--json');
    }
    if (!unsubscribeOnly) {
      const inboxZero = join(root, 'inbox-zero');
      await mkdir(inboxZero);
      const sources = (await readdir(pkg)).filter(path => /\.(?:tsx?|css)$/.test(path));
      for (const path of [...sources, 'package.json', 'package-lock.json', 'skills', 'components', 'lib'])
        await cp(join(pkg, path), join(inboxZero, path), { recursive: true });
      await symlink(join(pkg, 'node_modules'), join(inboxZero, 'node_modules'));
      await cli('plugin', 'install', inboxZero, '--yes', '--json');
      if (useChecklist && !updatesOnly) for (const [setting, value] of Object.entries({ vault: 'synthetic', rulesPath: 'Rules', logPath: 'Journal' }))
        await cli('plugin', 'config', 'inbox-zero', 'set', setting, value);
    }
    await cli('plugin', 'config', 'provider-acp', 'set', 'customAgents', JSON.stringify([{
      id: 'inbox-review', displayName: 'Synthetic review', command: process.execPath,
      args: [script, '--agent', '--prepare', prepare, '--drift', drift, '--needs-owner', needsOwner, '--requeued', requeued,
        ...(updatesOnly ? ['--updates'] : []), ...(currentOnly ? ['--current'] : []), ...(topicsOnly ? ['--topics'] : [])],
    }]));
    await cli('settings', 'general', 'defaultProviderId', 'acp-inbox-review');
    await cli('settings', 'general', 'onboardingCompletedAt', new Date().toISOString());
    if (useChecklist) await cli('thread-list', 'prefs', 'set', 'showRowMetadata', 'true', '--json');
    browser = await chromium.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
    const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
    page.setDefaultTimeout(40000);
    const errors = [];
    page.on('pageerror', error => {
      errors.push(error.message);
      if (process.env.BB_REVIEW_DEBUG) console.error(error);
    });
    if (mailboxesOnly) {
      await renderedMailboxes({ page, base, artifacts });
      assert.deepEqual(errors, []);
      console.log('Rendered Mailboxes remaining counts passed. Screenshots: ' + artifacts);
      return;
    }
    if (unsubscribe) {
      await unsubscribe.renderedUnsubscribeReview({ page, base, root, artifacts, cli });
      assert.deepEqual(errors, []);
      console.log('Rendered Email Unsubscribe review passed. Screenshots: ' + artifacts);
      return;
    }
    if (historyOnly) {
      const failures = [];
      for (const check of [renderedHistory, renderedHistoryLoading, renderedHistoryTouch]) {
        try { await check({ page, browser, base, root, artifacts, cli }); }
        catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, 'Mail flow checks failed');
      assert.deepEqual(errors, []);
      return;
    }

    const deck = page.locator('.deck');
    const panel = deck.getByRole('region', { name: 'Review board' });
    const nativeChecks = currentOnly || updatesOnly || threadReturnOnly;
    const modal = nativeChecks ? deck.locator('.topic-focus') : deck.getByRole('dialog');
    const lane = stage => panel.locator('.deck-lane').filter({ has: page.getByRole('heading', { name: new RegExp('^' + stage) }) });
    const cardButton = name => lane('Ready to review').getByRole('button', { name, exact: true });
    const openCard = async name => {
      await panel.waitFor();
      if (await modal.getByRole('heading', { name }).isVisible()) return;
      if (await modal.isVisible()) await modal.getByRole('button', { name: nativeChecks ? 'Topics' : /^(Review later|Close)$/ }).click();
      if (nativeChecks) {
        const row = (await board()).conversations.find(item => item.subject === name && item.lane === 'now');
        assert.ok(row, 'The requested Plan is ready');
        await panel.locator(`button[data-conversation="${row.conversationId}"]`).click();
      } else await cardButton(name).click();
      await modal.getByRole('heading', { name }).waitFor();
    };
    async function addMailbox(id) {
      await deck.getByRole('button', { name: 'Add mailbox', exact: true }).click();
      const add = deck.getByRole('button', { name: 'Add mailbox', exact: true });
      assert.ok(await add.isDisabled());
      await deck.getByLabel('Mailbox', { exact: true }).selectOption(id);
      const submitted = page.waitForRequest('**/api/v1/plugins/inbox-zero/rpc/deckStart');
      await add.press('Enter');
      assert.deepEqual((await submitted).postDataJSON(), { accountId, mailboxId: id });
      await panel.waitFor();
    }
    async function showMailboxes() {
      const back = deck.getByRole('button', { name: '‹ Mailboxes', exact: true });
      if (await back.isVisible()) await back.click();
      await deck.getByRole('heading', { name: 'Mailboxes', exact: true }).waitFor();
    }
    async function openMailbox(name) {
      await showMailboxes();
      await deck.getByRole('button', { name, exact: true }).click();
      await panel.waitFor();
    }
    const screenshot = async (name, target) => {
      await page.setViewportSize({ width: 1280, height: 960 });
      await target?.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(artifacts, name + '-desktop.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      await target?.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(artifacts, name + '-narrow.png') });
      assert.ok(await deck.evaluate(node => node.scrollWidth <= node.clientWidth + 1), name + ' overflows narrow board');
      await page.setViewportSize({ width: 1280, height: 960 });
    };
    const board = async () => {
      const result = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckRead', '--json'));
      return (result.result ?? result).session;
    };
    const modelRead = async () => {
      const result = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'reviewModelRead', '--json'));
      return result.result ?? result;
    };
    const threadModel = async id => {
      const events = JSON.parse(await cli('thread', 'log', id, '--limit', '20', '--json'));
      return events.find(event => event.type === 'client/turn/requested')?.data.execution.model;
    };
    const configuration = base + '/settings/plugins/inbox-zero';
    const reviewPage = base + '/plugins/inbox-zero/inbox-zero';
    if (topicsOnly) {
      const modelInput = join(root, 'topic-model.json');
      await waitFor(() => cli('provider', 'models', 'acp-inbox-review', '--json')
        .then(catalog => catalog.includes(JSON.stringify(chosenModel)), () => false), 'The synthetic review model is not available');
      await writeFile(modelInput, JSON.stringify({ providerId: 'acp-inbox-review', model: chosenModel, reasoningLevel: 'medium' }));
      await cli('plugin', 'rpc', 'call', 'inbox-zero', 'reviewModelSave', '--input-file', modelInput, '--json');
      await page.goto(reviewPage);
      await page.getByText('Add a Fastmail mailbox to start reviewing email.').waitFor();
      await screenshot('first-run');
      await addMailbox('screener');
      await deck.getByRole('heading', { name: 'No Plans ready' }).waitFor();
      await screenshot('preparing');
      await writeFile(prepare, '');
      await waitFor(async () => (await board()).conversations.filter(row => row.status === 'ready').length === 2,
        'The two independent venue Plans did not get ready');
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: width === 320 ? 568 : width === 390 ? 844 : 920 });
        await deck.getByRole('heading', { name: 'Topics', exact: true }).waitFor();
        await page.screenshot({ path: join(artifacts, `topics-${width}.png`) });
        await deck.getByRole('button', { name: /^(Review next|Continue reviewing)$/ }).press('Enter');
        const focus = deck.locator('.topic-focus');
        await focus.getByRole('heading', { name: topicsQuestion }).waitFor();
        await focus.getByRole('button', { name: 'Approve plan' }).waitFor();
        assert.ok(await deck.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
        assert.deepEqual(await focus.getByRole('list', { name: 'Emails to archive' }).getByRole('link').allTextContents(), [relatedSubject]);
        const lastStep = focus.getByRole('button', { name: layoutSteps.at(-1) });
        await lastStep.scrollIntoViewIfNeeded();
        const stepBox = await lastStep.boundingBox();
        const footerBox = await focus.locator('footer').boundingBox();
        assert.ok(stepBox.y + stepBox.height <= footerBox.y + 1);
        await focus.getByRole('heading', { name: topicsQuestion }).scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(artifacts, `decision-${width}.png`) });
        await focus.getByText('Why?', { exact: true }).click();
        if (width === 320) await page.screenshot({ path: join(artifacts, 'why-320.png') });
        await focus.getByRole('button', { name: 'Read 2 emails' }).press('Enter');
        await deck.getByRole('heading', { name: '2 emails', exact: true }).waitFor();
        await page.screenshot({ path: join(artifacts, `emails-${width}.png`) });
        await deck.getByRole('button', { name: new RegExp(relatedSubject) }).focus();
        await page.keyboard.press('k');
        await deck.getByRole('button', { name: new RegExp('^' + subject) }).and(page.locator(':focus')).waitFor();
        await page.keyboard.press('j');
        await deck.getByRole('button', { name: new RegExp(relatedSubject) }).and(page.locator(':focus')).waitFor();
        await page.keyboard.press('Enter');
        await deck.getByText('Venue layout.pdf').waitFor();
        await deck.getByRole('button', { name: 'Emails', exact: true }).click();
        await deck.getByRole('button', { name: 'Back to Plan' }).click();
        await focus.getByRole('button', { name: 'Read 2 emails' }).and(page.locator(':focus')).waitFor();
        await focus.getByText('Remaining work', { exact: true }).waitFor();
        await focus.getByText('Why?', { exact: true }).click();
        await focus.getByRole('button', { name: 'Topics', exact: true }).click();
      }
      await deck.getByRole('button', { name: new RegExp(renewalQuestion.replace('?', '')) }).click();
      await deck.getByRole('button', { name: 'Later', exact: true }).click();
      await deck.getByRole('heading', { name: topicsQuestion }).waitFor();
      await deck.getByRole('button', { name: 'Approve plan' }).click();
      await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tvenue')?.status === 'done',
        'The layout Plan did not finish');
      assert.equal((await board()).reviewProgress.approved, 1);
      const previousEffects = (await readFile(effects, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.ok(previousEffects.includes('archive-related'));
      assert.ok(!previousEffects.includes('archive'));
      const mailboxes = await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckMailboxes', '--json').then(JSON.parse);
      const count = (mailboxes.result ?? mailboxes).mailboxes[0];
      assert.equal(count.total - count.counts.done, 1);
      await deck.getByText(/^Later · 1$/).click();
      await deck.getByRole('button', { name: 'Resume Plan' }).click();
      await deck.getByRole('heading', { name: renewalQuestion }).waitFor();
      await deck.getByRole('list', { name: 'Emails to archive' }).getByRole('link', { name: subject }).waitFor();
      const draftBox = await deck.locator('.topic-step-preview').getByText(renewalStep).boundingBox();
      const archiveBox = await deck.getByRole('list', { name: 'Emails to archive' }).boundingBox();
      assert.ok(draftBox && archiveBox && draftBox.y >= 0 && archiveBox.y + archiveBox.height < 568);
      await page.screenshot({ path: join(artifacts, 'last-plan-320.png') });
      await deck.getByRole('button', { name: 'Approve plan' }).click();
      await waitFor(async () => (await board()).conversations.some(row => row.question === renewalQuestion && row.status === 'done'),
        'The renewal Plan did not finish');
      const applied = (await readFile(effects, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(applied.filter(stage => stage === 'archive').length, 1);
      assert.equal(applied.filter(stage => stage === 'archive-related').length, 1);
      await deck.getByRole('button', { name: /^Activity/ }).click();
      await panel.getByText('Archived by Workshop digests.', { exact: true }).waitFor();
      await page.screenshot({ path: join(artifacts, 'activity-320.png') });
      await waitFor(async () => (await board()).observations.length > 1, 'Expected a second real Mailbox observation', 95_000);
      await deck.getByRole('button', { name: / emails?/ }).first().click();
      await deck.getByRole('img', { name: /Observed Mailbox email counts/ }).waitFor();
      await page.screenshot({ path: join(artifacts, 'trend-320.png') });
      await page.setViewportSize({ width: 1280, height: 920 });
      await page.screenshot({ path: join(artifacts, 'trend-1280.png') });
      assert.deepEqual(errors, []);
      console.log('Rendered Topics, shared-email approval and automatic archive passed. Screenshots: ' + artifacts);
      return;
    }
    const approve = modal.getByRole('button', { name: 'Approve plan', exact: true });
    async function checkConversationUpdate() {
      // The conversation is prepared again and still needs approval.
      await openCard(repliedSubject);
      await writeFile(replied, '');
      await approve.click();
      const update = { owner: 'You replied', uncertain: 'This conversation changed', incoming: 'New email from Sam Example' }[updateKind];
      const notice = update + '.';
      await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tupdate').notice === notice,
        'The replied conversation was not sent back to preparation');
      await deck.getByRole('button', { name: /^Activity/ }).click();
      await panel.getByRole('status').filter({ hasText: notice }).waitFor();
      await screenshot('requeued');
      await writeFile(requeued, '');
      await deck.getByRole('button', { name: 'Topics', exact: true }).click();
      await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tupdate').status === 'ready',
        'The replied conversation was not prepared again');
      await openCard(repliedSubject);
      await modal.getByRole('status').filter({ hasText: update + '. Review the updated plan.' }).waitFor();
      if (updateKind === 'owner') {
        const card = modal;
        await card.getByText(refundBrief, { exact: true }).waitFor();
        await card.getByText(refundStep, { exact: true }).waitFor();
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await modal.getByRole('button', { name: 'Later', exact: true }).focus();
      await page.keyboard.press('Tab');
      await approve.and(page.locator(':focus-visible')).waitFor();
      assert.equal(await deck.getByText('Needs you', { exact: true }).count(), 0);
      const updated = (await board()).conversations.find(row => row.conversationId === 'Tupdate');
      assert.equal(updated.attention, undefined);
      assert.ok(!(await readFile(effects, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      })).includes('Mupdate'));
      await screenshot('requeued-now');
    }
    if (updatesOnly || threadReturnOnly || currentOnly) {
      const modelInput = join(root, 'review-model.json');
      await waitFor(() => cli('provider', 'models', 'acp-inbox-review', '--json')
        .then(catalog => catalog.includes(JSON.stringify(chosenModel)), () => false), 'The synthetic review model is not available');
      await writeFile(modelInput, JSON.stringify({ providerId: 'acp-inbox-review', model: chosenModel, reasoningLevel: 'medium' }));
      await cli('plugin', 'rpc', 'call', 'inbox-zero', 'reviewModelSave', '--input-file', modelInput, '--json');
      await page.goto(reviewPage);
      if (currentOnly) {
        const notice = text => modal.locator('.deck-notice').filter({ hasText: text });
        const changed = 'This email changed. Review is updating the Plan.';
        await writeFile(prepare, '');
        await addMailbox('screener');
        await waitFor(async () => (await board()).current === 'Tvenue', 'The venue plan was not prepared');
        // An unchanged card is checked when it opens and shows its plan without a notice.
        const check = page.waitForResponse('**/rpc/deckOpenTopic');
        await openCard(subject);
        assert.equal((await (await check).json()).result.outcome, 'current');
        await modal.getByText('Checking for changes in Fastmail…').waitFor({ state: 'detached' });
        assert.equal(await modal.locator('.deck-notice').count(), 0);
        assert.equal(await approve.getAttribute('aria-disabled'), 'false');
        await screenshot('current-open');

        // A Fastmail rule labels the email while the card is open. Reading it states the change without a retry.
        await writeFile(labelled, '');
        await modal.getByRole('button', { name: 'Read 2 emails' }).press('Enter');
        await deck.getByRole('button', { name: new RegExp('^' + subject) }).click();
        await deck.getByText(/The verified message text is unavailable/).waitFor();
        assert.equal(await deck.getByRole('button', { name: 'Retry' }).count(), 0);
        await screenshot('current-read-changed');
        await deck.getByRole('button', { name: 'Emails', exact: true }).click();
        await deck.getByRole('button', { name: 'Back to Plan' }).click();
        await notice(changed).waitFor();
        assert.equal(await approve.count(), 0, 'a changed Topic offers no Approval');
        assert.equal(await modal.getByRole('button', { name: /Read .* emails?/ }).count(), 0);
        await screenshot('current-preparing');
        await modal.getByRole('button', { name: 'Topics', exact: true }).click();
        await writeFile(requeued, '');
        await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tvenue').status === 'ready',
          'The relabelled venue email was not prepared again');

        // Every email in the Topic left the Mailbox before the owner opened it again.
        await writeFile(departed, '');
        await openCard(subject);
        await notice('Already moved out of Screener.').waitFor();
        assert.equal(await approve.count(), 0, 'a moved Topic offers no Approval');
        assert.equal(await modal.getByRole('heading', { name: 'Proposed plan' }).count(), 0);
        await modal.getByRole('button', { name: 'Open thread' }).focus();
        await page.keyboard.press('Tab');
        await modal.getByRole('button', { name: 'Close', exact: true }).and(page.locator(':focus-visible')).waitFor();
        await screenshot('current-moved');
        assert.deepEqual((await readFile(effects, 'utf8').catch(() => '')).trim().split('\n')
          .filter(line => line && !line.includes('standing-')), [], 'nothing in the Topic was archived or carried out');
        await modal.getByRole('button', { name: 'Close', exact: true }).press('Enter');
        await deck.getByRole('button', { name: /^Activity/ }).click();
        await lane('Outcomes').getByText('Already moved out of Screener.', { exact: true }).waitFor();
        await deck.getByRole('button', { name: 'Topics', exact: true }).click();

        // Fastmail cannot be reached when the owner opens the newsletter card.
        await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tnews')?.status === 'ready',
          'The newsletter plan was not prepared');
        await writeFile(offline, '');
        await openCard(otherSubject);
        await notice('Couldn’t check this email in Fastmail. It may have changed since the Plan was prepared.').waitFor();
        assert.equal(await approve.getAttribute('aria-disabled'), 'false');
        await screenshot('current-unverified');
        await rm(offline);
        await modal.getByRole('button', { name: 'Topics', exact: true }).click();

        const logs = await cli('plugin', 'logs', 'inbox-zero', '-n', '80');
        assert.match(logs, /stage=prepare_open_check reason=unavailable outcome=uncertain/);
        assert.match(logs, /stage=plan_requeue reason=changed/);
        assert.doesNotMatch(logs, /dana@example\.com|Spring workshop venue|Can you confirm|unreachable/);
        assert.deepEqual(errors, []);
        console.log('Rendered Inbox Zero open check passed. Screenshots: ' + artifacts);
        return;
      }
      if (threadReturnOnly) {
        const personal = JSON.parse(await cli('project', 'list', '--include-personal', '--json')).find(project => project.kind === 'personal');
        const baseline = JSON.parse(await cli('thread', 'spawn', '--project', personal.id, '--prompt', 'Synthetic ordinary thread', '--json'));
        await addMailbox('empty');
        await showMailboxes();
        await writeFile(prepare, '');
        await addMailbox('screener');
        await waitFor(async () => (await board()).current === 'Tvenue', 'The venue plan was not prepared');
        await openCard(subject);
        const session = await board();
        const row = session.conversations.find(row => row.conversationId === 'Tvenue');
        // Change the saved plan after opening the thread in a fresh browser context.
        const chat = await browser.newPage({ viewport: { width: 1280, height: 960 } });
        chat.on('pageerror', error => {
          errors.push(error.message);
          if (process.env.BB_REVIEW_DEBUG) console.error(error);
        });
        await chat.goto(base);
        const threadEntry = id => chat.locator(`a[href$="/${id}"]`).first();
        const lookup = chat.waitForResponse('**/rpc/deckThreadReview');
        await threadEntry(baseline.id).press('Enter');
        assert.equal((await (await lookup).json()).result, null);
        assert.equal(await chat.getByRole('button', { name: 'Back to review' }).count(), 0);
        const back = chat.getByRole('button', { name: 'Back to review' });
        await threadEntry(row.threadId).press('Enter');
        await back.waitFor();
        const headerRow = chat.locator('.deck-thread-return');
        assert.equal(await headerRow.locator('bdi').textContent(), 'Screener');
        assert.equal(await back.locator('svg[data-icon=ChevronLeft]').count(), 1);
        assert.doesNotMatch(await headerRow.innerText(), /Ready to review/);
        assert.deepEqual(await chat.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('inbox-zero:review:'))), []);
        await chat.screenshot({ path: join(artifacts, 'review-return-desktop.png') });

        const updatedStep = 'Confirm the updated workshop venue and save the reply.';
        await modal.locator('[data-focus=step]').first().click();
        const edit = modal.getByRole('textbox', { name: 'Edit step 1' });
        await edit.fill(updatedStep);
        await edit.press('Enter');
        await modal.getByText(updatedStep, { exact: true }).waitFor();

        // Put another mailbox in the selected state before following the thread link.
        await modal.getByRole('button', { name: 'Topics', exact: true }).click();
        await openMailbox('Empty folder');
        assert.notEqual((await board()).id, session.id);
        await chat.setViewportSize({ width: 390, height: 844 });
        assert.ok(await headerRow.evaluate(node => node.scrollWidth <= node.clientWidth));
        await back.focus();
        await chat.keyboard.press('Tab');
        await chat.keyboard.press('Shift+Tab');
        await back.and(chat.locator(':focus-visible')).waitFor();
        await chat.screenshot({ path: join(artifacts, 'review-return-narrow.png') });
        await chat.keyboard.press('Enter');
        const returned = chat.getByRole('region', { name: subject });
        await returned.getByRole('heading', { name: subject }).and(chat.locator(':focus')).waitFor();
        await returned.getByText(updatedStep, { exact: true }).waitFor();
        assert.equal(await returned.getByRole('button', { name: 'Approve plan' }).getAttribute('aria-disabled'), 'false');
        await chat.waitForURL(url => url.pathname.endsWith('/' + session.id + '/' + row.conversationId));
        await chat.screenshot({ path: join(artifacts, 'review-return-card-narrow.png') });

        const openThread = returned.getByRole('button', { name: 'Open thread' });
        await openThread.press('Enter');
        await back.waitFor();
        await chat.goBack();
        await openThread.and(chat.locator(':focus')).waitFor();

        // Model board changes between rendering the link and arriving at its destination.
        for (const stage of ['applying', 'removed']) {
          await chat.goBack();
          await back.waitFor();
          await chat.route('**/rpc/deckRead', route => route.fulfill({
            json: { ok: true, result: { revision: 1000, session: { ...session, conversations: session.conversations.flatMap(item =>
              item.conversationId !== row.conversationId ? [item] :
                stage === 'applying' ? [{ ...item, lane: 'applying', status: 'applying', card: undefined }] : []) } } },
          }));
          await back.click();
          if (stage === 'applying') {
            const applying = chat.locator('[data-stage=applying] [data-review-row=Tvenue]');
            await applying.and(chat.locator(':focus')).getByText(subject, { exact: true }).waitFor();
          } else await chat.getByRole('alert').filter({ hasText: 'This review is no longer on this board.' }).waitFor();
          await chat.waitForURL(url => url.pathname.endsWith('/' + session.id));
          const boardView = chat.locator('.deck');
          assert.equal(await boardView.getByRole('dialog').count(), 0);
          assert.equal(await boardView.getByRole('button', { name: 'Approve plan' }).count(), 0);
          await chat.unroute('**/rpc/deckRead');
        }
        assert.deepEqual(errors, []);
        console.log('Rendered Inbox Zero thread return passed. Screenshots: ' + artifacts);
        return;
      }
      await writeFile(prepare, '');
      await addMailbox('screener');
      await waitFor(async () => (await board()).current === 'Tupdate', 'The update fixture was not ready');
      await checkConversationUpdate();
      assert.deepEqual(errors, []);
      console.log('Rendered desktop and narrow conversation update passed. Screenshots: ' + artifacts);
      return;
    }
    const modelSettings = page.locator('.inbox-review-model');
    const saveModel = modelSettings.getByRole('button', { name: 'Save model' });
    const picker = modelSettings.getByRole('button', { name: 'Provider, model and reasoning' });
    const solPicker = picker.filter({ hasText: /6\.2.Sol/i });
    await page.goto(configuration);
    await page.getByText('Obsidian vault', { exact: true }).waitFor();
    await solPicker.waitFor();
    assert.equal(await page.getByText('Review model', { exact: true }).count(), 1);
    assert.ok(await saveModel.isDisabled());
    assert.deepEqual(await modelRead(), { providerId: 'codex', model: 'gpt-6.2-sol', reasoningLevel: 'medium' });
    await page.screenshot({ path: join(artifacts, 'review-model-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await solPicker.waitFor();
    assert.ok(await modelSettings.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await page.screenshot({ path: join(artifacts, 'review-model-narrow.png') });
    const modelReadRoute = '**/api/v1/plugins/inbox-zero/rpc/reviewModelRead';
    await page.route(modelReadRoute, route => route.fulfill({ status: 503 }));
    await page.reload();
    await modelSettings.getByRole('alert').filter({ hasText: 'Could not load the review model.' }).waitFor();
    await page.unroute(modelReadRoute);
    await modelSettings.getByRole('button', { name: 'Reload setting' }).click();
    await solPicker.waitFor();
    await page.setViewportSize({ width: 1280, height: 960 });
    const personal = JSON.parse(await cli('project', 'list', '--include-personal', '--json')).find(project => project.kind === 'personal');
    const baseline = JSON.parse(await cli('thread', 'spawn', '--project', personal.id, '--prompt', 'Synthetic host default', '--json'));
    assert.equal(baseline.providerId, 'acp-inbox-review');
    assert.equal(await threadModel(baseline.id), fallbackModel);
    await page.goto(reviewPage);
    await deck.getByRole('button', { name: 'Add mailbox', exact: true }).waitFor();
    await deck.getByText('Add a Fastmail mailbox to start reviewing email.').waitFor();
    await screenshot('first-run');
    for (const [name, width] of [['narrow', 390], ['desktop', 1280]]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(reviewPage);
      await page.route('**/api/v1/plugins/inbox-zero/rpc/deckFolders', route => route.fulfill({ status: 503 }), { times: 1 });
      await deck.getByRole('button', { name: 'Add mailbox', exact: true }).press('Enter');
      await deck.getByRole('alert').filter({ hasText: 'Check the connection and try again.' }).waitFor();
      await page.screenshot({ path: join(artifacts, 'mailboxes-recovery-' + name + '.png') });
      await deck.getByRole('button', { name: 'Retry', exact: true }).press('Enter');
      await deck.getByLabel('Mailbox', { exact: true }).waitFor();
      assert.equal((await board())?.id, undefined);
      await deck.getByRole('button', { name: 'Cancel', exact: true }).press('Enter');
    }
    await page.setViewportSize({ width: 1280, height: 960 });
    await addMailbox('empty');
    await panel.getByText('No queued conversations.').waitFor();
    assert.equal(await panel.locator('.deck-lane').count(), 5);
    await screenshot('empty');
    await addMailbox('model-check');
    await waitFor(async () => (await board()).conversations.some(row => row.conversationId === 'Tmodel' && row.threadId),
      'The default-model conversation was not spawned');
    const original = (await board()).parentThreadId;
    const originalConversation = (await board()).conversations.find(row => row.conversationId === 'Tmodel').threadId;
    await waitFor(async () => (await readFile(codexStarts, 'utf8').catch(() => '')).includes('"model":"gpt-6.2-sol"'),
      'The new review should launch the default Codex model');
    assert.equal(JSON.parse(await cli('thread', 'show', original, '--json')).thread.providerId, 'codex');
    assert.equal(await threadModel(original), 'gpt-6.2-sol');
    assert.equal(await threadModel(originalConversation), 'gpt-6.2-sol');
    await page.goto(configuration);
    await solPicker.focus();
    assert.ok(await solPicker.evaluate(node => node.matches(':focus-visible')));
    await page.keyboard.press('Enter');
    await page.getByTitle('Synthetic review', { exact: true }).click();
    await page.getByText('Synthetic alternate', { exact: true }).click();
    await page.route('**/api/v1/plugins/inbox-zero/rpc/reviewModelSave', route => {
      assert.equal(route.request().postDataJSON().model, chosenModel);
      return route.fulfill({ status: 503 });
    }, { times: 1 });
    await saveModel.press('Enter');
    await modelSettings.getByRole('alert').filter({ hasText: 'Reload the setting before saving again.' }).waitFor();
    await page.screenshot({ path: join(artifacts, 'review-model-save-unconfirmed.png') });
    assert.equal((await modelRead()).model, 'gpt-6.2-sol');
    await modelSettings.getByRole('button', { name: 'Reload setting' }).press('Enter');
    await solPicker.press('Enter');
    await page.getByTitle('Synthetic review', { exact: true }).click();
    await page.getByText('Synthetic alternate', { exact: true }).click();
    await saveModel.click();
    await modelSettings.getByRole('status').filter({ hasText: 'Review model saved.' }).waitFor();
    await page.reload();
    await picker.filter({ hasText: 'Synthetic alternate' }).waitFor();
    assert.equal((await modelRead()).model, chosenModel);
    await cli('thread', 'archive', originalConversation, '--json');
    const openInput = join(root, 'reopen.json');
    await writeFile(openInput, JSON.stringify({ sessionId: (await board()).id, conversationId: 'Tmodel' }));
    const reopened = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckOpenThread', '--input-file', openInput, '--json'));
    assert.equal((reopened.result ?? reopened).threadId, originalConversation);
    assert.equal(JSON.parse(await cli('thread', 'show', originalConversation, '--json')).thread.archivedAt, null);
    await page.goto(reviewPage);
    assert.equal((await board()).parentThreadId, original);
    await addMailbox('screener');
    await panel.getByText('Archived by Workshop digests.', { exact: true }).waitFor();
    await panel.getByText('Trashed by Promotions.', { exact: true }).waitFor();
    const standing = await board();
    const screeningThread = JSON.parse(await cli('thread', 'list', '--include-hidden', '--json'))
      .find(thread => thread.title === 'Inbox Zero standing rule screening');
    assert.equal(await threadModel(screeningThread.id), chosenModel);
    assert.equal(standing.conversations.filter(row => row.result?.standingAction && !row.threadId).length, 2);
    assert.match(await readFile(journal, 'utf8'), /trash result · confirmed/);
    await screenshot('standing-results');
    await page.setViewportSize({ width: 390, height: 844 });
    const dismiss = panel.getByRole('button', { name: 'Remove result for ' + standingSubjects.trash + ' from Done' });
    await panel.getByRole('button', { name: 'Remove result for ' + standingSubjects.archive + ' from Done' }).focus();
    await page.keyboard.press('Tab');
    await dismiss.and(page.locator(':focus-visible')).waitFor();
    await page.keyboard.press('Enter');
    await panel.getByText('Trashed by Promotions.', { exact: true }).waitFor({ state: 'hidden' });
    await deck.getByRole('heading', { name: 'Screener', exact: true }).and(page.locator(':focus')).waitFor();
    assert.equal((await board()).cleanup.trashes[0].resultArchived, true);
    await page.setViewportSize({ width: 1280, height: 960 });
    await panel.getByText('Preparing plan').first().waitFor();
    await screenshot('preparing');
    await writeFile(prepare, '');
    await waitFor(async () => (await board()).current === 'Tvenue', 'The venue plan was not prepared');
    await openCard(subject);
    const currentCard = modal;
    for (const step of venue) await currentCard.getByText(step, { exact: true }).waitFor();
    await currentCard.getByText('Archive all 2 reviewed emails from this mailbox', { exact: true }).waitFor();
    await currentCard.getByRole('link', { name: 'Workshops', exact: true }).waitFor();
    await currentCard.getByRole('link', { name: 'Spring workshop', exact: true }).waitFor();
    await currentCard.getByText('The coordinator followed up separately.').waitFor();
    await reviewAdvice({ page, modal, artifacts });
    await screenshot('ready-plan');
    await currentCard.getByText('Read email', { exact: true }).click();
    await currentCard.getByText('Can you confirm 14 March?', { exact: true }).waitFor();
    await currentCard.getByLabel('Reviewed email').selectOption('Mrelay');
    const relatedLink = currentCard.getByRole('link', { name: 'Open original in Fastmail' });
    assert.match(await relatedLink.getAttribute('href'), /Trelay\.Mrelay/);
    await currentCard.getByText('Venue layout.pdf', { exact: true }).waitFor();
    assert.ok(!(await board()).conversations.some(row => row.conversationId === 'Trelay'));
    await page.screenshot({ path: join(artifacts, 'read-email-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    const disclosure = currentCard.getByText('Read email', { exact: true });
    await disclosure.waitFor();
    if (!await currentCard.getByLabel('Reviewed email').isVisible()) await disclosure.click();
    await currentCard.getByLabel('Reviewed email').selectOption('Mrelay');
    await currentCard.getByText('Venue layout.pdf', { exact: true }).waitFor();
    await page.screenshot({ path: join(artifacts, 'read-email-narrow.png') });
    const readySession = await board();
    await boardContainment({ browser, url: page.url(), session: readySession, artifacts });
    await reviewViewportAndReturn({ page, modal, session: readySession, artifacts });
    await reviewQueue({ browser, url: page.url(), session: readySession, artifacts });
    await page.setViewportSize({ width: 1280, height: 960 });
    await currentCard.getByRole('button', { name: 'Review later' }).click();
    await modal.waitFor({ state: 'hidden' });
    await cardButton(subject).and(page.locator(':focus')).waitFor();
    assert.equal((await board()).current, 'Tvenue');
    await showMailboxes();
    await deck.getByRole('button', { name: 'Screener', exact: true }).waitFor();
    const meter = deck.getByRole('group', { name: 'Screener stage counts' });
    assert.equal(await deck.getByRole('button', { name: 'Screener', exact: true }).getAttribute('aria-current'), 'true');
    const segment = meter.getByRole('button', { name: /Ready to review/ });
    await segment.hover();
    assert.equal(await meter.locator('.deck-segment-number:visible').count(), 1);
    await segment.focus();
    await page.keyboard.press('Enter');
    assert.equal(await segment.getAttribute('aria-pressed'), 'true');
    await page.keyboard.press('Escape');
    assert.equal(await segment.getAttribute('aria-pressed'), 'false');
    assert.ok(await segment.evaluate(node => node.matches(':focus')));
    const emptyRow = deck.getByRole('button', { name: 'Empty folder', exact: true }).locator('..');
    assert.equal(await emptyRow.locator('.deck-meter').count(), 0);
    const widths = await deck.locator('.deck-mailbox-row').evaluateAll(rows => rows.map(row => {
      const meter = row.querySelector('.deck-meter');
      return meter ? Array.from(meter.children).reduce((sum, segment) => sum + segment.getBoundingClientRect().width, 0) /
        meter.getBoundingClientRect().width : 0;
    }));
    assert.equal(widths[0], 0);
    assert.ok(widths[1] > 0 && widths[1] < 1);
    assert.ok(Math.abs(widths[2] - 1) < .01);
    const touch = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    await touch.goto(reviewPage);
    const touchSegment = touch.getByRole('group', { name: 'Screener stage counts' }).getByRole('button', { name: /Ready to review/ });
    await touchSegment.tap();
    assert.equal(await touchSegment.getAttribute('aria-pressed'), 'true');
    assert.equal(await touchSegment.locator('.deck-segment-number:visible').count(), 1);
    const touchMeter = touch.getByRole('button', { name: /^Screener, \d+ emails? remaining\. Show all stage counts$/ });
    await touchMeter.tap();
    assert.equal(await touchMeter.getAttribute('aria-expanded'), 'true');
    await touch.locator('.deck-meter-counts:visible').getByRole('listitem').filter({ hasText: /^Ready to review/ }).waitFor();
    const paperworkRow = touch.locator('.deck-mailbox-row').filter({ has: touch.getByRole('button', { name: 'Screener', exact: true }) });
    await paperworkRow.getByText('Running', { exact: true }).waitFor();
    const label = await paperworkRow.locator('.deck-legend').getByText('Done', { exact: true }).boundingBox();
    await touch.touchscreen.tap(label.x + label.width / 2, label.y + label.height / 2);
    await touch.getByRole('region', { name: 'Review board' }).waitFor();
    const snap = touch.locator('.deck-board');
    assert.equal(await snap.evaluate(board => getComputedStyle(board).scrollSnapType), 'x mandatory');
    for (const stage of ['now', 'done']) {
      await snap.locator(`.deck-lane[data-stage=${stage}]`).evaluate(lane => {
        const board = lane.parentElement;
        board.scrollLeft += lane.getBoundingClientRect().left - board.getBoundingClientRect().left + 15;
      });
      await touch.waitForFunction(stage => {
        const board = document.querySelector('.deck-board');
        const lane = board.querySelector(`.deck-lane[data-stage=${stage}]`);
        return Math.abs(lane.getBoundingClientRect().left - board.getBoundingClientRect().left - 2) < 2;
      }, stage);
    }
    await touch.close();
    await screenshot('mailboxes');
    await openMailbox('Screener');
    await openCard(subject);

    const threadId = (await board()).conversations.find(row => row.conversationId === 'Tvenue').threadId;
    assert.equal(await threadModel((await board()).parentThreadId), chosenModel);
    assert.equal(await threadModel(threadId), chosenModel);
    const chat = await browser.newPage();
    await chat.goto(base + '/threads/' + threadId);
    const banner = chat.getByRole('button', { name: /0\/3 Checklist/ });
    await banner.waitFor();
    await chat.getByText(venue[2], { exact: true }).first().waitFor();
    await chat.locator('span[title="Checklist"]').filter({ hasText: '0/3' }).waitFor();
    await chat.screenshot({ path: join(artifacts, 'checklist-thread.png') });
    await chat.getByRole('button', { name: 'Show right panel' }).click();
    const checklistTab = chat.locator('[data-tab-pill] button').filter({ hasText: 'Checklist' });
    await checklistTab.click();
    await chat.getByText(venue[2], { exact: true }).last().waitFor();
    await chat.screenshot({ path: join(artifacts, 'checklist-tab.png') });
    await chat.setViewportSize({ width: 390, height: 844 });
    await chat.screenshot({ path: join(artifacts, 'checklist-tab-narrow.png') });
    await chat.close();

    const failedApprovalRoute = '**/api/v1/plugins/inbox-zero/rpc/deckApprove';
    await page.route(failedApprovalRoute, route => route.fulfill({ status: 503 }), { times: 1 });
    await approve.click();
    await modal.getByRole('alert').filter({ hasText: 'Approval could not be confirmed' }).waitFor();
    assert.equal((await board()).current, 'Tvenue');
    await modal.getByRole('button', { name: 'Review later' }).focus();
    await page.keyboard.press('Tab');
    await approve.and(page.locator(':focus-visible')).waitFor();
    await page.keyboard.press('Enter');
    await lane('Applying').getByText(subject, { exact: true }).waitFor();
    await modal.getByRole('heading', { name: otherSubject }).waitFor();
    await modal.getByRole('heading', { name: otherSubject }).and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'hidden' });
    await panel.getByText(/1 of 3 steps complete/).waitFor();
    await screenshot('applying', panel.getByText(/1 of 3 steps complete/));
    if (process.argv.includes('--interactions')) {
      assert.deepEqual(errors, []);
      console.log('Rendered Inbox Zero interactions passed. Screenshots: ' + artifacts);
      return;
    }
    await writeFile(drift, '');
    await panel.getByRole('group', { name: 'Plan comparison' }).getByRole('status').filter({ hasText: 'Plan changed since approval' }).waitFor();
    await panel.getByText(venue[1], { exact: true }).waitFor();
    await panel.getByText(revised[1], { exact: true }).waitFor();
    assert.equal(await panel.getByText('Needs you', { exact: true }).count(), 0);
    await screenshot('plan-changed', panel.getByRole('group', { name: 'Plan comparison' }));

    await writeFile(needsOwner, '');
    await panel.getByText('Decide whether to invite guests.').waitFor();
    await panel.getByText('Needs you', { exact: true }).waitFor();
    await screenshot('needs-you', panel.getByText('Needs you', { exact: true }));
    if (process.argv.includes('--primitives')) {
      assert.deepEqual(errors, []);
      console.log('Rendered Inbox Zero primitives, approval and recovery passed. Screenshots: ' + artifacts);
      return;
    }
    await panel.getByRole('button', { name: 'Open thread' }).click();
    await page.getByText('Should guests be invited?').waitFor();
    await cli('thread', 'tell', threadId, 'Continue the approved plan without inviting anyone.');
    await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tvenue').status === 'done',
      'The venue plan did not reach Done');
    const actual = (await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(actual.filter(stage => stage.startsWith('standing-')).sort(), ['standing-archive', 'standing-trash']);
    assert.deepEqual(actual.filter(stage => !stage.startsWith('standing-')), ['project', 'action', 'draft', 'archive', 'archive-related']);

    await page.goto(base + '/plugins/inbox-zero/inbox-zero');
    await openMailbox('Screener');
    await openCard(otherSubject);
    await modal.getByRole('button', { name: new RegExp(newsletterStep) }).waitFor();
    await cli('plugin', 'disable', 'checklist', '--json');
    await modal.getByText(/Plan unavailable/).waitFor();
    assert.equal(await approve.getAttribute('aria-disabled'), 'true');
    await screenshot('unavailable');
    await cli('plugin', 'enable', 'checklist', '--json');
    await reviewPlanEditor({ browser, page, modal, subject: otherSubject, step: newsletterStep, artifacts });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await approve.click();
    await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tnews').status === 'done',
      'The owner-revised archive-only plan did not reach Done');
    assert.deepEqual((await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).slice(actual.length),
      ['archive-news']);
    await modal.getByRole('heading', { name: movedSubject }).waitFor();
    await writeFile(moved, '');
    await modal.getByText('Archive the email from this mailbox', { exact: true }).waitFor();
    await approve.click();
    await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tmoved').status === 'done',
      'The receipt that already left the folder did not reach Done');
    await panel.getByText('Archived the email.', { exact: true }).waitFor();
    await panel.getByText('Archived 2 emails.').waitFor();
    await panel.getByText('Already moved out of Screener before Inbox Zero archived it.').waitFor();
    assert.equal(await deck.getByText('Needs you', { exact: true }).count(), 0);
    await screenshot('done');

    await checkConversationUpdate();
    assert.deepEqual(errors, []);
    const logs = await cli('plugin', 'logs', 'inbox-zero', '-n', '40');
    assert.match(logs, /stage=plan_drift reason=changed/);
    assert.match(logs, /stage=plan_requeue reason=new_mail/);
    assert.doesNotMatch(logs, /Sam Example|sam@example.com/);
    assert.match(logs, /stage=plan_read reason=unavailable/);
    assert.doesNotMatch(logs, /dana@example.com|Spring workshop venue|Can you confirm/);
    console.log('Rendered desktop and narrow Inbox Zero review passed. Screenshots: ' + artifacts);
  } catch (error) {
    if (process.env.BB_REVIEW_DEBUG) {
      for (const page of browser?.contexts().flatMap(context => context.pages()) ?? [])
        console.log('PAGE', page.url(), (await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')).slice(-1600));
      console.log('LOGS', await cli('plugin', 'logs', 'inbox-zero', '-n', '40').catch(e => String(e)));
    }
    throw error;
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
