// Stock BB, the shipped Checklist plugin, and a synthetic Fastmail service and ACP agent.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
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
import { inductionBrief, inlineSteps } from './legacy-gtd-fixture.mjs';
import { venue } from './plan-fixture.mjs';

const script = fileURLToPath(import.meta.url);
const pkg = fileURLToPath(new URL('../', import.meta.url));
const accountId = 'u12345678';
const subject = 'Spring workshop venue';
const relatedSubject = 'Venue confirmation from the workshop coordinator';
const otherSubject = 'March venue newsletter';
const layoutHeading = 'The studio fits all 24 people on 14 March';
const pair = process.argv.includes('--pair');
const legacyRecheck = process.argv.includes('--legacy-recheck');
const legacyProof = process.argv.includes('--legacy-association') || legacyRecheck;
const associationProof = process.argv.includes('--association') || legacyProof;
const induction = 'Studio induction';
const lanternProject = '🚀 Onboard with Lantern Arts';
const inductionText = 'Dana at Lantern Arts confirmed the studio induction. Your remaining onboarding steps are orientation and collecting the studio key.';
const learning = process.argv.includes('--learn');
const broadLesson = 'Suggest archiving routine Google sign-in confirmations. Flag unfamiliar activity and warnings.';
const figmaLesson = 'Suggest archiving routine Google sign-in confirmations for Figma only. Flag unfamiliar activity, security warnings and requests for action.';
const learningMail = [
  { emailId: 'Mlearn', conversationId: 'Tlearn', subject: 'Successful sign-in to Figma',
    text: 'Google confirmed your expected Figma sign-in. No action is needed.' },
  { emailId: 'Msimilar', conversationId: 'Tsimilar', subject: 'Figma sign-in receipt',
    text: 'Google confirmed your expected Figma sign-in from your usual browser. No action is needed.' },
  { emailId: 'Malert', conversationId: 'Talert', subject: 'Figma sign-in alert',
    text: 'Google reported an unexpected Figma sign-in. Verify your account activity.' },
  { emailId: 'Magent', conversationId: 'Tagent', subject: 'Figma successful sign-in notification',
    text: 'Google confirmed your expected Figma sign-in on another trusted device. No action is needed.' },
];
const assessOtherApp = 'Check whether the Penpot sign-in was expected.';
learningMail.push({ emailId: 'Moutside', conversationId: 'Toutside', subject: 'Google sign-in to Penpot',
  text: 'Google confirmed a successful Penpot sign-in. No action is needed.' });
const verifySignIn = 'Verify the unexpected sign-in through the service you normally use.';
const layoutSteps = [
  'Record the agreed studio layout.', 'Add the maximum occupancy to the venue notes.',
  'Record the agreed arrival time.', 'Record the step-free entrance location.',
  'Record where the projector is stored.', 'Record the room key collection point.',
  'Record the agreed seating arrangement.', 'Record how to access the workshop supplies.',
  'Record the room reset instructions.', 'Record the coordinator’s contact details.',
  'Add the layout confirmation to the workshop records.',
].slice(0, pair ? 2 : 11);
const layoutStep = layoutSteps[0];
const renewalStep = 'Draft a reply about venue membership renewal.';
const renewalTitle = 'Venue membership renewal';
const renewalHeading = 'Would you like to renew the venue membership?';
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

