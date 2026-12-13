import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { standingCleanup } from '../standing-archive.ts';

const plan = {
  accountId: 'synthetic', emailId: 'Msibling', mailboxIds: ['screener', 'inbox'], expectedMailboxIds: ['screener'],
  identity: 'a'.repeat(64), version: 'a'.repeat(64),
};
const candidate = { ...plan, conversationId: 'Tfirst' };
const threadVersion = 'b'.repeat(64);
const body = { ...plan, version: threadVersion, coverage: { total: 1, incomplete: false },
  messages: [{ id: plan.emailId, text: 'Synthetic original', url: 'https://app.fastmail.com/mail/Archive/Tfirst.Msibling',
    receivedAt: '2026-12-01T12:00:00Z', subject: 'Synthetic subject' }] };
const input = { emailId: plan.emailId, paths: ['Screener'], operationId: randomUUID(), action: 'archive' };
const createDb = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE standing_archive_v1 (email_id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  return db;
};

test('standing cleanup yields for a sibling message and reconciles uncertainty without replaying', async () => {
  const db = createDb();
  let owned = true;
  const dispatches = [];
  const mail = async (operation, value, schema) => {
    if (operation === 'inboxZeroStandingSource') {
      assert.deepEqual(value, { emailId: input.emailId, paths: input.paths });
      return schema.parse(candidate);
    }
    if (operation === 'inboxZeroEvidence') return schema.parse(body);
    assert.equal(operation, 'inboxZeroStandingMove');
    assert.deepEqual(value, { accountId: plan.accountId, emailId: plan.emailId, identity: plan.identity,
      mailboxIds: plan.mailboxIds, removeMailboxIds: plan.expectedMailboxIds, threadVersion,
      action: 'archive', reconcile: dispatches.length > 0 });
    dispatches.push(value);
    if (!value.reconcile) throw new Error('untrusted private provider content');
    return 'confirmed';
  };
  const owns = (account, conversation) => owned && account === plan.accountId && conversation === 'Tfirst';
  try {
    const archive = standingCleanup(db, mail, owns);
    assert.deepEqual(await archive(input), { status: 'review_owned' });
    assert.deepEqual(dispatches, []);
    owned = false;
    assert.deepEqual(await archive(input), { status: 'uncertain' });
    const restarted = standingCleanup(db, mail, owns);
    assert.deepEqual(await restarted({ ...input, operationId: randomUUID() }), { status: 'already_claimed' });
    assert.deepEqual(await restarted({ ...input, paths: ['Inbox'] }), { status: 'scope_changed' });
    assert.deepEqual(await restarted({ ...input, action: 'trash' }), { status: 'scope_changed' });
    assert.deepEqual(await restarted(input), { status: 'confirmed' });
    assert.deepEqual(await restarted(input), { status: 'confirmed' });
    assert.deepEqual(dispatches.map(row => row.reconcile), [false, true]);
  } finally { db.close(); }
});

test('standalone standing cleanup exposes an exact excerpt but withholds every partial archive', async () => {
  const db = createDb();
  const excerpt = { ...body, messages: [{ ...body.messages[0], partial: true }], coverage: { total: 1, incomplete: true } };
  const calls = [];
  try {
    const archive = standingCleanup(db, async (method, _input, schema) => {
      calls.push(method);
      return schema.parse(method === 'inboxZeroStandingSource' ? candidate : excerpt);
    }, () => false);
    assert.deepEqual((await archive.readEvidence(input)).messages, excerpt.messages);
    assert.deepEqual(await archive(input), { status: 'incomplete_body' });
    assert.deepEqual(calls, ['inboxZeroStandingSource', 'inboxZeroEvidence', 'inboxZeroStandingSource', 'inboxZeroEvidence']);
    assert.equal(db.prepare('SELECT count(*) AS count FROM standing_archive_v1').get().count, 0);
  } finally { db.close(); }
});

