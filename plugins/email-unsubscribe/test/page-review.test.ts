import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { pageReviewPayload } from '../page-review-contract.ts';
import { unsubscribeReviewRpc } from '../review-contract.ts';
import plugin from '../server.ts';
import { createWebRequest, WebFailure, type WebRequest } from '../web.ts';

const url = 'https://email.example.net/unsubscribe?key=SYNTHETIC_LINK_TOKEN';
const mailbox = 'reader@example.org';
const target = { provider: 'fastmail', account: 'u10203040', emailId: 'Mfixture' };
const threadId = 'thr_review';
const reviewCaller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
const reviewTarget = { account: target.account, emailId: target.emailId };
const approvedForm = '<form action="/remove"><input type="hidden" name="key" value="SYNTHETIC_FORM_TOKEN"><button>Confirm unsubscribe</button></form>';
const confirmation = '<h1>You have been unsubscribed.</h1>';

function fixture(options: { link?: string; footerOnly?: boolean; from?: string; to?: string; post?: string; html?: string;
  contextualRecipient?: string; deliveryHeaders?: readonly string[];
  verified?: boolean; dkim?: boolean; web?: WebRequest } = {}) {
  const mime = (link = options.link ?? url, from = options.from ?? 'offers@example.com') => Buffer.from([
    `From: ${from}`, `To: ${options.to ?? mailbox}`,
    ...(options.deliveryHeaders ?? []),
    ...(options.dkim ? ['DKIM-Signature: v=1; d=example.com; s=synthetic'] : []),
    ...(options.footerOnly ? [] : [`List-Unsubscribe: <${link}>`]),
    ...(options.post === '' ? [] : [`List-Unsubscribe-Post: ${options.post ?? 'List-Unsubscribe=One-Click'}`]),
    ...(options.html ? ['Content-Type: text/html; charset=utf-8'] : []),
    '', options.html ?? 'SYNTHETIC_MESSAGE_BODY',
  ].join('\r\n')).toString('base64');
  let message = mime();
  let account = mailbox;
  let dispatch: 'user' | 'automation' | 'delegated' | 'unknown' | 'plugin' | 'retry' = 'user';
  let requestedAt = Date.now();
  let reads = 0;
  const requests: string[] = [];
  const posts: string[] = [];
  const initial = createFakePluginHost({ pluginId: 'email-unsubscribe' });
  let harness = initial.harness;
  let db = initial.bb.storage.database();
  function stubHost() {
    harness.sdk.stub('threads.events.list', () => dispatch === 'unknown' ? [] : [{
      type: 'client/turn/requested', createdAt: requestedAt,
      data: { initiator: 'user', senderThreadId: dispatch === 'delegated' ? 'thr_sender' : null,
        originPluginId: dispatch === 'plugin' ? 'fixture' : undefined, retryOfRequestId: dispatch === 'retry' ? 'old' : undefined,
        input: [{ type: 'text', text: dispatch === 'automation' ? '[bb automation due:synthetic]\n\nUnsubscribe' : 'Unsubscribe from this message' }] },
    }]);
    harness.sdk.stub('plugins.callRpc', ({ method }) => {
      assert.equal(method, 'unsubscribeMessage');
      reads++;
      return { status: 'ok', mailbox: account, mime: message, ...(options.contextualRecipient
        ? { contextualRecipient: options.contextualRecipient } : {}) };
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
    changeSender: () => { message = mime(undefined, 'other@example.com'); },
    changeAccount: () => { account = 'other@example.org'; },
    automation: () => { dispatch = 'automation'; },
    newRequest: (source: typeof dispatch = 'user') => { dispatch = source; requestedAt = Date.now() + 1; },
    fingerprint: () => createHash('sha256').update(createHash('sha256')
      .update(JSON.stringify([target.provider, mailbox, target.emailId])).digest('hex')).update(Buffer.from(message, 'base64')).digest('hex'),
    seed: (result: object) => {
      const key = createHash('sha256').update(JSON.stringify([target.provider, mailbox, target.emailId])).digest('hex');
      db.prepare('INSERT OR REPLACE INTO unsubscribe_receipts (target, result) VALUES (?, ?)').run(key, JSON.stringify(result));
    },
    saved: () => db.prepare('SELECT result FROM unsubscribe_receipts').all().map((row: { result: string }) => JSON.parse(row.result)),
    removeReceipt: () => db.prepare('DELETE FROM unsubscribe_receipts').run(),
    history: () => db.prepare('SELECT previous_result FROM unsubscribe_recovery_history').all()
      .map((row: { previous_result: string }) => JSON.parse(row.previous_result)),
    close: () => harness.lifecycle.dispose(),
    reload: async () => {
      ({ harness } = await harness.lifecycle.reload(bb => {
        db = bb.storage.database();
        plugin(bb, ports);
      }));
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
    ['website_approval_missing', hostedForm.replace('csrf_token', 'List-Unsubscribe')],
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

const legacyStopped = { status: 'unverified', method: 'reviewed_web', reason: 'reviewed_form_stopped' };

const websiteLink = 'https://lists.example.net/confirm/SYNTHETIC_PATH_01?k=SYNTHETIC_QUERY_02';
const websiteBody = 'List-Unsubscribe=One-Click';
const websiteForm = (action = '') => `<form method="post" action="${action}">
  <input type="hidden" name="List-Unsubscribe" value="One-Click">
  <button>Unsubscribe</button></form>`;
const websiteStop = { ...legacyStopped, formDiagnostics: { route: 'generic', rule: 'one_click_field',
  formMethod: 'post', sameSite: 'same_origin', fieldCategories: ['operation', 'other'],
  listMatch: 'absent', tokenMatch: 'absent', recipientMatch: 'absent' } };
const stopEvidence = (fx: ReturnType<typeof fixture>) => ({ fingerprint: fx.fingerprint(), oneClickAttempted: false,
  recordedAt: Date.now(), revision: '00000000-0000-4000-8000-000000000000' });

test('the approved GET form submits once to the exact website URL and records confirmation', async t => {
  const wire: unknown[] = [];
  const web = createWebRequest((at, request, respond) => Object.assign(new EventEmitter(), {
    end(body?: string) {
      wire.push([at.href, request.method, body]);
      queueMicrotask(() => {
        const response = new IncomingMessage(new Socket());
        response.statusCode = 200;
        response.headers = { 'content-type': 'text/html; charset=utf-8' };
        respond(response);
        response.push(Buffer.from(body ? confirmation : websiteForm(new URL(websiteLink).pathname + new URL(websiteLink).search)));
        response.push(null);
      });
    },
  }), async () => ({ address: '192.0.2.1', family: 4 }));
  const fx = fixture({ link: websiteLink, web });
  t.after(fx.close);
  const result = fx.call();
  const review = await fx.interaction();
  assert.deepEqual(wire, []);
  fx.host().behavior.submitInteraction(review.id, 'unsubscribe');
  const confirmed = { status: 'confirmed', method: 'reviewed_web', reason: 'website_form_confirmed' };
  assert.deepEqual(await result, confirmed);
  await fx.reload();
  assert.deepEqual(await fx.call(), confirmed);
  assert.deepEqual(fx.saved(), [confirmed]);
  assert.deepEqual(wire, [[websiteLink, 'GET', undefined], [websiteLink, 'POST', websiteBody]]);
});

test('the website operation needs the exact opaque target and a single visible static POST control', async t => {
  const html = websiteForm();
  const { pathname, search } = new URL(websiteLink);
  for (const [name, page, rule, link] of [
    ['wrong value', html.replace('One-Click', 'all'), 'website_operation_invalid'],
    ['duplicate normalized name', html.replace('<button>', '<input type="hidden" name="list_unsubscribe" value="One-Click"><button>'), 'website_operation_invalid'],
    ['query action field', websiteForm(pathname + search + '&list_unsubscribe=One-Click'), 'website_operation_invalid'],
    ['GET', html.replace('method="post"', 'method="get"'), 'website_operation_invalid'],
    ['path changed', websiteForm('/confirm/SYNTHETIC_PATH_02' + search), 'website_action_path_changed'],
    ['opaque query changed', websiteForm(pathname + '?k=SYNTHETIC_NEW_VALUE'), 'website_action_query_changed'],
    ['opaque query dropped', websiteForm(pathname), 'website_action_query_changed'],
    ['no opaque target', html, 'website_target_unbound', 'https://lists.example.net/confirm'],
    ['cross origin', websiteForm('https://other.example.org' + pathname + search), 'unsafe_action'],
    ['unsafe host', websiteForm('https://127.0.0.1' + pathname + search), 'unsafe_action'],
    ['hidden button', html.replace('<button>', '<button style="opacity: 0">'), 'ambiguous_submit'],
    ['closed disclosure', html.replace('<button>Unsubscribe</button>', '<details><button>Unsubscribe</button></details>'), 'ambiguous_submit'],
    ['hidden label', html.replace('<button>Unsubscribe</button>', '<button value="Unsubscribe"><span hidden>Unsubscribe</span></button>'), 'ambiguous_submit'],
    ['ambiguous button', html.replace('</form>', '<button>Stay subscribed</button></form>'), 'ambiguous_submit'],
    ['broad scope', html.replace('<button>', '<h1>Unsubscribe from all newsletters</h1><button>'), 'broad_scope'],
    ['plain text response', html, 'website_page_not_html'],
  ] as const) await t.test(name, async sub => {
    const fx = fixture({ link: link ?? websiteLink, web: async () =>
      ({ status: 200, html: page, htmlDocument: name !== 'plain text response' }) });
    sub.after(fx.close);
    const task = fx.call();
    fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
    const stopped = await task;
    assert.equal(stopped.formDiagnostics.rule, rule);
    assert.deepEqual(fx.requests, [link ?? websiteLink]);
    assert.deepEqual(fx.posts, []);
    assert.doesNotMatch(JSON.stringify([stopped, fx.host().inspection.logEntries]), /SYNTHETIC_|other\.example|https:/);
  });
});

test('an ordinary same-site flow must obtain native approval for this website form', async t => {
  const fx = fixture({ link: websiteLink, from: 'list@lists.example.net', post: '', web: async () =>
    ({ status: 200, html: websiteForm(), htmlDocument: true }) });
  t.after(fx.close);
  fx.automation();
  assert.equal((await fx.call()).reason, 'website_form_review_required');
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
  fx.newRequest();
  const pendingReview = fx.call();
  fx.host().behavior.cancelInteraction((await fx.interaction()).id);
  assert.equal((await pendingReview).reason, 'review_not_approved');
  assert.deepEqual(fx.requests, [websiteLink, websiteLink]);
  assert.deepEqual(fx.posts, []);
  assert.deepEqual(fx.host().inspection.sdk.callsTo('threads.spawn'), []);
});

test('one fresh, explicit request can reuse the approval in an exact pre-submission receipt', async t => {
  for (const settled of ['confirmed', 'connection lost'] as const) await t.test(settled, async sub => {
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    const fx = fixture({ link: websiteLink, dkim: true, verified: true, web: async (_at, _signal, body) => {
      if (!body) return { status: 200, html: websiteForm(), htmlDocument: true };
      await waiting;
      if (settled === 'connection lost') throw new WebFailure('transport', true);
      return { status: 200, html: confirmation, htmlDocument: true };
    } });
    sub.after(() => { finish(); return fx.close(); });
    const previous = { ...websiteStop, stopped: stopEvidence(fx) };
    fx.seed(previous);
    await fx.reload();
    const args = { resumeApprovedWebsite: true };
    assert.deepEqual(await fx.call(args), websiteStop);
    for (const source of ['automation', 'delegated', 'plugin', 'retry', 'unknown'] as const) {
      fx.newRequest(source);
      assert.deepEqual(await fx.call(args), websiteStop);
    }
    assert.equal((await fx.call({ receiptOnly: true })).preflight.recovery, 'approved_website');
    assert.deepEqual(fx.history(), []);
    assert.deepEqual(fx.requests, []);
    fx.newRequest();
    const resumed = fx.call(args);
    for (let i = 0; i < 50 && fx.posts.length === 0; i++) await setImmediate();
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);
    assert.deepEqual(fx.history(), [previous]);
    assert.equal((await fx.call(args, 'thr_race')).reason, 'prior_attempt_may_have_run');
    finish();
    const final = await resumed;
    assert.equal(final.reason, settled === 'confirmed' ? 'website_form_confirmed' : 'transport');
    assert.equal(final.status, settled === 'confirmed' ? 'confirmed' : 'unverified');
    assert.equal(final.method, 'reviewed_web');
    await fx.reload();
    fx.newRequest();
    assert.deepEqual(await fx.call(), final);
    assert.equal((await fx.call(args)).reason, final.reason);
    assert.deepEqual(fx.requests, [websiteLink, websiteLink]);
    assert.deepEqual(fx.posts, [websiteBody]);
  });
});

test('an exact opaque target can be carried by either the path or an unfamiliar query key', async t => {
  for (const link of [websiteLink.split('?')[0]!, 'https://lists.example.net/confirm?k=SYNTHETIC_QUERY_02']) {
    const fx = fixture({ link, web: async (_at, _signal, body) => ({ status: body ? 202 : 200,
      html: body ? confirmation : websiteForm(), htmlDocument: true }) });
    t.after(fx.close);
    const task = fx.call();
    fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
    const result = await task;
    assert.equal(result.status, 'unverified');
    assert.equal(result.reason, 'reviewed_form_confirmation_missing');
    assert.deepEqual(await fx.call(), result);
    assert.deepEqual(fx.requests, [link, link]);
    assert.deepEqual(fx.posts, [websiteBody]);
  }
});

test('a removed recovery reservation stops the form before POST', async t => {
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const fx = fixture({ link: websiteLink, web: async () => {
    await waiting;
    return { status: 200, html: websiteForm(), htmlDocument: true };
  } });
  t.after(() => { finish(); return fx.close(); });
  const previous = { ...websiteStop, stopped: stopEvidence(fx) };
  fx.seed(previous);
  fx.newRequest();
  const pending = fx.call({ resumeApprovedWebsite: true });
  for (let i = 0; i < 50 && fx.requests.length === 0; i++) await setImmediate();
  assert.deepEqual(fx.requests, [websiteLink]);
  fx.removeReceipt();
  finish();
  assert.equal((await pending).reason, 'prior_attempt_may_have_run');
  assert.deepEqual(fx.history(), [previous]);
  assert.deepEqual(fx.posts, []);
});

test('the explicit continuation preserves missing or unsafe evidence and asks only for a supported fresh choice', async t => {
  for (const condition of ['missing receipt', 'missing stop evidence', 'changed MIME', 'prior POST', 'changed form', 'missing native approval'] as const) {
    await t.test(condition, async sub => {
      const changedForm = condition === 'changed form';
      const missingApproval = condition === 'missing native approval';
      const link = missingApproval ? 'https://u12345.ct.sendgrid.net/wf/unsubscribe?data=SYNTHETIC_QUERY_02' : websiteLink;
      const fx = fixture({ link, web: async (_at, _signal, body) =>
        ({ status: 200, html: body ? confirmation : changedForm ? approvedForm : websiteForm(), htmlDocument: true }) });
      sub.after(fx.close);
      const previous = { ...websiteStop, ...(missingApproval ? { formDiagnostics: { ...websiteStop.formDiagnostics,
        route: 'sendgrid_wf_unsubscribe' } } : {}), stopped: condition === 'missing stop evidence' ? undefined :
        { ...stopEvidence(fx), oneClickAttempted: condition === 'prior POST' } };
      fx.seed(previous);
      if (condition === 'changed MIME') fx.changeMessage(websiteLink + '3');
      if (condition === 'missing receipt') fx.removeReceipt();
      fx.newRequest();
      const pending = fx.call({ resumeApprovedWebsite: true });
      if (missingApproval) {
        const review = await fx.interaction();
        assert.equal(review.title, 'Visit unsubscribe site again');
        assert.deepEqual(fx.requests, []);
        fx.host().behavior.submitInteraction(review.id, 'revisit_unsubscribe_site');
        assert.equal((await pending).status, 'confirmed');
        assert.deepEqual(fx.posts, [websiteBody]);
      } else {
        const result = await pending;
        assert.equal(result.reason, condition === 'missing receipt' ? 'review_evidence_missing' : 'reviewed_form_stopped');
        if (changedForm) assert.equal(result.formDiagnostics.rule, 'website_form_changed');
        assert.deepEqual(fx.requests, changedForm ? [websiteLink] : []);
        assert.deepEqual(fx.posts, []);
      }
      assert.deepEqual(fx.host().inspection.pendingInteractions, []);
    });
  }
});

test('a legacy stop with a DKIM header needs fresh website approval and archives the receipt without replaying one-click', async t => {
  const recipientForm = `<form method="post" action="/remove">
    <input type="hidden" name="key" value="SYNTHETIC_LINK_TOKEN">
    <input type="email" name="email" value="${mailbox}"><button>Unsubscribe</button></form>`;
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const fx = fixture({ dkim: true, verified: true, web: async (_at, _signal, body) => {
    if (!body) return { status: 200, html: recipientForm };
    await waiting;
    return { status: 200, html: confirmation };
  } });
  t.after(() => { finish(); fx.close(); });
  fx.seed(legacyStopped);
  await fx.reload();
  const inspection = await fx.call({ receiptOnly: true });
  assert.deepEqual(inspection.receipt, legacyStopped);
  assert.equal(inspection.preflight.recovery, 'legacy_approval_required');
  assert.match(inspection.preflight.recoveryGuidance, /approve|choose Visit again and unsubscribe/);
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
  assert.deepEqual(fx.requests, []);

  const skipped = fx.call({}, 'thr_skip');
  const skipReview = await fx.interaction();
  assert.equal(skipReview.threadId, 'thr_skip');
  assert.deepEqual((skipReview.payload as { step: unknown }).step, { kind: 'recovery', legacy: true });
  assert.deepEqual(await fx.call(), legacyStopped);
  assert.deepEqual(fx.saved(), [legacyStopped]);
  fx.host().behavior.cancelInteraction(skipReview.id);
  assert.equal((await skipped).reason, 'review_not_approved');
  assert.deepEqual(fx.history(), []);
  assert.deepEqual(fx.requests, []);

  fx.newRequest();
  const resumed = fx.call({ account: mailbox }, 'thr_recover');
  const review = await fx.interaction();
  fx.host().behavior.submitInteraction(review.id, 'revisit_unsubscribe_site');
  for (let i = 0; i < 50 && fx.posts.length < 1; i++) await setImmediate();
  assert.deepEqual(fx.history(), [legacyStopped]);
  assert.equal((await fx.call({}, 'thr_race')).reason, 'prior_attempt_may_have_run');
  assert.equal((await fx.host().behavior.callRpc('status', null) as { activeAttempts: number }).activeAttempts, 1);
  finish();
  assert.equal((await resumed).status, 'confirmed');
  assert.deepEqual(fx.requests, [url, 'https://email.example.net/remove']);
  assert.deepEqual(fx.posts, ['key=SYNTHETIC_LINK_TOKEN&email=reader%40example.org']);
  await fx.reload();
  assert.equal((await fx.call()).status, 'confirmed');
  assert.equal(fx.requests.length, 2);
});

test('current stopped-form evidence survives reload and can be inspected across threads', async t => {
  const link = url + '&list_id=weekly.example.net';
  const html = `<form method="post" action="/remove"><input type="hidden" name="key" value="SYNTHETIC_LINK_TOKEN">
    <input type="hidden" name="email" value="${mailbox}"><input type="hidden" name="private_field_123" value="SYNTHETIC_OTHER">
    <button>Confirm unsubscribe</button></form>`;
  const fx = fixture({ link, web: async () => ({ status: 200, html }) });
  t.after(fx.close);
  const first = fx.call();
  fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
  const stopped = await first;
  assert.equal(stopped.reason, 'reviewed_form_stopped');
  assert.deepEqual(stopped.formDiagnostics, { route: 'generic', rule: 'list_selector_dropped', formMethod: 'post',
    sameSite: 'same_origin', fieldCategories: ['token', 'recipient', 'other'], listMatch: 'missing', tokenMatch: 'matched', recipientMatch: 'matched' });
  await fx.reload();
  assert.deepEqual(await fx.call({}, 'thr_other'), stopped);
  for (const source of ['unknown', 'delegated', 'automation', 'plugin', 'retry'] as const) {
    fx.newRequest(source);
    assert.deepEqual(await fx.call({}, 'thr_other'), stopped);
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);
  }
  const inspection = await fx.call({ receiptOnly: true }, 'thr_follow_up');
  assert.deepEqual(inspection.receipt.formDiagnostics, stopped.formDiagnostics);
  assert.equal(inspection.preflight.recovery, 'eligible');
  fx.newRequest();
  const retry = fx.call({}, 'thr_retry');
  fx.host().behavior.submitInteraction((await fx.interaction()).id, 'revisit_unsubscribe_site');
  assert.deepEqual(await retry, stopped);
  assert.equal(fx.history().length, 1);
  assert.notEqual(fx.history()[0].stopped.revision, fx.saved()[0].stopped.revision);
  assert.equal(fx.requests.length, 2);
  assert.deepEqual(fx.posts, []);
  assert.doesNotMatch(JSON.stringify([stopped, inspection, fx.host().inspection.logEntries]), /SYNTHETIC_|weekly\.example|reader@|private_field_123|https:/);
});

test('recovery approval must match the exact card, fresh message and unchanged receipt', async t => {
  for (const stale of ['approval', 'message', 'mailbox', 'receipt', 'reload'] as const) await t.test(stale, async sub => {
    const fx = fixture({ dkim: true });
    sub.after(fx.close);
    fx.seed(legacyStopped);
    const pending = fx.call();
    const review = await fx.interaction();
    if (stale === 'message') fx.changeMessage(url + '2');
    if (stale === 'mailbox') fx.changeAccount();
    const newerReceipt = { status: 'unverified', method: 'reviewed_web', reason: 'reviewed_form_confirmation_missing' };
    if (stale === 'receipt') fx.seed(newerReceipt);
    if (stale === 'reload') await fx.reload();
    else fx.host().behavior.submitInteraction(review.id, stale === 'approval' ? 'unsubscribe' : 'revisit_unsubscribe_site');
    assert.equal((await pending).reason, stale === 'receipt' ? newerReceipt.reason :
      stale === 'message' || stale === 'mailbox' ? 'review_evidence_changed' : 'review_not_approved');
    assert.deepEqual(fx.saved(), [stale === 'receipt' ? newerReceipt : legacyStopped]);
    assert.deepEqual(fx.history(), []);
    assert.deepEqual(fx.requests, []);
  });
});

test('uncertain and accepted requests cannot open a recovery card', async t => {
  for (const previous of [
    ...['transport', 'reviewed_form_confirmation_missing',
      'prior_attempt_may_have_run', 'reviewed_form_stopped_other'].map(reason => ({ ...legacyStopped, reason })),
    ...['transport', 'unexpected_post_response'].map(reason => ({ status: 'unverified', method: 'one_click', reason })),
    { status: 'request_sent', method: 'one_click', reason: 'one_click_accepted' },
  ]) {
    const fx = fixture({ dkim: true });
    t.after(fx.close);
    fx.seed(previous);
    assert.deepEqual(await fx.call({}, 'thr_other'), previous);
    const inspection = await fx.call({ receiptOnly: true });
    assert.equal(inspection.preflight.recovery, 'no_stopped_form');
    assert.deepEqual(fx.requests, []);
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);
  }

  const fx = fixture({ verified: true, web: async (_at, _signal, body) => body?.has('List-Unsubscribe')
    ? { status: 405, html: '' } : { status: 200, html: approvedForm.replace('name="key"', 'name="email"') } });
  t.after(fx.close);
  const pending = fx.call();
  fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
  const stopped = await pending;
  assert.equal(stopped.reason, 'reviewed_form_stopped');
  fx.newRequest();
  assert.deepEqual(await fx.call({}, 'thr_other'), stopped);
  assert.equal((await fx.call({ receiptOnly: true })).preflight.recovery, 'prior_submission_possible');
  assert.deepEqual(fx.requests, [url, url]);
});

test('amended legacy receipts and changed or broader links cannot authorize recovery', async t => {
  for (const [previous, options] of [
    [{ ...legacyStopped, stopped: null }, {}],
    [{ ...legacyStopped, reservationId: 'synthetic' }, {}],
    [{ ...legacyStopped, diagnostics: { httpStatus: 503, responseClass: 'server_error', nextStep: 'manual_confirmation' } }, {}],
    [{ ...legacyStopped, stopped: { fingerprint: 'a'.repeat(64), oneClickAttempted: false, recordedAt: 1,
      revision: '00000000-0000-4000-8000-000000000000' } }, {}],
    [legacyStopped, { html: `<a href="${url}">Unsubscribe from all email</a>` }],
  ] as const) {
    const fx = fixture({ dkim: true, ...options });
    t.after(fx.close);
    fx.seed(previous);
    assert.equal((await fx.call({ receiptOnly: true })).preflight.recovery, 'evidence_changed');
    assert.equal((await fx.call()).reason, legacyStopped.reason);
    assert.deepEqual(fx.saved(), [previous]);
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);
    assert.deepEqual(fx.requests, []);
  }
});

test('BB offers one exact list option and submits the saved form only after that choice', async t => {
  for (const decision of ['approve', 'skip', 'stale', 'wrong approval'] as const) await t.test(decision, async sub => {
    const link = url + '&list_id=weekly.example.net';
    const html = `<form method="post" action="/remove"><input type="hidden" name="key" value="SYNTHETIC_LINK_TOKEN">
      <select name="list_id"><option value="other.example.net" selected>Other newsletter</option>
      <option value="weekly.example.net">Weekly newsletter</option></select><button>Confirm unsubscribe</button></form>`;
    const fx = fixture({ link, web: async (_at, _signal, body) => ({ status: 200, html: body ? confirmation : html }) });
    sub.after(fx.close);
    fx.seed(legacyStopped);
    const pending = fx.call();
    fx.host().behavior.submitInteraction((await fx.interaction()).id, 'revisit_unsubscribe_site');
    const choice = await fx.interaction();
    assert.deepEqual((choice.payload as { step: unknown }).step, { kind: 'list_choice', label: 'Weekly newsletter', position: 2 });
    assert.doesNotMatch(JSON.stringify(choice), /other\.example|weekly\.example|SYNTHETIC_LINK_TOKEN/);
    assert.deepEqual(fx.requests, [link]);
    if (decision === 'stale') fx.changeMessage(url);
    if (decision === 'skip') fx.host().behavior.cancelInteraction(choice.id);
    else fx.host().behavior.submitInteraction(choice.id, decision === 'wrong approval' ? 'revisit_unsubscribe_site' : 'unsubscribe_selected_list');
    assert.equal((await pending).reason, decision === 'approve' ? 'sender_confirmed' : 'reviewed_form_choice_skipped');
    assert.deepEqual(fx.posts, decision === 'approve' ? ['key=SYNTHETIC_LINK_TOKEN&list_id=weekly.example.net'] : []);
  });
});

test('a reviewed recipient field needs a matching prefilled address and preserved link token', async t => {
  for (const [name, recipient, token, method, tokenMatch, recipientMatch] of [
    ['other recipient', 'other@example.org', 'SYNTHETIC_LINK_TOKEN', 'post', 'matched', 'different'],
    ['other token', mailbox, 'SYNTHETIC_CHANGED_TOKEN', 'post', 'different', 'matched'],
    ['GET exposes recipient', mailbox, 'SYNTHETIC_LINK_TOKEN', 'get', 'matched', 'matched'],
  ] as const) await t.test(name, async sub => {
    const html = `<form method="${method}" action="/remove"><input type="hidden" name="key" value="${token}">
      <input type="hidden" name="email" value="${recipient}"><button>Confirm unsubscribe</button></form>`;
    const fx = fixture({ web: async () => ({ status: 200, html }) });
    sub.after(fx.close);
    fx.seed(legacyStopped);
    const attempt = fx.call();
    fx.host().behavior.submitInteraction((await fx.interaction()).id, 'revisit_unsubscribe_site');
    const stopped = await attempt;
    assert.equal(stopped.formDiagnostics.rule, 'personal_fields');
    assert.equal(stopped.formDiagnostics.tokenMatch, tokenMatch);
    assert.equal(stopped.formDiagnostics.recipientMatch, recipientMatch);
    assert.deepEqual(fx.requests, [url]);
    assert.deepEqual(fx.posts, []);
    assert.doesNotMatch(JSON.stringify([stopped, fx.host().inspection.logEntries]), /SYNTHETIC_|example\.org|https:/);
  });
});

test('receipt inspection distinguishes direct, unverified and tracking routes without visiting any link', async t => {
  for (const [link, route, anchored] of [
    [sendGridLink, 'sendgrid_group', true],
    [sendGridLink.replace('/asm/unsubscribe/', '/ls/click'), 'sendgrid_tracking', false],
    [sendGridLink.replace('u12345.', 'u12346.'), 'sendgrid_unverified_direct', false],
    ['https://u12345.ct.sendgrid.net/wf/unsubscribe?data=SYNTHETIC_LINK_TOKEN', 'sendgrid_wf_unsubscribe', false],
    ['https://u12345.ct.sendgrid.net/wf/unsubscribe/?data=SYNTHETIC_LINK_TOKEN', 'unrecognized', false],
    ['https://ct.sendgrid.net/wf/unsubscribe?data=SYNTHETIC_LINK_TOKEN', 'unrecognized', false],
  ] as const) {
    const fx = fixture({ link, post: '', html: sendGridFooter(link) });
    t.after(fx.close);
    fx.seed(legacyStopped);
    const inspection = await fx.call({ receiptOnly: true });
    assert.deepEqual(inspection.receipt, legacyStopped);
    assert.equal(inspection.preflight.route, route);
    assert.equal(inspection.preflight.hostedScopeAnchored, anchored);
    assert.doesNotMatch(JSON.stringify(inspection), /12345|group_id|SYNTHETIC_|sendgrid\.net/);
    assert.deepEqual(fx.requests, []);
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);
  }
});

