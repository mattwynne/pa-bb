import { setImmediate as turn } from 'node:timers/promises';
import { category, CloudError } from '../core/ports.ts';
import type { Diagnose } from '../core/ports.ts';
import type { PhotoVersion } from '../core/photos-contract.ts';
import { allPhotos, isPhotoLibrary, pageSize, photoFailureCategory, tokenExpired } from './cloudkit-photos.ts';
import type { Album, CloudKitPhotos, PhotoOrder, PhotoZone } from './cloudkit-photos.ts';
import { appOrigin, materialize, projectRecords } from './icloud-photo-records.ts';
import type { AssetRecord, MasterRecord, ObjectValue } from './icloud-photo-records.ts';
import type { PhotoIndex } from './photo-index.ts';
import type { PhotoVersions } from './photo-versions.ts';

type Page = { library: string; album: string | null; order: PhotoOrder; savedFrom?: string; offset: number; limit: number };
type BoundLibrary = { scope: string; zone: PhotoZone; signal: AbortSignal };
type IndexedAsset = ReturnType<typeof materialize>;
type CachedAsset = { value: IndexedAsset; asset: AssetRecord; master: MasterRecord | null; expires: number };
type RefreshEntry = { snapshot: string; expires: number } & ({ state: 'deleted' | 'incomplete' } | { state: 'ready'; value: IndexedAsset; master: string; assetRecord: AssetRecord; masterRecord: MasterRecord });
type Catalog<T> = { value: Promise<T>; expires: number };
const retryDelay = 45_000;
const maxRetryDelay = 15 * 60_000;
const refreshInterval = 60_000;
const catalogTtl = 5 * 60_000;
// Descending library queries clamp an oversized startRank to the newest asset.
const newestRank = 2 ** 31 - 1;
const maxStalledPages = 8;
const reconnect = 'Reconnect Apple in iCloud settings';
const indexError = 'Could not update the iCloud Photos index. Try again shortly.';
const libraryKind = (id: string) => id === 'PrimarySync' ? 'personal' as const : 'shared' as const;
const binding = (account: string, library: string) => JSON.stringify([account, library]);
const albumKey = (scope: string, id: string) => JSON.stringify([scope, id]);

export class PhotoAlbumReadFailure extends Error {
  constructor(readonly stage: 'catalog' | 'count' | 'page' | 'records', cause: unknown) {
    super('Could not read photo album', { cause });
  }
}

export class PhotoPrimitives {
  private lifetime = new AbortController();
  private catalog: Catalog<Map<string, PhotoZone>> | null = null;
  private albumLists = new Map<string, Catalog<Album[]>>();
  private albumCounts = new Map<string, { total: number; expires: number }>();
  private albumAssets = new Map<string, Map<string, CachedAsset>>();
  private refreshed = new Map<string, RefreshEntry>();
  private deletedMasters = new Map<string, { snapshot: string; expires: number }>();
  private pendingRefreshSlots = 0;
  private pendingMasterSlots = 0;
  private originRequested = false;
  private jobs = new Map<string, Promise<void>>();
  private running = new Set<Promise<void>>();
  private failures = new Map<string, { reason: string; retry: number; delay: number }>();
  private lastBindingFailure: string | null = null;

  constructor(private readonly cloud: CloudKitPhotos, private readonly index: PhotoIndex, readonly versions: PhotoVersions,
    private readonly diagnose: Diagnose, private readonly allowed: () => boolean, private readonly now = Date.now) {}

  get active() { return this.running.size > 0; }

  async cancel(accountChanged = false) {
    this.originRequested = false;
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.versions.invalidate();
    if (accountChanged) {
      this.cloud.invalidate();
      this.failures.clear();
      this.lastBindingFailure = null;
    }
    this.catalog = null;
    this.albumLists.clear();
    this.albumCounts.clear();
    this.albumAssets.clear();
    this.refreshed.clear();
    this.deletedMasters.clear();
    await Promise.all(this.running);
  }

  private permission(request?: AbortSignal) {
    if (!this.allowed()) throw new CloudError('busy');
    return request ? AbortSignal.any([this.lifetime.signal, request]) : this.lifetime.signal;
  }

