import type { useRpc } from '@get-bb/plugin-sdk/app';
import type { Asset, PhotoVersion, rpcContract } from './contract.ts';

export type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
export type PhotoRef = { library: string; asset: Asset };
export const photoIdentity = (photo: PhotoRef) => JSON.stringify([photo.library, photo.asset.id]);
export type ThumbnailVersion = 'thumb' | 'medium' | 'large';
export type ThumbnailRequest = PhotoRef & { key: string; version: ThumbnailVersion; cacheSource?: string };

export class JournalError extends Error {}
export function unwrap<T>(reply: ({ ok: true } & T) | { ok: false; error: string }): T {
  if (!reply.ok) throw new JournalError(reply.error);
  return reply;
}

export function gridThumbnail(photo: PhotoRef, pixels: number, preferThumb = false): ThumbnailRequest | null {
  const { thumb, medium, large } = photo.asset.versions;
  if (preferThumb) return thumb ? thumbnailRequest(photo, 'thumb') : null;
  // Apple's medium and large video resources contain the movie. A grid tile
  // only needs its poster. Photo libraries may expose JPEG Large without Medium.
  const larger = photo.asset.kind === 'video' ? null : medium ? 'medium' : large ? 'large' : null;
  // For square crops the shorter edge is the useful resolution. Unknown
  // dimensions favor the thumb; never fall back to downloading an original.
  const thumbEdge = Math.min(thumb?.width ?? Infinity, thumb?.height ?? Infinity);
  const version = thumb && (thumbEdge >= pixels || !larger) ? 'thumb' : larger;
  if (!version) return null;
  return thumbnailRequest(photo, version);
}

function thumbnailRequest(photo: PhotoRef, version: ThumbnailVersion): ThumbnailRequest {
  const { width, height, bytes, type } = photo.asset.versions[version]!;
  const key = JSON.stringify([photo.library, photo.asset.id, version, width, height, bytes, type]);
  return { ...photo, key, version };
}

export function denseThumbnail(source: ThumbnailRequest): ThumbnailRequest {
  return { ...source, key: `${source.key}:grid-64`, cacheSource: source.key };
}

export function ticketBatches(requests: ThumbnailRequest[]) {
  const groups = new Map<ThumbnailVersion, ThumbnailRequest[]>();
  for (const request of requests) {
    const group = groups.get(request.version);
    if (group) group.push(request);
    else groups.set(request.version, [request]);
  }
  return Array.from(groups.values()).flatMap(group =>
    Array.from({ length: Math.ceil(group.length / 200) }, (_, part) => group.slice(part * 200, (part + 1) * 200)));
}

export async function fetchPhotoVersion(ticket: string, signal?: AbortSignal, priority: RequestPriority = 'high') {
  const response = await fetch(`/api/v1/plugins/icloud/http/photo-version?ticket=${encodeURIComponent(ticket)}`, {
    credentials: 'same-origin', referrerPolicy: 'no-referrer', signal, priority,
  });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) {
    await response.body?.cancel().catch(() => {});
    throw new JournalError('iCloud could not send this preview.');
  }
  return response.blob();
}

const STORE = 'apple-versions';
const CACHE_INFO = 'cache-info';
const CACHE_BYTES = 256 * 1024 * 1024;
type StoredThumbnail = { blob: Blob; savedAt: number };
let database: Promise<IDBDatabase> | undefined;
function thumbnails() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('pa-photos-journal', 2);
    request.onupgradeneeded = () => {
      if (request.result.objectStoreNames.contains('thumbnails')) request.result.deleteObjectStore('thumbnails');
      request.result.createObjectStore(STORE).createIndex('savedAt', 'savedAt');
      request.result.createObjectStore(CACHE_INFO);
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => { request.result.close(); database = undefined; };
      resolve(request.result);
    };
    request.onerror = () => { database = undefined; reject(request.error); };
    request.onblocked = () => { database = undefined; reject(new Error('thumbnail cache blocked')); };
  });
  return database;
}