test('pending standing cleanup receipts from the old Review store still reconcile', async () => {
  const db = createDb();
  db.exec('CREATE TABLE decision_review_v1 (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
  db.prepare('INSERT INTO decision_review_v1 VALUES (1, ?)').run(JSON.stringify({
    sources: { 'mail:synthetic': { 'mail:Msibling': {
      standing: { operationId: input.operationId, paths: input.paths, status: 'pending', plan: { ...plan, filing: 'standing' } },
    } } },
  }));
  try {
    const archive = standingCleanup(db, async (operation, value) => {
      assert.equal(operation, 'archive');
      assert.equal(value.reconcile, true);
      return 'confirmed';
    }, () => true);
    assert.deepEqual(await archive(input), { status: 'confirmed' });
  } finally { db.close(); }
});

test('startup binds the scope and evidence, then reconciles only its own durable receipt', async () => {
  const db = createDb();
  const calls = [];
  const threadVersion = 'b'.repeat(64);
  const journal = { vaultId: 'synthetic', path: 'Journal/Synthetic.md' };
  const review = { ...plan, threadVersion, journal, mailboxId: 'screener', conversationId: 'Tfirst' };
  const mail = async (method, value) => {
    if (method === 'inboxZeroStandingSource') return candidate;
    calls.push(value);
    return value.reconcile ? 'confirmed' : 'uncertain';
  };
  try {
    const archive = standingCleanup(db, mail, (_account, _conversation, _email, paths) => paths.includes('screener'));
    assert.deepEqual(await archive(input), { status: 'review_owned' });
    assert.deepEqual(await archive(input, { ...review, mailboxId: 'inbox' }), { status: 'changed' });
    assert.deepEqual(await archive(input, { ...review, identity: 'c'.repeat(64) }), { status: 'changed' });
    assert.equal(calls.length, 0);
    assert.deepEqual(await archive(input, review), { status: 'uncertain' });
    assert.deepEqual(await archive({ ...input, operationId: randomUUID() }), { status: 'already_claimed' });
    const restarted = standingCleanup(db, mail, () => false);
    assert.equal(await restarted.reviewReceipt('synthetic', 'inbox', input.emailId), undefined);
    assert.deepEqual(await restarted.reviewReceipt('synthetic', 'screener', input.emailId),
      { status: 'confirmed', action: 'archive', operationId: input.operationId, journal });
    assert.deepEqual(calls.map(({ reconcile, threadVersion: version }) => [reconcile, version]),
      [[false, threadVersion], [true, threadVersion]]);
  } finally { db.close(); }
});

test('unattended archive dispatches a custom-only source for filing in system Archive', async () => {
  const db = createDb();
  const mailboxIds = ['screener'];
  try {
    const archive = standingCleanup(db, async (method, value, schema) => {
      if (method === 'inboxZeroStandingSource') return schema.parse({ ...candidate, mailboxIds });
      if (method === 'inboxZeroEvidence') return schema.parse({ ...body, mailboxIds });
      assert.equal(method, 'inboxZeroStandingMove');
      assert.deepEqual(value, { accountId: plan.accountId, emailId: plan.emailId, identity: plan.identity,
        mailboxIds, removeMailboxIds: ['screener'], threadVersion, action: 'archive', reconcile: false });
      return 'confirmed';
    }, () => false);
    assert.deepEqual(await archive(input), { status: 'confirmed' });
  } finally { db.close(); }
});

test('standing Trash yields during discovery for any affected membership and reconciles with its original action', async () => {
  const trash = { ...input, action: 'trash' };
  const db = createDb();
  let discoveringInbox = true;
  let discoveryStartsDuringRead = false;
  const dispatches = [];
  const mail = async (method, value, schema) => {
    if (method === 'inboxZeroStandingSource') return schema.parse(candidate);
    if (method === 'inboxZeroEvidence') {
      if (discoveryStartsDuringRead) discoveringInbox = true;
      return schema.parse(body);
    }
    assert.equal(method, 'inboxZeroStandingMove');
    assert.equal(value.action, 'trash');
    dispatches.push(value.reconcile);
    return value.reconcile ? 'confirmed' : 'uncertain';
  };
  const owns = (_account, _conversation, _email, mailboxIds) => discoveringInbox && mailboxIds.includes('inbox');
  try {
    const move = standingCleanup(db, mail, owns);
    assert.deepEqual(await move(trash), { status: 'review_owned' });
    discoveringInbox = false;
    discoveryStartsDuringRead = true;
    assert.deepEqual(await move(trash), { status: 'review_owned' });
    assert.deepEqual(dispatches, []);

    discoveringInbox = false;
    discoveryStartsDuringRead = false;
    assert.deepEqual(await move(trash), { status: 'uncertain' });
    const restarted = standingCleanup(db, mail, () => true);
    assert.deepEqual(await restarted(input), { status: 'scope_changed' });
    assert.deepEqual(await restarted(trash), { status: 'confirmed' });
    assert.deepEqual(await restarted(trash), { status: 'confirmed' });
    assert.deepEqual(dispatches, [false, true]);
  } finally { db.close(); }
});
