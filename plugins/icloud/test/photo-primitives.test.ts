import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { CloudKitPhotos, isPhotoLibrary } from '../adapters/cloudkit-photos.ts';
import type { PhotoZone } from '../adapters/cloudkit-photos.ts';
import { PhotoIndex } from '../adapters/photo-index.ts';
import { PhotoPrimitives } from '../adapters/photo-primitives.ts';
import { PhotoVersions } from '../adapters/photo-versions.ts';
import { photoAsset, photosContract } from '../core/photos-contract.ts';
import { plugin } from '../server.ts';
import { FakeCloudProvider, MemoryState } from './fakes.ts';

const library = 'PrimarySync';
const zone: PhotoZone = { area: 'private', zoneID: { zoneName: library } };
const session = {
  account: 'synthetic-account-binding', endpoint: new URL('https://ck.example.icloud.com'),
  cookies: 'X-APPLE-WEBAUTH-PCS-Photos=PRIVATE_COOKIE', pcsRequired: true,
};
const signal = () => new AbortController().signal;
const fields = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).map(([key, value]) => [key, { value }]));
const asset = (n: number, overrides: Record<string, unknown> = {}) => ({
  recordName: `asset-${n}`, recordType: 'CPLAsset',
  fields: fields({ masterRef: { recordName: `master-${n}` }, assetDate: Date.UTC(2024, 0, 1 + n), addedDate: Date.UTC(2025, 0, 1),
    ...overrides }),
});
const master = (n: number, overrides: Record<string, unknown> = {}) => ({
  recordName: `master-${n}`, recordType: 'CPLMaster',
  fields: fields({ filenameEnc: Buffer.from('Generated.jpg').toString('base64'),
    resOriginalRes: { size: 64_000, downloadURL: 'https://photos.example.icloud.com/original?private=SIGNED' },
    resOriginalFileType: 'public.jpeg', resOriginalWidth: 1200, resOriginalHeight: 800, originalOrientation: 6,
    resJPEGThumbRes: { size: 256, downloadURL: 'https://photos.example.icloud.com/expired?private=SIGNED' },
    resJPEGThumbWidth: 300, resJPEGThumbHeight: 200, resJPEGThumbFileType: 'public.jpeg', ...overrides }),
});
const input = { library, album: null, order: 'newest' as const, offset: 0, limit: 12 };
const count = (total: number) => Response.json({ batch: [{ records: [{ fields: fields({ itemCount: total }) }] }] });
const zones = () => Response.json({ zones: [{ zoneID: zone.zoneID }] });
const emptyChanges = () => Response.json({ zones: [{ records: [], syncToken: 'ready', moreComing: false }] });
const changed = (now: number) => (value: { updatedAt: string | null }) => value.updatedAt === new Date(now).toISOString();
const handler = (run: (path: string, body: any, init: RequestInit) => Response | Promise<Response>): typeof fetch =>
  async (url, init) => {
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('content-type'), 'text/plain');
    const { pathname, searchParams } = new URL(String(url));
    assert.equal(searchParams.get('getCurrentSyncToken'), 'true');
    return run(pathname.replace('/database/1/com.apple.photos.cloud/production/', ''), JSON.parse(String(init?.body)), init!);
  };
const fixture = (db: Database.Database, wire: typeof fetch, now: () => number = Date.now, media: typeof fetch = fetch,
  cloudDelay?: (ms: number, signal: AbortSignal) => Promise<undefined>) => {
  const logs: string[] = [];
  const diagnose = (stage: string, reason: string) => logs.push(`${stage} ${reason}`);
  const cloud = new CloudKitPhotos(async () => session, wire, 0, cloudDelay ? now : Date.now, cloudDelay);
  const versions = new PhotoVersions(cloud, diagnose, media, now);
  const primitives = new PhotoPrimitives(cloud, new PhotoIndex(db), versions, diagnose, () => true, now);
  return { primitives, logs, cloud, versions };
};
async function eventually<T>(check: () => Promise<T>, predicate: (result: T) => boolean) {
  for (let i = 0; i < 200; i++) {
    const result = await check();
    if (predicate(result)) return result;
    await delay(5);
  }
  assert.fail('Timed out waiting for generated index work');
}

test('CloudKit discovers and deduplicates library zones and issues count and rank requests in both directions', async () => {
  const api = new CloudKitPhotos(async () => session, handler((path, body) => {
    if (path === 'private/changes/database') return Response.json({ zones: [
      { zoneID: zone.zoneID }, { zoneID: { zoneName: 'SharedSync-A', ownerRecordName: 'owner-A' } },
      { zoneID: { zoneName: 'CMM-not-a-library' } }, { zoneID: { zoneName: 'SharedSync-old' }, deleted: true },
    ] });
    if (path === 'shared/changes/database') return Response.json({ zones: [
      { zoneID: { zoneName: 'SharedSync-A' } }, { zoneID: { zoneName: 'SharedSync-B' } },
    ] });
    assert.deepEqual(body.zoneID ?? body.batch[0].zoneID, zone.zoneID);
    if (path.endsWith('/batch')) {
      assert.deepEqual(body.batch[0].query.filterBy.fieldValue.value, ['CPLAssetByAssetDateWithoutHiddenOrDeleted']);
      return count(150);
    }
    assert.equal(body.resultsLimit, 6);
    assert.ok(body.desiredKeys.includes('resJPEGThumbRes'));
    assert.ok(!body.desiredKeys.includes('faces'));
    const [rank, direction] = body.query.filterBy.map((row: any) => row.fieldValue.value);
    assert.equal(rank, direction === 'ASCENDING' ? 0 : 149);
    return Response.json({ records: [master(rank), asset(rank)], syncToken: 'seed' });
  }), 0);
  const discovered = await api.libraries(signal());
  assert.deepEqual([...discovered.keys()], [library, 'SharedSync-A', 'SharedSync-B']);
  assert.equal(discovered.get('SharedSync-A')?.zoneID.ownerRecordName, 'owner-A');
  assert.equal(discovered.get('SharedSync-B')?.area, 'shared');
  assert.equal(isPhotoLibrary('CMM-not-a-library'), false);
  assert.equal(await api.count(zone, signal()), 150);
  assert.equal((await api.page(zone, 0, 'oldest', 3, signal())).records[1].recordName, 'asset-0');
  assert.equal((await api.page(zone, 149, 'newest', 3, signal())).token, 'seed');
});

