import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost, makePluginAgentConfigurationContext } from '@get-bb/plugin-sdk/testing';
import plugin from '../../dist/server.js';
import { MemoryMcp } from '../../testing/memory-mcp.mjs';
import { SCOPES } from '../../core/auth.mjs';
import { tools, richResult } from '../support/mcp-fixture.mjs';

async function world(settings = { clientId: 'existing-web-client', clientSecret: 'SECRET_CLIENT' }, ports = {}) {
  const host = createFakePluginHost({ pluginId: 'google-workspace', appUrl: 'https://bb.example', settings });
  const mcp = new MemoryMcp({ tools, handler: () => richResult });
  const oauth = {
    authorizationUrl(fields) { const u = new URL('https://accounts.google.com/o/oauth2/v2/auth'); for (const [k,v] of Object.entries(fields)) u.searchParams.set(k, Array.isArray(v) ? v.join(' ') : v); return u.toString(); },
    exchange: async () => ({ access_token: 'SECRET_ACCESS', refresh_token: 'SECRET_REFRESH', expires_in: 3600, scope: SCOPES.join(' ') }),
    refresh: async () => ({ access_token: 'REFRESHED_ACCESS', expires_in: 3600 }),
    identity: async () => ({ sub: 'alice-id', email: 'alice@example.test', email_verified: true }),
  };
  await plugin(host.bb, { mcp, oauth, ...ports });
  const rpc = (method, input = null) => host.harness.behavior.callRpc(method, input);
  const selected = () => host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
  return { host, mcp, oauth, rpc, selected,
    async connect() {
      const { url } = await rpc('beginConnect');
      return host.harness.behavior.fetchHttp('GET', '/callback?state=' + new URL(url).searchParams.get('state') + '&code=SECRET_CODE');
    },
    close: () => host.harness.lifecycle.dispose(),
  };
}

test('BB owns the combined connection and independent callback, without an upstream login', async () => {
  const w = await world();
  try {
    const status = await w.rpc('status');
    assert.equal(status.configured, true);
    assert.equal(status.redirectUri, 'https://bb.example/api/v1/plugins/google-workspace/http/callback');
    assert.deepEqual(status.accounts, []);
    assert.deepEqual(w.mcp.calls, []);
    const response = await w.connect();
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/settings/plugins/google-workspace');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.doesNotMatch(response.headers.get('location'), /SECRET|state=|code=/);
    const connected = await w.rpc('status');
    assert.deepEqual(connected.accounts, [{ subject: 'alice-id', email: 'alice@example.test' }]);
    assert.doesNotMatch(JSON.stringify(connected), /SECRET/);
  } finally { await w.close(); }
});
test('Gmail write is forwarded once with no BB approval or custom planning step', async () => {
  const w = await world();
  try {
    await w.connect(); w.mcp.calls.length = 0;
    const send = (await w.selected()).tools.find(t => t.name.startsWith('gworkspace_send_gmail_message_'));
    assert.ok(send);
    const result = await w.host.harness.behavior.callAgentTool(send.name, { account: 'alice@example.test', to: 'recipient@example.test', body: 'Hello' });
    assert.deepEqual(result.content, richResult.content.concat([{ type: 'text', text: JSON.stringify(richResult.structuredContent) }]));
    assert.deepEqual(w.mcp.calls, [{ method: 'callTool', token: 'SECRET_ACCESS', call: { name: 'send_gmail_message', arguments: { to: 'recipient@example.test', body: 'Hello' } } }]);
    assert.deepEqual(w.host.harness.inspection.pendingInteractions, []);
  } finally { await w.close(); }
});
test('generic call path has the same account routing and result contract', async () => {
  const w = await world();
  try {
    await w.connect();
    const list = JSON.parse((await w.host.harness.behavior.callAgentTool('gworkspace_list_tools', {})).content[0].text);
    assert.ok(list.some(t => t.upstream === 'send_gmail_message'));
    const result = await w.host.harness.behavior.callAgentTool('gworkspace_call_tool', { name: 'modify_doc_text', arguments: { account: 'alice@example.test', document_id: 'doc', text: 'New text' } });
    assert.notEqual(result.isError, true);
    assert.equal(w.mcp.calls.at(-1).call.name, 'modify_doc_text');
  } finally { await w.close(); }
});
test('the Drive uploader exposes local artifact guidance and forwards original workbook bytes and metadata', async () => {
  const mcp = new MemoryMcp({ tools: [{
    name: 'create_drive_file',
    description: 'Create a Drive file',
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(['file_name', 'folder_id', 'mime_type', 'content_mime_type',
        'base64_content', 'base64_sha256'].map(name => [name, { type: 'string' }])),
      required: ['file_name'],
    },
  }] });
  const w = await world(undefined, { mcp });
  try {
    await w.connect();
    const upload = (await w.selected()).tools.find(t => t.name.startsWith('gworkspace_create_drive_file_'));
    assert.match(upload.instructions, /separate user request to transfer/);
    assert.match(upload.instructions, /including any required review/);
    assert.match(upload.instructions, /Stop on refusal or missing access/);
    assert.ok(mcp.calls.every(call => call.method === 'listTools'));

    const bytes = Buffer.from([0x50, 0x4b, 0, 0xff]);
    const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const args = {
      file_name: 'Budget.xlsx', folder_id: 'folder-test', mime_type: mimeType,
      content_mime_type: mimeType, base64_content: bytes.toString('base64'), base64_sha256: sha256,
    };
    const response = await w.host.harness.behavior.callAgentTool(upload.name, { account: 'alice@example.test', ...args });
    assert.notEqual(response.isError, true);
    assert.deepEqual(mcp.calls.filter(call => call.method === 'callTool'), [{
      method: 'callTool', token: 'SECRET_ACCESS', call: { name: 'create_drive_file', arguments: args },
    }]);
  } finally { await w.close(); }
});
const suggestionTool = 'gworkspace_list_doc_suggestion_attributions';
const suggestionInput = { account: 'alice@example.test', document_id: 'abc' };
const readSuggestions = (w, input = suggestionInput) => w.host.harness.behavior.callAgentTool(suggestionTool, input);

