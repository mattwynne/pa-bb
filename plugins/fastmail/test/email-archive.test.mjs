import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../dist/server.js';

async function checkArchiveReads(pluginId) {
  const host = createFakePluginHost({ pluginId: 'fastmail', settings: { jmapApiToken: 'SECRET_JMAP' } });
  const caller = { experimental_caller: { kind: 'plugin', pluginId } };
  const invoke = (method, input) => host.harness.behavior.callRpc(method, input, caller);
  const mime = Buffer.from('Subject: PRIVATE_FASTMAIL_BODY\r\n\r\nA sample message.');
  const mail = 'urn:ietf:params:jmap:mail';
  let first = true;
  let calls = 0;
  await plugin(host.bb, () => assert.fail('No MCP connection is needed'), async (url, options) => {
    calls++;
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer SECRET_JMAP');
    if (url.endsWith('/session')) return Response.json({
      username: 'primary@example.test', apiUrl: 'https://api.fastmail.com/jmap/api/',
      downloadUrl: 'https://download.fastmailusercontent.com/jmap/download/{accountId}/{blobId}/{name}?type={type}',
      primaryAccounts: { [mail]: 'A1' }, accounts: { A1: { isPersonal: true, accountCapabilities: { [mail]: {} } } },
    });
    if (url.includes('/download/')) {
      assert.equal(new URL(url).pathname, '/jmap/download/A1/B1/message.eml');
      return new Response(mime);
    }
    const [method, args, tag] = JSON.parse(options.body).methodCalls[0];
    assert.equal(args.accountId, 'A1');
    if (method === 'Email/query') {
      if (!first) {
        assert.equal(args.anchor, 'M1');
        assert.equal(args.anchorOffset, 1);
        return Response.json({ methodResponses: [['error', { type: 'anchorNotFound' }, tag]] });
      }
      first = false;
      return Response.json({ methodResponses: [[method, { accountId: 'A1', position: 0, ids: ['M1'] }, tag]] });
    }
    assert.equal(method, 'Email/get');
    assert.deepEqual(args.ids, ['M1']);
    return Response.json({ methodResponses: [[method, { accountId: 'A1', list: [{ id: 'M1', blobId: 'B1', size: mime.length }], notFound: [] }, tag]] });
  });
  try {
    await assert.rejects(host.harness.behavior.callRpc('emailArchiveAccounts', null), { code: 'forbidden' });
    await assert.rejects(host.harness.behavior.callRpc('emailArchiveAccounts', null, {
      experimental_caller: { kind: 'plugin', pluginId: 'email-unsubscribe' },
    }), { code: 'forbidden' });
    assert.equal(calls, 0);
    assert.deepEqual(await invoke('emailArchiveAccounts', null), [{ id: 'A1', email: 'primary@example.test' }]);
    assert.deepEqual(await invoke('emailArchivePage', { accountId: 'A1', cursor: null }), { ids: ['M1'], next: 'M1' });
    assert.deepEqual(await invoke('emailArchivePage', { accountId: 'A1', cursor: 'M1' }), { ids: [], next: null, restart: true });
    const result = await invoke('emailArchiveMessage', { accountId: 'A1', messageId: 'M1' });
    assert.deepEqual(Buffer.from(result.mime, 'base64'), mime);
    await assert.rejects(invoke('emailArchiveMessage', { accountId: 'A2', messageId: 'M1' }), /Fastmail archive read failed/);
    assert.equal(calls, 9);
    const logs = JSON.stringify(host.harness.inspection.logEntries);
    assert.match(logs, /archive_message account_mismatch/);
    assert.doesNotMatch(logs, /SECRET_JMAP|PRIVATE_FASTMAIL_BODY|primary@example/);
  } finally { await host.harness.lifecycle.dispose(); }
}

for (const pluginId of ['email', 'msgvault']) {
  test(`${pluginId} reads exact primary Fastmail mail via JMAP with no MCP login`, () => checkArchiveReads(pluginId));
}

