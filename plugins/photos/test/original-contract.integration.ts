// Run with iCloud's pinned tsx loader. All media and CloudKit records are generated.
import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { PhotoIndex } from '../../icloud/adapters/photo-index.ts';
import { PhotoPrimitives } from '../../icloud/adapters/photo-primitives.ts';
import { PhotoVersions } from '../../icloud/adapters/photo-versions.ts';
import { projectRecords } from '../../icloud/adapters/icloud-photo-records.ts';
import { photosContract } from '../../icloud/core/photos-contract.ts';
import { rpcContract } from '../contract.ts';
import { appleRenditions } from '../gallery-pipeline.ts';

const library = 'PrimarySync';
const account = 'synthetic-binding';
const scope = JSON.stringify([account, library]);
const zone = { area: 'private', zoneID: { zoneName: library } };
const fields = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).map(([key, value]) => [key, { value }]));
const asset = { recordName: 'asset-0', recordType: 'CPLAsset', fields: fields({ masterRef: { recordName: 'master-0' } }) };
const master = (preview?: 'large' | 'medium') => ({ recordName: 'master-0', recordType: 'CPLMaster', fields: fields({
  originalOrientation: 6, resOriginalRes: { size: 200, downloadURL: 'https://photos.example.icloud.com/original' },
  resOriginalFileType: 'public.png', resOriginalWidth: 80, resOriginalHeight: 40,
  resJPEGThumbRes: { size: 100, downloadURL: 'https://photos.example.icloud.com/thumb' },
  resJPEGThumbWidth: 40, resJPEGThumbHeight: 20, resJPEGThumbFileType: 'public.jpeg',
  ...(preview && { [preview === 'large' ? 'resJPEGLargeRes' : 'resJPEGMedRes']:
    { size: 200, downloadURL: `https://photos.example.icloud.com/${preview}` },
    [preview === 'large' ? 'resJPEGLargeWidth' : 'resJPEGMedWidth']: 80,
    [preview === 'large' ? 'resJPEGLargeHeight' : 'resJPEGMedHeight']: 40,
    [preview === 'large' ? 'resJPEGLargeFileType' : 'resJPEGMedFileType']: 'public.png' }),
}) });

for (const mode of ['original-only', 'refreshed-medium', 'healthy-large'] as const) test(`Real iCloud → Photos contracts: ${mode}, omitted preview fields`, async () => {
  const db = new Database(':memory:');
  const index = new PhotoIndex(db);
  const signal = new AbortController().signal;
  const bytes = await sharp({ create: { width: 80, height: 40, channels: 3, background: 'navy' } }).png().toBuffer();
  const lookups: string[][] = [], downloads: string[] = [], versionsRequested: string[] = [];
  const logs: string[] = [];
  const diagnose = (stage: string, reason: string) => logs.push(`${stage} ${reason}`);
  const cloud = {
    binding: async () => account, libraries: async () => new Map([[library, zone]]), authFailed: false,
    lookup: async (_zone: unknown, ids: string[]) => {
      lookups.push(ids);
      return ids.map(id => id === 'asset-0' ? asset : master(mode === 'refreshed-medium' ? 'medium' : mode === 'healthy-large' ? 'large' : undefined));
    },
  };
  const versions = new PhotoVersions(cloud as any, diagnose, async url => {
    downloads.push(new URL(String(url)).pathname);
    return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'image/png' } });
  });
  const first = index.begin(scope, 1, 0);
  const projection = projectRecords([asset, master(mode === 'healthy-large' ? 'large' : undefined)],
    (record, key, url) => versions.remember(scope, record, key, url));
  index.apply(scope, first, projection, { rank: null, token: 'synthetic-checkpoint', continuation: null });
  index.finish(scope, index.state(scope)!, new Date().toISOString(), 1);
  const primitives = new PhotoPrimitives(cloud as any, index, versions, diagnose, () => true);
  const renditions = appleRenditions({ base: () => 'http://127.0.0.1:4321',
    tickets: async (input, request) => {
      const query = photosContract.photoVersionTickets.input.parse(rpcContract.photoVersionTickets.input.parse(input));
      assert.equal(query.refreshMissingPreviews, true);
      versionsRequested.push(query.version);
      const result = await primitives.tickets(query.library, query.ids, query.version, request, query.refreshMissingPreviews);
      return rpcContract.photoVersionTickets.output.parse(photosContract.photoVersionTickets.output.parse({ ok: true, ...result }));
    },
    fetcher: async (url, init) => versions.download(new URL(String(url)).searchParams.get('ticket')!, init?.signal!, () => {}),
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await (await renditions.prepare(library, ['asset-0'], signal))('asset-0', 1);
      assert.equal(result.source, mode === 'original-only' ? 'original' : mode === 'refreshed-medium' ? 'medium' : 'large');
      assert.deepEqual([result.width, result.height], mode === 'original-only' ? [40, 80] : [80, 40]);
    }
    assert.equal(lookups.length, mode === 'healthy-large' ? 0 : 2, 'one selected asset/master refresh, no repeated absence lookup');
    if (mode === 'original-only') {
      assert.deepEqual(versionsRequested, ['large', 'medium', 'original', 'large', 'medium', 'original']);
      assert.deepEqual(downloads, ['/original', '/original']);
    }
    assert.deepEqual(logs, []);
  } finally { await primitives.cancel(); db.close(); }
});
