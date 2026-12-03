import { Given, When, Then, After } from '@cucumber/cucumber';
import { strict as assert } from 'node:assert';
import { reviewService } from '../../review.ts';
import { fixture, accountId, folder, bulletin, correction, target, action } from './fixture.mjs';

const related = { ...correction, url: 'https://app.fastmail.com/mail/Archive/Tteacher.Mcorrection?u=10203040' };
const query = 'consent form';
const inbox = 'Inbox';
const subjects = new Map([[bulletin.id, bulletin], [related.id, related]]);

Given('a bulletin and a teacher correction in different Fastmail conversations and folders', async function () {
  const fx = this.relatedFixture = fixture({ durable: true });
  fx.mail.set(related.id, [inbox, 'Schools']);
  const value = id => ({ accountId, emailId: id, mailboxIds: fx.mail.get(id),
    identity: (id === bulletin.id ? '1' : '2').repeat(64), version: fx.options.version });
  const ports = {
    ...fx.ports,
    queue: async scope => scope.mailboxId === folder ? [bulletin.id] : [related.id],
    readOriginal: async (_, id) => ({ ...value(id), original: subjects.get(id) }),
    readSource: async (_, id) => value(id),
    related: async (account, from, terms) => {
      assert.deepEqual([account, from, terms], [accountId, bulletin.id, query]);
      return { matches: [{ original: related, mailboxIds: fx.mail.get(related.id) }], incomplete: false };
    },
    archive: async (plan, _id, reconcile) => {
      if (reconcile) return fx.archives.includes(plan.emailId) ? 'confirmed' : 'uncertain';
      const expected = plan.emailId === bulletin.id ? folder : inbox;
      assert.deepEqual(plan.expectedMailboxIds, [expected]);
      fx.mail.set(plan.emailId, fx.mail.get(plan.emailId).filter(box => box !== expected));
      fx.archives.push(plan.emailId);
      return 'confirmed';
    },
    evidence: async (_, id) => ({ ...value(id), messages: [subjects.get(id)] }),
    investigate: async seen => seen.emailId === bulletin.id
      ? [{ summary: 'Return the consent form by Friday', sourceIds: [bulletin.id] }] : [],
  };
  this.relatedReview = reviewService(fx.store, ports);
  await this.relatedReview.start({ accountId, mailboxId: folder, order: 'oldest' });
  await this.relatedReview.untilIdle();
  const { id, revision } = this.relatedReview.view().decisions[0];
  this.relatedSearch = { id, revision, query };
  await this.relatedReview.start({ accountId, mailboxId: inbox, order: 'oldest' });
  await this.relatedReview.untilIdle();
});

When('I search for the correction and confirm it belongs to the bulletin decision', async function () {
  const found = await this.relatedReview.findRelated(this.relatedSearch);
  assert.deepEqual(found.matches.map(item => item.original.url), [related.url]);
  assert.deepEqual(this.relatedFixture.archives, []);
  const selection = { ...this.relatedSearch, emailIds: [related.id] };
  const preview = await this.relatedReview.previewRelated(selection);
  assert.deepEqual(preview.originals.map(mail => mail.url), [bulletin.url, related.url]);
  const { revision } = await this.relatedReview.attachRelated({ ...selection, proof: preview.proof, wording: { summary: action, action } });
  this.relatedSearch.revision = revision;
});

When('I approve the corrected action with both original links', async function () {
  const { id, revision } = this.relatedSearch;
  await this.relatedReview.approve({ id, revision, target, action });
  assert.deepEqual([...this.relatedFixture.captures.values()][0].links, [bulletin.url, related.url]);
});

Then('each eligible original is archived from its own reviewed folder', function () {
  assert.deepEqual(this.relatedFixture.archives.sort(), [bulletin.id, related.id].sort());
  // The provider adapter uses each plan's expected mailbox; the fixture asserts exact plans below.
  const account = this.relatedFixture.store.read().sources['mail:' + accountId];
  assert.deepEqual(account['mail:' + bulletin.id].archive.plan.expectedMailboxIds, [folder]);
  assert.deepEqual(account['mail:' + related.id].archive.plan.expectedMailboxIds, [inbox]);
});

After(async function () {
  await this.relatedReview?.close();
  this.relatedFixture?.close();
});
