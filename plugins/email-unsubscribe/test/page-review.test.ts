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

function fixture(options: { link?: string; footerOnly?: boolean; from?: string; to?: string; post?: string; html?: string;
  verified?: boolean; web?: WebRequest } = {}) {
  const mime = (link = options.link ?? url, from = options.from ?? 'offers@example.com') => Buffer.from([
    `From: ${from}`, `To: ${options.to ?? mailbox}`,
    ...(options.footerOnly ? [] : [`List-Unsubscribe: <${link}>`]),
    ...(options.post === '' ? [] : [`List-Unsubscribe-Post: ${options.post ?? 'List-Unsubscribe=One-Click'}`]),
    ...(options.html ? ['Content-Type: text/html; charset=utf-8'] : []),
    '', options.html ?? 'SYNTHETIC_MESSAGE_BODY',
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
  const ports = { web, verify: async () => options.verified ? 'verified' as const : 'no_dkim_signature' as const };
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

const sendGridLink = 'https://u12345.ct.sendgrid.net/asm/unsubscribe/?user_id=12345&data=SYNTHETIC_LINK_TOKEN&group_id=12';
const sendGridFooter = (link: string, label = 'Unsubscribe From This List') =>
  `<a href="${link.replaceAll('&', '&amp;')}">${label}</a>`;
const hostedForm = `<form method="post" action="/asm/unsubscribe/">
  <input type="hidden" name="user_id" value="12345">
  <input type="hidden" name="data" value="SYNTHETIC_LINK_TOKEN">
  <input type="hidden" name="scope" value="group">
  <select name="group_id"><option value="12" selected>Weekly newsletter</option></select>
  <input type="hidden" name="csrf_token" value="SYNTHETIC_FORM_TOKEN">
  <button>Unsubscribe from this list</button>
</form>`;

test('interactive SendGrid uses a bounded one-group form without a site review', async t => {
  for (const link of [sendGridLink, sendGridLink.replace('u12345.ct.sendgrid.net', 'sendgrid.net'),
    sendGridLink.replace('u12345.ct.sendgrid.net', 'eu.sendgrid.net'), sendGridLink.replace('&group_id=12', '')])
    await t.test(new URL(link).hostname + (link.includes('group_id') ? ' with group ID' : ' with opaque group token'), async sub => {
      const html = link.includes('group_id') ? hostedForm : hostedForm.replace(/<select.*<\/select>/, '');
      const fx = fixture({ link, post: '', html: sendGridFooter(link), web: async (_destination, _signal, body) =>
        ({ status: 200, html: body ? confirmation : html }) });
      sub.after(fx.close);
      const final = await fx.call();
      assert.deepEqual(final, { status: 'confirmed', method: 'reviewed_web', reason: 'sender_confirmed' });
      assert.equal(fx.reads(), 1);
      assert.deepEqual(fx.requests, [link, new URL('/asm/unsubscribe/', link).href]);
      assert.deepEqual(fx.posts, ['user_id=12345&data=SYNTHETIC_LINK_TOKEN&scope=group&' +
        (link.includes('group_id') ? 'group_id=12&' : '') + 'csrf_token=SYNTHETIC_FORM_TOKEN']);
      assert.deepEqual(fx.host().inspection.pendingInteractions, []);
      assert.deepEqual(fx.host().inspection.sdk.callsTo('threads.spawn'), []);
    });
});

test('unrelated, tracking, and unproven routes still require review before contact', async t => {
  for (const [name, link, label] of [
    ['click tracking', sendGridLink.replace('/asm/unsubscribe/', '/ls/click'), undefined],
    ['lookalike', sendGridLink.replace('.sendgrid.net', '.sendgrid.net.example.com'), undefined],
    ['other tenant host', sendGridLink.replace('u12345.', 'u12346.'), undefined],
    ['unrelated subdomain', sendGridLink.replace('u12345.ct.', 'other.'), undefined],
    ['undeclared scope', sendGridLink, 'Unsubscribe'],
    ['preferences route', sendGridLink.replace('/asm/unsubscribe/', '/asm/preferences/'), undefined],
    ['unverified Drip route', 'https://www.getdrip.com/unsubscribe?key=SYNTHETIC_LINK_TOKEN', undefined],
    ['unverified Sender route', 'https://www.sender.net/unsubscribe?key=SYNTHETIC_LINK_TOKEN', undefined],
    ['unverified Buttondown route', 'https://buttondown.com/unsubscribe?key=SYNTHETIC_LINK_TOKEN', undefined],
  ] as const) await t.test(name, async sub => {
    const fx = fixture({ link, post: '', html: sendGridFooter(link, label) });
    sub.after(fx.close);
    const result = fx.call();
    const review = await fx.interaction();
    assert.deepEqual(fx.requests, []);
    fx.host().behavior.cancelInteraction(review.id);
    assert.equal((await result).reason, 'review_not_approved');
  });

  const fx = fixture({ link: sendGridLink, post: '', html: sendGridFooter(sendGridLink) });
  t.after(fx.close);
  fx.automation();
  assert.equal((await fx.call()).reason, 'unfamiliar_web_destination');
  assert.deepEqual(fx.requests, []);
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
});

test('an explicitly global link stops before visiting or opening a review', async t => {
  const fx = fixture({ link: sendGridLink, post: '', html: sendGridFooter(sendGridLink, 'Unsubscribe From All Emails') });
  t.after(fx.close);
  const result = await fx.call();
  assert.equal(result.reason, 'reviewed_page_scope_unavailable');
  assert.match(result.guidance, /unsubscribe from all mail/);
  assert.deepEqual(fx.requests, []);
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
  fx.automation();
  assert.equal((await fx.call()).reason, 'unfamiliar_web_destination');
  assert.deepEqual(fx.requests, []);
});

test('one approval permits a single ordinary list select with the original scope', async t => {
  const link = url + '&list_id=weekly.example.net';
  const html = approvedForm.replace('<form ', '<form method="post" ').replace('<button>',
    '<input type="hidden" name="scope" value="list"><select name="list_id"><option value="weekly.example.net">Weekly</option></select><button>');
  const fx = fixture({ link, web: async (_at, _signal, body) => ({ status: 200, html: body ? confirmation : html }) });
  t.after(fx.close);
  const result = fx.call();
  fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
  assert.equal((await result).status, 'confirmed');
  assert.deepEqual(fx.posts, ['key=SYNTHETIC_FORM_TOKEN&scope=list&list_id=weekly.example.net']);
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
});

test('one-click verification still precedes any hosted form fallback', async t => {
  const unverified = fixture({ link: sendGridLink, html: sendGridFooter(sendGridLink) });
  t.after(unverified.close);
  const pending = unverified.call();
  const review = await unverified.interaction();
  assert.deepEqual(unverified.requests, []);
  unverified.host().behavior.cancelInteraction(review.id);
  assert.equal((await pending).reason, 'review_not_approved');

  const verified = fixture({ link: sendGridLink, html: sendGridFooter(sendGridLink), verified: true,
    web: async (_url, _signal, body) => body?.has('List-Unsubscribe') ? { status: 405, html: '' } :
      { status: 200, html: body ? confirmation : hostedForm } });
  t.after(verified.close);
  assert.equal((await verified.call()).status, 'confirmed');
  assert.equal(verified.posts.length, 2);
  assert.equal(verified.posts[0], 'List-Unsubscribe=One-Click');
  assert.match(verified.posts[1]!, /group_id=12/);
  assert.deepEqual(verified.host().inspection.pendingInteractions, []);
});

test('the bounded provider path rejects changed scope and logs sanitized categories', async t => {
  for (const [category, html] of [
    ['broad_scope', hostedForm.replace('value="group"', 'value="global"')],
    ['broad_scope', '<p>Unsubscribe from all email</p>' + hostedForm],
    ['unsupported_path', hostedForm.replace('/asm/unsubscribe/', '/asm/unsubscribe/all/')],
    ['list_selector_changed', hostedForm.replace('value="12"', 'value="13"')],
    ['list_selector_dropped', hostedForm.replace(/<select.*<\/select>/, '')],
    ['unsafe_action', hostedForm.replace('/asm/unsubscribe/', 'https://other.example.net/unsubscribe')],
    ['unsupported_controls', hostedForm.replace('</select>', '<option value="13">Other list</option></select>')],
    ['ambiguous_submit', hostedForm.replace('</form>', '<button>Save changes</button></form>')],
    ['provider_scope_changed', hostedForm.replace('SYNTHETIC_LINK_TOKEN', 'SYNTHETIC_OTHER_TOKEN')],
    ['one_click_field', hostedForm.replace('csrf_token', 'List-Unsubscribe')],
  ] as const) await t.test(category, async sub => {
    const fx = fixture({ link: sendGridLink, post: '', html: sendGridFooter(sendGridLink),
      web: async () => ({ status: 200, html }) });
    sub.after(fx.close);
    const final = await fx.call();
    assert.equal(final.status, 'unverified');
    assert.match(final.guidance, /couldn’t (?:find|tell).*just this list/);
    assert.deepEqual(fx.requests, [sendGridLink]);
    assert.deepEqual(fx.posts, []);
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);
    const logs = JSON.stringify(fx.host().inspection.logEntries);
    assert.match(logs, new RegExp(`reviewed_(?:form_stopped|form_unavailable) ${category}`));
    assert.doesNotMatch(JSON.stringify([logs, final]), /SYNTHETIC_|example\.(com|net)|sendgrid\.net|group_id/);
    await fx.reload();
    assert.deepEqual(await fx.call(), final);
    assert.equal(fx.requests.length, 1);
  });
});

test('the bounded provider path stops before an escape or replay', async t => {
  for (const [name, afterDispatch, response] of [
    ['other origin', false, { status: 302, location: 'https://other.example.net/unsubscribe', html: '' }],
    ['different route', false, { status: 302, location: '/ls/click', html: '' }],
    ['changed token', false, { status: 302, location: sendGridLink.replace('SYNTHETIC_LINK_TOKEN', 'SYNTHETIC_OTHER_TOKEN'), html: '' }],
    ['uncertain POST', true, null],
    ['redirect after POST', true, { status: 307, location: sendGridLink, html: '' }],
    ['redirect to preferences after POST', true, { status: 303, location: '/asm/preferences/', html: '' }],
  ] as const) await t.test(name, async sub => {
    const fx = fixture({ link: sendGridLink, post: '', html: sendGridFooter(sendGridLink), web: async (_at, _signal, body) => {
      if (afterDispatch && !body) return { status: 200, html: hostedForm };
      if (!response) throw new WebFailure('transport', true);
      return response;
    } });
    sub.after(fx.close);
    const result = await fx.call();
    assert.equal(result.status, 'unverified');
    assert.equal(fx.requests.length, afterDispatch ? 2 : 1);
    assert.equal(fx.posts.length, afterDispatch ? 1 : 0);
    await fx.reload();
    assert.deepEqual(await fx.call(), result);
    assert.equal(fx.requests.length, afterDispatch ? 2 : 1);
  });
});

const audienceQuery = 'u=123456789abcdef0123456789&id=1234567890&e=abcdef1234&c=1234abcdef&t=b';
const mailchimpLink = `https://tenant.us8.list-manage.com/unsubscribe?${audienceQuery}`;
const mailchimpForm = `<form method="post" action="/unsubscribe/post?${audienceQuery.replaceAll('&', '&amp;')}">
  <button>Confirm unsubscribe</button></form>`;
const ghostLink = 'https://publication.ghost.io/unsubscribe/?uuid=11111111-2222-4333-8444-555555555555' +
  `&key=${'a'.repeat(64)}&newsletter=66666666-7777-4888-8999-000000000000`;
const unsubscribeFooter = (link: string, label = 'Unsubscribe') => sendGridFooter(link, label);

test('Mailchimp completes a bounded audience form with no mismatch review', async t => {
  const page = `/unsub_confirm.html?${audienceQuery}`;
  const fx = fixture({ from: 'news@offers.example', link: mailchimpLink, post: '',
    html: unsubscribeFooter(mailchimpLink, 'Unsubscribe'), web: async (at, _signal, body) => {
      if (at.href === mailchimpLink) return { status: 302, location: page, html: '' };
      if (body) return { status: 200, html: confirmation };
      return { status: 200, html: mailchimpForm };
    } });
  t.after(fx.close);
  assert.deepEqual(await fx.call(), { status: 'confirmed', method: 'reviewed_web', reason: 'sender_confirmed' });
  assert.deepEqual(fx.requests, [mailchimpLink, new URL(page, mailchimpLink).href,
    new URL(`/unsubscribe/post?${audienceQuery}`, mailchimpLink).href]);
  assert.deepEqual(fx.posts, ['']);
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
});

test('Ghost accepts one legacy body unsubscribe without impersonating signed one-click', async t => {
  const fx = fixture({ from: 'news@offers.example', footerOnly: true, post: '',
    html: unsubscribeFooter(ghostLink, 'Unsubscribe'), web: async () => ({ status: 201, html: '' }) });
  t.after(fx.close);
  const result = await fx.call();
  assert.deepEqual(result, { status: 'request_sent', method: 'reviewed_web', reason: 'hosted_unsubscribe_accepted' });
  assert.deepEqual(fx.requests, [ghostLink]);
  assert.deepEqual(fx.posts, ['']);
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
  await fx.reload();
  assert.deepEqual(await fx.call(), result);
  assert.deepEqual(fx.requests, [ghostLink]);
});

test('a signed Ghost request goes through the existing RFC 8058 path', async t => {
  const fx = fixture({ link: ghostLink, html: unsubscribeFooter(ghostLink), verified: true,
    web: async () => ({ status: 201, html: '' }) });
  t.after(fx.close);
  assert.deepEqual(await fx.call(), { status: 'request_sent', method: 'one_click', reason: 'one_click_accepted' });
  assert.deepEqual(fx.requests, [ghostLink]);
  assert.deepEqual(fx.posts, ['List-Unsubscribe=One-Click']);
});

test('new provider routes still require independent message evidence and reject variants', async t => {
  for (const [name, link, footer, to] of [
    ['Mailchimp lookalike', mailchimpLink.replace('.com/', '.com.example.net/')],
    ['Mailchimp tracking', mailchimpLink.replace('/unsubscribe?', '/track/click?')],
    ['Mailchimp generic public form', mailchimpLink.replace('&e=abcdef1234', '')],
    ['Mailchimp RFC marker', mailchimpLink.replace('t=b', 't=h')],
    ['Mailchimp duplicate audience', mailchimpLink + '&id=9876543210'],
    ['Mailchimp profile', mailchimpLink.replace('/unsubscribe?', '/profile?')],
    ['Mailchimp attacker-controlled redirect option', mailchimpLink + '&url=https://example.org'],
    ['Ghost nested host', ghostLink.replace('publication.', 'other.publication.')],
    ['Ghost custom host', ghostLink.replace('publication.ghost.io', 'ghost-host.example.net')],
    ['Ghost global', ghostLink.split('&newsletter=')[0]!],
    ['Ghost notifications', ghostLink + '&comments=1'],
    ['Ghost duplicate scope', ghostLink + '&newsletter=66666666-7777-4888-8999-111111111111'],
    ['Ghost control route', ghostLink.replace('/unsubscribe/', '/settings/')],
    ['footer names a different link', mailchimpLink, mailchimpLink.replace('id=1234567890', 'id=9876543210')],
    ['different recipient', ghostLink, ghostLink, 'different@example.org'],
  ] as const) await t.test(name, async sub => {
    const fx = fixture({ link, to, post: '', html: unsubscribeFooter(footer ?? link) });
    sub.after(fx.close);
    const result = fx.call();
    const review = await fx.interaction();
    assert.deepEqual(fx.requests, []);
    fx.host().behavior.cancelInteraction(review.id);
    assert.equal((await result).reason, 'review_not_approved');
  });
});

test('Mailchimp stops before contacting a different audience, route, or origin', async t => {
  for (const [name, response, category] of [
    ['scope lost on redirect', { status: 302, location: '/unsub_confirm.html', html: '' }, 'reviewed_page_redirect_stopped'],
    ['tracking redirect', { status: 302, location: `/track/click?${audienceQuery}`, html: '' }, 'reviewed_page_redirect_stopped'],
    ['tenant redirect', { status: 302, location: mailchimpLink.replace('tenant.', 'other.'), html: '' }, 'reviewed_page_redirect_stopped'],
    ['changed audience', { status: 200, html: mailchimpForm.replace('id=1234567890', 'id=9876543210') }, 'reviewed_form_stopped'],
    ['broad form', { status: 200, html: mailchimpForm.replace('<button>', '<input type="hidden" name="all" value="1"><button>') }, 'reviewed_form_stopped'],
    ['scripted form', { status: 200, html: mailchimpForm + '<script src="https://example.org"></script>' }, 'reviewed_form_unavailable'],
    ['alternate POST', { status: 200, html: mailchimpForm.replace('/unsubscribe/post?', '/unsubscribe?') }, 'reviewed_form_stopped'],
  ] as const) await t.test(name, async sub => {
    const fx = fixture({ link: mailchimpLink, post: '', html: unsubscribeFooter(mailchimpLink), web: async () => response });
    sub.after(fx.close);
    const result = await fx.call();
    assert.equal(result.reason, category);
    assert.deepEqual(fx.requests, [mailchimpLink]);
    assert.deepEqual(fx.posts, []);
    assert.doesNotMatch(JSON.stringify([result, fx.host().inspection.logEntries]), /1234567890|abcdef1234|list-manage/);
  });
});

test('provider recognition leaves broad, unsigned, and automated decisions gated', async t => {
  for (const link of [mailchimpLink, ghostLink]) await t.test(new URL(link).hostname, async sub => {
    const html = unsubscribeFooter(link);
    const unattended = fixture({ link, post: '', html });
    sub.after(unattended.close);
    unattended.automation();
    assert.equal((await unattended.call()).reason, 'unfamiliar_web_destination');
    assert.deepEqual(unattended.requests, []);

    const broad = fixture({ link, post: '', html: html + unsubscribeFooter(link, 'Unsubscribe from all emails') });
    sub.after(broad.close);
    assert.equal((await broad.call()).reason, 'reviewed_page_scope_unavailable');
    assert.deepEqual(broad.requests, []);

    for (const post of ['List-Unsubscribe=One-Click', 'malformed']) {
      const rejected = fixture({ link, post, html, web: async () => ({ status: 200, html:
        `<form action="${link.replaceAll('&', '&amp;')}" method="post"><button>Unsubscribe</button></form>` }) });
      sub.after(rejected.close);
      const pending = rejected.call();
      const review = await rejected.interaction();
      assert.deepEqual(rejected.requests, []);
      rejected.host().behavior.submitInteraction(review.id, 'unsubscribe');
      assert.equal((await pending).reason, 'reviewed_form_stopped');
      assert.deepEqual(rejected.requests, [link]);
      assert.deepEqual(rejected.posts, []);
    }
  });
});

test('Ghost does not follow redirects or repeat an uncertain POST', async t => {
  for (const location of ['/unsubscribe/', 'https://other.ghost.io/']) await t.test(location, async sub => {
    const fx = fixture({ link: ghostLink, post: '', html: unsubscribeFooter(ghostLink), web: async () =>
      ({ status: 307, html: '', location }) });
    sub.after(fx.close);
    const result = await fx.call();
    assert.equal(result.status, 'unverified');
    assert.deepEqual(fx.posts, ['']);
    await fx.reload();
    assert.deepEqual(await fx.call(), result);
    assert.deepEqual(fx.requests, [ghostLink]);
  });
});