test('Email Unsubscribe binds the exact Fastmail message and submits mail with a matching JMAP identity', async () => {
  let policyUnavailable = false;
  const host = createFakePluginHost({ pluginId: 'fastmail', settings: { jmapApiToken: 'SECRET_JMAP' } });
  host.harness.sdk.stub('plugins.callRpc', () => {
    if (policyUnavailable) throw new Error('Synthetic policy unavailable');
    return { draftOnly: true };
  });
  const caller = { experimental_caller: { kind: 'plugin', pluginId: 'email-unsubscribe' } };
  const invoke = (method, input) => host.harness.behavior.callRpc(method, input, caller);
  const mime = Buffer.from('Subject: PRIVATE_UNSUBSCRIBE_MESSAGE\r\n\r\nA sample message.');
  const mail = 'urn:ietf:params:jmap:mail';
  const submission = 'urn:ietf:params:jmap:submission';
  let junk = false;
  let downloaded = 0;
  let sent = 0;
  let identityMode = 'verified';
  let identityReads = 0;
  let submissionAvailable = true;
  await plugin(host.bb, () => assert.fail('No MCP connection is needed'), async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer SECRET_JMAP');
    if (url.endsWith('/session')) return Response.json({
      username: 'primary@example.test', apiUrl: 'https://api.fastmail.com/jmap/api/',
      downloadUrl: 'https://download.fastmailusercontent.com/jmap/download/{accountId}/{blobId}/{name}?type={type}',
      primaryAccounts: { [mail]: 'A1' },
      accounts: { A1: { isPersonal: true, isReadOnly: false,
        accountCapabilities: { [mail]: {}, ...(submissionAvailable ? { [submission]: {} } : {}) } } },
    });
    if (url.includes('/download/')) { downloaded++; return new Response(mime); }
    const { methodCalls } = JSON.parse(options.body);
    const [method, args, tag] = methodCalls[0];
    assert.equal(args.accountId, 'A1');
    if (method === 'Email/set') {
      sent++;
      assert.equal(args.create.unsubscribeDraft.from[0].email, 'primary@example.test');
      assert.equal(args.create.unsubscribeDraft.to[0].email, 'leave@example.test');
      assert.equal(methodCalls[1][1].create.unsubscribeSend.emailId, '#unsubscribeDraft');
      assert.equal(methodCalls[1][1].onSuccessUpdateEmail['#unsubscribeSend']['mailboxIds/S1'], true);
      return Response.json({ methodResponses: [
        [method, { accountId: 'A1', created: { unsubscribeDraft: { id: 'D2' } } }, tag],
        ['EmailSubmission/set', { accountId: 'A1', created: { unsubscribeSend: { id: 'E1' } } }, 'send'],
        ['Email/set', { accountId: 'A1', updated: { D2: null } }, 'send'],
      ] });
    }
    const alias = { id: 'I2', email: 'private-alias@example.test' };
    if (method === 'Identity/get') identityReads++;
    if (method === 'Identity/get' && args.properties && identityMode === 'other_account')
      return Response.json({ methodResponses: [[method, { accountId: 'A2', list: [alias], notFound: [] }, tag]] });
    const values = method === 'Email/get' ? [{ id: 'M1', blobId: 'B1', size: mime.length, keywords: {}, mailboxIds: { F1: true },
      ...(args.properties.includes('to') ? { to: [{ email: alias.email }] } : {}) }]
      : method === 'Identity/get' ? [{ id: 'I1', email: 'primary@example.test' },
        ...(identityMode === 'verified' ? [alias] : identityMode === 'duplicate' ? [alias, { ...alias, id: 'I3' }] : [])]
      : args.ids === null ? [{ id: 'D1', role: 'drafts' }, { id: 'S1', role: 'sent' }]
      : [{ id: 'F1', role: junk ? 'junk' : 'inbox' }];
    return Response.json({ methodResponses: [[method, { accountId: 'A1', list: values, notFound: [] }, tag]] });
  });
  const input = { account: 'A1', emailId: 'M1' };
  try {
    await assert.rejects(host.harness.behavior.callRpc('unsubscribeMessage', input), { code: 'forbidden' });
    assert.deepEqual(await invoke('unsubscribeMessage', { ...input, account: 'A2' }), { status: 'account_missing' });
    assert.deepEqual(await invoke('unsubscribeMessage', input), { status: 'ok', mailbox: 'primary@example.test', mime: mime.toString('base64') });
    assert.equal(identityReads, 0);
    for (const [mode, proof] of [['verified', 'private-alias@example.test'], ['missing', undefined],
      ['duplicate', undefined], ['other_account', 'identity_unavailable']]) {
      identityMode = mode;
      const read = await invoke('unsubscribeMessage', { ...input, contextualRecipient: true });
      assert.equal(read.contextualRecipient, proof);
    }
    assert.equal(identityReads, 4);
    submissionAvailable = false;
    const limited = await invoke('unsubscribeMessage', { ...input, contextualRecipient: true });
    assert.equal(limited.contextualRecipient, 'identity_unavailable');
    assert.equal(identityReads, 4);
    submissionAvailable = true;
    junk = true;
    assert.deepEqual(await invoke('unsubscribeMessage', input), { status: 'ineligible' });
    const request = { account: 'A1', from: 'primary@example.test', to: 'leave@example.test', subject: 'Unsubscribe', body: '' };
    await assert.rejects(host.harness.behavior.callRpc('sendUnsubscribeMail', request), { code: 'forbidden' });
    await assert.rejects(host.harness.behavior.callRpc('sendUnsubscribeMail', request,
      { experimental_caller: { kind: 'plugin', pluginId: 'other' } }), { code: 'forbidden' });
    assert.equal(sent, 0);
    assert.deepEqual(await invoke('sendUnsubscribeMail', request), { status: 'request_sent', draftMayRemain: false });
    assert.deepEqual(await invoke('sendUnsubscribeMail',
      { account: 'A1', from: 'private-alias@example.test', to: 'leave@example.test', subject: 'Unsubscribe', body: '' }), { status: 'needs_user' });
    policyUnavailable = true;
    assert.deepEqual(await invoke('sendUnsubscribeMail', request), { status: 'request_sent', draftMayRemain: false });
    assert.deepEqual([downloaded, sent], [6, 2]);
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /SECRET_JMAP|PRIVATE_UNSUBSCRIBE_MESSAGE|primary@example|private-alias/);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('contextual alias proof uses existing MCP reads only after independent account and exact message checks', async t => {
  const mail = 'urn:ietf:params:jmap:mail';
  const submission = 'urn:ietf:params:jmap:submission';
  const accountId = 'u1234abcd';
  const alias = 'private-alias@example.test';
  const exact = { id: 'Mfixture', threadId: 'Tfixture', messageId: ['private-message@example.test'], receivedAt: '2026-01-02T12:00:00Z' };
  const mime = Buffer.from('Subject: PRIVATE_UNSUBSCRIBE_MESSAGE\r\n\r\nSynthetic body.');
  for (const [mode, expected, diagnostic, expectedCalls] of [
    ['without_submission', alias, 'unsubscribe_jmap_identity capability_missing', ['read_email', 'list_labels', 'list_identities']],
    ['denied', alias, 'unsubscribe_jmap_identity identity_method_denied', ['read_email', 'list_labels', 'list_identities']],
    ['read_only', alias, '', []],
    ['different_email', 'identity_unavailable', 'unsubscribe_mcp_identity source_message_mismatch', ['read_email']],
    ['different_inbox', 'identity_unavailable', 'unsubscribe_mcp_identity inbox_mismatch', ['read_email', 'list_labels']],
    ['conflicting_lists', 'identity_unavailable', 'unsubscribe_mcp_identity unavailable', ['read_email', 'list_labels']],
    ['ambiguous_identity', undefined, '', ['read_email', 'list_labels', 'list_identities']],
  ]) await t.test(mode, async () => {
    const h = createFakePluginHost({ pluginId: 'fastmail', settings: { jmapApiToken: 'SECRET_JMAP' } });
    const db = h.bb.storage.database();
    db.prepare('CREATE TABLE fastmail_oauth (id INTEGER PRIMARY KEY, value TEXT NOT NULL)').run();
    db.prepare('INSERT INTO fastmail_oauth VALUES (1, ?)').run(JSON.stringify({ tokens: { access_token: 'SECRET_MCP' } }));
    const calls = [];
    const tools = ['read_email', 'list_labels', 'list_identities'].map(name => ({ name, inputSchema: { type: 'object' } }));
    const connect = () => ({ client: { connect: async () => {}, close: async () => {}, request: async () => ({ tools }),
      callTool: async ({ name, arguments: args }) => {
        calls.push(name);
        if (name === 'read_email') {
          assert.deepEqual(args, { id: exact.id });
          return { structuredContent: mode === 'different_email' ? { ...exact, threadId: 'other' } : exact, content: [] };
        }
        if (name === 'list_labels') {
          const items = [{ id: mode === 'different_inbox' ? 'other' : 'INBOX', role: 'inbox', parentId: null }];
          const textItems = mode === 'conflicting_lists' ? [{ ...items[0], id: 'PRIVATE_CONFLICT' }] : items;
          return { structuredContent: { items }, content: [{ type: 'text', text: JSON.stringify(textItems) }] };
        }
        assert.equal(name, 'list_identities');
        return { structuredContent: mode === 'ambiguous_identity' ? [{ email: alias }, { email: alias }] : [{ email: alias }], content: [] };
      },
    }, transport: { close: async () => {} } });
    const hasSubmission = ['denied', 'read_only'].includes(mode);
    await plugin(h.bb, connect, async (url, init) => {
      assert.equal(init.headers.Authorization, 'Bearer SECRET_JMAP');
      if (url.endsWith('/session')) return Response.json({
        username: 'primary@example.test', apiUrl: 'https://api.fastmail.com/jmap/api/',
        downloadUrl: 'https://download.fastmailusercontent.com/jmap/download/{accountId}/{blobId}/{name}?type={type}',
        primaryAccounts: { [mail]: accountId }, accounts: { [accountId]: { isPersonal: true, isReadOnly: true,
          accountCapabilities: { [mail]: {}, ...(hasSubmission ? { [submission]: {} } : {}) } } },
      });
      if (url.includes('/download/')) return new Response(mime);
      const { using, methodCalls: [[method, args, tag]] } = JSON.parse(init.body);
      assert.equal(args.accountId, accountId);
      const response = payload => Response.json({ methodResponses: [[method, { accountId, ...payload }, tag]] });
      if (method === 'Identity/get') {
        assert.ok(hasSubmission);
        assert.ok(using.includes(submission));
        if (mode === 'denied') return Response.json({ methodResponses: [['error', { type: 'forbidden', description: 'PRIVATE_PROVIDER_ERROR' }, tag]] });
        return response({ list: [{ id: 'identity', email: alias }], notFound: [] });
      }
      assert.ok(!using.includes(submission));
      if (method === 'Mailbox/query') {
        assert.deepEqual(args.filter, { role: 'inbox' });
        return response({ ids: ['INBOX'] });
      }
      if (method === 'Mailbox/get') return response({ list: [{ id: 'SCREENER', role: null }], notFound: [] });
      assert.equal(method, 'Email/get');
      assert.deepEqual(args.ids, [exact.id]);
      return response({ list: [{ ...exact, blobId: 'B1', size: mime.length, keywords: {}, mailboxIds: { SCREENER: true },
        to: [{ email: alias }] }], notFound: [] });
    });
    try {
      const result = await h.harness.behavior.callRpc('unsubscribeMessage', { account: accountId, emailId: exact.id, contextualRecipient: true },
        { experimental_caller: { kind: 'plugin', pluginId: 'email-unsubscribe' } });
      assert.equal(result.status, 'ok');
      assert.equal(result.contextualRecipient, expected);
      assert.deepEqual(calls, expectedCalls);
      const logs = JSON.stringify(h.harness.inspection.logEntries);
      if (diagnostic) assert.ok(logs.includes(diagnostic), diagnostic);
      assert.doesNotMatch(logs, /SECRET_|PRIVATE_|example\.test|Mfixture|u1234abcd|https:/);
    } finally { await h.harness.lifecycle.dispose(); }
  });
});

test('Fastmail verifies archived bytes and binds a unique thread in the exact archive account', async () => {
  const host = createFakePluginHost({ pluginId: 'fastmail', settings: { jmapApiToken: 'SECRET_JMAP' } });
  const caller = { experimental_caller: { kind: 'plugin', pluginId: 'msgvault' } };
  const mail = 'urn:ietf:params:jmap:mail';
  const accountId = 'u1234abcd';
  const rfcMessageId = 'same@example.test';
  const mime = Buffer.from('Message-ID: <' + rfcMessageId + '>\r\nSubject: Same subject\r\n\r\nPRIVATE_FIXTURE');
  const other = Buffer.from(mime.toString().replace('PRIVATE_FIXTURE', 'Different text'));
  const input = { accountId, rfcMessageId, sha256: createHash('sha256').update(mime).digest('hex') };
  let mode = 'unique';
  await plugin(host.bb, () => assert.fail('No MCP connection is needed'), async (url, options) => {
    if (url.endsWith('/session')) return Response.json({
      username: 'primary@example.test', apiUrl: 'https://api.fastmail.com/jmap/api/',
      downloadUrl: 'https://download.fastmailusercontent.com/jmap/download/{accountId}/{blobId}/{name}?type={type}',
      primaryAccounts: { [mail]: accountId }, accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [mail]: {} } } },
    });
    const bytes = mode === 'different' || (mode !== 'ambiguous' && url.includes('/B2/')) ? other : mime;
    if (url.includes('/download/')) return new Response(bytes);
    const [method, args, tag] = JSON.parse(options.body).methodCalls[0];
    assert.equal(args.accountId, accountId);
    const reply = data => Response.json({ methodResponses: [[method, { accountId, ...data }, tag]] });
    if (method === 'Email/query') {
      assert.deepEqual(args.filter, { header: ['Message-ID', rfcMessageId] });
      assert.equal(args.limit, 5);
      if (mode === 'failure') return new Response('PRIVATE_FIXTURE', { status: 403 });
      return reply({ ids: ['M1', 'M2'], position: 0, total: 2 });
    }
    assert.equal(method, 'Email/get');
    return reply({ notFound: [], list: ['M1', 'M2'].map((id, i) => ({
      id, threadId: 'T' + (i + 1), blobId: 'B' + (i + 1), messageId: [rfcMessageId],
      size: mode === 'different' || (mode !== 'ambiguous' && i) ? other.length : mime.length,
    })) });
  });
  const resolve = (value = input) => host.harness.behavior.callRpc('emailArchiveConversation', value, caller);
  try {
    await assert.rejects(host.harness.behavior.callRpc('emailArchiveConversation', input), { code: 'forbidden' });
    assert.deepEqual(await resolve(), {
      status: 'verified', url: 'https://app.fastmail.com/mail/Archive/T1.M1?u=1234abcd',
    });
    mode = 'different';
    assert.deepEqual(await resolve(), { status: 'unresolved' });
    mode = 'ambiguous';
    assert.deepEqual(await resolve(), { status: 'ambiguous' });
    await assert.rejects(resolve({ ...input, accountId: 'u00000000' }), /Fastmail archive read failed/);
    mode = 'failure';
    await assert.rejects(resolve(), /Fastmail archive read failed/);
    const logs = JSON.stringify(host.harness.inspection.logEntries);
    assert.match(logs, /archive_conversation http_status=403/);
    assert.doesNotMatch(logs, /PRIVATE_FIXTURE|SECRET_JMAP|same@example/);
  } finally { await host.harness.lifecycle.dispose(); }
});
