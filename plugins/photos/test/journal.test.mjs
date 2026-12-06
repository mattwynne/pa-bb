import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { registerPhotos } from '../dist/server.js';
import { denseThumbnail, gridThumbnail, ThumbnailQueue, ticketBatches } from '../journal-images.ts';
import { decideGalleryReview, pollGallery, shareGallery } from '../share.ts';
import { anchorGrid, gridAnchor, gridBand, gridGeometry, gridLevel, gridWindow, indexNotice, indexProgress, isDismissSwipe,
  monthAt, monthJump, nextPhotoIndex, observeIndex, pageOffsets, pinchLevel, pinchSize, toggleSelection, zoomTransform } from '../journal-model.ts';

const library = 'fixture-library';
const scope = { library, album: null, order: 'newest' };
const resource = (width, height) => ({ width, height, bytes: 10_000, type: 'image/jpeg' });
const asset = index => ({
  id: `test-photo-${index}`, created: '2026-06-02T12:00:00Z', added: null, width: 4000, height: 3000,
  kind: 'photo', favorite: false, filename: null, duration: null,
  versions: { thumb: resource(240, 180), medium: resource(800, 600), large: resource(4000, 3000) },
});
const readIndex = (indexed, total, state = 'indexing') => ({ state, indexed, total, updatedAt: null, error: null });
const caller = { experimental_caller: { kind: 'client' } };
const privateValue = 'SYNTHETIC_PRIVATE_VALUE';
const fixtureTicket = '123e4567-e89b-42d3-a456-426614174000';
const badResponse = { ok: false, error: privateValue };

test('Review polling stays on the same job through review, approval and upload without starting another share', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const job = 'same-job';
  let state = { state: 'review', job, review: fixtureTicket, expiresAt: '2026-12-01T12:00:00Z', photos: [{ photo: 2, width: 80, height: 40 }],
    message: 'Review the prepared original images before sharing. They may differ from your edits or crops.' };
  const calls = [], observed = [];
  const rpc = { async call(method, input) { calls.push([method, input]); return state; } };
  const signal = new AbortController().signal;
  const pending = await pollGallery(rpc, job, assert.fail, signal);
  assert.equal(pending.state, 'review');
  const resumed = pollGallery(rpc, job, value => observed.push(value.state), signal, { watchReview: true });
  await setImmediate();
  state = { state: 'uploading', current: 1, total: 2 };
  t.mock.timers.tick(1000); await setImmediate();
  state = { state: 'shared', url: null };
  t.mock.timers.tick(1000);
  assert.deepEqual(await resumed, state);
  assert.deepEqual(observed, ['review', 'uploading']);
  assert.ok(calls.every(([method, input]) => method === 'galleryProgress' && input.job === job));
});

test('Lost status replies are bounded and report unreachable without claiming publication or starting again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const rpc = { async call(method, input) { calls.push([method, input]); throw new Error(privateValue); } };
  const result = pollGallery(rpc, 'held-job', assert.fail, new AbortController().signal, { watchReview: true });
  for (let i = 0; i < 5; i++) { await setImmediate(); t.mock.timers.tick(1000); }
  assert.equal((await result).state, 'unreachable');
  assert.equal(calls.length, 5);
  assert.ok(calls.every(([method, input]) => method === 'galleryProgress' && input.job === 'held-job'));
});

test('Five confirmed missing-job replies distinguish saved-receipt recovery from a transport failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rpc = { async call() { return { state: 'missing' }; } };
  const pending = pollGallery(rpc, 'original-job', assert.fail, new AbortController().signal);
  for (let i = 0; i < 5; i++) { await setImmediate(); t.mock.timers.tick(1000); }
  const result = await pending;
  assert.equal(result.state, 'unreachable'); assert.equal(result.missing, true);
});

