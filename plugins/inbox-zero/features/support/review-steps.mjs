import { Given, When, Then } from '@cucumber/cucumber';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { decisionDeck } from '../../deck.ts';
import { deckRpc } from '../../deck-contract.ts';

const screenerRows = [
  { conversationId: 'Treceipt', emailId: 'Mreceipt', subject: 'Race entry receipt' },
  { conversationId: 'Tnewsletter', emailId: 'Mnewsletter', subject: 'Running club newsletter' },
  { conversationId: 'Tschool', emailId: 'Mschool', subject: 'School office reply' },
  { conversationId: 'Tagm', emailId: 'Magm', subject: 'Club AGM agenda' },
  { conversationId: 'Treceipt', emailId: 'MreceiptReply', subject: 'Re: Race entry receipt' },
];
const extraRows = [
  { conversationId: 'Tvolunteer', emailId: 'Mvolunteer', subject: 'Volunteer rota' },
  { conversationId: 'Tlibrary', emailId: 'Mlibrary', subject: 'Library notice' },
  { conversationId: 'Tbike', emailId: 'Mbike', subject: 'Bike service reminder' },
  { conversationId: 'Tcommunity', emailId: 'Mcommunity', subject: 'Community event' },
];
const screener = { accountId: 'u12345678', mailboxId: 'screener' };
const race = { kind: 'project', source: 'vault', id: 'Projects/Race.md', title: 'Race',
  href: '/plugins/gtd/projects/' + Buffer.from(JSON.stringify(['vault', 'Projects/Race.md'])).toString('base64url') };
const card = { context: 'The race entry is confirmed.', excerpt: 'Your entry for the 10K is confirmed.', items: [
  { type: 'action', title: 'Pick up race bib', target: race, recommended: true },
  { type: 'contact', recommended: false },
] };

function setup(world, rows = screenerRows) {
  let saved = { revision: 0, session: null };
  world.store = { read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } };
  world.threads = new Map();
  world.writes = [];
  world.archivedThreads = [];
  world.warnings = [];
  world.hold = Promise.withResolvers();
  world.ports = {
    review: {
      readMail: async ({ anchorId, emailIds }) => ({ sources: emailIds.map(emailId => ({ emailId })), mail: {
        message: { id: anchorId, subject: rows.find(row => row.emailId === anchorId).subject,
          url: 'https://app.fastmail.com/mail/Archive/Tsynthetic.' + anchorId + '?u=12345678',
          receivedAt: '2026-12-03T12:00:00Z', excerpt: 'Synthetic email.' },
        total: emailIds.length, context: [], incomplete: false,
      } }),
      readContactProof: async () => undefined,
      readReplyContext: async () => ({ status: 'checked', sent: [], drafts: [] }),
      prepare: async (_target, _source, value) => value.items.map((item, index) => ({ id: 'i' + index, type: item.type, item,
        label: item.type === 'action' ? 'Add GTD action' : 'Add sender to Fastmail Contacts', detail: item.title ?? 'Synthetic sender',
        recommended: item.recommended, available: true })),
      execute: async (target, _current, selected) => {
        await world.hold.promise;
        world.writes.push({ emailIds: target.emailIds, rows: selected.map(row => row.type) });
        return { result: { status: 'done', archiveState: 'confirmed', sentence: 'Added the GTD action and archived 2 emails.',
          items: selected.map(row => ({ id: row.id, label: row.label, status: 'done', sentence: 'Added to Race.' })) } };
      },
    },
    folder: async () => ({ projectId: 'personal', folder: 'Screener' }),
    page: async () => ({ status: 'page', state: 'fixture', total: rows.length, rows }),
    conversation: async (_mailbox, _before, conversationId) => ({ rows: rows.filter(row => row.conversationId === conversationId) }),
    skim: async () => ({ rows: [] }),
    membership: async (_mailbox, ids) => rows.filter(row => ids.includes(row.emailId)).map(row => ({ ...row, inFolder: true })),
    find: async (projectId, sessionId, key) => {
      assert.equal(projectId, 'personal');
      const thread = world.threads.get(key);
      assert.ok(!thread || thread.sessionId === sessionId);
      return thread?.id;
    },
    parent: async () => 'review-parent',
    reopen: async () => true,
    archive: async id => { world.archivedThreads.push(id); return 'archived'; },
    spawn: async (_project, sessionId, key, prompt) => {
      assert.match(prompt, /screener-triage/);
      assert.match(prompt, /strictly read-only/);
      assert.ok(!world.threads.has(key));
      const thread = { id: 'thread-' + key, sessionId, busy: true, pending: [] };
      world.threads.set(key, thread);
      if (world.loseSpawn) throw new Error('synthetic-secret');
      return thread.id;
    },
    matches: async (id, sessionId, key) => world.threads.get(key)?.id === id && world.threads.get(key)?.sessionId === sessionId,
    state: async id => [...world.threads.values()].find(thread => thread.id === id),
    send: async () => assert.fail('Review never sends a decision to a thread'),
    diagnose: (...fields) => world.warnings.push(fields),
  };
  world.deck = decisionDeck(world.store, world.ports);
}
const session = world => {
  const value = world.deck.view();
  assert.deepEqual(value, JSON.parse(JSON.stringify(value)), 'the BB RPC accepts only JSON values');
  return deckRpc.deckRead.output.parse(value).session;
};
const row = (world, id) => session(world).conversations.find(item => item.conversationId === id);
async function settle(world) {
  for (let i = 0; i < 6; i++) { await world.deck.wake(); await setImmediate(); }
}
async function ready(world, ...ids) {
  for (const id of ids) {
    const thread = world.threads.get(id);
    await world.deck.publish(thread.id, card, { inboxReviewSession: session(world).id, inboxReviewConversation: id });
    thread.busy = false;
  }
  await settle(world);
}
function approval(world, id) {
  const current = row(world, id);
  return { sessionId: session(world).id, conversationId: id, revision: current.revision, requestId: randomUUID(),
    selected: current.card.items.filter(item => item.recommended).map(item => item.id) };
}

