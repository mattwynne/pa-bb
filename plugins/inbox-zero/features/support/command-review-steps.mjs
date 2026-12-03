import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import { fixture, accountId, bulletin, folder } from './fixture.mjs';
import { reviewCommandService } from '../../commands.ts';

const digest = value => createHash('sha256').update(value).digest('hex');
const message = (id, subject, text, thread = 'Tfixture') => ({
  id, subject, text, receivedAt: bulletin.receivedAt,
  url: 'https://app.fastmail.com/mail/Archive/' + thread + '.' + id + '?u=10203040',
});
const event = id => ({ kind: 'create_event', sourceIds: [id], title: 'Winter committee meeting',
  start: '2026-12-10T10:00', duration: 'PT1H', timeZone: 'America/Vancouver' });
const activeFolder = { accountId, mailboxId: folder, order: 'oldest' };

function setup(world, { queue, conversations, findings, ambiguity = false }) {
  const f = fixture({ durable: true });
  const writes = [];
  const log = [];
  const versions = new Map(conversations.map(group => [group, digest(group.map(mail => mail.id).join())]));
  const read = id => {
    const group = conversations.find(group => group.some(mail => mail.id === id));
    const original = group?.find(mail => mail.id === id);
    if (!original) throw new Error('Unexpected fixture source');
    return { accountId, emailId: id, mailboxIds: queue.includes(id) ? [folder] : ['Archive'], original,
      sender: 'club@example.org', version: versions.get(group), identity: digest(id) };
  };
  Object.assign(f.ports, {
    commandReview: true,
    queue: async () => [...queue],
    readOriginal: async (_, id) => read(id),
    readSource: async (_, id) => read(id),
    evidence: async (_, id) => {
      const messages = conversations.find(group => group.some(mail => mail.id === id));
      return { ...read(id), messages, coverage: { total: messages.length, incomplete: false } };
    },
    investigate: async input => findings(input),
    diagnose: (...parts) => log.push(parts.join(' ')),
  });
  let lost = false;
  const beforeProjectWrite = digest('before project link');
  const afterProjectLink = digest('after project link');
  const effects = {
    async routing(scope) {
      return world.routing ? [{ kind: 'route_sender', group: 'Feed', createName: 'Harbour club', sourceIds: [scope.emailId] }] : [];
    },
    async resolve(scope, draft, choice) {
      const details = { title: draft.kind, fields: [{ label: 'Account', after: scope.accountId }], originals: scope.originals };
      if (ambiguity && draft.kind === 'create_event' && !choice?.calendarId) return {
        card: { details, state: 'needs_input', inputs: ['calendarId'], options: { calendars: [{ id: 'fixture', name: 'Fixture' }] } },
      };
      const sameProject = draft.kind === 'attach_email' || draft.kind === 'project_status';
      return { card: { state: 'ready', details }, plan: {
        kind: draft.kind, input: { emailId: draft.sourceIds[0] }, resource: sameProject ? 'Winter' : draft.kind,
        ...(sameProject ? { expectedHash: beforeProjectWrite } : {}),
        ...(draft.kind === 'archive' ? { archive: { ...read(draft.sourceIds[0]), expectedMailboxIds: [folder], filing: 'review' } } : {}),
      } };
    },
    async prepare(plan) {
      if (plan.kind === 'project_status') assert.equal(plan.expectedHash, afterProjectLink);
      return true;
    },
    async write(plan, operationId) {
      writes.push({ kind: plan.kind, operationId });
      if (plan.kind === 'attach_email') plan.resultHash = afterProjectLink;
      if (plan.kind === 'project_status' && lost) throw new Error('SYNTHETIC_PRIVATE_LOST_RESPONSE');
      if (plan.kind === 'archive') queue.splice(queue.indexOf(plan.archive.emailId), 1);
      return 'confirmed';
    },
    async check(plan, operationId) {
      assert.equal(plan.kind, 'project_status');
      return { state: writes.some(row => row.operationId === operationId) ? 'confirmed' : 'uncertain', evidence: 'fixture' };
    },
  };
  const renew = () => {
    world.review = f.restart();
    world.commands = reviewCommandService(f.store, world.review.withReviewLock, f.ports, effects);
  };
  Object.assign(world, { f, queue, writes, log, renew, versions, setLost: () => { lost = true; } });
  renew();
}
async function start(world) {
  await world.review.start(activeFolder);
  await world.review.untilIdle();
}
function ref(world) {
  const current = world.review.view().navigation.current;
  if (current.kind !== 'finding') return { emailId: current.mail?.emailId ?? current.emailId };
  const { id, revision, sourceIds } = world.review.view().decisions.find(row => row.id === current.id);
  return { id, revision, emailId: sourceIds.find(id => world.queue.includes(id)) ?? sourceIds[0] };
}
async function choose(world, kinds, extra) {
  const selected = ref(world);
  const { commands } = await world.commands.list(selected);
  return { ref: selected, choices: kinds.map(kind => {
    const command = commands.find(command => command.kind === kind);
    assert.ok(command, kind);
    return { key: command.key, ...extra };
  }) };
}
async function apply(world, ...kinds) {
  const selection = await choose(world, kinds);
  const { proof } = await world.commands.preview(selection);
  return world.commands.apply(selection, proof);
}

