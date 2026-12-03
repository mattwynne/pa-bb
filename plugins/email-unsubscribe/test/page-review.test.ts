import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { WebFailure, type WebRequest } from '../web.ts';

const url = 'https://email.example.net/unsubscribe?key=SYNTHETIC_LINK_TOKEN';
const mailbox = 'reader@example.org';
const target = { provider: 'fastmail', account: 'u10203040', emailId: 'Mfixture' };
const threadId = 'thr_review';
const approvedForm = '<form action="/remove"><input type="hidden" name="key" value="SYNTHETIC_FORM_TOKEN"><button>Confirm unsubscribe</button></form>';
const confirmation = '<h1>You have been unsubscribed.</h1>';

function fixture(options: { link?: string; from?: string; post?: string; web?: WebRequest } = {}) {
  const mime = (link = options.link ?? url, from = options.from ?? 'offers@example.com') => Buffer.from([
    `From: ${from}`, `To: ${mailbox}`, `List-Unsubscribe: <${link}>`,
    ...(options.post === '' ? [] : [`List-Unsubscribe-Post: ${options.post ?? 'List-Unsubscribe=One-Click'}`]),
    '', 'SYNTHETIC_MESSAGE_BODY',
  ].join('\r\n')).toString('base64');
  let message = mime();
  let account = mailbox;
  let automation = false;
  let reads = 0;
  const requests: string[] = [];
  const initial = createFakePluginHost({ pluginId: 'email-unsubscribe' });
  let harness = initial.harness;
  function stubHost() {
    harness.sdk.stub('threads.events.list', () => [{
      type: 'client/turn/requested',
      data: { initiator: 'user', senderThreadId: null, input: [{ type: 'text',
        text: automation ? '[bb automation due:synthetic]\n\nUnsubscribe' : 'Unsubscribe from this message' }] },
    }]);
    harness.sdk.stub('plugins.callRpc', ({ method }) => {
      assert.equal(method, 'unsubscribeMessage');
      reads++;
      return { status: 'ok', mailbox: account, mime: message };
    });
  }
  stubHost();
  const web: WebRequest = async (destination, signal, body) => {
    assert.equal(body, undefined);
    requests.push(destination.href);
    return options.web?.(destination, signal, body) ?? { status: 200, html: confirmation };
  };
  const ports = { web, verify: async () => 'no_dkim_signature' as const };
  plugin(initial.bb, ports);
  const call = async (details = {}, thread = threadId) => {
    const response = await harness.behavior.callAgentTool('email_unsubscribe', { ...target, ...details }, { threadId: thread });
    if (typeof response === 'string' || response.content[0]?.type !== 'text') assert.fail('Expected a structured result');
    return JSON.parse(response.content[0].text);
  };
  const interaction = async () => {
    for (let i = 0; i < 50; i++) {
      const form = harness.inspection.pendingInteractions[0];
      if (form) return form;
      await setImmediate();
    }
    assert.fail('Expected a confirmation in BB');
  };
  return {
    call, interaction, requests, reads: () => reads, host: () => harness,
    changeMessage: (link: string) => { message = mime(link); },
    changeAccount: () => { account = 'other@example.org'; },
    automation: () => { automation = true; },
    close: () => harness.lifecycle.dispose(),
    reload: async () => {
      ({ harness } = await harness.lifecycle.reload(bb => plugin(bb, ports)));
      stubHost();
    },
  };
}

test('a site visit and its simple confirmation each wait for specific approval and leave a durable result', async t => {
  const fx = fixture({ web: async destination => destination.href === url
    ? { status: 200, html: approvedForm } : { status: 200, html: confirmation } });
  t.after(fx.close);
  const result = fx.call();
  const open = await fx.interaction();
  assert.equal(open.threadId, threadId);
  assert.equal(open.rendererId, 'unsubscribe-page');
  assert.deepEqual(open.payload, { operation: 'open', from: 'offers@example.com', destinationHost: 'email.example.net', couldNotCheck: true });
  assert.deepEqual(fx.requests, []);
  assert.equal(fx.reads(), 1);
  await assert.rejects(fx.call({ webReviewId: open.id }, 'thr_other'));
  assert.equal((await fx.call({}, 'thr_other')).reason, 'page_review_pending');
  assert.deepEqual(fx.requests, []);
  fx.host().behavior.submitInteraction(open.id, 'open');
  const confirm = await fx.interaction();
  assert.notEqual(confirm.id, open.id);
  assert.deepEqual(confirm.payload, { ...open.payload as object, operation: 'confirm' });
  assert.deepEqual(fx.requests, [url]);
  assert.equal(fx.reads(), 3); // The other thread and the exact message reread.
  assert.equal((await fx.call()).status, 'page_opened');
  fx.host().behavior.submitInteraction(confirm.id, 'confirm');
  assert.deepEqual(await result, { status: 'confirmed', method: 'reviewed_web', reason: 'sender_confirmed' });
  assert.deepEqual(fx.requests, [url, 'https://email.example.net/remove?key=SYNTHETIC_FORM_TOKEN']);
  assert.equal(fx.reads(), 5);
  assert.deepEqual(fx.host().inspection.sdk.callsTo('threads.spawn'), []);
  const evidence = [open, confirm, fx.host().inspection.logEntries, await fx.call()];
  assert.doesNotMatch(JSON.stringify(evidence), /SYNTHETIC_(LINK|FORM|MESSAGE)|reader@example/);
  await fx.reload();
  assert.equal((await fx.call()).status, 'confirmed');
  assert.equal(fx.requests.length, 2);
});

