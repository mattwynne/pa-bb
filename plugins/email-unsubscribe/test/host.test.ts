import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import type { WebRequest } from '../web.ts';

test('agent tool reports the signature blocker with safe guidance and no fallback', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'email-unsubscribe', agentSkillIds: ['email-unsubscribe'] });
  const mailbox = 'reader@example.com';
  const mime = Buffer.from([
    'From: lists@example.com', `To: ${mailbox}`,
    'List-Unsubscribe: <https://example.com/remove?token=PRIVATE_LINK_TOKEN>, <mailto:leave@example.com>',
    'List-Unsubscribe-Post: List-Unsubscribe=One-Click', 'Content-Type: text/html', '',
    '<a href="https://example.com/footer">Unsubscribe</a> PRIVATE_MAIL_BODY',
  ].join('\r\n')).toString('base64');
  const calls: string[] = [];
  harness.sdk.stub('plugins.callRpc', ({ method }: { method: string }) => {
    calls.push(method);
    return { status: 'ok', mailbox, mime };
  });
  plugin(bb, {
    verify: async () => { throw new Error('PRIVATE_LOOKUP_DETAIL'); },
    web: async () => assert.fail('Unexpected web request'),
  });
  try {
    const result = JSON.stringify(await harness.behavior.callAgentTool(
      'email_unsubscribe', { provider: 'gmail', account: mailbox, emailId: 'fixture' },
    ));
    assert.match(result, /needs_user.*one_click.*one_click_signature_unverified/);
    assert.match(result, /subscription settings page you already trust/);
    assert.deepEqual(calls, ['unsubscribeMessage']);
    assert.deepEqual(harness.inspection.sdk.callsTo('threads.spawn'), []);
    const logs = JSON.stringify(harness.inspection.logEntries);
    assert.match(logs, /one_click verification_unavailable/);
    for (const output of [result, logs])
      assert.doesNotMatch(output, /PRIVATE_LOOKUP_DETAIL|PRIVATE_MAIL_BODY|PRIVATE_LINK_TOKEN|example\.com/);
  } finally { await harness.lifecycle.dispose(); }
});

test('agent tool routes by provider and keeps a durable receipt for an uncertain send', async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'email-unsubscribe', agentSkillIds: ['email-unsubscribe'] });
  const inbox = 'reader@example.com';
  const mime = Buffer.from(
    `To: ${inbox}\r\nList-Unsubscribe: <mailto:remove@example.com>\r\n\r\nPRIVATE_MAIL_BODY\r\n`,
  ).toString('base64');
  let sends = 0;
  harness.sdk.stub('plugins.callRpc', ({ method, pluginId }: { method: string; pluginId: string }) => {
    assert.equal(pluginId, 'google-workspace');
    if (method === 'unsubscribeMessage') return { status: 'ok', mailbox: inbox, mime };
    assert.equal(method, 'sendUnsubscribeMail');
    sends++;
    throw new Error('PRIVATE_MAIL_BODY:SECRET_CREDENTIAL');
  });
  plugin(bb);
  try {
    assert.deepEqual(await harness.behavior.callRpc('status', null),
      { browser: 'bb_subthread', reviewedWeb: 'bounded_https_form', reviewedMailto: true,
        stoppedFormRecovery: true, legacyStoppedFormRecovery: 'website_approval', reviewedWebsiteForm: 'exact_target', contextualReview: true,
        contextualEvidenceDiagnostics: true, redirectReview: true,
        activeAttempts: 0, pendingPageReviews: 0, pendingMailtoReviews: 0, pendingBrowserJobs: 0 });
    const use = (account: string) => harness.behavior.callAgentTool('email_unsubscribe', { provider: 'gmail', account, emailId: 'msg1' });
    const first = await use(inbox);
    assert.match(JSON.stringify(first), /send_unverified/);
    assert.deepEqual(await use(inbox.toUpperCase()), first);
    assert.equal(sends, 1);
    const logs = JSON.stringify(harness.inspection.logEntries);
    assert.match(logs, /mailto send_unverified/);
    assert.doesNotMatch(logs, /PRIVATE_MAIL_BODY|SECRET_CREDENTIAL|reader@example/);
  } finally { await harness.lifecycle.dispose(); }
});

const parentId = 'thr_parent';
const childId = 'thr_child';
const projectId = 'proj_example';
const environmentId = 'env_example';
const hostId = 'host_example';
const recipient = 'reader@example.com';
const url = 'https://mail.example.com/leave?token=PRIVATE_LINK_TOKEN';
const child = makeThreadResponse({ id: childId, parentThreadId: parentId, projectId, status: 'active' });