const trackingLink = 'https://u12345.ct.sendgrid.net/ls/click?key=SYNTHETIC_LINK_TOKEN';
const redirectedLink = 'https://lists.example.com/unsubscribe?key=SYNTHETIC_REDIRECT_TOKEN';

test('a tracking redirect to a recognized SendGrid group still needs independent site approval', async t => {
  const trackedGroup = trackingLink + '&group_id=12';
  const directGroup = sendGridLink.replace('u12345.ct.sendgrid.net', 'sendgrid.net');
  const fx = fixture({ link: trackedGroup, post: '', web: async (destination, _signal, body) =>
    destination.href === trackedGroup ? { status: 302, location: directGroup, html: '' }
      : { status: 200, html: body ? confirmation : hostedForm } });
  t.after(fx.close);
  const pending = fx.call();
  fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
  const second = await fx.interaction();
  assert.equal(pageReviewPayload.parse(second.payload).step?.kind, 'redirect');
  assert.deepEqual(fx.requests, [trackedGroup]);
  fx.host().behavior.submitInteraction(second.id, 'unsubscribe_at_redirect_destination');
  assert.equal((await pending).status, 'confirmed');
  assert.deepEqual(fx.requests, [trackedGroup, directGroup, new URL('/asm/unsubscribe/', directGroup).href]);
  assert.match(fx.posts[0]!, /(?:^|&)group_id=12&/);
});

