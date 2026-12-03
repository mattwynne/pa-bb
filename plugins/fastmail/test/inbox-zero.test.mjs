import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../dist/server.js';

const accountId = 'u10203040';
const token = 'SYNTHETIC_PRIVATE_TOKEN';
const capability = 'urn:ietf:params:jmap:mail';
const caller = { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } };
const emailId = 'Mfixture';

async function fixture({ filing = false } = {}) {
  let mailboxIds = filing ? { inbox: true, school: true } : { inbox: true, work: true };
  let keywords = { $flagged: true };
  let mode = 'ordinary';
  let writes = 0;
  let state = '1';
  let threadIds = [emailId];
  const bodyBatches = [];
  const log = [];
  const host = createFakePluginHost({
    pluginId: 'fastmail', settings: { jmapApiToken: token },
  });
  const original = host.bb.log.warn;
  host.bb.log.warn = (...args) => { log.push(args.join(' ')); original(...args); };
  await plugin(host.bb, undefined, async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    if (url.endsWith('/session')) return Response.json({
      apiUrl: 'https://api.fastmail.com/jmap/api/', primaryAccounts: { [capability]: accountId },
      accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [capability]: {} } } },
    });
    const [[method, input, tag]] = JSON.parse(init.body).methodCalls;
    assert.equal(input.accountId, accountId);
    const reply = data => Response.json({ methodResponses: [[method, { ...data, accountId }, tag]] });
    switch (method) {
      case 'Mailbox/get': {
        if (input.properties.includes('totalEmails')) return reply({ list: [
          ['inbox', 'Localized Inbox', 'inbox', null, 21, true], ['archive', 'Localized Archive', 'archive', null, 153, true],
          ['feed', 'Feed', null, null, 0, true], ['screener', 'Screener', null, 'inbox', 11, true],
          ['work', 'Paperwork', null, null, 18, false], ['child', 'Paperwork', null, 'inbox', 3, true],
          ['nested', 'Feed', null, 'work', 9, true],
        ].map(([id, name, role, parentId, totalEmails, mayReadItems]) => ({
          id, name, role, parentId, totalEmails, myRights: { mayReadItems },
        })), notFound: [] });
        return reply({
        list: [
          ['inbox', 'Inbox', 'inbox'], ['work', 'Paperwork', null], ['archive', 'Archive', 'archive'],
          ...(filing ? [['school', 'School', null]] : []),
        ].map(([id, name, role]) => ({ id, name, role, parentId: null, myRights: { mayReadItems: true, mayAddItems: true, mayRemoveItems: true } })),
        notFound: [],
      });
      }
      case 'Email/query':
        if (input.filter.operator === 'AND') {
          assert.equal(input.limit, 10);
          assert.equal(input.calculateTotal, true);
          assert.ok(input.filter.conditions[1].conditions.some(item => item.subject === 'school concert'));
          assert.ok(input.filter.conditions[1].conditions.some(item => item.header?.join(' ') === 'References anchor@example.org'));
          return reply({ ids: [emailId, 'Mother'], total: 2 });
        }
        assert.deepEqual(input.filter, { inMailbox: 'work' });
        assert.deepEqual(input.sort, [{ property: 'receivedAt', isAscending: false }]);
        assert.equal(input.limit, 5);
        return reply({ ids: [emailId], position: 0 });
      case 'Thread/get':
        return reply({ list: [{ id: 'Tfixture', emailIds: threadIds }], notFound: [] });
      case 'Email/get':
        if (input.fetchTextBodyValues) bodyBatches.push(input.ids.length);
        return reply({
        state, notFound: [], list: input.ids.map(id => ({
          id, blobId: 'B' + id, threadId: id === 'Mother' ? 'Tother' : 'Tfixture', mailboxIds, keywords, receivedAt: '2026-12-01T12:00:00Z',
          ...(input.properties.includes('subject') ? { subject: 'Synthetic bulletin' } : {}),
          ...(input.properties.includes('messageId') ? { messageId: ['anchor@example.org'], inReplyTo: null, references: null } : {}),
          ...(input.fetchTextBodyValues ? { textBody: [{ partId: '1.1', type: 'text/plain' }],
            bodyValues: { '1.1': { value: 'SYNTHETIC_PRIVATE_BODY', isTruncated: mode === 'truncated' && id === 'M6', isEncodingProblem: false } } } : {}),
        })),
      });
      case 'Email/set': {
        writes++;
        assert.equal(input.ifInState, state);
        if (mode === 'stale') return Response.json({ methodResponses: [['error', { type: 'stateMismatch', description: 'SYNTHETIC_PRIVATE_SERVER_ERROR' }, tag]] });
        assert.deepEqual(input.update, { [emailId]: { 'mailboxIds/inbox': null, ...(filing ? { 'mailboxIds/work': true } : {}) } });
        delete mailboxIds.inbox;
        if (filing) mailboxIds.work = true;
        state += '-changed';
        if (mode === 'uncertain') throw Error('SYNTHETIC_PRIVATE_SERVER_ERROR');
        return reply({ updated: { [emailId]: null } });
      }
      default: throw new Error('Unexpected JMAP method');
    }
  });
  const call = (method, input, context = caller) => host.harness.behavior.callRpc(method, input, context);
  return { call, log, bodyBatches, get writes() { return writes; }, move() { mailboxIds = { work: true }; },
    updateConversation() { threadIds = [...threadIds, 'Mnew']; },
    longConversation() { threadIds = [emailId, 'M2', 'M3', 'M4', 'M5', 'M6']; }, mode: value => { mode = value; }, close: () => host.harness.lifecycle.dispose() };
}