Given('a command review conversation with seven originals and a saved action', async function () {
  const group = Array.from({ length: 7 }, (_, index) => message('M' + index, 'Committee minutes', 'The minutes need review.'));
  this.group = group;
  setup(this, { queue: [group[0].id], conversations: [group], findings(input) {
    assert.equal(input.messages.length, group.length);
    if (input.messages.length === 8) return [{ summary: 'The minutes were approved', sourceIds: [group[0].id, group[7].id],
      updates: input.previous[0].id, commands: [{ kind: 'edit_action', previous: 'Review minutes', status: 'done', sourceIds: [group[7].id] }] }];
    return [{ summary: 'The minutes need review', sourceIds: group.map(mail => mail.id),
      commands: [{ kind: 'add_action', text: 'Review minutes', sourceIds: [group[0].id] }] }];
  } });
  await start(this);
  this.originalRef = ref(this);
  assert.equal((await apply(this, 'add_action'))[0].state, 'confirmed');
});
When('an eighth reply completes the action', async function () {
  const reply = message('M8', 'Re: Committee minutes', 'The minutes were approved.');
  this.group.push(reply);
  this.versions.set(this.group, digest('with eighth reply'));
  this.queue.splice(0, this.queue.length, reply.id);
  await start(this);
});
Then('the same review item explains the change and cites the later reply', function () {
  const { id, revision, changes, commands } = this.review.view().decisions.find(row => row.id === ref(this).id);
  assert.equal(id, this.originalRef.id);
  assert.equal(revision, this.originalRef.revision + 1);
  assert.equal(changes.previous, 'The minutes need review');
  assert.deepEqual(changes.newOriginals.map(row => row.id), ['M8']);
  assert.equal(commands[0].status, 'done');
});
Then('the earlier action receipt is still verified', async function () {
  const state = await this.commands.list(ref(this));
  assert.equal(state.receipts[0].state, 'confirmed');
  assert.deepEqual(this.writes.map(row => row.kind), ['add_action']);
});

Given('an admitted signup and reminder alongside an unrelated invoice from the same sender', async function () {
  const mail = [message('M1', 'December bird count signup', 'Signup', 'T1'),
    message('M2', 'December bird count signup reminder', 'Registration reminder', 'T2'),
    message('M3', 'Annual dues invoice', 'An invoice for your membership', 'T3')];
  setup(this, { queue: mail.map(item => item.id), conversations: mail.map(item => [item]), findings(input) {
    return input.emailId === 'M3' ? [{ summary: 'Annual dues invoice', sourceIds: ['M3'], commands: [] }]
      : [{ summary: 'Sign up for the December bird count', sourceIds: [input.emailId], commands: [],
        hints: { grouping: { purpose: 'signup', subject: 'December bird count signup' } } }];
  } });
  await start(this);
});
Then('the command review groups the signup with its reminder', function () {
  const cards = this.review.view().decisions;
  assert.deepEqual(cards.find(row => row.summary.includes('bird count')).sourceIds, ['M1', 'M2']);
});
Then('the invoice has its own review item', function () {
  assert.deepEqual(this.review.view().decisions.find(row => row.summary === 'Annual dues invoice').sourceIds, ['M3']);
});