const contextualFooter = (link = trackingLink) =>
  `<h1>Climbing Club monthly newsletter</h1><p>New routes and events for December.</p>
   <p>Visit https://other.example/SYNTHETIC_ADDRESS or refer to SYNTHETIC_<span>LINK_TOKEN</span>.</p>
   <footer><p>To <strong>unsubscribe</strong> from this mailing list, click <a href="${link}">here</a>.</p></footer>`;

async function contextualNominationFor(fx: ReturnType<typeof fixture>) {
  const result = await fx.host().behavior.callRpc('unsubscribeReviewEvidence', reviewTarget, reviewCaller);
  const { context } = unsubscribeReviewRpc.unsubscribeReviewEvidence.output.parse(result);
  assert.ok(context);
  assert.match(context.text, /Climbing Club monthly newsletter[\s\S]*unsubscribe from this mailing list, click\s*\[link 1\]\s*here/);
  assert.doesNotMatch(JSON.stringify(context), /https:|sendgrid\.net|SYNTHETIC_/);
  return { fingerprint: context.fingerprint, link: 1, kind: 'newsletter' as const };
}

async function selectContextualRow(fx: ReturnType<typeof fixture>) {
  const nomination = await contextualNominationFor(fx);
  const inspect = await fx.host().behavior.callRpc('unsubscribeReviewInspect', { ...reviewTarget, nomination }, reviewCaller);
  const { candidate } = unsubscribeReviewRpc.unsubscribeReviewInspect.output.parse(inspect);
  assert.equal(candidate?.method, 'website_review');
  assert.ok(candidate);
  assert.equal((await fx.call({ receiptOnly: true })).preflight.route, 'unavailable');
  assert.deepEqual(await fx.host().behavior.callRpc('unsubscribeReviewApply', {
    ...reviewTarget, nomination, fingerprint: candidate.fingerprint,
  }, reviewCaller), { status: 'needs_user', reason: 'contextual_website_review_required' });
  assert.deepEqual(fx.requests, []);
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
}