  private libraryId(id: string) {
    if (!isPhotoLibrary(id)) throw new CloudError('invalid_selection');
  }

  private zones() {
    const signal = this.permission();
    if (this.catalog && this.catalog.expires > this.now()) return this.catalog.value;
    const value = this.cloud.libraries(signal).catch(error => {
      if (this.catalog?.value === value) this.catalog = null;
      throw error;
    });
    this.catalog = { value, expires: this.now() + catalogTtl };
    return value;
  }

  async libraries(request?: AbortSignal) {
    const signal = this.permission(request);
    const zones = await this.zones();
    signal.throwIfAborted();
    return { libraries: [...zones.keys()].map(id => ({ id,
      name: libraryKind(id) === 'personal' ? 'Personal Library' : 'Shared Library', kind: libraryKind(id),
    })) };
  }

  private async scoped(id: string, request?: AbortSignal) {
    this.libraryId(id);
    const signal = this.permission(request);
    const account = await this.cloud.binding();
    signal.throwIfAborted();
    return { scope: binding(account, id), signal };
  }

  private async zoned(id: string, request?: AbortSignal): Promise<BoundLibrary> {
    const { scope, signal } = await this.scoped(id, request);
    const zone = (await this.zones()).get(id);
    signal.throwIfAborted();
    if (!zone) throw new CloudError('invalid_selection');
    return { scope, zone, signal };
  }

  async status(id: string, force = false) {
    this.libraryId(id);
    const signal = this.permission();
    let scope: string;
    try { scope = (await this.scoped(id)).scope; this.lastBindingFailure = null; }
    catch (error) {
      signal.throwIfAborted();
      const failure = category(error);
      if (this.lastBindingFailure !== failure) this.diagnose('photo_index_session', failure);
      this.lastBindingFailure = failure;
      return { state: 'error' as const, indexed: 0, total: null, updatedAt: null, error: failure === 'authentication' ? reconnect : indexError };
    }

    const current = this.index.state(scope);
    const indexed = this.index.indexed(scope, current);
    const total = current?.updated ? indexed : current?.total == null ? null : Math.max(current.total, indexed);
    const fail = this.failures.get(scope);
    const needsAuth = this.cloud.authFailed || fail?.reason === 'authentication';
    const interval = current?.token ? refreshInterval : catalogTtl;
    const due = !current?.updated || this.now() - Date.parse(current.updated) >= interval;
    if (!needsAuth && (due || force) && (!fail || fail.retry <= this.now()) && !this.jobs.has(scope) && this.jobs.size < 4) {
      const task = this.refresh(id, scope, signal).then(() => { this.failures.delete(scope); }).catch(error => {
        if (signal.aborted || !this.allowed()) return;
        const reason = photoFailureCategory(error);
        if (fail?.reason !== reason) this.diagnose('photo_index_refresh', reason);
        const delay = fail ? Math.min(fail.delay * 2, maxRetryDelay) : retryDelay;
        this.failures.set(scope, { reason, delay, retry: this.now() + delay });
        if (this.failures.size > 32) this.failures.delete(this.failures.keys().next().value!);
      }).finally(() => {
        this.running.delete(task);
        if (this.jobs.get(scope) === task) this.jobs.delete(scope);
      });
      this.jobs.set(scope, task);
      this.running.add(task);
    }
    const state = current?.updated ? 'ready' : needsAuth ? 'error' : this.jobs.has(scope) ? 'indexing' : fail ? 'error' : 'empty';
    return { savedFromSupported: id === 'PrimarySync', state: state as 'empty' | 'indexing' | 'ready' | 'error', indexed, total, updatedAt: current?.updated ?? null,
      error: needsAuth ? reconnect : state === 'error' ? indexError : null,
    };
  }