Given('a command review offering a new event, project correspondence and project completion', async function () {
  const id = bulletin.id;
  setup(this, { queue: [id], conversations: [[bulletin]], findings: () => [{ summary: 'The committee finished winter preparations',
    sourceIds: [id], commands: [event(id), { kind: 'attach_email', project: 'Winter', sourceIds: [id] },
      { kind: 'project_status', project: 'Winter', status: 'done', sourceIds: [id] }] }] });
  await start(this);
});
When('I approve those three proposals and the move response is lost', async function () {
  this.setLost();
  this.receipts = await apply(this, 'create_event', 'attach_email', 'project_status');
});
Then('two commands are verified and one awaits verification', function () {
  assert.deepEqual(this.receipts.map(row => row.state), ['confirmed', 'confirmed', 'uncertain']);
});
When('the command reviewer restarts and checks the operation', async function () {
  await this.review.close();
  this.renew();
  assert.equal(this.commands.outstanding().length, 1);
  this.recovery = await this.commands.recover({ action: 'check', operationId: this.receipts[2].operationId });
});
Then('the move is verified without dispatching it twice', function () {
  assert.equal(this.recovery.receipt.state, 'confirmed');
  assert.equal(this.writes.filter(row => row.kind === 'project_status').length, 1);
  assert.doesNotMatch(this.log.join('\n'), /SYNTHETIC_PRIVATE/);
});

Given('an uncategorized sender and a review with no content commands', async function () {
  setup(this, { queue: [bulletin.id], conversations: [[bulletin]], findings: () => [] });
  this.routing = true;
  await start(this);
});
When('I open Chat about this', async function () {
  ({ threadId: this.discussion } = await this.review.openThread(bulletin.id));
});
Then('the discussion has the original evidence and no writes have been dispatched', function () {
  const context = this.review.discussion(this.discussion);
  assert.deepEqual(context.originals.map(row => row.url), [bulletin.url]);
  assert.deepEqual(context.findings, []);
  assert.equal(this.writes.length, 0);
});
When('I try to approve contact routing and Archive together', async function () {
  this.mixed = await choose(this, ['route_sender', 'archive']);
});
Then('the mixed preview is refused', async function () {
  await assert.rejects(this.commands.preview(this.mixed), /Review Archive separately/);
  assert.equal(this.writes.length, 0);
});
When('I approve the exact contact routing', async function () { await apply(this, 'route_sender'); });
Then('the original is still in the review folder', function () {
  assert.deepEqual(this.queue, [bulletin.id]);
  assert.deepEqual(this.writes.map(row => row.kind), ['route_sender']);
});
When('I approve Archive separately', async function () { await apply(this, 'archive'); });
Then('the original has been archived explicitly', function () {
  assert.deepEqual(this.queue, []);
  assert.deepEqual(this.writes.map(row => row.kind), ['route_sender', 'archive']);
});

Given('a command review with an ambiguous calendar', async function () {
  const id = bulletin.id;
  this.group = [bulletin];
  setup(this, { queue: [id], conversations: [this.group], ambiguity: true,
    findings: () => [{ summary: 'The committee proposed a meeting', sourceIds: [id], commands: [event(id)] }] });
  await start(this);
});
When('I preview the event without choosing its calendar', async function () {
  this.selection = await choose(this, ['create_event']);
  this.preview = await this.commands.preview(this.selection);
});
Then('the event requires the missing calendar input', function () {
  assert.equal(this.preview.commands[0].state, 'needs_input');
  assert.deepEqual(this.preview.commands[0].inputs, ['calendarId']);
});
When('I choose a calendar and the email conversation changes before approval', async function () {
  this.selection.choices[0].calendarId = 'fixture';
  this.preview = await this.commands.preview(this.selection);
  assert.equal(this.preview.commands[0].state, 'ready');
  this.versions.set(this.group, digest('new email change'));
});
Then('the stale command approval is refused without a provider write', async function () {
  await assert.rejects(this.commands.apply(this.selection, this.preview.proof), /preview changed/);
  assert.equal(this.writes.length, 0);
});
