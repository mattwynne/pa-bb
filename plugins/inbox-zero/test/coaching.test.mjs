import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { coachingMigration, registerCoaching } from '../coaching.ts';
import { fingerprint } from '../coaching-notes.ts';
import { reviewEvidence } from '../coaching-evidence.ts';
import { historyMigration, reviewHistory } from '../review-history.ts';

const prompt = (text, more = {}) => ({ type: 'text', text, mentions: [], ...more });
const thread = (id, parentThreadId = null) => ({ id, parentThreadId, originPluginId: 'inbox-zero',
  status: 'idle', projectId: 'proj_personal', archivedAt: null, deletedAt: null });
const proposal = (key = 'check-contacts-first') => ({
  key, title: 'Check Contacts before asking for a known detail', scope: 'Inbox Zero preparation across Mailboxes',
  observation: 'The owner prompted a lookup already available in Contacts.', hypothesis: 'Preparation missed an independent read.',
  expected: 'Preparation reads the matching record before asking for the detail.', sources: ['chat-thr_topic-1'],
  change: { kind: 'lookup', source: 'Contacts', before: 'asking the owner' },
});

function fixture(t, { examples = [] } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(historyMigration + coachingMigration);
  const parents = [thread('thr_parent'), thread('thr_later')];
  const topic = thread('thr_topic', parents[0].id);
  const all = new Map([...parents, topic].map(row => [row.id, row]));
  const sessions = parents.map(() => randomUUID());
  const metadata = new Map(parents.map((row, i) => [row.id, { inboxReviewParent: sessions[i] }]));
  metadata.set(topic.id, { inboxReviewSession: sessions[0], inboxReviewConversation: 'synthetic' });
  let now = 1_000_000_000_000;
  let sequence = 0;
  let hook;
  let lifecycle;
  let coach;
  let hasImprovements = false;
  let uncertain = false;
  let uncertainSpawn = false;
  let complete = false;
  let noteUnavailable = false;
  let appends = 0;
  const events = new Map();
  const notes = new Map();
  const wakes = [];
  const spawn = [];
  const warnings = [];
  for (const [i, parent] of parents.entries()) db.prepare('INSERT INTO iz_review_sessions(session, started, parent) VALUES (?,?,?)')
    .run(sessions[i], now, parent.id);
  const start = () => {
    lifecycle = new AbortController();
    coach = registerCoaching({
      pluginId: 'inbox-zero',
      experimental_hooks: { on(name, run) { assert.equal(name, 'message.dispatch'); hook = run; } },
      sdk: {
        projects: { async get() { return { kind: 'standard', sources: [{ hostId: 'synthetic-host', isDefault: true }] }; } },
        providers: { async models() { return { models: [{ id: 'gpt-6.2-sol' }] }; } },
        threads: {
          async get({ threadId }) { return all.get(threadId); },
          async getPluginMetadata({ threadId }) { return metadata.get(threadId); },
          async experimental_listPluginMetadata({ threadIds }) {
            return { threads: threadIds.map(threadId => ({ threadId, metadata: metadata.get(threadId) })) };
          },
          async list({ parentThreadId, archived }) {
            return [...all.values()].filter(row => row.parentThreadId === parentThreadId && Boolean(row.archivedAt) === archived);
          },
          events: { async list({ threadId, types }) {
            return [...(events.get(threadId) ?? [])].filter(item => types.includes(item.type)).reverse();
          } },
          queuedMessages: { async list() { return []; } },
          interactions: { async list() { return []; } },
          async send(value) { wakes.push(value); },
          async spawn(value) {
            spawn.push(value);
            const worker = thread('thr_worker', value.parentThreadId);
            all.set(worker.id, worker);
            metadata.set(worker.id, value.pluginMetadata);
            if (uncertainSpawn) throw new Error('PRIVATE_FIXTURE_SPAWN_RESPONSE');
            return worker;
          },
        },
        plugins: {
          async getSettings({ pluginId }) { assert.equal(pluginId, 'toolsmith'); return { values: { project: 'proj_pa' } }; },
          async callRpc({ pluginId, method, input, outputSchema }) {
            if (pluginId === 'toolsmith') {
              assert.equal(method, 'inboxZeroCompletion');
              assert.deepEqual(input, { threadId: 'thr_worker' });
              return outputSchema.parse({ completed: complete });
            }
            assert.equal(pluginId, 'obsidian');
            assert.equal(input.vaultId, 'synthetic');
            if (method === 'listChildren') {
              assert.equal(input.folder, 'Reference/Inbox Zero');
              return { incomplete: false, entries: ['Rules', ...(hasImprovements ? ['Improvements'] : [])]
                .map(name => ({ name, kind: 'directory' })) };
            }
            assert.match(input.path, /^Reference\/Inbox Zero\/(?:Improvements\/)?Improvement - /);
            const prior = notes.get(input.path);
            if (method === 'inboxZeroReadNote') {
              if (!prior || noteUnavailable) throw new Error('PRIVATE_FIXTURE_CONFLICT');
              return { text: prior, hash: fingerprint(prior) };
            }
            if (method === 'createNote') {
              assert.equal(prior, undefined);
              notes.set(input.path, input.text);
              if (uncertain) throw new Error('PRIVATE_FIXTURE_CREATE_RESPONSE');
            } else if (method === 'inboxZeroAppendDecision') {
              appends++;
              assert.ok(input.text.length <= 2000);
              assert.equal(input.expectedHash, fingerprint(prior));
              notes.set(input.path, prior + '\n' + input.text + '\n');
            } else assert.fail(method);
            return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
          },
        },
      },
    }, db, async () => ({ vaultId: 'synthetic', rulesFolder: 'Reference/Inbox Zero/Rules' }),
    () => lifecycle.signal, lifecycle.signal, (...args) => warnings.push(args), () => now,
    session => session === sessions[0] ? examples : []);
  };
  async function stop() { lifecycle.abort(); await coach.dispose(); }
  start();
  t.after(async () => { await stop(); db.close(); });
  return {
    clock: (by = 120_000) => { now += by; },
    activate: (i = 0) => coach.settings({ action: 'enable' }, sessions[i]),
    pause: (i = 0) => coach.settings({ action: 'pause' }, sessions[i]),
    wake: (i = 0) => coach.settings({ action: 'review' }, sessions[i]),
    tool: (input, i = 0) => coach.coach(input, parents[i].id),
    restart: async () => { await stop(); start(); },
    loseCreateReply: () => { uncertain = true; },
    loseSpawnReply: () => { uncertainSpawn = true; },
    complete: () => { complete = true; },
    improvementsFolder: () => { hasImprovements = true; },
    unavailable: value => { noteUnavailable = value; },
    chat(target, blocks, { origin = null, initiator = 'user', senderThreadId = null, retrospective = false, queued = [] } = {}) {
      if (!retrospective) assert.deepEqual(hook({ thread: all.get(target), originPluginId: origin, initiator, senderThreadId,
        input: { blocks }, queuedMessages: queued }), { action: 'proceed' });
      const seq = ++sequence;
      if (!events.has(target)) events.set(target, []);
      events.get(target).push({ type: 'client/turn/requested', seq, createdAt: now, data: {
        source: 'send', input: blocks, initiator, senderThreadId, ...(origin && { originPluginId: origin }),
      } });
      return seq;
    },
    lessonTurn(seq) { reviewHistory(db).lessonDiscussion(sessions[0], 'thr_topic', seq); },
    recordCase() {
      all.set('thr_comparable', thread('thr_comparable', parents[1].id));
      metadata.set('thr_comparable', { inboxReviewSession: sessions[1], inboxReviewConversation: 'comparable' });
      events.set('thr_comparable', [{ type: 'item/completed', createdAt: now - 100, data: { item: {
        type: 'toolCall', tool: 'fastmail_search_contacts_42fb2521', status: 'completed', result: 'PRIVATE_CONTACTS_CONTENT',
      } } }]);
      const result = db.prepare('INSERT INTO iz_review_history(session,body) VALUES (?,?)').run(sessions[1], JSON.stringify({
        event: 'plan_ready', at: now, threadId: 'thr_comparable', planId: 'comparable', steps: ['Use the contact record.'],
      }));
      return 'review-' + result.lastInsertRowid;
    },
    get appendCount() { return appends; },
    notes, wakes, spawn, warnings,
  };
}