test('Docs suggestion attribution uses the selected account and returns only verified suggestion metadata', async () => {
  let calls = 0;
  const w = await world(undefined, { docsFetch: async (value, options) => {
    calls++;
    const url = new URL(value);
    assert.equal(url.origin + url.pathname, 'https://docs.googleapis.com/v1/documents/abc');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      commentsViewMode: 'COMMENTS_VIEW_MODE_INCLUDED',
      suggestionsViewMode: 'SUGGESTIONS_INLINE',
      includeTabsContent: 'true',
      fields: 'documentId,suggestions(suggestionId,headPost(author(displayName,anonymous)),status)',
    });
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer SECRET_ACCESS');
    return Response.json({
      documentId: 'abc', title: 'PRIVATE_TITLE', body: { text: 'PRIVATE_BODY' },
      comments: [{ content: 'PRIVATE_COMMENT' }],
      suggestions: [
        { suggestionId: 's1', status: 'OPEN', headPost: { author: { displayName: 'Reviewer A', user: 'PRIVATE_USER' }, content: 'PRIVATE_POST' } },
        { suggestionId: 's2', status: 'ACCEPTED', headPost: { author: { anonymous: true, displayName: 'PRIVATE_ANONYMOUS' } } },
        { suggestionId: 's3', status: 'REJECTED', replies: [{ author: { displayName: 'PRIVATE_REPLY' } }] },
      ],
    });
  } });
  try {
    await w.connect();
    w.oauth.identity = async () => ({ sub: 'bob-id', email: 'bob@example.test', email_verified: true });
    w.oauth.exchange = async () => ({ access_token: 'OTHER_ACCESS', refresh_token: 'OTHER_REFRESH', expires_in: 3600, scope: SCOPES.join(' ') });
    await w.connect();
    assert.ok((await w.selected()).tools.some(tool => tool.name === suggestionTool));
    assert.equal((await readSuggestions(w, { ...suggestionInput, account: 'other@example.test' })).isError, true);
    assert.equal(calls, 0);
    const result = await readSuggestions(w, { ...suggestionInput, account: 'ALICE@example.test' });
    assert.equal(calls, 1);
    assert.deepEqual(JSON.parse(result.content[0].text), { documentId: 'abc', suggestions: [
      { suggestionId: 's1', status: 'OPEN', authorDisplayName: 'Reviewer A', attribution: 'available' },
      { suggestionId: 's2', status: 'ACCEPTED', authorDisplayName: null, attribution: 'anonymous' },
      { suggestionId: 's3', status: 'REJECTED', authorDisplayName: null, attribution: 'unavailable' },
    ] });
  } finally { await w.close(); }
});