Given('the Screener contains the race receipt, club newsletter, school reply and club AGM', function () { setup(this); });
Given('the Screener contains eight conversations', function () { setup(this, [...screenerRows, ...extraRows]); });
Given('a ready review', async function () {
  setup(this);
  await this.deck.start(screener);
  await settle(this);
  await ready(this, 'Treceipt', 'Tnewsletter');
});
When('I open Review on Screener', async function () {
  await this.deck.start(screener);
  await settle(this);
});
Then('only the first six conversations have started preparing', function () {
  const preparing = ['Treceipt', 'Tnewsletter', 'Tschool', 'Tagm', 'Tvolunteer', 'Tlibrary'];
  assert.deepEqual([...this.threads.keys()], preparing);
  assert.deepEqual(session(this).conversations.filter(item => item.lane === 'preparing').map(item => item.conversationId), preparing);
  assert.deepEqual(session(this).counts, { total: 8, finished: 0, automatic: 0, moved: 0, complete: true });
  assert.equal(row(this, 'Tbike').lane, 'up_next');
  assert.equal(row(this, 'Tcommunity').lane, 'up_next');
});
When('the race receipt and club newsletter cards are ready', async function () { await ready(this, 'Treceipt', 'Tnewsletter'); });
Then('the race receipt is current', function () { assert.equal(session(this).current, 'Treceipt'); });
Then('the next five conversations are in Preparing', function () {
  assert.equal(session(this).conversations.filter(item => item.lane === 'preparing').length, 5);
});
When('I apply the race receipt checklist with its recommended rows', async function () {
  this.afterFirst = this.deck.submit(approval(this, 'Treceipt'));
  await settle(this);
});
Then('the club newsletter is current before the first write runs', function () {
  assert.equal(this.afterFirst.session.current, 'Tnewsletter');
  assert.equal(row(this, 'Treceipt').lane, 'applying');
  assert.equal(session(this).attentionCount, 0);
  assert.deepEqual(this.writes, []);
});
Then('the bike service reminder enters Preparing while the community event stays Up next', function () {
  assert.equal(row(this, 'Tbike').lane, 'preparing');
  assert.ok(this.threads.has('Tbike'));
  assert.equal(row(this, 'Tcommunity').lane, 'up_next');
  assert.equal(this.threads.has('Tcommunity'), false);
});
When('the receipt write finishes', async function () {
  this.hold.resolve();
  await settle(this);
});
Then('the receipt result shows each row as done and the email as archived', function () {
  assert.deepEqual(this.writes, [{ emailIds: ['Mreceipt', 'MreceiptReply'], rows: ['action'] }]);
  const { status, result } = row(this, 'Treceipt');
  assert.equal(status, 'done');
  assert.deepEqual(result.items.map(item => [item.label, item.status]), [['Add GTD action', 'done']]);
  assert.match(result.sentence, /archived 2 emails/);
  assert.equal(session(this).counts.finished, 1);
});
When('I archive the receipt from Done', async function () {
  const receipt = row(this, 'Treceipt');
  assert.equal(receipt.lane, 'done');
  assert.deepEqual(this.archivedThreads, []);
  const result = await this.deck.archiveResult({ sessionId: session(this).id, conversationId: receipt.conversationId, resultKey: receipt.archiveResultKey });
  assert.equal(result.outcome, 'archived');
});
Then('the receipt thread is archived and the entry leaves the board', function () {
  assert.deepEqual(this.archivedThreads, ['thread-Treceipt']);
  assert.equal(row(this, 'Treceipt').lane, null);
  assert.equal(row(this, 'Treceipt').result.archiveState, 'confirmed');
});
When("the receipt thread revises its checklist at the owner's request", async function () {
  this.old = approval(this, 'Treceipt');
  await this.deck.revise('thread-Treceipt', { inboxReviewSession: session(this).id, inboxReviewConversation: 'Treceipt' },
    { revision: this.old.revision, proposal: { ...card, items: [{ ...card.items[0], title: 'Collect race bib on Friday' }] } });
});
Then('the receipt card shows the revised checklist with a notice', function () {
  const current = row(this, 'Treceipt');
  assert.equal(current.card.items.length, 1);
  assert.equal(current.card.items[0].detail, 'Collect race bib on Friday');
  assert.equal(current.card.excerpt, 'Your entry for the 10K is confirmed.');
  assert.match(current.notice, /updated/);
});
Then('the earlier approval is refused', function () {
  assert.throws(() => this.deck.submit(this.old), /card changed/);
});
Then('no write has run', function () { assert.deepEqual(this.writes, []); });
When('thread creation succeeds but its reply is lost', async function () {
  this.loseSpawn = true;
  await this.deck.start(screener);
  await settle(this);
  this.loseSpawn = false;
});
When('I restart the plugin', async function () {
  await this.deck.dispose();
  this.deck = decisionDeck(this.store, this.ports);
  await settle(this);
});
Then('the prepared threads are recovered by metadata without duplicates', function () {
  const expected = ['Treceipt', 'Tnewsletter', 'Tschool', 'Tagm'];
  assert.deepEqual([...this.threads.keys()], expected);
  assert.ok(expected.every(id => row(this, id).threadId === 'thread-' + id));
  assert.ok(expected.every(id => row(this, id).status === 'preparing'));
  assert.doesNotMatch(JSON.stringify(this.warnings), /synthetic-secret/);
});
When('the newsletter preparation finishes before the receipt', async function () { await ready(this, 'Tnewsletter'); });
Then('only the newsletter is in Now', function () {
  assert.equal(session(this).current, 'Tnewsletter');
  assert.deepEqual(session(this).conversations.filter(item => item.lane === 'now').map(item => item.conversationId), ['Tnewsletter']);
});
Then('the bike service reminder is still Up next', function () {
  assert.equal(row(this, 'Tbike').lane, 'up_next');
  assert.equal(this.threads.has('Tbike'), false);
});
When('the school reply preparation finishes', async function () { await ready(this, 'Tschool'); });
When('the receipt preparation finishes', async function () { await ready(this, 'Treceipt'); });