  private async refresh(library: string, scope: string, signal: AbortSignal) {
    const zone = (await this.zones()).get(library);
    signal.throwIfAborted();
    if (!zone) throw new CloudError('invalid_selection');
    let published = this.index.state(scope);
    const replacement = JSON.stringify([scope, 'replacement']);
    let target = published?.updated && this.index.state(replacement) ? replacement : scope;
    let state = this.index.state(target);
    for (let attempt = 0; ; attempt++) {
      try {
        // Checkpoints from the old rank walker must restart with the new fixed query.
        if (!state || (library === 'PrimarySync' && this.originRequested && !state.projection) || (state.rank === null ? !state.token : state.rank !== newestRank)) {
          if (published?.updated) target = replacement;
          const total = await this.cloud.count(zone, signal);
          signal.throwIfAborted();
          state = this.index.begin(target, total, newestRank);
        }
        const seen = new Set(state.continuation ? [state.continuation] : []);
        let indexed = this.index.indexed(target, state), stalled = 0;
        while (state.rank !== null) {
          if (!this.allowed()) return;
          const page = await this.cloud.page(zone, state.rank, 'newest', pageSize, signal, allPhotos, state.continuation);
          signal.throwIfAborted();
          if (page.marker && seen.has(page.marker)) throw new CloudError('source_changed');
          // The wire limit counts records. Several assets can share a master.
          // Checkpoint the cursor with the rows and retain the first page's sync token.
          state = this.index.apply(target, state, this.project(scope, page.records), {
            rank: page.marker ? state.rank : null, token: state.continuation ? state.token : page.token,
            continuation: page.marker,
          });
          if (page.marker) {
            seen.add(page.marker);
            const nextIndexed = this.index.indexed(target, state);
            stalled = nextIndexed > indexed ? 0 : stalled + 1;
            indexed = nextIndexed;
            if (stalled >= maxStalledPages) throw new CloudError('source_changed');
          }
        }

        const rebuilding = !state.updated;
        if (state.token) {
          const cursors = new Set([state.token]);
          for (;;) {
            if (!this.allowed()) return;
            const since = state.token!;
            const delta = await this.cloud.changes(zone, since, signal);
            signal.throwIfAborted();
            if (cursors.has(delta.token) && (delta.more || delta.token !== since)) throw new CloudError('source_changed');
            cursors.add(delta.token);
            const projection = this.project(scope, delta.records, target);
            const present = new Set(projection.masters.map(master => master.id));
            const missing = [...new Set(projection.assets.map(asset => asset.master))]
              .filter(master => !present.has(master) && !this.index.hasMaster(target, master));
            if (missing.length) {
              const records = await this.cloud.lookup(zone, missing, signal);
              signal.throwIfAborted();
              projection.masters.push(...this.project(scope, records).masters);
            }
            state = this.index.apply(target, state, projection, { rank: null, token: delta.token, continuation: null });
            if (target === scope) {
              published = state;
              this.versions.forget(scope, [...projection.deletedAssets, ...projection.deletedUnknown], [...projection.deletedMasters, ...projection.deletedUnknown]);
              if (delta.records.length) this.albumAssets.delete(scope);
              if (delta.records.some(row => row.recordType === 'CPLAlbum' || row.recordType === 'CPLContainerRelation' || row.deleted)) {
                this.albumLists.delete(scope);
                this.albumCounts.clear();
              }
            }
            if (!delta.more) break;
          }
        }
        if (library === 'PrimarySync' && this.originRequested) {
          // Use the same scoped job and checkpoint fence as the scanner. Successful
          // exact reads persist even if the job stops before the next batch.
          let after = '';
          for (;;) {
            const batch = this.index.unchecked(target, state.generation, after);
            if (!batch.length) break;
            after = batch[batch.length - 1].id;
            const records = await this.cloud.lookup(zone, batch.map(row => row.id), signal);
            signal.throwIfAborted();
            const masters = records.filter(row => !row.deleted);
            if (masters.some(row => row.recordType !== 'CPLMaster')) throw new CloudError('provider_rejected');
            const projection = this.project(scope, masters, target);
            const byId = new Map(records.map(row => [row.recordName, row]));
            for (const master of projection.masters) {
              master.origin = appOrigin(byId.get(master.id)!);
              delete master.recheckOrigin;
            }
            state = this.index.apply(target, state, projection, state);
            await turn();
          }
        }
        const updated = new Date(this.now()).toISOString();
        if (target === replacement && published?.updated) {
          this.index.publishReplacement(scope, replacement, published, state, updated);
          this.albumAssets.delete(scope);
          this.albumLists.delete(scope);
          this.albumCounts.clear();
        } else this.index.finish(scope, state, updated, this.index.indexed(scope, state));
        if (rebuilding && state.generation > 1) {
          while (!signal.aborted && this.allowed() && this.index.prune(scope, state.generation)) await turn();
          let after: string | null = '';
          while (after !== null && !signal.aborted && this.allowed()) {
            after = this.index.pruneMasters(scope, after);
            if (after !== null) await turn();
          }
        }
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (attempt >= 1 || (category(error) !== 'source_changed' && !tokenExpired(error))) throw error;
        state = undefined;
      }
    }
  }

