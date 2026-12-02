import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import ExifReader from 'exifreader';
import { latLngToCell } from 'h3-js';
import { z } from 'zod';
import { failure, PhotosError } from './errors.ts';
import { publicProfile } from './destination.ts';
import type { Destination } from './destination.ts';
import { destinationMigration, feedMethod, grainDestinations } from './grain-destinations.ts';
import type { GrainCall } from './grain-destinations.ts';
import type { GrainSession } from './grain-oauth.ts';
import type { GrainConfiguration } from './grain.ts';
import { GrainWriteValidationError } from './grain-write-error.ts';
import type { rpcContract } from './contract.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { FetchLike } from '@modelcontextprotocol/client';
import { applyResult, byteBand, shareDiagnosticsMigration, unobservedStep } from './share-diagnostics.ts';
import type { ShareStep, ShareTrace } from './share-diagnostics.ts';

// Load the package in place so its native binaries resolve from its install.
const sharp: typeof import('sharp').default = createRequire(import.meta.url)('sharp');
const pool = 'social.grain.group.pool';
const gallery = 'social.grain.gallery';
const maxBytes = 1_000_000;
const maxEdge = 2000;
const sourceLimit = 16_000_000;
const cid = z.string().min(20).max(128).regex(/^[a-zA-Z0-9]+$/);
const blobShape = z.object({
  $type: z.literal('blob'), ref: z.object({ $link: cid }),
  mimeType: z.literal('image/jpeg'), size: z.number().int().min(1).max(maxBytes),
});
type BlobRef = z.infer<typeof blobShape>;
type PhotoLocation = { $type: 'community.lexicon.location.geo'; latitude: string; longitude: string };
type Photo = { blob: BlobRef; aspectRatio: { width: number; height: number }; alt: string; location?: PhotoLocation };

type Input = z.infer<typeof rpcContract.shareGallery.input>;
export type ShareProgress = z.infer<typeof rpcContract.galleryProgress.output>;
export type ShareResult = Extract<ShareProgress, { state: 'shared' | 'failed' | 'uncertain' | 'not_sent' }>;
type Tickets = z.infer<typeof rpcContract.photoVersionTickets.output>;
type Rendition = Awaited<ReturnType<typeof grainJpeg>> & { location?: PhotoLocation };
type Receipt = {
  // Legacy receipts store the record timestamp. New ones store dispatch time.
  key: string; endpoint: string; actor: string; destination: string; destinationName: string | null; createdAt: string;
  photosHash: string | null; uri: string | null; rejected: number;
};
type Receipts = {
  get(key: string): Receipt | undefined;
  begin(receipt: Receipt): void;
  confirm(key: string, uri: string): void;
  reject(key: string): void;
};

export function shareReceipts(bb: BbPluginApi): Receipts {
  const db = bb.storage.database();
  bb.storage.migrate(db, [`CREATE TABLE grain_gallery_attempts (
    key TEXT PRIMARY KEY, endpoint TEXT NOT NULL, actor TEXT NOT NULL, group_did TEXT NOT NULL,
    created_at TEXT NOT NULL, uri TEXT, confirmed_at INTEGER
  )`, `ALTER TABLE grain_gallery_attempts ADD COLUMN photos_hash TEXT;
        ALTER TABLE grain_gallery_attempts ADD COLUMN rejected INTEGER NOT NULL DEFAULT 0;`, shareDiagnosticsMigration, destinationMigration]);
  const get = db.prepare(`SELECT key, endpoint, actor, destination, destination_name AS destinationName, created_at AS createdAt,
    photos_hash AS photosHash, uri, rejected FROM grain_gallery_attempts WHERE key = ?`);
  const insert = db.prepare(`INSERT INTO grain_gallery_attempts (key, endpoint, actor, destination, destination_name, created_at, photos_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET endpoint = excluded.endpoint, actor = excluded.actor, destination = excluded.destination, destination_name = excluded.destination_name,
      created_at = excluded.created_at, photos_hash = excluded.photos_hash, rejected = 0, confirmed_at = NULL
    WHERE grain_gallery_attempts.rejected = 1`);
  const confirm = db.prepare('UPDATE grain_gallery_attempts SET uri = ?, confirmed_at = ? WHERE key = ?');
  const reject = db.prepare('UPDATE grain_gallery_attempts SET rejected = 1, confirmed_at = ? WHERE key = ? AND uri IS NULL');
  const prune = db.prepare('DELETE FROM grain_gallery_attempts WHERE confirmed_at < ?');
  return {
    get(key) { return get.get(key) as Receipt | undefined; },
    begin(value) {
      const { changes } = insert.run(value.key, value.endpoint, value.actor, value.destination, value.destinationName, value.createdAt, value.photosHash);
      if (changes !== 1) throw new PhotosError('storage');
    },
    confirm(key, uri) { confirm.run(uri, Date.now(), key); prune.run(Date.now() - 86_400_000); },
    reject(key) { reject.run(Date.now(), key); },
  };
}

