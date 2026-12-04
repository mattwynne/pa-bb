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
  const posts: string[] = [];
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
    if (body) posts.push(body.toString());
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
    call, interaction, requests, posts, reads: () => reads, host: () => harness,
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

test('one approval completes either a GET or POST form and leaves a durable result', async t => {
  for (const method of ['get', 'post']) await t.test(method, async sub => {
    const html = approvedForm.replace('<form ', `<form method="${method}" `);
    let finish!: () => void;
    const finishing = new Promise<void>(resolve => { finish = resolve; });
    const fx = fixture({ web: async destination => {
      if (destination.href === url) return { status: 200, html };
      await finishing;
      return { status: 200, html: confirmation };
    } });
    sub.after(fx.close);
    const result = fx.call();
    const review = await fx.interaction();
    assert.equal(review.threadId, threadId);
    assert.equal(review.rendererId, 'unsubscribe-page');
    assert.deepEqual(review.payload, { relationship: 'different', senderHost: 'example.com',
      destinationHost: 'email.example.net', senderSite: 'example.com', destinationSite: 'example.net' });
    assert.deepEqual(fx.requests, []);
    assert.equal(fx.reads(), 1);
    await assert.rejects(fx.call({ webReviewId: review.id }, 'thr_other'));
    assert.equal((await fx.call({}, 'thr_other')).reason, 'page_review_pending');
    assert.deepEqual(fx.requests, []);
    fx.host().behavior.submitInteraction(review.id, 'unsubscribe');
    for (let i = 0; i < 50 && fx.requests.length < 2; i++) await setImmediate();
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);
    assert.equal((await fx.call()).reason, 'prior_attempt_may_have_run');
    finish();
    assert.deepEqual(await result, { status: 'confirmed', method: 'reviewed_web', reason: 'sender_confirmed' });
    const formUrl = 'https://email.example.net/remove';
    assert.deepEqual(fx.requests, [url, method === 'get' ? formUrl + '?key=SYNTHETIC_FORM_TOKEN' : formUrl]);
    assert.deepEqual(fx.posts, method === 'post' ? ['key=SYNTHETIC_FORM_TOKEN'] : []);
    assert.equal(fx.reads(), 4);
    assert.deepEqual(fx.host().inspection.sdk.callsTo('threads.spawn'), []);
    const evidence = [review, fx.host().inspection.logEntries, await fx.call()];
    assert.doesNotMatch(JSON.stringify(evidence), /SYNTHETIC_|reader@example|offers@|https:/);
    await fx.reload();
    assert.equal((await fx.call()).status, 'confirmed');
    assert.equal(fx.requests.length, 2);
  });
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
        fx.host().behavior.submitInteraction(open.id, condition === 'generic' ? 'yes' : 'unsubscribe');
      }
      assert.equal((await result).status, 'needs_user');
      assert.deepEqual(fx.requests, []);
      assert.deepEqual(fx.host().inspection.sdk.callsTo('threads.spawn'), []);
    });
  }
});

test('public, private, lookalike and international hosts never get a false match', async () => {
  const cases = [
    { from: 'offers@example.com', link: 'https://email.example.com/out', post: '',
      relationship: 'different', senderSite: 'example.com', destinationSite: 'email.example.com' },
    { from: 'offers@email.example.net', link: url,
      relationship: 'same', senderSite: 'example.net', destinationSite: 'example.net' },
    { from: 'offers@example.com', link: url, post: 'broken',
      relationship: 'different', senderSite: 'example.com', destinationSite: 'example.net' },
    { from: 'offers@one.github.io', link: 'https://two.github.io/out', post: '',
      relationship: 'different', senderSite: 'one.github.io', destinationSite: 'two.github.io' },
    { from: 'offers@one.github.io', link: 'https://one.github.io/out', post: '',
      relationship: 'unknown', senderSite: 'one.github.io', destinationSite: 'one.github.io' },
    { from: 'offers@xn--bcher-kva.de', link: 'https://bücher.de/out', post: '',
      relationship: 'unknown', senderSite: null, destinationSite: null },
    { from: 'offers@example.com', link: 'https://example.com.other.net/out', post: '',
      relationship: 'different', senderSite: 'example.com', destinationSite: 'other.net' },
    { from: 'offers@example.com, another@example.com', link: url,
      relationship: 'unknown', senderSite: null, destinationSite: 'example.net' },
  ];
  for (const { relationship, senderSite, destinationSite, ...options } of cases) {
    const fx = fixture(options);
    try {
      const result = fx.call();
      const review = await fx.interaction();
      assert.deepEqual(review.payload, { relationship, senderSite, destinationSite,
        senderHost: options.from.includes(',') ? null : options.from.split('@')[1],
        destinationHost: new URL(options.link).hostname });
      fx.host().behavior.cancelInteraction(review.id);
      assert.equal((await result).reason, 'review_not_approved');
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
      fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
      const final = await result;
      assert.equal(final.status, expected);
      assert.deepEqual(fx.requests, location === '/next' ? [url, 'https://email.example.net/next'] : [url]);
      assert.deepEqual(await fx.call(), final);
      assert.doesNotMatch(JSON.stringify([final, fx.host().inspection.logEntries]), /SYNTHETIC_|another.example/);
    } finally { await fx.close(); }
  }
});

