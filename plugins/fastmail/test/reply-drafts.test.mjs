import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { inboxZeroReply } from '../inbox-zero-reply.ts';
import { replyDrafts } from '../reply-drafts.ts';

const accountId = 'u12345678';
const emailId = 'Moriginal';
const threadId = 'Tvenue';
const capability = 'urn:ietf:params:jmap:mail';
const from = 'organizer@example.org';
const venue = 'venue@example.org';
const coordinator = 'coordinator@example.org';
const others = 'volunteer@example.org';
const originalAt = '2026-01-01T00:00:00Z';
const body = 'We will arrive at 9:30.';
const requestId = '596fcb27-6e2e-4618-a3ac-ecd092935f6b';
const addr = (...emails) => emails.map(email => ({ email }));

function fixture(t, { lost = false, mutate = row => row, pause = false } = {}) {
  const db = new DatabaseSync(':memory:');
  const original = {
    id: emailId, blobId: 'Boriginal', threadId, subject: 'Room booking', receivedAt: originalAt,
    mailboxIds: { inbox: true }, keywords: {}, messageId: ['original@example.org'], inReplyTo: null,
    from: addr('office@example.org'), replyTo: addr(venue), to: addr(from, others), cc: addr(coordinator), bcc: null,
  };
  const created = [];
  const writes = [];
  const diagnostics = [];
  let hidden = pause;
  async function jmap(url, init) {
    if (url.endsWith('/session')) return Response.json({
      apiUrl: 'https://api.fastmail.com/jmap/api/', username: from, primaryAccounts: { [capability]: accountId },
      accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
    });
    const [[method, args, tag]] = JSON.parse(init.body).methodCalls;
    assert.equal(args.accountId, accountId);
    const box = role => ({ id: role, name: role, role, parentId: null, myRights: { mayReadItems: true } });
    let value;
    if (method === 'Mailbox/get') value = { list: ['inbox', 'drafts', 'sent', 'archive'].map(box) };
    else if (method === 'Email/get') value = {
      list: args.ids.map(id => [original, ...created].find(row => row.id === id)), notFound: [],
    };
    else {
      assert.equal(method, 'Email/query');
      const ids = !hidden && args.filter.inMailbox === 'drafts' ? created.map(row => row.id) : [];
      value = { ids, total: ids.length };
    }
    return Response.json({ methodResponses: [[method, { ...value, accountId }, tag]] });
  }
  const connection = {
    list: () => [{ name: 'draft_email', inputSchema: { properties: Object.fromEntries(
      ['mode', 'emailId', 'from', 'body', 'format', 'replyAll', 'cc'].map(key => [key, {}])) } }],
    async getDefaultSendingAddress() { return from; },
    async callByName(name, args) {
      if (name === 'read_email') {
        assert.equal(args.id, 'Mdraft');
        return { content: [], structuredContent: { id: 'Mdraft', isDraft: true, bodyText: body } };
      }
      assert.equal(name, 'draft_email');
      writes.push(args);
      const { replyAll, cc } = args;
      created.push(mutate({ ...original, id: 'Mdraft', blobId: 'Bdraft', receivedAt: new Date().toISOString(),
        mailboxIds: { drafts: true }, keywords: { $draft: true }, messageId: ['draft@example.org'], inReplyTo: original.messageId,
        from: addr(from), to: replyAll ? addr(venue, others) : addr(venue), cc: replyAll ? addr(coordinator) : cc ?? null }));
      if (lost) throw new Error('synthetic private provider detail');
      return { content: [], structuredContent: { id: 'Mdraft' } };
    },
  };
  const instances = [];
  const access = async (input, signal) => ({ signal, reply: await inboxZeroReply('synthetic', jmap, signal, input), bind: async () => () => {} });
  function start() {
    let close;
    const bb = { storage: { database: () => db }, background: { schedule() {} }, onDispose: callback => { close = callback; } };
    const queue = replyDrafts(bb, connection, access, (...fields) => diagnostics.push(fields));
    instances.push(() => close());
    return { queue, close };
  }
  t.after(async () => { for (const close of instances) await close(); db.close(); });
  return {
    start, writes, diagnostics, release: () => { hidden = false; db.exec('UPDATE reply_draft_commands SET retry_at = 0'); },
    async input(mode) {
      const { source } = await inboxZeroReply('synthetic', jmap, AbortSignal.timeout(4000), { accountId, emailId });
      return { accountId, emailId, threadId, identity: source.identity, mode, body, format: 'text',
        ...(mode === 'explicit_cc' ? { cc: [coordinator] } : {}) };
    },
  };
}