async function readBytes(reply: Response, limit: number) {
  const announced = Number(reply.headers.get('content-length'));
  if (!reply.ok || !reply.body || announced > limit) {
    await reply.body?.cancel();
    throw new Error('Invalid response');
  }
  const chunks = [];
  let size = 0;
  const reader = reply.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error('Response exceeds limit');
      }
      chunks.push(part.value);
    }
    return Buffer.concat(chunks, size);
  } finally { reader.releaseLock(); }
}

export async function grainJpeg(source: Buffer, signal: AbortSignal) {
  const image = sharp(source, { limitInputPixels: 32_000_000 });
  const { format, width, height, orientation, exif, xmp, iptc, comments } = await image.metadata();
  if (!width || !height || !format || !['jpeg', 'png', 'webp', 'heif', 'gif', 'tiff'].includes(format))
    throw new PhotosError('photo_prepare');
  signal.throwIfAborted();
  if (format === 'jpeg' && (orientation === undefined || orientation === 1) &&
    Math.max(width, height) <= maxEdge && source.byteLength <= maxBytes && !exif && !xmp && !iptc && !comments?.length)
    return { bytes: source, width, height };

  for (const size of [maxEdge, 1500, 1000, 600, 300]) {
    for (const quality of [88, 74, 60, 48]) {
      signal.throwIfAborted();
      const { data, info } = await image.clone().autoOrient().resize({
        width: size, height: size, fit: 'inside', withoutEnlargement: true,
      }).flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true }).toBuffer({ resolveWithObject: true });
      if (data.length <= maxBytes) return { bytes: data, width: info.width, height: info.height };
    }
  }
  throw new PhotosError('photo_prepare');
}

function photoLocation(source: Buffer): PhotoLocation | undefined {
  try {
    const { gps, exif } = ExifReader.load(source, {
      expanded: true,
      includeTags: { gps: ['Latitude', 'Longitude'], exif: ['GPSLatitudeRef', 'GPSLongitudeRef', 'GPSMapDatum'] },
    });
    const latitude = gps?.Latitude;
    const longitude = gps?.Longitude;
    const northSouth = exif?.GPSLatitudeRef?.value.join('');
    const eastWest = exif?.GPSLongitudeRef?.value.join('');
    const datum = exif?.GPSMapDatum?.value.join('').replace(/[\s-]/g, '').toUpperCase();
    if (latitude === undefined || longitude === undefined || !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180 ||
      (northSouth !== 'N' && northSouth !== 'S') || (eastWest !== 'E' && eastWest !== 'W') ||
      (datum && datum !== 'WGS84')) return;
    return { $type: 'community.lexicon.location.geo', latitude: String(latitude), longitude: String(longitude) };
  } catch {
    // Unsupported or unreadable metadata is treated like a missing geotag.
    return;
  }
}