When('I request a newsletter refresh while its thread is still busy', function () {
  const thread = this.threads.get('Tnewsletter');
  thread.busy = true;
  this.newsletterApproval = approval(this, 'Tnewsletter');
  const { sessionId, conversationId, revision } = this.newsletterApproval;
  this.deck.refresh({ sessionId, conversationId, revision });
});
Then('the newsletter refresh stays in Now and approval is refused', function () {
  const newsletter = row(this, 'Tnewsletter');
  assert.equal(newsletter.lane, 'now');
  assert.equal(newsletter.refresh.status, 'working');
  assert.equal(newsletter.revision, this.newsletterApproval.revision);
  assert.throws(() => this.deck.submit(this.newsletterApproval), /card changed/);
  assert.throws(() => this.deck.submit(approval(this, 'Treceipt')), /card changed/);
  const { sessionId, conversationId } = this.newsletterApproval;
  assert.throws(() => this.deck.skip({ sessionId, conversationId }), /refresh to finish/);
  assert.deepEqual(this.writes, []);
});
When('the newsletter refresh finishes', async function () {
  const thread = this.threads.get('Tnewsletter');
  const { sessionId, conversationId, revision } = this.newsletterApproval;
  this.ports.send = async (id, prompt) => {
    assert.equal(id, thread.id);
    thread.busy = true;
    const refresh = /^Context refresh \(data\): (.+)$/m.exec(prompt);
    this.newsletterRefresh = JSON.parse(refresh[1]);
  };
  thread.busy = false;
  await settle(this);
  assert.equal(this.newsletterRefresh.revision, revision);
  await this.deck.finishRefresh(thread.id, { inboxReviewSession: sessionId, inboxReviewConversation: conversationId },
    { revision, refreshId: this.newsletterRefresh.refreshId, proposal: card });
  thread.busy = false;
});
Then('the refreshed newsletter stays in Now and its earlier approval is refused', function () {
  const newsletter = row(this, 'Tnewsletter');
  assert.equal(newsletter.lane, 'now');
  assert.equal(newsletter.refresh, undefined);
  assert.notEqual(newsletter.revision, this.newsletterApproval.revision);
  assert.throws(() => this.deck.submit(this.newsletterApproval), /card changed/);
  assert.deepEqual(this.writes, []);
});
When('I apply the newsletter checklist', async function () {
  this.deck.submit(approval(this, 'Tnewsletter'));
  this.hold.resolve();
  await settle(this);
  assert.deepEqual(this.writes, [{ emailIds: ['Mnewsletter'], rows: ['action'] }]);
});

When('I skip the receipt', async function () {
  this.deck.skip({ sessionId: session(this).id, conversationId: 'Treceipt' });
  await settle(this);
});
Then('the newsletter is current and the receipt is last', function () {
  assert.equal(session(this).current, 'Tnewsletter');
  assert.equal(session(this).conversations.at(-1).conversationId, 'Treceipt');
  assert.equal(row(this, 'Treceipt').lane, 'preparing');
  assert.deepEqual(this.writes, []);
});