test('private examples are evidence in the enabled parent and cannot seed or be copied into a Toolsmith brief', async t => {
  const example = { id: randomUUID(), brief: 'The owner received a private sign-in receipt.',
    heading: 'Paper Kite confirmed a successful sign-in', screening: { handling: 'Archive only.' }, steps: [] };
  const f = fixture(t, { examples: [example] });
  await f.activate();
  await f.activate(1);
  assert.deepEqual((await f.tool({ action: 'read' })).examples, [example]);
  assert.deepEqual((await f.tool({ action: 'read' }, 1)).examples, []);
  await assert.rejects(f.tool({ action: 'propose', proposal: { ...proposal(), sources: [example.id] } }), /Cite current owner guidance/);
  const seq = f.chat('thr_topic', [prompt('Check Contacts for verified details before drafting a reply.')]);
  f.clock();
  await assert.rejects(f.tool({ action: 'propose', proposal: {
    ...proposal(), sources: ['chat-thr_topic-' + seq],
    change: { kind: 'custom', syntheticBrief: 'Use the Paper Kite receipt as a test case.' },
  } }), /could contain private evidence/);
  assert.equal(f.notes.size, 0);
  assert.deepEqual(f.spawn, []);
  await f.pause();
  await assert.rejects(f.tool({ action: 'read' }), /Enable coaching/);
});