  private project(scope: string, records: ObjectValue[], deltaScope?: string) {
    return projectRecords(records, (record, key, url) => this.versions.remember(scope, record, key, url),
      deltaScope ? id => this.index.assetRecord(deltaScope, id) : undefined,
      deltaScope ? id => this.index.masterRecord(deltaScope, id) : undefined);
  }

  private async getAlbums({ scope, zone, signal }: BoundLibrary) {
    let catalog = this.albumLists.get(scope);
    if (!catalog || catalog.expires <= this.now()) {
      const value = this.cloud.albums(zone, this.permission()).catch(error => {
        if (this.albumLists.get(scope)?.value === value) this.albumLists.delete(scope);
        throw error;
      });
      catalog = { value, expires: this.now() + catalogTtl };
      this.albumLists.set(scope, catalog);
    }
    const value = await catalog.value;
    signal.throwIfAborted();
    return value;
  }

  async albums(id: string, request?: AbortSignal) {
    const bound = await this.zoned(id, request);
    const rows = await this.getAlbums(bound);
    return { albums: rows.map(({ collection, ...row }) => ({ ...row, count: collection === allPhotos
      ? this.index.state(bound.scope)?.total ?? null
      : this.albumCounts.get(albumKey(bound.scope, row.id))?.total ?? null })) };
  }

  async savedFrom(library: string, offset: number, limit: number, request?: AbortSignal) {
    if (library !== 'PrimarySync') throw new CloudError('invalid_selection');
    const first = !this.originRequested;
    this.originRequested = true;
    const status = await this.status(library, first);
    if (status.error && !status.updatedAt) throw new CloudError('unavailable');
    const { scope } = await this.indexScope(library, request);
    const result = this.index.origins(scope, offset, limit);
    // An exact lookup may omit an inaccessible master. Keep these items
    // unresolved and let the next refresh retry after the normal interval.
    const stalled = result.pending > 0 && !!status.updatedAt && !this.jobs.has(scope);
    return { ...result, failed: stalled || this.failures.has(scope) };
  }

  private checkFilter(input: Pick<Page, 'library' | 'album' | 'savedFrom'>) {
    if (input.savedFrom && (input.library !== 'PrimarySync' || (input.album !== null && input.album !== 'smart:all'))) {
      throw new CloudError('invalid_selection');
    }
  }

  async assets(input: Page, request?: AbortSignal) {
    this.checkFilter(input);
    if (input.album === null || input.album === 'smart:all') {
      const { scope } = await this.indexScope(input.library, request);
      return this.index.page(scope, input.order, input.offset, input.limit, input.savedFrom);
    }
    let stage: PhotoAlbumReadFailure['stage'] = 'catalog';
    try {
      const { scope, signal, zone } = await this.zoned(input.library, request);
      const album = (await this.getAlbums({ scope, signal, zone })).find(row => row.id === input.album);
      if (!album?.collection) throw new CloudError('invalid_selection');
      stage = 'count';
      const key = albumKey(scope, album.id);
      const cached = this.albumCounts.get(key);
      const total = cached && cached.expires > this.now() ? cached.total : await this.cloud.count(zone, signal, album.collection);
      if (!cached || cached.expires <= this.now()) this.albumCounts.set(key, { total, expires: this.now() + refreshInterval });
      if (this.albumCounts.size > 2_000) this.albumCounts.delete(this.albumCounts.keys().next().value!);
      const remaining = Math.min(input.limit, Math.max(0, total - input.offset));
      const assets = [];
      for (let step = 0; step < remaining; step += pageSize) {
        const offset = input.offset + step;
        const rank = input.order === 'newest' ? total - 1 - offset : offset;
        stage = 'page';
        const page = await this.cloud.page(zone, rank, input.order, Math.min(pageSize, remaining - step), signal, album.collection);
        signal.throwIfAborted();
        stage = 'records';
        const projection = this.project(scope, page.records);
        assets.push(...this.cacheAssets(scope, projection.assets, projection.masters).map(entry => entry.value.value));
      }
      const direction = input.order === 'oldest' ? 1 : -1;
      assets.sort((a, b) => direction * ((a.created ?? '').localeCompare(b.created ?? '') || a.id.localeCompare(b.id)));
      return { total, assets };
    } catch (error) {
      if (request?.aborted) throw error;
      throw new PhotoAlbumReadFailure(stage, error);
    }
  }