test('newest pages survive a stopped indexer, then paged deltas update metadata and remove hidden and deleted assets', async () => {
  const db = new Database(':memory:');
  let now = Date.UTC(2026, 0, 1);
  let nextPage: 'interrupted' | 'resumed' = 'interrupted';
  let delta = false;
  const markers: (string | undefined)[] = [];
  const wire = handler(async (path, body, init) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(120);
    if (path.endsWith('records/query')) {
      assert.equal(body.query.filterBy[0].fieldValue.value, 2 ** 31 - 1);
      assert.equal(body.resultsLimit, 200);
      const marker = body.continuationMarker;
      markers.push(marker);
      if (marker && nextPage === 'interrupted') {
        await delay(10_000, undefined, { signal: init.signal! });
        assert.fail('The resumed index fixture was not interrupted');
      }
      // The API may interleave or reorder records within a rank page.
      const values = marker ? Array.from({ length: 20 }, (_, i) => i) : Array.from({ length: 100 }, (_, i) => i + 20);
      return Response.json({ records: [...values.map(masterRow), ...values.map(n => n === 3 ? asset(n, { isFavorite: 1 }) : assetRow(n))],
        ...(marker ? { syncToken: 'later-query-token' } : { syncToken: 'seed', continuationMarker: 'next-page' }) });
    }
    if (path.endsWith('records/lookup')) {
      assert.deepEqual(body.records, [{ recordName: 'master-120' }]);
      return Response.json({ records: [master(120)] });
    }
    assert.ok(path.endsWith('changes/zone'));
    const since = body.zones[0].syncToken;
    if (!delta) {
      assert.equal(since, 'seed');
      return emptyChanges();
    }
    if (since === 'ready') return Response.json({ zones: [{
      records: [
        { recordName: 'asset-3', recordType: 'CPLAsset', fields: fields({ assetDate: null }) },
        { recordName: 'asset-120', recordType: 'CPLAsset', fields: fields({ assetDate: Date.UTC(2024, 0, 1) }) },
        { recordName: 'asset-4', deleted: true },
        asset(5, { isHidden: 1 }),
        { recordName: 'master-6', recordType: 'CPLMaster', deleted: true },
      ],
      syncToken: 'delta-1', moreComing: true,
    }] });
    assert.equal(since, 'delta-1');
    return Response.json({ zones: [{ records: [asset(120)], syncToken: 'delta-2', moreComing: false }] });
  });
  const assetRow = (n: number) => asset(n), masterRow = (n: number) => master(n);
  let f = fixture(db, wire, () => now);
  try {
    await eventually(() => f.primitives.status(library), value => value.indexed === 100 && markers.length === 2);
    assert.deepEqual((await f.primitives.assets(input)).assets.map(row => row.id).slice(0, 3), ['asset-119', 'asset-118', 'asset-117']);
    assert.equal((await f.primitives.assets(input)).total, 120);
    await f.primitives.cancel();
    nextPage = 'resumed';
    f = fixture(db, wire, () => now);
    assert.equal((await eventually(() => f.primitives.status(library), value => value.state === 'ready')).indexed, 120);
    assert.deepEqual(markers, [undefined, 'next-page', 'next-page']);
    const monthMarks = (await f.primitives.months(input)).months;
    assert.deepEqual(monthMarks.slice(0, 2), [{ month: '2024-04', offset: 0, count: 29 }, { month: '2024-03', offset: 29, count: 31 }]);
    const old = await f.primitives.assets({ ...input, order: 'oldest' });
    assert.deepEqual([old.assets[0].id, old.assets[0].width, old.assets[0].height], ['asset-0', 800, 1200]);
    assert.equal(old.assets[0].versions.thumb?.type, 'image/jpeg');
    assert.equal(JSON.stringify(db.prepare('SELECT payload FROM photo_library_masters').all()).includes('SIGNED'), false);
    delta = true;
    now += 61_000;
    assert.equal((await eventually(() => f.primitives.status(library), changed(now))).total, 118);
    const after = await f.primitives.assets({ ...input, order: 'oldest' });
    const edited = after.assets.find(row => row.id === 'asset-3');
    assert.deepEqual([edited?.favorite, edited?.created, edited?.added, edited?.versions.thumb?.type],
      [true, null, new Date(Date.UTC(2025, 0, 1)).toISOString(), 'image/jpeg']);
    assert.equal((await f.primitives.months({ ...input, order: 'oldest' })).months[0].offset, 1);
    assert.ok(!after.assets.some(row => ['asset-4', 'asset-5', 'asset-6'].includes(row.id)));
    assert.equal((await f.primitives.assets(input)).assets[0].id, 'asset-120');
    assert.equal(db.prepare('SELECT token FROM photo_library_index').pluck().get(), 'delta-2');
    assert.deepEqual(f.logs, []);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('a full 8,907-asset scan replaces the old rank checkpoint and reconciles from the first page through count mismatch', async () => {
  const db = new Database(':memory:');
  const size = 8_907;
  const scope = JSON.stringify([session.account, library]);
  new PhotoIndex(db).begin(scope, size, size - 1);
  let counts = 0, queries = 0, deltas = 0;
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) {
      counts++;
      return count(size - 2);
    }
    if (path.endsWith('changes/zone')) {
      deltas++;
      assert.equal(body.zones[0].syncToken, 'first-page-token');
      return Response.json({ zones: [{ records: [{ recordName: `asset-${size - 1}`, deleted: true }, asset(size), master(size)],
        syncToken: 'reconciled', moreComing: false }] });
    }
    assert.ok(path.endsWith('records/query'));
    assert.equal(body.resultsLimit, 200);
    assert.deepEqual(body.query.filterBy.map((row: any) => row.fieldValue.value), [2 ** 31 - 1, 'DESCENDING']);
    if (queries++ === 0) {
      assert.equal(body.continuationMarker, undefined);
      const first = size - 101;
      const values = Array.from({ length: 101 }, (_, i) => first + i);
      // The live response had 101 assets referencing 99 distinct masters.
      const masters = values.slice(0, 99).map(n => master(n));
      const assets = values.map(n => asset(n, { masterRef: { recordName: `master-${Math.min(n, size - 3)}` } }));
      return Response.json({ records: [...masters, ...assets], syncToken: 'first-page-token', continuationMarker: String(first - 1) });
    }
    const top = size - 102 - (queries - 2) * 99;
    assert.equal(body.continuationMarker, String(top));
    const values = Array.from({ length: Math.min(99, top + 1) }, (_, i) => top - i);
    const next = top - values.length;
    if (queries === 2) values.push(top + 1); // The next page revisits the prior boundary.
    return Response.json({ records: [...values.map(n => asset(n)), ...values.map(n => master(n))],
      syncToken: 'later-query-token', ...(next >= 0 ? { continuationMarker: String(next) } : {}) });
  }));
  try {
    const ready = await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    assert.deepEqual([ready.indexed, ready.total, counts, queries, deltas], [size, size, 1, 90, 1]);
    const newest = (await f.primitives.assets(input)).assets;
    assert.deepEqual(newest.slice(0, 4).map(row => row.id),
      [`asset-${size}`, `asset-${size - 2}`, `asset-${size - 3}`, `asset-${size - 4}`]);
    assert.equal(newest[1].versions.thumb?.type, 'image/jpeg');
    assert.equal((await f.primitives.assets({ ...input, order: 'oldest' })).assets[0].id, 'asset-0');
    assert.deepEqual(f.logs, []);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('a rejected continuation restarts once, then a stalled cursor backs off without discarding its checkpoint', async () => {
  const db = new Database(':memory:');
  let now = Date.UTC(2026, 0, 1), recover = false, starts = 0;
  const markers: (string | undefined)[] = [];
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(500);
    if (path.endsWith('changes/zone')) {
      assert.equal(body.zones[0].syncToken, 'seed-2');
      return emptyChanges();
    }
    const marker = body.continuationMarker;
    markers.push(marker);
    if (!marker) {
      starts++;
      return Response.json({ records: [asset(starts), master(starts)],
        syncToken: `seed-${starts}`, continuationMarker: starts === 1 ? 'rejected' : 'repeated' });
    }
    if (marker === 'rejected') return Response.json({ serverErrorCode: 'BAD_REQUEST', reason: 'PRIVATE_PROVIDER_DETAIL' }, { status: 400 });
    return Response.json({ records: [asset(0), master(0)], ...(recover ? {} : { continuationMarker: marker }) });
  }), () => now);
  try {
    const failed = await eventually(() => f.primitives.status(library), value => value.state === 'error');
    assert.equal(failed.indexed, 1);
    assert.deepEqual(markers, [undefined, 'rejected', undefined, 'repeated']);
    assert.deepEqual(f.logs, ['photo_index_refresh source_changed']);
    now += 44_000;
    assert.equal((await f.primitives.status(library)).state, 'error');
    assert.equal(markers.length, 4);
    recover = true;
    now += 1_001;
    const ready = await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    assert.deepEqual([ready.indexed, ready.total, starts], [2, 2, 2]);
    assert.deepEqual(markers, [undefined, 'rejected', undefined, 'repeated', 'repeated']);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('an expired cursor rebuilds in the background, with the old index readable until the replacement is complete', async () => {
  let rebuilding = false, terminalStarted = false;
  let resume!: () => void;
  const terminal = new Promise<void>(resolve => { resume = resolve; });
  let now = Date.UTC(2026, 0, 1);
  const db = new Database(':memory:');
  const f = fixture(db, handler(async (path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(2);
    if (path.endsWith('records/query')) return Response.json({
      records: rebuilding ? [asset(2), master(2)] : [asset(0), master(0), asset(1), master(1)], syncToken: rebuilding ? 'rebuilt' : 'seed',
    });
    if (body.zones[0].syncToken === 'ready') {
      assert.ok(rebuilding);
      return Response.json({ zones: [{ records: [], syncToken: 'rollover', moreComing: true }] });
    }
    if (body.zones[0].syncToken === 'rollover') {
      return Response.json({ zones: [{ serverErrorCode: 'CHANGE_TOKEN_EXPIRED', reason: 'PRIVATE_PROVIDER_DETAIL' }] });
    }
    if (!rebuilding) return emptyChanges();
    terminalStarted = true;
    await terminal;
    return Response.json({ zones: [{ records: [], syncToken: 'rebuilt', moreComing: false }] });
  }), () => now);
  try {
    const initial = await eventually(() => f.primitives.status(library), changed(now));
    assert.equal(initial.indexed, 2);
    rebuilding = true;
    now += 61_000;
    assert.deepEqual(await eventually(() => f.primitives.status(library), () => terminalStarted), initial);
    assert.deepEqual((await f.primitives.assets(input)).assets.map(row => row.id), ['asset-1', 'asset-0']);
    resume();
    assert.equal((await eventually(() => f.primitives.status(library), changed(now))).indexed, 1);
    assert.deepEqual((await f.primitives.assets(input)).assets.map(row => row.id), ['asset-2']);
    assert.deepEqual((await f.primitives.months(input)).months, [{ month: '2024-01', offset: 0, count: 1 }]);
    assert.equal(db.prepare('SELECT count(*) FROM photo_library_index').pluck().get(), 1);
    assert.deepEqual(f.logs, []);
  } finally { resume(); await f.primitives.cancel(); db.close(); }
});

test('a completed index stays ready through silent backoff, a no-op refresh, and an authentication stop', async () => {
  const db = new Database(':memory:');
  let now = Date.UTC(2026, 0, 1), refreshes = 0;
  let reply: 'success' | 'transport' | 'auth' = 'success';
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
    refreshes++;
    if (reply === 'transport') throw new Error('PRIVATE_TRANSPORT_DETAIL');
    if (reply === 'auth') return new Response('PRIVATE_AUTH_RESPONSE', { status: 421 });
    return Response.json({ zones: [{ records: [], syncToken: body.zones[0].syncToken, moreComing: false }] });
  }), () => now);
  try {
    const ready = await eventually(() => f.primitives.status(library), changed(now));
    reply = 'transport';
    now += 61_000;
    assert.deepEqual(await eventually(() => f.primitives.status(library), () => refreshes === 2 && !f.primitives.active), ready);
    now += 44_999;
    assert.deepEqual(await f.primitives.status(library), ready);
    assert.equal(refreshes, 2);
    now += 1;
    await eventually(() => f.primitives.status(library), () => refreshes === 3 && !f.primitives.active);
    assert.deepEqual(f.logs, ['photo_index_refresh unavailable']);
    reply = 'success';
    now += 89_999;
    assert.deepEqual(await f.primitives.status(library), ready);
    assert.equal(refreshes, 3);
    now += 1;
    const refreshed = await eventually(() => f.primitives.status(library), changed(now));
    assert.equal(refreshed.error, null);
    reply = 'auth';
    now += 61_000;
    const needsAuth = await eventually(() => f.primitives.status(library), value => value.error !== null);
    assert.deepEqual(needsAuth, { ...refreshed, error: 'Reconnect Apple in iCloud settings' });
    assert.equal((await f.primitives.assets(input)).assets.length, 1);
    now += 1_000_000;
    assert.deepEqual(await f.primitives.status(library), needsAuth);
    assert.equal(refreshes, 5);
    assert.deepEqual(f.logs, ['photo_index_refresh unavailable', 'photo_index_refresh authentication']);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('CloudKit serializes requests and honors Retry-After for 429 and 503', async () => {
  let now = 100_000, active = 0;
  const attempts: number[] = [];
  const api = new CloudKitPhotos(async () => session, handler(async () => {
    active++;
    assert.equal(active, 1);
    attempts.push(now);
    await delay(1);
    active--;
    if (attempts.length === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '2' } });
    if (attempts.length === 2) return new Response(null, { status: 503, headers: { 'Retry-After': new Date(105_000).toUTCString() } });
    return count(7);
  }), 150, () => now, async ms => { now += ms; });
  assert.deepEqual(await Promise.all([api.count(zone, signal()), api.count(zone, signal())]), [7, 7]);
  assert.deepEqual(attempts, [100_000, 102_000, 105_000, 105_150]);
});

