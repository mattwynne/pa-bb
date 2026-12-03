import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { standingArchive } from '../standing-archive.ts';

const plan = {
  accountId: 'synthetic', emailId: 'Msibling', mailboxIds: ['screener', 'inbox'], expectedMailboxIds: ['screener'],
  identity: 'a'.repeat(64), version: 'a'.repeat(64),
};
const candidate = { ...plan, conversationId: 'Tfirst' };
const input = { emailId: plan.emailId, paths: ['Screener'], operationId: randomUUID() };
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
    assert.equal(operation, 'inboxZeroArchive');
    assert.deepEqual(value, { ...plan, operationId: input.operationId, filing: 'standing', reconcile: dispatches.length > 0 });
    dispatches.push(value);
    if (!value.reconcile) throw new Error('untrusted private provider content');
    return 'confirmed';
  };
  const owns = (account, conversation) => owned && account === plan.accountId && conversation === 'Tfirst';
  try {
    const archive = standingArchive(db, mail, owns);
    assert.deepEqual(await archive(input), { status: 'review_owned' });
    assert.deepEqual(dispatches, []);
    owned = false;
    assert.deepEqual(await archive(input), { status: 'uncertain' });
    const restarted = standingArchive(db, mail, owns);
    assert.deepEqual(await restarted({ ...input, operationId: randomUUID() }), { status: 'already_claimed' });
    assert.deepEqual(await restarted({ ...input, paths: ['Inbox'] }), { status: 'scope_changed' });
    assert.deepEqual(await restarted(input), { status: 'confirmed' });
    assert.deepEqual(await restarted(input), { status: 'confirmed' });
    assert.deepEqual(dispatches.map(row => row.reconcile), [false, true]);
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
    const archive = standingArchive(db, async (operation, value) => {
      assert.equal(operation, 'inboxZeroArchive');
      assert.equal(value.reconcile, true);
      return 'confirmed';
    }, () => true);
    assert.deepEqual(await archive(input), { status: 'confirmed' });
  } finally { db.close(); }
});