test('Fastmail offers a signed mailto only for review and submits it once after exact approval', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { dkimSign } = await import('mailauth');
  const { verifyListIdentity, verifyOneClick } = await import('../message.ts');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ format: 'jwk' }).x!;
  const publicKeyValue = Buffer.from(key, 'base64url').toString('base64');
  const lookup = async () => [[`v=DKIM1; k=ed25519; p=${publicKeyValue}`]];
  const unsigned = Buffer.from([
    'From: Newsletter <offers@example.com>', `To: ${recipient}`, 'List-ID: Offers <offers.example.com>',
    `List-Unsubscribe: <${url}>, <mailto:leave@example.com?subject=unsubscribe>`,
    'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
    'Authentication-Results: mx1.messagingengine.com; dkim=pass header.d=example.com', 'X-ME-VSSU: SYNTHETIC',
    '', 'SYNTHETIC_MAIL_BODY', '',
  ].join('\r\n'));
  async function signed(headerList: string) {
    const { signatures } = await dkimSign(unsigned, { strict: true, headerList, signatureData: [{
      signingDomain: 'example.com', selector: 'mail', canonicalization: 'relaxed/relaxed',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }] });
    assert.ok(signatures);
    return Buffer.concat([Buffer.from(signatures), unsigned]).toString('base64');
  }
  let mime = unsigned.toString('base64');
  let sends = 0;
  const { bb, harness } = createFakePluginHost({ pluginId: 'email-unsubscribe', sdk: { plugins: {
    callRpc({ pluginId, input, method }) {
      assert.equal(pluginId, 'fastmail');
      if (method === 'unsubscribeMessage') return { status: 'ok', mailbox: recipient, mime };
      assert.equal(method, 'sendUnsubscribeMail');
      assert.deepEqual(input, { account: 'u10203040', from: recipient, to: 'leave@example.com', subject: 'unsubscribe', body: '' });
      sends++;
      return { status: 'request_sent' };
    },
  } } });
  plugin(bb, {
    verifyList: (raw, signal, _lookup, headers) => verifyListIdentity(raw, signal, lookup, headers),
    verify: (raw, signal, _lookup, headers) => verifyOneClick(raw, signal, lookup, headers),
    web: async () => assert.fail('The one-click URL was contacted'),
  });
  const use = async (extra = {}, threadId = parentId) => {
    const response = await harness.behavior.callAgentTool('email_unsubscribe',
      { provider: 'fastmail', account: 'u10203040', emailId: 'Mfixture', ...extra }, { threadId, projectId });
    assert.equal(typeof response, 'object');
    if (typeof response === 'string' || !response.content[0] || response.content[0].type !== 'text') assert.fail();
    return JSON.parse(response.content[0].text);
  };
  try {
    const missing = await use();
    assert.equal(missing.signatureIssue, 'no_dkim_signature');
    assert.equal(missing.reviewedMailto, undefined);
    mime = await signed('From:List-Unsubscribe:List-ID');
    const preview = await use();
    assert.equal(preview.signatureIssue, 'insufficient_header_coverage');
    assert.deepEqual(preview.reviewedMailto, { id: preview.reviewedMailto.id, listId: 'offers.example.com', from: recipient, to: 'leave@example.com' });
    assert.doesNotMatch(JSON.stringify(preview), /PRIVATE_LINK_TOKEN|SYNTHETIC_MAIL_BODY/);
    const approval = { mailtoReviewId: preview.reviewedMailto.id };
    assert.equal((await use(approval, childId)).reason, 'mailto_review_unavailable');
    assert.equal((await use({ ...approval, emailId: 'Melsewhere' })).reason, 'mailto_review_unavailable');
    const approvedMime = mime;
    mime = await signed('From:List-Unsubscribe');
    assert.equal((await use(approval)).reason, 'mailto_review_unavailable');
    assert.equal((await use()).reviewedMailto, undefined);
    assert.equal(sends, 0);
    mime = approvedMime;
    const applied = await use(approval);
    assert.deepEqual(applied, { status: 'request_sent', method: 'mailto', reason: 'email_sent' });
    assert.deepEqual(await use(approval), applied);
    assert.deepEqual(await use(), applied);
    assert.equal(sends, 1);
    assert.deepEqual(harness.inspection.sdk.callsTo('threads.spawn'), []);
    assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /PRIVATE_LINK_TOKEN|SYNTHETIC_MAIL_BODY|example\.com/);
  } finally { await harness.lifecycle.dispose(); }
});

