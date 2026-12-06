import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { grainJpeg, appleRenditions } from '../gallery-pipeline.ts';
import { shareReceipts } from '../gallery-pipeline.ts';
import { shareDiagnostics } from '../share-diagnostics.ts';
import { galleryReview } from '../gallery-review.ts';
import { rpcContract } from '../contract.ts';

const signal = new AbortController().signal;
const ticket = '11111111-1111-4111-8111-111111111111';
const actor = 'did:plc:abcdefghijklmnopqrstuvwx';
const session = { endpoint: 'https://grain.example.test/mcp', account: { did: actor } };
const input = { job: randomUUID(), library: 'synthetic-library', ids: ['a', 'b'], destination: 'profile', title: 'Draft', words: 'Kept', expectedAccount: actor };
const photo = async (format = 'png') => sharp({ create: { width: 80, height: 40, channels: 3, background: '#6234dd' } })[format]().toBuffer();
const category = expected => error => error.category === expected;

// Corners are deliberately asymmetric; dimensions alone do not prove reflection transforms.
async function corners() {
  const w = 80, h = 60, data = Buffer.alloc(w * h * 3);
  const colors = [[240, 20, 20], [20, 240, 20], [20, 20, 240], [240, 240, 20]];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const color = colors[(y >= h / 2 ? 2 : 0) + (x >= w / 2 ? 1 : 0)];
    data.set(color, (y * w + x) * 3);
  }
  return sharp(data, { raw: { width: w, height: h, channels: 3 } });
}
const transformed = [null, [0, 1, 2, 3], [1, 0, 3, 2], [3, 2, 1, 0], [2, 3, 0, 1],
  [0, 2, 1, 3], [2, 0, 3, 1], [3, 1, 2, 0], [1, 3, 0, 2]];
async function labels(bytes) {
  const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  const colors = [[240, 20, 20], [20, 240, 20], [20, 20, 240], [240, 240, 20]];
  return [[.2, .2], [.8, .2], [.2, .8], [.8, .8]].map(([x, y]) => {
    const at = (Math.floor(y * info.height) * info.width + Math.floor(x * info.width)) * info.channels;
    const distances = colors.map(color => color.reduce((sum, value, i) => sum + (value - data[at + i]) ** 2, 0));
    return distances.indexOf(Math.min(...distances));
  });
}

test('All eight embedded and CloudKit orientations transform corners once; embedded orientation wins conflicts', async () => {
  const plain = await (await corners()).png().toBuffer();
  for (let orientation = 1; orientation <= 8; orientation++) {
    for (const embedded of [false, true]) {
      const source = embedded ? await (await corners()).withMetadata({ orientation }).png().toBuffer() : plain;
      const result = await grainJpeg(source, signal, embedded ? (orientation % 8) + 1 : orientation, true);
      assert.deepEqual(await labels(result.bytes), transformed[orientation], `${embedded ? 'EXIF' : 'CloudKit'} ${orientation}`);
      assert.deepEqual([result.width, result.height], orientation >= 5 ? [60, 80] : [80, 60]);
      const metadata = await sharp(result.bytes).metadata();
      for (const key of ['exif', 'xmp', 'iptc', 'comments', 'orientation']) assert.equal(metadata[key], undefined, key);
    }
  }
});