test('a contextual footer reaches native review and follows only an eligible redirect on the approved origin', async t => {
  for (const [location, expected] of [
    ['/unsubscribe?key=SYNTHETIC_LINK_TOKEN', 'sender_confirmed'],
    ['/preferences?key=SYNTHETIC_LINK_TOKEN', 'reviewed_page_redirect_stopped'],
    ['/checkout?key=SYNTHETIC_LINK_TOKEN', 'reviewed_page_redirect_stopped'],
  ]) await t.test(expected + ' ' + new URL(location!, trackingLink).pathname, async sub => {
    const fx = fixture({ footerOnly: true, post: '', html: contextualFooter(), web: async destination =>
      destination.href === trackingLink ? { status: 302, location, html: '' } : { status: 200, html: confirmation } });
    sub.after(fx.close);
    await selectContextualRow(fx);
    const inspection = await fx.call({ receiptOnly: true });
    assert.equal(inspection.preflight.route, 'sendgrid_tracking');
    assert.equal(inspection.preflight.hostedScopeAnchored, false);
    assert.deepEqual(fx.requests, []);
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);

    const pending = fx.call();
    const review = await fx.interaction();
    assert.equal(review.rendererId, 'unsubscribe-page');
    assert.equal(pageReviewPayload.parse(review.payload).destinationHost, new URL(trackingLink).hostname);
    assert.deepEqual(fx.requests, []);
    fx.host().behavior.submitInteraction(review.id, 'unsubscribe');
    const result = await pending;
    assert.equal(result.reason, expected);
    assert.deepEqual(fx.requests, expected === 'sender_confirmed' ? [trackingLink, new URL(location!, trackingLink).href] : [trackingLink]);
    assert.deepEqual(fx.posts, []);
    assert.doesNotMatch(JSON.stringify([inspection, review, result, fx.host().inspection.logEntries]), /SYNTHETIC_|https:/);
  });
});