test('generic assent, cancellation, expiry, changed evidence, and restart never authorize the visit', async t => {
  for (const condition of ['generic', 'cancel', 'expired', 'new URL', 'new mailbox', 'reload'] as const) {
    await t.test(condition, async sub => {
      const fx = fixture();
      sub.after(fx.close);
      const result = fx.call();
      const open = await fx.interaction();
      if (condition === 'cancel') fx.host().behavior.cancelInteraction(open.id);
      else if (condition === 'reload') await fx.reload();
      else {
        if (condition === 'expired') {
          const now = Date.now();
          sub.mock.method(Date, 'now', () => now + 10 * 60_000 + 1000);
        }
        if (condition === 'new URL') fx.changeMessage(url + '2');
        if (condition === 'new mailbox') fx.changeAccount();
        fx.host().behavior.submitInteraction(open.id, condition === 'generic' ? 'yes' : 'open');
      }
      assert.equal((await result).status, 'needs_user');
      assert.deepEqual(fx.requests, []);
      assert.deepEqual(fx.host().inspection.sdk.callsTo('threads.spawn'), []);
    });
  }
});

test('the visible address and host are precise for a shared domain, exact match, and failed header syntax', async () => {
  for (const [from, link, post, sharedDomain] of [
    ['offers@example.com', 'https://email.example.com/out', '', 'example.com'],
    ['offers@email.example.net', url, undefined, undefined],
    ['offers@example.com', url, 'broken', undefined],
    ['offers@one.github.io', 'https://two.github.io/out', '', undefined],
    ['offers@example.com, another@example.com', url, undefined, undefined],
  ] as const) {
    const fx = fixture({ from, link, post });
    try {
      const result = fx.call();
      const review = await fx.interaction();
      assert.deepEqual(review.payload, { operation: 'open', from: from.includes(',') ? null : from,
        destinationHost: new URL(link).hostname, ...(sharedDomain ? { sharedDomain } : {}), couldNotCheck: post !== '' });
      fx.host().behavior.cancelInteraction(review.id);
      await result;
      assert.deepEqual(fx.requests, []);
    } finally { await fx.close(); }
  }
});

test('an automation invocation and unsafe or ambiguous header URLs do not offer a visit', async () => {
  for (const link of [undefined, 'https://127.0.0.1/remove', 'http://example.net/remove',
    'https://user@example.net/remove', 'https://email.example.net:444/remove',
    'https://email.example.net/remove>, <https://other.example.org/remove']) {
    const fx = fixture({ link });
    try {
      if (!link) fx.automation();
      assert.equal((await fx.call()).status, 'needs_user');
      assert.deepEqual(fx.host().inspection.pendingInteractions, []);
      assert.deepEqual(fx.requests, []);
      assert.deepEqual(fx.host().inspection.sdk.callsTo('threads.spawn'), []);
    } finally { await fx.close(); }
  }
});

test('redirects are followed within the reviewed origin and stop before the next site', async () => {
  for (const [location, expected] of [
    ['/next', 'confirmed'], ['https://another.example.net/out', 'unverified'], ['https://127.0.0.1/out', 'unverified'],
    ['http://email.example.net/out', 'unverified'], ['//email.example.net:444/out', 'unverified'], [url, 'unverified'],
  ] as const) {
    const fx = fixture({ web: async at => at.href === url ? { status: 302, location, html: 'SYNTHETIC_RESPONSE_BODY' }
      : { status: 200, html: confirmation } });
    try {
      const result = fx.call();
      fx.host().behavior.submitInteraction((await fx.interaction()).id, 'open');
      const final = await result;
      assert.equal(final.status, expected);
      assert.deepEqual(fx.requests, location === '/next' ? [url, 'https://email.example.net/next'] : [url]);
      assert.deepEqual(await fx.call(), final);
      assert.doesNotMatch(JSON.stringify([final, fx.host().inspection.logEntries]), /SYNTHETIC_|another.example/);
    } finally { await fx.close(); }
  }
});

test('opened, uncertain, and unsupported pages have distinct durable outcomes and never launch a browser', async t => {
  for (const html of [approvedForm.replace('<form ', '<form method="post" '),
    approvedForm.replace('/remove', 'https://elsewhere.example.net/remove'),
    approvedForm.replace('<button>', '<input type="email" name="email"><button>'),
    approvedForm.replace('<form', '<script src="https://elsewhere.example.net/js"></script><form'),
    '<h1>Unsubscribe from all lists</h1>' + approvedForm,
    '<iframe src="https://elsewhere.example.net/"></iframe><button>Confirm</button>']) {
    const fx = fixture({ web: async () => ({ status: 200, html }) });
    try {
      const result = fx.call();
      fx.host().behavior.submitInteraction((await fx.interaction()).id, 'open');
      assert.equal((await result).status, 'page_opened');
      assert.deepEqual(fx.requests, [url]);
      assert.deepEqual(fx.host().inspection.pendingInteractions, []);
      assert.deepEqual(fx.host().inspection.sdk.callsTo('threads.spawn'), []);
      assert.equal((await fx.call()).status, 'page_opened');
    } finally { await fx.close(); }
  }
  const fx = fixture({ web: async () => { throw new WebFailure('transport', true); } });
  t.after(fx.close);
  const result = fx.call();
  fx.host().behavior.submitInteraction((await fx.interaction()).id, 'open');
  assert.equal((await result).status, 'unverified');
  await fx.reload();
  assert.equal((await fx.call()).status, 'unverified');
  assert.deepEqual(fx.requests, [url]);
});