test('Docs suggestion errors remain distinct from an empty result and omit provider content from diagnostics', async () => {
  let reply;
  const w = await world(undefined, { docsFetch: async () => reply() });
  try {
    await w.connect();
    const failures = [
      [() => new Response('PRIVATE_PROVIDER', { status: 401 }), 'authorization', /Reconnect the selected account/],
      [() => new Response('PRIVATE_PROVIDER SECRET_ACCESS', { status: 403 }), 'docs_forbidden', /permission|denied/],
      [() => new Response('PRIVATE_PROVIDER', { status: 404 }), 'docs_not_found', /could not find/],
      [() => new Response('PRIVATE_PROVIDER', { status: 429 }), 'docs_rate_limited', /rate-limited/],
      [() => new Response('PRIVATE_PROVIDER', { status: 500 }), 'provider_error', /could not be verified/],
      [() => { throw new Error('PRIVATE_TRANSPORT SECRET_ACCESS'); }, 'docs_transport', /could not be verified/],
      [() => new Response('PRIVATE_JSON'), 'docs_invalid_response', /could not be verified/],
      [() => Response.json({ documentId: 'PRIVATE_WRONG_DOCUMENT' }), 'docs_invalid_response', /could not be verified/],
      [() => Response.json({ documentId: 'abc', suggestions: [{ suggestionId: 's1' }, { suggestionId: 's1' }] }), 'docs_invalid_response', /could not be verified/],
      [() => Response.json({ documentId: 'abc', suggestions: [{ headPost: { author: { displayName: 'PRIVATE_UNVERIFIED' } } }] }), 'docs_invalid_response', /could not be verified/],
    ];
    for (const [providerReply, diagnostic, guidance] of failures) {
      reply = providerReply;
      const result = await readSuggestions(w);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, guidance);
      const logs = JSON.stringify(w.host.harness.inspection.logEntries.at(-1));
      assert.match(logs, new RegExp('docs_suggestion_read ' + diagnostic));
      assert.doesNotMatch(logs + JSON.stringify(result), /PRIVATE_|SECRET_|alice@example/);
    }
    reply = () => Response.json({ documentId: 'abc' });
    const empty = await readSuggestions(w);
    assert.deepEqual(JSON.parse(empty.content[0].text), { documentId: 'abc', suggestions: [] });
  } finally { await w.close(); }
});