test('a reviewed tracking GET saves the destination before a second native approval and never replays the tracker', async t => {
  for (const mode of ['immediate', 'declined', 'reloaded', 'changed message', 'unverified'] as const) await t.test(mode, async sub => {
    const fx = fixture({
      footerOnly: true, post: '', html: contextualFooter(),
      web: async (destination, _signal, body) => {
        if (destination.href === trackingLink) return { status: 302, location: redirectedLink + '#discard', html: '' };
        assert.equal(destination.href, redirectedLink);
        if (!body) return { status: 200, htmlDocument: true, html: '<form method="post"><input type="hidden" name="List-Unsubscribe" value="One-Click"><button>Unsubscribe</button></form>' };
        return mode === 'unverified' ? { status: 202, html: '' } : { status: 200, html: confirmation };
      },
    });
    sub.after(fx.close);
    await selectContextualRow(fx);
    const original = fx.call();
    fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
    let card = await fx.interaction();
    assert.deepEqual(pageReviewPayload.parse(card.payload).step, { kind: 'redirect', sourceHost: new URL(trackingLink).hostname });
    assert.equal(pageReviewPayload.parse(card.payload).destinationHost, 'lists.example.com');
    assert.deepEqual(fx.requests, [trackingLink]);
    assert.equal(fx.saved()[0].redirect.destination, redirectedLink);
    assert.equal((await fx.call({}, 'thr_other')).reason, 'reviewed_redirect_approval_required');
    const inspection = await fx.call({ receiptOnly: true });
    assert.equal(inspection.preflight.recovery, 'redirect_approval_required');
    assert.doesNotMatch(JSON.stringify([card, inspection]), /https:|SYNTHETIC_/);
    let pending = original;
    if (mode === 'declined' || mode === 'reloaded') {
      if (mode === 'declined') fx.host().behavior.cancelInteraction(card.id);
      else await fx.reload();
      assert.equal((await original).reason, 'reviewed_redirect_not_approved');
      assert.equal((await fx.call()).reason, 'reviewed_redirect_approval_required');
      fx.newRequest('retry');
      assert.equal((await fx.call({ resumeApprovedWebsite: true })).reason, 'reviewed_redirect_approval_required');
      assert.deepEqual(fx.host().inspection.pendingInteractions, []);
      fx.newRequest();
      pending = fx.call({ resumeApprovedWebsite: true });
      card = await fx.interaction();
      assert.deepEqual(fx.requests, [trackingLink]);
      if (mode === 'declined') {
        fx.host().behavior.submitInteraction(card.id, 'unsubscribe'); // The old card's value conveys no authority here.
        assert.equal((await pending).reason, 'reviewed_redirect_not_approved');
        assert.deepEqual(fx.requests, [trackingLink]);
        return;
      }
    }
    if (mode === 'changed message') fx.changeSender();
    fx.host().behavior.submitInteraction(card.id, 'unsubscribe_at_redirect_destination');
    const result = await pending;
    if (mode === 'changed message') {
      assert.equal(result.reason, 'review_evidence_changed');
      assert.deepEqual(fx.requests, [trackingLink]);
      return;
    }
    const reason = mode === 'unverified' ? 'reviewed_form_confirmation_missing' : 'website_form_confirmed';
    assert.equal(result.reason, reason);
    fx.newRequest();
    assert.equal((await fx.call({ resumeApprovedWebsite: true })).reason, reason);
    assert.deepEqual(fx.requests, [trackingLink, redirectedLink, redirectedLink]);
    assert.deepEqual(fx.posts, ['List-Unsubscribe=One-Click']);
    assert.doesNotMatch(JSON.stringify([result, fx.saved(), fx.history(), fx.host().inspection.logEntries]), /https:|SYNTHETIC_/);
  });
});