test('review mail is caller checked, scoped in newest order and cites exact personal account evidence', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.call('inboxZeroFolders', null, { experimental_caller: { kind: 'client' } }), /Only Inbox Zero/);
    const { folders } = await f.call('inboxZeroFolders', null);
    assert.deepEqual(folders.map(folder => folder.path), ['Inbox', 'Paperwork']);
    assert.deepEqual(await f.call('inboxZeroQueue', { accountId, mailboxId: 'work', order: 'newest', offset: 0 }), { ids: [emailId] });
    assert.deepEqual(await f.call('inboxZeroQueue', { accountId, mailboxId: 'work', order: 'newest', offset: 0, includeConversations: true }), {
      ids: [emailId], conversations: [{ emailId, conversationId: 'Tfixture', subject: 'Synthetic bulletin' }],
    });
    const read = await f.call('inboxZeroEvidence', { accountId, emailId });
    assert.equal(read.messages[0].url, 'https://app.fastmail.com/mail/Archive/Tfixture.Mfixture?u=10203040');
    f.longConversation();
    const long = await f.call('inboxZeroEvidence', { accountId, emailId });
    assert.deepEqual(long.coverage, { total: 6, incomplete: false });
    assert.equal(long.messages.length, 6);
    assert.deepEqual(f.bodyBatches, [1, 5, 1]);
    assert.notEqual(long.version, read.version);
    f.mode('truncated');
    const partial = await f.call('inboxZeroEvidence', { accountId, emailId });
    assert.deepEqual(partial.coverage, { total: 6, incomplete: true });
    assert.equal(partial.messages.some(row => row.id === 'M6'), false);
    assert.match(f.log.join('\n'), /inbox_zero_evidence incomplete_body/);
    assert.doesNotMatch(f.log.join('\n'), /SYNTHETIC_PRIVATE_/);
    const original = await f.call('inboxZeroOriginal', { accountId, emailId });
    assert.equal(original.original.url, read.messages[0].url);
    assert.equal(original.original.text, undefined);
  } finally { await f.close(); }
});

test('conditional archive leaves external moves and new conversation evidence alone, and verifies an applied transport loss', async () => {
  const f = await fixture();
  try {
    const get = () => f.call('inboxZeroSourceState', { accountId, emailId });
    const archive = (value, operationId = randomUUID(), reconcile = false) =>
      f.call('inboxZeroArchive', { ...value, expectedMailboxIds: ['inbox'], filing: 'review', operationId, reconcile });
    const previous = await get();
    f.updateConversation();
    assert.equal(await archive(previous), 'changed');
    assert.equal(f.writes, 0);
    const current = await get();
    const operationId = randomUUID();
    f.mode('stale');
    assert.equal(await archive(current, operationId), 'retryable');
    f.mode('uncertain');
    assert.equal(await archive(current, operationId), 'confirmed');
    assert.deepEqual((await get()).mailboxIds, ['work']);
    assert.equal(await archive(current, operationId, true), 'confirmed');
    assert.equal(await archive(current), 'skipped');
    assert.equal(f.writes, 3);
    assert.match(f.log.join('\n'), /inbox_zero_archive dispatch_uncertain/);
    assert.doesNotMatch(f.log.join('\n'), /SYNTHETIC_PRIVATE_/);
  } finally { await f.close(); }
});

test('folder counts use exact names, system roles and read rights while preserving zero and missing values', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.call('inboxZeroCounts', null, { experimental_caller: { kind: 'client' } }), /Only Inbox Zero/);
    assert.deepEqual(await f.call('inboxZeroCounts', null), { accountId,
      counts: { Screener: 11, Inbox: 21, Feed: 0, Paperwork: null, Archive: 153 } });
    assert.equal(f.writes, 0);
  } finally { await f.close(); }
});

test('related mail search returns exact metadata in other conversations without archiving', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.call('inboxZeroCalendarFind', {
      accountId, emailId, query: 'concert', window: { after: '2026-12-01T07:00:00Z', before: '2026-12-02T07:00:00Z' },
    }, { experimental_caller: { kind: 'client' } }), /Only Inbox Zero/);
    const result = await f.call('inboxZeroRelated', { accountId, emailId, query: 'school concert' });
    assert.deepEqual(result, {
      incomplete: false, matches: [{
        original: { id: 'Mother', receivedAt: '2026-12-01T12:00:00Z', subject: 'Synthetic bulletin',
          url: 'https://app.fastmail.com/mail/Archive/Tother.Mother?u=10203040' },
        mailboxIds: ['inbox', 'work'],
      }],
    });
    assert.equal(f.writes, 0);
  } finally { await f.close(); }
});

test('filing into verified Paperwork updates only the exact folder delta and reconciles without repeat', async () => {
  const f = await fixture({ filing: true });
  try {
    const read = () => f.call('inboxZeroOriginal', { accountId, emailId });
    const { original: _, ...before } = await read();
    const plan = { ...before, expectedMailboxIds: ['inbox'], destMailboxId: 'work', filing: 'paperwork', operationId: randomUUID(), reconcile: false };
    assert.equal(await f.call('inboxZeroArchive', { ...plan, destMailboxId: 'school' }), 'permanent');
    assert.equal(f.writes, 0);
    f.mode('uncertain');
    assert.equal(await f.call('inboxZeroArchive', plan), 'confirmed');
    assert.deepEqual((await read()).mailboxIds, ['school', 'work']);
    assert.equal(await f.call('inboxZeroArchive', { ...plan, reconcile: true }), 'confirmed');
    assert.equal(f.writes, 1);
  } finally { await f.close(); }
});
