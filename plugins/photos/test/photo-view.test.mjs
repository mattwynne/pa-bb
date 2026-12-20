import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import sharp from 'sharp';
import { registerPhotos } from '../dist/server.js';
import { allowPhotoView, photoViewRenderer } from '../photo-view-contract.ts';

const threadId = 'thr_journal_fixture';
const library = 'synthetic-shared';
const asset = 'synthetic-mug';
const captured = '2026-01-08T19:24:00Z';
const client = { experimental_caller: { kind: 'client' } };
const anotherPlugin = { experimental_caller: { kind: 'plugin', pluginId: 'fixture' } };
const privateData = 'SYNTHETIC_PRIVATE_PROVIDER_CONTENT';
const mug = await sharp({ create: { width: 100, height: 80, channels: 3, background: '#2266cc' } })
  .jpeg().withExif({ IFD0: { ImageDescription: privateData } }).toBuffer();
const changed = await sharp({ create: { width: 100, height: 80, channels: 3, background: '#bc8235' } }).jpeg().toBuffer();

async function fixture(t) {
  let ticket = randomUUID();
  let mode = 'ready';
  let fetches = 0;
  const { bb, harness } = createFakePluginHost({ pluginId: 'photos', sdk: { plugins: { callRpc({ pluginId, method, input }) {
    assert.equal(pluginId, 'icloud');
    if (method === 'photoLibraries') return { ok: true, libraries: [{ id: library, kind: 'shared', name: 'Shared Library' }] };
    assert.equal(input.library, library);
    if (method === 'photoAssets') return { ok: true, total: 1, assets: [{
      id: asset, created: captured, added: null, kind: 'photo', favorite: false, filename: null,
      width: 100, height: 80, duration: null, versions: { medium: { width: 100, height: 80, bytes: mug.length, type: 'image/jpeg' } },
    }] };
    assert.equal(method, 'photoVersionTickets');
    assert.deepEqual(input, { library, ids: [asset], version: input.version });
    assert.ok(['large', 'medium'].includes(input.version));
    if (mode === 'provider-error') throw new Error(privateData);
    return { ok: true, tickets: { [asset]: input.version === 'medium' && mode !== 'missing' ? ticket : null } };
  } } } });
  await registerPhotos(bb, { photoFetch: async url => {
    fetches++;
    assert.equal(url.pathname, '/api/v1/plugins/icloud/http/photo-version');
    assert.equal(url.searchParams.get('ticket'), ticket);
    return mode === 'gone' ? new Response(privateData, { status: 404 }) : new Response(mode === 'changed' ? changed : mug);
  } });
  t.after(() => harness.lifecycle.dispose());
  const { behavior, inspection } = harness;
  const list = () => behavior.callAgentTool('photos_list_recent', { library }, { threadId });
  const view = (selection = {}, context = {}) => behavior.callAgentTool('photos_view', { library, asset, ...selection }, { threadId, ...context });
  const pending = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const card = inspection.pendingInteractions[0];
      if (card) return card;
      await delay(5);
    }
    assert.fail('Expected a pending photo view');
  };
  return { behavior, inspection, list, view, pending, setMode: value => { mode = value; },
    fetches: () => fetches, switchAccount: () => { ticket = randomUUID(); } };
}