test('redirect review rejects unsafe, broader and repeated destinations, including a redirect after form submission', async t => {
  for (const [location, caseName] of [
    ['http://lists.example.com/unsubscribe?key=SYNTHETIC_REDIRECT_TOKEN', 'HTTP'],
    ['https://127.0.0.1/unsubscribe?key=SYNTHETIC_REDIRECT_TOKEN', 'private address'],
    [redirectedLink + '&scope=all', 'broader scope'],
    [redirectedLink + '&list=other', 'new list'],
    [redirectedLink + '&email=reader@example.org', 'address disclosure'],
    [redirectedLink.replace('/unsubscribe', '/preferences'), 'preferences'],
    [redirectedLink.replace('/unsubscribe', '/unsubscribe/all'), 'broad path'],
    [redirectedLink.replace('/unsubscribe', '/track'), 'another tracker'],
    [redirectedLink, 'second origin change'],
    [redirectedLink, 'redirect after submit'],
  ] as const) await t.test(caseName, async sub => {
    const postRedirect = caseName === 'redirect after submit';
    const secondRedirect = caseName === 'second origin change';
    const fx = fixture({ link: trackingLink, post: '', web: async (destination, _signal, body) => {
      if (destination.href === trackingLink) return { status: 302, location, html: '' };
      if (postRedirect && !body) return { status: 200, html: approvedForm.replace('<form ', '<form method="post" ') };
      return { status: 303, location: trackingLink, html: '' };
    } });
    sub.after(fx.close);
    const result = fx.call();
    fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe');
    if (secondRedirect || postRedirect)
      fx.host().behavior.submitInteraction((await fx.interaction()).id, 'unsubscribe_at_redirect_destination');
    assert.equal((await result).reason, postRedirect ? 'reviewed_form_confirmation_missing' : 'reviewed_page_redirect_stopped');
    assert.deepEqual(fx.requests, postRedirect ? [trackingLink, redirectedLink, 'https://lists.example.com/remove']
      : secondRedirect ? [trackingLink, redirectedLink] : [trackingLink]);
    assert.equal(fx.posts.length, postRedirect ? 1 : 0);
    assert.deepEqual(fx.host().inspection.pendingInteractions, []);
    assert.doesNotMatch(JSON.stringify(fx.host().inspection.logEntries), /https:|SYNTHETIC_|reader@/);
  });
});