test('401, 421 and 423 stop after one saved-session refresh, with no sign-in path', async () => {
  for (const status of [401, 421, 423]) {
    let reads = 0;
    const requests: string[] = [];
    const api = new CloudKitPhotos(async () => ({ ...session, cookies: session.cookies + ++reads }),
      handler((path, _body, init) => {
        requests.push(new Headers(init.headers).get('cookie')!);
        assert.equal(path, 'private/internal/records/query/batch');
        return new Response('PRIVATE_RESPONSE', { status });
      }), 0);
    await assert.rejects(api.count(zone, signal()), /^CloudError: authentication$/);
    await assert.rejects(api.count(zone, signal()), /^CloudError: authentication$/);
    assert.equal(api.authFailed, true);
    assert.equal(requests.length, 2);
    assert.equal(reads, 2);
  }
  let reads = 0;
  const missing = new CloudKitPhotos(async () => { reads++; return { ...session, cookies: 'OTHER=1' }; },
    async () => assert.fail('Missing PCS must prevent requests'), 0);
  await assert.rejects(missing.count(zone, signal()), /^CloudError: authentication$/);
  await assert.rejects(missing.count(zone, signal()), /^CloudError: authentication$/);
  assert.equal(reads, 2);
});

test('live album pages, folders and version metadata use the published contract', async () => {
  const db = new Database(':memory:');
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(2);
    if (body.query.recordType === 'CPLAlbumByPositionLive') return Response.json({ records: [
      { recordName: 'folder-id', fields: fields({ albumNameEnc: 'Rm9sZGVy', albumType: 3 }) },
      { recordName: 'album-id', fields: fields({ albumNameEnc: 'QWxidW0=', parentId: 'folder-id' }) },
    ] });
    assert.equal(body.query.recordType, 'CPLContainerRelationLiveByAssetDate');
    const [rank, direction, album] = body.query.filterBy.map((row: any) => row.fieldValue.value);
    assert.equal(rank, direction === 'ASCENDING' ? 0 : 1);
    assert.equal(album, 'album-id');
    return Response.json({ records: [master(1, { resVidFullRes: { size: 200 }, resVidFullFileType: 'public.mpeg-4' }),
      asset(0, { assetSubtypeV2: 2 }), master(0), asset(1, { duration: 15.5 })] });
  }));
  try {
    const { albums } = await f.primitives.albums(library);
    assert.deepEqual(albums.filter(row => row.kind !== 'smart'), [
      { id: 'folder-id', name: 'Folder', kind: 'folder', parent: null, count: null },
      { id: 'album-id', name: 'Album', kind: 'album', parent: 'folder-id', count: null },
    ]);
    const result = await f.primitives.assets({ ...input, album: 'album-id' });
    assert.equal(result.total, 2);
    assert.deepEqual(result.assets.map(row => [row.id, row.kind, row.duration]), [['asset-1', 'video', 15.5], ['asset-0', 'live', null]]);
    for (const row of result.assets) photoAsset.parse(row);
    assert.deepEqual((await f.primitives.assets({ ...input, album: 'album-id', order: 'oldest' })).assets.map(row => row.id), ['asset-0', 'asset-1']);
    assert.deepEqual(await f.primitives.months({ ...input, album: 'album-id' }), { months: [] });
    assert.equal((await f.primitives.albums(library)).albums.find(row => row.id === 'album-id')?.count, 2);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('version tickets are reusable, honor expiry, and refresh a rejected signed URL without cookies', async () => {
  const db = new Database(':memory:');
  let now = Date.UTC(2026, 0, 1), lookups = 0, requests = 0, closed = 0;
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
    lookups++;
    assert.deepEqual(body.desiredKeys, ['resJPEGThumbRes']);
    return Response.json({ records: [master(0, { resJPEGThumbRes: { size: 3, downloadURL: 'https://photos.example.icloud.com/fresh?private=SIGNED' } })] });
  }), () => now, async (url, init) => {
    requests++;
    assert.equal(new Headers(init?.headers).has('cookie'), false);
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'error');
    if (new URL(String(url)).pathname === '/expired') return new Response(null, { status: 403 });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'application/octet-stream', 'content-length': '3' } });
  });
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    const { tickets } = await f.primitives.tickets(library, ['asset-0'], 'thumb');
    const ticket = tickets['asset-0']!;
    for (const minute of [0, 10]) {
      if (minute) now += minute * 60_000;
      const response = await f.versions.download(ticket, signal(), () => { closed++; });
      assert.equal(response.headers.get('cache-control'), 'private, max-age=86400');
      assert.equal(response.headers.get('content-type'), 'image/jpeg');
      assert.equal(response.headers.get('content-length'), '3');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([1, 2, 3]));
    }
    assert.deepEqual([lookups, requests, closed], [1, 3, 2]);
    now += 5 * 60_000;
    await assert.rejects(f.versions.download(ticket, signal(), () => {}), /^CloudError: invalid_selection$/);
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'medium')).tickets['asset-0'], null);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('index auth errors are visible through the RPC and server logs exclude provider data', async () => {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const repository = new MemoryState();
  repository.value.connected = true;
  let requests = 0;
  const api = new CloudKitPhotos(async () => session, handler(path => {
    if (path.endsWith('changes/database')) return zones();
    requests++;
    return new Response('https://example.icloud.com/PRIVATE_SIGNED_URL', { status: 421 });
  }), 0);
  await plugin(host.bb, { provider: new FakeCloudProvider(), repository, photoCloud: api });
  const { behavior } = host.harness;
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'photos' } };
  try {
    for (const method of ['photoLibraries', 'photoIndexStatus', 'photoAssets', 'photoMonths', 'photoAlbums', 'photoVersionTickets'] as const) {
      const data = method === 'photoLibraries' ? null
        : method === 'photoAssets' ? input : method === 'photoMonths' ? { library, album: null, order: 'newest' }
        : method === 'photoVersionTickets' ? { library, ids: ['asset-0'], version: 'thumb' } : { library };
      await assert.rejects(behavior.callRpc(method, data), /host-verified Photos/);
    }
    const value = await eventually(
      async () => photosContract.photoIndexStatus.output.parse(await behavior.callRpc('photoIndexStatus', { library }, caller)),
      value => value.ok && value.state === 'error',
    );
    assert.equal(value.ok && value.error, 'Reconnect Apple in iCloud settings');
    assert.equal(requests, 1);
    assert.match(JSON.stringify(host.harness.inspection.logEntries), /iCloud photo_index_refresh authentication/);
    assert.doesNotMatch(JSON.stringify([value, host.harness.inspection.logEntries]), /PRIVATE_COOKIE|PRIVATE_SIGNED_URL/);
    const route = await behavior.fetchHttp('GET', '/photo-version?ticket=invalid');
    assert.equal(route.status, 404);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('album failures identify the provider boundary without leaking album or response data', async () => {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const repository = new MemoryState();
  repository.value.connected = true;
  const album = 'PRIVATE_ALBUM';
  let failCount = true;
  const api = new CloudKitPhotos(async () => session, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (body.query?.recordType === 'CPLAlbumByPositionLive') {
      return Response.json({ records: [{ recordName: album, fields: fields({
        albumNameEnc: Buffer.from('PRIVATE_ALBUM_NAME').toString('base64'),
      }) }] });
    }
    if (path.endsWith('/batch') && !failCount) return count(1);
    return Response.json({ serverErrorCode: 'BAD_REQUEST', reason: 'Index has invalid data', detail: 'PRIVATE_BODY' }, { status: 400 });
  }), 0);
  await plugin(host.bb, { provider: new FakeCloudProvider(), repository, photoCloud: api });
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'photos' } };
  try {
    for (const stage of ['count', 'page']) {
      const result = photosContract.photoAssets.output.parse(await host.harness.behavior.callRpc('photoAssets', { ...input, album }, caller));
      assert.equal(result.ok, false);
      const output = JSON.stringify([result, host.harness.inspection.logEntries]);
      assert.match(output, new RegExp(`iCloud photo_assets provider_rejected album_stage=${stage} cloudkit_reason=album_index`));
      assert.doesNotMatch(output, /PRIVATE_|Index has invalid data/);
      failCount = false;
    }
  } finally { await host.harness.lifecycle.dispose(); }
});

