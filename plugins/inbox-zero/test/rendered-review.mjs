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
import { venue } from './plan-fixture.mjs';

const script = fileURLToPath(import.meta.url);
const pkg = fileURLToPath(new URL('../', import.meta.url));
const accountId = 'u12345678';
const subject = 'Spring workshop venue';
const relatedSubject = 'Venue confirmation from the workshop coordinator';
const otherSubject = 'March venue newsletter';
const layoutHeading = 'Lantern Hall now closes at 8 pm';
const pair = process.argv.includes('--pair');
const shortlistProof = process.argv.includes('--shortlist');
const associationProof = shortlistProof || process.argv.includes('--association');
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
const layoutSteps = ['Add a reminder to lock up before 8 pm.'];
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

async function ready(bridge, input) {
  const result = await json(bridge, 'inbox_review_plan_ready', input);
  if (process.argv.includes('--legacy') && !result.checklist) return;
  await tool(bridge, 'todo_write', { todos: result.checklist });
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
        const display = /^Checklist \(data\): (.+)$/m.exec(prompt);
        if (display) {
          await tool(bridge, 'todo_write', { todos: JSON.parse(display[1]) });
          text = 'Checklist updated.';
        } else if (shortlistProof && prompt.includes('Select the onboarding project')) {
          const { session } = await json(bridge, 'inbox_review_read', { conversationId: 'Tvenue' });
          const [topic] = session.conversations.find(row => row.conversationId === 'Tvenue').topics;
          const target = (await json(bridge, 'inbox_review_associations', { sessionId: session.id })).find(row => row.title === lanternProject);
          const { kind, source, id } = target;
          await json(bridge, 'inbox_review_change_association', { sessionId: session.id, topicId: topic.id,
            revision: topic.revision, target: { kind, source, id } });
          text = 'Selected onboarding.';
        } else if (prompt.includes('already set the reminder')) {
          const { session } = await json(bridge, 'inbox_review_read', { conversationId: 'Tvenue' });
          const plan = session.conversations.find(row => row.conversationId === 'Tvenue').card.plan;
          const edited = await json(bridge, 'inbox_review_revise_plan', { sessionId: session.id, conversationId: 'Tvenue',
            fingerprint: plan.fingerprints.archive, change: { action: 'remove', index: 0 } });
          await tool(bridge, 'todo_write', { todos: edited.checklist });
          text = 'Only the archive remains.';
        } else if (screening) {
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
            await ready(bridge, { brief: original.text, ...(archiveOnly && { lesson: figmaLesson }), ...(refreshId && { refreshId }) });
            write({ method: 'session/update', params: { sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: original.text } } } });
            write({ id, result: { stopReason: 'end_turn' } });
            continue;
          }
          if (process.argv.includes('--topics')) {
            await waitForFile(argument('--prepare'));
            const independent = discovery?.assigned?.title === renewalTitle;
            const topic = { title: independent ? renewalTitle : associationProof ? induction : subject,
              heading: independent ? renewalHeading : layoutHeading,
              reason: 'Dana confirmed the room and asked separately about membership renewal.',
              evidenceIds: ['Mvenue', 'Mprevious'],
              screening: { handling: 'Review the room confirmation.', routing: 'Keep the current routing.',
                responsible: 'The owner confirms the venue.', remaining: independent ? renewalStep : layoutStep } };
            await json(bridge, 'inbox_review_search', { filter: { text: 'venue' } });
            for (const emailId of [...new Set([...emailIds, 'Mvenue', 'Mprevious', ...(independent ? [] : ['Mrelay'])])])
              await json(bridge, 'inbox_review_original', { emailId });
            if (associationProof && !independent) {
              assert.match((await json(bridge, 'inbox_review_original', { emailId: 'Mvenue' })).text, /Lantern Arts.*onboarding/);
              const inventory = await json(bridge, 'inbox_review_match_candidates', {});
              assert.equal(inventory.state, 'available');
              const [area] = inventory.candidates;
              assert.equal(area.kind, 'area');
              const { kind, source, id, status } = inventory.candidates.find(row =>
                row.areaIds?.includes(area.id) && row.title === lanternProject);
              assert.equal(status, 'done');
              if (shortlistProof) {
                assert.deepEqual(inventory.savedCorrespondence.map(row => row.target.id), ['project-fixture', 'launch']);
                const ref = ({ kind, source, id }) => ({ kind, source, id });
                topic.topicMatch = { state: 'ambiguous', inventoryRevision: inventory.inventoryRevision,
                  applicableAreaIds: [area.id], evidenceIds: ['Mvenue'], alternatives: [
                    { target: { kind, source, id }, reason: 'The studio key is part of onboarding.' },
                    { target: ref(inventory.savedCorrespondence[1].target), reason: 'The workshop launch also depends on room access.' },
                  ] };
              } else topic.topicMatch = { state: 'matched', inventoryRevision: inventory.inventoryRevision,
                target: { kind, source, id }, applicableAreaIds: [area.id], evidenceIds: ['Mvenue'] };
            }
            const group = await json(bridge, 'inbox_review_select_group', {
              conversationIds: independent ? [] : ['Trelay'], topic,
              ...(!independent && { independent: [{ ...topic, topicMatch: undefined, title: renewalTitle, heading: renewalHeading,
                conversationIds: ['Tvenue'], screening: { ...topic.screening, remaining: renewalStep } }] }),
            });
            if (shortlistProof) {
              const { session } = await json(bridge, 'inbox_review_read', {});
              const [saved] = group.discovery.topics;
              const { shortlist } = await json(bridge, 'inbox_review_shortlist',
                { sessionId: session.id, topicId: saved.id, revision: saved.revision });
              assert.deepEqual(shortlist.map(row => row.reason), independent ? [] : topic.topicMatch.alternatives.map(row => row.reason));
            }
            for (const member of group.covered) for (const emailId of member.emailIds)
              await json(bridge, 'inbox_review_original', { emailId });
            await tool(bridge, 'todo_write', { todos: list(independent ? [renewalStep] : layoutSteps) });
            const recommendation = independent ? 'Dana asked whether to renew the venue membership.' :
              layoutHeading + '. I suggest a reminder so you have time to lock up.';
            await ready(bridge, { brief: independent ?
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
          await ready(bridge, {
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
            await tool(bridge, 'todo_write', { todos: [...list(plan.steps, plan.steps.map(() => 'completed')), ...(plan.archiveTodo ? [plan.archiveTodo] : [])] });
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
  const at = Date.now();
  const row = (id, folder, counts, total, folderTotal = total) => ({ id, folder, counts, total, enabled: true, discovery: 'verified',
    activity: ['screening', 'preparing', 'applying'].filter(stage => counts[stage]),
    stageEmails: { screening: 0, later: 0, attention: 0, ...counts },
    reviewCounts: { screening: 0, later: 0, attention: 0, ...counts, applying: counts.applying ? 1 : 0 },
    folderCount: { at, total: folderTotal }, mailbox: { accountId, mailboxId: folder.toLowerCase() } });
  const counts = { up_next: 0, preparing: 0, now: 1, applying: 0 };
  const receiptRow = row(receiptsId, 'Receipts', { ...counts, up_next: 1, preparing: 1, applying: 1 }, 4);
  let inbox = row(inboxId, 'Inbox', counts, 1, 4);
  await page.route(rpc, route => route.fulfill({ json: { ok: true, result: {
    selected: inbox.id, mailboxes: [inbox, receiptRow],
  } } }));
  const headline = page.getByRole('button', { name: /^Inbox, .* in review\. Show all stage counts$/ });
  const meter = page.getByRole('group', { name: 'Inbox stage counts' });
  const ready = meter.locator('[data-stage="now"]');
  const disclosed = page.locator('#deck-counts-' + inboxId).getByRole('listitem');
  const folder = page.locator('.deck-folder-reading').first();
  const work = page.locator('.deck-work').first();
  const fits = async () => assert.ok(await page.locator('.deck').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  async function checkStatus(label, count) {
    await work.getByText(label, { exact: true }).waitFor();
    await folder.getByText(count, { exact: true }).waitFor();
    await folder.getByText(/Checked .*PCT/).waitFor();
    await fits();
  }
  async function checkHeadline(label, readyCount, width) {
    await page.getByRole('button', { name: `Inbox, ${label}. Show all stage counts`, exact: true }).waitFor();
    assert.equal(await headline.innerText(), label);
    if (readyCount) {
      await meter.getByRole('button', { name: new RegExp(`^Ready to review, ${readyCount} emails?$`) }).waitFor();
      assert.equal(await ready.evaluate(node => node.style.width), width);
    } else await ready.waitFor({ state: 'detached' });
    assert.equal(await disclosed.filter({ hasText: /^Done/ }).count(), 0);
  }

  await checkHeadline('1 email in review', 1, '25%');
  await checkStatus('1 Plan ready to review', '4 emails in folder');
  await page.getByRole('button', { name: 'Inbox', exact: true }).focus();
  await page.keyboard.press('Tab');
  await headline.and(page.locator(':focus-visible')).waitFor();
  await page.keyboard.press('Enter');
  await disclosed.filter({ hasText: /^Ready to review/ }).getByText('1', { exact: true }).waitFor();
  await page.screenshot({ path: join(artifacts, 'mailboxes-remaining-desktop.png') });

  const empty = { ...counts, now: 0 };
  const applying = row(inboxId, 'Inbox', { ...empty, applying: 3 }, 3, 4);
  inbox = applying;
  await checkHeadline('3 emails in review', 0);
  await page.keyboard.press('Escape');
  assert.equal(await headline.getAttribute('aria-expanded'), 'false');
  await checkStatus('Applying 1 Plan to 3 emails', '4 emails in folder');
  await page.setViewportSize({ width: 390, height: 844 });
  await checkStatus('Applying 1 Plan to 3 emails', '4 emails in folder');
  await page.screenshot({ path: join(artifacts, 'mailboxes-applying-narrow.png') });
  const idle = row(inboxId, 'Inbox', empty, 0, 1);
  inbox = idle;
  await checkHeadline('0 emails in review', 0);
  await checkStatus('Idle · No Plans ready', '1 email in folder');
  await page.screenshot({ path: join(artifacts, 'mailboxes-remaining-narrow.png') });
  inbox = { ...idle, discovery: 'retrying' };
  await checkStatus('Folder check failed. Retrying…', '1 email in folder');
  inbox = { ...idle, folderCount: null, discovery: 'loading', activity: ['discovering'] };
  await work.getByText('Checking folder…').waitFor();
  await page.getByText('Folder count unavailable').waitFor();

  inbox = applying;
  const board = route => route.fulfill({ json: { ok: true, result: { revision: 2, session: { ...inbox,
    attentionCount: inbox.reviewCounts.attention, cleanup: {}, conversations: [], current: null, doneCount: 0,
    observations: [{ at: at - 60_000, total: 7 }], emailCounts: inbox.counts,
    reviewProgress: { total: 1, approved: 1, completed: 0, newReady: 0 } } } } });
  for (const method of ['deckSelect', 'deckRead']) await page.route('**/api/v1/plugins/inbox-zero/rpc/' + method, board);
  await page.getByRole('button', { name: 'Inbox', exact: true }).press('Enter');
  await page.getByRole('heading', { name: 'Topics' }).waitFor();
  await checkStatus('Applying 1 Plan to 3 emails', '4 emails in folder');
  await page.getByText('Review batch · 1 of 1 approved').waitFor();
  await page.screenshot({ path: join(artifacts, 'topics-applying-narrow.png') });
  await page.locator('.topic-flow-toggle').press('Enter');
  await page.locator('.topic-trend').getByRole('button', { name: 'Mail flow', exact: true }).waitFor();
  await page.locator('.topic-flow-toggle').press('Enter');
  inbox = row(inboxId, 'Inbox', { ...empty, attention: 1 }, 1);
  await checkStatus('Needs you · 1', '1 email in folder');
  inbox = { ...idle, discovery: 'retrying' };
  await checkStatus('Folder check failed. Retrying…', '1 email in folder');
  await page.screenshot({ path: join(artifacts, 'topics-retrying-narrow.png') });
  await page.route('**/api/v1/plugins/inbox-zero/rpc/deckDone', route =>
    route.fulfill({ json: { ok: true, result: { entries: [] } } }));
  const tabs = page.getByRole('group', { name: 'Mailbox views' });
  for (const name of ['Activity', 'Done', 'Topics']) {
    await tabs.getByRole('button', { name, exact: true }).press('Enter');
    await page.getByRole('heading', { name, exact: true }).waitFor();
    await page.getByText('Folder check failed. Retrying…', { exact: true }).waitFor();
    await fits();
  }
  inbox = idle;
  await checkStatus('Idle · No Plans ready', '1 email in folder');
  await page.setViewportSize({ width: 1280, height: 960 });
  await checkStatus('Idle · No Plans ready', '1 email in folder');
  await page.screenshot({ path: join(artifacts, 'topics-idle-desktop.png') });
  inbox = row(inboxId, 'Inbox', empty, 0);
  await checkStatus('Idle · No Plans ready', '0 emails in folder');
}

async function renderedReview() {
  const { chromium } = createRequire(import.meta.url)('playwright');
  const bb = process.env.BB_REVIEW_APP_ROOT;
  const chrome = process.env.BB_REVIEW_CHROME;
  const checklist = process.env.BB_REVIEW_CHECKLIST_ROOT;
  const updateKind = process.env.BB_REVIEW_UPDATE ?? 'incoming';
  assert.ok(['incoming', 'owner', 'uncertain'].includes(updateKind));
  const topicsOnly = process.argv.includes('--thread-return') || associationProof || pair || process.argv.includes('--topics') || process.argv.includes('--chat-proof') || process.argv.length === 2;
  const previous = topicsOnly && process.env.BB_REVIEW_OLD_INBOX_ZERO;
  const historyOnly = process.argv.includes('--history');
  const mailboxesOnly = process.argv.includes('--mailboxes');
  const updatesOnly = process.argv.includes('--updates');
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
  const scanCounts = join(root, 'screener-scans.jsonl');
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
  // The hosted toolchain's Node can differ from /usr/bin/node.
  await symlink(process.execPath, join(bin, 'node'));
  const env = { PATH: bin + ':/usr/bin:/bin', HOME: home, NODE_ENV: 'production', BB_DATA_DIR: join(root, 'data'),
    ...(process.env.npm_config_cache ? { npm_config_cache: process.env.npm_config_cache } : {}), BB_SERVER_PORT: String(port),
    BB_SERVER_BIND_HOST: '127.0.0.1', BB_SERVER_URL: base, BB_HOST_DAEMON_PORT: String(port + 1) };
  const cli = async (...args) => {
    try {
      return (await promisify(execFile)(process.execPath, [join(bb, 'host-daemon/dist/bb'), ...args],
        { cwd: root, env, timeout: 120000 })).stdout;
    } catch (error) {
      // Preserve the call site without including the command, input or output in Actions.
      if (process.env.GITHUB_ACTIONS === 'true') throw new Error('Disposable BB CLI failed');
      throw error;
    }
  };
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
  { emailId: 'Mvenue', conversationId: 'Tvenue', subject: ${JSON.stringify(subject)}, text: ${JSON.stringify(associationProof ? inductionText : layoutHeading)} },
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
  inboxZeroReviewPage: async ({ mailboxId, before }) => {
    const eligible = mailboxId === 'empty' ? [] : rows.filter(row => !gone(row.emailId) &&
      (!${learning} || row.emailId === 'Mlearn' || existsSync(${JSON.stringify(requeued)})) &&
      (!${updatesOnly} || row.emailId === 'Mupdate') &&
      (!${topicsOnly} || ['Mvenue', 'Mrelay', 'M-archive', 'M-trash'].includes(row.emailId)) &&
      (row.emailId === 'Mmodel') === (mailboxId === 'model-check'));
    // Record the exact single-page inventory used to verify the saved count after reload.
    if (${Boolean(previous)} && mailboxId === 'screener')
      await appendFile(${JSON.stringify(scanCounts)}, JSON.stringify({ at: Date.parse(before), total: eligible.length }) + '\\n');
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
const methods = ['browseInventory', 'inventoryRevision', 'readCorrespondence'];
export default bb => bb.rpc.register(Object.fromEntries(methods.map(method => [method, { input: z.unknown(), output: z.unknown() }])), {
  inventoryRevision: () => 'b588cf30-6bbe-4da1-b20e-3785b7191a67:1',
  browseInventory: () => ({ projects: { source: { id: 'synthetic' }, projects: [{ id: 'project-fixture', title: ${JSON.stringify(associationProof ? lanternProject : subject)}, status: 'done', areaIds: ['area-fixture'] },
    ...${JSON.stringify(shortlistProof ? [{ id: 'launch', title: 'Launch the workshop', areaIds: ['area-fixture'] }] : [])}], complete: true },
    areas: { source: { id: 'synthetic' }, areas: [{ id: 'area-fixture', title: 'Workshops' }], complete: true } }),
  readCorrespondence: () => ({ active: { links: ${JSON.stringify(shortlistProof ? [{ url: 'https://app.fastmail.com/mail/Archive/Tvenue.Molder?u=12345678' }] : [])} }, archived: { links: [] }, snoozed: { links: [] } }),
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
    const inboxZero = join(root, 'inbox-zero');
    async function copySource(source) {
      const sources = (await readdir(source)).filter(path => /\.(?:tsx?|css)$/.test(path));
      for (const path of [...sources, 'package.json', 'package-lock.json', 'skills', 'components', 'lib'])
        await cp(join(source, path), join(inboxZero, path), { recursive: true });
    }
    if (!unsubscribeOnly) {
      await mkdir(inboxZero);
      await copySource(previous || pkg);
      await symlink(join(pkg, 'node_modules'), join(inboxZero, 'node_modules'));
      await cli('plugin', 'install', inboxZero, '--yes', '--json');
      if (useChecklist && !updatesOnly && !chatProof) for (const [setting, value] of Object.entries({ vault: 'synthetic', rulesPath: 'Rules', logPath: 'Journal' }))
        await cli('plugin', 'config', 'inbox-zero', 'set', setting, value);
    }
    await cli('plugin', 'config', 'provider-acp', 'set', 'customAgents', JSON.stringify([{
      id: 'inbox-review', displayName: 'Synthetic review', command: process.execPath,
      args: [script, '--agent', '--prepare', prepare, '--drift', drift, '--needs-owner', needsOwner, '--requeued', requeued,
        ...(previous ? ['--legacy'] : []), ...(updatesOnly ? ['--updates'] : []), ...(currentOnly ? ['--current'] : []), ...(topicsOnly ? ['--topics'] : []), ...(pair ? ['--pair'] : []), ...(associationProof ? ['--association'] : []), ...(shortlistProof ? ['--shortlist'] : []),
        ...(learning ? ['--learn', '--learn-trace', learnTrace] : [])],
    }]));
    await cli('settings', 'general', 'defaultProviderId', 'acp-inbox-review');
    await cli('settings', 'general', 'onboardingCompletedAt', new Date().toISOString());
    if (useChecklist) await cli('thread-list', 'prefs', 'set', 'showRowMetadata', 'true', '--json');
    browser = await chromium.launch({ headless: true, executablePath: chrome, args: ['--no-sandbox'] });
    const page = await browser.newPage({ hasTouch: pair || learning, viewport: { width: 1280, height: 960 } });
    page.setDefaultTimeout(process.env.BB_REVIEW_DEBUG ? 18000 : 120000);
    const errors = [];
    page.on('pageerror', error => {
      errors.push(error.message);
      if (process.env.BB_REVIEW_DEBUG) console.error(error);
    });
    if (mailboxesOnly) {
      await renderedMailboxes({ page, base, artifacts });
      assert.deepEqual(errors, []);
      console.log('Rendered Mailboxes and Topics status passed. Screenshots: ' + artifacts);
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
    const decision = page.locator('.deck-decision');
    const backToTopics = page.locator('.deck-thread-return').getByRole('button', { name: /Back to Topics/ });
    const openCard = async name => {
      await panel.waitFor();
      const row = (await board()).conversations.find(item => item.subject === name && item.lane === 'now');
      assert.ok(row, 'The requested Plan is ready');
      await panel.locator(`button[data-conversation="${row.conversationId}"]`).click();
      await page.waitForURL(url => url.href.includes(row.threadId));
      await backToTopics.waitFor();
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
      assert.ok(await (await deck.isVisible() ? deck : page.locator('.deck-thread-return')).evaluate(node => node.scrollWidth <= node.clientWidth + 1), name + ' overflows narrow board');
      await page.setViewportSize({ width: 1280, height: 960 });
    };
    const board = async () => {
      const result = JSON.parse(await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckRead', '--json'));
      return (result.result ?? result).session;
    };
    const reviewPage = base + '/plugins/inbox-zero/inbox-zero';
    // Activity links recent Plan results. Done also lists standing rules and can reopen a BB Thread.
    async function renderedDone() {
      await writeFile(doneInput, JSON.stringify({ sessionId: (await board()).id }));
      const header = deck.locator('.topic-views');
      await header.getByRole('button', { name: /^Activity/ }).click();
      await panel.getByRole('heading', { name: 'Activity', exact: true }).waitFor();
      const recent = panel.getByRole('region', { name: 'Recent results' });
      await recent.getByRole('link', { name: renewalHeading, exact: true }).waitFor();
      await recent.getByRole('link', { name: layoutHeading, exact: true }).waitFor();
      await recent.getByText('Archived the email.', { exact: true }).first().waitFor();
      assert.equal(await recent.getByText('Archived by Workshop digests.', { exact: true }).count(), 0);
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
        const plans = entries.filter(entry => entry.kind === 'plan');
        return plans.length === 2 && plans.every(entry => entry.thread === 'archived');
      }, 'Done BB Threads were not archived once idle');
      await list.getByText('BB Thread archived').first().waitFor();
      await deck.evaluate(node => node.scrollTo(0, 0));
      await screenshot('done');
      const search = panel.getByRole('searchbox', { name: 'Search Done' });
      await search.fill('renewal');
      await panel.getByText(/^1 match$/).waitFor();
      await list.locator('.deck-row-title').getByText(renewalTitle, { exact: true }).waitFor();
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
      // Return via the mailbox picker. A direct board URL can open a completed result.
      await page.goto(reviewPage);
      await openMailbox('Screener');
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
      const advance = decision.getByRole('button', { name: 'Approve & archive 1' });
      const box = decision.getByRole('checkbox');
      await openCard(learningMail[0].subject);
      await advance.and(page.locator(':enabled')).waitFor();
      assert.equal(await box.count(), 0);
      await screenshot('learning-off', advance);
      await cli('thread', 'tell', parentThreadId, 'Enable synthetic Mailbox coaching', '--json');
      await waitFor(async () => (await board()).learningAvailable, 'Mailbox coaching was not enabled');
      const suggest = decision.getByRole('button', { name: 'Suggest lesson' });
      await suggest.press('Enter');
      await decision.getByText(broadLesson, { exact: false }).waitFor();
      await screenshot('learning-enabled', box);
      await box.press('Space');
      assert.equal(await box.isChecked(), true);
      const topic = await ready('Tlearn');
      await cli('thread', 'tell', topic.threadId, 'Just this once', '--json');
      await suggest.waitFor();
      assert.equal(await box.count(), 0);
      assert.equal(await readFile(effects, 'utf8').catch(() => ''), '');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await suggest.tap();
      await decision.getByText(broadLesson, { exact: false }).waitFor();
      await box.tap();
      await cli('thread', 'tell', topic.threadId, 'Only Figma', '--json');
      await decision.getByText(figmaLesson, { exact: false }).waitFor();
      assert.equal(await box.isChecked(), false);
      await box.tap();
      await screenshot('learning-checked-dark', advance);
      const submitted = page.waitForRequest('**/api/v1/plugins/inbox-zero/rpc/deckApprove');
      await decision.getByRole('button', { name: 'Approve & archive 1 & remember' }).click();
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
      await panel.waitFor();
      await openCard(learningMail[1].subject);
      await box.waitFor();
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
      await deck.locator('.deck-work').getByText(/Preparing|Screening|Checking|Queued/)
        .or(deck.getByRole('heading', { name: 'No Plans ready' })).first().waitFor();
      await screenshot('preparing');
      await writeFile(prepare, '');
      await waitFor(async () => {
        const rows = (await board()).conversations;
        const stopped = rows.find(row => row.status === 'blocked');
        assert.ok(!stopped, 'Synthetic preparation blocked for ' + stopped?.conversationId + ' · ' + stopped?.detail);
        return [layoutHeading, renewalHeading].every(heading => rows.some(row => row.heading === heading && row.status === 'ready'));
      }, 'The two independent venue Plans did not get ready');
      assert.equal((await board()).conversations.find(row => row.heading === layoutHeading).emailCount, 2);
      const session = await board();
      const row = session.conversations.find(row => row.conversationId === 'Tvenue');
      const next = session.conversations.find(row => row.heading === renewalHeading);
      const savedStep = previous ? 'Add a 7:50 pm reminder to lock up.' : layoutStep;
      if (previous) {
        const edit = join(root, 'edit.json');
        await writeFile(edit, JSON.stringify({ sessionId: session.id, conversationId: row.conversationId,
          fingerprint: row.card.plan.fingerprints.archive, change: { action: 'edit', index: 0, text: savedStep } }));
        await cli('plugin', 'rpc', 'call', 'inbox-zero', 'deckRevisePlan', '--input-file', edit, '--json');
        await copySource(pkg);
        await cli('plugin', 'build', inboxZero);
        await cli('plugin', 'reload', 'inbox-zero', '--json');
        await page.goto(reviewPage + '/' + session.id);
        const upgraded = await board();
        const beforeCount = session.folderCount ?? session.observations.at(-1);
        assert.deepEqual(upgraded.observations.slice(0, session.observations.length), session.observations);
        assert.ok(upgraded.folderCount.at >= beforeCount.at);
        const scans = (await readFile(scanCounts, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        const scan = scans.findLast(({ at }) => at === upgraded.folderCount.at);
        assert.ok(scan, 'The verified Folder count must identify a completed synthetic scan');
        assert.equal(upgraded.folderCount.total, scan.total, 'The verified Folder count must match that scan');
        assert.equal(upgraded.reviewCounts.now, 2);
        assert.equal(upgraded.stageEmails.now, 2);
        const restored = upgraded.conversations.find(item => item.threadId === row.threadId);
        assert.deepEqual(restored.held, row.held);
        assert.equal(restored.card.plan.todos[0].content, savedStep);
      }
      if (associationProof && !shortlistProof) assert.equal(row.topics[0].association.title, lanternProject);
      const header = page.locator('.deck-thread-return');
      const banner = page.locator('.deck-decision');
      const back = header.getByRole('button', { name: 'Back to Topics in Screener' });
      const approve = banner.getByRole('button', { name: 'Approve & archive 1' });
      const snapshot = async name => {
        for (const [width, height] of [[1280, 960], [390, 844]]) {
          await page.setViewportSize({ width, height });
          await back.focus();
          await page.keyboard.press('Tab');
          await header.getByRole('button', { name: /Read/ }).and(page.locator(':focus-visible')).waitFor();
          await page.screenshot({ path: join(artifacts, name + '-' + width + '.png') });
          for (const locator of [banner, header]) assert.ok(await locator.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
        }
      };
      await panel.locator('button[data-conversation=Tvenue]').press('Enter');
      await back.waitFor();
      assert.ok(page.url().includes(row.threadId));
      if (previous) {
        await banner.getByRole('button', { name: 'Restore saved Checklist' }).waitFor();
        assert.ok(await approve.isDisabled());
        await banner.getByRole('button', { name: 'Restore saved Checklist' }).click();
      }
      await approve.and(page.locator(':enabled')).waitFor();
      await page.getByText(savedStep, { exact: true }).first().waitFor();
      await banner.getByText(/Held for another Plan/).waitFor();
      await snapshot('native');
      await header.getByRole('button', { name: 'Read 2 emails' }).press('Enter');
      if (shortlistProof) {
        const picker = deck.getByRole('dialog', { name: 'Change Project or Area' });
        const trigger = deck.getByRole('button', { name: /Change Project or Area/ });
        const buttons = picker.locator('.topic-suggestions button');
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 844 });
          await trigger.press('Enter');
          await buttons.nth(1).waitFor();
          assert.match(await buttons.first().innerText(), /studio key/);
          assert.match(await buttons.nth(1).innerText(), /depends on room access/);
          assert.equal(await picker.locator('option').count(), 4);
          await buttons.first().and(page.locator(':focus-visible')).waitFor();
          await page.keyboard.press('Tab');
          await buttons.nth(1).and(page.locator(':focus-visible')).waitFor();
          assert.ok(await picker.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
          await page.screenshot({ path: join(artifacts, 'choices-' + width + '.png') });
          await page.keyboard.press('Escape');
          await trigger.and(page.locator(':focus')).waitFor();
        }
        await page.route('**/rpc/deckAssociationOptions', route => route.fulfill({
          json: { ok: true, result: { unavailable: true, choices: [], shortlist: [] } },
        }), { times: 1 });
        await trigger.press('Enter');
        await picker.getByText(/Couldn’t verify all GTD matches/).waitFor();
        assert.equal(await buttons.count(), 0);
        await page.screenshot({ path: join(artifacts, 'choices-unavailable.png') });
        await page.keyboard.press('Escape');
        await trigger.press('Enter');
        await buttons.nth(1).press('Enter');
        await trigger.filter({ hasText: 'Launch the workshop' }).waitFor();
        assert.deepEqual((await board()).conversations.find(item => item.threadId === row.threadId).card, row.card);
      }
      await deck.locator('button[data-email=Mvenue]').press('Enter');
      await deck.locator('.deck-email-body').waitFor();
      await deck.getByRole('button', { name: /Back to thread/ }).press('Enter');
      await back.waitFor();
      assert.ok(page.url().includes(row.threadId));
      await page.setViewportSize({ width: 1280, height: 960 });
      await back.press('Enter');
      await panel.waitFor();
      await page.locator('a[href$="/' + row.threadId + '"]').first().press('Enter');
      await approve.and(page.locator(':enabled')).waitFor();
      if (shortlistProof) {
        await cli('thread', 'tell', row.threadId, 'Select the onboarding project.', '--json');
        await page.getByText('Selected onboarding.', { exact: true }).first().waitFor();
        const saved = (await board()).conversations.find(item => item.threadId === row.threadId);
        assert.equal(saved.topics[0].association.title, lanternProject);
        assert.deepEqual(saved.card, row.card);
      }
      const revised = page.waitForResponse(async res => {
        if (!res.url().endsWith('/deckThreadReview')) return false;
        const result = (await res.json()).result;
        return result?.synced && result.row.card?.plan.todos.length === 0;
      });
      await cli('thread', 'tell', row.threadId, 'I already set the reminder.', '--json');
      await revised;
      await page.getByText('Only the archive remains.', { exact: true }).first().waitFor();
      await approve.and(page.locator(':enabled')).waitFor();
      await page.getByText(savedStep, { exact: true }).first().waitFor({ state: 'hidden' });
      await page.getByText('Archive the reviewed email', { exact: true }).first().waitFor();
      await snapshot('edited');
      // A missing response must not advance. A manual retry uses the same receipt key.
      const noReply = page.waitForRequest('**/rpc/deckApprove');
      await page.route('**/rpc/deckApprove', route => route.abort(), { times: 1 });
      await approve.press('Enter');
      await banner.getByRole('alert').waitFor();
      assert.ok(page.url().includes(row.threadId));
      const retry = page.waitForRequest('**/rpc/deckApprove');
      await approve.press('Enter');
      assert.deepEqual((await retry).postDataJSON(), (await noReply).postDataJSON());
      await page.waitForURL(url => url.href.includes(next.threadId));
      await header.getByRole('button', { name: 'Read email', exact: true }).waitFor();
      await banner.getByRole('button', { name: 'Later' }).press('Enter');
      await panel.waitFor();
      await waitFor(async () => (await board()).conversations.find(item => item.conversationId === row.conversationId)?.status === 'done',
        'Archive did not finish');
      const input = join(root, 'checklist.json');
      await writeFile(input, JSON.stringify({ threadId: row.threadId }));
      await waitFor(async () => {
        const result = JSON.parse(await cli('plugin', 'rpc', 'call', 'checklist', 'checklist_get', '--input-file', input, '--json'));
        const todos = (result.result ?? result).todos;
        return todos.length === 1 && todos[0].status === 'completed';
      }, 'Missing verified archive tick');
      assert.deepEqual((await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(name => !name.startsWith('standing-')), ['archive-related']);
      await panel.getByRole('button', { name: /Resume Plan/ }).press('Enter');
      await page.waitForURL(url => url.href.includes(next.threadId));
      await banner.getByRole('button', { name: 'Restore saved Checklist' }).click();
      await approve.and(page.locator(':enabled')).waitFor();
      // A delayed acceptance must not steal focus from another native thread.
      let release;
      const paused = new Promise(resolve => { release = resolve; });
      const sent = page.waitForRequest('**/rpc/deckApprove');
      await page.route('**/rpc/deckApprove', async route => {
        const response = await route.fetch();
        await paused;
        await route.fulfill({ response });
      }, { times: 1 });
      await approve.press('Enter');
      await sent;
      await back.press('Enter');
      await panel.waitFor();
      await deck.getByRole('link', { name: 'Mailbox thread' }).click();
      await page.waitForURL(url => url.href.includes(session.parentThreadId));
      release();
      await waitFor(async () => (await board()).conversations.find(item => item.conversationId === next.conversationId)?.status === 'done',
        'Released archive did not finish');
      assert.ok(page.url().includes(session.parentThreadId));
      assert.equal(await header.count(), 0);
      assert.equal(await banner.count(), 0);
      assert.deepEqual((await readFile(effects, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(name => !name.startsWith('standing-')), ['archive-related', 'archive']);
      if (!associationProof && !chatProof) {
        await page.goto(reviewPage);
        await openMailbox('Screener');
        await renderedDone();
      }
      assert.deepEqual(errors, []);
      console.log('Native review passed. Screenshots in ' + artifacts);
      return;
    }
    const approve = decision.getByRole('button', { name: /^Approve (plan|& archive \d+)$/ });
    const enabled = approve.and(page.locator(':enabled'));
    async function checkConversationUpdate() {
      await openCard(repliedSubject);
      await enabled.waitFor();
      const here = page.url();
      await writeFile(replied, '');
      await approve.press('Enter');
      await decision.getByRole('alert').waitFor();
      const update = { owner: 'You replied', uncertain: 'This conversation changed', incoming: 'New email from Sam Example' }[updateKind];
      await decision.getByRole('status').filter({ hasText: update + '.' }).waitFor();
      assert.equal(page.url(), here);
      assert.equal(await approve.count(), 0);
      await screenshot('requeued');
      await writeFile(requeued, '');
      await decision.getByRole('status').filter({ hasText: update + '. Review the updated plan.' }).waitFor();
      await enabled.waitFor();
      if (updateKind === 'owner') await page.getByText(refundStep, { exact: true }).first().waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      await decision.getByRole('button', { name: 'Later', exact: true }).focus();
      await page.keyboard.press('Tab');
      await approve.and(page.locator(':focus-visible')).waitFor();
      assert.equal(page.url(), here);
      assert.equal(await readFile(effects, 'utf8').catch(() => ''), '');
      await screenshot('requeued-now');
    }
    if (updatesOnly || currentOnly) {
      const modelInput = join(root, 'review-model.json');
      await waitFor(() => cli('provider', 'models', 'acp-inbox-review', '--json')
        .then(catalog => catalog.includes(JSON.stringify(chosenModel)), () => false), 'The synthetic review model is not available');
      await writeFile(modelInput, JSON.stringify({ providerId: 'acp-inbox-review', model: chosenModel, reasoningLevel: 'medium' }));
      await cli('plugin', 'rpc', 'call', 'inbox-zero', 'reviewModelSave', '--input-file', modelInput, '--json');
      await page.goto(reviewPage);
      if (currentOnly) {
        await writeFile(prepare, '');
        await addMailbox('screener');
        await waitFor(async () => (await board()).current === 'Tvenue', 'The venue plan was not prepared');
        await openCard(subject);
        await enabled.waitFor();
        await screenshot('current-open');
        await page.locator('.deck-thread-return').getByRole('button', { name: 'Read 2 emails' }).press('Enter');
        await deck.locator('button[data-email=Mvenue] .topic-snippet').waitFor();
        await writeFile(labelled, '');
        await deck.locator('button[data-email=Mvenue]').click();
        await deck.getByText('This email changed. BB is updating the plan.').first().waitFor();
        assert.equal(await deck.getByRole('button', { name: 'Retry' }).count(), 0);
        await screenshot('current-read-changed');
        await deck.getByRole('button', { name: /Back to thread/ }).press('Enter');
        await backToTopics.waitFor();
        assert.equal(await approve.count(), 0);
        await backToTopics.press('Enter');
        await writeFile(requeued, '');
        await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tvenue').status === 'ready',
          'The relabelled venue email was not prepared again');
        await writeFile(departed, '');
        await openCard(subject);
        await page.locator('.deck-thread-return').getByText('Already moved out of Screener.').waitFor();
        assert.equal(await approve.count(), 0);
        await screenshot('current-moved');
        await backToTopics.press('Enter');
        await waitFor(async () => (await board()).conversations.find(row => row.conversationId === 'Tnews')?.status === 'ready',
          'The newsletter plan was not prepared');
        await writeFile(offline, '');
        await openCard(otherSubject);
        await decision.getByText(/Couldn’t check this email/).waitFor();
        assert.equal(await approve.count(), 0);
        await screenshot('current-unverified');
        await rm(offline);
        await decision.getByRole('button', { name: 'Check email again' }).press('Enter');
        await enabled.waitFor();
        await backToTopics.press('Enter');
        const logs = await cli('plugin', 'logs', 'inbox-zero', '-n', '80');
        assert.match(logs, /stage=prepare_open_check reason=unavailable outcome=uncertain/);
        assert.match(logs, /stage=plan_requeue reason=changed/);
        assert.doesNotMatch(logs, /dana@example\.com|Spring workshop venue|Can you confirm|unreachable/);
        assert.deepEqual(errors, []);
        console.log('Rendered Inbox Zero open check passed. Screenshots: ' + artifacts);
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
    if (process.env.GITHUB_ACTIONS === 'true') {
      // Keep the synthetic view and source location. Debug dumps can include host and bridge state.
      const page = browser?.contexts()[0]?.pages()[0];
      if (page?.url().startsWith(base + '/'))
        await page.screenshot({ path: join(artifacts, 'failure.png'), timeout: 5000 }).catch(() => {});
      const frames = error.stack?.match(/rendered-review\.mjs:\d+:\d+/g) ?? [];
      const kind = ['AssertionError', 'TimeoutError'].includes(error.name) ? error.name : 'Review failed';
      throw new Error(kind + ' at ' + frames.join(', '));
    }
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