test('pre-change redirect receipts cannot re-open either site', async t => {
  const fx = fixture({ link: trackingLink, post: '' });
  t.after(fx.close);
  fx.seed({ status: 'unverified', method: 'reviewed_web', reason: 'reviewed_page_redirect_stopped' });
  const inspection = await fx.call({ receiptOnly: true });
  assert.equal(inspection.preflight.recovery, 'redirect_evidence_missing');
  for (const input of [{}, { resumeApprovedWebsite: true }]) {
    const result = await fx.call(input);
    assert.equal(result.reason, 'reviewed_page_redirect_stopped');
    if (input.resumeApprovedWebsite) assert.match(result.guidance, /may have changed your subscription/);
  }
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
  assert.deepEqual(fx.requests, []);
});

test('a contextual footer on the sender host still requires native approval', async t => {
  const fx = fixture({ footerOnly: true, post: '', html: contextualFooter('https://example.com/leave?token=SYNTHETIC_LINK_TOKEN') });
  t.after(fx.close);
  await selectContextualRow(fx);
  await fx.reload();
  fx.newRequest('plugin');
  assert.equal((await fx.call()).reason, 'contextual_website_review_required');
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
  fx.newRequest();
  const pending = fx.call();
  const review = await fx.interaction();
  assert.deepEqual(fx.requests, []);
  fx.host().behavior.submitInteraction(review.id, 'skip');
  assert.equal((await pending).reason, 'review_not_approved');
  assert.deepEqual(fx.requests, []);
});

test('an exact Fastmail alias is eligible only with account proof, and status-only reads omit all message evidence', async t => {
  const alias = 'private-alias@example.org';
  const deliveryHeaders = [`X-Delivered-to: ${alias}`, `X-Resolved-to: ${mailbox}`];
  const tracking = trackingLink + '&data=' + 'x'.repeat(5400);
  const html = contextualFooter(tracking);
  for (const [proof, headers, status] of [
    [undefined, deliveryHeaders, 'recipient_unverified'],
    ['identity_unavailable', deliveryHeaders, 'identity_unavailable'],
    ['different@example.org', deliveryHeaders, 'recipient_unverified'],
    [alias, ['Delivered-To: different@example.org', ...deliveryHeaders], 'recipient_unverified'],
    [alias, deliveryHeaders, 'available'],
  ] as const) await t.test(status, async sub => {
    const fx = fixture({ footerOnly: true, post: '', to: alias, html, deliveryHeaders: headers, contextualRecipient: proof });
    sub.after(fx.close);
    assert.deepEqual(await fx.host().behavior.callRpc('unsubscribeReviewEvidence',
      { ...reviewTarget, diagnosticsOnly: true }, reviewCaller), { status, context: null });
    if (status === 'available') {
      await selectContextualRow(fx);
      const inspection = await fx.call({ receiptOnly: true });
      assert.equal(inspection.preflight.verifiedRecipient, false);
      const pending = fx.call();
      const card = await fx.interaction();
      fx.host().behavior.submitInteraction(card.id, 'skip');
      assert.equal((await pending).reason, 'review_not_approved');
    }
    assert.deepEqual(fx.requests, []);
    assert.doesNotMatch(JSON.stringify(fx.host().inspection.logEntries), /private-alias|example\.org|SYNTHETIC_/);
  });
});