  async months(input: Pick<Page, 'library' | 'album' | 'order' | 'savedFrom'>, request?: AbortSignal) {
    this.checkFilter(input);
    const { scope } = await this.indexScope(input.library, request);
    return { months: input.album === null || input.album === 'smart:all' ? this.index.months(scope, input.order, input.savedFrom) : [] };
  }

  private indexScope(library: string, request?: AbortSignal) {
    return library === 'PrimarySync' ? this.scoped(library, request) : this.zoned(library, request);
  }

  private cacheAssets(scope: string, assets: AssetRecord[], masters: MasterRecord[]) {
    const byId = new Map(masters.map(master => [master.id, master]));
    const cache = this.albumAssets.get(scope) ?? new Map<string, CachedAsset>();
    this.albumAssets.set(scope, cache);
    return assets.map(asset => {
      const master = byId.get(asset.master) ?? null;
      const entry = { asset, master, value: materialize(asset, master), expires: this.now() + refreshInterval };
      cache.delete(asset.id);
      cache.set(asset.id, entry);
      if (cache.size > 2_000) cache.delete(cache.keys().next().value!);
      return entry;
    });
  }

  async tickets(library: string, ids: string[], version: PhotoVersion, request?: AbortSignal, refreshMissingPreviews = false) {
    const { scope, zone, signal } = await this.zoned(library, request);
    const assets = new Map<string, { value: IndexedAsset; master: string }>();
    const cache = this.albumAssets.get(scope);
    for (const id of new Set(ids)) {
      const indexed = this.index.get(scope, id);
      const master = indexed ? this.index.masterFor(scope, id) : null;
      if (indexed && master) { assets.set(id, { value: indexed, master }); continue; }
      const cached = cache?.get(id);
      if (cached && cached.expires > this.now()) assets.set(id, { value: cached.value, master: cached.asset.master });
    }
    // Tie the short-lived overlay to both the index checkpoint and its records.
    // A deletion, replacement generation, or delta invalidates it before reuse.
    const snapshot = (id: string) => JSON.stringify([this.index.state(scope), this.index.assetRecord(scope, id),
      this.index.masterRecord(scope, this.index.masterFor(scope, id) ?? '')]);
    const key = (id: string) => JSON.stringify([scope, id]);
    if (refreshMissingPreviews) {
      const masterKey = (id: string) => JSON.stringify([scope, id]);
      const masterSnapshot = (id: string) => JSON.stringify([this.index.state(scope), this.index.masterRecord(scope, id)]);
      const masterFence = (id: string) => this.deletedMasters.get(masterKey(id));
      const savedEntries = new Map<string, RefreshEntry>();
      const recheck = new Set<string>();
      for (const id of new Set(ids)) {
        const saved = this.refreshed.get(key(id));
        if (saved && (saved.state !== 'ready' || (saved.snapshot === snapshot(id) && saved.expires > this.now()))) {
          if (saved.state !== 'ready' && (saved.expires <= this.now() || saved.snapshot !== snapshot(id))) recheck.add(id);
          savedEntries.set(id, saved);
          if (saved.state === 'ready') assets.set(id, saved);
          else assets.delete(id);
        } else this.refreshed.delete(key(id));
      }
      for (const id of new Set(ids)) {
        const master = assets.get(id)?.master ?? this.index.masterFor(scope, id) ?? cache?.get(id)?.asset.master;
        const fence = master && masterFence(master);
        if (fence) { if (fence.expires <= this.now() || fence.snapshot !== masterSnapshot(master!)) recheck.add(id); else assets.delete(id); }
      }
      const selected = [...new Set(ids)].filter(id => {
        const saved = savedEntries.get(id);
        const master = assets.get(id)?.master ?? this.index.masterFor(scope, id) ?? cache?.get(id)?.asset.master;
        if (master && masterFence(master) && !recheck.has(id)) return false;
        if (recheck.has(id)) return true;
        if (saved) return false;
        if (!assets.has(id)) return true;
        return (version === 'large' || version === 'medium') && !assets.get(id)!.value.versions[version];
      });
      if (selected.length) {
        // Reserve space before provider reads can discover evidence that must
        // not be discarded. An absent, uncached asset will be looked up again.
        for (const [entryKey, entry] of this.refreshed) {
          if (entry.state === 'ready') continue;
          const [entryScope, entryId] = JSON.parse(entryKey) as [string, string];
          if (entryScope === scope && selected.includes(entryId)) continue;
          if (this.index.state(entryScope)?.updated && !this.index.get(entryScope, entryId) && !this.albumAssets.get(entryScope)?.has(entryId)) this.refreshed.delete(entryKey);
        }
        const needed = selected.filter(id => !this.refreshed.has(key(id))).length;
        while (this.refreshed.size + this.pendingRefreshSlots + needed > 2_000) {
          const ready = [...this.refreshed].find(([, entry]) => entry.state === 'ready');
          if (!ready) throw new CloudError('capacity');
          this.refreshed.delete(ready[0]);
        }
        this.pendingRefreshSlots += needed;
        let masterNeeded = 0;
        try {
          const before = new Map(selected.map(id => [id, snapshot(id)]));
          const masterFences = new Map(this.deletedMasters);
          const priorAsset = (id: string) => { const saved = savedEntries.get(id); return saved?.state === 'ready' ? saved.assetRecord : this.index.assetRecord(scope, id) ?? cache?.get(id)?.asset ?? null; };
          const priorMaster = (id: string) => {
            for (const entry of savedEntries.values()) if (entry.state === 'ready' && entry.master === id) return entry.masterRecord;
            return this.index.masterRecord(scope, id) ?? [...(cache?.values() ?? [])].find(entry => entry.master?.id === id)?.master ?? null;
          };
          const remember = (record: string, field: string, url: unknown) => this.versions.remember(scope, record, field, url);
          const rows = await this.cloud.lookup(zone, selected, signal);
          signal.throwIfAborted();
          const projected = projectRecords(rows, undefined, priorAsset, priorMaster);
          const masterIds = [...new Set(projected.assets.map(row => row.master))];
          masterNeeded = masterIds.filter(id => !this.deletedMasters.has(masterKey(id))).length;
          if (this.deletedMasters.size + this.pendingMasterSlots + masterNeeded > 2_000) {
            masterNeeded = 0;
            if (binding(await this.cloud.binding(), library) !== scope) throw new CloudError('interrupted');
            signal.throwIfAborted();
            if (selected.some(id => before.get(id) !== snapshot(id) || this.refreshed.get(key(id)) !== savedEntries.get(id))) throw new CloudError('interrupted');
            // Asset deletions have already been observed, so retain them even
            // when there is no room to look up the remaining masters.
            for (const id of selected) if (projected.deletedAssets.includes(id) || projected.deletedUnknown.includes(id)) {
              this.versions.forget(scope, [id], []);
              this.refreshed.set(key(id), { snapshot: before.get(id)!, expires: this.now() + refreshInterval, state: 'deleted' });
            }
            throw new CloudError('capacity');
          }
          this.pendingMasterSlots += masterNeeded;
          const masterRows = await this.cloud.lookup(zone, masterIds, signal);
          signal.throwIfAborted();
          const projectedMasters = projectRecords(masterRows, undefined, priorAsset, priorMaster);
          const byMaster = new Map(projectedMasters.masters.map(row => [row.id, row]));
          const assetRows = new Map(rows.map(row => [row.recordName, row]));
          const mastersById = new Map(masterRows.map(row => [row.recordName, row]));
          if (binding(await this.cloud.binding(), library) !== scope) throw new CloudError('interrupted');
          signal.throwIfAborted();
          if (selected.some(id => before.get(id) !== snapshot(id) || this.refreshed.get(key(id)) !== savedEntries.get(id))) throw new CloudError('interrupted');
          if (projected.assets.some(asset => this.deletedMasters.get(masterKey(asset.master)) !== masterFences.get(masterKey(asset.master)))) throw new CloudError('interrupted');
          for (const master of [...projectedMasters.deletedMasters, ...projectedMasters.deletedUnknown]) {
            this.versions.forget(scope, [], [master]);
            const k = masterKey(master);
            this.deletedMasters.set(k, { snapshot: masterSnapshot(master), expires: this.now() + refreshInterval });
            for (const [cachedKey, entry] of this.refreshed) {
              if (entry.state === 'ready' && entry.master === master && JSON.parse(cachedKey)[0] === scope) this.refreshed.delete(cachedKey);
            }
          }
          for (const id of selected) {
            const asset = projected.assets.find(row => row.id === id);
            const master = asset && byMaster.get(asset.master);
            const deleted = projected.deletedAssets.includes(id) || projected.deletedUnknown.includes(id) ||
              (!!asset && (projectedMasters.deletedMasters.includes(asset.master) || projectedMasters.deletedUnknown.includes(asset.master)));
            const common = { snapshot: before.get(id)!, expires: this.now() + refreshInterval };
            let entry: RefreshEntry;
            if (deleted || !asset || !master) {
              entry = { ...common, state: deleted ? 'deleted' : 'incomplete' };
              this.versions.forget(scope, [id], asset && deleted ? [asset.master] : []);
              assets.delete(id);
            } else {
              const assetRow = assetRows.get(id)!;
              const masterRow = mastersById.get(asset.master)!;
              const value = materialize(asset, master);
              entry = { ...common, state: 'ready', value, master: asset.master, assetRecord: asset, masterRecord: master };
              const fence = masterFence(asset.master);
              if (fence) this.deletedMasters.delete(masterKey(asset.master));
              projectRecords([assetRow, masterRow], remember, priorAsset, priorMaster);
              assets.set(id, entry);
            }
            this.refreshed.delete(key(id));
            this.refreshed.set(key(id), entry);
            savedEntries.set(id, entry);
          }
        } finally {
          this.pendingRefreshSlots -= needed;
          this.pendingMasterSlots -= masterNeeded;
        }
      }
      for (const id of new Set(ids)) {
        const entry = savedEntries.get(id);
        if (entry?.state === 'incomplete') throw new CloudError('unavailable');
        const master = assets.get(id)?.master ?? this.index.masterFor(scope, id) ?? cache?.get(id)?.asset.master;
        if (master && masterFence(master)) assets.delete(id);
      }
    } else {
      const missing = [...new Set(ids)].filter(id => !assets.has(id));
      if (missing.length) {
        const records = await this.cloud.lookup(zone, missing, signal);
        signal.throwIfAborted();
        const page = this.project(scope, records);
        const masters = await this.cloud.lookup(zone, page.assets.map(asset => asset.master), signal);
        signal.throwIfAborted();
        for (const entry of this.cacheAssets(scope, page.assets, this.project(scope, masters).masters)) {
          assets.set(entry.asset.id, { value: entry.value, master: entry.asset.master });
        }
      }
    }
    signal.throwIfAborted();
    const tickets = this.versions.mint(new Map(ids.map(id => {
      const entry = assets.get(id);
      const resource = entry?.value.versions[version];
      return [id, entry && resource ? { scope, zone, asset: id, master: entry.master, resource } : null];
    })), version);
    return refreshMissingPreviews ? { tickets, originalOrientations: Object.fromEntries(ids.map(id => [id, assets.get(id)?.value.originalOrientation ?? null])) } : { tickets };
  }
}
