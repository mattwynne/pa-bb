import type Database from 'better-sqlite3';
import { constants, lstatSync, openSync, readFileSync, closeSync, fstatSync } from 'node:fs';
import { open, lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { AccountUnavailable, CloudError, FolderIdentityChanged, activity, category, evidence } from '../core/ports.ts';
import type { Diagnose, Mirror, ProgressReporter, State } from '../core/ports.ts';
import { FileError, FileStore } from './file-store.ts';
import { mirrorChildren } from './mirror-children.ts';
import { findDirectories } from './mirror-directories.ts';
import type { CommitInput } from './file-store.ts';
import { FileApplicationError, FileOverlay } from './file-overlay.ts';
import type { Resolution } from './file-overlay.ts';
import { RcloneProcess } from './rclone-process.ts';
import { FileMoves, type MoveInput } from './file-move.ts';
import { OrphanedCopies } from './orphaned-copy.ts';
import { prepareDirectories, providerFolderIdentity, selectedRemote, syncArguments, transferReporter } from './rclone-cloud-provider.ts';
import { CheckpointRecovery } from './checkpoint-recovery.ts';
import type { PushReceipt } from './direct-push.ts';

import type { MirrorJob } from './rclone-cloud-provider.ts';

const MAX_SAFE_BINDING_ID = BigInt(Number.MAX_SAFE_INTEGER);
const bindingError = (error: unknown) => {
  if (error instanceof CloudError) return error;
  const code = (error as NodeJS.ErrnoException).code;
  return new CloudError(code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' ? 'source_changed' : 'unavailable');
};
// Only a digest of the account binding is ever compared or persisted.
export function accountFingerprint(config: Record<string, unknown>) {
  const type = config.type;
  const key = type === 'iclouddrive' ? config.apple_id : type === 'alias' ? config.remote : null;
  if (typeof key !== 'string' || !key || typeof type !== 'string') return null;
  return createHash('sha256').update(JSON.stringify([type, type === 'iclouddrive' ? key.toLowerCase() : key])).digest('hex');
}
const stageId = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// Retain the previous staging exclusion for files left by interrupted saves.
const stageExcludes = ['.bb-mirror-', '.obsidian-bb-'].flatMap(prefix =>
  ['--exclude', `${prefix}{{${stageId}}}.tmp`]);
// The flock, not a JS timer/lease, owns the generation. All native commands,
// config calls and mirror mutations enter the same turn. Directory-only cloud
// listings may share an active native command.
// Overlay publications
// have a separate admission fence and can proceed during this generation's child.
export class MirrorRuntime {
  readonly moves: FileMoves;
  private moving = false;
  readonly overlay: FileOverlay;
  private readonly context = new AsyncLocalStorage<{ revision: number; mirrorId: string; localOnly?: true; staging?: boolean; scanPath?: string }>();
  private queue: Promise<void> = Promise.resolve();
  private turnsPending = 0;
  private nativeRunning = false;
  private sharedScan: string | null = null;
  private directoryReads = new Set<Promise<unknown>>();
  private orphanedCopies: OrphanedCopies;
  private checkpoints: CheckpointRecovery;
  private entered = new Set<Promise<unknown>>();
  private closed = false;
  private stopped: Promise<void> | null = null;
  private ready = false;
  private persistedOnly = false;
  private wakeScheduled = false;
  private maintenanceScheduled = false;
  private maintenance: Promise<void> | null = null;
  private storageBlocked = false;
  private revision: number | null = null;
  private members = new Set<string>();
  private blocked = new Set<string>();
  private nativeBlocked = new Map<string, 'uncertain' | 'native_failure'>();
  private lastMirror: string | null = null;
  private accountHash: string | null = null;
  private setupAccount: string | null = null;
  private direct = new Set<string>();
  private scanningNotes = new Set<string>();
  private canonicalHeld = new Set<string>();
  private offlineAuthorized = new Set<string>();
  private legacyWrites = new Map<string, number>();
  constructor(readonly root: string, private db: Database.Database, readonly worker: RcloneProcess,
    private legacy: FileStore, private state: () => Readonly<State>, private clock = () => Date.now(),
    private diagnose: Diagnose = () => {}, private drainConsumer?: (id: string) => Promise<boolean>) {
    this.moves = new FileMoves(db, legacy, id => this.guard(id));
    this.overlay = new FileOverlay(join(root, 'overlay'), db, legacy, clock, undefined, id => this.guard(id));
    this.orphanedCopies = new OrphanedCopies(root, legacy, (args, capture) => worker.run(args, capture), clock);
    this.checkpoints = new CheckpointRecovery(db, root, clock);
  }
  async start() {
    // No overlay migration or durable admission before actual inherited-flock ownership.
    try { await this.worker.ensureOwnership(); }
    catch (error) {
      const failure = error instanceof CloudError && error.category === 'busy' ? 'busy' : 'unavailable';
      this.diagnose('mirror_owner', failure);
      throw new CloudError(failure);
    }
    if (this.persistedOnly) {
      this.ready = false;
      await Promise.allSettled([...this.entered]);
    }
    try {
      this.db.pragma('synchronous = FULL');
      if (this.db.pragma('synchronous', { simple: true }) !== 2) throw new FileError('unavailable');
      this.db.exec(`CREATE TABLE IF NOT EXISTS icloud_note_admission (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, members TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS icloud_note_bindings (mirror_id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, root_dev INTEGER NOT NULL, root_ino INTEGER NOT NULL, baseline_dev INTEGER NOT NULL, baseline_ino INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS icloud_note_account (id INTEGER PRIMARY KEY CHECK(id=1), fingerprint TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS icloud_note_direct (mirror_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS icloud_folder_witness (mirror_id TEXT PRIMARY KEY, identity TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS icloud_direct_push_receipt (mirror_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, command_id TEXT, outcome TEXT NOT NULL);`);
      this.direct = new Set((this.db.prepare('SELECT mirror_id FROM icloud_note_direct').all() as { mirror_id: string }[]).map(row => row.mirror_id));
      this.accountHash = this.durableAccount();
      // Local bootstrap only needs the durable binding. Synthetic stock-rclone
      // fixtures use an alias and have no Apple sign-in flow.
      if (!this.accountHash && this.worker.acceptsFixtureAlias && this.state().mirrors.some(m => m.initialized)) {
        try { await this.verifyAccount(); }
        catch (error) { this.diagnose('account_binding', category(error), { evidence: evidence(error) }); }
      }
      this.moves.start();
      this.checkpoints.start();
      await this.overlay.start();
      this.loadAdmission();
      for (const mirror of this.state().mirrors.filter(m => m.initialized && m.phase !== 'retained')) {
        try {
          const bound = this.db.prepare('SELECT 1 FROM icloud_note_bindings WHERE mirror_id=?').get(mirror.id) !== undefined;
          const directory = await this.local(mirror, { boundRootOnly: bound });
          await this.overlay.indexLegacy(mirror.id, directory);
        }
        catch (error) {
          this.blocked.add(mirror.id);
          if (error instanceof FileError && error.category === 'uncertain') throw error;
        }
      }
      // A disabled interrupted mirror is an operator-held recovery, not an
      // invitation to apply queued edits merely because the plugin restarted.
      for (const mirror of this.state().mirrors) if (!mirror.enabled && mirror.failure === 'interrupted' && this.overlay.pending().some(p => p.mirrorId === mirror.id)) this.nativeBlocked.set(mirror.id, 'uncertain');
      this.persistedOnly = false;
      this.ready = true;
      if (!this.state().maintenance?.hold) this.wake();
    } catch (error) {
      const failure = error instanceof FileError ? error.category : error instanceof CloudError ? error.category : 'unavailable';
      this.diagnose('mirror_start', failure);
      await this.worker.stop();
      throw new CloudError(failure === 'uncertain' ? 'recovery_required' : failure === 'source_changed' ? 'source_changed' : 'unavailable');
    }
  }
  private loadAdmission() {
    const config = this.db.prepare('SELECT revision, members FROM icloud_note_admission WHERE id=1').get() as { revision: number; members: string } | undefined;
    let members: unknown;
    try { members = config ? JSON.parse(config.members) : []; } catch { throw new FileError('uncertain'); }
    if ((config && (!Number.isSafeInteger(config.revision) || config.revision < 0)) || !Array.isArray(members) || members.length > 20 ||
        members.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(id)) || new Set(members).size !== members.length) throw new FileError('uncertain');
    this.revision = config?.revision ?? null;
    this.members = new Set(members);
  }
  async startPersistedAccess() {
    // An unavailable native worker cannot migrate, recover or infer a
    // binding. Use only the existing admission and exact direct roots.
    this.loadAdmission();
    const bound = this.db.prepare('SELECT fingerprint FROM icloud_note_account WHERE id=1').get() as { fingerprint: string } | undefined;
    if (!bound || !/^[a-f0-9]{64}$/.test(bound.fingerprint)) throw new CloudError('source_changed');
    this.accountHash = bound.fingerprint;
    this.persistedOnly = true;
    const initialized = this.state().mirrors.filter(mirror => mirror.initialized && mirror.phase !== 'retained' && this.members.has(mirror.id));
    if (!(await Promise.all(initialized.map(async mirror => {
      try { this.verifyPersistedAuthority(mirror.id); this.verifyBoundRoot(mirror); await this.local(mirror, { requireBinding: true }); return true; }
      catch { return false; }
    }))).some(Boolean)) throw new CloudError('source_changed');
    this.ready = true;
  }
  private verifyPersistedAuthority(id: string) {
    const bound = this.db.prepare('SELECT fingerprint FROM icloud_note_account WHERE id=1').get() as { fingerprint: string } | undefined;
    if (!bound || bound.fingerprint !== this.accountHash || !this.db.prepare('SELECT 1 FROM icloud_note_direct WHERE mirror_id=?').get(id))
      throw new CloudError('source_changed');
    if (this.moves.blocked(id) || this.overlay.filesystemGate(id) !== 'ready') throw new CloudError('recovery_required');
  }
  private durableAccount() {
    const row = this.db.prepare('SELECT fingerprint FROM icloud_note_account WHERE id=1').get() as { fingerprint: string } | undefined;
    return row?.fingerprint ?? null;
  }
  private rememberAccount(hash: string) {
    this.db.prepare('INSERT INTO icloud_note_account(id, fingerprint) VALUES (1, ?)').run(hash);
    this.accountHash = hash;
  }
  private async verifyAccount(setup = false) {
    let config;
    try { config = await this.worker.call('config/get', { name: 'icloud' }); }
    catch (error) {
      if (['busy', 'interrupted'].includes(category(error))) throw error;
      throw new AccountUnavailable(category(error), evidence(error));
    }
    const hash = accountFingerprint(config ?? {});
    const bound = this.durableAccount();
    const empty = !this.state().mirrors.length;
    const alias = config?.type === 'alias';
    if (!hash || alias && !this.worker.acceptsFixtureAlias ||
        (bound ? bound !== hash : !alias && !(setup && (hash === this.setupAccount || empty && this.state().connected))))
      throw new AccountUnavailable('source_changed');
    if (!bound && config.type === 'alias') this.rememberAccount(hash);
    return { type: config.type as 'iclouddrive' | 'alias', hash };
  }
  hasFolderWitness(mirror: Mirror) { return !!this.folderWitness(mirror); }
  canResumeAfterSignIn(mirror: Mirror) {
    if (!this.canRestoreScheduling(mirror.id) || !this.folderWitness(mirror)) return false;
    try { this.verifyBoundRoot(mirror); return true; } catch { return false; }
  }
  private async probeConnection() {
    await this.worker.call('fscache/clear', {});
    const result = await this.worker.call('operations/list', { fs: 'icloud:', remote: '', opt: { dirsOnly: true } });
    if (!Array.isArray(result?.list)) throw new CloudError('sync_failed');
  }
  verifyConnection() {
    return this.turn(async () => {
      const { hash } = await this.verifyAccount(true);
      await this.probeConnection();
      if (!this.durableAccount()) this.rememberAccount(hash);
      this.setupAccount = null;
    });
  }
  private folderWitness(mirror: Mirror) {
    const recorded = (id: string) => (this.db.prepare('SELECT identity FROM icloud_folder_witness WHERE mirror_id=?').get(id) as { identity: string } | undefined)?.identity;
    const previous = this.state().mirrors.find(m => m.phase === 'retained' && m.replacementId === mirror.id && m.folder.id === mirror.folder.id);
    const identity = mirror.folder.identity ?? recorded(mirror.id) ?? (previous && recorded(previous.id));
    return identity && /^[a-f0-9]{64}$/.test(identity) ? identity : undefined;
  }
  private async verifyCloudSource(mirror: Mirror) {
    const { type } = await this.verifyAccount();
    const expected = this.folderWitness(mirror);
    if (type === 'alias' && !expected) return;
    if (!expected) throw new FolderIdentityChanged();
    await this.worker.call('fscache/clear', {});
    let observed;
    try { observed = await this.remoteFolderWitness(mirror); }
    catch (error) {
      if (category(error) === 'sync_failed' || category(error) === 'unavailable') await this.corroborate(error);
      throw error;
    }
    if (observed !== expected) throw new FolderIdentityChanged();
  }
  private async corroborate(original: unknown, afterDispatch = false) {
    try { await this.probeConnection(); }
    catch (probe) {
      if (['busy', 'interrupted'].includes(category(probe))) return;
      this.diagnose('account_probe', category(probe), { evidence: evidence(probe) });
      throw new AccountUnavailable(category(original), evidence(original), original instanceof CloudError ? original.commandId : null,
        category(probe), afterDispatch);
    }
  }
  private assertCloudTurn(mirror?: Mirror) {
    const state = this.state();
    if (!this.ready || this.closed || state.maintenance?.hold) throw new CloudError('busy');
    if (mirror && !state.connected) throw new CloudError('authentication');
    if (mirror && state.accountBindingBlocked) throw new AccountUnavailable('source_changed');
    if (mirror && state.accountRetry) throw new CloudError('busy');
  }
  private async admitMirrorJob(mirror: Mirror, afterDispatch = false) {
    const current = this.mirror(mirror.id);
    if (!current || current.folder.id !== mirror.folder.id) throw new CloudError('source_changed');
    if (!afterDispatch) this.assertCloudTurn(current);
    await this.verifyCloudSource(current);
    if (!afterDispatch) this.assertCloudTurn(current);
    return current;
  }
  private async remoteFolderWitness(mirror: Mirror) {
    const result = await this.worker.call('operations/stat', { fs: 'icloud:', remote: selectedRemote(mirror).slice('icloud:'.length), opt: {} });
    if (!result?.item?.IsDir) throw new FolderIdentityChanged();
    return providerFolderIdentity(result.item.ID);
  }
  verifyFreshMirrorSource(mirror: Mirror) {
    return this.turn(async () => {
      await this.admitMirrorJob(mirror);
    });
  }
  // Read-only proof for cloud file reads: the existing account binding and,
  // when recorded, the folder identity. Never binds, inserts or enters a turn.
  async verifyReadSource(mirror: Mirror, signal: AbortSignal) {
    if (this.closed) throw new CloudError('interrupted');
    let fingerprint: string | null;
    try { fingerprint = accountFingerprint(await this.worker.driveAccount(signal)); }
    catch (error) { if (error instanceof CloudError && ['busy', 'interrupted'].includes(error.category)) throw error; throw new CloudError('source_changed'); }
    const bound = this.db.prepare('SELECT fingerprint FROM icloud_note_account WHERE id=1').get() as { fingerprint: string } | undefined;
    if (!fingerprint || !bound || bound.fingerprint !== fingerprint) throw new CloudError('source_changed');
    const result = await this.worker.statDrive(selectedRemote(mirror).slice('icloud:'.length).split('/'), signal);
    if (!result?.item?.IsDir) throw new CloudError('source_changed');
    const expected = this.folderWitness(mirror);
    if (expected && providerFolderIdentity(result.item.ID) !== expected) throw new CloudError('source_changed');
  }
  private mirror(id: string) { return this.state().mirrors.find(m => m.id === id); }
  private localPath(mirror: Mirror) { return join(this.root, 'mirrors', mirror.id); }
  private async local(mirror: Mirror, { interrupted = false, requireBinding = false, boundRootOnly = false } = {}) {
    if (boundRootOnly) {
      this.verifyBoundRoot(mirror);
      return this.localPath(mirror);
    }
    if (!mirror.initialized || mirror.phase === 'retained') throw new CloudError('source_changed');
    if (interrupted ? mirror.blocker !== 'rebuild' : ['rebuild', 'initialization', 'configuration'].includes(mirror.blocker ?? '')) throw new CloudError('recovery_required');
    const bound = this.db.prepare('SELECT * FROM icloud_note_bindings WHERE mirror_id=?').get(mirror.id) as { folder_id: string; root_dev: number; root_ino: number; baseline_dev: number; baseline_ino: number } | undefined;
    if (bound ? bound.folder_id !== mirror.folder.id : interrupted || requireBinding) throw new CloudError('source_changed');
    const root = this.localPath(mirror), baseline = join(this.root, 'baselines', mirror.id);
    const [rootInfo, baselineInfo] = await Promise.all([lstat(root), lstat(baseline)]).catch(error => { throw bindingError(error); });
    if ([rootInfo, baselineInfo].some(info => !info?.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.())) throw new CloudError('source_changed');
    if (bound && (bound.root_dev !== rootInfo!.dev || bound.root_ino !== rootInfo!.ino || bound.baseline_dev !== baselineInfo!.dev || bound.baseline_ino !== baselineInfo!.ino)) throw new CloudError('source_changed');
    let marker;
    try {
      marker = await open(join(baseline, 'initialized'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await marker.stat();
      if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size !== 1 || await marker.readFile('utf8') !== '1') throw new CloudError('source_changed');
    } catch (error) { throw bindingError(error); }
    finally { await marker?.close(); }
    if (!bound) this.db.prepare('INSERT INTO icloud_note_bindings(mirror_id, folder_id, root_dev, root_ino, baseline_dev, baseline_ino) VALUES (?, ?, ?, ?, ?, ?)').run(mirror.id, mirror.folder.id, rootInfo!.dev, rootInfo!.ino, baselineInfo!.dev, baselineInfo!.ino);
    return root;
  }
  private verifyBoundRoot(mirror: Mirror) {
    if (!this.accountHash || !/^[a-f0-9]{64}$/.test(this.accountHash) || !mirror.initialized || mirror.phase === 'retained') throw new CloudError('source_changed');
    const bound = this.db.prepare('SELECT folder_id, root_dev, root_ino FROM icloud_note_bindings WHERE mirror_id=?').safeIntegers().get(mirror.id) as
      { folder_id: string; root_dev: bigint; root_ino: bigint } | undefined;
    if (!bound || bound.folder_id !== mirror.folder.id || [bound.root_dev, bound.root_ino].some(value => typeof value !== 'bigint' || value < 0n || value > MAX_SAFE_BINDING_ID)) throw new CloudError('source_changed');
    let root;
    try { root = lstatSync(this.localPath(mirror), { bigint: true, throwIfNoEntry: false }); }
    catch (error) { throw bindingError(error); }
    if (!root?.isDirectory() || root.uid !== BigInt(process.getuid!()) || root.dev !== bound.root_dev || root.ino !== bound.root_ino) throw new CloudError('source_changed');
  }
  private async registerMirror(mirror: Mirror) {
    await this.worker.withFiles(async () => {
      await this.local({ ...mirror, initialized: true });
      await this.overlay.indexLegacy(mirror.id, this.localPath(mirror));
      this.blocked.delete(mirror.id);
    });
  }
  // One owned turn covers validation, the ordinary native baseline check and
  // final registration. The service keeps its durable failed/disabled record
  // throughout; only this validated local clone bypasses initialization.
  private async completeInitialRegistration(mirror: Mirror, args: string[], report?: Parameters<RcloneProcess['run']>[2]) {
    const current = this.mirror(mirror.id);
    if (this.storageBlocked || !current || current.initialized || current.enabled || current.phase !== 'failed' || current.failure !== 'source_changed' || current.blocker !== 'initialization' || !current.initialCompletionAttempted || current.folder.id !== mirror.folder.id) throw new CloudError('recovery_required');
    // A marker alone cannot prove the original account. This incident's
    // existing account binding must already exist; never adopt a new one.
    if (!this.db.prepare('SELECT fingerprint FROM icloud_note_account WHERE id=1').get()) throw new CloudError('source_changed');
    if (this.nativeBlocked.has(current.id) || this.overlay.hasUnresolvedJournals(current.id) || this.overlay.pending().some(item => item.mirrorId === current.id) || this.overlay.beforeRun(current.id).length) throw new CloudError('recovery_required');
    const initialized = { ...current, initialized: true, blocker: null };
    const validate = async (afterDispatch = false) => {
      await this.admitMirrorJob(current, afterDispatch);
      await this.worker.withFiles(async () => {
        // Require private directories as well as the existing exact marker,
        // ownership, folder and inode checks. Never create/reset a baseline.
        for (const path of [this.localPath(current), join(this.root, 'baselines', current.id)]) {
          const info = await lstat(path).catch(() => null);
          if (!info?.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new CloudError('source_changed');
        }
        await this.local(initialized);
      });
    };
    await validate();
    await this.nativeCommand(args, false, report, false, current);
    await validate(true);
    await this.worker.withFiles(async () => {
      await this.overlay.indexLegacy(current.id, this.localPath(current));
      this.blocked.delete(current.id);
    });
    return '';
  }
  async availability(id: string, { requireBinding = false } = {}): Promise<{ available: boolean; reason: 'ownership' | 'recovery_required' | 'source_changed' | null }> {
    if (!this.ready || this.closed) return { available: false, reason: 'ownership' };
    if (this.storageBlocked || this.blocked.has(id) || this.nativeBlocked.get(id) === 'uncertain' || this.mirror(id)?.blocker === 'rebuild') return { available: false, reason: 'recovery_required' };
    const mirror = this.mirror(id);
    if (!mirror) return { available: false, reason: 'source_changed' };
    try {
      if (this.persistedOnly) {
        this.loadAdmission();
        if (!this.members.has(id)) throw new CloudError('source_changed');
        this.verifyPersistedAuthority(id);
      }
      await this.local(mirror, { requireBinding: requireBinding || this.persistedOnly });
      return { available: true, reason: null };
    } catch (error) {
      const failure = bindingError(error).category;
      return { available: false, reason: failure === 'recovery_required' || failure === 'source_changed' ? failure : 'ownership' };
    }
  }
  configure(revision: number, mirrorIds: string[]) {
    if (this.storageBlocked) throw new CloudError('recovery_required');
    if (!this.ready || this.closed) throw new CloudError('unavailable');
    if (!Number.isSafeInteger(revision) || revision < 0 || mirrorIds.length > 20 || mirrorIds.some(id => !/^[a-zA-Z0-9-]{1,64}$/.test(id))) throw new CloudError('invalid_selection');
    const ids = [...new Set(mirrorIds)].sort();
    if (this.persistedOnly) {
      this.loadAdmission();
      if (revision !== this.revision || JSON.stringify(ids) !== JSON.stringify([...this.members].sort())) throw new CloudError('invalid_selection');
      return { revision };
    }
    this.db.transaction(() => {
      if (this.revision !== null && (revision < this.revision || (revision === this.revision && JSON.stringify(ids) !== JSON.stringify([...this.members].sort())))) throw new CloudError('invalid_selection');
      this.db.prepare('INSERT INTO icloud_note_admission(id, revision, members) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, members=excluded.members').run(revision, JSON.stringify(ids));
    })();
    // A failed SQLite commit must not advance the in-memory admission epoch.
    this.revision = revision; this.members = new Set(ids);
    return { revision };
  }
  private guard(id: string, exactIdentity = false) {
    const active = this.context.getStore();
    if (this.persistedOnly) this.loadAdmission();
    if (!this.ready || this.closed || !active || active.mirrorId !== id || active.revision !== this.revision || !this.members.has(id)) throw new CloudError('invalid_selection');
    if (this.persistedOnly) this.verifyPersistedAuthority(id);
    const mirror = this.mirror(id);
    if (!mirror) throw new CloudError('source_changed');
    if (active.scanPath && (this.moving || this.moves.blocked(id) ||
        !this.scanningNotes.has(id) && !this.overlay.scanNote(id, active.scanPath))) throw new FileError('busy');
    if (active.localOnly && !exactIdentity) {
      this.verifyBoundRoot(mirror);
      if (active.staging && !this.canStage(id)) throw new FileError('busy');
      return;
    }
    if (this.storageBlocked || this.blocked.has(id) || this.nativeBlocked.get(id) === 'uncertain' || ['rebuild', 'initialization', 'configuration'].includes(mirror.blocker ?? '')) throw new CloudError('recovery_required');
    const binding = this.db.prepare('SELECT * FROM icloud_note_bindings WHERE mirror_id=?');
    const bound = (exactIdentity ? binding.safeIntegers() : binding).get(id) as { folder_id: string; root_dev: number | bigint; root_ino: number | bigint; baseline_dev: number | bigint; baseline_ino: number | bigint } | undefined;
    if (!bound || bound.folder_id !== mirror.folder.id || mirror.phase === 'retained') throw new CloudError('source_changed');
    // The existing binding was recorded from Number stats. An unsafe stored
    // value may already be rounded, so even an exact match to today's stat
    // cannot prove provenance. Reject it and any non-INTEGER SQLite value.
    if (exactIdentity && [bound.root_dev, bound.root_ino, bound.baseline_dev, bound.baseline_ino].some(value =>
      typeof value !== 'bigint' || value < 0n || value > MAX_SAFE_BINDING_ID)) throw new CloudError('source_changed');
    try {
      const stat = (path: string) => exactIdentity ? lstatSync(path, { bigint: true }) : lstatSync(path);
      const root = stat(this.localPath(mirror)), baseline = stat(join(this.root, 'baselines', id));
      const marker = openSync(join(this.root, 'baselines', id, 'initialized'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let valid = false;
      try {
        const info = fstatSync(marker);
        valid = info.isFile() && info.nlink === 1 && info.size === 1 && info.uid === process.getuid?.() && (info.mode & 0o077) === 0 && readFileSync(marker, 'utf8') === '1';
      } finally { closeSync(marker); }
      if (!valid || !root.isDirectory() || !baseline.isDirectory() || root.isSymbolicLink() || baseline.isSymbolicLink() || root.dev !== bound.root_dev || root.ino !== bound.root_ino || baseline.dev !== bound.baseline_dev || baseline.ino !== bound.baseline_ino) throw new CloudError('source_changed');
    } catch (error) { throw bindingError(error); }
    return bound;
  }
  async access<T>(id: string, revision: number, action: (root: string) => Promise<T>, { requireBinding = false } = {}): Promise<T> {
    if (this.storageBlocked) throw new CloudError('recovery_required');
    if (this.persistedOnly) this.loadAdmission();
    if (!this.ready || this.closed) throw new CloudError('unavailable');
    if (this.revision !== revision || !this.members.has(id)) throw new CloudError('invalid_selection');
    if (this.moving) throw new FileError('busy');
    if (this.moves.blocked(id)) throw new FileError('uncertain');
    const availability = await this.availability(id, { requireBinding });
    if (!availability.available) throw new CloudError(availability.reason === 'recovery_required' || availability.reason === 'source_changed' ? availability.reason : 'unavailable');
    this.guardWithin(id, revision);
    if (this.moving) throw new FileError('busy');
    const task = this.context.run({ revision, mirrorId: id }, () => action(this.localPath(this.mirror(id)!)));
    this.entered.add(task);
    try { return await task; } finally { this.entered.delete(task); }
  }
  private guardWithin(id: string, revision: number) {
    if (this.blocked.has(id) || this.nativeBlocked.get(id) === 'uncertain' || this.mirror(id)?.blocker === 'rebuild') throw new CloudError('recovery_required');
    if (this.closed || this.revision !== revision || !this.members.has(id)) throw new CloudError('invalid_selection');
  }
  async readAvailability(id: string, available?: Awaited<ReturnType<MirrorRuntime['availability']>>) {
    available ??= await this.availability(id, { requireBinding: true });
    if (available.reason === 'ownership' || this.persistedOnly) return available;
    try {
      const mirror = this.mirror(id);
      if (!mirror) throw new CloudError('source_changed');
      this.verifyBoundRoot(mirror);
      return { available: true, reason: null };
    } catch (error) { return { available: false, reason: bindingError(error).category === 'source_changed' ? 'source_changed' as const : 'ownership' as const }; }
  }
  private async localAccess<T>(id: string, revision: number, action: (root: string) => Promise<T>, staging = false) {
    if (!this.ready || this.closed || this.revision !== revision || !this.members.has(id)) throw new CloudError('invalid_selection');
    const mirror = this.mirror(id);
    if (!mirror) throw new CloudError('source_changed');
    this.verifyBoundRoot(mirror);
    const task = this.context.run({ revision, mirrorId: id, localOnly: true, staging }, async () => {
      const result = await action(this.localPath(mirror));
      if (!staging) this.guard(id);
      return result;
    });
    this.entered.add(task);
    try { return await task; } finally { this.entered.delete(task); }
  }
  filesystemStatus(id: string, available: boolean, canonical = available) {
    if (!available) return 'unavailable' as const;
    if (!canonical || this.moves.blocked(id) || this.storageBlocked || this.blocked.has(id) || this.nativeBlocked.has(id) ||
        ['rebuild', 'initialization', 'configuration'].includes(this.mirror(id)?.blocker ?? '')) {
      return this.canStage(id) ? 'guarded' as const : 'read_only' as const;
    }
    if (this.scanningNotes.has(id)) return 'guarded' as const;
    return this.overlay.filesystemGate(id);
  }
  private canStage(id: string) {
    return (!this.direct.has(id) || this.offlineAuthorized.has(id)) && !this.moves.blocked(id) && !this.storageBlocked && !this.blocked.has(id) &&
      this.nativeBlocked.get(id) !== 'uncertain' && this.mirror(id)?.blocker === 'rebuild';
  }
  async writeCheck(id: string, revision: number) {
    return this.access(id, revision, async () => {
      this.guard(id);
      if (this.canonicalHeld.has(id) || this.sharedScan === id) throw new FileError('busy');
      return null;
    }, { requireBinding: true });
  }
  private async withCanonicalFence<T>(mirror: Mirror, action: () => Promise<T>) {
    if (this.canonicalHeld.has(mirror.id)) return action();
    this.canonicalHeld.add(mirror.id);
    try {
      if (this.direct.has(mirror.id) && this.drainConsumer) {
        const ready = await this.drainConsumer(mirror.id).catch(() => { throw new CloudError('busy'); });
        if (!ready) throw new CloudError('recovery_required');
        if (mirror.blocker === 'rebuild') this.offlineAuthorized.add(mirror.id);
      }
      return await action();
    } finally { this.canonicalHeld.delete(mirror.id); }
  }
  async mirrorDirectory(id: string, revision: number) {
    return this.handoffDirectory(id, revision, directory => {
      this.guard(id);
      return { directory };
    });
  }
  async mirrorDirectoryGrant(id: string, revision: number) {
    return this.handoffDirectory(id, revision, directory => {
      const { root_dev, root_ino } = this.guard(id, true)!;
      return { directory, rootDev: root_dev.toString(), rootIno: root_ino.toString() };
    }, { requireBinding: true });
  }
  private async handoffDirectory<T>(id: string, revision: number, authorize: (directory: string) => T, options?: { requireBinding: boolean }) {
    return this.access(id, revision, async directory => {
      // An entered move may have finished uncertain while availability awaited.
      if (this.moves.blocked(id)) throw new FileError('uncertain');
      if (this.canonicalHeld.has(id)) throw new FileError('busy');
      const authorized = authorize(directory);
      // No await separates the checks and durable fence. A legacy writer
      // either entered first or sees the fence.
      if (this.overlay.filesystemGate(id) !== 'ready') throw new FileError('conflict');
      if (!this.persistedOnly && !this.direct.has(id)) {
        // A transfer already in progress may lack the staging-file exclusion.
        if (this.nativeRunning || this.legacyWrites.has(id)) throw new FileError('busy');
        this.db.prepare('INSERT INTO icloud_note_direct(mirror_id) VALUES (?)').run(id);
        this.direct.add(id);
      }
      return authorized;
    }, options);
  }
  private async legacyWrite<T>(id: string, action: () => Promise<T>, staging = false): Promise<T> {
    if (this.direct.has(id) && !(staging && this.canStage(id))) throw new FileError('unsupported');
    this.legacyWrites.set(id, (this.legacyWrites.get(id) ?? 0) + 1);
    try { return await action(); }
    finally {
      const remaining = this.legacyWrites.get(id)! - 1;
      if (remaining) this.legacyWrites.set(id, remaining);
      else this.legacyWrites.delete(id);
    }
  }
  async children(input: { mirrorId: string; revision: number; folder: string }, signal?: AbortSignal) {
    return this.localAccess(input.mirrorId, input.revision, async root => {
      const result = await mirrorChildren(root, input.folder, signal);
      if (!result.incomplete) {
        const names = new Set(result.entries.map(entry => entry.name));
        for (const name of this.overlay.children(input.mirrorId, input.folder)) {
          if (names.has(name)) continue;
          if (result.entries.length >= 5000) { result.incomplete = true; break; }
          result.entries.push({ name, kind: 'file' });
        }
        result.entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
      }
      return result;
    });
  }
  async directories(input: { mirrorId: string; revision: number; markerName: string; exclude: string[] }, signal?: AbortSignal) {
    return this.localAccess(input.mirrorId, input.revision, async root => {
      const result = await findDirectories(root, input.markerName, input.exclude, signal);
      return result;
    });
  }
  async read(id: string, revision: number, path: string, incomingToken?: string) {
    return this.localAccess(id, revision, async root => {
      if (this.moving) throw new FileError('busy');
      // A paused interrupted scan may await explicit Retry. Its acknowledged
      // overlay-only bytes remain readable before any canonical application.
      const mirror = this.mirror(id);
      const pausedSave = mirror && !mirror.enabled && mirror.failure === 'interrupted' && !mirror.blocker && this.overlay.unpublishedScanNote(id, path);
      if (this.moves.blocked(id, path) || this.overlay.readUncertain(id, path) ||
          (this.nativeBlocked.get(id) === 'uncertain' && this.overlay.hasHead(id, path) && !pausedSave)) throw new FileError('uncertain');
      if (incomingToken === undefined) return this.overlay.read(root, id, path, this.mirror(id)?.blocker === 'rebuild');
      const bytes = await this.overlay.readIncoming(id, path, incomingToken);
      if (bytes === null) return { absent: true as const };
      return { absent: false as const, bytes, hash: createHash('sha256').update(bytes).digest('hex'), readAt: new Date(this.clock()).toISOString(), complete: true as const };
    });
  }
  async receipts(id: string, revision: number, query: { mirrorId: string; operationId?: string; path?: string; since?: string; limit: number }) {
    if (this.storageBlocked) throw new CloudError('recovery_required');
    if (this.persistedOnly) this.loadAdmission();
    if (!this.ready || this.closed || this.revision !== revision || !this.members.has(id) || query.mirrorId !== id) throw new CloudError('invalid_selection');
    // Receipts are durable historical facts, not a read of a possibly absent
    // mirror. Revocation still fences them and the scope is always mandatory.
    return this.overlay.receipts(query);
  }
  async moveReceipts(id: string, revision: number, operationId: string) {
    if (this.persistedOnly) this.loadAdmission();
    if (this.closed || revision !== this.revision || !this.members.has(id)) throw new CloudError('invalid_selection');
    if (this.moving) throw new FileError('busy');
    if (!this.moves.blocked(id)) return this.moves.receipts(id, operationId);
    // Inspect exact filesystem evidence under the existing native lock; no
    // link/unlink is replayed. Ambiguous two-name states remain blocked.
    return this.idleFiles(async () => {
      this.guardWithin(id, revision);
      const root = await this.local(this.mirror(id)!);
      await this.moves.inspect(root, id);
      return this.moves.receipts(id, operationId);
    });
  }
  async move(revision: number, input: MoveInput, signal?: AbortSignal) {
    return this.legacyWrite(input.mirrorId, () => this.moveLegacy(revision, input, signal));
  }
  private async moveLegacy(revision: number, input: MoveInput, signal?: AbortSignal) {
    // Do not queue a second move behind the first or let ordinary overlay
    // publications race canonical unlink. Existing entered saves finish first.
    if (this.moving || this.moves.blocked(input.mirrorId)) throw new FileError('busy');
    await this.access(input.mirrorId, revision, async () => {});
    if (this.moving) throw new FileError('busy');
    this.moving = true;
    try {
      await Promise.allSettled([...this.entered]);
      return await this.idleFiles(nativeSignal => this.context.run({ mirrorId: input.mirrorId, revision }, async () => {
        this.guard(input.mirrorId);
        for (const table of ['icloud_note_overlay_receipts', 'icloud_note_overlay_resolutions', 'icloud_note_overlay_legacy']) if (this.db.prepare(`SELECT 1 FROM ${table} WHERE operation_id=?`).get(input.operationId)) throw new FileError('operation_reused');
        const m = this.mirror(input.mirrorId)!;
        if (m.failure || m.blocker || this.nativeBlocked.has(m.id)) throw new FileError('busy');
        for (const path of [input.path, input.destination]) {
          if (this.db.prepare('SELECT 1 FROM icloud_note_overlay_heads WHERE mirror_id=? AND path=?').get(m.id, path) || this.db.prepare('SELECT 1 FROM icloud_note_overlay_legacy WHERE mirror_id=? AND path=? AND uncertain=1').get(m.id, path)) throw new FileError('busy');
        }
        return this.moves.move(this.localPath(m), input, signal ? AbortSignal.any([signal, nativeSignal]) : nativeSignal);
      }));
    } finally { this.moving = false; }
  }
  async commit(revision: number, input: CommitInput) {
    if (this.moves.has(input.operationId)) throw new FileError('operation_reused');
    const id = input.mirrorId;
    if (!this.direct.has(id) && input.path.endsWith('.md') && !this.canStage(id) &&
        (this.scanningNotes.has(id) || this.overlay.scanNote(id, input.path))) {
      const result = await this.access(id, revision, root => {
        // Recheck the scan or existing overlay head at the durable pointer transaction.
        return this.context.run({ mirrorId: id, revision, scanPath: input.path }, () => this.overlay.commit(root, input, undefined, true));
      }, { requireBinding: true });
      this.wake();
      return result;
    }
    const result = await this.legacyWrite(id, () => this.canStage(id)
      ? this.localAccess(id, revision, root => {
        if (this.moving || this.overlay.beforeRun(id).some(head => head.path === input.path)) throw new FileError('busy');
        return this.overlay.commit(root, input);
      }, true)
      : this.access(id, revision, root => this.overlay.commit(root, input)), true);
    this.wake(); return result;
  }
  async resolve(id: string, revision: number, path: string, input: Resolution) {
    // Revision/version are current authorization, not part of the immutable
    // semantic resolution operation identity. Canonicalize RPC input here.
    const semantic: Resolution = { operationId: input.operationId, token: input.token, expectedLogicalHash: input.expectedLogicalHash,
      expectedIncomingHash: input.expectedIncomingHash, choice: input.choice, ...(input.bytes === undefined ? {} : { bytes: input.bytes }) };
    const apply = () => this.access(id, revision, root => {
      if (this.canonicalHeld.has(id)) throw new FileError('busy');
      return this.overlay.resolve(root, id, path, semantic);
    });
    const result = this.overlay.scanNote(id, path) ? await apply() : await this.legacyWrite(id, apply);
    this.wake(); return result;
  }

  inspectOrphan(input: { mirrorId: string; revision: number; path: string }) {
    const { mirrorId, revision } = input;
    return this.access(mirrorId, revision, root => this.orphanedCopies.inspect(root, input, () => {
      this.guard(mirrorId, true);
      if (!this.direct.has(mirrorId) || this.overlay.filesystemGate(mirrorId) !== 'ready') throw new FileError('conflict');
    }), { requireBinding: true });
  }

  orphanAction(input: { mirrorId: string; revision: number; path: string; token: string; action: 'cleanup' | 'verify' }, signal: AbortSignal) {
    const { mirrorId, revision, token, action } = input;
    return this.turn(() =>
        this.access(mirrorId, revision, async root => {
          const mirror = this.mirror(mirrorId)!;
          const check = () => {
            this.guard(mirrorId, true);
            if (!this.direct.has(mirrorId) || this.overlay.filesystemGate(mirrorId) !== 'ready') throw new FileError('conflict');
            if (signal.aborted) throw new FileError('cancelled');
          };
          check();
          const report = (failure: string) => this.diagnose(action === 'cleanup' ? 'file_cleanup_orphan' : 'file_verify_orphan', failure);
          const remote = selectedRemote(mirror);
          if (action === 'verify') return this.orphanedCopies.verify(root, input, token, remote, check, report);
          const canSync = () => {
            const current = this.mirror(mirrorId);
            return this.state().connected && !!current?.enabled && current.blocker === null &&
              (current.phase === 'ready' || current.phase === 'running') && !this.nativeBlocked.has(mirrorId);
          };
          if (!canSync()) return { status: 'blocked' as const, dependency: 'sync_unavailable' as const };
          return this.orphanedCopies.cleanup(root, input, token, remote, join(this.root, 'baselines', mirrorId), () => {
            check();
            if (!canSync()) throw new FileError('busy');
          }, report);
        }, { requireBinding: true }));
  }
  // A turn holds native exclusivity from beforeRun through post-run inspection.
  // The bounded application quantum follows every command, even failed commands.
  private turn<T>(action: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new CloudError('interrupted'));
    if (this.persistedOnly) return Promise.reject(new CloudError('unavailable'));
    this.turnsPending++;
    const task = this.queue.then(async () => {
      if (this.closed) throw new CloudError('interrupted');
      try { return await action(); }
      finally { await this.quantum(); this.scheduleMaintenance(); }
    }).finally(() => { this.turnsPending--; });
    this.queue = task.then(() => {}, () => {});
    return task;
  }
  // The entire push, including the last provider stat, owns one native turn.
  push<T>(id: string, action: (root: string) => Promise<T>) {
    return this.turn(async () => {
      const mirror = this.mirror(id);
      if (!mirror || !this.canRestoreScheduling(id) || !this.members.has(id) || this.revision === null) throw new CloudError('unavailable');
      return this.access(id, this.revision, async root => {
        this.guard(id);
        await this.admitMirrorJob(mirror);
        this.guard(id);
        return action(root);
      }, { requireBinding: true });
    });
  }
  recordPush(id: string, { operationId, commandId, outcome }: PushReceipt) {
    this.db.prepare(`INSERT INTO icloud_direct_push_receipt VALUES (?, ?, ?, ?) ON CONFLICT(mirror_id)
      DO UPDATE SET operation_id=excluded.operation_id, command_id=excluded.command_id, outcome=excluded.outcome`).run(id, operationId, commandId, outcome);
  }
  lastPush(id: string) {
    return this.db.prepare('SELECT operation_id AS operationId, command_id AS commandId, outcome FROM icloud_direct_push_receipt WHERE mirror_id=?')
      .get(id) as PushReceipt | undefined;
  }
  call(method: string, body: Record<string, unknown>) {
    // The existing owned daemon can list remote directories while its CLI syncs.
    // No config, cache mutation, local file read or arbitrary RC call bypasses
    // the native turn. Drain listings before post-run filesystem reconciliation.
    const opt = body.opt as Record<string, unknown> | undefined;
    if (!this.closed && this.nativeRunning && method === 'operations/list' && body.fs === 'icloud:' && typeof body.remote === 'string' && Object.keys(body).length === 3 && opt && Object.keys(opt).length === 1 && opt.dirsOnly === true) {
      if (this.directoryReads.size >= 32) return Promise.reject(new CloudError('busy'));
      const task = this.worker.call(method, body);
      this.directoryReads.add(task);
      return task.finally(() => { this.directoryReads.delete(task); });
    }
    return this.turn(async () => {
      if (method.startsWith('config/') && method !== 'config/listremotes' && method !== 'config/get') this.assertCloudTurn();
      if (method === 'config/create') {
        const params = body.parameters as Record<string, unknown> | undefined;
        const hash = accountFingerprint({ type: body.type, apple_id: params?.apple_id });
        const bound = this.durableAccount();
        if (!hash || bound !== null && bound !== hash) throw new CloudError('invalid_selection');
        if (!bound && this.state().mirrors.length) throw new CloudError('source_changed');
        const configured = await this.worker.call('config/listremotes', {});
        if (!Array.isArray(configured?.remotes)) throw new CloudError('unavailable');
        if (bound && configured.remotes.includes('icloud')) await this.verifyAccount();
        this.setupAccount = hash;
      }
      if (method === 'config/update') {
        if (!body.parameters || Object.keys(body.parameters as object).length !== 0) throw new CloudError('invalid_selection');
        await this.verifyAccount(true);
      }
      if (method === 'config/unset') await this.verifyAccount(true);
      return this.worker.call(method, body);
    });
  }
  idleFiles<T>(action: (signal: AbortSignal) => Promise<T>) { return this.turn(() => this.worker.withFiles(action)); }
  private async nativeCommand(args: string[], capture?: boolean, report?: Parameters<RcloneProcess['run']>[2], ordinary = false, mirror?: Mirror) {
    if (mirror?.initialized && this.moves.blocked(mirror.id)) throw new FileError('uncertain');
    const direct = mirror && this.direct.has(mirror.id) ? mirror : undefined;
    // Ordinary scans share a directly bound directory with Obsidian. Explicit
    // recovery keeps the native fence and the existing legacy application rules.
    const shared = direct && ordinary && !direct.blocker &&
      this.overlay.filesystemGate(direct.id) === 'ready';
    const run = async () => {
      if (direct) await this.local(direct, { interrupted: direct.blocker === 'rebuild' });
      if (mirror && ordinary && !direct && !mirror.blocker && !mirror.failure) this.scanningNotes.add(mirror.id);
      if (shared) this.sharedScan = direct.id;
      this.nativeRunning = true;
      try { return await this.worker.run(direct ? [...args, ...stageExcludes] : args, capture, report); }
      finally {
        if (mirror) this.scanningNotes.delete(mirror.id);
        this.sharedScan = null;
        this.nativeRunning = false;
        await Promise.allSettled([...this.directoryReads]);
      }
    };
    return direct && !shared ? this.withCanonicalFence(direct, run) : run();
  }
  run(job: MirrorJob, report?: ProgressReporter) {
    return this.turn(async () => {
      const mirror = this.mirror(job.mirror.id);
      if (!mirror || mirror.folder.id !== job.mirror.folder.id) throw new CloudError('source_changed');
      this.assertCloudTurn(mirror);
      const baseline = join(this.root, 'baselines', mirror.id);
      const initial = job.kind === 'initial';
      const args = syncArguments(selectedRemote(mirror), this.localPath(mirror), baseline, initial);
      const stats = transferReporter(report);
      report?.(activity('checking'));
      if (job.kind === 'complete_initial') await this.completeInitialRegistration(mirror, args, stats);
      else if (job.kind === 'checkpoint') await this.recoverCheckpoint(mirror, args, stats);
      else if (job.kind === 'continue') await this.continueInterrupted(mirror, args, stats);
      else if (initial) {
        if (mirror.initialized || mirror.phase !== 'running' || !mirror.enabled) throw new CloudError('busy');
        await this.admitMirrorJob(mirror);
        if (!mirror.enabled) throw new CloudError('busy');
        await this.worker.withFiles(() => prepareDirectories(this.localPath(mirror), baseline));
        await this.nativeCommand(args, false, stats, false, mirror);
        await writeFile(join(baseline, 'initialized'), '1', { mode: 0o600 });
        await this.registerMirror(mirror);
      } else {
        if (mirror.blocker) throw new CloudError('recovery_required');
        if (!mirror.initialized || mirror.phase !== 'running' || !mirror.enabled) throw new CloudError('busy');
        await this.ordinary(mirror, args, baseline, stats);
      }
      report?.(activity('verifying'));
    });
  }
  private async ordinary(mirror: Mirror, args: string[], baseline: string, report?: Parameters<RcloneProcess['run']>[2]) {
    const id = mirror.id;
    if (this.moves.blocked(id)) throw new FileError('uncertain');
    this.verifyBoundRoot(mirror);
    if (await this.checkpoints.needsRecovery(id, baseline)) throw new CloudError('recovery_required', {
      kind: 'checkpoint_recovery', stage: 'baseline', dispatched: false, command: null,
    });
    await this.local(mirror, { requireBinding: true });
    if (this.nativeBlocked.get(id) === 'native_failure' && mirror.blocker === null) this.nativeBlocked.delete(id);
    await this.quantum();
    if (mirror.blocker || this.nativeBlocked.has(id) || this.overlay.hasUnresolvedJournals(id)) throw new CloudError('recovery_required');
    await this.admitMirrorJob(mirror);
    if (!mirror.enabled) throw new CloudError('busy');
    const eligible = this.overlay.beforeRun(id);
    let succeeded = false;
    let commandEvidence: ReturnType<typeof evidence> = null;
    let commandId: string | null = null;
    try {
      const output = await this.nativeCommand(args, false, report, true, mirror);
      this.checkpoints.clearVerified(id);
      this.offlineAuthorized.delete(id);
      succeeded = true; return output;
    }
    catch (error) {
      commandEvidence = evidence(error);
      commandId = error instanceof CloudError ? error.commandId : null;
      if (id && error instanceof CloudError && ['recovery_required', 'capacity', 'configuration', 'invalid_selection'].includes(error.category)) this.nativeBlocked.set(id, 'native_failure');
      if (evidence(error)?.kind === 'command_start') throw new AccountUnavailable('unavailable', evidence(error), commandId);
      if (category(error) === 'sync_failed') await this.corroborate(error, true);
      throw error;
    } finally {
      if (eligible.length) {
        try { await this.overlay.afterRun(this.localPath(this.mirror(id)!), id, eligible, succeeded); }
        catch (error) {
          this.nativeBlocked.set(id, 'uncertain');
          throw new CloudError('recovery_required', {
            kind: 'post_run_reconcile', reason: error instanceof FileError && error.category === 'uncertain' ? 'uncertain' : 'unavailable',
            command: commandEvidence?.kind === 'post_run_reconcile' || commandEvidence?.kind === 'checkpoint_recovery' ? commandEvidence.command : commandEvidence,
          }, commandId);
        }
      }
    }
  }
  private async recoverCheckpoint(mirror: Mirror, args: string[], report?: Parameters<RcloneProcess['run']>[2]) {
    if (!mirror.initialized || !mirror.enabled || mirror.blocker !== 'rebuild' || mirror.phase !== 'running' || mirror.recoveryHold) throw new CloudError('recovery_required');
    const pending = () => {
      if (!this.ready || this.storageBlocked || this.blocked.has(mirror.id) || this.nativeBlocked.get(mirror.id) === 'uncertain' ||
          this.moving || this.moves.blocked(mirror.id) || this.overlay.filesystemGate(mirror.id) === 'legacy_conflict' ||
          this.overlay.beforeRun(mirror.id).length)
        throw new CloudError('recovery_required', { kind: 'checkpoint_recovery', stage: 'pending_receipts', dispatched: false, command: null });
    };
    pending();
    await this.withCanonicalFence(mirror, async () => {
      const validate = async (afterDispatch = false) => {
        pending();
        const current = this.mirror(mirror.id);
        if (!current || !afterDispatch && !current.enabled || current.folder.id !== mirror.folder.id || !this.state().connected) throw new CloudError('busy');
        await this.admitMirrorJob(mirror, afterDispatch);
        await this.local(current, { interrupted: true, requireBinding: true });

      };
      try {
        await this.checkpoints.recover(mirror.id, args, (command, output, stats) => this.nativeCommand(command, output, stats ?? report, false, mirror), validate);
        this.nativeBlocked.delete(mirror.id);
      } catch (error) {
        if (evidence(error)?.kind === 'checkpoint_recovery' && this.checkpoints.status(mirror.id)?.phase === 'blocked')
          this.nativeBlocked.set(mirror.id, 'uncertain');
        throw error;
      }
    });
  }
  private async continueInterrupted(mirror: Mirror, args: string[], report?: Parameters<RcloneProcess['run']>[2]) {
    if (!this.ready || this.storageBlocked || !mirror.initialized || mirror.recoveryHold?.dispatched || mirror.blocker !== 'rebuild' || mirror.phase !== 'running') throw new CloudError('recovery_required');
    // The service persisted the existing rebuild fence BEFORE this turn.
    // Already-entered saves must drain through the final publication guard.
    await Promise.allSettled([...this.entered]);
    await this.admitMirrorJob(mirror);
    const root = await this.local(mirror, { interrupted: true });
    const held = await this.overlay.interruptedCopies(root, mirror.id).catch(() => { throw new CloudError('recovery_required'); });
    try {
      const output = await this.nativeCommand(args, false, report, false, mirror);
      await this.local(mirror, { interrupted: true });
      // Validate EVERY held head before collision capture or retirement. In
      // particular canonical D alongside B/C is not a verified conflict.
      await this.overlay.interruptedCopies(root, mirror.id, held);
      await this.overlay.afterRun(root, mirror.id, this.overlay.beforeRun(mirror.id), true);
      this.nativeBlocked.delete(mirror.id); this.blocked.delete(mirror.id);
      return output;
    } catch (error) {
      this.nativeBlocked.set(mirror.id, 'uncertain');
      if (error instanceof CloudError) throw error;
      throw new CloudError('recovery_required', { kind: 'post_run_reconcile', reason: error instanceof FileError && error.category === 'uncertain' ? 'uncertain' : 'unavailable', command: null });
    }
  }
  private async quantum() {
    // Maintenance closes new server admission. Already admitted local saves
    // still need their application turn before the maintenance drain settles.
    if (!this.ready || this.closed) return;
    const start = performance.now(); let count = 0;
    const pending = this.overlay.pending();
    const mirrors = [...new Set(pending.map(p => p.mirrorId))].sort();
    const ordered: typeof pending = [];
    let cursor = this.lastMirror ? (mirrors.indexOf(this.lastMirror) + 1) % (mirrors.length || 1) : 0;
    while (ordered.length < pending.length && mirrors.length) {
      for (let i = 0; i < mirrors.length; i++) {
        const id = mirrors[(cursor + i) % mirrors.length];
        const item = pending.find(p => p.mirrorId === id && !ordered.includes(p));
        if (item) ordered.push(item);
      }
      cursor = (cursor + 1) % mirrors.length;
    }
    for (const item of ordered) {
      if (count >= 16 || performance.now() - start >= 1000) break;
      const mirror = this.mirror(item.mirrorId);
      if (!mirror || this.blocked.has(item.mirrorId) || this.nativeBlocked.has(item.mirrorId) || ['rebuild', 'initialization', 'configuration', 'capacity'].includes(mirror.blocker ?? '') || !(await this.availability(item.mirrorId)).available) continue;
      let entered = false;
      try {
        await this.worker.withFiles(() => {
          entered = true;
          return this.overlay.apply(this.localPath(mirror), mirror.id, item.path);
        });
        count++; this.lastMirror = mirror.id;
      } catch (error) {
        // The startup prerequisite probe may still own a child. No file operation
        // entered, so the durable head is ready for the next native turn.
        if (!entered && error instanceof CloudError && error.category === 'busy' && this.overlay.scanNote(item.mirrorId, item.path)) continue;
        this.nativeBlocked.set(item.mirrorId, 'uncertain');
        this.diagnose('file_apply', error instanceof FileError ? error.category : error instanceof CloudError ? error.category : 'unavailable', { evidence: null, ...(error instanceof FileApplicationError ? { application: { stage: error.stage, outcome: error.outcome } } : { application: { stage: 'native_lock', outcome: 'uncertain' } }) });
      }
    }
    // Yield to an already queued native command. A fresh idle wake receives
    // another bounded turn; a blocked path cannot spin indefinitely.
    if (count && this.overlay.pending().length) this.wake();
  }
  private scheduleMaintenance() {
    if (this.maintenanceScheduled || this.maintenance || !this.ready || this.closed || this.storageBlocked) return;
    this.maintenanceScheduled = true;
    setImmediate(() => {
      this.maintenanceScheduled = false;
      if (!this.ready || this.closed || this.storageBlocked) return;
      let more = false;
      this.maintenance = this.overlay.maintain(64).then(result => {
        more = result.examined === 64;
      }).catch(error => {
        this.storageBlocked = true;
        this.diagnose('file_maintenance', error instanceof FileError ? error.category : 'unavailable');
      }).finally(() => {
        this.maintenance = null;
        if (more) this.scheduleMaintenance();
      });
    });
  }
  wake() {
    this.scheduleMaintenance();
    if (this.wakeScheduled || !this.ready || this.closed) return;
    this.wakeScheduled = true;
    setImmediate(() => { this.wakeScheduled = false; if (!this.closed) void this.turn(async () => {}).catch(() => {}); });
  }
  // Existing client Retry invokes this before changing service enablement.
  // Recheck under native exclusivity; never infer safety from a warning category.
  async recoverUnapplied(id: string) {
    if (this.nativeBlocked.get(id) !== 'uncertain') return;
    return this.idleFiles(async () => {
      const checkedMirror = () => {
        const mirror = this.mirror(id);
        if (!this.ready || this.closed || this.storageBlocked || this.blocked.has(id) || this.moving || this.moves.blocked(id) ||
          !mirror || mirror.enabled || mirror.phase !== 'failed' || mirror.failure !== 'interrupted' || mirror.blocker !== null) throw new CloudError('recovery_required');
        return mirror;
      };
      try {
        const root = await this.local(checkedMirror());
        const paths = await this.overlay.proveUnapplied(root, id);
        for (const path of paths) {
          if (this.closed) throw new CloudError('interrupted');
          await this.local(checkedMirror());
          // apply retains its own immediate identity/CAS and durable journal.
          if (await this.overlay.apply(root, id, path) !== 'applied') throw new FileError('uncertain');
        }
        await this.local(checkedMirror());
        checkedMirror();
        if (this.closed || this.overlay.hasUnresolvedJournals(id) || this.overlay.pending().some(p => p.mirrorId === id)) throw new FileError('uncertain');
        this.nativeBlocked.delete(id);
      } catch (error) {
        this.nativeBlocked.set(id, 'uncertain');
        this.diagnose('file_application_recovery', error instanceof FileError ? error.category : error instanceof CloudError ? error.category : 'unavailable', { evidence: null, application: error instanceof FileApplicationError ? { stage: error.stage, outcome: error.outcome } : { stage: 'reconcile', outcome: 'uncertain' } });
        throw new CloudError('recovery_required');
      }
    });
  }
  activity() {
    return { nativeRunning: this.nativeRunning, localOperations: this.entered.size, turnsPending: this.turnsPending,
      busy: this.closed || !this.ready || this.nativeRunning || this.entered.size > 0 || this.turnsPending > 0 || this.directoryReads.size > 0 || this.moving || this.wakeScheduled || this.maintenanceScheduled || this.maintenance !== null };
  }
  canRestoreScheduling(id: string) {
    return this.ready && !this.closed && !this.persistedOnly && !this.storageBlocked && !this.blocked.has(id) &&
      !this.nativeBlocked.has(id) && !this.moves.blocked(id) && !this.overlay.hasUnresolvedJournals(id);
  }
  pendingAgeMs(id: string) { return this.overlay.pendingAgeMs(id); }
  applicationBlocker(id: string) { return this.nativeBlocked.get(id) === 'uncertain' ? 'application_uncertain' as const : this.mirror(id)?.blocker === 'rebuild' || this.nativeBlocked.has(id) ? 'native_recovery' as const : null; }
  requestStop() {
    this.closed = true; this.ready = false;
    this.worker.requestStop();
  }
  stop(): Promise<void> {
    this.requestStop();
    return this.stopped ??= (async () => {
      await Promise.allSettled([...this.entered]);
      await this.queue;
      await this.maintenance;
      await this.worker.stop();
    })();
  }
}