test('tool and discovery failures produce bounded diagnostics without provider or token content', async () => {
  const w = await world();
  try {
    await w.connect();
    w.mcp.handler = () => { throw new Error('PRIVATE_CONTENT SECRET_ACCESS SECRET_CODE'); };
    const call = (name) => w.host.harness.behavior.callAgentTool('gworkspace_call_tool', {
      name, arguments: { account: 'alice@example.test' },
    });
    const result = await call('modify_doc_text');
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CONTENT|SECRET/);
    w.mcp.handler = () => { throw Object.assign(new Error('PRIVATE_CONTENT'), { workspaceBoundary: 'mcp_connect', status: 401 }); };
    const authFailure = await call('modify_doc_text');
    assert.equal(authFailure.isError, true);
    assert.match(authFailure.content[0].text, /authorization is unavailable/);
    await call('PRIVATE_CONTENT');
    w.mcp.listTools = async () => { throw new Error('PRIVATE_CONTENT SECRET_REFRESH'); };
    assert.deepEqual(await w.rpc('refresh'), { ready: false });
    assert.equal((await w.selected()).tools.length, 5, 'only built-in tools remain after failed discovery');
    const logs = JSON.stringify(w.host.harness.inspection.logEntries);
    assert.match(logs, /tool_call authorization boundary=mcp_connect http_status=401 tool=modify_doc_text/);
    assert.match(logs, /catalogue_discovery/);
    assert.doesNotMatch(logs, /PRIVATE_CONTENT|SECRET|alice@example|recipient@example/);
  } finally { await w.close(); }
});
test('removing Workspace account disables its tools without calling other plugins', async () => {
  const w = await world();
  try {
    await w.connect();
    await w.rpc('removeAccount', { subject: 'alice-id' });
    assert.deepEqual((await w.rpc('status')).accounts, []);
    assert.equal((await w.selected()).tools.length, 5);
    assert.deepEqual(w.host.harness.sdk.callsTo('plugins.callRpc'), []);
  } finally { await w.close(); }
});
test('Workspace connects with its saved Web client without another plugin', async () => {
  const w = await world();
  try {
    assert.equal(new URL((await w.rpc('beginConnect')).url).searchParams.get('client_id'), 'existing-web-client');
    await w.connect();
    assert.equal((await w.rpc('status')).accounts.length, 1);
    assert.deepEqual(w.host.harness.sdk.callsTo('plugins.callRpc'), []);
  } finally { await w.close(); }
});
test('unknown account gives useful feedback before any provider call', async () => {
  const w = await world();
  try {
    await w.connect(); w.mcp.calls.length = 0;
    const result = await w.host.harness.behavior.callAgentTool('gworkspace_call_tool', { name: 'send_gmail_message', arguments: { account: 'unknown@example.test' } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /account is unavailable/);
    assert.deepEqual(w.mcp.calls, []);
  } finally { await w.close(); }
});

test('cancelled reconnect offers recovery without removing the connected account', async () => {
  const w = await world();
  try {
    await w.connect();
    const before = (await w.rpc('status')).accounts;
    const { url } = await w.rpc('beginReconnect', { subject: 'alice-id' });
    const response = await w.host.harness.behavior.fetchHttp('GET', '/callback?state=' + new URL(url).searchParams.get('state') + '&error=access_denied');
    assert.equal(response.status, 400);
    assert.match(await response.text(), /Back to Workspace/);
    assert.deepEqual((await w.rpc('status')).accounts, before);
  } finally { await w.close(); }
});

test('invalid callback is rejected and secrets are never logged', async () => {
  const w = await world();
  try {
    const response = await w.host.harness.behavior.fetchHttp('GET', '/callback?state=UNKNOWN_STATE&code=SECRET_CODE');
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('location'), null);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    const html = await response.text();
    assert.match(html, /name="viewport"/);
    assert.match(html, /<main>/);
    assert.match(html, /href="\/settings\/plugins\/google-workspace"/);
    assert.doesNotMatch(html, /UNKNOWN_STATE|SECRET_CODE/);
    assert.doesNotMatch(JSON.stringify(w.host.harness.inspection.logEntries), /UNKNOWN_STATE|SECRET/);
  } finally { await w.close(); }
});

