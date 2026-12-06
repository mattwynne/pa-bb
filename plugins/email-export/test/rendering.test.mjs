import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readlink, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { extractText } from 'unpdf';
import { chromePdf, isolationArgs } from '../chrome.ts';
import { ExportError } from '../errors.ts';
import { sanitizeHtml } from '../html.ts';
import { parseMessage } from '../mime.ts';
import { exportPdf, verifyPdf } from '../pdf.ts';
import { publishPdf } from '../storage.ts';
import { original, png } from './fixtures.mjs';

const signal = new AbortController().signal;
const source = {
  provider: 'gmail', mailbox: 'mail@example.test', messageId: 'abc123',
  originalSha256: 'a'.repeat(64), retrievedAt: '2026-06-01T12:30:00.000Z',
};
const read = async bytes => (await extractText(new Uint8Array(bytes), { mergePages: true })).text;
const rejectsWith = (fn, status) => assert.rejects(fn, error => error instanceof ExportError && error.status === status);

test('MIME keeps related resources in the selected branch and decodes declared charset and transfer encoding', async () => {
  const message = await parseMessage(original(), signal);
  assert.match(message.headers.From, /^Café/);
  assert.match(message.text, /Café receipt CAD 34.50 in original plaintext/);
  assert.match(message.html, /Selected HTML branch/);
  assert.doesNotMatch(message.html, /OLD_ALTERNATIVE|ATTACHED_HTML/);
  assert.equal((await message.raster('logo@test')).bytes.toString('base64'), png);
  assert.equal(await message.raster('unselected@test'), undefined);
  const safe = await sanitizeHtml(message.html, message.raster, signal);
  assert.match(safe.markup, /src="data:image\/png;base64,/);
  assert.match(safe.css, /td\{color:#25364a;padding:10px\}/);
  assert.doesNotMatch(safe.markup + safe.css, /https:|file:|@import|onload|srcset|SCRIPT_SENTINEL|SVG_SENTINEL/);
});

test('CID raster allowlist rejects an oversized dimension, APNG, SVG and ambiguous parts', async () => {
  const bytes = Buffer.from(png, 'base64');
  bytes.writeUInt32BE(3000, 16);
  const html = '<img src="cid:big@test"><img src="cid:animation@test"><img src="cid:false@test"><img src="cid:ambiguous@test">';
  const assets = new Map([
    ['big@test', bytes],
    ['animation@test', Buffer.concat([Buffer.from(png, 'base64'), Buffer.from('acTL')])],
    ['false@test', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
  ]);
  const result = await sanitizeHtml(html, async id => {
    const bytes = assets.get(id);
    return bytes ? { type: 'image/png', bytes } : undefined;
  }, signal);
  assert.equal(result.inlineImages, 0);
  assert.equal(result.omittedImages, 4);
  const duplicate = original().toString().replace('--new--', [
    '--new', 'Content-Type: image/png', 'Content-ID: <logo@test>', 'Content-Transfer-Encoding: base64', '', png, '--new--',
  ].join('\r\n'));
  assert.equal(await (await parseMessage(Buffer.from(duplicate), signal)).raster('logo@test'), undefined);
});

test('malformed MIME and excessive original bytes are refused', async () => {
  await rejectsWith(() => parseMessage(Buffer.from('arbitrary payload'), signal), 'malformed');
  await rejectsWith(() => parseMessage(Buffer.from(original().toString().replace('start="<root@test>"', 'start="<missing@test>"')), signal), 'malformed');
  await rejectsWith(() => parseMessage(Buffer.alloc(4 * 1024 * 1024 + 1), signal), 'too_large');
});

test('plaintext fallback is labeled and read back, with a clear outcome for corrupt PDF, absent fallback or unencodable text', async () => {
  const message = await parseMessage(original(), signal);
  const noted = [];
  const result = await exportPdf(source, message, signal, (...event) => noted.push(event),
    async () => { throw new ExportError('renderer_unavailable'); });
  assert.deepEqual(noted, [['html_fallback', 'renderer_unavailable']]);
  assert.equal(result.method, 'original_plaintext');
  assert.equal(result.fallbackReason, 'renderer_unavailable');
  const text = await read(result.bytes);
  assert.match(text, /Original plaintext \(text-only rendering\)/);
  assert.match(text, /Café receipt CAD 34.50 in original plaintext/);
  await rejectsWith(() => verifyPdf(Buffer.from('not a PDF'), [], ['missing'], signal), 'readback_failed');
  await rejectsWith(() => verifyPdf(result.bytes, [['Provider message ID', 'other-id']], ['missing'], signal), 'readback_failed');
  await rejectsWith(() => exportPdf(source, { ...message, text: undefined }, signal, () => {}, async () => Buffer.from('invalid')), 'readback_failed');
  await rejectsWith(() => exportPdf(source, { ...message, text: undefined }, signal, () => {},
    async () => { throw new ExportError('renderer_unavailable'); }), 'renderer_unavailable');
  await rejectsWith(() => exportPdf(source, { ...message, text: '漢字' }, signal, () => {},
    async () => { throw new ExportError('renderer_unavailable'); }), 'fidelity_unavailable');
});

test('storage refuses symlink paths and cancelled writes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'email-export-storage-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await symlink(root, join(root, 'link'));
  await rejectsWith(() => publishPdf(join(root, 'link'), Buffer.from('fixture'), signal), 'save_failed');
  await assert.rejects(publishPdf(root, Buffer.from('fixture'), AbortSignal.abort()));
  assert.deepEqual(await readdir(root), ['link']);
});

test('actual renderer is sandboxed, offline, and runs no page script or local-file loads', async t => {
  let received = 0;
  const http = createServer((_request, response) => { received++; response.end('UNEXPECTED_REMOTE_BODY'); });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => http.close());
  const root = await mkdtemp(join(tmpdir(), 'email-export-chrome-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const local = join(root, 'probe.html');
  await writeFile(local, '<p>UNEXPECTED_LOCAL_BODY</p>');
  const address = http.address();
  const html = '<p>Allowed searchable text</p><script>document.body.append("UNEXPECTED_JS")</script>' +
    '<iframe src="file://' + local + '"></iframe><iframe src="http://127.0.0.1:' + address.port + '/"></iframe>' +
    '<img src="http://127.0.0.1:' + address.port + '/"><img src="file://' + local + '">';
  let pdf;
  try { pdf = await chromePdf(html, signal); }
  catch (error) {
    if (error.status === 'renderer_unavailable' && process.env.EMAIL_EXPORT_REQUIRE_CHROME !== '1') {
      t.skip('The host cannot verify sandboxed Chrome.');
      return;
    }
    throw error;
  }
  assert.match(await read(pdf), /Allowed searchable text/);
  assert.doesNotMatch(await read(pdf), /UNEXPECTED_/);
  assert.equal(received, 0);
  const unicode = await parseMessage(Buffer.from('Subject: Letter test\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nGreek Ω text'), signal);
  const plaintext = await exportPdf(source, unicode, signal, () => {});
  assert.equal(plaintext.method, 'original_plaintext');
  assert.match(await read(plaintext.bytes), /Greek Ω text/);
  const probe = spawnSync('/usr/bin/bwrap', [...isolationArgs, '--', '/usr/bin/sh', '-c',
    'readlink /proc/self/ns/net && wc -l < /proc/net/route && test ! -e "$1"', 'sh', local], { encoding: 'utf8', timeout: 3000 });
  assert.equal(probe.status, 0);
  const [namespace, routes] = probe.stdout.trim().split('\n');
  assert.notEqual(namespace, await readlink('/proc/self/ns/net'));
  assert.equal(routes, '1'); // Table header only.

  const controller = new AbortController();
  const promise = chromePdf(html, controller.signal);
  await delay(30);
  controller.abort();
  await assert.rejects(promise, { name: 'AbortError' });
});
