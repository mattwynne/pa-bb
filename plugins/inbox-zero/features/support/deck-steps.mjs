import { Given, When, Then } from '@cucumber/cucumber';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { decisionDeck } from '../../deck.ts';

const rows = [
  { conversationId: 'Treceipt', emailId: 'Mreceipt', subject: 'Race entry receipt' },
  { conversationId: 'Tnewsletter', emailId: 'Mnewsletter', subject: 'Running club newsletter' },
  { conversationId: 'Tschool', emailId: 'Mschool', subject: 'School office reply' },
  { conversationId: 'Treceipt', emailId: 'MreceiptReply', subject: 'Re: Race entry receipt' },
];
const scope = { accountId: 'synthetic', mailboxId: 'screener', order: 'oldest', lookAhead: 2 };
const instruction = 'Record the race entry receipt on the Race project and archive Mreceipt.';
const newsletter = 'Keep Mnewsletter in the folder and leave the subscription as-is.';
const report = { status: 'done', sentence: 'I recorded the race receipt on the Race project and verified its archive.' };
const card = {
  summary: 'The conversation is ready for review.', recommendation: 'Use the recorded action.',
  links: [], options: [{ label: 'Record receipt on project and archive', instruction, primary: true },
    { label: 'Keep', instruction: 'Leave all records as they are.' }],
};
function setup(world) {
  let saved = { revision: 0, session: null };
  world.store = { read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } };
  world.threads = new Map();
  world.sent = [];
  world.stopped = [];
  world.warnings = [];
  world.ports = {
    review: { readMail: async ({ anchorId }) => ({ sources: [], mail: {
      message: { id: anchorId, subject: rows.find(row => row.emailId === anchorId).subject,
        url: 'https://app.fastmail.com/mail/Archive/Tsynthetic.' + anchorId + '?u=12345678',
        receivedAt: '2026-12-03T12:00:00Z', excerpt: 'Synthetic email.' },
      total: 1, context: [], incomplete: false,
    } }) },
    folder: async () => ({ projectId: 'personal', folder: 'Screener' }),
    page: async () => ({ status: 'page', state: 'fixture', total: rows.length, rows }),
    conversation: async (_scope, _before, conversationId) => ({ rows: rows.filter(row => row.conversationId === conversationId) }),
    skim: async () => ({ rows: [] }),
    membership: async (_scope, ids) => rows.filter(row => ids.includes(row.emailId)).map(row => ({ ...row, inFolder: true })),
    find: async (projectId, sessionId, key) => {
      assert.equal(projectId, 'personal');
      const thread = world.threads.get(key);
      assert.ok(!thread || thread.sessionId === sessionId);
      return thread?.id;
    },
    parent: async () => 'review-parent',
    parentArchiveTime: async () => null,
    promote: async () => true,
    archive: async () => 'archived',
    unarchive: async () => true,
    spawn: async (_project, sessionId, key, prompt) => {
      assert.match(prompt, /screener-triage/);
      assert.match(prompt, /strictly read-only/);
      assert.match(prompt, new RegExp(rows.find(row => row.conversationId === key).emailId));
      assert.ok(!world.threads.has(key));
      const thread = { id: 'thread-' + key, sessionId, busy: true, pending: [], owned: [] };
      world.threads.set(key, thread);
      if (world.loseSpawn) throw new Error('synthetic-secret');
      return thread.id;
    },
    matches: async (id, sessionId, key) => world.threads.get(key)?.id === id && world.threads.get(key)?.sessionId === sessionId,
    state: async id => [...world.threads.values()].find(thread => thread.id === id),
    cancel: async () => assert.fail('Unexpected cancellation of a BB-queued message'),
    send: async (id, text) => {
      const running = [...world.threads.values()].find(thread => thread.id === id);
      assert.ok(!running.busy);
      world.sent.push({ id, text });
      running.busy = true;
    },
    stop: async id => {
      world.stopped.push(id);
      [...world.threads.values()].find(thread => thread.id === id).busy = false;
    },
    diagnose: (...fields) => world.warnings.push(fields),
  };
  world.deck = decisionDeck(world.store, world.ports);
}
async function ready(world, ...ids) {
  for (const id of ids) {
    const thread = world.threads.get(id);
    await world.deck.publish(thread.id, card);
    thread.busy = false;
  }
  await world.deck.wake();
}
async function start(world, requested = scope) {
  await world.deck.start(requested);
  await world.deck.wake();
  await world.deck.wake();
}
const session = world => world.deck.view().session;
function submit(world, conversationId, fields) {
  const requestId = randomUUID();
  const input = { sessionId: session(world).id, conversationId, requestId, ...fields };
  return { requestId, view: world.deck.submit(input) };
}

