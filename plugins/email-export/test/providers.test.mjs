import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { extractText } from 'unpdf';
import exporter from '../dist/server.js';
import fastmailPlugin from '../../fastmail/dist/server.js';
import gmailPlugin from '../../google-workspace/dist/server.js';
import { SCOPES } from '../../google-workspace/core/auth.mjs';
import { original } from './fixtures.mjs';

const method = 'emailExportOriginalV1';
const caller = pluginId => ({ experimental_caller: { kind: 'plugin', pluginId } });
const gmail = { provider: 'gmail', account: 'gmail@example.test', messageId: 'abc1' };
const fastmail = { provider: 'fastmail', account: 'u1234abcd', messageId: 'M1' };
const jmapUsername = 'jmap@example.test';
const secret = 'synthetic-provider-secret';
const threadId = 'thr_synthetic123';
const location = (hostId, storageRootPath) => ({ hostId, storageRootPath });

async function google() {
  const host = createFakePluginHost({ pluginId: 'google-workspace', appUrl: 'https://bb.example.test',
    settings: { clientId: 'synthetic-id', clientSecret: secret } });
  const state = { requests: 0, bytes: original(), responseId: gmail.messageId, httpStatus: 200 };
  await gmailPlugin(host.bb, {
    mcp: { discover: async () => [], listTools: async () => ({ tools: [] }), close: async () => {} },
    oauth: {
      authorizationUrl: ({ state }) => 'https://accounts.google.com/?state=' + state,
      exchange: async () => ({ access_token: secret, refresh_token: secret, expires_in: 3600, scope: SCOPES.join(' ') }),
      identity: async () => ({ sub: 'verified-subject', email: gmail.account, email_verified: true }),
    },
    gmailFetch: async (url, init) => {
      state.requests++;
      const target = new URL(url);
      assert.equal(target.origin + target.pathname, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/' + gmail.messageId);
      assert.equal(target.searchParams.get('format'), 'raw');
      assert.deepEqual(init.headers, { Authorization: 'Bearer ' + secret });
      assert.equal(init.redirect, 'error');
      assert.equal(init.method, undefined);
      if (state.httpStatus !== 200) return new Response('synthetic-private-body', { status: state.httpStatus });
      if (state.stalled) return new Response(state.stalled());
      return Response.json({ id: state.responseId, raw: state.raw ?? state.bytes.toString('base64url') });
    },
  });
  const { url } = await host.harness.behavior.callRpc('beginConnect');
  const res = await host.harness.behavior.fetchHttp('GET', '/callback?state=' + new URL(url).searchParams.get('state') + '&code=synthetic-code');
  assert.equal(res.status, 303);
  assert.equal((await host.harness.behavior.callRpc('status')).accounts[0].email, gmail.account);
  return { host, state };
}

async function jmap() {
  const host = createFakePluginHost({ pluginId: 'fastmail', settings: { jmapApiToken: secret } });
  const db = host.bb.storage.database();
  db.exec('CREATE TABLE fastmail_oauth (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT INTO fastmail_oauth VALUES (1, ?)').run(JSON.stringify({ tokens: { access_token: 'mcp-' + secret } }));
  const evidence = { id: fastmail.messageId, threadId: 'T1', messageId: ['synthetic@example.test'], receivedAt: '2026-06-01T12:00:00Z' };
  const state = { requests: [], bytes: original(), evidence, accountId: fastmail.account, notFound: false, denied: false };
  const connect = () => ({
    client: {
      connect: async () => {}, close: async () => {},
      request: async () => ({ tools: [{ name: 'search_email', inputSchema: { type: 'object' } }] }),
      callTool: async ({ name }) => {
        assert.equal(name, 'search_email');
        return { structuredContent: { results: [evidence], hasMore: false }, content: [] };
      },
    }, transport: { close: async () => {} },
  });
  const coreMail = 'urn:ietf:params:jmap:mail';
  await fastmailPlugin(host.bb, connect, async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer ' + secret);
    assert.equal(init.redirect, 'error');
    if (url.endsWith('/session')) {
      state.requests.push('session');
      if (state.denied) return new Response('synthetic-private-body', { status: 403 });
      return Response.json({ username: jmapUsername, apiUrl: 'https://api.fastmail.com/jmap/api/',
        downloadUrl: 'https://api.fastmail.com/jmap/download/{accountId}/{blobId}/{name}?type={type}',
        primaryAccounts: { [coreMail]: state.accountId },
        accounts: { [state.accountId]: { isPersonal: true, accountCapabilities: { [coreMail]: {} } } },
      });
    }
    if (url.endsWith('/api/')) {
      state.requests.push('metadata');
      const [name, args, tag] = JSON.parse(init.body).methodCalls[0];
      assert.deepEqual([name, args.accountId, args.ids], ['Email/get', fastmail.account, [fastmail.messageId]]);
      const result = {
        accountId: state.responseAccount ?? fastmail.account,
        list: state.notFound ? [] : [{ ...state.evidence, blobId: 'B1', size: state.size ?? state.bytes.length }],
        notFound: state.notFound ? [fastmail.messageId] : [],
      };
      return Response.json({ methodResponses: [[name, result, tag]] });
    }
    state.requests.push('blob');
    assert.match(url, /\/u1234abcd\/B1\/message\.eml\?type=message%2Frfc822$/);
    assert.equal(init.method, 'GET');
    if (state.stalled) return new Response(state.stalled());
    return new Response(state.bytes, { headers: { 'Content-Type': 'message/rfc822' } });
  });
  return { host, state, async observe() {
    const result = await host.harness.behavior.callAgentTool('fastmail_call_tool', { name: 'search_email', arguments: {} });
    assert.equal(result.isError, undefined);
  } };
}