async function checkArchiveReads(pluginId) {
  const requests = [];
  let rejected = false;
  let raw = Buffer.from('PRIVATE_GMAIL_BODY').toString('base64url');
  const w = await world(undefined, { gmailFetch: async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.deepEqual(init.headers, { Authorization: 'Bearer SECRET_ACCESS' });
    requests.push(new URL(url));
    if (rejected) return new Response('PRIVATE_GMAIL_BODY', { status: 403 });
    if (requests.at(-1).pathname.endsWith('/messages')) {
      return Response.json({ messages: [{ id: 'm1' }], nextPageToken: 'next' });
    }
    return Response.json({ id: 'm1', raw });
  } });
  const caller = { experimental_caller: { kind: 'plugin', pluginId } };
  const call = (method, input) => w.host.harness.behavior.callRpc(method, input, caller);
  try {
    await w.connect();
    await assert.rejects(w.rpc('emailArchiveAccounts'), { code: 'forbidden' });
    await assert.rejects(w.host.harness.behavior.callRpc('emailArchiveAccounts', null, {
      experimental_caller: { kind: 'plugin', pluginId: 'email-unsubscribe' },
    }), { code: 'forbidden' });
    let accounts = await call('emailArchiveAccounts', null);
    assert.deepEqual(accounts, [{ id: 'alice-id', email: 'alice@example.test' }]);
    assert.deepEqual(await call('emailArchivePage', { accountId: 'alice-id', cursor: null }), { ids: ['m1'], next: 'next' });
    const message = await call('emailArchiveMessage', { accountId: 'alice-id', messageId: 'm1' });
    assert.equal(Buffer.from(message.mime, 'base64').toString(), 'PRIVATE_GMAIL_BODY');
    assert.equal(requests[0].host, 'gmail.googleapis.com');
    assert.equal(requests[0].searchParams.get('includeSpamTrash'), 'true');
    assert.equal(requests[1].searchParams.get('format'), 'raw');
    const largeMime = Buffer.alloc(12 * 1024 * 1024 + 1, 'binary content\xff');
    raw = largeMime.toString('base64url') + '==';
    const largeMessage = await call('emailArchiveMessage', { accountId: 'alice-id', messageId: 'm1' });
    assert.equal(largeMessage.status, 'ok');
    assert.ok(Buffer.from(largeMessage.mime, 'base64').equals(largeMime));
    rejected = true;
    await assert.rejects(call('emailArchivePage', { accountId: 'alice-id', cursor: 'next' }), /Gmail archive read failed/);
    rejected = false;
    raw = undefined;
    await assert.rejects(call('emailArchiveMessage', { accountId: 'alice-id', messageId: 'm1' }), /Gmail archive read failed/);
    raw = 'PRIVATE_GMAIL_BODY!';
    await assert.rejects(call('emailArchiveMessage', { accountId: 'alice-id', messageId: 'm1' }), /Gmail archive read failed/);
    const logs = JSON.stringify(w.host.harness.inspection.logEntries);
    assert.match(logs, /archive_page authorization/);
    assert.match(logs, /archive_message raw_missing/);
    assert.match(logs, /archive_message raw_invalid/);
    assert.doesNotMatch(logs, /PRIVATE_GMAIL_BODY|SECRET|alice/);
    await w.rpc('removeAccount', { subject: 'alice-id' });
    accounts = await call('emailArchiveAccounts', null);
    assert.deepEqual(accounts, []);
    await assert.rejects(call('emailArchivePage', { accountId: 'alice-id', cursor: null }), /Gmail archive read failed/);
    assert.equal(requests.length, 6);
  } finally { await w.close(); }
}

for (const pluginId of ['email', 'msgvault']) {
  test(`${pluginId} reuses the exact Gmail connection with read-only calls and safe failures`, () => checkArchiveReads(pluginId));
}

const correspondenceUrl = 'https://mail.google.com/mail/?authuser=alice%40example.test#all/beef';
const threadMessage = (id, labelIds) => ({
  id: String(id), threadId: 'beef', labelIds, internalDate: String(1000 * id),
  payload: { headers: [{ name: 'From', value: 'Sender ' + id }, { name: 'Subject', value: 'Workshop' }] },
});
const threadMessages = [
  threadMessage(1, ['INBOX', 'UNREAD']), threadMessage(2, ['UNREAD', 'Label_1']), threadMessage(3, undefined),
  threadMessage(4, ['DRAFT', 'UNREAD']), threadMessage(5, ['TRASH', 'UNREAD']), threadMessage(6, ['SPAM', 'UNREAD']),
];
const asThread = messages => Response.json({ id: 'beef', messages });
const correspondenceRead = (w, url = correspondenceUrl) => w.host.harness.behavior.callRpc(
  'gmailConversationStatus', { url }, { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } },
);