test('Aborted client requests do not start or approve a gallery, and polling abort clears its wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const aborted = AbortSignal.abort();
  const rpc = { call: assert.fail };
  await assert.rejects(shareGallery(rpc, {}, assert.fail, aborted), { name: 'AbortError' });
  assert.throws(() => decideGalleryReview(rpc, {}, aborted), { name: 'AbortError' });
  const controller = new AbortController();
  const pending = pollGallery({ async call() { return { state: 'preparing', current: 1, total: 2 }; } }, 'job', () => {}, controller.signal);
  await setImmediate(); controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('Journal RPCs pass typed bounded reads to iCloud under a client-only gate and redact failures', async () => {
  let count = 10_000;
  let fault;
  const forwarded = [];
  const host = createFakePluginHost({ pluginId: 'photos', agentSkillIds: ['photos'], sdk: { plugins: {
    callRpc({ pluginId, method, input, signal }) {
      assert.equal(pluginId, 'icloud');
      assert.ok(signal instanceof AbortSignal);
      forwarded.push({ method, input });
      if (fault === 'throw') throw Object.assign(new Error(privateValue), { code: privateValue });
      if (fault === 'provider') return badResponse;
      if (fault === 'malformed') return { ok: true, assets: [privateValue] };
      if (fault === 'index') return { ok: true, ...readIndex(3200, count, 'error'), error: privateValue };
      if (fault === 'reconnect') return { ok: true, ...readIndex(3200, count, 'error'), error: 'Reconnect Apple in iCloud settings' };
      if (method === 'photoLibraries') return { ok: true, libraries: [{ id: library, name: 'Fixture', kind: 'personal' }] };
      if (method === 'photoIndexStatus') return { ok: true, ...readIndex(3200, count) };
      if (method === 'photoSavedFrom') return { ok: true, apps: [{ id: 'test.app', name: 'Test', count }], revision: 1, pending: 0, complete: true, more: false, failed: false };
      if (method === 'photoAssets') return { ok: true, total: count, assets: Array.from(
        { length: Math.min(input.limit, count - input.offset) }, (_, i) => asset(input.offset + i)),
      };
      if (method === 'photoMonths') return { ok: true, months: [{ month: '2026-06', offset: 0, count }] };
      if (method === 'photoAlbums') return { ok: true, albums: [{ id: 'a', name: 'Fixture', parent: null, kind: 'album', count }] };
      if (method === 'photoVersionTickets') return { ok: true, tickets: Object.fromEntries(input.ids.map(id => [id, fixtureTicket])) };
      assert.fail(method);
    },
  } } });
  const storage = { get: async () => null };
  await registerPhotos(host.bb, { grainStorage: storage, groupStorage: storage });
  try {
    const call = (name, input, context = caller) => host.harness.behavior.callRpc(name, input, context);
    assert.equal((await call('photoLibraries', null)).libraries[0].id, library);
    assert.equal((await call('photoIndexStatus', { library })).indexed, 3200);
    assert.equal((await call('photoAlbums', { library })).albums[0].id, 'a');
    assert.equal((await call('photoMonths', scope)).months[0].count, count);
    const id = asset(30).id;
    assert.deepEqual((await call('photoVersionTickets', { library, ids: [id], version: 'thumb' })).tickets, { [id]: fixtureTicket });
    for (const total of [10_000, 100_000]) {
      count = total;
      const offset = count - 47;
      const result = await call('photoAssets', { ...scope, offset, limit: 100 });
      assert.equal(result.total, count);
      assert.equal(result.assets.length, 47);
      assert.equal(result.assets[0].id, asset(offset).id);
      assert.deepEqual(forwarded.at(-1), { method: 'photoAssets', input: { ...scope, offset, limit: 100 } });
    }
    const apps = { library, offset: 0, limit: 10 };
    const agent = async (name, input) => JSON.parse((await host.harness.behavior.callAgentTool(name, input)).content[0].text);
    assert.deepEqual(await agent('photos_saved_from_apps', apps), await call('photoSavedFrom', apps));
    const filter = { ...scope, savedFrom: 'test.app' };
    assert.deepEqual(await agent('photos_saved_from_months', { library, order: 'newest', savedFrom: filter.savedFrom }), await call('photoMonths', filter));
    await agent('photos_list_recent', { ...apps, savedFrom: filter.savedFrom, order: 'oldest' });
    assert.deepEqual(forwarded.at(-1).input, { ...filter, ...apps, order: 'oldest' });
    const deniedAt = forwarded.length;
    await assert.rejects(() => call('photoAssets', { ...scope, offset: 0, limit: 201 }));
    await assert.rejects(() => call('photoVersionTickets', { library, ids: Array(201).fill(id), version: 'thumb' }));
    await assert.rejects(() => call('photoMonths', scope, { experimental_caller: { kind: 'plugin', pluginId: 'fixture' } }), /Photos settings/);
    assert.equal(forwarded.length, deniedAt);
    for (fault of ['throw', 'provider', 'malformed', 'index', 'reconnect']) {
      const result = fault === 'index' || fault === 'reconnect'
        ? await call('photoIndexStatus', { library }) : await call('photoAssets', { ...scope, offset: 0, limit: 100 });
      assert.equal(result.ok, fault === 'index' || fault === 'reconnect');
      assert.doesNotMatch(JSON.stringify(result), new RegExp(privateValue));
      if (fault === 'reconnect') assert.equal(result.error, 'Reconnect Apple in iCloud settings.');
    }
    const logs = JSON.stringify(host.harness.inspection.logEntries);
    assert.match(logs, /Photos photoAssets unavailable/);
    assert.match(logs, /Photos photoAssets provider_failure/);
    assert.doesNotMatch(logs, new RegExp(privateValue));
  } finally { await host.harness.lifecycle.dispose(); }
});

test('Journal library settings persist across reloads and fall back only to available libraries', async () => {
  const personal = { id: library, name: 'Personal', kind: 'personal' };
  const shared = { id: 'shared-library', name: 'Shared', kind: 'shared' };
  let libraries = [shared, personal];
  let host = createFakePluginHost({ pluginId: 'photos', agentSkillIds: ['photos'], sdk: { plugins: {
    callRpc({ method }) {
      assert.equal(method, 'photoLibraries');
      return { ok: true, libraries };
    },
  } } });
  const storage = { get: async () => null };
  const install = bb => registerPhotos(bb, { grainStorage: storage, groupStorage: storage });
  await install(host.bb);
  try {
    const read = async () => (await host.harness.behavior.callRpc('photoLibraries', null, caller)).selected;
    const tool = async args => JSON.parse((await host.harness.behavior.callAgentTool('photos_journal_library', args)).content[0].text);
    assert.equal(await read(), personal.id);
    assert.deepEqual(await host.harness.behavior.callRpc('saveJournalLibrary', { library: shared.id }, caller), { ok: true });
    host = await host.harness.lifecycle.reload(install);
    assert.deepEqual(await tool({}), { ok: true, libraries, selected: shared.id });
    assert.equal((await tool({ library: 'unavailable-library' })).ok, false);
    assert.equal(await read(), shared.id);
    libraries = [personal];
    assert.equal(await read(), personal.id);
    libraries = [];
    assert.equal(await read(), null);
    libraries = [shared, personal];
    assert.equal(await read(), shared.id);
    assert.deepEqual(await tool({ library: personal.id }), { ok: true });
    assert.equal(await read(), personal.id);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('Pinch follows physical size within the grid range and only resists at the endpoints', () => {
  assert.equal(pinchSize(61, 25, 385), 61);
  assert.ok(pinchSize(10, 25, 385) > 10 && pinchSize(10, 25, 385) < 25);
  assert.ok(pinchSize(750, 25, 385) > 385 && pinchSize(750, 25, 385) < 750);
  assert.equal(zoomTransform({ x: 70, y: 120 }, { x: 60, y: 80 }, 1.5), 'translate3d(-20px,0px,0) scale(1.5)');
});

test('Pinch crosses multiple levels in either direction and resists toggling at their midpoint', () => {
  const sizes = [384, 126, 75, 41, 24];
  assert.equal(pinchLevel(sizes, 25, 1), 4);
  assert.equal(pinchLevel(sizes, 126, 4), 1);
  const boundary = Math.sqrt(sizes[1] * sizes[2]);
  assert.equal(pinchLevel(sizes, boundary, 1), 1);
  assert.equal(pinchLevel(sizes, boundary, 2), 2);
  assert.equal(pinchLevel(sizes, boundary * .95, 1), 2);
  assert.equal(pinchLevel(sizes, boundary * 1.05, 2), 1);
});

test('The grid keeps a stable layer origin across row changes and clips the last band', () => {
  assert.deepEqual(gridBand(10, 310, 24, 700), gridBand(20, 310, 24, 700));
  assert.deepEqual(gridBand(60, 62, 24, 700), { start: 60, end: 62 });
  assert.equal(gridBand(0, 0, 24, 700).end, 0);
  assert.deepEqual(anchorGrid(gridGeometry(390, 4), gridAnchor(gridGeometry(390, 1), 0, 0, { x: 8, y: 20 }, 0),
    { x: 8, y: 20 }, 0, 700), { x: 8, y: 20, top: 0, leading: 0 });
});

test('Grid jumps to deep offsets and keeps a bounded window at desktop and narrow widths', () => {
  for (const total of [10_000, 100_000]) for (const width of [1280, 390]) {
    const { columns, stride } = gridGeometry(width);
    const target = total - 777;
    const months = [{ month: '2026-06', offset: 0, count: target }, { month: '2004-12', offset: target, count: 777 }];
    const top = monthJump(months[1], columns, stride);
    const visible = gridWindow(total, columns, stride, top, 803);
    assert.equal(visible.rows, Math.ceil(total / columns));
    assert.equal(visible.first, Math.floor(target / columns));
    assert.ok((visible.stop - visible.start) * columns < 100);
    assert.equal(monthAt(months, target - 1), 0);
    assert.equal(monthAt(months, target), 1);
    const pages = pageOffsets(visible.first * columns, visible.end * columns, total);
    assert.ok(pages.length <= 2);
    assert.deepEqual(pageOffsets(visible.first * columns, visible.end * columns, total, true), [...pages].reverse());
    assert.deepEqual(pageOffsets(visible.first * columns, visible.end * columns, target - 777), []);
  }
});

test('Zoom levels fit phones and wider panes, and clamp at both ends', () => {
  for (const [width, counts] of [[390, [1, 3, 5, 9, 15]], [768, [2, 5, 8, 15, 25]], [1280, [2, 7, 12, 21, 35]]]) {
    assert.deepEqual(counts.map((_, level) => gridGeometry(width, level).columns), counts);
    for (let level = 0; level < counts.length; level++) {
      const { columns, tile, gap } = gridGeometry(width, level);
      assert.ok(tile > 0);
      assert.ok(Math.abs(columns * tile + (columns - 1) * gap - width) < 0.001);
    }
  }
  assert.equal(gridLevel(-1), 0);
  assert.equal(gridLevel(5), 4);
  assert.equal(gridLevel(NaN), 1);
});

test('Reflow keeps the same photo under the nearest column and preserves its vertical anchor', () => {
  const total = 10_000, height = 670;
  for (const width of [390, 1280]) for (let from = 0; from < 5; from++) for (let to = 0; to < 5; to++) {
    const previous = gridGeometry(width, from);
    const next = gridGeometry(width, to);
    const point = { x: width * .36, y: 247 };
    const leading = previous.columns - 1;
    const top = Math.floor(total * .45 / previous.columns) * previous.stride;
    const anchor = gridAnchor(previous, leading, top, point, total);
    const placed = anchorGrid(next, anchor, point, total, height);
    assert.equal(placed.y, point.y);
    assert.ok(Math.abs(placed.x - point.x) <= next.stride / 2);
    const readBack = gridAnchor(next, placed.leading, placed.top, { x: placed.x, y: placed.y }, total);
    assert.equal(readBack.index, anchor.index);
    assert.ok(Math.abs(readBack.fractionY - anchor.fractionY) < .00001);
  }
  const first = gridAnchor(gridGeometry(390), 0, 0, { x: 1, y: 1 }, total);
  assert.equal(anchorGrid(gridGeometry(390, 4), first, { x: 1, y: 600 }, total, height).top, 0);
});

test('Viewer navigates in the current order and never wraps at the ends', () => {
  assert.equal(nextPhotoIndex(0, -1, 10_000), null);
  assert.equal(nextPhotoIndex(99, 1, 10_000), 100);
  assert.equal(nextPhotoIndex(100, -1, 10_000), 99);
  assert.equal(nextPhotoIndex(9_999, 1, 10_000), null);
  assert.equal(nextPhotoIndex(0, 1, 1), null);
});

test('Selection keeps its order when photos are added and removed', () => {
  const identity = photo => photo.id;
  const first = { id: 'one' }, second = { id: 'two' };
  let selected = toggleSelection([], first, identity);
  selected = toggleSelection(selected, second, identity);
  assert.deepEqual(selected, [first, second]);
  assert.deepEqual(toggleSelection(selected, { ...first }, identity), [second]);
});

test('Sheet dismissal requires deliberate downward movement', () => {
  assert.equal(isDismissSwipe({ x: 12, y: 88 }), true);
  assert.equal(isDismissSwipe({ x: 8, y: 45 }), false);
  assert.equal(isDismissSwipe({ x: 0, y: -100 }), false);
  assert.equal(isDismissSwipe({ x: 80, y: 87 }), false);
});

test('Index notices distinguish progress, a usable library, first-run failure and reconnect', () => {
  const indexed = readIndex(8907, 8907, 'ready');
  const error = 'Could not update the iCloud Photos index. Try again shortly.';
  assert.equal(indexNotice(null), null);
  assert.equal(indexNotice(indexed), null);
  assert.equal(indexNotice(readIndex(3200, 8907)), null);
  assert.equal(indexNotice(readIndex(0, null, 'empty')), null);
  assert.equal(indexNotice({ ...indexed, state: 'error', error }), 'refresh-failed');
  assert.equal(indexNotice({ ...indexed, error }), 'refresh-failed');
  assert.equal(indexNotice({ ...readIndex(0, null, 'error'), error }), 'load-failed');
  assert.equal(indexNotice(readIndex(0, null, 'error')), 'load-failed');
  assert.equal(indexNotice({ ...readIndex(0, 0, 'error'), updatedAt: '2026-11-28T00:00:00Z', error }), 'refresh-failed');
  for (const state of ['error', 'ready']) {
    const reconnect = 'Reconnect Apple in iCloud settings.';
    assert.equal(indexNotice({ ...indexed, state, error: reconnect }), 'reconnect');
    assert.equal(indexNotice({ ...readIndex(0, null, state), error: reconnect }), 'reconnect');
  }
});

test('Index polling keeps photos on read failure, backs off, and recovers without overlapping requests', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ready = { ...readIndex(9792, 9792, 'ready'), updatedAt: '2026-11-28T00:00:00Z' };
  const indexed = [readIndex(0, null, 'empty'), readIndex(3200, 9792), ready];
  const values = [...indexed.map(value => ({ ok: true, ...value })), { ok: false, error: 'Try again shortly.' },
    { ok: true, ...ready, state: 'indexing' }, { ok: true, ...ready },
    { ok: true, ...ready, error: 'Reconnect Apple in iCloud settings' }];
  const seen = [];
  const retry = new EventTarget();
  const controller = new AbortController();
  const observing = observeIndex(async () => values.shift(), value => seen.push(value), controller.signal, retry);
  await nextRound();
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(2000);
    await nextRound();
  }
  assert.deepEqual(seen.map(value => value.state), ['empty', 'indexing', 'ready']);
  assert.equal(indexProgress(seen[1]), 'Loading photos · 3,200 of 9,792');
  t.mock.timers.tick(60_000);
  await nextRound();
  assert.equal(indexNotice(seen.at(-1)), 'refresh-failed');
  assert.equal(seen.at(-1).indexed, ready.indexed);
  t.mock.timers.tick(59_999);
  await nextRound();
  assert.equal(seen.length, 4);
  retry.dispatchEvent(new Event('retry'));
  retry.dispatchEvent(new Event('retry'));
  await nextRound();
  assert.equal(seen.length, 5);
  assert.equal(indexNotice(seen.at(-1)), 'refresh-failed');
  t.mock.timers.tick(60_000);
  await nextRound();
  assert.equal(indexNotice(seen.at(-1)), null);
  t.mock.timers.tick(60_000);
  await observing;
  assert.equal(indexNotice(seen.at(-1)), 'reconnect');

  const cancelled = observeIndex(async () => ({ ok: true, ...ready }), value => seen.push(value), controller.signal);
  await nextRound();
  controller.abort();
  await cancelled;
  assert.equal(seen.length, 8);
});

const preview = index => gridThumbnail({ library, asset: asset(index) }, 170);
const nextRound = async () => { for (let i = 0; i < 5; i++) await setImmediate(); };

test('Thumbnails select a version by pixel size and batch by version with an upper bound of 200', () => {
  assert.equal(preview(1).version, 'thumb');
  assert.equal(gridThumbnail({ library, asset: asset(1) }, 300, true).version, 'thumb');
  const withoutThumb = asset(1);
  delete withoutThumb.versions.thumb;
  assert.equal(gridThumbnail({ library, asset: withoutThumb }, 300, true), null);
  assert.equal(gridThumbnail({ library, asset: withoutThumb }, 0).version, 'medium');
  assert.equal(gridThumbnail({ library, asset: asset(1) }, 0).key, preview(1).key);
  assert.equal(gridThumbnail({ library, asset: { ...withoutThumb, kind: 'video' } }, 0), null);
  assert.equal(gridThumbnail({ library, asset: asset(1) }, 300).version, 'medium');
  const photo = asset(2);
  delete photo.versions.medium;
  assert.equal(gridThumbnail({ library, asset: photo }, 300).version, 'large');
  assert.equal(gridThumbnail({ library, asset: { ...asset(3), kind: 'video' } }, 300).version, 'thumb');
  assert.notEqual(preview(1).key, gridThumbnail({ library, asset: asset(1) }, 300).key);
  const requests = Array.from({ length: 201 }, (_, i) => preview(i));
  requests.push(gridThumbnail({ library, asset: asset(1) }, 300));
  assert.deepEqual(ticketBatches(requests).map(batch => [batch[0].version, batch.length]), [
    ['thumb', 200], ['thumb', 1], ['medium', 1],
  ]);
});

test('Thumbnail pool serves cache hits first, prioritizes visible tiles, and aborts superseded prefetch', async () => {
  const jpg = new Blob(['picture'], { type: 'image/jpeg' });
  const ticketCalls = [];
  const downloads = [];
  const rejectAborted = [];
  let active = 0;
  let maxActive = 0;
  const queue = new ThumbnailQueue({
    read: async keys => keys.map(key => key === preview(0).key ? jpg : undefined),
    write: async () => {},
    tickets: async requests => {
      ticketCalls.push(requests.map(item => item.asset.id));
      return Object.fromEntries(requests.map(item => [item.asset.id, item.asset.id]));
    },
    download: async (ticket, signal, priority) => {
      maxActive = Math.max(++active, maxActive);
      downloads.push([ticket, priority]);
      try {
        if (priority === 'low') await new Promise((_, reject) => signal.addEventListener('abort', () => {
          rejectAborted.push(ticket); reject(signal.reason);
        }, { once: true }));
        return jpg;
      } finally { active--; }
    },
  });
  try {
    queue.setTargets([preview(0), preview(1)], Array.from({ length: 20 }, (_, i) => preview(i + 10)));
    await nextRound();
    assert.deepEqual(ticketCalls[0], ['test-photo-1']);
    assert.deepEqual(downloads[0], ['test-photo-1', 'high']);
    assert.equal(downloads.length, 7);
    assert.equal(maxActive, 6);
    assert.equal(queue.get(preview(0).key).blob, jpg);
    queue.setTargets([preview(99)], []);
    await nextRound();
    assert.equal(rejectAborted.length, 6);
    assert.deepEqual(downloads.at(-1), ['test-photo-99', 'high']);
    assert.equal(queue.get(preview(10).key), undefined);
    assert.ok(queue.get(preview(99).key));
  } finally { queue.dispose(); }
});

test('dense previews reuse old cache entries and persist resized bytes under the variant key', async () => {
  const original = new Blob(['full-size original preview'], { type: 'image/jpeg' });
  const small = new Blob(['small'], { type: 'image/jpeg' });
  const request = denseThumbnail(preview(0));
  const disk = new Map([[preview(0).key, original]]);
  const finished = [];
  const makeQueue = () => new ThumbnailQueue({
    read: async keys => keys.map(key => disk.get(key)),
    write: async (key, blob) => { disk.set(key, blob); },
    tickets: () => assert.fail('A stored thumbnail suffices'),
  });
  const queue = makeQueue();
  const done = queue.subscribeReady(() => finished.push(queue.get(request.key)?.blob));
  try {
    queue.setTargets([request], []);
    await nextRound();
    assert.deepEqual(finished, [original]);
    const source = queue.get(request.key);
    assert.equal(source.cached, false);
    queue.imageLoaded(request.key, source.url, small);
    assert.equal(disk.get(preview(0).key), original);
    assert.equal(disk.get(request.key), small);
  } finally { done(); queue.dispose(); }
  const revisit = makeQueue();
  try {
    revisit.setTargets([request], []);
    await nextRound();
    assert.equal(revisit.get(request.key).blob, small);
    assert.equal(revisit.get(request.key).cached, true);
  } finally { revisit.dispose(); }
});

test('Failed previews retry once after a delay and only while visible', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5000 });
  const photo = preview(1);
  let downloads = 0;
  const queue = new ThumbnailQueue({
    read: async keys => keys.map(() => undefined),
    write: async () => assert.fail('Failed preview should not be cached'),
    tickets: async () => ({ [photo.asset.id]: 'preview' }),
    download: async () => { downloads++; throw new Error('Failed preview'); },
  });
  queue.subscribe(photo.key, () => assert.fail('A missing preview is already a placeholder'));
  try {
    queue.setTargets([photo], []);
    await nextRound();
    assert.equal(downloads, 1);
    assert.equal(queue.get(photo.key), undefined);
    t.mock.timers.tick(4999);
    await nextRound();
    assert.equal(downloads, 1);
    queue.setTargets([], [photo]);
    t.mock.timers.tick(5001);
    await nextRound();
    assert.equal(downloads, 1);
    queue.setTargets([photo], []);
    await nextRound();
    assert.equal(downloads, 2);
    queue.setTargets([], []);
    queue.setTargets([photo], []);
    t.mock.timers.tick(60_000);
    await nextRound();
    assert.equal(downloads, 2);
  } finally { queue.dispose(); }
});