test('contract schemas bound the page and ticket batch and accept partial versions', () => {
  const { photoAssets, photoVersionTickets, photoMonths, photoLibraries, photoAlbums, photoIndexStatus } = photosContract;
  assert.ok(photoLibraries.input.safeParse(null).success);
  assert.ok(!photoLibraries.input.safeParse({}).success);
  assert.ok(photoAssets.input.safeParse({ ...input, limit: 200 }).success);
  assert.ok(!photoAssets.input.safeParse({ ...input, limit: 201 }).success);
  assert.ok(!photoAssets.input.safeParse({ ...input, offset: -1 }).success);
  assert.ok(!photoAssets.input.safeParse({ ...input, aspect: 'square' }).success);
  assert.ok(!photoVersionTickets.input.safeParse({ library, ids: [], version: 'thumb' }).success);
  assert.ok(!photoVersionTickets.input.safeParse({ library, ids: Array(201).fill('asset-0'), version: 'thumb' }).success);
  assert.ok(!photoVersionTickets.input.safeParse({ library, ids: ['asset-0'], version: 'preview' }).success);
  assert.ok(photoVersionTickets.output.safeParse({ ok: true, tickets: { missing: null } }).success);
  assert.ok(!photoMonths.output.safeParse({ ok: true, months: [{ month: '2026-13', offset: 0, count: 5 }] }).success);
  assert.ok(photoAlbums.output.safeParse({ ok: true, albums: [{ id: 'dir', name: 'Dir', kind: 'folder', parent: null, count: null }] }).success);
  assert.ok(photoIndexStatus.output.safeParse({ ok: true, state: 'empty', indexed: 0, total: null, updatedAt: null, error: null }).success);
  assert.ok(photoAsset.safeParse({ id: 'asset-0', created: null, added: null, width: null, height: null, kind: 'photo',
    favorite: false, filename: null, duration: null, versions: {} }).success);
});