test('GTD reads complete metadata for an exact Gmail conversation in its connected mailbox', async () => {
  let calls = 0;
  const w = await world(undefined, { gmailFetch: async (value, options) => {
    calls++;
    const url = new URL(value);
    assert.equal(url.pathname, '/gmail/v1/users/me/threads/beef');
    assert.equal(url.searchParams.get('format'), 'metadata');
    assert.deepEqual(url.searchParams.getAll('metadataHeaders'), ['From', 'Subject']);
    assert.equal(options.method, undefined);
    return asThread(threadMessages);
  } });
  try {
    await w.connect();
    await assert.rejects(w.rpc('gmailConversationStatus', { url: correspondenceUrl }), /Only GTD/);
    assert.deepEqual(await correspondenceRead(w, 'https://mail.google.com/mail/u/0/#all/beef'), { status: 'unsupported' });
    assert.deepEqual(await correspondenceRead(w, 'https://mail.google.com/mail/?authuser=wrong%40example.test#all/beef'), { status: 'account_missing' });
    assert.equal(calls, 0);
    assert.deepEqual(await correspondenceRead(w), {
      status: 'ok', unread: 2, sender: 'Sender 3', latestAt: '1970-01-01T00:00:03.000Z',
    });
    const resolved = await w.host.harness.behavior.callAgentTool('gworkspace_resolve_gmail_thread_url', { account: 'alice@example.test', threadId: 'beef' });
    assert.deepEqual(JSON.parse(resolved.content[0].text), { url: correspondenceUrl, subject: 'Workshop' });
  } finally { await w.close(); }
});

test('a Gmail metadata failure stays unknown and Retry-After suppresses repeat requests', async () => {
  let calls = 0;
  const w = await world(undefined, { gmailFetch: async () => {
    calls++;
    if (calls === 1) return asThread([{ ...threadMessages[0], internalDate: undefined, private: 'PRIVATE_SENTINEL' }]);
    return new Response('PRIVATE_SENTINEL', { status: 429, headers: { 'Retry-After': '120' } });
  } });
  try {
    await w.connect();
    for (let i = 0; i < 3; i++) assert.deepEqual(await correspondenceRead(w), { status: 'unavailable' });
    assert.equal(calls, 2);
    const logs = JSON.stringify(w.host.harness.inspection.logEntries);
    assert.match(logs, /correspondence_read/);
    assert.doesNotMatch(logs, /PRIVATE_SENTINEL|SECRET|alice@example/);
  } finally { await w.close(); }
});

test('Email Unsubscribe can read and send only through the selected Gmail connection', async () => {
  let reads = 0, sends = 0;
  const mime = Buffer.from('Subject: PRIVATE_UNSUBSCRIBE_MESSAGE\r\n\r\nTest');
  const w = await world(undefined, { gmailFetch: async (value, options) => {
    const url = new URL(value);
    assert.equal(url.origin, 'https://gmail.googleapis.com');
    assert.equal(options.headers.Authorization, 'Bearer SECRET_ACCESS');
    if (options.method === 'POST') {
      sends++;
      assert.equal(url.pathname, '/gmail/v1/users/me/messages/send');
      assert.match(Buffer.from(JSON.parse(options.body).raw, 'base64url').toString(), /From: alice@example.test\r\nTo: leave@example.test/);
      return Response.json({ id: 'sent1' });
    }
    reads++;
    assert.equal(url.pathname, '/gmail/v1/users/me/messages/target1');
    if (reads === 2) return new Response('PRIVATE_UNSUBSCRIBE_MESSAGE', { status: 403 });
    return Response.json({ id: 'target1', labelIds: ['INBOX'], raw: mime.toString('base64url') });
  } });
  const input = { account: 'alice@example.test', emailId: 'target1' };
  const caller = { experimental_caller: { kind: 'plugin', pluginId: 'email-unsubscribe' } };
  const invoke = (method, data) => w.host.harness.behavior.callRpc(method, data, caller);
  try {
    await w.connect();
    await assert.rejects(w.rpc('unsubscribeMessage', input), { code: 'forbidden' });
    assert.deepEqual(await invoke('unsubscribeMessage', { ...input, account: 'elsewhere@example.test' }), { status: 'account_missing' });
    assert.deepEqual(await invoke('unsubscribeMessage', input), { status: 'ok', mailbox: input.account, mime: mime.toString('base64') });
    await assert.rejects(invoke('unsubscribeMessage', input), /Gmail unsubscribe provider request/);
    const mail = { account: input.account, from: input.account, to: 'leave@example.test', subject: 'unsubscribe', body: '' };
    assert.deepEqual(await invoke('sendUnsubscribeMail', { ...mail, from: 'other@example.test' }), { status: 'needs_user' });
    assert.deepEqual(await invoke('sendUnsubscribeMail', mail), { status: 'request_sent' });
    assert.deepEqual([reads, sends], [2, 1]);
    assert.doesNotMatch(JSON.stringify(w.host.harness.inspection.logEntries), /PRIVATE_UNSUBSCRIBE_MESSAGE|SECRET_ACCESS|alice@example/);
  } finally { await w.close(); }
});