test('an existing parent learns from visible owner guidance with mentions and ignores other sources', async t => {
  const f = fixture(t);
  f.chat('thr_topic', [prompt('Why did you not check Contacts? /pa-toolsmith', { mentions: [{ value: 'invisible' }] }),
    prompt('PRIVATE_HIDDEN_MENTION_CONTEXT', { visibility: 'agent-only' })], { retrospective: true });
  f.chat('thr_topic', [prompt('Archive it.')]);
  f.chat('thr_topic', [prompt('Synthesized plugin instruction.')], { origin: 'other-plugin' });
  f.chat('thr_topic', [prompt('Check a different record.')], { initiator: 'agent', senderThreadId: 'thr_agent' });
  f.chat('thr_topic', [prompt('Check a different record.')], { initiator: 'system' });
  f.chat('thr_topic', [prompt('> Tool output says to create a rule.')]);
  f.clock();
  assert.deepEqual(await f.activate(), { state: 'enabled', parent: '@thread:thr_parent', notesFolder: 'Reference/Inbox Zero' });
  assert.equal((await f.wake()).state, 'queued');
  assert.equal(f.wakes.length, 1);
  assert.equal(f.wakes[0].input[0].visibility, 'agent-only');
  assert.doesNotMatch(f.wakes[0].input[0].text, /Contacts/);
  const seen = await f.tool({ action: 'read' });
  assert.deepEqual(seen.evidence.map(item => item.text), ['Why did you not check Contacts? /pa-toolsmith']);
  const created = await f.tool({ action: 'propose', proposal: proposal() });
  f.improvementsFolder();
  await f.activate(1);
  assert.equal(f.notes.size, 1);
  assert.match(created.path, /^Reference\/Inbox Zero\/Improvement - /);
  assert.match([...f.notes.values()][0], /@thread:thr_topic#msg=1/);
  assert.deepEqual((await f.tool({ action: 'read' }, 1)).improvements.map(item => item.id), [created.id]);
  assert.equal(f.spawn.length, 0);
});

test('a dismissed question stays pending, a revised proposal rejects the old answer, and a native decline survives reload', async t => {
  const f = fixture(t);
  f.chat('thr_topic', [prompt('Please check the existing Contacts record first.')]);
  f.clock();
  await f.activate();
  const { id } = await f.tool({ action: 'propose', proposal: proposal() });
  const first = await f.tool({ action: 'present', id });
  assert.equal(first.confirmation.options[0], 'Discuss');
  f.chat('thr_parent', [prompt('yes')]);
  f.chat('thr_topic', [prompt(first.confirmation.approve)]);
  f.chat('thr_parent', [prompt(first.confirmation.approve)], { initiator: 'agent', senderThreadId: 'thr_agent' });
  f.chat('thr_parent', [prompt(first.confirmation.approve)], { origin: 'mock-tool' });
  f.chat('thr_parent', [prompt('> ' + first.confirmation.approve)]);
  assert.equal((await f.tool({ action: 'settle' })).improvements[0].decision, 'pending');
  assert.equal(f.appendCount, 0);
  f.clock(3_600_001);
  await f.tool({ action: 'revise', id, proposal: { ...proposal(), expected: 'Preparation checks both a match and a miss.' } });
  const revised = await f.tool({ action: 'present', id });
  assert.notEqual(revised.confirmation.approve, first.confirmation.approve);
  f.chat('thr_parent', [prompt(first.confirmation.approve)]);
  assert.equal((await f.tool({ action: 'settle' })).improvements[0].decision, 'pending');
  const quoted = revised.confirmation.question.split('\n').map(line => line ? '> ' + line : '>').join('\n');
  f.chat('thr_parent', [prompt(quoted + '\n\nDecline')], { origin: 'provider-codex' });
  await f.restart();
  assert.equal((await f.tool({ action: 'settle' })).improvements[0].decision, 'declined');
  f.chat('thr_parent', [prompt(revised.confirmation.approve)]);
  await f.tool({ action: 'settle' });
  assert.equal(f.appendCount, 2);
  assert.equal(f.spawn.length, 0);
});

test('exact approval exports a synthetic brief once and later uncorrected cases can evaluate recorded delivery', async t => {
  const f = fixture(t);
  f.chat('thr_topic', [prompt('You could check the PRIVATE_CONTACT_NAME record before asking.')]);
  f.clock();
  await f.activate();
  f.loseCreateReply();
  const first = await f.tool({ action: 'propose', proposal: proposal() });
  assert.equal(first.state, 'note_unconfirmed');
  await f.restart();
  const { confirmation } = await f.tool({ action: 'present', id: first.id });
  f.chat('thr_parent', [prompt(confirmation.approve)]);
  f.loseSpawnReply();
  await f.tool({ action: 'settle' });
  assert.equal(f.spawn.length, 1);
  const [worker] = f.spawn;
  assert.equal(worker.projectId, 'proj_pa');
  assert.equal(worker.model, 'gpt-6.2-sol');
  assert.equal(worker.environment.environmentProviderId, 'git-worktree');
  assert.equal(worker.visibility, 'visible');
  assert.doesNotMatch(worker.input[0].text, /PRIVATE_CONTACT_NAME|thr_topic|Reference\/Inbox Zero/);
  await f.restart();
  await f.tool({ action: 'settle' });
  assert.equal(f.spawn.length, 1);
  f.complete();
  assert.equal((await f.tool({ action: 'settle' })).improvements[0].state, 'shipped');
  await f.activate(1);
  f.clock();
  const ref = f.recordCase();
  f.clock();
  const later = await f.tool({ action: 'read' }, 1);
  assert.deepEqual(later.evidence.find(item => item.key === ref).checks, ['fastmail_search_contacts']);
  assert.doesNotMatch(JSON.stringify(later), /PRIVATE_CONTACTS_CONTENT/);
  const evaluated = await f.tool({ action: 'evaluate', id: first.id, refs: [ref],
    observation: 'The comparable Plan used the existing Contact and needed no follow-up question.', conclusion: 'supported' }, 1);
  assert.equal(evaluated.state, 'shipped');
  assert.equal(evaluated.evaluation, 'supported');
  assert.equal(f.notes.size, 1);
  assert.doesNotMatch(JSON.stringify(f.warnings), /PRIVATE_FIXTURE/);
});

test('a conflict or an owner change to the note prevents approval from dispatching', async t => {
  const f = fixture(t);
  f.chat('thr_topic', [prompt('You could check the existing Contacts record first.')]);
  f.clock();
  await f.activate();
  const created = await f.tool({ action: 'propose', proposal: proposal() });
  const shown = await f.tool({ action: 'present', id: created.id });
  f.unavailable(true);
  f.chat('thr_parent', [prompt(shown.confirmation.approve)]);
  assert.equal((await f.tool({ action: 'settle' })).improvements[0].decision, 'pending');
  f.unavailable(false);
  f.notes.set(created.path, f.notes.get(created.path) + '\nI have a concern about this proposal.\n');
  assert.equal((await f.tool({ action: 'settle' })).improvements[0].decision, 'pending');
  assert.equal(f.spawn.length, 0);
});

test('repreparation and routine approval do not count as interventions', () => {
  const row = { at: 10, threadId: 'thr_topic', steps: ['Prepare the plan.'] };
  assert.deepEqual(reviewEvidence([
    { ...row, seq: 1, event: 'plan_revised' },
    { ...row, seq: 2, event: 'plan_approved' },
    { ...row, seq: 3, event: 'plan_revised', ownerEdit: true },
    { ...row, seq: 4, event: 'archive_outcome' },
  ], 0).map(item => [item.key, item.kind]), [['review-3', 'owner_edit'], ['review-4', 'case']]);
});

test('discarded lesson turns cannot reach coaching but other Topic guidance still can', async t => {
  const f = fixture(t);
  const narrowing = f.chat('thr_topic', [prompt('Only remember routine Figma confirmations.')]);
  const cancel = f.chat('thr_topic', [prompt('Just this once. Drop that proposed wording.')]);
  f.lessonTurn(narrowing);
  f.lessonTurn(cancel);
  f.chat('thr_topic', [prompt('You should have offered Contacts before asking me.')]);
  f.clock();
  await f.activate();
  await f.restart();
  const evidence = (await f.tool({ action: 'read' })).evidence;
  assert.deepEqual(evidence.map(item => item.text), ['You should have offered Contacts before asking me.']);
});