test('the local version route batches cold link lookups and permits only six concurrent streams', async () => {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const repository = new MemoryState();
  repository.value.connected = true;
  const lookupSizes: number[] = [];
  let releaseLookup!: () => void;
  const lookupReady = new Promise<void>(resolve => { releaseLookup = resolve; });
  let requests = 0;
  const api = new CloudKitPhotos(async () => session, handler(async (path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(8);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({
      records: Array.from({ length: 8 }, (_, i) => [asset(i), master(i, { resJPEGThumbRes: { size: 1 } })]).flat(),
      syncToken: 'seed',
    });
    lookupSizes.push(body.records.length);
    await lookupReady;
    return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => ({
      recordName, fields: fields({ resJPEGThumbRes: { downloadURL: 'https://photos.example.icloud.com/content?private=SIGNED' } }),
    })) });
  }), 0);
  await plugin(host.bb, { provider: new FakeCloudProvider(), repository, photoCloud: api, photoVersionTransport: async () => {
    requests++;
    return new Response(new ReadableStream<Uint8Array>(),
      { headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '1' } });
  } });
  const { behavior } = host.harness;
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'photos' } };
  try {
    await eventually(async () => photosContract.photoIndexStatus.output.parse(await behavior.callRpc('photoIndexStatus', { library }, caller)),
      value => value.ok && value.state === 'ready');
    const ids = Array.from({ length: 8 }, (_, i) => `asset-${i}`);
    const result = photosContract.photoVersionTickets.output.parse(await behavior.callRpc('photoVersionTickets', { library, ids, version: 'thumb' }, caller));
    assert.ok(result.ok);
    const coldClient = new AbortController();
    const cold = behavior.fetchHttp('GET', `/photo-version?ticket=${result.tickets[ids[0]]}`, { signal: coldClient.signal });
    await eventually(async () => lookupSizes.length, value => value === 1);
    coldClient.abort();
    assert.equal((await cold).status, 499);
    assert.equal(requests, 0);
    releaseLookup();
    const client = new AbortController();
    const queued = ids.map((id, i) => behavior.fetchHttp('GET', `/photo-version?ticket=${result.tickets[id]}`,
      i === 6 ? { signal: client.signal } : undefined));
    const opened = await Promise.all(queued.slice(0, 6));
    assert.equal(requests, 6);
    assert.deepEqual(lookupSizes, [8]);
    assert.equal(opened[0].status, 200);
    assert.equal(opened[0].headers.get('content-type'), 'image/jpeg');
    client.abort(new Error('PRIVATE_CLIENT_REASON'));
    assert.equal((await queued[6]).status, 499);
    await opened[0].body!.cancel();
    const last = await queued[7];
    assert.equal(requests, 7);
    await Promise.all([...opened.slice(1), last].map(response => response.body!.cancel()));
    assert.deepEqual(lookupSizes, [8]);
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /photo_version|PRIVATE_CLIENT_REASON/);
  } finally { releaseLookup(); await host.harness.lifecycle.dispose(); }
});

test('thumbnail request and stream cancellation stay quiet, while real failures have bounded diagnostics', async () => {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const repository = new MemoryState();
  repository.value.connected = true;
  let outcome: 'pending' | 'open' | 'throttled' | 'network' | 'stream' | 'expired' = 'pending';
  let started = 0, cancelledStreams = 0, lookups = 0;
  const api = new CloudKitPhotos(async () => session, handler(path => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
    lookups++;
    return Response.json({ records: [master(0)] });
  }), 0);
  await plugin(host.bb, { provider: new FakeCloudProvider(), repository, photoCloud: api, photoVersionTransport: async (_url, init) => {
    started++;
    if (outcome === 'pending') {
      await delay(10_000, undefined, { signal: init?.signal! });
      assert.fail('The pending download should have been aborted');
    }
    if (outcome === 'open') return new Response(new ReadableStream<Uint8Array>({ cancel: () => { cancelledStreams++; } }));
    if (outcome === 'throttled') return new Response('PRIVATE_PROVIDER_BODY', { status: 429 });
    if (outcome === 'expired') return new Response('PRIVATE_PROVIDER_BODY', { status: 403 });
    if (outcome === 'network') throw new TypeError('PRIVATE_NETWORK_ERROR', { cause: new Error('PRIVATE_CAUSE') });
    return new Response(new ReadableStream<Uint8Array>({ pull: controller => controller.error(new Error('PRIVATE_STREAM_ERROR')) }));
  } });
  const { behavior, inspection } = host.harness;
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'photos' } };
  try {
    await eventually(async () => photosContract.photoIndexStatus.output.parse(await behavior.callRpc('photoIndexStatus', { library }, caller)),
      value => value.ok && value.state === 'ready');
    const result = photosContract.photoVersionTickets.output.parse(
      await behavior.callRpc('photoVersionTickets', { library, ids: ['asset-0'], version: 'thumb' }, caller));
    assert.ok(result.ok && result.tickets['asset-0']);
    const path = `/photo-version?ticket=${result.tickets['asset-0']}`;
    const clients = Array.from({ length: 6 }, () => new AbortController());
    const pending = clients.map(client => behavior.fetchHttp('GET', path, { signal: client.signal }));
    await eventually(async () => started, value => value === 6);
    clients.forEach(client => client.abort(new Error('PRIVATE_ABORT_REASON')));
    assert.deepEqual((await Promise.all(pending)).map(response => response.status), Array(6).fill(499));

    outcome = 'open';
    const streamClient = new AbortController();
    const streaming = await behavior.fetchHttp('GET', path, { signal: streamClient.signal });
    streamClient.abort();
    await assert.rejects(streaming.arrayBuffer(), /interrupted/);
    await eventually(async () => cancelledStreams, value => value === 1);
    assert.doesNotMatch(JSON.stringify(inspection.logEntries), /photo_version/);

    outcome = 'throttled';
    assert.equal((await behavior.fetchHttp('GET', path)).status, 503);
    outcome = 'network';
    assert.equal((await behavior.fetchHttp('GET', path)).status, 502);
    outcome = 'expired';
    const rejected = await behavior.fetchHttp('GET', path);
    assert.equal(rejected.status, 502);
    assert.equal(lookups, 1);
    assert.doesNotMatch(await rejected.text(), /PRIVATE_/);
    outcome = 'stream';
    await assert.rejects((await behavior.fetchHttp('GET', path)).arrayBuffer(), /unavailable/);
    const messages = inspection.logEntries.filter(entry => entry.message.startsWith('iCloud photo_version'));
    assert.deepEqual(messages.map(entry => entry.message), ['iCloud photo_version_download rate_limited',
      'iCloud photo_version_download unavailable', 'iCloud photo_version_download provider_rejected', 'iCloud photo_version_stream unavailable']);
    assert.doesNotMatch(JSON.stringify(inspection.logEntries), /PRIVATE_|SIGNED/);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('Saved from reconciles omitted importers and filters assets before paging and month offsets', async () => {
  const db = new Database(':memory:');
  const encoded = (text: string) => Buffer.from(text).toString('base64');
  const origin = { importedByBundleIdentifierEnc: encoded('com.example.social'), importedByDisplayNameEnc: encoded('Social') };
  const rows = [asset(1), master(1), asset(2), master(2), asset(40), master(40, origin),
    asset(3, { assetDate: null, masterRef: { recordName: 'master-1' } })];
  let now = Date.now(), delta: unknown[] = [];
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(4);
    if (path.endsWith('records/query')) return Response.json({ records: rows, syncToken: 'scan' });
    if (path.endsWith('records/lookup')) return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) =>
      recordName === 'master-1' ? master(1, origin) : master(2)) });
    if (path.endsWith('changes/zone')) return Response.json({ zones: [{ records: delta, syncToken: 'delta', moreComing: false }] });
    assert.fail(path);
  }), () => now);
  const savedFrom = 'com.example.social';
  const page = { ...input, savedFrom, limit: 1, offset: 1 };
  try {
    await eventually(() => f.primitives.savedFrom(library, 0, 10), value => value.complete);
    assert.deepEqual((await f.primitives.savedFrom(library, 0, 10)).apps, [{ id: savedFrom, name: 'Social', count: 3 }]);
    assert.deepEqual((await f.primitives.assets(page)).assets.map(row => row.id), ['asset-1']);
    assert.equal((await f.primitives.assets(page)).total, 3);
    assert.deepEqual((await f.primitives.months({ ...page, order: 'oldest' })).months.map(row => row.offset), [1, 2]);
    assert.deepEqual((await f.primitives.months(page)).months.map(row => row.offset), [0, 1]);
    await assert.rejects(f.primitives.assets({ ...page, album: 'family' }));
    delta = [{ recordType: 'CPLMaster', recordName: 'master-1', fields: fields({ importedByBundleIdentifierEnc: encoded('com.example.other') }) }];
    now += 65_000;
    await eventually(() => f.primitives.status(library), changed(now));
    assert.equal((await f.primitives.assets(page)).total, 1);
    assert.equal((await f.primitives.assets(input)).total, 4);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('legacy photo indexes remain browsable during Saved from backfill and incomplete lookups stay pending', async () => {
  const db = new Database(':memory:');
  const scope = JSON.stringify([session.account, library]);
  db.exec('CREATE TABLE photo_library_index (scope TEXT PRIMARY KEY, generation INTEGER NOT NULL, rank INTEGER, token TEXT, total INTEGER, updated TEXT, anchor TEXT) WITHOUT ROWID');
  let scans = 0;
  const now = Date.now();
  const rows = [asset(1), master(1)];
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) {
      scans++;
      assert.ok(body.desiredKeys.includes('importedByBundleIdentifierEnc'));
      return Response.json({ records: rows, syncToken: 'start' });
    }
    assert.ok(path.endsWith('records/lookup'));
    return Response.json({ records: [{ recordName: 'master-1', serverErrorCode: 'NOT_FOUND' }] });
  }), () => now);
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    db.prepare('UPDATE photo_library_index SET projection=0 WHERE scope=?').run(scope);
    const initial = await f.primitives.savedFrom(library, 0, 10);
    assert.equal(initial.complete, false);
    assert.equal((await f.primitives.assets(input)).assets[0].id, 'asset-1');
    const result = await eventually(() => f.primitives.savedFrom(library, 0, 10), value => value.failed);
    assert.equal(scans, 2);
    assert.equal(result.pending, 1);
    assert.equal(result.complete, false);
    // Older writers can still insert masters using their original three-column layout.
    db.prepare('INSERT INTO photo_library_masters VALUES (?, ?, ?)').run(scope, 'legacy-row', '{}');
  } finally { await f.primitives.cancel(); db.close(); }
});