async function readCache(keys: string[]) {
  try {
    const db = await thumbnails();
    const store = db.transaction(STORE, 'readonly').objectStore(STORE);
    return await Promise.all(keys.map(key => new Promise<Blob | undefined>((resolve, reject) => {
      const request = store.get(key);
      request.onsuccess = () => resolve((request.result as StoredThumbnail | undefined)?.blob);
      request.onerror = () => reject(request.error);
    })));
  } catch { return keys.map(() => undefined); }
}

/** Reuse a cached rendition when the viewer already has its exact version. */
export async function viewerImage(rpc: Rpc, photo: PhotoRef, version: ThumbnailVersion, signal: AbortSignal) {
  const { key } = thumbnailRequest(photo, version);
  const [cached] = await readCache([key]);
  signal.throwIfAborted();
  if (cached) return cached;
  const { library, asset } = photo;
  const reply = unwrap(await rpc.call('photoVersionTickets', { library, ids: [asset.id], version }));
  signal.throwIfAborted();
  const ticket = Object.hasOwn(reply.tickets, asset.id) ? reply.tickets[asset.id] : null;
  return ticket ? fetchPhotoVersion(ticket, signal) : null;
}

async function writeCache(key: string, blob: Blob) {
  try {
    if (blob.size > CACHE_BYTES) return;
    const db = await thumbnails();
    const transaction = db.transaction([STORE, CACHE_INFO], 'readwrite');
    const store = transaction.objectStore(STORE);
    const info = transaction.objectStore(CACHE_INFO);
    // Update usage and evict the oldest writes in the same transaction, so
    // two Journal tabs share the same limit. A cache failure never blocks paint.
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      const older = store.get(key);
      const usage = info.get('bytes');
      usage.onsuccess = () => {
        const replaced = (older.result as StoredThumbnail | undefined)?.blob.size ?? 0;
        let bytes = (usage.result ?? 0) + blob.size - replaced;
        store.put({ blob, savedAt: Date.now() } satisfies StoredThumbnail, key);
        if (bytes <= CACHE_BYTES) { info.put(bytes, 'bytes'); return; }
        const cursor = store.index('savedAt').openCursor();
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (bytes <= CACHE_BYTES || !row) { info.put(bytes, 'bytes'); return; }
          if (row.primaryKey !== key) {
            bytes -= (row.value as StoredThumbnail).blob.size;
            row.delete();
          }
          row.continue();
        };
      };
    });
  } catch { /* optional browser cache */ }
}

type Thumbnail = { blob: Blob; url: string; cached: boolean };
const PREVIEW_RETRY_DELAY = 5000;
const RECENT_THUMBNAILS = 960;
const RECENT_BYTES = 48 * 1024 * 1024;
const THUMBNAIL_BATCH = 48;
type ImageDependencies = {
  read(keys: string[]): Promise<(Blob | undefined)[]>;
  write(key: string, blob: Blob): Promise<void>;
  tickets(requests: ThumbnailRequest[]): Promise<Record<string, string | null>>;
  download(ticket: string, signal: AbortSignal, priority: RequestPriority): Promise<Blob>;
};

export function thumbnailQueue(rpc: Rpc) {
  return new ThumbnailQueue({
    read: readCache, write: writeCache, download: fetchPhotoVersion,
    async tickets(requests) {
      const { library, version } = requests[0];
      return unwrap(await rpc.call('photoVersionTickets', { library, version, ids: requests.map(item => item.asset.id) })).tickets;
    },
  });
}

/** One pool per grid. Mounted tiles listen only for changes to their own rendition. */
export class ThumbnailQueue {
  private visible = new Map<string, ThumbnailRequest>();
  private ahead = new Map<string, ThumbnailRequest>();
  private results = new Map<string, Thumbnail>();
  private failures = new Map<string, number>();
  private listeners = new Map<string, Set<() => void>>();
  private readyListeners = new Set<() => void>();
  private paintTasks = new Set<() => void>();
  private paintFrame = 0;
  private active = new Map<string, AbortController>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private disposed = false;

  private readonly images: ImageDependencies;
  constructor(images: ImageDependencies) {
    this.images = images;
  }

  get(key: string) { return this.results.get(key); }