test('unexpected one-click responses keep bounded public evidence and prevent replay', async t => {
  const cases = [
    { status: 302, diagnostics: { httpStatus: 302, responseClass: 'redirect' } },
    { status: 403, diagnostics: { httpStatus: 403, responseClass: 'client_error' } },
    { status: 502, diagnostics: { httpStatus: 502, responseClass: 'server_error' } },
    { status: 600, diagnostics: { responseClass: 'unknown' } },
  ];
  for (const { status, diagnostics } of cases) {
    await t.test(`response ${status}`, async () => {
      const mime = Buffer.from(
        `To: ${recipient}\r\nList-Unsubscribe: <${url}>, <mailto:remove@example.com>\r\n` +
        'List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\r\nSYNTHETIC_MAIL_BODY\r\n',
      ).toString('base64');
      const readMessage = ({ method }: { method: string }) => {
        assert.equal(method, 'unsubscribeMessage');
        return { status: 'ok', mailbox: recipient, mime };
      };
      let { bb, harness } = createFakePluginHost({
        pluginId: 'email-unsubscribe', agentSkillIds: ['email-unsubscribe'],
        sdk: { plugins: { callRpc: readMessage } },
      });
      const response = {
        status, html: 'SYNTHETIC_RESPONSE_BODY', location: 'https://redirect.example.com/?token=SYNTHETIC_REDIRECT',
        headers: { 'set-cookie': 'SYNTHETIC_COOKIE', 'retry-after': 'SYNTHETIC_HEADER' },
      };
      const requests: string[] = [];
      const web: WebRequest = async (_url, _signal, body) => {
        requests.push(String(body));
        return response;
      };
      const ports = { web, verify: async () => 'verified' as const };
      const use = () => harness.behavior.callAgentTool('email_unsubscribe', { provider: 'gmail', account: recipient, emailId: 'synthetic' });
      plugin(bb, ports);
      try {
        const expected = { status: 'unverified', method: 'one_click', reason: 'unexpected_post_response',
          diagnostics: { ...diagnostics, nextStep: 'manual_confirmation' } };
        const first = await use();
        assert.deepEqual(first, { content: [{ type: 'text', text: JSON.stringify(expected) }] });
        const evidence = 'one_click unexpected_post_response ' + diagnostics.responseClass +
          ('httpStatus' in diagnostics ? ` ${status}` : '');
        assert.deepEqual(harness.inspection.logEntries, [{ level: 'warn', message: `Email Unsubscribe ${evidence}` }]);
        ({ harness } = await harness.lifecycle.reload(next => plugin(next, ports)));
        assert.deepEqual(await use(), first);
        assert.deepEqual(requests, ['List-Unsubscribe=One-Click']);
        assert.equal(harness.inspection.sdk.callsTo('threads.spawn').length, 0);
      } finally { await harness.lifecycle.dispose(); }
    });
  }
});

function browserFixture({ spawnError = false, deliveredTo = recipient } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: 'email-unsubscribe', agentSkillIds: ['email-unsubscribe'] });
  let jobId = '';
  let spawnCount = 0;
  let earlyAccess: ReturnType<typeof harness.behavior.callAgentTool> | undefined;
  const mime = Buffer.from(`From: lists@mail.example.com\r\nTo: ${deliveredTo}\r\nList-Unsubscribe: <${url}>\r\n\r\nTest message\r\n`).toString('base64');
  harness.sdk.stub('plugins.callRpc', () => ({ status: 'ok', mailbox: recipient, mime }));
  harness.sdk.stub('threads.get', () => makeThreadResponse({ id: parentId, projectId, environmentId, providerId: 'codex', canSpawnChild: true }));
  harness.sdk.stub('environments.get', () => ({ hostId }));
  harness.sdk.stub('threads.spawn', (input: { pluginMetadata: { unsubscribeJob: string }; prompt: string; parentThreadId: string;
    parentNotifications: string; environment: object }) => {
    spawnCount++;
    jobId = input.pluginMetadata.unsubscribeJob;
    assert.equal(input.parentThreadId, parentId);
    assert.equal(input.parentNotifications, 'auto');
    assert.deepEqual(input.environment, { type: 'reuse', environmentId });
    assert.ok(input.prompt.includes(jobId));
    assert.doesNotMatch(input.prompt, /PRIVATE_LINK_TOKEN|reader@example/);
    if (spawnError) throw Error('PRIVATE_LINK_TOKEN');
    earlyAccess = harness.behavior.callAgentTool('email_unsubscribe_browser_job', { jobId }, { threadId: childId, projectId });
    return child;
  });
  plugin(bb, { web: async () => ({ status: 200, html: '<form><script></script></form>' }) });
  const call = async (name: string, input: object, threadId = childId) => {
    const result = await harness.behavior.callAgentTool(name, input, { threadId, projectId });
    assert.equal(typeof result, 'object');
    if (typeof result === 'string') throw new Error('Expected the structured tool result');
    return result;
  };
  return {
    harness, call, jobId: () => jobId, spawnCount: () => spawnCount, earlyAccess: () => earlyAccess,
    use: () => call('email_unsubscribe', { provider: 'gmail', account: recipient, emailId: 'm1' }, parentId),
  };
}