test('selected preview refresh uses fresh metadata, caches confirmed absence, and expires', async () => {
  const db = new Database(':memory:');
  let now = Date.UTC(2026, 0, 1), lookups = 0, available = true;
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
    lookups++;
    return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => recordName === 'asset-0' ? asset(0, { resJPEGMedRes: null, resJPEGLargeRes: null, resJPEGFullRes: null }) : master(0, {
      originalOrientation: 8, resJPEGMedRes: available ? { size: 4 } : null, resJPEGMedWidth: 400, resJPEGMedHeight: 300, resJPEGLargeRes: null, resJPEGFullRes: null,
    })) });
  }), () => now);
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'medium')).tickets['asset-0'], null);
    assert.equal(lookups, 0);
    const fresh = await f.primitives.tickets(library, ['asset-0'], 'medium', undefined, true);
    assert.ok(fresh.tickets['asset-0']);
    assert.equal(fresh.originalOrientations?.['asset-0'], 8);
    assert.ok((await f.primitives.tickets(library, ['asset-0'], 'medium', undefined, true)).tickets['asset-0']);
    assert.equal(lookups, 2);
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0'], null);
    now += 61_000;
    available = false;
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'medium', undefined, true)).tickets['asset-0'], null);
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0'], null);
    assert.equal(lookups, 4);
    now += 61_000;
    await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true);
    assert.equal(lookups, 6);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('selected refresh propagates failures and cancellation without caching absence', async () => {
  const db = new Database(':memory:');
  let mode: 'fail' | 'abort' | 'ok' = 'fail', now = 100_000;
  const lookups: number[] = [];
  const controller = new AbortController();
  let abortingTransport: AbortSignal | undefined;
  const f = fixture(db, handler(async (path, body, init) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
    lookups.push(now);
    if (mode === 'fail') return new Response('PRIVATE_PROVIDER_BODY', { status: 503 });
    if (mode === 'abort') {
      abortingTransport = init.signal!;
      await delay(2_000, undefined, { signal: abortingTransport });
      assert.fail('The lookup transport should have been aborted');
    }
    return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => recordName === 'asset-0' ? asset(0, { resJPEGLargeRes: null, resJPEGFullRes: null }) : master(0, { resJPEGLargeRes: null, resJPEGFullRes: null })) });
  }), () => now, undefined, async ms => { now += ms; });
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    await assert.rejects(f.primitives.tickets(library, ['asset-0'], 'large', undefined, true), { category: 'unavailable' });
    assert.deepEqual(lookups, [100_000, 101_000, 103_000]);
    mode = 'abort';
    const pending = f.primitives.tickets(library, ['asset-0'], 'large', controller.signal, true);
    await Promise.all([
      assert.rejects(pending, error => error === controller.signal.reason),
      eventually(async () => abortingTransport, value => value !== undefined).then(transport => {
        assert.ok(transport?.aborted === false);
        controller.abort();
        assert.equal(transport.reason, controller.signal.reason);
      }),
    ]);
    mode = 'ok';
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0'], null);
    assert.deepEqual(lookups.slice(3), [107_000, 107_000, 107_000]);
    assert.doesNotMatch(JSON.stringify(f.logs), /PRIVATE_/);
  } finally { controller.abort(); await f.primitives.cancel(); db.close(); }
});

test('refresh fences index deletion and account changes during lookup', async () => {
  for (const change of ['deletion', 'account'] as const) {
    const db = new Database(':memory:');
    const index = new PhotoIndex(db);
    const scope = JSON.stringify([session.account, library]);
    let invoked = false, account = session.account;
    const f = fixture(db, handler((path, body) => {
      if (path.endsWith('changes/database')) return zones();
      if (path.endsWith('/batch')) return count(1);
      if (path.endsWith('changes/zone')) return emptyChanges();
      if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
      if (!invoked) {
        invoked = true;
        if (change === 'deletion') {
          const state = index.state(scope)!;
          index.apply(scope, state, { assets: [], masters: [], deletedAssets: ['asset-0'], deletedMasters: [], deletedUnknown: [] }, state);
        } else account = 'other-synthetic-account';
      }
      return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => recordName === 'asset-0' ? asset(0) : master(0)) });
    }));
    try {
      await eventually(() => f.primitives.status(library), value => value.state === 'ready');
      const originalBinding = f.cloud.binding.bind(f.cloud);
      f.cloud.binding = async () => { await originalBinding(); return account; };
      await assert.rejects(f.primitives.tickets(library, ['asset-0'], 'large', undefined, true));
    } finally { await f.primitives.cancel(); db.close(); }
  }
});

