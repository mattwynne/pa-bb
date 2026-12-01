import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { failure, PhotosError } from './errors.ts';
import { grainGroup } from './grain-settings.ts';
import type { GrainGroup } from './grain-settings.ts';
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
const feedMethod = 'social.grain.feed.getFeed';
const maxBytes = 1_000_000;
const maxEdge = 2000;
const sourceLimit = 16_000_000;
const cid = z.string().min(20).max(128).regex(/^[a-zA-Z0-9]+$/);
const blobShape = z.object({
  $type: z.literal('blob'), ref: z.object({ $link: cid }),
  mimeType: z.literal('image/jpeg'), size: z.number().int().min(1).max(maxBytes),
});
type BlobRef = z.infer<typeof blobShape>;
type Photo = { blob: BlobRef; aspectRatio: { width: number; height: number }; alt: string };

type Input = z.infer<typeof rpcContract.shareGallery.input>;
export type ShareProgress = z.infer<typeof rpcContract.galleryProgress.output>;
export type ShareResult = Extract<ShareProgress, { state: 'shared' | 'failed' | 'uncertain' | 'not_sent' }>;
type GrainCall = (config: GrainConfiguration, tool: string, args: Record<string, unknown>, signal: AbortSignal,
  onDispatch?: () => void, operationId?: string) => Promise<unknown>;
