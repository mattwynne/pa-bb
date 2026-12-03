import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Given, When, Then } from '@cucumber/cucumber';
import { reviewService } from '../../review.ts';
import { emptyReview } from '../../review-state.ts';

const scope = { accountId: 'u10203040', mailboxId: 'Inbox', order: 'oldest' };
const digest = value => createHash('sha256').update(value).digest('hex');
const labels = input => input.split(', ');
const signup = { subject: 'Tackle the Toad 2027', purpose: 'signup' };

function useFolder(world, names, { ambiguous = false } = {}) {
  let data = emptyReview();
  const archived = [];
  const sentToScout = [];
  const mail = names.map((name, index) => {
    const id = 'M' + index;
    const subject = ({ Announcement: 'Tackle the Toad 2027 signup', Reminder: 'Reminder to sign up for Tackle the Toad 2027',
      Invoice: 'December invoice from Tackle the Toad' })[name] ?? name;
    const original = { id, subject, receivedAt: new Date(Date.UTC(2026, 11, index + 1)).toISOString(),
      url: 'https://app.fastmail.com/mail/Archive/T' + index + '.' + id + '?u=10203040' };
    return { name, original, text: subject, sender: ['Announcement', 'Reminder', 'Invoice'].includes(name) ? 'toad@example.test' : 'misc@example.test' };
  });
  const get = id => mail.find(row => row.original.id === id);
  const snapshot = (accountId, emailId) => ({ accountId, emailId,
    version: digest(emailId), identity: digest(emailId + ' identity'), mailboxIds: archived.includes(get(emailId).name) ? [] : ['Inbox'] });
  const store = { read: () => structuredClone(data), save: state => { data = structuredClone(state); } };
  const diagnostics = [];
  const review = reviewService(store, {
    async queue(input, offset) {
      assert.deepEqual(input, scope);
      return mail.filter(row => !archived.includes(row.name)).slice(offset, offset + 5).map(row => row.original.id);
    },
    async evidence(accountId, emailId) {
      const row = get(emailId);
      return { ...snapshot(accountId, emailId), messages: [{ ...row.original, text: row.text }] };
    },
    async readOriginal(accountId, emailId) {
      return { ...snapshot(accountId, emailId), original: get(emailId).original };
    },
    async investigate(input) {
      sentToScout.push(input.messages.map(message => message.id));
      const { name } = get(input.emailId);
      if (name.startsWith('Already archived')) return [];
      if (name === 'Invoice') return [{ summary: 'Pay the December invoice', sourceIds: [input.emailId] }];
      if (name === 'Announcement' || name === 'Reminder') {
        return [{ summary: 'Decide whether to enter Tackle the Toad', action: 'Decide whether to enter', sourceIds: [input.emailId],
          ...(name === 'Reminder' && ambiguous ? { uncertainty: 'The reminder does not identify the signup clearly.' } : {}),
          hints: { kind: 'existing_project', grouping: signup, relatedQuery: signup.subject } }];
      }
      return [{ summary: name, sourceIds: [input.emailId] }];
    },
    async related(_accountId, from, terms) {
      return { incomplete: false, matches: terms === signup.subject ? mail.filter(row => row.original.id !== from &&
        row.sender === get(from).sender && row.original.subject.includes(signup.subject)).map(({ original }) => ({ original, mailboxIds: ['Inbox'] })) : [] };
    },
    async suggestTarget(item) {
      if (!item.hints?.grouping) return undefined;
      return { incomplete: false, matches: [{ kind: 'project', source: 'synthetic', id: 'Projects/Toad.md',
        title: 'Tackle the Toad', areas: ['Local events'], basis: 'correspondence' }] };
    },
    async archive(plan) { archived.push(get(plan.emailId).name); return 'confirmed'; },
    diagnose(stage, category) { diagnostics.push({ stage, category }); },
  });
  world.unified = { review, archived, mail, get, sentToScout, diagnostics, store };
}
function current(world) {
  const view = world.unified.review.view();
  return view.decisions.find(item => item.id === view.navigation.current?.id);
}