  subscribe(key: string, listener: () => void) {
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(key);
    };
  }

  subscribeReady(listener: () => void) {
    this.readyListeners.add(listener);
    return () => { this.readyListeners.delete(listener); };
  }

  /** Spread a burst of completed decodes over paints at dense levels. */
  paintSoon(paint: () => void) {
    if (this.disposed) return;
    this.paintTasks.add(paint);
    if (!this.paintFrame) this.paintFrame = requestAnimationFrame(this.flushPaint);
    return () => this.paintTasks.delete(paint);
  }

  private flushPaint = () => {
    let budget = 6;
    for (const paint of this.paintTasks) {
      this.paintTasks.delete(paint);
      paint();
      if (!--budget) break;
    }
    this.paintFrame = this.paintTasks.size ? requestAnimationFrame(this.flushPaint) : 0;
  };

  setTargets(visible: ThumbnailRequest[], ahead: ThumbnailRequest[]) {
    this.visible = new Map(visible.map(item => [item.key, item]));
    this.ahead = new Map(ahead.filter(item => !this.visible.has(item.key)).map(item => [item.key, item]));
    for (const [key, controller] of this.active) if (!this.wanted(key)) controller.abort();
    // Retain recent object URLs for reverse zoom/scroll. Mounted image
    // elements keep their decoded pixels under the browser's memory budget.
    let spare = 0;
    let bytes = 0;
    for (const [key, image] of [...this.results].reverse()) {
      if (this.wanted(key) || this.listeners.has(key)) continue;
      bytes += image.blob.size;
      if (++spare > RECENT_THUMBNAILS || bytes > RECENT_BYTES) this.drop(key);
    }
    this.start();
  }

  imageLoaded(key: string, url: string, cacheBlob?: Blob) {
    const image = this.results.get(key);
    if (image?.url !== url) return;
    this.failures.delete(key);
    this.results.delete(key);
    this.results.set(key, image);
    if (!image.cached) {
      image.cached = true;
      void this.images.write(key, cacheBlob ?? image.blob);
    }
  }

  imageFailed(key: string, url: string) {
    if (this.results.get(key)?.url !== url) return;
    this.drop(key);
    this.markFailed(key);
    this.start();
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.retryTimer);
    for (const controller of this.active.values()) controller.abort();
    for (const key of this.results.keys()) this.drop(key);
    this.failures.clear();
    this.listeners.clear();
    this.readyListeners.clear();
    this.paintTasks.clear();
    if (this.paintFrame) cancelAnimationFrame(this.paintFrame);
  }

  private wanted(key: string) { return !this.disposed && (this.visible.has(key) || this.ahead.has(key)); }

  private drop(key: string) {
    const value = this.results.get(key);
    if (value) URL.revokeObjectURL(value.url);
    this.results.delete(key);
  }

  private finish(key: string, blob: Blob, cached: boolean) {
    if (!this.wanted(key)) return;
    this.results.set(key, { blob, url: URL.createObjectURL(blob), cached });
    for (const listener of this.listeners.get(key) ?? []) listener();
    for (const listener of this.readyListeners) listener();
  }

  private markFailed(key: string, retryable = true) {
    this.failures.set(key, retryable && !this.failures.has(key) ? Date.now() + PREVIEW_RETRY_DELAY : Infinity);
  }

  private start() {
    clearTimeout(this.retryTimer);
    if (this.running || this.disposed) return;
    void this.pump();
  }

  private async pump() {
    this.running = true;
    try {
      while (!this.disposed) {
        const now = Date.now();
        const urgent = [...this.visible.values()].filter(({ key }) =>
          !this.results.has(key) && (this.failures.get(key) ?? 0) <= now);
        const requests = (urgent.length ? urgent : [...this.ahead.values()].filter(({ key }) =>
          !this.results.has(key) && !this.failures.has(key))).slice(0, THUMBNAIL_BATCH);
        if (!requests.length) {
          const retryAt = Math.min(...[...this.visible.keys()].map(key =>
            this.results.has(key) ? Infinity : this.failures.get(key) ?? Infinity));
          if (Number.isFinite(retryAt)) this.retryTimer = setTimeout(() => this.start(), retryAt - now);
          return;
        }
        // A failed decode may have come from disk. Retries request fresh bytes.
        const firstAttempts = requests.filter(({ key }) => !this.failures.has(key));
        const keys = [...new Set(firstAttempts.flatMap(({ key, cacheSource }) => cacheSource ? [key, cacheSource] : [key]))];
        const cached = keys.length ? await this.images.read(keys) : [];
        const stored = new Map(keys.map((key, index) => [key, cached[index]]));
        for (const { key, cacheSource } of firstAttempts) {
          const exact = stored.get(key);
          const source = cacheSource && (this.results.get(cacheSource)?.blob ?? stored.get(cacheSource));
          if (exact) this.finish(key, exact, true);
          else if (source) this.finish(key, source, false);
        }
        const missing = requests.filter(({ key }) => !this.results.has(key) && this.wanted(key));
        for (const batch of ticketBatches(missing)) {
          const wanted = batch.filter(item => this.wanted(item.key));
          if (!wanted.length) continue;
          let tickets: Record<string, string | null> = {};
          try { tickets = await this.images.tickets(wanted); } catch { /* show a retryable placeholder */ }
          let next = 0;
          const worker = async () => {
            while (next < wanted.length) {
              const { key, asset } = wanted[next++];
              if (!this.wanted(key) || (this.failures.has(key) && !this.visible.has(key))) continue;
              const ticket = Object.hasOwn(tickets, asset.id) ? tickets[asset.id] : undefined;
              if (!ticket) { this.markFailed(key, ticket !== null); continue; }
              const controller = new AbortController();
              this.active.set(key, controller);
              try {
                const blob = await this.images.download(ticket, controller.signal, this.visible.has(key) ? 'high' : 'low');
                if (controller.signal.aborted) continue;
                this.finish(key, blob, false);
              } catch {
                if (!controller.signal.aborted) this.markFailed(key);
              } finally { this.active.delete(key); }
            }
          };
          await Promise.all(Array.from({ length: Math.min(6, wanted.length) }, worker));
        }
      }
    } finally { this.running = false; }
  }
}