test('selected refresh never treats authentication rejection as missing metadata', async () => {
  const db = new Database(':memory:');
  const f = fixture(db, handler(path => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
    return new Response('PRIVATE_PROVIDER_BODY', { status: 401 });
  }));
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    await assert.rejects(f.primitives.tickets(library, ['asset-0'], 'large', undefined, true));
    assert.doesNotMatch(JSON.stringify(f.logs), /PRIVATE_/);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('a deleted selected record does not return a stale preview ticket', async () => {
  const db = new Database(':memory:');
  const f = fixture(db, handler(path => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
    return Response.json({ records: [{ recordName: 'asset-0', recordType: 'CPLAsset', deleted: true }] });
  }));
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0'], null);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('selected sequences fence removed and inconclusive records and revoke existing tickets', async () => {
  for (const kind of ['deleted', 'hidden', 'missing-asset', 'missing-master'] as const) for (const indexed of [true, false]) {
    const db = new Database(':memory:');
    const f = fixture(db, handler((path, body) => {
      if (path.endsWith('changes/database')) return zones();
      if (path.endsWith('/batch')) return count(indexed ? 1 : 0);
      if (path.endsWith('changes/zone')) return emptyChanges();
      if (path.endsWith('records/query')) return Response.json({ records: indexed ? [asset(0), master(0)] : [], syncToken: 'seed' });
      const id = body.records[0]?.recordName;
      if (id === 'asset-0') return Response.json({ records: kind === 'deleted' ? [{ recordName: id, recordType: 'CPLAsset', deleted: true }]
        : kind === 'hidden' ? [asset(0, { isHidden: 1 })] : kind === 'missing-asset' ? [] : [asset(0)] });
      return Response.json({ records: [] });
    }));
    try {
      await eventually(() => f.primitives.status(library), value => value.state === 'ready');
      const old = indexed ? (await f.primitives.tickets(library, ['asset-0'], 'original')).tickets['asset-0'] : null;
      for (const version of ['large', 'medium', 'original'] as const) {
        if (kind === 'deleted' || kind === 'hidden') assert.equal((await f.primitives.tickets(library, ['asset-0'], version, undefined, true)).tickets['asset-0'], null);
        else await assert.rejects(f.primitives.tickets(library, ['asset-0'], version, undefined, true));
      }
      if (old) await assert.rejects(f.versions.download(old, signal(), () => {}), /invalid_selection/);
    } finally { await f.primitives.cancel(); db.close(); }
  }
});

test('sparse refresh preserves known resources and explicit removals override them', async () => {
  for (const remove of [false, true]) {
    const db = new Database(':memory:');
    const f = fixture(db, handler((path, body) => {
      if (path.endsWith('changes/database')) return zones();
      if (path.endsWith('/batch')) return count(1);
      if (path.endsWith('changes/zone')) return emptyChanges();
      if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0, { resJPEGMedRes: { size: 5 } })], syncToken: 'seed' });
      const id = body.records[0]?.recordName;
      return Response.json({ records: id === 'asset-0' ? [{ recordName: id, recordType: 'CPLAsset', fields: fields(remove ? { orientation: 6, resOriginalRes: null } : { orientation: 6 }) }]
        : [{ recordName: id, recordType: 'CPLMaster', fields: fields(remove ? { resOriginalRes: null, resJPEGMedRes: null } : { originalOrientation: 8 }) }] });
    }));
    try {
      await eventually(() => f.primitives.status(library), value => value.state === 'ready');
      assert.equal((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0'], null);
      if (remove) assert.equal((await f.primitives.tickets(library, ['asset-0'], 'medium', undefined, true)).tickets['asset-0'], null);
      else assert.ok((await f.primitives.tickets(library, ['asset-0'], 'medium', undefined, true)).tickets['asset-0']);
      assert.equal(Boolean((await f.primitives.tickets(library, ['asset-0'], 'original', undefined, true)).tickets['asset-0']), !remove);
    } finally { await f.primitives.cancel(); db.close(); }
  }
});

test('invalid master orientation falls back to a valid asset orientation', async () => {
  const { materialize, projectRecords } = await import('../adapters/icloud-photo-records.ts');
  for (const [masterOrientation, assetOrientation, expected] of [[0, 6, 6], [9, 6, 6], [9, 0, null]] as const) {
    const rows = projectRecords([asset(0, { orientation: assetOrientation }), master(0, { originalOrientation: masterOrientation })]);
    assert.equal(materialize(rows.assets[0], rows.masters[0]).originalOrientation, expected);
  }
});

test('opted-in RPC failure has bounded attributable diagnostics', async () => {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const repository = new MemoryState(); repository.value.connected = true;
  let now = 100_000;
  const lookups: number[] = [];
  const api = new CloudKitPhotos(async () => session, handler(path => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
    lookups.push(now);
    return new Response('PRIVATE_PROVIDER_BODY PRIVATE_SIGNED_URL', { status: 503 });
  }), 0, () => now, async ms => { now += ms; });
  await plugin(host.bb, { provider: new FakeCloudProvider(), repository, photoCloud: api });
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'photos' } };
  try {
    await eventually(async () => photosContract.photoIndexStatus.output.parse(await host.harness.behavior.callRpc('photoIndexStatus', { library }, caller)), value => value.ok && value.state === 'ready');
    const result = await host.harness.behavior.callRpc('photoVersionTickets', { library, ids: ['asset-0'], version: 'large', refreshMissingPreviews: true }, caller);
    assert.deepEqual(lookups, [100_000, 101_000, 103_000]);
    const output = JSON.stringify([result, host.harness.inspection.logEntries]);
    assert.match(output, /iCloud photo_version_tickets rate_limited/);
    assert.doesNotMatch(output, /PRIVATE_|asset-0|SIGNED/);
  } finally { await host.harness.lifecycle.dispose(); }
});