test('context diagnostics distinguish HTML, headers, sender, and link limits', async t => {
  for (const [options, status] of [
    [{ html: '<p>No link</p>' }, 'no_visible_links'],
    [{ html: '' }, 'html_missing'],
    [{ html: 'x'.repeat(262145) }, 'html_limit'],
    [{ html: contextualFooter(), footerOnly: false }, 'unsubscribe_header_present'],
    [{ html: contextualFooter(), from: 'Invalid' }, 'sender_unverified'],
    [{ html: contextualFooter(trackingLink + '&data=' + 'x'.repeat(8200)) }, 'link_length_limit'],
    [{ html: contextualFooter(trackingLink + '&data=' + 'x'.repeat(4500)) +
      '<p><a href="https://other.example/news?data=' + 'y'.repeat(4500) + '">Read more</a></p>' }, 'redaction_limit'],
    [{ html: '<p>' + 'x'.repeat(48_001) + '</p>' + contextualFooter() }, 'text_limit'],
  ] as const) {
    const fx = fixture({ footerOnly: true, post: '', ...options });
    t.after(fx.close);
    assert.deepEqual(await fx.host().behavior.callRpc('unsubscribeReviewEvidence',
      { ...reviewTarget, diagnosticsOnly: true }, reviewCaller), { status, context: null });
    assert.deepEqual(fx.requests, []);
  }
});

test('the context diagnostic distinguishes a failed exact read and a failed MIME parse without exposing either', async t => {
  const fx = fixture();
  t.after(fx.close);
  const host = fx.host();
  const read = () => host.behavior.callRpc('unsubscribeReviewEvidence', { ...reviewTarget, diagnosticsOnly: true }, reviewCaller);
  host.sdk.stub('plugins.callRpc', () => { throw new Error('SYNTHETIC_PRIVATE_PROVIDER_ERROR'); });
  assert.deepEqual(await read(), { status: 'provider_read_unavailable', context: null });
  host.sdk.stub('plugins.callRpc', () => ({ status: 'missing' }));
  assert.deepEqual(await read(), { status: 'missing', context: null });
  host.sdk.stub('plugins.callRpc', () => ({ status: 'ok', mailbox,
    mime: Buffer.from('Subject: ' + 'SYNTHETIC_PRIVATE_HEADER'.repeat(4000) + '\r\n\r\n').toString('base64') }));
  assert.deepEqual(await read(), { status: 'mime_parse_unavailable', context: null });
  assert.doesNotMatch(JSON.stringify(host.inspection.logEntries), /SYNTHETIC_PRIVATE|example\.org/);
  assert.deepEqual(fx.requests, []);
});

test('a contextual Review row needs a nomination and rejects it when the original changes', async t => {
  const fx = fixture({ footerOnly: true, post: '', html: contextualFooter() });
  t.after(fx.close);
  assert.deepEqual(await fx.host().behavior.callRpc('unsubscribeReviewInspect', reviewTarget, reviewCaller),
    { candidate: null, reason: 'method_unavailable' });
  const nomination = await contextualNominationFor(fx);
  fx.changeSender();
  assert.deepEqual(await fx.host().behavior.callRpc('unsubscribeReviewInspect', { ...reviewTarget, nomination }, reviewCaller),
    { candidate: null, reason: 'method_unavailable' });
  assert.deepEqual(fx.requests, []);
  assert.deepEqual(fx.host().inspection.pendingInteractions, []);
});

test('whole-message evidence excludes purchase, preference, hidden, and conflicting footer destinations', async t => {
  const checkout = '<h1>Your receipt</h1><p>Buy another pass <a href="https://example.com/checkout?key=SYNTHETIC_LINK_TOKEN">here</a>.</p>';
  for (const html of [
    checkout,
    `<p>Manage the preferences for all email here: <a href="${trackingLink}">open</a></p>`,
    `<div style="display: none">${contextualFooter()}</div>`,
    `<details>${contextualFooter()}</details>`,
    contextualFooter() + `<p><a href="${trackingLink}">Unsubscribe from all</a>.</p>`,
    contextualFooter() + `<p>View your receipt <a href="${trackingLink}">here</a>.</p>`,
  ]) {
    const fx = fixture({ footerOnly: true, post: '', html });
    t.after(fx.close);
    const result = unsubscribeReviewRpc.unsubscribeReviewEvidence.output.parse(
      await fx.host().behavior.callRpc('unsubscribeReviewEvidence', reviewTarget, reviewCaller));
    assert.equal(result.context, null);
    assert.ok(['no_visible_links', 'links_filtered'].includes(result.status));
    assert.deepEqual(await fx.host().behavior.callRpc('unsubscribeReviewInspect', {
      ...reviewTarget, nomination: { fingerprint: fx.fingerprint(), link: 1, kind: 'newsletter' },
    }, reviewCaller), { candidate: null, reason: 'method_unavailable' });
    assert.deepEqual(fx.requests, []);
  }
});

test('the SendGrid web form diagnostic still needs a site review and preserves form scope checks', async t => {
  const link = 'https://u12345.ct.sendgrid.net/wf/unsubscribe?data=SYNTHETIC_LINK_TOKEN';
  const html = approvedForm.replace('<button>', '<input type="hidden" name="all" value="1"><button>');
  const fx = fixture({ link, post: '', html: sendGridFooter(link), web: async () => ({ status: 200, html }) });
  t.after(fx.close);
  const pending = fx.call();
  const review = await fx.interaction();
  assert.deepEqual(fx.requests, []);
  fx.host().behavior.submitInteraction(review.id, 'unsubscribe');
  const outcome = await pending;
  assert.equal(outcome.formDiagnostics.route, 'sendgrid_wf_unsubscribe');
  assert.equal(outcome.formDiagnostics.rule, 'broad_scope');
  assert.equal((await fx.call({ receiptOnly: true })).preflight.recovery, 'scope_unavailable');
  assert.deepEqual(fx.requests, [link]);
  assert.deepEqual(fx.posts, []);
});