export function appleRenditions({ tickets, base, fetcher = fetch }: {
  tickets(input: { library: string; ids: string[]; version: 'large' | 'medium' | 'original' }, signal: AbortSignal): Promise<Tickets>;
  base(): string; fetcher?: FetchLike;
}) {
  async function sourceReader<Result>(library: string, ids: string[], signal: AbortSignal, step: ShareStep,
    fromSource: (bytes: Buffer, photo?: number) => Promise<Result>) {
    const large = await step('rendition_tickets', 'photo_prepare', async () => {
      const result = await tickets({ library, ids, version: 'large' }, signal);
      if (!result.ok) throw new PhotosError('photo_prepare');
      return result.tickets;
    });
    return async (id: string, photo?: number) => {
      const fetchPhoto = (ticket: string, fetchSignal: AbortSignal) =>
        step('photo_fetch', 'photo_prepare', async facts => {
          const url = new URL('/api/v1/plugins/icloud/http/photo-version', base());
          url.searchParams.set('ticket', ticket);
          const reply = await fetcher(url, { redirect: 'error', signal: fetchSignal });
          if (reply.status) facts.status = reply.status;
          const bytes = await readBytes(reply, sourceLimit);
          facts.sizeBand = byteBand(bytes.length);
          return bytes;
        }, photo);
      const rendition = async (ticket: string): Promise<Result & { location?: PhotoLocation; locationUnavailable?: true }> => {
        const bytes = await fetchPhoto(ticket, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
        const result = await fromSource(bytes, photo);
        let location = photoLocation(bytes);
        if (!location) {
          // Apple previews can omit GPS. Use the original only as a metadata source.
          try {
            const originalSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
            const original = await step('rendition_tickets', 'photo_prepare', async () => {
              const result = await tickets({ library, ids: [id], version: 'original' }, originalSignal);
              if (!result.ok) throw new PhotosError('photo_prepare');
              return Object.hasOwn(result.tickets, id) && result.tickets[id];
            }, photo);
            if (original && original !== ticket) location = photoLocation(await fetchPhoto(original, originalSignal));
          } catch {
            signal.throwIfAborted();
            return { ...result, locationUnavailable: true as const };
          }
        }
        return { ...result, ...(location && { location }) };
      };
      const preferred = Object.hasOwn(large, id) && large[id];
      if (preferred) {
        try { return await rendition(preferred); }
        catch { signal.throwIfAborted(); }
      }
      const alternate = await step('rendition_tickets', 'photo_prepare', async () => {
        const medium = await tickets({ library, ids: [id], version: 'medium' }, signal);
        const ticket = medium.ok && Object.hasOwn(medium.tickets, id) && medium.tickets[id];
        if (!ticket) throw new PhotosError('photo_prepare');
        return ticket;
      }, photo);
      return rendition(alternate);
    };
  }

  return {
    prepare(library: string, ids: string[], signal: AbortSignal, step: ShareStep = unobservedStep) {
      return sourceReader(library, ids, signal, step, (bytes, photo) =>
        step('photo_encode', 'photo_prepare', async facts => {
          const result = await grainJpeg(bytes, signal);
          facts.sizeBand = byteBand(result.bytes.length);
          return result;
        }, photo));
    },
    async preview(library: string, ids: string[], signal: AbortSignal) {
      const read = await sourceReader(library, ids, signal, unobservedStep, async () => ({}));
      const locations: (PhotoLocation | null | 'unavailable')[] = [];
      for (let offset = 0; offset < ids.length; offset += 3) {
        if (signal.aborted) {
          locations.push(...ids.slice(offset).map(() => 'unavailable' as const));
          break;
        }
        const batch = await Promise.allSettled(ids.slice(offset, offset + 3).map(id => read(id)));
        locations.push(...batch.map(item => item.status === 'rejected' || item.value.locationUnavailable
          ? 'unavailable' : item.value.location ?? null));
      }
      return locations;
    },
  };
}

export function galleryWrites(destination: string, title: string, words: string, photos: Photo[]) {
  // HUD resolves the form's null "to" to the user's own repository.
  const target = destination === 'profile' ? {} : { space: { type: pool, at: { $value: 'to' } } };
  const location = photos.find(photo => photo.location)?.location;
  const place = location && { value: latLngToCell(Number(location.latitude), Number(location.longitude), 9) };
  return {
    values: { to: destination === 'profile' ? null : destination, title, ...(words ? { description: words } : {}), photos,
      ...(place ? { place } : {}) },
    writes: [
      { as: 'photo', each: 'photos', collection: 'social.grain.photo', ...target,
        record: { photo: { $item: 'blob' }, aspectRatio: { $item: 'aspectRatio' }, alt: { $item: 'alt' },
          ...(place ? { location: { $item: 'location' } } : {}), createdAt: { $now: true } } },
      { each: 'photos', whenItem: 'exif', collection: 'social.grain.photo.exif', ...target,
        record: { $merge: [{ $item: 'exif' }, { photo: { $uri: 'photo' }, createdAt: { $now: true } }] } },
      { as: 'gallery', collection: gallery, ...target,
        record: { title: { $value: 'title' }, description: { $value: 'description' }, facets: { $facets: 'description' },
          location: { $when: ['place'], value: { name: { $value: 'place.name' }, value: { $value: 'place.value' } } },
          address: { $value: 'place.address' },
          labels: { $when: ['labels'], value: { $type: 'com.atproto.label.defs#selfLabels', values: { $value: 'labels' } } },
          createdAt: { $now: true } } },
      { each: 'photos', collection: 'social.grain.gallery.item', ...target,
        record: { gallery: { $uri: 'gallery' }, item: { $uri: 'photo' }, position: { $index: true }, createdAt: { $now: true } } },
    ],
  };
}

const written = z.object({ results: z.array(z.object({ uri: z.string().max(2048), cid })).max(41) });
const feedPage = z.object({ response: z.object({ items: z.array(z.object({
  uri: z.string().max(2048),
  inGroup: z.object({ did: z.string() }).nullish(),
  items: z.array(z.object({ fullsize: z.string().max(4096).nullish() })).max(20).nullish(),
  record: z.object({ createdAt: z.string(), title: z.string(), description: z.string().nullish() }),
})).max(30) }) });
type FeedGallery = z.infer<typeof feedPage>['response']['items'][number];

const hash = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

function matchesPhotos(entry: FeedGallery, receipt: Receipt) {
  // Receipts created before HUD supplied the timestamp can still match it exactly.
  if (!receipt.photosHash) return entry.record.createdAt === receipt.createdAt;
  const age = Date.parse(entry.record.createdAt) - Date.parse(receipt.createdAt);
  if (!(age >= -5_000 && age <= 120_000) || !entry.items?.length) return false;
  const isProfile = receipt.destination === 'profile';
  const prefix = isProfile ? `/img/feed_fullsize/plain/${receipt.actor}/`
    : `/group-picture/${receipt.destination}/pool/${receipt.actor}/`;
  const blobs = entry.items.map(item => {
    const url = item.fullsize && URL.parse(item.fullsize);
    if (!url || url.protocol !== 'https:' || !url.pathname.startsWith(prefix)) return null;
    return cid.safeParse(url.pathname.slice(prefix.length).split(isProfile ? '@' : '/')[0]).data ?? null;
  });
  return blobs.every(blob => blob !== null) && hash(blobs) === receipt.photosHash;
}

function galleryUri(value: string, destination: string, actor: string) {
  const prefix = destination === 'profile' ? `at://${actor}/${gallery}/`
    : `at:space/${destination}/${pool}/self/${actor}/${gallery}/`;
  return value.startsWith(prefix) && /^[a-z2-7]{13}$/.test(value.slice(prefix.length));
}

const uncertain: ShareResult = {
  state: 'uncertain',
  message: 'BB couldn’t confirm the share. Check its status or look at the destination in Grain before sharing again.',
};
const rejected: ShareResult = { state: 'failed', message: new PhotosError('grain_validation').message };

export function galleryPipeline({ lookup, prepare, call, fetcher = fetch, receipts, log, remember }: {
  lookup(): Promise<GrainSession>;
  remember?(session: GrainSession, destination: string): void;
  prepare: ReturnType<typeof appleRenditions>['prepare'];
  call: GrainCall;
  fetcher?: FetchLike;
  receipts: Receipts;
  log(message: string): void;
}) {
  async function upload(config: GrainConfiguration, photo: Rendition, signal: AbortSignal, received: (status: number) => void): Promise<Photo> {
    const url = new URL('/xrpc/place.hud.uploadBlob', config.endpoint);
    const response = await fetcher(url, {
      method: 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'image/jpeg' },
      body: new Uint8Array(photo.bytes), signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
    });
    received(response.status);
    const { blob } = z.object({ blob: blobShape }).parse(JSON.parse((await readBytes(response, 8192)).toString()));
    if (blob.size !== photo.bytes.length) throw new PhotosError('photo_upload');
    return { blob, aspectRatio: { width: photo.width, height: photo.height }, alt: '',
      ...(photo.location ? { location: photo.location } : {}) };
  }

  return async (input: Input, progress: (value: ShareProgress) => void, signal: AbortSignal, trace?: ShareTrace): Promise<ShareResult> => {
    const step = trace?.step ?? unobservedStep;
    const operationId = trace?.operationId;
    const storageError = () => log(`Photos gallery_receipt storage${operationId ? ` operation=${operationId}` : ''}`);
    function confirm(receipt: Receipt, uri: string): ShareResult {
      try { receipts.confirm(receipt.key, uri); }
      catch { storageError(); }
      return { state: 'shared', url: null };
    }
    async function reconcile(grain: ReturnType<typeof grainDestinations>, receipt: Receipt,
      view?: Awaited<ReturnType<typeof grain.profile>>) {
      try {
        const uri = await step('verification_read', 'grain_transport', async facts => {
          const source = view ?? await grain.profile();
          const recent = source.launch.map(launch => launch.params.feed)
            .find(uri => /^at:\/\/did:[a-z]+:[a-zA-Z0-9.:%_-]+\/social\.grain\.feed\.generator\/recent$/.test(uri));
          if (!recent) throw new PhotosError('grain_protocol');
          const isProfile = receipt.destination === 'profile';
          const result = feedPage.parse(await call(await grain.fresh(), 'query', {
            method: feedMethod, service: source.service,
            params: isProfile
              ? { feed: recent.replace(/\/recent$/, '/actor'), actor: receipt.actor, limit: 15 }
              : { feed: recent.replace(/\/recent$/, '/groups'), group: receipt.destination, limit: 15 },
          }, signal, undefined, operationId));
          const matches = result.response.items.filter(entry => {
            const { uri, record, inGroup } = entry;
            const inDestination = isProfile ? !inGroup && galleryUri(uri, 'profile', receipt.actor)
              : galleryUri(uri, receipt.destination, receipt.actor) ||
                (inGroup?.did === receipt.destination && galleryUri(uri, 'profile', receipt.actor));
            return inDestination && record.title === input.title && (record.description ?? '') === input.words &&
              matchesPhotos(entry, receipt);
          });
          facts.verification = matches.length === 1 ? 'matched' : matches.length ? 'multiple_matches' : 'no_match';
          return matches.length === 1 ? matches[0].uri : null;
        });
        if (uri) return confirm(receipt, uri);
      } catch { /* A failed verification read leaves the original receipt pending. */ }
      return uncertain;
    }

    let fallback: 'grain_group' | 'photo_prepare' | 'photo_upload' | 'grain_transport' = 'grain_group';
    try {
      const { destination: to } = input;
      if (to === 'profile') trace?.setDestination(publicProfile);
      const { session, key, prior } = await step('preflight', 'grain_group', async () => {
        const session = await lookup();
        if (input.expectedAccount && input.expectedAccount !== session.account.did) throw new PhotosError('grain_sign_in');
        if (to === 'profile' && input.expectedVisibility === 'members') throw new PhotosError('grain_public_profile');
        const content = [input.library, input.ids, input.title, input.words];
        const key = hash([session.endpoint, session.account.did, to, ...content]);
        const legacy = receipts.get(hash(content));
        const prior = receipts.get(key) ?? (legacy?.endpoint === session.endpoint &&
          legacy.actor === session.account.did && legacy.destination === to ? legacy : undefined);
        return { session, key, prior };
      });
      const grain = grainDestinations(call, lookup, session, signal, operationId);
      function rememberDestination() {
        if (input.checkOnly) return;
        try { remember?.(session, to); }
        catch { storageError(); }
      }
      if (prior) {
        if (prior.destinationName) trace?.setDestination({ kind: to === 'profile' ? 'profile' : 'group', name: prior.destinationName });
        if (prior.uri) { rememberDestination(); return { state: 'shared', url: null }; }
        if (!prior.rejected) { rememberDestination(); return reconcile(grain, prior); }
        if (input.checkOnly) return rejected;
      }
      if (input.checkOnly) return { state: 'not_sent' };
      async function verifyGroup(service: string, expectedVisibility: Destination['visibility'] | undefined) {
        const selected = (await grain.groups(service, to)).find(item => item.id === to);
        if (!selected) throw new PhotosError('grain_group');
        trace?.setDestination(selected);
        if (selected.unavailable === 'spaces') throw new PhotosError('grain_spaces');
        if (selected.unavailable) throw new PhotosError('grain_group');
        if (expectedVisibility && expectedVisibility !== selected.visibility) throw new PhotosError('group_changed');
        if (selected.visibility === 'public' && !expectedVisibility) throw new PhotosError('grain_public_group');
        return selected;
      }
      const group = to === 'profile' ? null : await step('membership_check', 'grain_group', async () => {
        const source = await grain.profile();
        return { source, destination: await verifyGroup(source.service, input.expectedVisibility) };
      });
      rememberDestination();
      const total = input.ids.length;
      fallback = 'photo_prepare';
      progress({ state: 'preparing', current: 1, total });
      const rendition = await prepare(input.library, input.ids, signal, step);
      const photos: Photo[] = [];
      for (const [i, id] of input.ids.entries()) {
        fallback = 'photo_prepare';
        progress({ state: 'preparing', current: i + 1, total });
        const photo = await rendition(id, i + 1);
        fallback = 'photo_upload';
        progress({ state: 'uploading', current: i + 1, total });
        photos.push(await step('photo_upload', 'photo_upload', async facts => {
          facts.sizeBand = byteBand(photo.bytes.length);
          return upload(await grain.fresh(), photo, signal, status => { if (status) facts.status = status; });
        }, i + 1));
      }
      // Uploading can take several minutes. Check the audience again before posting.
      const destination = group
        ? await step('destination_recheck', 'grain_group', () => verifyGroup(group.source.service, group.destination.visibility))
        : publicProfile;
      const receipt = {
        key, endpoint: session.endpoint, actor: session.account.did, destination: to, destinationName: destination.name,
        createdAt: '', photosHash: hash(photos.map(photo => photo.blob.ref.$link)), uri: null, rejected: 0,
      };
      let dispatched = false;
      const onDispatch = () => {
        // The MCP session handshake and tool lookup happen before this hook.
        // Refuse a second dispatch within the same SDK operation.
        if (dispatched) throw new PhotosError('grain_protocol');
        receipt.createdAt = new Date().toISOString();
        try { receipts.begin(receipt); }
        catch { throw new PhotosError('storage'); }
        dispatched = true;
        progress({ state: 'posting' });
      };
      fallback = 'grain_transport';
      try {
        const uri = await step('apply_writes', 'grain_transport', async facts => {
          let result: unknown;
          try {
            signal.throwIfAborted();
            result = await call(await grain.fresh(), 'apply_writes',
              galleryWrites(to, input.title, input.words, photos), signal, onDispatch, operationId);
          } catch (error) { facts.mcpResult = applyResult(error, dispatched); throw error; }
          const parsed = written.safeParse(result);
          const uri = parsed.data?.results[total]?.uri;
          if (parsed.data?.results.length !== 2 * total + 1 || !uri || !galleryUri(uri, to, session.account.did)) {
            facts.mcpResult = 'invalid_result';
            throw new PhotosError('grain_protocol');
          }
          facts.mcpResult = 'success';
          return uri;
        });
        return confirm(receipt, uri);
      } catch (error) {
        if (!dispatched) throw error;
        if (error instanceof GrainWriteValidationError) {
          try { receipts.reject(receipt.key); }
          catch { storageError(); }
          return rejected;
        }
      }
      return reconcile(grain, receipt, group?.source);
    } catch (error) {
      const safe = failure(error, fallback);
      return { state: 'failed', message: safe.message };
    }
  };
}