test('Journal releases the exact reviewed JPEG once to the requesting tool call', async t => {
  const fx = await fixture(t);
  assert.equal(JSON.parse((await fx.list()).content[0].text).assets[0].id, asset);
  const result = fx.view();
  const card = await fx.pending();
  assert.equal(card.threadId, threadId);
  assert.equal(card.rendererId, photoViewRenderer);
  assert.deepEqual(card.payload, { review: card.payload.review, library: 'shared', captured });
  const input = { review: card.payload.review };
  assert.deepEqual(await fx.behavior.callRpc('photoViewPreview', input, anotherPlugin), { jpeg: null });
  assert.deepEqual(await fx.behavior.callRpc('photoViewPreview', { review: randomUUID() }, client), { jpeg: null });
  const { jpeg } = await fx.behavior.callRpc('photoViewPreview', input, client);
  assert.ok(jpeg);
  assert.equal(fx.fetches(), 1);
  assert.equal((await fx.view()).content[0].type, 'text');
  fx.behavior.submitInteraction(card.id, allowPhotoView);
  const { approval } = JSON.parse((await result).content[0].text);
  assert.equal((await fx.view({ approval, asset: 'synthetic-other' })).content[0].type, 'text');
  assert.equal((await fx.view({ approval }, { threadId: 'thr_another_conversation' })).content[0].type, 'text');
  assert.deepEqual((await fx.view({ approval })).content, [{ type: 'image', mimeType: 'image/jpeg', data: jpeg }]);
  assert.equal((await fx.view({ approval })).content[0].type, 'text');
  const bytes = Buffer.from(jpeg, 'base64');
  const metadata = await sharp(bytes).metadata();
  assert.equal(metadata.format, 'jpeg');
  assert.equal(metadata.exif, undefined);
  assert.ok(bytes.length <= 1_000_000 && Math.max(metadata.width, metadata.height) <= 2000);
  assert.equal(fx.fetches(), 2);
  assert.deepEqual(await fx.behavior.callRpc('photoViewPreview', input, client), { jpeg: null });
});

test('unlisted, mismatched and unavailable selections return no image or approval card', async t => {
  const fx = await fixture(t);
  const assertText = reply => assert.deepEqual(reply.content.map(part => part.type), ['text']);
  assertText(await fx.view());
  await fx.list();
  assertText(await fx.view({}, { threadId: 'thr_another_conversation' }));
  assertText(await fx.view({ library: 'both' }));
  assertText(await fx.view({ asset: 'synthetic-other' }));
  assert.equal(fx.fetches(), 0);
  for (const mode of ['missing', 'provider-error']) {
    fx.setMode(mode);
    assertText(await fx.view());
    assert.equal(fx.inspection.pendingInteractions.length, 0);
  }
  assert.match(JSON.stringify(fx.inspection.logEntries), /Photos photo_view prepare unavailable/);
  assert.doesNotMatch(JSON.stringify(fx.inspection.logEntries), new RegExp(privateData));
});

for (const scenario of ['declined', 'cancelled', 'expired', 'wrong-approval', 'expired-receipt', 'different-account', 'changed-preview', 'gone-preview']) {
  test(`Journal returns no image when the review is ${scenario}`, async t => {
    const fx = await fixture(t);
    await fx.list();
    const controller = new AbortController();
    const result = fx.view({}, { signal: controller.signal });
    const card = await fx.pending();
    const { id, payload } = card;
    if (scenario === 'declined') fx.behavior.cancelInteraction(id);
    else if (scenario === 'cancelled') controller.abort();
    else {
      if (scenario === 'expired') {
        const afterDeadline = Date.now() + card.timeoutMs + 1;
        t.mock.method(Date, 'now', () => afterDeadline);
      }
      fx.behavior.submitInteraction(id, scenario === 'wrong-approval' ? 'other' : allowPhotoView);
    }
    let reply = await result;
    if (['expired-receipt', 'different-account', 'changed-preview', 'gone-preview'].includes(scenario)) {
      const { approval } = JSON.parse(reply.content[0].text);
      if (scenario === 'expired-receipt') {
        const afterDeadline = Date.now() + card.timeoutMs + 1;
        t.mock.method(Date, 'now', () => afterDeadline);
      }
      if (scenario === 'different-account') fx.switchAccount();
      if (scenario === 'changed-preview') fx.setMode('changed');
      if (scenario === 'gone-preview') fx.setMode('gone');
      reply = await fx.view({ approval });
      assert.match(reply.content[0].text, /unavailable/);
    }
    assert.deepEqual(reply.content.map(part => part.type), ['text']);
    assert.deepEqual(await fx.behavior.callRpc('photoViewPreview', { review: payload.review }, client), { jpeg: null });
    assert.doesNotMatch(JSON.stringify([reply, fx.inspection.logEntries]), new RegExp(privateData));
    assert.equal(fx.fetches(), ['changed-preview', 'gone-preview'].includes(scenario) ? 2 : 1);
  });
}