Given('a review folder with decisions {string} in order', function (names) { useFolder(this, labels(names)); });
Given('a Tackle the Toad announcement with a reminder beyond the first fetch and an invoice from the same sender', function () {
  useFolder(this, ['Announcement', 'Invoice', 'D', 'E', 'F', 'Reminder']);
});
Given('a Tackle the Toad announcement and an ambiguous reminder in the same first fetch', function () {
  useFolder(this, ['Announcement', 'Reminder', 'Invoice'], { ambiguous: true });
});
When('I start the unified review', async function () {
  await this.unified.review.start(scope);
  await this.unified.review.untilIdle();
  assert.deepEqual(this.unified.diagnostics, []);
});
When('I go to the next review decision', async function () {
  await this.unified.review.next(); await this.unified.review.untilIdle();
});
When('I go to the next review decision {int} times', async function (count) {
  for (let index = 0; index < count; index++) {
    await this.unified.review.next(); await this.unified.review.untilIdle();
  }
});
When('I go back in review', async function () { await this.unified.review.back(); });
When('I settle the current review decision', async function () {
  const decision = current(this);
  assert.ok(decision);
  await this.unified.review.dismiss({ id: decision.id, revision: decision.revision });
  await this.unified.review.untilIdle();
});
When('I return to outstanding decisions', async function () { await this.unified.review.returnOutstanding(); });
When('I split the signup into a decision about entering and a decision about volunteering', async function () {
  const { id, revision, sourceIds } = current(this);
  await this.unified.review.split({ id, revision, items: [
    { summary: 'Decide whether to enter', sourceIds },
    { summary: 'Decide whether to volunteer', sourceIds: [sourceIds[0]] },
  ] });
});
When('I confirm that the reminder decision should be combined with the signup', async function () {
  const { id, revision, related } = current(this);
  const input = { id, revision, query: related.query, emailIds: [related.matches[0].original.id] };
  const preview = await this.unified.review.previewRelated(input);
  assert.equal(preview.mergeable.length, 1);
  const [other] = preview.mergeable;
  await this.unified.review.attachRelated({ ...input, proof: preview.proof, merge: [{ id: other.id, revision: other.revision }] });
});
Then('the current review decision is {string}', function (name) { assert.equal(current(this)?.summary, name); });
Then('no originals have been archived in unified review', function () { assert.deepEqual(this.unified.archived, []); });
Then('only {string} have been archived in unified review', function (list) { assert.deepEqual(this.unified.archived, labels(list)); });
Then('I can return to outstanding decisions', function () { assert.equal(this.unified.review.view().navigation.end, 'outstanding'); });
Then('the review round is clear', function () { assert.equal(this.unified.review.view().navigation.end, 'clear'); });
Then('the current decision cites {string}', function (list) {
  assert.deepEqual(current(this)?.originals.map(mail => this.unified.get(mail.id).name), labels(list));
});
Then('each automatic scout received only its own original', function () {
  assert.equal(this.unified.sentToScout.length, 6);
  assert.ok(this.unified.sentToScout.every(ids => ids.length === 1));
});
Then('the current decision uses a verified project and Area', function () {
  assert.equal(current(this)?.suggestedTarget?.title, 'Tackle the Toad');
  assert.deepEqual(current(this)?.suggestedTarget?.areas, ['Local events']);
});
Then('the reminder is offered as possible related mail', function () {
  assert.equal(this.unified.get(current(this)?.related?.matches[0]?.original?.id).name, 'Reminder');
});
Then('the invoice decision remains separate', function () {
  const view = this.unified.review.view();
  assert.equal(view.decisions.find(item => item.summary === 'Pay the December invoice').sourceIds.length, 1);
  assert.equal(view.decisions.length, 2);
});