for (const mode of ['reply', 'explicit_cc', 'reply_all']) {
  test('draft mode ' + mode + ' uses its exact recipient semantics and never sends', async t => {
    const f = fixture(t);
    const { queue } = f.start();
    const draft = await f.input(mode);
    const prepared = await queue.prepare(draft, AbortSignal.timeout(4000));
    assert.deepEqual(prepared.envelope, {
      mode, from, to: mode === 'reply_all' ? [venue, others] : [venue], cc: mode === 'reply' ? [] : [coordinator],
    });
    const cmd = { requestId, draft: { ...draft, from }, proof: prepared.proof };
    assert.equal(queue.save('consumer', cmd), 'accepted');
    assert.equal(queue.save('consumer', cmd), 'accepted');
    assert.equal(queue.save('not-consumer', cmd), 'rejected');
    assert.equal(queue.save('consumer', { ...cmd, draft: { ...cmd.draft, body: 'Different' } }), 'rejected');
    assert.deepEqual(queue.inspect('not-consumer', requestId), { state: 'not_found' });
    await queue.wake();
    assert.deepEqual(f.writes, [{ mode: 'reply', emailId, from, body, format: 'text', replyAll: mode === 'reply_all',
      ...(mode === 'explicit_cc' ? { cc: addr(coordinator) } : {}) }]);
    assert.deepEqual(queue.inspect('consumer', requestId), {
      state: 'confirmed', draft: { emailId: 'Mdraft', threadId, url: 'https://app.fastmail.com/mail/Archive/Tvenue.Mdraft?u=12345678' },
    });
  });
}

test('an ambiguous save retries read-back after restart and does not issue another create', async t => {
  const f = fixture(t, { lost: true, pause: true });
  const initial = f.start();
  const draft = await f.input('explicit_cc');
  const { proof } = await initial.queue.prepare(draft, AbortSignal.timeout(4000));
  const cmd = { requestId, draft: { ...draft, from }, proof };
  assert.equal(initial.queue.save('consumer', cmd), 'accepted');
  await initial.queue.wake();
  assert.deepEqual(initial.queue.inspect('consumer', requestId), { state: 'pending' });
  await initial.close();
  const { queue } = f.start();
  assert.equal(queue.save('consumer', cmd), 'accepted');
  assert.equal(queue.save('consumer', { ...cmd, requestId: '0a3fe83a-b192-425b-b8ab-69a3e233cd79' }), 'rejected');
  f.release();
  await queue.wake();
  assert.equal(queue.inspect('consumer', requestId).state, 'confirmed');
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /synthetic private|coordinator@example|9:30/);
});

for (const [reason, change] of [
  ['wrong Cc', { cc: addr(others) }], ['wrong To', { to: addr(others) }],
  ['wrong From', { from: addr(others) }], ['Bcc', { bcc: addr(others) }],
  ['wrong thread', { threadId: 'Telse' }],
]) {
  test('read-back with ' + reason + ' never emits a draft link or repeats creation', async t => {
    const f = fixture(t, { mutate: row => ({ ...row, ...change }) });
    const { queue } = f.start();
    const draft = await f.input('explicit_cc');
    const { proof } = await queue.prepare(draft, AbortSignal.timeout(4000));
    assert.equal(queue.save('consumer', { requestId, draft: { ...draft, from }, proof }), 'accepted');
    await queue.wake();
    assert.notEqual(queue.inspect('consumer', requestId).state, 'confirmed');
    f.release();
    await setImmediate();
    await queue.wake();
    assert.equal(f.writes.length, 1);
  });
}