test('An image decode failure retries with fresh bytes and caches only after load', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5000 });
  const photo = preview(1);
  const corrupted = new Blob(['corrupt'], { type: 'image/jpeg' });
  const good = new Blob(['picture'], { type: 'image/jpeg' });
  const writes = [];
  let reads = 0;
  const queue = new ThumbnailQueue({
    read: async () => { reads++; return [corrupted]; },
    write: async (key, blob) => { writes.push(blob); },
    tickets: async () => ({ [photo.asset.id]: 'preview' }),
    download: async () => good,
  });
  try {
    queue.setTargets([photo], []);
    await nextRound();
    const old = queue.get(photo.key);
    assert.equal(old.blob, corrupted);
    queue.imageFailed(photo.key, old.url);
    assert.equal(queue.get(photo.key), undefined);
    t.mock.timers.tick(5000);
    await nextRound();
    const current = queue.get(photo.key);
    assert.equal(reads, 1);
    assert.equal(current.blob, good);
    assert.deepEqual(writes, []);
    queue.imageFailed(photo.key, old.url);
    assert.equal(queue.get(photo.key), current);
    queue.imageLoaded(photo.key, current.url);
    queue.imageLoaded(photo.key, current.url);
    assert.deepEqual(writes, [good]);
  } finally { queue.dispose(); }
});