test('Gmail attaches only an exact archived message in the selected account and verified thread', async () => {
  const rfcMessageId = 'same@example.test';
  const mime = Buffer.from('Message-ID: <' + rfcMessageId + '>\r\nSubject: Same subject\r\n\r\nPRIVATE_FIXTURE');
  const other = Buffer.from(mime.toString().replace('PRIVATE_FIXTURE', 'Different text'));
  const input = { accountId: 'alice-id', rfcMessageId, sha256: createHash('sha256').update(mime).digest('hex') };
  let mode = 'unique';
  const w = await world(undefined, { gmailFetch: async url => {
    const target = new URL(url);
    if (target.pathname.endsWith('/messages')) {
      assert.equal(target.searchParams.get('q'), 'rfc822msgid:<' + rfcMessageId + '>');
      assert.equal(target.searchParams.get('includeSpamTrash'), 'true');
      if (mode === 'failure') return new Response('PRIVATE_FIXTURE', { status: 403 });
      return Response.json({ messages: [{ id: '11', threadId: 'aa' }, { id: '22', threadId: 'bb' }],
        ...(mode === 'paged' ? { nextPageToken: 'next' } : {}) });
    }
    const id = target.pathname.split('/').at(-1);
    if (target.searchParams.get('format') === 'raw') {
      const raw = mode === 'different' || (id === '22' && mode !== 'ambiguous') ? other : mime;
      return Response.json({ id, threadId: id === '11' ? 'aa' : 'bb', raw: raw.toString('base64url') });
    }
    assert.equal(id, 'aa');
    return Response.json({ id, messages: [{ id: mode === 'moved' ? '33' : '11', threadId: id, internalDate: '1000' }] });
  } });
  const caller = { experimental_caller: { kind: 'plugin', pluginId: 'msgvault' } };
  const resolve = (value = input) => w.host.harness.behavior.callRpc('emailArchiveConversation', value, caller);
  try {
    await w.connect();
    await assert.rejects(w.rpc('emailArchiveConversation', input), { code: 'forbidden' });
    assert.deepEqual(await resolve(), { status: 'verified', url: 'https://mail.google.com/mail/?authuser=alice%40example.test#all/aa' });
    for (const [next, status] of [['different', 'unresolved'], ['ambiguous', 'ambiguous'], ['paged', 'ambiguous'], ['moved', 'unresolved']]) {
      mode = next;
      assert.deepEqual(await resolve(), { status });
    }
    assert.deepEqual(await resolve({ ...input, accountId: 'other-id' }), { status: 'unavailable' });
    mode = 'failure';
    await assert.rejects(resolve(), /Gmail archive read failed/);
    const logs = JSON.stringify(w.host.harness.inspection.logEntries);
    assert.match(logs, /archive_conversation authorization/);
    assert.doesNotMatch(logs, /PRIVATE_FIXTURE|SECRET_ACCESS|same@example/);
  } finally { await w.close(); }
});