test('JPEG/PNG/WebP originals become bounded JPEGs and embedded metadata is stripped', async () => {
  for (const format of ['jpeg', 'png', 'webp']) {
    const source = await (await corners()).withExif({ IFD0: { ImageDescription: 'PRIVATE_EXIF_SENTINEL' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '49/1 15/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '123/1 6/1 0/1' } })
      .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/">PRIVATE_XMP_SENTINEL</x:xmpmeta>')[format]().toBuffer();
    const result = await grainJpeg(source, signal, null, true);
    const metadata = await sharp(result.bytes).metadata();
    assert.equal(metadata.format, 'jpeg');
    assert.ok(result.bytes.length <= 1_000_000 && Math.max(result.width, result.height) <= 2000);
    for (const key of ['exif', 'xmp', 'iptc', 'comments']) assert.equal(metadata[key], undefined);
    assert.doesNotMatch(result.bytes.toString(), /PRIVATE_(EXIF|XMP)_SENTINEL/);
  }
});

test('Invalid embedded orientation falls back to CloudKit; JPEG comments and IPTC are stripped', async () => {
  const jpeg = await (await corners()).withMetadata({ orientation: 1 }).jpeg().toBuffer();
  const start = jpeg.indexOf(Buffer.from('Exif\0\0')) + 6;
  assert.ok(start >= 6);
  const little = jpeg.subarray(start, start + 2).toString() === 'II';
  const u16 = at => little ? jpeg.readUInt16LE(at) : jpeg.readUInt16BE(at);
  const u32 = at => little ? jpeg.readUInt32LE(at) : jpeg.readUInt32BE(at);
  const directory = start + u32(start + 4);
  let changed = false;
  for (let i = 0; i < u16(directory); i++) {
    const at = directory + 2 + 12 * i;
    if (u16(at) === 0x112) {
      if (little) jpeg.writeUInt16LE(0, at + 8); else jpeg.writeUInt16BE(0, at + 8);
      changed = true;
    }
  }
  assert.equal(changed, true);
  const segment = (marker, payload) => {
    const head = Buffer.from([0xff, marker, 0, 0]); head.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([head, payload]);
  };
  const source = Buffer.concat([jpeg.subarray(0, 2), segment(0xfe, Buffer.from('PRIVATE_COMMENT_SENTINEL')),
    segment(0xed, Buffer.from('Photoshop 3.0\0PRIVATE_IPTC_SENTINEL')), jpeg.subarray(2)]);
  const result = await grainJpeg(source, signal, 6, true);
  assert.deepEqual(await labels(result.bytes), transformed[6]);
  assert.doesNotMatch(result.bytes.toString(), /PRIVATE_(COMMENT|IPTC)_SENTINEL/);
  const metadata = await sharp(result.bytes).metadata();
  for (const key of ['exif', 'xmp', 'iptc', 'comments']) assert.equal(metadata[key], undefined);
});

test('HEIC/HEIF and GIF originals are refused; malformed, oversize and pixel-limit sources fail safely', async () => {
  await assert.rejects(grainJpeg(Buffer.from('0000ftypheic0000'), signal, null, true), category('photo_codec'));
  await assert.rejects(grainJpeg(await photo('gif'), signal, null, true), category('photo_codec'));
  await assert.rejects(grainJpeg(await photo('tiff'), signal, null, true), category('photo_codec'));
  await assert.rejects(grainJpeg(Buffer.from('broken PRIVATE_IMAGE_BYTES'), signal, null, true), category('photo_decode'));
  await assert.rejects(grainJpeg(Buffer.alloc(0), signal, null, true), category('photo_decode'));
  const jpeg = await photo('jpeg');
  await assert.rejects(grainJpeg(jpeg.subarray(0, Math.floor(jpeg.length / 2)), signal, null, true), category('photo_decode'));
  await assert.rejects(grainJpeg(Buffer.alloc(16_000_001), signal, null, true), category('photo_source_limit'));
  const huge = await sharp({ create: { width: 8001, height: 4000, channels: 3, background: 'white' } }).png().toBuffer();
  await assert.rejects(grainJpeg(huge, signal, null, true), category('photo_pixel_limit'));
  const aborted = AbortSignal.abort(new DOMException('Cancelled', 'AbortError'));
  await assert.rejects(grainJpeg(await photo(), aborted, null, true), { name: 'AbortError' });
});

test('Cancellation during native encoding is observed after draining the bounded encode', async () => {
  const source = await sharp(randomBytes(2200 * 1700 * 3), { raw: { width: 2200, height: 1700, channels: 3 } }).png().toBuffer();
  const controller = new AbortController();
  const encoding = grainJpeg(source, controller.signal, 6, true);
  const timer = setTimeout(() => controller.abort(), 10);
  try { await assert.rejects(encoding, { name: 'AbortError' }); }
  finally { clearTimeout(timer); }
});

function renditions(source, response, fetcher = async () => new Response(source)) {
  const calls = [];
  const reader = appleRenditions({ base: () => 'http://127.0.0.1:4321', fetcher,
    tickets: async (input, request) => {
      calls.push(input);
      const parsed = rpcContract.photoVersionTickets.input.parse(input);
      return rpcContract.photoVersionTickets.output.parse(await response(parsed, request));
    },
  });
  return { ...reader, calls };
}

test('Null large → null medium → original consumes orientation through the Photos ticket contract', async () => {
  const r = renditions(await photo(), async ({ version, ids }) => ({ ok: true,
    tickets: Object.fromEntries(ids.map(id => [id, version === 'original' ? ticket : null])), originalOrientations: { a: 6 } }));
  const result = await (await r.prepare(input.library, ['a'], signal))('a', 1);
  assert.equal(result.source, 'original');
  assert.deepEqual([result.width, result.height], [40, 80]);
  assert.deepEqual(r.calls.map(call => call.version), ['large', 'medium', 'original']);
  assert.ok(r.calls.every(call => call.refreshMissingPreviews === true));
});

test('Refreshed previews retain priority and ordinary GPS reads do not opt into image fallback', async () => {
  const r = renditions(await photo(), async ({ version }) => ({ ok: true, tickets: { a: version === 'large' ? ticket : null } }));
  const result = await (await r.prepare(input.library, ['a'], signal))('a', 1);
  assert.equal(result.source, 'large');
  // Original is requested only for the existing GPS metadata behavior.
  assert.deepEqual(r.calls.map(call => call.version), ['large', 'original']);
  r.calls.length = 0;
  await r.preview(input.library, ['a'], signal);
  assert.ok(r.calls.every(call => call.refreshMissingPreviews === undefined));
});

test('Metadata errors and incomplete records cannot become rendition absence or trigger original fallback', async () => {
  for (const version of ['large', 'medium', 'original']) for (const fault of ['throw', 'error', 'missing']) {
    const r = renditions(await photo(), async query => {
      if (query.version === version) {
        if (fault === 'throw') throw new Error('PRIVATE_RPC_SENTINEL');
        return fault === 'error' ? { ok: false, error: 'PRIVATE_AUTH_SENTINEL' } : { ok: true, tickets: {} };
      }
      return { ok: true, tickets: { a: null } };
    });
    await assert.rejects(async () => (await r.prepare(input.library, ['a'], signal))('a', 1));
    assert.equal(r.calls.at(-1).version, version);
  }
});

test('Preview HTTP/transport failures cannot masquerade as absence and select an original', async () => {
  for (const version of ['large', 'medium']) for (const fault of ['http', 'transport', 'decode']) {
    const r = renditions(null, async query => ({ ok: true, tickets: { a: query.version === version || query.version === 'original' ? ticket : null } }),
      async () => {
        if (fault === 'transport') throw new Error('PRIVATE_TRANSPORT_FAILURE');
        return new Response('PRIVATE_PROVIDER_BYTES', { status: fault === 'http' ? 401 : 200 });
      });
    await assert.rejects(async () => (await r.prepare(input.library, ['a'], signal))('a', 1));
    assert.equal(r.calls.some(call => call.version === 'original'), false);
  }
});

test('Bounded source streams reject announced and streamed limits, corrupt sources, timeouts and aborts', async () => {
  const response = async ({ version }) => ({ ok: true, tickets: { a: version === 'original' ? ticket : null } });
  for (const announced of [true, false]) {
    let cancelled = false;
    const r = renditions(null, response, async () => new Response(new ReadableStream({
      start(controller) { if (!announced) controller.enqueue(new Uint8Array(16_000_001)); }, cancel() { cancelled = true; },
    }), { headers: announced ? { 'content-length': '16000001' } : {} }));
    await assert.rejects(async () => (await r.prepare(input.library, ['a'], signal))('a'), category('photo_source_limit'));
    assert.equal(cancelled, true);
  }
  for (const reason of [new DOMException('Stopped', 'AbortError'), new DOMException('Late', 'TimeoutError')]) {
    const controller = new AbortController();
    let cancelled = false;
    const r = renditions(null, response, async () => new Response(new ReadableStream({
      start() { setTimeout(() => controller.abort(reason), 5); }, cancel() { cancelled = true; },
    })));
    await assert.rejects(async () => (await r.prepare(input.library, ['a'], controller.signal))('a'), error => error.name === reason.name);
    assert.equal(cancelled, true);
  }
  const timed = renditions(null, async () => new Promise(() => {}));
  const keepAlive = setTimeout(() => {}, 50);
  try {
    await assert.rejects(timed.prepare(input.library, ['a'], AbortSignal.timeout(5)), { name: 'TimeoutError' });
  } finally { clearTimeout(keepAlive); }
});

const access = state => ({ job: state.job, review: state.review, expectedAccount: actor, library: input.library, ids: input.ids });
async function pending(options) {
  let current = session, state;
  const review = galleryReview(async () => { if (current instanceof Error) throw current; return current; }, options);
  const image = { bytes: (await grainJpeg(await photo(), signal, null, true)).bytes, width: 80, height: 40, source: 'original' };
  const controller = new AbortController();
  const completion = review.wait(input, session, [image, image], controller.signal, value => { state = value; });
  // Install an immediate rejection handler for expiry/cancel tests.
  completion.catch(() => {});
  return { review, image, state, completion, controller, change: value => { current = value; } };
}

test('Review binds exact bytes, ordered selection and account, requires inspection, and is one-use', async () => {
  const f = await pending();
  const args = access(f.state);
  await assert.rejects(f.review.decide({ ...args, action: 'approve' }), category('review_unseen'));
  for (const change of [{ ids: ['b', 'a'] }, { library: 'other' }, { expectedAccount: 'did:plc:other' }, { review: randomUUID() }, { job: randomUUID() }])
    await assert.rejects(f.review.image({ ...args, ...change, photo: 1 }), category('review_invalid'));
  assert.equal((await f.review.image({ ...args, photo: 1 })).bytes, f.image.bytes);
  await assert.rejects(f.review.decide({ ...args, action: 'approve' }), category('review_unseen'));
  await f.review.image({ ...args, photo: 2 });
  await f.review.decide({ ...args, action: 'approve' });
  await f.completion;
  await assert.rejects(f.review.decide({ ...args, action: 'approve' }), category('review_invalid'));
  await assert.rejects(f.review.image({ ...args, photo: 1 }), category('review_invalid'));
});

test('Expiry, cancel, disposal, request abort and changed accounts terminate review and release the slot', async () => {
  for (const action of ['expiry', 'cancel', 'dispose', 'abort', 'account', 'endpoint', 'auth']) {
    const f = await pending(action === 'expiry' ? { ttlMs: 5 } : undefined);
    const args = access(f.state);
    if (action === 'expiry') await delay(15);
    if (action === 'cancel') await f.review.decide({ ...args, action: 'cancel' });
    if (action === 'dispose') f.review.dispose();
    if (action === 'abort') f.controller.abort();
    if (action === 'account' || action === 'endpoint') {
      f.change(action === 'account' ? { ...session, account: { did: 'did:plc:other' } } : { ...session, endpoint: 'https://other.example.test/mcp' });
      await assert.rejects(f.review.image({ ...args, photo: 1 }), category('grain_sign_in'));
    }
    if (action === 'auth') {
      f.change(new Error('PRIVATE_AUTH_FAILURE'));
      await assert.rejects(f.review.image({ ...args, photo: 1 }), category('grain_sign_in'));
    }
    await assert.rejects(f.completion);
    await assert.rejects(f.review.image({ ...args, photo: 1 }), category('review_invalid'));
    // A new preparation can own the released slot.
    const next = f.review.wait(input, session, [f.image, f.image], signal, () => {});
    next.catch(() => {}); f.review.dispose(); await assert.rejects(next);
  }
});

test('An aborted approval request cannot resume the share after its account lookup finishes', async () => {
  let resume, gate;
  const review = galleryReview(async () => { if (gate) await gate; return session; });
  let state;
  const image = { bytes: Buffer.from('prepared JPEG fixture'), width: 80, height: 40, source: 'original' };
  const completion = review.wait(input, session, [image, image], signal, value => { state = value; });
  completion.catch(() => {});
  const args = access(state);
  await review.image({ ...args, photo: 1 }); await review.image({ ...args, photo: 2 });
  gate = new Promise(resolve => { resume = resolve; });
  const controller = new AbortController();
  const approval = review.decide({ ...args, action: 'approve' }, controller.signal);
  controller.abort(); resume();
  await assert.rejects(approval, { name: 'AbortError' });
  await review.decide({ ...args, action: 'cancel' });
  await assert.rejects(completion, category('review_cancelled'));
});

test('Original failures have one safe attributable diagnostic with source, reason and photo position', async () => {
  const host = createFakePluginHost({ pluginId: 'photos' });
  try {
    shareReceipts(host.bb);
    const logs = [];
    const diagnostics = shareDiagnostics(host.bb.storage.database(), message => logs.push(message));
    const trace = diagnostics.start(1, false);
    const r = renditions(Buffer.from('PRIVATE_ORIGINAL_BYTES'), async ({ version }) => ({ ok: true,
      tickets: { a: version === 'original' ? ticket : null }, originalOrientations: { a: 6 } }));
    await assert.rejects(async () => (await r.prepare('PRIVATE_LIBRARY_ID', ['a'], signal, trace.step))('a', 1), category('photo_decode'));
    trace.finish('failed');
    const receipt = diagnostics.get(trace.operationId);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Photos photo_encode photo_decode photo=1 source=original operation=/);
    assert.deepEqual([receipt.timeline.at(-1).source, receipt.timeline.at(-1).reason, receipt.timeline.at(-1).photo], ['original', 'photo_decode', 1]);
    assert.doesNotMatch(JSON.stringify([logs, receipt]), /PRIVATE_|11111111|127\.0\.0\.1/);
    for (const [source, expected] of [[null, 'photo_missing'], [Buffer.from('0000ftypheic0000'), 'photo_codec']]) {
      logs.length = 0;
      const failed = diagnostics.start(1, false);
      const reader = renditions(source, async ({ version }) => ({ ok: true,
        tickets: { a: version === 'original' && source ? ticket : null } }));
      await assert.rejects(async () => (await reader.prepare('PRIVATE_LIBRARY_ID', ['a'], signal, failed.step))('a', 1), category(expected));
      failed.finish('failed');
      const entry = diagnostics.get(failed.operationId).timeline.at(-1);
      assert.deepEqual([entry.source, entry.reason, entry.photo, entry.outcome], ['original', expected, 1, 'failed']);
      assert.equal(logs.length, 1);
    }
  } finally { await host.harness.lifecycle.dispose(); }
});