Given('the Screener folder contains the race receipt, club newsletter and school reply', function () { setup(this); });
Given('a ready decision deck', async function () {
  setup(this);
  await start(this);
  await ready(this, 'Treceipt', 'Tnewsletter');
});
When('I start the deck', async function () { await start(this); });
Then('exactly three email threads have started preparing', function () {
  assert.deepEqual([...this.threads.keys()], ['Treceipt', 'Tnewsletter', 'Tschool']);
  assert.equal(session(this).rows.length, 3);
  assert.ok(session(this).rows.every(row => row.status === 'preparing'));
  const view = this.deck.view();
  assert.deepEqual(view, JSON.parse(JSON.stringify(view)), 'the BB RPC accepts only JSON values');
});
When('the race receipt and club newsletter cards are ready', async function () { await ready(this, 'Treceipt', 'Tnewsletter'); });
Then('the race receipt is current', function () { assert.equal(session(this).current, 'Treceipt'); });
When('I choose Record receipt on project and archive', async function () {
  const decision = submit(this, 'Treceipt', { kind: 'option', option: 0 });
  this.firstRequest = decision.requestId;
  this.afterFirst = decision.view;
  await this.deck.wake();
});
Then('the club newsletter is current before the first write runs', function () {
  assert.equal(this.afterFirst.session.current, 'Tnewsletter');
  assert.equal(this.afterFirst.session.rows[0].status, 'queued');
});
When('I submit a free-text decision for the club newsletter', async function () {
  submit(this, 'Tnewsletter', { kind: 'decision', text: newsletter });
  await this.deck.wake();
});
Then('only the race receipt instruction has reached its thread', function () {
  assert.deepEqual(this.sent.map(item => item.id), ['thread-Treceipt']);
  assert.ok(this.sent[0].text.endsWith(instruction));
});
When('the receipt thread submits its report but is still running', async function () {
  assert.throws(() => this.deck.grant('thread-Tnewsletter', this.firstRequest), /no unused authorization/);
  this.deck.grant('thread-Treceipt', this.firstRequest);
  this.deck.finish('thread-Treceipt', this.firstRequest, report);
  await this.deck.wake();
  assert.deepEqual(session(this).results, []);
});
When('the receipt thread finishes', async function () {
  this.threads.get('Treceipt').busy = false;
  await this.deck.wake();
});
Then("the club newsletter's own thread receives its exact instruction", function () {
  assert.deepEqual(this.sent.map(item => item.id), ['thread-Treceipt', 'thread-Tnewsletter']);
  assert.ok(this.sent[1].text.endsWith(newsletter));
});
Then('the receipt result appears as a separate report', function () {
  assert.deepEqual(session(this).results, [{ ...report, requestId: this.firstRequest, conversationId: 'Treceipt' }]);
});
When('I ask a question about the race receipt', async function () {
  submit(this, 'Treceipt', { kind: 'question', text: 'Which race is this?' });
  await this.deck.wake();
});
Then('it goes to the receipt thread as a read-only question', function () {
  assert.equal(this.sent[0].id, 'thread-Treceipt');
  assert.match(this.sent[0].text, /read-only.*\nUser's question:\nWhich race is this\?/s);
});
When('the question turn finishes', async function () {
  this.threads.get('Treceipt').busy = false;
  await this.deck.wake();
});
When('the receipt thread finishes without a report', async function () {
  this.threads.get('Treceipt').busy = false;
  await this.deck.wake();
});
Then('the receipt result needs verification', function () {
  assert.equal(session(this).results[0].status, 'needs_you');
  assert.match(session(this).results[0].sentence, /without a report/);
});
When('I stop review', async function () {
  this.deck.stop({ sessionId: session(this).id });
  await this.deck.wake();
  await this.deck.wake();
});
Then('the newsletter returns to ready with no dispatch', function () {
  assert.equal(session(this).rows[1].status, 'ready');
  assert.deepEqual(this.sent.map(item => item.id), ['thread-Treceipt']);
});
Then('the receipt execution remains running', function () {
  assert.equal(session(this).rows[0].status, 'working');
  assert.equal(this.threads.get('Treceipt').busy, true);
});
Then('school preparation can settle without interrupting its thread', function () {
  assert.deepEqual(this.stopped, []);
  assert.equal(this.threads.get('Tschool').busy, true);
});
When('thread creation succeeds but its reply is lost', async function () {
  this.loseSpawn = true;
  await start(this);
  assert.equal(session(this).rows[0].threadId, undefined);
  this.loseSpawn = false;
});
When('I restart the plugin', async function () {
  await this.deck.dispose();
  this.deck = decisionDeck(this.store, this.ports);
  await this.deck.wake();
});
Then('the prepared threads are recovered by metadata without duplicates', function () {
  assert.equal(this.threads.size, 3);
  assert.ok(session(this).rows.every(row => row.threadId === 'thread-' + row.conversationId));
  assert.doesNotMatch(JSON.stringify(this.warnings), /synthetic-secret/);
});
When('I start the deck with only one card ahead', async function () {
  await start(this, { ...scope, lookAhead: 1 });
});
Then('only the receipt and newsletter are preparing', function () {
  assert.deepEqual([...this.threads.keys()], ['Treceipt', 'Tnewsletter']);
});
When('the newsletter preparation finishes before the receipt', async function () {
  await ready(this, 'Tnewsletter');
  assert.equal(session(this).current, null);
});
Then('the receipt is shown once it is ready', async function () {
  await ready(this, 'Treceipt');
  assert.equal(session(this).current, 'Treceipt');
});
Then('the newsletter becomes current and school preparation can start', function () {
  assert.equal(session(this).current, 'Tnewsletter');
  assert.ok(this.threads.get('Tschool')?.busy);
});