test('ordinary omitted previews allow fallback from one refreshed metadata snapshot', async () => {
  const db = new Database(':memory:'); let lookups = 0;
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0)], syncToken: 'seed' });
    lookups++;
    return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => recordName === 'asset-0' ? asset(0) : master(0)) });
  }));
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0'], null);
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'medium', undefined, true)).tickets['asset-0'], null);
    assert.ok((await f.primitives.tickets(library, ['asset-0'], 'original', undefined, true)).tickets['asset-0']);
    assert.equal(lookups, 2);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('selected usable preview requires no provider lookup', async () => {
  const db = new Database(':memory:'); let lookups = 0;
  const f = fixture(db, handler(path => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0, { resJPEGLargeRes: { size: 5 } })], syncToken: 'seed' });
    lookups++; return new Response('PRIVATE_PROVIDER_BODY', { status: 503 });
  }));
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    assert.ok((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0']);
    assert.equal(lookups, 0);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('master deletion fences warmed and unwarmed sibling assets', async () => {
  for (const warm of [true, false]) {
    const db = new Database(':memory:'); let deleted = false, now = Date.now();
    const sibling = asset(1, { masterRef: { recordName: 'master-0' } });
    const f = fixture(db, handler((path, body) => {
      if (path.endsWith('changes/database')) return zones();
      if (path.endsWith('/batch')) return count(2);
      if (path.endsWith('changes/zone')) return emptyChanges();
      if (path.endsWith('records/query')) return Response.json({ records: [asset(0), sibling, master(0)], syncToken: 'seed' });
      return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => recordName === 'asset-0' ? asset(0)
        : recordName === 'asset-1' ? sibling : deleted ? { recordName, recordType: 'CPLMaster', deleted: true } : master(0)) });
    }), () => now);
    try {
      await eventually(() => f.primitives.status(library), value => value.state === 'ready');
      if (warm) assert.equal((await f.primitives.tickets(library, ['asset-1'], 'large', undefined, true)).tickets['asset-1'], null);
      const old = (await f.primitives.tickets(library, ['asset-1'], 'original', undefined, true)).tickets['asset-1']!;
      assert.ok(old);
      deleted = true;
      assert.equal((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0'], null);
      await assert.rejects(f.versions.download(old, signal(), () => {}), /invalid_selection/);
      assert.equal((await f.primitives.tickets(library, ['asset-1'], 'original', undefined, true)).tickets['asset-1'], null);
      now += 61_000;
      assert.equal((await f.primitives.tickets(library, ['asset-1'], 'original', undefined, true)).tickets['asset-1'], null);
    } finally { await f.primitives.cancel(); db.close(); }
  }
});

test('master deletion suppresses another usable preview in the same selection', async () => {
  const db = new Database(':memory:');
  const sibling = asset(1, { masterRef: { recordName: 'master-0' }, resJPEGLargeRes: { size: 5 } });
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(2);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), sibling, master(0)], syncToken: 'seed' });
    return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => recordName === 'asset-0' ? asset(0)
      : { recordName, recordType: 'CPLMaster', deleted: true }) });
  }));
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    const result = await f.primitives.tickets(library, ['asset-0', 'asset-1'], 'large', undefined, true);
    assert.equal(result.tickets['asset-0'], null);
    assert.equal(result.tickets['asset-1'], null);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('negative asset and master evidence survives unrelated index checkpoints and can recover', async () => {
  const { projectRecords } = await import('../adapters/icloud-photo-records.ts');
  for (const target of ['asset', 'master'] as const) for (const change of ['finish', 'delta'] as const) for (const version of ['original', 'medium'] as const) {
    const db = new Database(':memory:'), index = new PhotoIndex(db);
    const scope = JSON.stringify([session.account, library]);
    let deleted = true, lookups = 0;
    const first = asset(0, { resJPEGMedRes: { size: 5 } });
    const sibling = asset(1, { masterRef: { recordName: 'master-0' }, resJPEGMedRes: { size: 5 } });
    const f = fixture(db, handler((path, body) => {
      if (path.endsWith('changes/database')) return zones();
      if (path.endsWith('/batch')) return count(2);
      if (path.endsWith('changes/zone')) return emptyChanges();
      if (path.endsWith('records/query')) return Response.json({ records: [first, sibling, master(0)], syncToken: 'seed' });
      lookups++;
      return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => {
        if (recordName === 'asset-0') return deleted && target === 'asset' ? { recordName, recordType: 'CPLAsset', deleted: true } : first;
        if (recordName === 'asset-1') return sibling;
        return deleted && target === 'master' ? { recordName, recordType: 'CPLMaster', deleted: true } : master(0);
      }) });
    }));
    try {
      await eventually(() => f.primitives.status(library), value => value.state === 'ready');
      assert.equal((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0'], null);
      const state = index.state(scope)!;
      if (change === 'finish') index.finish(scope, state, new Date(Date.parse(state.updated!) + 1000).toISOString(), 2);
      else index.apply(scope, state, projectRecords([asset(2), master(2)]), { ...state, token: 'unrelated-delta' });
      const id = target === 'master' ? 'asset-1' : 'asset-0';
      const before = lookups;
      assert.equal((await f.primitives.tickets(library, [id], version, undefined, true)).tickets[id], null);
      assert.ok(lookups > before);
      // A further checkpoint makes the negative state require another exact read.
      const next = index.state(scope)!;
      index.finish(scope, next, new Date(Date.parse(next.updated!) + 1000).toISOString(), 2);
      deleted = false;
      assert.ok((await f.primitives.tickets(library, [id], version, undefined, true)).tickets[id]);
    } finally { await f.primitives.cancel(); db.close(); }
  }
});

test('capacity rejects only new evidence and recovers through targeted revalidation', async () => {
  const { projectRecords } = await import('../adapters/icloud-photo-records.ts');
  const db = new Database(':memory:'), index = new PhotoIndex(db);
  const scope = JSON.stringify([session.account, library]);
  let lookups = 0;
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(1);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0, { resJPEGLargeRes: { size: 1 } })], syncToken: 'seed' });
    lookups++;
    return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => recordName.startsWith('asset-') ? asset(Number(recordName.slice(6))) : master(Number(recordName.slice(7)))) });
  }));
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    const state = index.state(scope)!;
    index.apply(scope, state, projectRecords(Array.from({ length: 2000 }, (_, i) => asset(i + 1))), state);
    const entries = (f.primitives as any).refreshed as Map<string, unknown>;
    for (let i = 1; i <= 2000; i++) entries.set(JSON.stringify([scope, `asset-${i}`]), { state: 'incomplete', snapshot: 'old', expires: 0 });
    assert.ok((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0']);
    assert.equal(lookups, 0);
    await assert.rejects(f.primitives.tickets(library, ['new-asset'], 'large', undefined, true), /capacity/);
    assert.ok((await f.primitives.tickets(library, ['asset-1'], 'original', undefined, true)).tickets['asset-1']);
    // Removing a formerly indexed negative record is authoritative and frees a slot.
    const current = index.state(scope)!;
    index.apply(scope, current, { assets: [], masters: [], deletedAssets: ['asset-2'], deletedMasters: [], deletedUnknown: [] }, current);
    await assert.rejects(f.primitives.tickets(library, ['new-asset'], 'large', undefined, true), error => !(error instanceof Error && /capacity/.test(error.message)));
    assert.ok((await f.primitives.tickets(library, ['asset-0'], 'large', undefined, true)).tickets['asset-0']);
  } finally { await f.primitives.cancel(); db.close(); }
});

test('master capacity failure retains an asset deletion already observed in the batch', async () => {
  const db = new Database(':memory:');
  const scope = JSON.stringify([session.account, library]);
  const f = fixture(db, handler((path, body) => {
    if (path.endsWith('changes/database')) return zones();
    if (path.endsWith('/batch')) return count(2);
    if (path.endsWith('changes/zone')) return emptyChanges();
    if (path.endsWith('records/query')) return Response.json({ records: [asset(0), master(0), asset(1), master(1)], syncToken: 'seed' });
    return Response.json({ records: body.records.map(({ recordName }: { recordName: string }) => recordName === 'asset-0'
      ? { recordName, recordType: 'CPLAsset', deleted: true } : asset(1)) });
  }));
  try {
    await eventually(() => f.primitives.status(library), value => value.state === 'ready');
    const fences = (f.primitives as any).deletedMasters as Map<string, unknown>;
    for (let i = 0; i < 2000; i++) fences.set(JSON.stringify([scope, `other-master-${i}`]), { snapshot: 'old', expires: 0 });
    await assert.rejects(f.primitives.tickets(library, ['asset-0', 'asset-1'], 'large', undefined, true), /capacity/);
    assert.equal((await f.primitives.tickets(library, ['asset-0'], 'original', undefined, true)).tickets['asset-0'], null);
  } finally { await f.primitives.cancel(); db.close(); }
});