export const GRAIN_RENDITION = { maxEdge: 2000, maxBytes: 1_000_000 };

export async function fitJpeg(
  width: number, height: number,
  enc: (width: number, height: number, quality: number) => Promise<Blob>,
) {
  let scale = Math.min(1, GRAIN_RENDITION.maxEdge / Math.max(width, height));
  for (;;) {
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    for (const quality of [0.9, 0.78, 0.65, 0.52]) {
      const blob = await enc(w, h, quality);
      if (blob.size <= GRAIN_RENDITION.maxBytes) return { blob, width: w, height: h };
    }
    if (w === 1 && h === 1) throw new JournalError('This photo could not be made small enough.');
    scale *= 0.75;
  }
}

/** Posting can use this once connected. Source bytes are Apple's JPEG preview. */
export async function photoRendition(rpc: Rpc, { library, asset }: PhotoRef, signal?: AbortSignal) {
  let ticket: string | null = null;
  for (const version of ['large', 'medium'] satisfies PhotoVersion[]) {
    if (!asset.versions[version]) continue;
    signal?.throwIfAborted();
    const reply = unwrap(await rpc.call('photoVersionTickets', { library, ids: [asset.id], version }));
    ticket = Object.hasOwn(reply.tickets, asset.id) ? reply.tickets[asset.id] : null;
    if (ticket) break;
  }
  if (!ticket) throw new JournalError('This photo has no JPEG preview.');
  const blob = await fetchPhotoVersion(ticket, signal);
  if (blob.type !== 'image/jpeg') throw new JournalError('This photo has no JPEG preview.');
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(1, 1);
    return await fitJpeg(bitmap.width, bitmap.height, (width, height, quality) => {
      signal?.throwIfAborted();
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0, width, height);
      } else if (width === 1 && height === 1) {
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0, width, height);
      }
      return canvas.convertToBlob({ type: 'image/jpeg', quality });
    });
  } finally { bitmap.close(); }
}