test('unsafe, ambiguous or broader forms never get submitted', async t => {
  for (const [label, html] of [
    ['different site', approvedForm.replace('/remove', 'https://elsewhere.example.net/remove')],
    ['needs address', approvedForm.replace('<button>', '<input type="email" name="email"><button>')],
    ['hidden personal data', approvedForm.replace('name="key"', 'name="email_address"')],
    ['provider one-click payload', approvedForm.replace('name="key"', 'name="List-Unsubscribe"')],
    ['uses script', '<script src="https://elsewhere.example.net/js"></script>' + approvedForm],
    ['other list', approvedForm.replace('/remove', '/lists/other/remove')],
    ['other list field', approvedForm.replace('name="key"', 'name="list_id"')],
    ['all lists', '<h1>Unsubscribe from all lists</h1>' + approvedForm],
    ['all lists in the action', approvedForm.replace('/remove', '/remove?action=all')],
    ['multiple forms', approvedForm + '<form hidden></form>'],
    ['multiple buttons', approvedForm.replace('</form>', '<button>Keep subscription</button></form>')],
    ['hidden submit', approvedForm.replace('<button>', '<button hidden>')],
    ['login', '<form><input type="password"></form>'],
    ['arbitrary form', approvedForm.replace('Confirm unsubscribe', 'Continue')],
    ['misleading confirmation', '<h1>You have been unsubscribed.</h1>' + approvedForm.replace('Confirm unsubscribe', 'Continue')],
    ['unsupported interaction', '<iframe src="https://elsewhere.example.net/"></iframe><button>Confirm</button>'],
  ]) await t.test(label!, async sub => {
    const fx = fixture({ web: async () => ({ status: 200, html: html! }) });
    sub.after(fx.close);
    const result = fx.call();
    fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
    const final = await result;
    assert.equal(final.status, 'unverified');
    assert.match(final.guidance, /list|security check/);
    assert.deepEqual(fx.requests, [url]);
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);
    assert.deepEqual(fx.host().inspection.sdk.callsTo('threads.spawn'), []);
    assert.deepEqual(await fx.call(), final);
  });
});

test('the reviewed link bounds explicit list selectors on the page and in the form', async t => {
  const link = url + '&list_id=updates.example.net';
  const html = approvedForm.replace('</form>', '<input type="hidden" name="list_id" value="updates.example.net"></form>');
  const fx = fixture({ link, web: async destination => ({ status: 200, html: destination.href === link ? html : confirmation }) });
  t.after(fx.close);
  const result = fx.call();
  fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
  assert.equal((await result).status, 'confirmed');
  assert.deepEqual(fx.requests, [link, 'https://email.example.net/remove?key=SYNTHETIC_FORM_TOKEN&list_id=updates.example.net']);

  const broad = fixture({ link: url + '&list_id=all' });
  t.after(broad.close);
  const rejected = broad.call();
  broad.host().behavior.submitInteraction((await broad.interaction()).id, 'unsubscribe');
  assert.equal((await rejected).reason, 'reviewed_page_scope_unavailable');
  assert.deepEqual(broad.requests, []);
});

test('a form response can confirm on the reviewed site or stay uncertain without replaying', async t => {
  for (const [scenario, response, expected, follow] of [
    ['same-site receipt', { status: 303, location: '/complete', html: '' }, 'confirmed', true],
    ['other site', { status: 303, location: 'https://another.example.net/complete', html: '' }, 'unverified', false],
    ['would resend POST', { status: 307, location: '/repeat', html: '' }, 'unverified', false],
    ['accepted for later', { status: 202, html: confirmation }, 'unverified', false],
    ['partial response', { status: 206, html: confirmation }, 'unverified', false],
    ['plain thanks', { status: 200, html: 'Thanks!' }, 'unverified', false],
    ['interrupted response', null, 'unverified', false],
  ] as const) await t.test(scenario, async sub => {
    const fx = fixture({ web: async destination => {
      if (destination.href === url) return { status: 200, html: approvedForm.replace('<form ', '<form method="post" ') };
      if (destination.pathname === '/complete') return { status: 200, html: confirmation };
      if (!response) throw new WebFailure('transport', true);
      return response;
    } });
    sub.after(fx.close);
    const result = fx.call();
    fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
    const final = await result;
    assert.equal(final.status, expected);
    if (expected === 'unverified') assert.match(final.guidance, /didn’t confirm|couldn’t tell/);
    assert.deepEqual(fx.posts, ['key=SYNTHETIC_FORM_TOKEN']);
    assert.deepEqual(fx.requests, [url, 'https://email.example.net/remove', ...(follow ? ['https://email.example.net/complete'] : [])]);
    await fx.reload();
    assert.deepEqual(await fx.call(), final);
    assert.equal(fx.requests.length, follow ? 3 : 2);
  });
});