async function waitFor(check, label, timeout = 120000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(550);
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
    assert.ok(!result.isError, name + ': ' + JSON.stringify(result));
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
          if (learning) {
            await waitForFile(argument('--prepare'));
            const fixture = learningMail.find(item => item.emailId === emailIds[0]);
            assert.ok(fixture);
            if (fixture.emailId !== 'Mlearn') await waitForFile(argument('--requeued'));
            const original = await json(bridge, 'inbox_review_original', { emailId: fixture.emailId });
            await json(bridge, 'inbox_review_search', { filter: { text: 'sign-in' } });
            const { examples = [] } = await json(bridge, 'inbox_review_topic_context', {});
            const comparable = examples.find(example => example.preference === figmaLesson);
            const routine = /Google confirmed your expected Figma sign-in/.test(original.text) && /No action is needed/.test(original.text);
            const archiveOnly = routine && (fixture.emailId === 'Mlearn' || Boolean(comparable));
            const steps = archiveOnly ? [] : [fixture.emailId === 'Moutside' ? assessOtherApp : verifySignIn];
            await appendFile(argument('--learn-trace'), JSON.stringify({ kind: 'planning', emailId: fixture.emailId,
              example: comparable?.id, steps }) + '\n');
            await json(bridge, 'inbox_review_select_group', { conversationIds: [], topic: {
              title: fixture.subject, question: fixture.subject, reason: original.text,
              evidenceIds: [fixture.emailId], screening: { handling: archiveOnly ? 'Archive the receipt.' : 'Check the unexpected sign-in.',
                routing: 'Keep routing.', responsible: 'Account owner.', remaining: archiveOnly ? 'No action.' : steps[0] },
            } });
            await tool(bridge, 'todo_write', { todos: list(steps) });
            await json(bridge, 'inbox_review_plan_ready', { brief: original.text, ...(archiveOnly && { lesson: figmaLesson }), ...(refreshId && { refreshId }) });
            write({ method: 'session/update', params: { sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: original.text } } } });
            write({ id, result: { stopReason: 'end_turn' } });
            continue;
          }
          if (process.argv.includes('--topics')) {
            await waitForFile(argument('--prepare'));
            const independent = discovery?.assigned?.title === renewalTitle;
            const prepareTool = async (name, args) => {
              if (!legacyProof) return tool(bridge, name, args);
              const toolCallId = randomUUID();
              const update = value => write({ method: 'session/update', params: { sessionId: params.sessionId, update: value } });
              update({ sessionUpdate: 'tool_call', toolCallId, title: name + ' (bb-bridge MCP Server)', kind: 'other',
                status: 'pending', rawInput: args });
              const response = await tool(bridge, name, args);
              update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
                rawOutput: response, content: [{ type: 'content', content: response.content[0] }] });
              return response;
            };
            const prepareJson = async (name, args) => JSON.parse((await prepareTool(name, args)).content[0].text);
            const heading = independent ? renewalHeading : layoutHeading;
            const topic = { title: independent ? renewalTitle : associationProof ? induction : subject,
              ...(legacyProof ? { question: heading } : { heading }),
              reason: 'Dana confirmed the room and asked separately about membership renewal.',
              evidenceIds: ['Mvenue', 'Mprevious'],
              screening: { handling: 'Review the room confirmation.', routing: 'Keep the current routing.',
                responsible: 'The owner confirms the venue.', remaining: independent ? renewalStep : layoutStep } };
            await prepareJson('inbox_review_search', { filter: { text: 'venue' } });
            let booking;
            for (const emailId of [...new Set([...emailIds, 'Mvenue', 'Mprevious', ...(independent ? [] : ['Mrelay'])])]) {
              const original = await prepareJson('inbox_review_original', { emailId });
              if (emailId === 'Mvenue') booking = original;
            }
            if (associationProof && !legacyProof && !independent) {
              assert.match((await prepareJson('inbox_review_original', { emailId: 'Mvenue' })).text, /Lantern Arts.*onboarding/);
              const inventory = await json(bridge, 'inbox_review_match_candidates', {});
              assert.equal(inventory.state, 'available');
              const { kind, source, id, status } = inventory.candidates.find(row => row.title === lanternProject);
              assert.equal(status, 'done');
              topic.topicMatch = { state: 'matched', inventoryRevision: inventory.inventoryRevision,
                target: { kind, source, id }, evidenceIds: ['Mvenue'] };
            }
            const detail = legacyProof && await prepareJson('gtd_resolve_detail_link', { kind: 'project', source: 'synthetic', id: 'project-fixture' });
            const group = await prepareJson('inbox_review_select_group', {
              conversationIds: independent ? [] : ['Trelay'], topic,
              ...(!legacyProof && !independent && { independent: [{ ...topic, topicMatch: undefined, title: renewalTitle, heading: renewalHeading,
                conversationIds: ['Tvenue'], screening: { ...topic.screening, remaining: renewalStep } }] }),
            });
            for (const member of group.covered) for (const emailId of member.emailIds)
              await prepareJson('inbox_review_original', { emailId });
            await prepareTool('todo_write', { todos: list(legacyProof ? inlineSteps : independent ? [renewalStep] : layoutSteps) });
            const recommendation = independent ? 'Dana asked whether to renew the venue membership.' :
              'The studio fits all 24 people. Both emails verify the layout.';
            await prepareJson('inbox_review_plan_ready', { brief: detail ?
              inductionBrief(booking.url, detail.href) : independent ?
              'Dana asked whether to renew the venue membership. The reply can be drafted separately.' :
              'Dana confirmed that the studio is free on 14 March and fits all 24 people. The coordinator sent the layout separately.',
              ...(refreshId && { refreshId }), ...(recheckKey && { recheckKey }) });
            write({ method: 'session/update', params: { sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: recommendation } } } });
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
          const title = venueMail ? subject : emailIds.includes('Mupdate') ? repliedSubject :
            emailIds.includes('Mnews') ? otherSubject : movedSubject;
          const group = await json(bridge, 'inbox_review_select_group', { conversationIds: venueMail ? ['Trelay'] : [],
            topic: { title, question: title, reason: 'Verified synthetic fixture.',
              evidenceIds: [emailIds[0]], screening: { handling: 'Review', routing: 'Current mailbox',
                responsible: 'Owner', remaining: 'Read the remaining work.' } } });
          for (const member of group.covered) {
            for (const emailId of member.emailIds) await json(bridge, 'inbox_review_original', { emailId });
          }
          if (venueMail) assert.deepEqual(group.covered.map(row => row.conversationId), ['Tvenue', 'Trelay']);
          if (newMail && process.argv.includes('--updates')) {
            const { entries } = await json(bridge, 'inbox_zero_triage_read', { action: 'list', emailIds });
            assert.deepEqual(entries, [], 'the stale Approval was refused before instructions could be dispatched');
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
            excerpt: original.text, ...(refreshId ? { refreshId } : {}), ...(recheckKey ? { recheckKey } : {}),
          });
        } else if (approved) {
          const plan = JSON.parse(approved[1]);
          if (learning) {
            assert.deepEqual(plan.steps, []);
            await tool(bridge, 'todo_write', { todos: [] });
          } else if (process.argv.includes('--topics')) {
            await tool(bridge, 'todo_write', { todos: list(plan.steps, plan.steps.map(() => 'completed')) });
          } else if (prompt.includes('revised plan supersedes')) {
            assert.deepEqual(plan.steps, []);
            assert.equal(plan.archive, true);
            await tool(bridge, 'todo_write', { todos: [] });
          } else if (plan.steps.length) {
            assert.deepEqual(plan.steps, venue);
            assert.deepEqual(plan.archiveIds, ['Mvenue', 'Mrelay']);
            assert.deepEqual(plan.covered, [
              { conversationId: 'Tvenue', emailIds: ['Mvenue'] }, { conversationId: 'Trelay', emailIds: ['Mrelay'] },
            ]);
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
        } else if (learning && /Propose exact wording for a recommendations-only preference|Only Figma|Just this once/.test(prompt)) {
          const { session } = await json(bridge, 'inbox_review_read', {});
          const row = session.conversations.find(item => item.conversationId === 'Tlearn');
          const requested = /exact lesson revision: ([a-f0-9-]+)/.exec(prompt);
          const change = /Just this once/.test(prompt) ? { action: 'cancel' } :
            { action: 'propose', text: /Only Figma/.test(prompt) ? figmaLesson : broadLesson };
          await json(bridge, 'inbox_review_revise_lesson', { sessionId: session.id, conversationId: row.conversationId,
            fingerprint: row.card.plan.fingerprints.archive, revision: requested?.[1] ?? row.lesson.revision, change });
          text = change.action === 'cancel' ? 'I cleared the proposed wording.' : 'The wording is ready to review beside the Plan.';
        } else if (learning && prompt.includes('Enable synthetic Mailbox coaching')) {
          const result = await json(bridge, 'inbox_zero_coaching', { action: 'enable' });
          assert.equal(result.state, 'enabled');
        } else if (learning && (prompt.includes('Mailbox coaching check.') || prompt.includes('Read synthetic coaching examples'))) {
          const result = await json(bridge, 'inbox_zero_coach', { action: 'read' });
          await appendFile(argument('--learn-trace'), JSON.stringify({ kind: 'coach', examples: result.examples }) + '\n');
        } else if (learning && /Approve the (?:comparable Plan without|next receipt with) teaching/.test(prompt)) {
          const learn = prompt.includes('Approve the next receipt with teaching');
          const conversationId = learn ? 'Tagent' : 'Tsimilar';
          const { session } = await json(bridge, 'inbox_review_read', { conversationId });
          const row = session.conversations.find(item => item.conversationId === conversationId);
          const input = { sessionId: session.id, conversationId: row.conversationId,
            fingerprint: row.card.plan.fingerprints.archive, archive: row.card.archive, requestId: randomUUID(), ...(learn && { lesson: { id: row.lesson.revision, text: row.lesson.text } }) };
          const result = await json(bridge, 'inbox_review_approve', input);
          assert.equal(result.approved, true);
          assert.equal(result.learning, learn ? 'requested' : undefined);
          assert.equal((await json(bridge, 'inbox_review_approve', input)).executeInThisTurn, false);
          await appendFile(argument('--learn-trace'), JSON.stringify({ kind: 'agent_approved', input }) + '\n');
        } else if (prompt.includes('Continue the approved plan without inviting anyone')) {
          await json(bridge, 'inbox_review_wait_for_owner', {});
          await syntheticEffect('action');
          await tool(bridge, 'todo_write', { todos: list(revised, ['completed', 'completed', 'in_progress']) });
          await syntheticEffect('draft');
          await tool(bridge, 'todo_write', { todos: list(revised, ['completed', 'completed', 'completed']) });
          text = 'Saved the reply draft.';
        }
        if (/Why archive both/i.test(prompt))
          text = 'The studio and the coordinator confirmed the same layout. The renewal still needs a separate decision.';
        write({ method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
        result = { stopReason: 'end_turn' };
      }
      write({ id, result });
    } catch (error) {
      console.error(error);
      write({ id, error: { code: -32603, message: String(error) } });
    }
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
  const counts = { up_next: 0, preparing: 0, now: 1, applying: 0 };
  const receiptRow = row(receiptsId, 'Receipts', { ...counts, up_next: 1, preparing: 1, applying: 1 }, 4);
  let inbox = row(inboxId, 'Inbox', counts, 1);
  await page.route(rpc, route => route.fulfill({ json: { ok: true, result: {
    selected: inbox.id, mailboxes: [inbox, receiptRow],
  } } }));
  const headline = page.getByRole('button', { name: /^Inbox, .* remaining\. Show all stage counts$/ });
  const meter = page.getByRole('group', { name: 'Inbox stage counts' });
  const ready = meter.locator('[data-stage="now"]');
  const disclosed = page.locator('#deck-counts-' + inboxId).getByRole('listitem');
  // Done work clears itself, so Mailboxes count only the email still in the pipeline.
  async function checkHeadline(label, readyCount, width) {
    await page.getByRole('button', { name: `Inbox, ${label}. Show all stage counts`, exact: true }).waitFor();
    assert.equal(await headline.innerText(), label);
    if (readyCount) {
      await meter.getByRole('button', { name: new RegExp(`^Ready to review, ${readyCount} emails?$`) }).waitFor();
      assert.equal(await ready.evaluate(node => node.style.width), width);
    } else await ready.waitFor({ state: 'detached' });
    assert.equal(await disclosed.filter({ hasText: /^Done/ }).count(), 0);
  }

  await checkHeadline('1 email remaining', 1, '25%');
  await page.getByRole('button', { name: 'Inbox', exact: true }).focus();
  await page.keyboard.press('Tab');
  await headline.and(page.locator(':focus-visible')).waitFor();
  await page.keyboard.press('Enter');
  await disclosed.filter({ hasText: /^Ready to review/ }).getByText('1', { exact: true }).waitFor();
  await page.screenshot({ path: join(artifacts, 'mailboxes-remaining-desktop.png') });

  inbox = row(inboxId, 'Inbox', { ...counts, now: 0 }, 0);
  await checkHeadline('0 emails remaining', 0);
  await page.keyboard.press('Escape');
  assert.equal(await headline.getAttribute('aria-expanded'), 'false');
  await page.setViewportSize({ width: 390, height: 844 });
  await checkHeadline('0 emails remaining', 0);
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
  const topicsOnly = associationProof || pair || process.argv.includes('--topics') || process.argv.includes('--chat-proof') || process.argv.length === 2;
  const historyOnly = process.argv.includes('--history');
  const mailboxesOnly = process.argv.includes('--mailboxes');
  const updatesOnly = process.argv.includes('--updates');
  const threadReturnOnly = process.argv.includes('--thread-return');
  // Opening a card checks its email against Fastmail.
  const currentOnly = process.argv.includes('--current');
  const chatProof = process.argv.includes('--chat-proof');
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
  const effects = join(learning ? artifacts : root, 'effects.jsonl');
  const learnTrace = join(learning ? artifacts : root, 'learn-trace.jsonl');
  const journal = join(root, 'journal.md');
  const prepare = join(root, 'prepare');
  const holdInventory = join(root, 'hold-inventory');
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
const rows = [...Object.entries(${JSON.stringify(associationProof ? {} : standingSubjects)}).map(([action, subject]) =>
    ({ emailId: 'M-' + action, conversationId: 'T-' + action, subject })),
  { emailId: 'Mvenue', conversationId: 'Tvenue', subject: ${JSON.stringify(subject)}, text: ${JSON.stringify(associationProof ? inductionText : null)} },
  { emailId: 'Mrelay', conversationId: 'Trelay', subject: ${JSON.stringify(relatedSubject)} },
  { emailId: 'Mprevious', conversationId: 'Tprevious', subject: 'Existing venue correspondence' },
  { emailId: 'Mnews', conversationId: 'Tnews', subject: ${JSON.stringify(otherSubject)} },
  { emailId: 'Mmoved', conversationId: 'Tmoved', subject: ${JSON.stringify(movedSubject)} },
  { emailId: 'Mupdate', conversationId: 'Tupdate', subject: ${JSON.stringify(repliedSubject)} },
  { emailId: 'Mupdate-reply', conversationId: 'Tupdate', subject: 'Re: Workshop catering update' },
  { emailId: 'Mmodel', conversationId: 'Tmodel', subject: 'Model check message' }];
if (${learning}) rows.splice(0, rows.length, ...${JSON.stringify(learningMail)});
if (${chatProof}) rows.splice(0, rows.length, ...rows.filter(row => ['Mvenue','Mrelay','Mprevious'].includes(row.emailId)));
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
      (!${learning} || row.emailId === 'Mlearn' || existsSync(${JSON.stringify(requeued)})) &&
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
    text: sourceRow(input.emailId)?.text ?? (input.emailId === 'Mupdate-reply' ? 'The catering refund came through.' : input.emailId === 'Mrelay' ?
      Array.from({ length: 45 }, (_, index) => 'Synthetic venue detail ' + (index + 1) + '.').join('\\n\\n') :
      'Can you confirm 14 March?') }],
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
    const stage = { Mvenue: 'archive', Mrelay: 'archive-related', Mnews: 'archive-news', Mlearn: 'archive-example',
      Msimilar: 'archive-comparable', Magent: 'archive-agent-example' }[emailId];
    if (!stage || !${topicsOnly || learning} && emailId !== 'Mnews' && !drafted || archived.has(emailId) || identity !== hash(emailId) ||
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
import { existsSync } from 'node:fs';
const methods = ['browseInventory', 'inventoryRevision', 'readCorrespondence'];
export default bb => {
bb.agents.registerTool({ name: 'gtd_resolve_detail_link', description: 'Read a synthetic GTD reference.', parameters:
  z.strictObject({ kind: z.literal('project'), source: z.literal('synthetic'), id: z.literal('project-fixture') }),
  async execute({ source, id }) {
    return { content: [{ type: 'text', text: JSON.stringify({ title: ${JSON.stringify(associationProof ? lanternProject : subject)},
      href: '/plugins/gtd/projects/' + Buffer.from(JSON.stringify([source, id])).toString('base64url') }) }] };
  },
});
bb.agents.configure(() => ({ tools: ['gtd_resolve_detail_link'], skills: [] }));
bb.rpc.register(Object.fromEntries(methods.map(method => [method, { input: z.unknown(), output: z.unknown() }])), {
  inventoryRevision: () => existsSync(${JSON.stringify(holdInventory)}) ? null : 'b588cf30-6bbe-4da1-b20e-3785b7191a67:1',
  browseInventory: () => ({ projects: { source: { id: 'synthetic' }, projects: [{ id: 'project-fixture', title: ${JSON.stringify(associationProof ? lanternProject : subject)}, status: 'done' }], complete: true },
    areas: { source: { id: 'synthetic' }, areas: [{ id: 'area-fixture', title: 'Workshops' }], complete: true } }),
  readCorrespondence: () => ({ active: { links: [] }, archived: { links: [] }, snoozed: { links: [] } }),
}); };`);
    await cli('plugin', 'install', directory, '--yes', '--json');
  }
  const inboxZero = join(root, 'inbox-zero');
  async function copyInboxZero(from) {
    const sources = (await readdir(from)).filter(path => /\.(?:tsx?|css)$/.test(path));
    for (const path of [...sources, 'package.json', 'package-lock.json', 'skills', 'components', 'lib'])
      await cp(join(from, path), join(inboxZero, path), { recursive: true });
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
      if (!updatesOnly && !chatProof) {
        await installObsidian();
        if (!learning) await installReferences();
      }
      const target = join(root, 'checklist');
      await mkdir(target);
      for (const path of ['package.json', 'package-lock.json', 'dist', 'skills', 'server.ts', 'app.tsx', 'lib', 'components', 'tsconfig.json'])
        await cp(join(checklist, path), join(target, path), { recursive: true });
      await symlink(join(checklist, 'node_modules'), join(target, 'node_modules'));
      await cli('plugin', 'install', target, '--yes', '--json');
    }
    if (!unsubscribeOnly) {
      await mkdir(inboxZero);
      if (legacyProof) assert.ok(process.env.BB_REVIEW_LEGACY_INBOX_ROOT, 'Set BB_REVIEW_LEGACY_INBOX_ROOT to pre-association Inbox Zero source.');
      await copyInboxZero(legacyProof ? process.env.BB_REVIEW_LEGACY_INBOX_ROOT : pkg);
      await symlink(join(pkg, 'node_modules'), join(inboxZero, 'node_modules'));
      await cli('plugin', 'install', inboxZero, '--yes', '--json');
      if (useChecklist && !updatesOnly && !chatProof) for (const [setting, value] of Object.entries({ vault: 'synthetic', rulesPath: 'Rules', logPath: 'Journal' }))
        await cli('plugin', 'config', 'inbox-zero', 'set', setting, value);
    }
    await cli('plugin', 'config', 'provider-acp', 'set', 'customAgents', JSON.stringify([{
      id: 'inbox-review', displayName: 'Synthetic review', command: process.execPath,
      args: [script, '--agent', '--prepare', prepare, '--drift', drift, '--needs-owner', needsOwner, '--requeued', requeued,
        ...(updatesOnly ? ['--updates'] : []), ...(currentOnly ? ['--current'] : []), ...(topicsOnly ? ['--topics'] : []), ...(pair ? ['--pair'] : []), ...(legacyProof ? ['--legacy-association'] : associationProof ? ['--association'] : []),
        ...(learning ? ['--learn', '--learn-trace', learnTrace] : [])],
    }]));
    await cli('settings', 'general', 'defaultProviderId', 'acp-inbox-review');
    await cli('settings', 'general', 'onboardingCompletedAt', new Date().toISOString());
    if (useChecklist) await cli('thread-list', 'prefs', 'set', 'showRowMetadata', 'true', '--json');
    browser = await chromium.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
    const page = await browser.newPage({ hasTouch: pair || learning, viewport: { width: 1280, height: 960 } });
    page.setDefaultTimeout(120000);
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
    const panel = deck.getByRole('region', { name: 'Mailbox', exact: true });
    const modal = deck.locator('.topic-focus');
    const lane = stage => panel.locator('.deck-lane').filter({ has: page.getByRole('heading', { name: new RegExp('^' + stage) }) });
    const openCard = async name => {
      if (await modal.getByRole('heading', { name }).isVisible()) return;
      if (await modal.isVisible()) await modal.getByRole('button', { name: 'Topics', exact: true }).click();
      await panel.waitFor();
      const row = (await board()).conversations.find(item => item.subject === name && item.lane === 'now');
      assert.ok(row, 'The requested Plan is ready');
      await panel.locator(`button[data-conversation="${row.conversationId}"]`).click();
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
    const reviewPage = base + '/plugins/inbox-zero/inbox-zero';
    // Finished Plans and standing-rule results leave Activity and clear into Done; Reopen returns a Plan's BB Thread.
    async function renderedDone() {
      const header = deck.locator('.topic-views');
      await header.getByRole('button', { name: /^Activity/ }).click();
      await panel.getByRole('heading', { name: 'Activity', exact: true }).waitFor();
      assert.equal(await panel.getByText('Archived the email.', { exact: true }).count(), 0, 'Activity has no Outcomes');
      assert.equal(await panel.getByRole('button', { name: /Archive BB thread|Dismiss result/ }).count(), 0);
      await page.screenshot({ path: join(artifacts, 'activity-320.png') });
      const doneTab = header.getByRole('button', { name: 'Done', exact: true });
      await doneTab.focus();
      await page.keyboard.press('Enter');
      assert.equal(await doneTab.getAttribute('aria-pressed'), 'true');
      const list = panel.getByRole('list', { name: 'Done' });
      await list.getByText('Archived by Workshop digests.', { exact: true }).waitFor();
      await list.getByText('Archived the email.', { exact: true }).first().waitFor();
      // Each Done Plan's idle BB Thread is archived without a click.
      await waitFor(async () => {
        const result = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckDone', '--input-file', doneInput, '--json'));
        const { entries } = result.result ?? result;
        return entries.filter(entry => entry.kind === 'plan').every(entry => entry.thread === 'archived');
      }, 'Done BB Threads were not archived once idle');
      await list.getByText('BB Thread archived').first().waitFor();
      await deck.evaluate(node => node.scrollTo(0, 0));
      await screenshot('done');
      const search = panel.getByRole('searchbox', { name: 'Search Done' });
      await search.fill('renewal');
      await panel.getByText(/^1 match$/).waitFor();
      await list.getByText(renewalTitle).waitFor();
      await screenshot('done-search');
      await search.fill('no such festival');
      await panel.getByText('Nothing in Done matches this search.').waitFor();
      await search.fill('');
      await list.getByText('Archived by Workshop digests.', { exact: true }).waitFor();
      const reopen = list.getByRole('button', { name: 'Reopen ' + renewalTitle });
      await reopen.focus();
      await reopen.and(page.locator(':focus-visible')).waitFor();
      const before = (await readFile(effects, 'utf8')).trim().split('\n').length;
      await page.keyboard.press('Enter');
      await page.waitForURL(/\/threads\//);
      await waitFor(async () => {
        const result = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckDone', '--input-file', doneInput, '--json'));
        return (result.result ?? result).entries.some(entry => entry.topic === renewalTitle && entry.thread === 'reopened');
      }, 'Reopen was not recorded');
      await page.screenshot({ path: join(artifacts, 'done-reopened-thread.png') });
      assert.equal((await readFile(effects, 'utf8')).trim().split('\n').length, before, 'Reopen repeats no effect');
      await page.goto(reviewPage + '/' + (await board()).id);
      await panel.waitFor();
      await deck.locator('.topic-views').getByRole('button', { name: 'Done', exact: true }).click();
      await panel.getByRole('list', { name: 'Done' }).getByText('Reopened', { exact: true }).waitFor();
      await page.setViewportSize({ width: 320, height: 568 });
    }
    const doneInput = join(root, 'done-input.json');
    if (learning) {
      const modelInput = join(root, 'learn-model.json');
      await waitFor(() => cli('provider', 'models', 'acp-inbox-review', '--json')
        .then(catalog => catalog.includes(JSON.stringify(chosenModel)), () => false), 'The synthetic review model is not available');
      await writeFile(modelInput, JSON.stringify({ providerId: 'acp-inbox-review', model: chosenModel, reasoningLevel: 'medium' }));
      await cli('plugin', 'rpc', 'call', 'inbox-zero', 'reviewModelSave', '--input-file', modelInput, '--json');
      await page.goto(reviewPage);
      await addMailbox('screener');
      await writeFile(prepare, '');
      const ready = async id => (await board()).conversations.find(row => row.conversationId === id && row.status === 'ready');
      await waitFor(() => ready('Tlearn'), 'The example Plan did not get ready');
      const { id: sessionId, parentThreadId } = await board();
      assert.ok(parentThreadId);
      const advance = modal.getByRole('button', { name: 'Approve & archive 1' });
      const decision = modal.getByRole('region', { name: 'Proposed plan' });
      const box = decision.getByRole('checkbox', { name: 'Learn to treat similar emails like this in future' });
      await openCard(learningMail[0].subject);
      await advance.waitFor();
      assert.equal(await box.count(), 0);
      await screenshot('learning-off', advance);
      await cli('thread', 'tell', parentThreadId, 'Enable synthetic Mailbox coaching', '--json');
      await waitFor(async () => (await board()).learningAvailable, 'Mailbox coaching was not enabled');
      await box.waitFor();
      assert.equal(await box.isChecked(), false);
      await screenshot('learning-enabled', box);
      await box.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await box.and(page.locator(':focus-visible')).waitFor();
      await page.keyboard.press('Space');
      await decision.getByText(broadLesson, { exact: true }).waitFor();
      assert.equal(await box.isChecked(), true);
      const topic = await ready('Tlearn');
      await cli('thread', 'tell', topic.threadId, 'Just this once', '--json');
      await decision.getByText(broadLesson, { exact: true }).waitFor({ state: 'detached' });
      assert.equal(await box.isChecked(), false);
      assert.equal(await readFile(effects, 'utf8').catch(() => ''), '');
      await modal.getByRole('button', { name: 'Topics', exact: true }).click();
      await openCard(learningMail[0].subject);
      await box.waitFor();
      assert.equal(await box.isChecked(), false);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.locator('html.dark').waitFor({ state: 'attached' });
      await box.locator('..').tap();
      await decision.getByText(broadLesson, { exact: true }).waitFor();
      await cli('thread', 'tell', topic.threadId, 'Only Figma', '--json');
      await decision.getByText(figmaLesson, { exact: true }).waitFor();
      assert.equal(await box.isChecked(), true);
      await modal.getByRole('button', { name: 'Archive 1 & remember' }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(artifacts, 'learning-checked-dark-narrow.png') });
      await page.setViewportSize({ width: 1280, height: 960 });
      await modal.getByRole('button', { name: 'Archive 1 & remember' }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(artifacts, 'learning-checked-dark-desktop.png') });
      const submitted = page.waitForRequest('**/api/v1/plugins/inbox-zero/rpc/deckApprove');
      await modal.getByRole('button', { name: 'Archive 1 & remember' }).click();
      const { requestId, lesson } = (await submitted).postDataJSON();
      assert.equal(lesson.text, figmaLesson);
      await writeFile(doneInput, JSON.stringify({ sessionId }));
      const done = async () => {
        const result = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckDone', '--input-file', doneInput, '--json'));
        return (result.result ?? result).entries;
      };
      const trace = async () => (await readFile(learnTrace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      await waitFor(async () => (await done()).some(entry => entry.conversationId === 'Tlearn' && entry.thread === 'archived'),
        'Done did not archive the teaching thread');
      await waitFor(async () => (await trace()).some(row => row.kind === 'coach' && row.examples.some(example => example.id === requestId)),
        'The settled example did not wake the Mailbox parent');
      await writeFile(requeued, '');
      await waitFor(async () => await ready('Tsimilar') && await ready('Talert') && await ready('Toutside'), 'The later Plans did not get ready');
      const observed = (await trace()).filter(row => row.kind === 'planning');
      assert.deepEqual(observed.find(row => row.emailId === 'Msimilar'), {
        kind: 'planning', emailId: 'Msimilar', example: requestId, steps: [],
      });
      assert.deepEqual(observed.find(row => row.emailId === 'Malert'), {
        kind: 'planning', emailId: 'Malert', example: requestId, steps: [verifySignIn],
      });
      assert.deepEqual(observed.find(row => row.emailId === 'Moutside')?.steps, [assessOtherApp]);
      await openCard(learningMail[1].subject);
      assert.equal(await box.isChecked(), false);
      const agentApproval = prompt => cli('thread', 'spawn', '--project', 'proj_personal', '--provider', 'acp-inbox-review',
        '--model', chosenModel, '--reasoning-level', 'medium', '--prompt', prompt, '--json');
      await agentApproval('Approve the comparable Plan without teaching');
      await waitFor(async () => (await trace()).some(row => row.kind === 'agent_approved'), 'The supported agent approval did not finish');
      await waitFor(async () => (await done()).some(entry => entry.conversationId === 'Tsimilar' && entry.thread === 'archived'),
        'The comparable Plan did not settle');
      const coachReads = (await trace()).filter(row => row.kind === 'coach').length;
      await cli('thread', 'tell', parentThreadId, 'Read synthetic coaching examples', '--json');
      await waitFor(async () => (await trace()).filter(row => row.kind === 'coach').length > coachReads,
        'Could not read Mailbox coaching after the unchecked approval');
      assert.deepEqual((await trace()).filter(row => row.kind === 'coach').at(-1).examples.map(example => example.id), [requestId]);
      await waitFor(() => ready('Tagent'), 'The next receipt did not get ready');
      await agentApproval('Approve the next receipt with teaching');
      await waitFor(async () => (await trace()).some(row => row.kind === 'agent_approved' && row.input.lesson), 'The agent did not approve with learning selected');
      const agentRequest = (await trace()).find(row => row.kind === 'agent_approved' && row.input.lesson).input.requestId;
      await waitFor(async () => (await done()).some(entry => entry.conversationId === 'Tagent' && entry.thread === 'archived'),
        'The agent-selected example did not settle');
      await cli('thread', 'tell', parentThreadId, 'Read synthetic coaching examples', '--json');
      await waitFor(async () => (await trace()).some(row => row.kind === 'coach' && row.examples.some(example => example.id === agentRequest)),
        'The agent-selected example was missing from Mailbox coaching');
      assert.deepEqual((await trace()).filter(row => row.kind === 'coach').at(-1).examples.map(example => example.id), [agentRequest, requestId]);
      assert.deepEqual((await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
        ['archive-example', 'archive-comparable', 'archive-agent-example']);
      assert.deepEqual(errors, []);
      console.log('Learning passed in stock BB. The first example reached its parent after Done, guided a comparable archive-only proposal, and did not override the unexpected sign-in. Screenshots: ' + artifacts);
      return;
    }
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
      await waitFor(async () => {
        const rows = (await board()).conversations;
        const stopped = rows.find(row => row.status === 'blocked');
        assert.ok(!stopped, 'Synthetic preparation blocked for ' + stopped?.conversationId + ' · ' + stopped?.detail);
        return (legacyProof ? [layoutHeading] : [layoutHeading, renewalHeading]).every(heading => rows.some(row => row.heading === heading && row.status === 'ready'));
      }, 'The two independent venue Plans did not get ready');
      assert.equal((await board()).conversations.find(row => row.heading === layoutHeading).emailCount, 2);
      if (associationProof) {
        const venue = session => session.conversations.find(row => row.conversationId === 'Tvenue');
        const saved = venue(await board());
        assert.equal(saved.topics[0].title, induction);
        const row = deck.locator('button[data-conversation=Tvenue]');
        if (legacyProof) {
          assert.equal(saved.topics[0].association, undefined);
          if (legacyRecheck) await writeFile(holdInventory, '');
          await copyInboxZero(pkg);
          await cli('plugin', 'reload', 'inbox-zero');
          await page.goto(reviewPage);
          await openMailbox('Screener');
          if (legacyRecheck) {
            await row.getByText('GTD unavailable', { exact: true }).waitFor();
            await row.press('Enter');
            await modal.getByRole('button', { name: 'Change Project or Area · GTD unavailable' }).press('Enter');
            const recheck = modal.getByRole('dialog').getByRole('button', { name: 'Recheck match' });
            await recheck.waitFor();
            await screenshot('legacy-recheck', recheck);
            await rm(holdInventory);
            await recheck.press('Enter');
            await modal.getByRole('button', { name: 'Change Project or Area · ' + lanternProject }).waitFor();
            await modal.getByRole('button', { name: 'Topics', exact: true }).press('Enter');
          }
          await waitFor(async () => venue(await board()).topics[0].association?.title === lanternProject,
            'The upgrade did not recover the Project from preparation receipts');
        } else assert.equal(saved.topics[0].association?.title, lanternProject);
        const matchLabel = 'Project · ' + lanternProject;
        await row.getByText(matchLabel, { exact: true }).waitFor();
        await screenshot('association-topics', row);
        await cli('plugin', 'reload', 'inbox-zero');
        await page.goto(reviewPage);
        await openMailbox('Screener');
        await row.getByText(matchLabel, { exact: true }).waitFor();
        const reloaded = venue(await board());
        assert.equal(reloaded.topics[0].association.id, 'project-fixture');
        assert.equal(reloaded.revision, saved.revision);
        assert.equal(reloaded.card.plan.fingerprints.archive, saved.card.plan.fingerprints.archive);
        await row.press('Enter');
        const picker = modal.getByRole('button', { name: 'Change Project or Area · ' + lanternProject });
        await picker.waitFor();
        await screenshot('association-plan', picker);
        await picker.press('Enter');
        await modal.getByRole('dialog').getByRole('combobox').waitFor();
        await screenshot('association-picker');
        await page.keyboard.press('Escape');
        await picker.and(page.locator(':focus-visible')).waitFor();
        await modal.getByRole('button', { name: 'Read 2 emails' }).press('Enter');
        await deck.getByRole('link', { name: matchLabel }).waitFor();
        await deck.locator('button[data-email=Mvenue]').press('Enter');
        await deck.getByText(inductionText, { exact: true }).waitFor();
        await screenshot('association-reader');
        await deck.getByRole('button', { name: 'Back to Plan' }).press('Enter');
        await picker.waitFor();
        await modal.getByRole('button', { name: 'Topics', exact: true }).press('Enter');
        if (legacyProof) {
          assert.deepEqual(errors, []);
          console.log('Legacy Ready Plan recovered its inline Project through ' + (legacyRecheck ? 'Recheck match' : 'the background check') +
            ' and kept its fingerprint through restart. Screenshots: ' + artifacts);
          return;
        }
        await deck.locator('button[data-conversation]').filter({ hasText: 'No clear GTD match' }).press('Enter');
        const unclear = modal.getByRole('button', { name: 'Change Project or Area · No clear GTD match' });
        await unclear.press('Enter');
        await modal.getByRole('dialog').getByRole('button', { name: 'Recheck match' }).waitFor();
        await screenshot('association-recovery');
        await modal.getByRole('dialog').getByRole('button', { name: 'Recheck match' }).press('Enter');
        await unclear.and(page.locator(':focus-visible')).waitFor();
        assert.equal(venue(await board()).card.plan.fingerprints.archive, saved.card.plan.fingerprints.archive);
        assert.deepEqual(errors, []);
        console.log('Association survives a plugin restart in disposable BB and appears in Topics, Plan and reader. Screenshots: ' + artifacts);
        return;
      }
      if (chatProof) {
        await deck.locator('button[data-conversation=Tvenue]').click();
        await deck.getByRole('button', { name: 'Discuss Plan' }).click();
        const chat = deck.getByRole('region', { name: 'Topic conversation' });
        const composer = chat.locator('[contenteditable=true], textarea').first();
        await composer.waitFor();
        const topicThread = (await board()).conversations.find(row => row.conversationId === 'Tvenue').threadId;
        await cli('thread', 'tell', topicThread, 'Why archive both?', '--json');
        const reply = chat.getByText('The studio and the coordinator confirmed the same layout.', { exact: false });
        await reply.waitFor();
        for (const theme of ['light', 'dark']) for (const width of [320, 390, 751, 1280]) {
          await page.emulateMedia({ colorScheme: theme });
          await page.setViewportSize({ width, height: width <= 390 ? 744 : 920 });
          await reply.scrollIntoViewIfNeeded();
          const visible = await reply.evaluate(node => new Promise(resolve => {
            const observer = new IntersectionObserver(([entry]) => {
              observer.disconnect();
              resolve(entry.intersectionRatio);
            });
            observer.observe(node);
          }));
          assert.ok(visible >= 0.9, `The assistant reply is clipped at ${width}px in ${theme} mode`);
          await page.screenshot({ path: join(artifacts, `native-chat-${theme}-${width}.png`) });
        }
        await page.setViewportSize({ width: 390, height: 525 });
        await composer.focus();
        await page.keyboard.type('How does this affect renewal?');
        await page.screenshot({ path: join(artifacts, 'native-chat-keyboard-height.png') });
        const focused = deck.locator('.topic-focus');
        await focused.getByRole('button', { name: 'Read 2 emails' }).click();
        await deck.getByRole('button', { name: 'Back to Plan' }).click();
        await composer.waitFor();
        assert.match(await composer.evaluate(node => node.value ?? node.textContent), /How does this affect renewal/);
        await focused.getByRole('button', { name: 'View Plan · Archive 1 · Keep 1' }).click();
        await focused.getByRole('button', { name: 'Approve & archive 1' }).waitFor();
        assert.equal(await chat.count(), 0);
        for (const theme of ['light', 'dark']) for (const width of [320, 390, 751, 1280]) {
          await page.emulateMedia({ colorScheme: theme });
          await page.setViewportSize({ width, height: width <= 390 ? 744 : 920 });
          await focused.getByRole('button', { name: 'Approve & archive 1' }).scrollIntoViewIfNeeded();
          await page.screenshot({ path: join(artifacts, `decision-${theme}-${width}.png`) });
        }
        await focused.getByRole('button', { name: 'Discuss Plan', exact: true }).click();
        await composer.waitFor();
        assert.match(await composer.evaluate(node => node.value ?? node.textContent), /How does this affect renewal/);
        const originalPlan = (await board()).conversations.find(row => row.conversationId === 'Tvenue');
        await focused.getByRole('button', { name: 'Open thread' }).click();
        const returnToPlan = page.getByRole('button', { name: 'Back to Inbox Zero' });
        await returnToPlan.waitFor();
        await page.screenshot({ path: join(artifacts, 'full-thread-return.png') });
        await returnToPlan.click();
        await composer.waitFor();
        assert.match(await composer.evaluate(node => node.value ?? node.textContent), /How does this affect renewal/);
        const returned = (await board()).conversations.find(row => row.conversationId === 'Tvenue');
        assert.equal(returned.planId, originalPlan.planId);
        assert.equal(returned.card.plan.fingerprints.archive, originalPlan.card.plan.fingerprints.archive);
        console.log('Visible Topic replies, reader return and full-thread return in stock BB. Screenshots: ' + artifacts);
        return;
      }
      for (const width of [390, 751, 1280, 320]) {
        const height = width === 320 ? 568 : width === 390 ? 844 : width === 751 ? 805 : 920;
        await page.setViewportSize({ width, height });
        const shot = name => page.screenshot({ path: join(artifacts, `${name}-${width}.png`) });
        const activate = locator => pair ? locator.tap() : locator.press('Enter');
        const first = deck.locator('button[data-conversation=Tvenue]');
        await first.waitFor();
        await shot('topics');
        if (width === 390) await activate(first);
        else await activate(deck.getByRole('button', { name: /^(Review next|Continue reviewing)$/ }));
        const focus = deck.locator('.topic-focus');
        const heading = focus.getByRole('heading', { name: layoutHeading });
        await heading.waitFor();

        const primary = focus.getByRole('button', { name: 'Approve & archive 1' });
        await primary.waitFor();
        await focus.getByText('Checking for changes in Fastmail…').waitFor({ state: 'detached' });
        const pane = focus.locator('.topic-plan-scroll');
        const lastStep = focus.locator('[data-focus=step]').last();
        const archive = focus.getByRole('list', { name: 'Emails to archive' });
        await shot('entry');
        assert.equal(await focus.getByText('Screening details', { exact: true }).isVisible(), false);
        assert.equal(await pane.evaluate(node => node.scrollTop), 0);
        assert.ok(await deck.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
        assert.deepEqual(await archive.getByRole('link').allTextContents(), [relatedSubject]);
        await focus.getByText(/Stays in Screener for Venue membership renewal/).waitFor();
        assert.equal(await focus.locator('[data-focus=step]').count(), layoutSteps.length);
        if (pair && width !== 320) {
          for (const target of [heading, focus.locator('.deck-advice'), focus.locator('[data-focus=step]').first(), lastStep, archive,
            focus.locator('.topic-archive').last(), primary]) {
            assert.ok(await target.evaluate(node => {
              const rect = node.getBoundingClientRect();
              const pane = node.closest('.topic-plan-scroll').getBoundingClientRect();
              return rect.y >= pane.y && rect.bottom <= pane.bottom + 1 && rect.bottom <= innerHeight;
            }), width + ' first frame clips ' + await target.innerText());
          }
          assert.equal(await focus.locator('.topic-plan-jump').count(), 0);
        }
        if (!pair && width === 390) await activate(focus.getByRole('button', { name: 'View Checklist' }));
        await lastStep.scrollIntoViewIfNeeded();
        const stepBox = await lastStep.boundingBox();
        const footerBox = await focus.locator('footer').boundingBox();
        assert.ok(stepBox.y + stepBox.height <= Math.min(height, footerBox.y) + 1);
        await primary.scrollIntoViewIfNeeded();
        if (width === 320) await focus.getByRole('button', { name: 'Back to heading' }).waitFor();
        await shot('decision');
        if (pair && width === 390) {
          const options = focus.getByLabel('Plan options');
          await options.tap();
          await focus.getByText('Refresh context').waitFor();
          await page.keyboard.press('Escape');
          await options.and(page.locator(':focus')).waitFor();
          await options.tap();
          await heading.tap();
          assert.equal(await focus.getByText('Refresh context').isVisible(), false);
          await focus.getByLabel('Change Project or Area').first().tap();
          await focus.getByRole('dialog').getByRole('combobox').waitFor();
          await shot('change');
          await page.keyboard.press('Escape');
          await focus.getByRole('button', { name: 'Edit step 1' }).tap();
          await shot('edit');
          await page.keyboard.press('Escape');
          await focus.getByRole('button', { name: 'Remove step 2' }).tap();
          await focus.getByRole('button', { name: 'Undo remove' }).tap();
          await focus.getByText(layoutSteps[1], { exact: true }).waitFor();
        }
        await activate(focus.getByText('Why?', { exact: true }));
        await focus.getByText('Screening details', { exact: true }).waitFor();
        await shot('why');
        await activate(focus.getByRole('button', { name: 'Read 2 emails' }));
        await deck.getByRole('heading', { name: '2 emails', exact: true }).waitFor();
        await deck.locator('.topic-snippet').last().waitFor();
        await deck.getByText(/Synthetic venue detail 1/).waitFor();
        await shot('emails');
        const relay = deck.locator('button[data-email=Mrelay]');
        await relay.focus();
        await page.keyboard.press('k');
        await deck.locator('button[data-email=Mvenue]:focus').waitFor();
        await page.keyboard.press('j');
        await relay.and(page.locator(':focus')).waitFor();
        await activate(relay);
        await deck.getByText('Venue layout.pdf').waitFor();
        await shot('read');
        await page.keyboard.press('k');
        await deck.getByText('Can you confirm 14 March?', { exact: true }).waitFor();
        await page.keyboard.press('j');
        await deck.getByText('Venue layout.pdf').waitFor();
        if (width === 320) await activate(deck.getByRole('button', { name: 'Emails', exact: true }));
        await activate(deck.getByRole('button', { name: 'Back to Plan' }));
        await focus.getByRole('button', { name: 'Read 2 emails' }).and(page.locator(':focus')).waitFor();
        await focus.getByText('Screening details', { exact: true }).waitFor();
        await shot('returned');
        await activate(focus.getByText('Why?', { exact: true }));
        await focus.getByText('Screening details', { exact: true }).waitFor({ state: 'hidden' });
        await activate(focus.getByRole('button', { name: 'Topics', exact: true }));
      }
      if (pair) {
        // Keep the real page and RPC reads. Inject concurrent changes into its next board poll.
        await page.setViewportSize({ width: 390, height: 844 });
        await deck.locator('button[data-conversation=Tvenue]').tap();
        const focus = deck.locator('.topic-focus');
        const options = focus.getByLabel('Plan options');
        await options.press('Enter');
        const session = await board();
        const row = session.conversations.find(item => item.conversationId === 'Tvenue');
        const respond = route => route.fulfill({ json: { ok: true, result: { revision: 10000, session } } });
        await page.route('**/rpc/deckRefresh', respond, { times: 1 });
        await focus.getByRole('button', { name: 'Refresh context' }).press('Enter');
        await options.and(page.locator(':focus-visible')).waitFor();
        const picker = focus.locator('.topic-association');
        await picker.press('Enter');
        const dialog = focus.getByRole('dialog');
        await dialog.getByRole('button', { name: 'Remove', exact: true }).press('Enter');
        await dialog.getByText('Remove Association', { exact: true }).waitFor();
        await page.route('**/rpc/deckRead', respond);
        row.topics[0].revision = randomUUID();
        await dialog.getByText(/topic changed/).waitFor({ timeout: 15000 });
        assert.equal(await dialog.getByText('Remove Association', { exact: true }).count(), 0);
        await page.keyboard.press('Escape');
        await picker.and(page.locator(':focus')).waitFor();
        await picker.press('Enter');
        await dialog.getByRole('combobox').waitFor();
        row.topics[0].revision = randomUUID();
        await dialog.getByText(/topic changed/).waitFor({ timeout: 15000 });
        assert.equal(await dialog.getByText('Save Association').count(), 0);
        await page.keyboard.press('Escape');
        await focus.getByText('Why?', { exact: true }).press('Enter');
        await focus.getByText('Correct Topics', { exact: true }).first().press('Enter');
        await focus.getByText('Save Topics').waitFor();
        row.topicMemberships[0].revision = randomUUID();
        await focus.getByText(/grouping changed/).waitFor({ timeout: 15000 });
        assert.equal(await focus.getByText('Save Topics').count(), 0);
        await focus.getByRole('button', { name: 'Read 2 emails' }).press('Enter');
        await deck.locator('.topic-snippet').first().waitFor();
        row.freshness = 'unverified';
        await deck.getByText('Return to plan to check again').waitFor({ timeout: 15000 });
        assert.equal(await deck.locator('.topic-snippet').count(), 0);
        assert.doesNotMatch(await deck.innerText(), /Archive from|Stays in/);
        await page.unroute('**/rpc/deckRead');
        await page.reload();
        await deck.getByRole('button', { name: 'Back to Plan' }).click();
        await focus.getByRole('button', { name: 'Topics', exact: true }).click();
      }
      await page.setViewportSize({ width: 320, height: 568 });
      await deck.getByRole('button', { name: new RegExp(renewalTitle) }).click();
      await deck.getByRole('button', { name: 'Later', exact: true }).click();
      await deck.getByRole('heading', { name: layoutHeading }).waitFor();
      await deck.getByRole('button', { name: /^Approve (plan|& archive \d+)$/ }).click();
      await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tvenue')?.status === 'done',
        'The layout Plan did not finish');
      assert.equal((await board()).reviewProgress.approved, 1);
      const previousEffects = (await readFile(effects, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.ok(previousEffects.includes('archive-related'));
      assert.ok(!previousEffects.includes('archive'));
      const mailboxes = await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckMailboxes', '--json').then(JSON.parse);
      const count = (mailboxes.result ?? mailboxes).mailboxes[0];
      assert.equal(count.total, 1);
      await deck.getByText('1 left for later').waitFor();
      await deck.getByText('1 of 2 plans approved').waitFor();
      await page.screenshot({ path: join(artifacts, 'later-320.png') });
      await deck.getByRole('button', { name: 'Resume Plan' }).click();
      await deck.getByRole('heading', { name: renewalHeading }).waitFor();
      await deck.getByRole('list', { name: 'Emails to archive' }).getByRole('link', { name: subject }).waitFor();
      const draftBox = await deck.locator('.deck-todos').getByText(renewalStep).boundingBox();
      const archiveBox = await deck.getByRole('list', { name: 'Emails to archive' }).boundingBox();
      assert.ok(draftBox && archiveBox && draftBox.y + draftBox.height <= archiveBox.y);
      const lastApproval = deck.getByRole('button', { name: 'Approve & archive 1' });
      await deck.getByText('Checking for changes in Fastmail…').waitFor({ state: 'detached' });
      await lastApproval.scrollIntoViewIfNeeded();
      await deck.getByRole('button', { name: 'Back to heading' }).waitFor();
      assert.ok(await lastApproval.evaluate(button => button.getBoundingClientRect().bottom <=
        button.closest('.topic-plan-scroll').getBoundingClientRect().bottom + 1));
      await page.screenshot({ path: join(artifacts, 'last-plan-320.png') });
      await deck.getByRole('button', { name: /^Approve (plan|& archive \d+)$/ }).click();
      await waitFor(async () => (await board()).conversations.some(row => row.heading === renewalHeading && row.status === 'done'),
        'The renewal Plan did not finish');
      const applied = (await readFile(effects, 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(applied.filter(stage => stage === 'archive').length, 1);
      assert.equal(applied.filter(stage => stage === 'archive-related').length, 1);
      await renderedDone();
      await waitFor(async () => (await board()).observations.length > 1, 'Expected a second real Mailbox observation', 95_000);
      await deck.locator('.topic-trend-mini').waitFor();
      await page.screenshot({ path: join(artifacts, 'spark-320.png') });
      await deck.locator('.topic-flow-toggle').click();
      await deck.getByRole('img', { name: /Observed Mailbox email counts/ }).waitFor();
      await page.screenshot({ path: join(artifacts, 'trend-320.png') });
      await page.setViewportSize({ width: 1280, height: 920 });
      await page.screenshot({ path: join(artifacts, 'trend-1280.png') });
      assert.deepEqual(errors, []);
      console.log('Rendered Topics, shared-email approval and automatic archive passed. Screenshots: ' + artifacts);
      return;
    }
    const approve = modal.getByRole('button', { name: /^Approve (plan|& archive \d+)$/ });
    async function checkConversationUpdate() {
      // The conversation is prepared again and still needs approval.
      await openCard(repliedSubject);
      await writeFile(replied, '');
      await approve.click();
      const update = { owner: 'You replied', uncertain: 'This conversation changed', incoming: 'New email from Sam Example' }[updateKind];
      const notice = update + '.';
      await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tupdate').notice === notice,
        'The replied conversation was not sent back to preparation');
      if (await modal.isVisible()) await modal.getByRole('button', { name: 'Topics', exact: true }).click();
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
        const changed = 'This email changed. BB is updating the plan.';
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
        await modal.getByRole('button', { name: 'Read 2 emails' }).press('Enter');
        await deck.locator('button[data-email=Mvenue] .topic-snippet').waitFor();
        await writeFile(labelled, '');
        await deck.locator('button[data-email=Mvenue]').click();
        await deck.getByText(changed, { exact: true }).waitFor();
        assert.equal(await deck.getByRole('button', { name: 'Retry' }).count(), 0);
        await screenshot('current-read-changed');
        await deck.getByRole('button', { name: 'Emails', exact: true }).click();
        await deck.getByRole('button', { name: 'Back to Plan' }).click();
        await notice(changed).waitFor();
        assert.equal(await approve.count(), 0, 'a changed Topic offers no Approval');
        assert.equal(await modal.getByRole('button', { name: /Read .* emails?/ }).count(), 0);
        assert.equal(await modal.locator('.topic-archive').count(), 0);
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
        const backToTopics = modal.getByRole('button', { name: 'Topics', exact: true });
        await backToTopics.focus();
        await backToTopics.and(page.locator(':focus')).waitFor();
        assert.equal(await modal.locator('.topic-archive').count(), 0);
        await screenshot('current-moved');
        assert.deepEqual((await readFile(effects, 'utf8').catch(() => '')).trim().split('\n')
          .filter(line => line && !line.includes('standing-')), [], 'nothing in the Topic was archived or carried out');
        await backToTopics.press('Enter');
        await deck.getByRole('button', { name: 'Done', exact: true }).click();
        await panel.getByRole('list', { name: 'Done' }).getByText('Already moved out of Screener.', { exact: true }).waitFor();
        await deck.getByRole('button', { name: 'Topics', exact: true }).click();

        // Fastmail cannot be reached when the owner opens the newsletter card.
        await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tnews')?.status === 'ready',
          'The newsletter plan was not prepared');
        await writeFile(offline, '');
        await openCard(otherSubject);
        await notice('Couldn’t check this email in Fastmail. It may have changed since the Plan was prepared.').waitFor();
        assert.equal(await approve.count(), 0);
        await screenshot('current-unverified');
        await rm(offline);
        await modal.getByRole('button', { name: 'Check again' }).press('Enter');
        await modal.getByRole('heading', { name: otherSubject }).and(page.locator(':focus-visible')).waitFor();
        await approve.waitFor();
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
        assert.equal(await chat.getByRole('button', { name: 'Back to Inbox Zero' }).count(), 0);
        const back = chat.getByRole('button', { name: 'Back to Inbox Zero' });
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
        await returned.getByText('Checking for changes in Fastmail…').waitFor({ state: 'detached' });
        assert.equal(await returned.getByRole('button', { name: /^Approve (plan|& archive \d+)$/ }).getAttribute('aria-disabled'), 'false');
        await chat.waitForURL(url => url.pathname.includes('/' + session.id + '/'));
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
          } else await chat.getByRole('alert').filter({ hasText: 'This plan is no longer available. Choose another Plan.' }).waitFor();
          await chat.waitForURL(url => url.pathname.endsWith('/' + session.id));
          const boardView = chat.locator('.deck');
          assert.equal(await boardView.getByRole('dialog').count(), 0);
          assert.equal(await boardView.getByRole('button', { name: /^Approve (plan|& archive \d+)$/ }).count(), 0);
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
    throw new Error('Use --topics, --current, --updates, --thread-return, --mailboxes, --history, --unsubscribe or --learn.');
  } catch (error) {
    if (process.env.BB_REVIEW_DEBUG) {
      for (const page of browser?.contexts().flatMap(context => context.pages()) ?? []) {
        await page.screenshot({ path: join(artifacts, 'failure.png'), timeout: 5000 }).catch(() => {});
        console.log('PAGE', page.url(), (await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')).slice(-1600));
      }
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