test('interactive mail starts one child and shares the link only with the exact child', async () => {
  const fx = browserFixture();
  try {
    const pending = await fx.use();
    assert.match(JSON.stringify(pending), /in_progress.*thr_child/);
    assert.doesNotMatch(JSON.stringify(pending), /PRIVATE_LINK_TOKEN|reader@example/);
    assert.deepEqual(await fx.use(), pending);
    assert.equal(fx.spawnCount(), 1);
    const jobId = fx.jobId();
    const link = await fx.earlyAccess();
    assert.match(JSON.stringify(link), /PRIVATE_LINK_TOKEN/);
    assert.match(JSON.stringify(link), /host_example/);
    assert.equal((await fx.call('email_unsubscribe_browser_job', { jobId })).isError, true);
    assert.equal((await fx.call('email_unsubscribe_browser_finish', { jobId, status: 'confirmed', reason: 'sender_confirmed' }, parentId)).isError, true);
    assert.equal((await fx.call('email_unsubscribe_browser_finish', { jobId, status: 'confirmed', reason: 'sender_confirmed' }, 'thr_other')).isError, true);
    const result = await fx.call('email_unsubscribe_browser_finish', { jobId, status: 'confirmed', reason: 'sender_confirmed' });
    assert.equal(result.isError, undefined);
    assert.match(JSON.stringify(await fx.use()), /confirmed.*sender_confirmed.*thr_child/);
    assert.equal(fx.spawnCount(), 1);
  } finally { await fx.harness.lifecycle.dispose(); }
});

test('a child ending without a receipt leaves an unverified result and no repeat spawn', async () => {
  const fx = browserFixture();
  try {
    await fx.use();
    await fx.earlyAccess();
    await fx.harness.behavior.emitThreadEvent('thread.idle', { thread: child, lastAssistantText: 'PRIVATE_LINK_TOKEN' });
    assert.equal((await fx.call('email_unsubscribe_browser_finish', {
      jobId: fx.jobId(), status: 'confirmed', reason: 'sender_confirmed',
    })).isError, true);
    assert.match(JSON.stringify(await fx.use()), /unverified.*browser_ended_without_result/);
    assert.doesNotMatch(JSON.stringify(fx.harness.inspection.logEntries), /PRIVATE_LINK_TOKEN/);
    assert.equal(fx.spawnCount(), 1);
  } finally { await fx.harness.lifecycle.dispose(); }
});

test('an uncertain spawn is recorded and further calls cannot start a duplicate child', async () => {
  const fx = browserFixture({ spawnError: true });
  try {
    const result = await fx.use();
    assert.match(JSON.stringify(result), /unverified.*subthread_start_unverified/);
    assert.deepEqual(await fx.use(), result);
    assert.equal(fx.spawnCount(), 1);
    assert.equal((await fx.call('email_unsubscribe_browser_job', { jobId: fx.jobId() })).isError, true);
    assert.doesNotMatch(JSON.stringify(fx.harness.inspection.logEntries), /PRIVATE_LINK_TOKEN/);
  } finally { await fx.harness.lifecycle.dispose(); }
});

test('a tokenized browser job omits an unverified delivery address and records its explicit blocker', async () => {
  const fx = browserFixture({ deliveredTo: 'unverified-alias@example.com' });
  try {
    assert.match(JSON.stringify(await fx.use()), /in_progress/);
    const job = await fx.earlyAccess();
    assert.match(JSON.stringify(job), /PRIVATE_LINK_TOKEN/);
    assert.doesNotMatch(JSON.stringify(job), /unverified-alias|reader@example|recipient/);
    const status = await fx.call('email_unsubscribe_browser_finish', {
      jobId: fx.jobId(), status: 'needs_user', reason: 'recipient_unverified',
    });
    assert.equal(status.isError, undefined);
    assert.match(JSON.stringify(await fx.use()), /needs_user.*recipient_unverified/);
    assert.equal(fx.spawnCount(), 1);
  } finally { await fx.harness.lifecycle.dispose(); }
});