async function exportHost(t, invokeRpc, primaryHost = 'host_fixture') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'email-export-test-')));
  const host = createFakePluginHost({ pluginId: 'email-export', sdk: {
    plugins: { callRpc: invokeRpc },
    system: { config: async () => ({ primaryHostId: primaryHost }) },
    threads: { storageLocation: async input => {
      assert.equal(input.threadId, threadId);
      return location('host_fixture', root);
    } },
  } });
  await exporter(host.bb);
  t.after(async () => { await host.harness.lifecycle.dispose(); await rm(root, { recursive: true, force: true }); });
  return { host, root,
    async run(selection, signal = new AbortController().signal) {
      const result = await host.harness.behavior.callAgentTool('email_export_pdf', selection, { threadId, signal });
      return JSON.parse(result.content[0].text);
    },
  };
}

for (const [name, settings, setup] of [['gmail', gmail, google], ['fastmail', fastmail, jmap]]) {
  test(name + ' provider to searchable PDF using all built handlers and no Xero', async t => {
    const provider = await setup();
    t.after(() => provider.host.harness.lifecycle.dispose());
    await provider.observe?.();
    const e = await exportHost(t, args => {
      assert.equal(args.pluginId, name === 'gmail' ? 'google-workspace' : 'fastmail');
      assert.equal(args.method, method);
      return provider.host.harness.behavior.callRpc(args.method, args.input, caller('email-export'));
    });
    const result = await e.run(settings);
    assert.equal(result.status, 'saved', JSON.stringify(result));
    assert.equal(result.verified, true);
    assert.deepEqual(result.storage, { host: 'bb-server', threadId });
    assert.equal(result.source.originalSha256, createHash('sha256').update(provider.state.bytes).digest('hex'));
    assert.equal(result.source.mailbox, name === 'gmail' ? gmail.account : jmapUsername);
    assert.equal(result.source.accountId, name === 'fastmail' ? fastmail.account : undefined);
    assert.equal(result.source.messageId, settings.messageId);
    assert.equal(result.absolutePath, join(e.root, result.path));
    const bytes = await readFile(result.absolutePath);
    assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal((await stat(result.absolutePath)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(join(e.root, result.path, '..')), ['message.pdf']);
    const { text } = await extractText(new Uint8Array(bytes), { mergePages: true });
    assert.match(text, /Original MIME SHA-256/);
    assert.match(text, /synthetic@example.test/);
    assert.match(text, /Café/);
    assert.match(text, /CAD 34.50/);
    if (result.fallbackReason === 'renderer_unavailable' && process.env.EMAIL_EXPORT_REQUIRE_CHROME !== '1') {
      t.diagnostic('The host cannot verify sandboxed Chrome. Original plaintext was exported and verified.');
      assert.equal(result.exportMethod, 'original_plaintext');
      assert.match(text, /in original plaintext/);
    } else {
      assert.equal(result.exportMethod, 'sanitized_original_html', JSON.stringify(result));
      assert.equal(result.inlineImages, 1);
      assert.equal(result.omittedImages, 4);
      assert.match(bytes.toString('latin1'), /\/Subtype\s*\/Image/);
      assert.match(text, /Selected HTML branch/);
      assert.doesNotMatch(text, /OLD_ALTERNATIVE|ATTACHED_HTML|SCRIPT_SENTINEL|EVENT_SENTINEL|SVG_SENTINEL|in original plaintext/);
    }
    assert.doesNotMatch(JSON.stringify(result), /Content-Type|<html>|synthetic-provider-secret/);
    const second = await e.run(settings);
    assert.equal(second.status, 'saved');
    assert.notEqual(second.path, result.path);
  });
}

test('exact provider RPC rejects other callers, absent evidence, wrong identities, missing, oversize and malformed responses', async t => {
  const g = await google();
  const f = await jmap();
  t.after(async () => { await g.host.harness.lifecycle.dispose(); await f.host.harness.lifecycle.dispose(); });
  const target = ({ account, messageId }) => ({ account, messageId });
  function call(provider, selection, who = 'email-export') {
    return provider.host.harness.behavior.callRpc(method, target(selection), who ? caller(who) : undefined);
  }
  for (const [provider, selection] of [[g, gmail], [f, fastmail]]) {
    for (const who of [null, 'msgvault', 'email', 'inbox-zero', 'xero'])
      await assert.rejects(call(provider, selection, who), /Only Email Export/);
    await assert.rejects(provider.host.harness.behavior.callRpc('emailArchiveMessage',
      { accountId: provider === g ? 'verified-subject' : selection.account, messageId: selection.messageId }, caller('email-export')), /Only MsgVault/);
  }
  assert.equal(g.state.requests, 0);
  assert.equal((await call(g, { ...gmail, account: 'unknown@example.test' })).status, 'access_missing');
  assert.equal(g.state.requests, 0);
  g.state.responseId = 'c0ffee';
  assert.equal((await call(g, gmail)).status, 'mismatch');
  g.state.responseId = gmail.messageId;
  g.state.raw = 'AB';
  assert.equal((await call(g, gmail)).status, 'malformed');
  delete g.state.raw;
  g.state.bytes = Buffer.alloc(4 * 1024 * 1024 + 1);
  assert.equal((await call(g, gmail)).status, 'too_large');
  g.state.httpStatus = 404;
  assert.equal((await call(g, gmail)).status, 'missing');
  g.state.httpStatus = 403;
  assert.equal((await call(g, gmail)).status, 'access_missing');

  assert.equal((await call(f, fastmail)).status, 'selection_unverified');
  assert.deepEqual(f.state.requests, []);
  await f.observe();
  assert.equal((await call(f, { ...fastmail, account: 'u9999abcd' })).status, 'mismatch');
  assert.deepEqual(f.state.requests, ['session']);
  f.state.evidence = { ...f.state.evidence, threadId: 'T-other' };
  assert.equal((await call(f, fastmail)).status, 'mismatch');
  assert.deepEqual(f.state.requests, ['session', 'session', 'metadata']);
  f.state.evidence = { ...f.state.evidence, threadId: 'T1' };
  f.state.responseAccount = 'u9999abcd';
  assert.equal((await call(f, fastmail)).status, 'mismatch');
  delete f.state.responseAccount;
  f.state.notFound = true;
  assert.equal((await call(f, fastmail)).status, 'missing');
  f.state.notFound = false;
  f.state.size = 4 * 1024 * 1024 + 1;
  assert.equal((await call(f, fastmail)).status, 'too_large');
  assert.ok(!f.state.requests.includes('blob'));
  f.state.size = f.state.bytes.length + 1;
  assert.equal((await call(f, fastmail)).status, 'malformed');
  f.state.denied = true;
  assert.equal((await call(f, fastmail)).status, 'access_missing');
  for (const h of [g.host, f.host]) {
    const logs = JSON.stringify(h.harness.inspection.logEntries);
    assert.match(logs, /export_mime/);
    assert.doesNotMatch(logs, /example.test|synthetic-private-body|synthetic-provider-secret|T-other|M1|c0ffee/);
  }
});

test('the agent tool verifies thread storage first and refuses bad provider data, Xero fields and cancellation', async t => {
  const originalMime = original('plaintext').toString('base64');
  let sent = 0, data = originalMime, messageId = gmail.messageId;
  const transport = () => {
    sent++;
    return { status: 'ok', mailbox: gmail.account, messageId, mime: data };
  };
  const remote = await exportHost(t, transport, 'another_host');
  assert.equal((await remote.run(gmail)).status, 'unsupported_storage');
  assert.equal(sent, 0);
  const e = await exportHost(t, transport);
  const { status, exportMethod, absolutePath } = await e.run(gmail);
  assert.equal(status, 'saved');
  assert.equal(exportMethod, 'original_plaintext');
  const { text } = await extractText(new Uint8Array(await readFile(absolutePath)), { mergePages: true });
  assert.match(text, /Café receipt CAD 34.50/);
  await assert.rejects(e.run({ ...gmail, invoiceId: 'unused' }));
  const saved = await readdir(e.root);
  messageId = 'other';
  assert.equal((await e.run(gmail)).status, 'mismatch');
  messageId = gmail.messageId;
  data = Buffer.from('malformed original').toString('base64');
  assert.equal((await e.run(gmail)).status, 'malformed');
  assert.equal((await e.run(gmail, AbortSignal.abort())).status, 'cancelled');
  assert.deepEqual(await readdir(e.root), saved);

  const controller = new AbortController();
  const pending = await exportHost(t, ({ signal }) => new Promise((_resolve, reject) => {
    controller.abort();
    reject(signal.reason);
  }));
  assert.equal((await pending.run(gmail, controller.signal)).status, 'cancelled');
  assert.deepEqual(await readdir(pending.root), []);
});

test('disposal cancels stalled original-response streams in both provider adapters', async () => {
  for (const [selection, setup] of [[gmail, google], [fastmail, jmap]]) {
    const provider = await setup();
    await provider.observe?.();
    const { promise: requested, resolve: started } = Promise.withResolvers();
    let cancelled = false;
    provider.state.stalled = () => new ReadableStream({
      start() { started(); },
      cancel() { cancelled = true; },
    });
    const read = provider.host.harness.behavior.callRpc(method,
      { account: selection.account, messageId: selection.messageId }, caller('email-export'));
    await requested;
    await provider.host.harness.lifecycle.dispose();
    assert.equal((await read).status, 'cancelled');
    assert.equal(cancelled, true);
  }
});
