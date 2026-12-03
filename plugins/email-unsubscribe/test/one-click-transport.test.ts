import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { IncomingMessage, type IncomingHttpHeaders } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { renderMessage } from '../message.ts';
import { unsubscribeMessage, type Result } from '../unsubscribe.ts';
import { createWebRequest } from '../web.ts';

const mailbox = 'reader@example.com';
const target = 'https://lists.example.com/leave?token=fixture';
const postBody = 'List-Unsubscribe=One-Click';
const acknowledgment = '<h1>You have been unsubscribed.</h1>';

type Reply = { status: number; headers?: IncomingHttpHeaders; body?: string };

async function dispatch(reply: Reply | 'connection_lost') {
  const mime = Buffer.from([
    'From: list@example.com',
    `To: ${mailbox}`,
    `List-Unsubscribe: <${target}>, <mailto:leave@example.com>`,
    'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
    '', 'Synthetic newsletter',
  ].join('\r\n')).toString('base64');
  const message = await renderMessage(mime, mailbox);
  assert.ok(message?.oneClick);

  const requests: unknown[] = [];
  // Supply the incoming response at the Node HTTPS boundary. The actual
  // transport still encodes the POST and reads or discards the response stream.
  const web = createWebRequest((url, options, respond) => {
    return Object.assign(new EventEmitter(), {
      end(this: EventEmitter, body?: string) {
        requests.push({ url: url.href, method: options.method, headers: options.headers, body });
        queueMicrotask(() => {
          if (reply === 'connection_lost') {
            this.emit('error', new Error('Synthetic connection loss'));
            return;
          }
          const response = new IncomingMessage(new Socket());
          response.statusCode = reply.status;
          response.headers = reply.headers ?? {};
          respond(response);
          if (!response.destroyed) {
            if (reply.body) response.push(Buffer.from(reply.body));
            response.push(null);
          }
        });
      },
    });
  }, async () => ({ address: '192.0.2.1', family: 4 }));
  const fallbacks: string[] = [];
  const failures: string[][] = [];
  const result = await unsubscribeMessage(message, {
    web,
    verify: async () => 'verified' as const,
    browser: async () => { fallbacks.push('browser'); return assert.fail('Unexpected browser fallback'); },
    send: async () => { fallbacks.push('mailto'); return assert.fail('Unexpected mailto fallback'); },
    failure: (...fields) => failures.push(fields),
  }, AbortSignal.timeout(2_000));

  assert.deepEqual(fallbacks, []);
  assert.deepEqual(requests, [{
    url: target,
    method: 'POST',
    headers: {
      Accept: 'text/html, application/xhtml+xml, text/plain',
      'Accept-Encoding': 'identity',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(postBody),
    },
    body: postBody,
  }]);
  return { result, failures };
}

for (const [name, status, responseClass, headers, body] of [
  ['redirect to a receipt', 303, 'redirect', { location: '/receipt', 'content-type': 'text/html' }, acknowledgment],
  ['redirect that preserves the method', 307, 'redirect', { location: '/other' }, ''],
  ['rate limit', 429, 'client_error', { 'retry-after': '1' }, ''],
  ['server error with success-looking body', 503, 'server_error', { 'content-type': 'text/html' }, acknowledgment],
  ['partial content with success-looking body', 206, 'success',
    { 'content-type': 'text/html', 'content-range': `bytes 0-${acknowledgment.length - 1}/80` }, acknowledgment],
  ['login behind HTTP 200', 200, 'success', { 'content-type': 'text/html' }, '<form><input type="password"></form>'],
  ['confirmation form behind HTTP 200', 200, 'success', { 'content-type': 'text/html' },
    '<form method="post"><input type="email" name="email"><button>Confirm unsubscribe</button></form>'],
] as const) {
  test(`one-click leaves ${name} unverified after one POST`, async () => {
    const { result, failures } = await dispatch({ status, headers, body });
    assert.deepEqual(result, {
      method: 'one_click', status: 'unverified', reason: 'unexpected_post_response',
      diagnostics: { httpStatus: status, responseClass, nextStep: 'manual_confirmation' },
    });
    assert.deepEqual(failures, [['one_click', `unexpected_post_response ${responseClass} ${status}`]]);
  });
}

for (const [name, reply, status, reason] of [
  ['HTTP acceptance', { status: 202, headers: { 'content-type': 'text/plain' }, body: 'Request queued.' },
    'request_sent', 'one_click_accepted'],
  ['HTTP acceptance with a success-looking body', { status: 202, headers: { 'content-type': 'text/html' }, body: acknowledgment },
    'request_sent', 'one_click_accepted'],
  ['HTTP success without content', { status: 204 }, 'request_sent', 'one_click_accepted'],
  ['an explicit HTML acknowledgment', { status: 200, headers: { 'content-type': 'text/html' }, body: acknowledgment },
    'confirmed', 'sender_confirmed'],
  ['an explicit plain-text acknowledgment', {
    status: 200, headers: { 'content-type': 'text/plain; charset=UTF-8' },
    body: 'You have been successfully unsubscribed from this mailing list.',
  }, 'confirmed', 'sender_confirmed'],
] as const satisfies ReadonlyArray<readonly [string, Reply, Result['status'], string]>) {
  test(`one-click classifies ${name} after one POST`, async () => {
    assert.deepEqual(await dispatch(reply), { result: { method: 'one_click', status, reason }, failures: [] });
  });
}

test('one-click leaves a connection loss after dispatch unverified', async () => {
  assert.deepEqual(await dispatch('connection_lost'), {
    result: { method: 'one_click', status: 'unverified', reason: 'transport' },
    failures: [['one_click', 'transport']],
  });
});