test('subscription review requires the exact authenticated source, verifies on confirmation and keeps the uncertain receipt', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { dkimSign } = await import('mailauth');
  const { verifyListIdentity, verifyOneClick } = await import('../message.ts');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = publicKey.export({ type: 'pkcs1', format: 'der' }).toString('base64');
  const record = 'v=DKIM1; k=rsa; p=' + key;
  const lookup = async (name: string) => {
    assert.equal(name, 'mail._domainkey.example.com');
    return [[record.slice(0, 255), record.slice(255)]];
  };
  async function signed(headers: string) {
    const raw = Buffer.from([
      'From: School lists <lists@example.com>', 'To: student@example.org',
      'List-ID: School news <news.example.com>', 'List-Unsubscribe: <https://example.com/leave?token=SYNTHETIC_TOKEN>, <mailto:leave@example.com>',
      'List-Unsubscribe-Post: List-Unsubscribe=One-Click', '', 'SYNTHETIC_MAIL_BODY', '',
    ].join('\r\n'));
    const signature = await dkimSign(raw, { strict: true, headerList: headers, signatureData: [{
      signingDomain: 'example.com', selector: 'mail', canonicalization: 'relaxed/relaxed',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    }] });
    return Buffer.concat([Buffer.from(signature.signatures), raw]).toString('base64');
  }
  const valid = await signed('From:List-ID:List-Unsubscribe:List-Unsubscribe-Post');
  let mime = await signed('From:List-Unsubscribe:List-Unsubscribe-Post');
  const target = { account: 'u10203040', emailId: 'Mfixture' };
  const authorized = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
  const initial = createFakePluginHost({ pluginId: 'email-unsubscribe', sdk: { plugins: {
    callRpc({ pluginId, input, method }) {
      assert.equal(pluginId, 'fastmail');
      assert.equal(method, 'unsubscribeMessage');
      assert.deepEqual(input, target);
      return { status: 'ok', mailbox: 'student@example.org', mime };
    },
  } } });
  let harness = initial.harness;
  let calls = 0;
  const ports: NonNullable<Parameters<typeof plugin>[1]> = {
    verifyList: (raw, signal, _lookup, headers) => verifyListIdentity(raw, signal, lookup, headers),
    verify: (raw, signal, _lookup, headers) => verifyOneClick(raw, signal, lookup, headers),
    web: async (_url: URL, _signal: AbortSignal, post?: URLSearchParams) => {
      assert.equal(String(post), 'List-Unsubscribe=One-Click');
      calls++;
      return { status: 403, html: 'SYNTHETIC_RESPONSE_BODY' };
    },
  };
  plugin(initial.bb, ports);
  const inspect = () => harness.behavior.callRpc('unsubscribeReviewInspect', target, authorized) as Promise<{
    candidate: { listId: string; method: string; fingerprint: string } | null; receipt?: { status: string };
  }>;
  try {
    await assert.rejects(harness.behavior.callRpc('unsubscribeReviewInspect', target, {
      experimental_caller: { kind: 'plugin', pluginId: 'other' },
    }), /Only Inbox Zero/);
    assert.equal((await inspect()).candidate, null);
    mime = await signed('From:List-ID:List-Unsubscribe');
    assert.equal((await inspect()).candidate, null);
    mime = valid;
    const { candidate } = await inspect();
    assert.ok(candidate);
    assert.equal(candidate.listId, 'news.example.com');
    assert.equal(candidate.method, 'one_click');
    const apply = (fingerprint: string) => harness.behavior.callRpc('unsubscribeReviewApply', { ...target, fingerprint }, authorized);
    assert.match(JSON.stringify(await apply('a'.repeat(64))), /review_evidence_changed/);
    assert.equal(calls, 0);
    const result = await apply(candidate.fingerprint);
    assert.match(JSON.stringify(result), /unverified.*403/);
    ({ harness } = await harness.lifecycle.reload(bb => plugin(bb, ports)));
    assert.deepEqual(await apply(candidate.fingerprint), result);
    assert.equal((await inspect()).receipt?.status, 'unverified');
    assert.equal(calls, 1);
    for (const data of [candidate, result, harness.inspection.logEntries])
      assert.doesNotMatch(JSON.stringify(data), /SYNTHETIC_TOKEN|SYNTHETIC_RESPONSE_BODY|SYNTHETIC_MAIL_BODY|student@example/);
  } finally { await harness.lifecycle.dispose(); }
});