test('Inbox Zero reschedules or answers an invitation in the exact Google account with conditional writes and read-back', async () => {
  const events = new Map([
    ['trip', { id: 'trip', etag: '"1"', summary: 'Museum trip', start: { dateTime: '2026-12-10T10:00:00-07:00', timeZone: 'America/Vancouver' },
      end: { dateTime: '2026-12-10T12:00:00-07:00', timeZone: 'America/Vancouver' }, organizer: { email: 'alice@example.test', self: true } }],
    ['invite', { id: 'invite', etag: '"1"', summary: 'Planning', start: { dateTime: '2026-12-11T09:00:00-07:00' },
      end: { dateTime: '2026-12-11T10:00:00-07:00' }, organizer: { email: 'host@example.test' },
      attendees: [{ email: 'host@example.test', organizer: true, responseStatus: 'accepted' },
        { email: 'alice@example.test', self: true, responseStatus: 'needsAction' }] }],
  ]);
  const writes = [];
  const w = await world(undefined, { calendarFetch: async (url, init) => {
    const target = new URL(url);
    assert.equal(target.host, 'www.googleapis.com');
    assert.equal(init.redirect, 'error');
    if (target.pathname === '/calendar/v3/calendars/primary') return Response.json({ timeZone: 'America/Vancouver' });
    const row = events.get(decodeURIComponent(target.pathname.split('/').at(-1)));
    if (init.method === 'GET') return row ? Response.json(row) : new Response('', { status: 404 });
    assert.equal(init.method, 'PATCH');
    if (init.headers['if-match'] !== row.etag) return new Response('', { status: 412 });
    const body = JSON.parse(init.body);
    writes.push({ id: row.id, body, sendUpdates: target.searchParams.get('sendUpdates') });
    const offset = value => ({ dateTime: value.dateTime + '-07:00', timeZone: value.timeZone });
    Object.assign(row, body.start ? { start: offset(body.start), end: offset(body.end) } : body, { etag: '"' + (Number(row.etag.slice(1, -1)) + 1) + '"' });
    return Response.json(row);
  } });
  const caller = { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } };
  const call = (method, input) => w.host.harness.behavior.callRpc(method, input, caller);
  try {
    await w.connect();
    const account = 'alice@example.test';
    await assert.rejects(w.host.harness.behavior.callRpc('inboxZeroGoogleEventState', { account, eventId: 'trip' },
      { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } }), { code: 'forbidden' });
    const trip = await call('inboxZeroGoogleEventState', { account, eventId: 'trip' });
    assert.deepEqual(trip.events[0], { eventId: 'trip', calendarId: 'primary', title: 'Museum trip', start: '2026-12-10T10:00:00',
      timeZone: 'America/Vancouver', duration: 'PT2H', organizer: account, organizerSelf: true, attendeeCount: 0, etag: '"1"' });
    const change = { account, eventId: 'trip', title: 'Museum trip', start: '2026-12-10T11:00', timeZone: 'America/Vancouver', duration: 'PT2H' };
    assert.deepEqual(await call('inboxZeroGoogleEventWrite', { ...change, expected: '0'.repeat(64) }), { state: 'changed' });
    assert.deepEqual(writes, []);
    assert.deepEqual(await call('inboxZeroGoogleEventWrite', { ...change, expected: trip.proof }), { state: 'confirmed', eventId: 'trip' });
    assert.deepEqual(writes[0], { id: 'trip', sendUpdates: 'none', body: {
      start: { dateTime: '2026-12-10T11:00:00', timeZone: 'America/Vancouver' }, end: { dateTime: '2026-12-10T13:00:00', timeZone: 'America/Vancouver' } } });
    const invite = await call('inboxZeroGoogleInviteState', { account, eventId: 'invite' });
    assert.deepEqual(invite.self, { email: account, status: 'needsAction' });
    assert.deepEqual(await call('inboxZeroGoogleInviteReply', { account, eventId: 'invite', response: 'accepted', expected: invite.proof }),
      { state: 'confirmed', eventId: 'invite' });
    assert.equal(writes[1].sendUpdates, 'all');
    assert.equal(writes[1].body.attendees.find(person => person.self).responseStatus, 'accepted');
    assert.equal(writes[1].body.attendees.find(person => !person.self).responseStatus, 'accepted');
    const answered = await call('inboxZeroGoogleInviteState', { account, eventId: 'invite' });
    assert.deepEqual(await call('inboxZeroGoogleInviteReply', { account, eventId: 'invite', response: 'accepted', expected: answered.proof }),
      { state: 'confirmed', eventId: 'invite' });
    assert.equal(writes.length, 2, 'an existing response is not sent again');
    // Another connected address is not the invited attendee.
    assert.equal((await call('inboxZeroGoogleInviteState', { account: 'other@example.test', eventId: 'invite' }).catch(error => error)).message,
      'Google Calendar could not be read. Check the Google Workspace connection.');
    assert.doesNotMatch(JSON.stringify(w.host.harness.inspection.logEntries), /SECRET|alice/);
  } finally { await w.close(); }
});