type Tickets = z.infer<typeof rpcContract.photoVersionTickets.output>;
type Rendition = Awaited<ReturnType<typeof grainJpeg>>;
type Receipt = {
  // Legacy receipts store the record timestamp. New ones store dispatch time.
  key: string; endpoint: string; actor: string; group: string; createdAt: string;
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
        ALTER TABLE grain_gallery_attempts ADD COLUMN rejected INTEGER NOT NULL DEFAULT 0;`, shareDiagnosticsMigration]);
  const get = db.prepare(`SELECT key, endpoint, actor, group_did AS "group", created_at AS createdAt,
    photos_hash AS photosHash, uri, rejected FROM grain_gallery_attempts WHERE key = ?`);
  const insert = db.prepare(`INSERT INTO grain_gallery_attempts (key, endpoint, actor, group_did, created_at, photos_hash)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET endpoint = excluded.endpoint, actor = excluded.actor, group_did = excluded.group_did,
      created_at = excluded.created_at, photos_hash = excluded.photos_hash, rejected = 0, confirmed_at = NULL
    WHERE grain_gallery_attempts.rejected = 1`);
  const confirm = db.prepare('UPDATE grain_gallery_attempts SET uri = ?, confirmed_at = ? WHERE key = ?');
  const reject = db.prepare('UPDATE grain_gallery_attempts SET rejected = 1, confirmed_at = ? WHERE key = ? AND uri IS NULL');
  const prune = db.prepare('DELETE FROM grain_gallery_attempts WHERE confirmed_at < ?');
  return {
    get(key) { return get.get(key) as Receipt | undefined; },
    begin(value) {
      const { changes } = insert.run(value.key, value.endpoint, value.actor, value.group, value.createdAt, value.photosHash);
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

export function appleRenditions({ tickets, base, fetcher = fetch }: {
  tickets(input: { library: string; ids: string[]; version: 'large' | 'medium' }, signal: AbortSignal): Promise<Tickets>;
  base(): string; fetcher?: FetchLike;
}) {
  return async (library: string, ids: string[], signal: AbortSignal, step: ShareStep = unobservedStep) => {
    const large = await step('rendition_tickets', 'photo_prepare', async () => {
      const result = await tickets({ library, ids, version: 'large' }, signal);
      if (!result.ok) throw new PhotosError('photo_prepare');
      return result.tickets;
    });
    return async (id: string, photo?: number) => {
      const rendition = async (ticket: string) => {
        const bytes = await step('photo_fetch', 'photo_prepare', async facts => {
          const url = new URL('/api/v1/plugins/icloud/http/photo-version', base());
          url.searchParams.set('ticket', ticket);
          const reply = await fetcher(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
          if (reply.status) facts.status = reply.status;
          const bytes = await readBytes(reply, sourceLimit);
          facts.sizeBand = byteBand(bytes.length);
          return bytes;
        }, photo);
        return step('photo_encode', 'photo_prepare', async facts => {
          const result = await grainJpeg(bytes, signal);
          facts.sizeBand = byteBand(result.bytes.length);
          return result;
        }, photo);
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
  };
}

export function galleryWrites(group: string, title: string, words: string, photos: Photo[]) {
  const space = { type: pool, at: { $value: 'to' } };
  return {
    values: { to: group, title, ...(words ? { description: words } : {}), photos },
    writes: [
      { as: 'photo', each: 'photos', collection: 'social.grain.photo', space,
        record: { photo: { $item: 'blob' }, aspectRatio: { $item: 'aspectRatio' }, alt: { $item: 'alt' }, createdAt: { $now: true } } },
      { each: 'photos', whenItem: 'exif', collection: 'social.grain.photo.exif', space,
        record: { $merge: [{ $item: 'exif' }, { photo: { $uri: 'photo' }, createdAt: { $now: true } }] } },
      { as: 'gallery', collection: gallery, space,
        record: { title: { $value: 'title' }, description: { $value: 'description' }, facets: { $facets: 'description' },
          location: { $when: ['place'], value: { name: { $value: 'place.name' }, value: { $value: 'place.value' } } },
          address: { $value: 'place.address' },
          labels: { $when: ['labels'], value: { $type: 'com.atproto.label.defs#selfLabels', values: { $value: 'labels' } } },
          createdAt: { $now: true } } },
      { each: 'photos', collection: 'social.grain.gallery.item', space,
        record: { gallery: { $uri: 'gallery' }, item: { $uri: 'photo' }, position: { $index: true }, createdAt: { $now: true } } },
    ],
  };
}

const feedProfile = z.object({ view: z.object({ view: z.object({
  service: z.string().max(512).regex(/^did:[a-z]+:[a-zA-Z0-9.:%_-]+#grain_appview$/),
  launch: z.array(z.object({ params: z.object({ feed: z.string().max(512) }) })).max(30),
}) }) });
const groupsResponse = z.object({ response: z.object({
  cursor: z.string().max(2048).nullish(),
  groups: z.array(z.object({
    did: z.string(), handle: z.string(), galleries: z.string().optional(),
    viewer: z.object({ spacesUnsupported: z.boolean().optional(), member: z.boolean().optional(), canPost: z.boolean().optional() }).nullish(),
  })).max(100),
}) });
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
  // Grain's signed group-media paths carry the original blob CID. Compare
  // them in order and leave the outcome open if the feed omits this evidence.
  const prefix = `/group-picture/${receipt.group}/pool/${receipt.actor}/`;
  const blobs = entry.items.map(item => {
    const url = item.fullsize && URL.parse(item.fullsize);
    if (!url || url.protocol !== 'https:' || !url.pathname.startsWith(prefix)) return null;
    return cid.safeParse(url.pathname.slice(prefix.length).split('/')[0]).data ?? null;
  });
  return blobs.every(blob => blob !== null) && hash(blobs) === receipt.photosHash;
}

function galleryUri(value: string, group: string, actor: string) {
  const prefix = `at:space/${group}/${pool}/self/${actor}/${gallery}/`;
  return value.startsWith(prefix) && /^[a-z2-7]{13}$/.test(value.slice(prefix.length));
}

const uncertain: ShareResult = {
  state: 'uncertain',
  message: 'BB couldn’t confirm the share. Check its status or look in the Grain group before sharing again.',
};
const rejected: ShareResult = { state: 'failed', message: new PhotosError('grain_validation').message };

export function galleryPipeline({ lookup, groupSetting, prepare, call, fetcher = fetch, receipts, log }: {
  lookup(): Promise<GrainSession>;
  groupSetting(): Promise<GrainGroup | null>;
  prepare: ReturnType<typeof appleRenditions>;
  call: GrainCall;
  fetcher?: FetchLike;
  receipts: Receipts;
  log(message: string): void;
}) {
  async function profile(config: GrainConfiguration, signal: AbortSignal, operationId?: string) {
    return feedProfile.parse(await call(config, 'describe_method', { method: feedMethod }, signal, undefined, operationId)).view.view;
  }

  async function target(config: GrainConfiguration, group: GrainGroup, actor: string, service: string, signal: AbortSignal, operationId?: string) {
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const result = groupsResponse.parse(await call(config, 'query', {
        method: 'social.grain.group.listGroups', service,
        params: { member: actor, limit: 50 }, ...(cursor ? { cursor } : {}),
      }, signal, undefined, operationId)).response;
      const found = result.groups.find(item => item.handle.toLowerCase() === group.handle && (!group.did || item.did === group.did));
      if (found) {
        if (found.viewer?.spacesUnsupported) throw new PhotosError('grain_spaces');
        if (found.galleries !== 'members' || found.viewer?.member === false || found.viewer?.canPost === false) throw new PhotosError('grain_group');
        return grainGroup.parse({ handle: found.handle, did: found.did }).did!;
      }
      if (!result.cursor || result.cursor === cursor) break;
      cursor = result.cursor;
    }
    throw new PhotosError('grain_group');
  }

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
    return { blob, aspectRatio: { width: photo.width, height: photo.height }, alt: '' };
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
    async function reconcile(fresh: () => Promise<GrainConfiguration>, receipt: Receipt,
      view?: Awaited<ReturnType<typeof profile>>) {
      try {
        const uri = await step('verification_read', 'grain_transport', async facts => {
          const config = await fresh();
          const source = view ?? await profile(config, signal, operationId);
          const recent = source.launch.map(launch => launch.params.feed)
            .find(uri => /^at:\/\/did:[a-z]+:[a-zA-Z0-9.:%_-]+\/social\.grain\.feed\.generator\/recent$/.test(uri));
          if (!recent) throw new PhotosError('grain_protocol');
          const feed = recent.replace(/\/recent$/, '/groups');
          const result = feedPage.parse(await call(config, 'query', {
            method: feedMethod, service: source.service,
            params: { feed, group: receipt.group, limit: 15 },
          }, signal, undefined, operationId));
          const alias = `at://${receipt.actor}/${gallery}/`;
          const matches = result.response.items.filter(entry => {
            const { uri, record, inGroup } = entry;
            // Grain also serves group entries under a repository at:// alias.
            const inPool = galleryUri(uri, receipt.group, receipt.actor) ||
              (inGroup?.did === receipt.group && uri.startsWith(alias) && /^[a-z2-7]{13}$/.test(uri.slice(alias.length)));
            return inPool && record.title === input.title && (record.description ?? '') === input.words &&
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
      const { session, group, key, prior } = await step('preflight', 'grain_group', async () => {
        const session = await lookup();
        const group = await groupSetting();
        if (!group || group.did !== input.group.did || group.handle !== input.group.handle) throw new PhotosError('group_changed');
        const key = hash([input.library, input.ids, input.title, input.words]);
        return { session, group, key, prior: receipts.get(key) };
      });
      const config = { endpoint: session.endpoint, token: session.access };
      const fresh = async () => {
        const current = await lookup();
        if (current.endpoint !== session.endpoint || current.account.did !== session.account.did)
          throw new PhotosError('grain_sign_in');
        return { endpoint: current.endpoint, token: current.access };
      };
      if (prior?.endpoint === config.endpoint && prior.actor === session.account.did && (!group.did || prior.group === group.did)) {
        if (prior.uri) return { state: 'shared', url: null };
        if (!prior.rejected) return reconcile(fresh, prior);
        if (input.checkOnly) return rejected;
      } else if (prior) return uncertain;
      if (input.checkOnly) return { state: 'not_sent' };
      const { source, to } = await step('membership_check', 'grain_group', async () => {
        const source = await profile(config, signal, operationId);
        return { source, to: await target(await fresh(), group, session.account.did, source.service, signal, operationId) };
      });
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
          return upload(await fresh(), photo, signal, status => { if (status) facts.status = status; });
        }, i + 1));
      }
      const receipt = {
        key, endpoint: config.endpoint, actor: session.account.did, group: to,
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
            result = await call(await fresh(), 'apply_writes',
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
      return reconcile(fresh, receipt, source);
    } catch (error) {
      const safe = failure(error, fallback);
      return { state: 'failed', message: safe.message };
    }
  };
}
