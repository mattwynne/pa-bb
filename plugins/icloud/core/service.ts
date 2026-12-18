import { isDeepStrictEqual } from 'node:util';
import { attentionSnapshot, emptyAttention, loadAttention, verifiedDate, DAY } from './attention.ts';
import { AccountUnavailable, CloudError, FolderIdentityChanged, category, evidence, failureEvidence, emptyState, activity } from './ports.ts';
import type { CloudProvider, StateRepository, State, CloudFolder, Mirror, SyncProgress, ProgressReporter, Diagnose, Failure, FailureEvidence, Blocker } from './ports.ts';
import { progressSnapshot } from './progress.ts';
import { SyncDiagnostics, syncFailureSummarySchema } from './diagnostics.ts';
import type { RunHistoryRepository, HistoryInput } from './diagnostics.ts';
import { maintenanceRecord } from './maintenance.ts';
import { canReplaceAfterCloudDeletion } from './fresh-mirror.ts';
import type { MaintenanceRecord } from './maintenance.ts';

class RunStartError extends CloudError {
  constructor() { super('unavailable'); }
}
const MAX_RETRY_ATTEMPTS = 8;
const MAX_RETRY_DELAY = 30 * 60_000;
const MAX_ACCOUNT_DELAY = 15 * 60_000;

export class ICloudSync {
  private state: State = emptyState();
  private connectionCheck: 'unknown' | 'verified' | 'unavailable' = 'unknown';
  private progress = new Map<string, SyncProgress>();
  private busy = false;
  private syncing = false;
  private controls: Promise<unknown> = Promise.resolve();
  private controlsPending = 0;
  private saving: Promise<void> = Promise.resolve();
  private attentionWrites: Promise<unknown> = Promise.resolve();
  private inlineWindows = new Map<string, number>();
  private stopped = false;
  private completingInitial: string | null = null;
  private stopping: Promise<void> | null = null;
  private current: Promise<unknown> | null = null;
  private discovered = new Map<string, CloudFolder>();
  private history: SyncDiagnostics;
  private maintenanceWriting = false;
  private maintenanceUncertain = false;
  private connectionRestorePending = false;
  private lastScheduled: string | null = null;
  // Called after each successful ordinary scan, so consumers can act on what it brought in.
  onSynced: (mirrorId: string) => void = () => {};
  constructor(private provider: CloudProvider, private repository: StateRepository,
    private clock: () => string, private id: () => string,
    private diagnose: Diagnose, history?: RunHistoryRepository, elapsed = () => performance.now()) {
    this.history = new SyncDiagnostics(history, clock, elapsed, diagnose);
  }
  async readPersistedState() {
    const state = await this.repository.load() ?? emptyState();
    if (state.maintenance !== undefined) {
      const parsed = maintenanceRecord.safeParse(state.maintenance);
      if (!parsed.success) throw new CloudError('unavailable');
      state.maintenance = parsed.data;
    }
    state.lastSignInCompletedAt = verifiedDate(state.lastSignInCompletedAt, Date.parse(this.clock()));
    state.attentionState = loadAttention(state.attentionState, Date.parse(this.clock()));
    // Authentication continuations live only inside the provider instance.
    state.challenge = null;
    if (state.accountRetry) {
      const { attempts, after } = state.accountRetry;
      if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > MAX_RETRY_ATTEMPTS || !Number.isSafeInteger(after) || after < 0) delete state.accountRetry;
      else state.accountRetry.after = Math.min(after, Date.parse(this.clock()) + MAX_ACCOUNT_DELAY);
    }
    if (state.accountBindingBlocked !== true) delete state.accountBindingBlocked;
    if (state.accountRetry || state.accountBindingBlocked) this.connectionCheck = 'unavailable';
    for (const mirror of state.mirrors) {
      // The field is deliberately additive: old records are accepted without a
      // migration framework, but their prior failure is never silently cleared.
      if ((mirror as Partial<Mirror>).blocker === undefined) mirror.blocker = this.blockerFor(mirror.failure, !mirror.initialized);
      if (mirror.lastFault) {
        const parsed = syncFailureSummarySchema.safeParse(mirror.lastFault);
        if (parsed.success) mirror.lastFault = parsed.data;
        else delete mirror.lastFault;
      }
      if (mirror.recoveryHold) {
        const proof = failureEvidence(mirror.recoveryHold);
        mirror.recoveryHold = proof?.kind === 'checkpoint_recovery' ? proof : { kind: 'checkpoint_recovery', stage: 'identity', dispatched: true, command: null };
      }
      if (mirror.retry) {
        const { attempts, after } = mirror.retry;
        if (!Number.isInteger(attempts) || attempts < 1 || attempts > MAX_RETRY_ATTEMPTS ||
            !Number.isSafeInteger(after) || after < 0) {
          delete mirror.retry;
          if (mirror.initialized && mirror.blocker === null) mirror.blocker = 'retry_exhausted';
        } else if (after > Date.parse(this.clock()) + MAX_RETRY_DELAY) {
          // A backwards wall-clock adjustment cannot defer work indefinitely.
          mirror.retry.after = Date.parse(this.clock()) + MAX_RETRY_DELAY;
        }
      }
    }
    this.state = state;
  }
  async start() {
    await this.readPersistedState();
    await this.history.start();
    for (const mirror of this.state.mirrors.filter(item => item.phase === 'running')) {
      mirror.phase = 'failed'; if (mirror.blocker !== 'rebuild' || mirror.failure === null) mirror.failure = 'interrupted';
      mirror.blocker = mirror.initialized ? mirror.blocker : 'initialization';
      if (!mirror.initialized) mirror.enabled = false;
      this.diagnose('restart', 'interrupted');
    }
    await this.save();
    // Remote Apple listing must not hold startup or ordinary local file admission.
  }
  restoreConnection() {
    if (!this.cloudReady) return;
    this.connectionRestorePending = true;
    setImmediate(() => {
      this.connectionRestorePending = false;
      if (this.stopped || !this.cloudReady) return;
      void this.exclusive(async () => {
        await this.probeAccount('restore_connection');
      }).catch(error => this.diagnose('restore_connection', category(error), { evidence: evidence(error) }));
    });
  }
  get currentState(): Readonly<State> { return this.state; }
  get cloudReady() { return this.state.connected && !this.state.accountRetry && !this.state.accountBindingBlocked && !this.maintenanceHeld; }
  status() { return { ...(this.state.accountRetry ? { accountRetry: { ...this.state.accountRetry } } : {}), ...(this.state.accountBindingBlocked ? { accountBindingBlocked: true as const } : {}), connected: this.state.connected, challenge: this.state.challenge, connectionCheck: this.connectionCheck, lastSignInCompletedAt: verifiedDate(this.state.lastSignInCompletedAt, Date.parse(this.clock())), attention: this.attention(), mirrors: this.state.mirrors.map(mirror => ({ ...structuredClone(mirror), completingInitial: this.completingInitial === mirror.id, recoveryPending: !this.maintenanceHeld && this.state.connected && mirror.enabled && mirror.initialized && mirror.blocker === 'rebuild' && !mirror.recoveryHold && !!this.provider.recoverCheckpoint, retryPending: !this.maintenanceHeld && this.state.connected && mirror.enabled && mirror.initialized && mirror.phase === 'failed' && mirror.blocker === null, recovering: mirror.phase === 'running' && mirror.failure !== null, progress: mirror.phase === 'running' || this.completingInitial === mirror.id ? structuredClone(this.progress.get(mirror.id) ?? activity('checking')) : null })) }; }
  activity() { return { busy: this.stopped || this.busy || this.controlsPending > 0 || this.maintenanceWriting || this.connectionRestorePending, admissionPaused: this.maintenanceHeld || this.state.mirrors.every(m => !m.enabled || m.phase === 'retained') }; }
  get maintenanceHeld() { return this.maintenanceWriting || this.maintenanceUncertain || !!this.state.maintenance?.hold; }
  maintenanceStatus() {
    const hold = this.state.maintenance?.hold;
    return {
      runId: hold?.runId ?? null,
      previouslyEnabled: hold?.enabledIds.length ?? 0,
      lastRestore: this.state.maintenance?.lastRestore ?? null,
      persistence: this.maintenanceUncertain ? 'unconfirmed' as const : this.maintenanceWriting ? 'writing' as const : 'confirmed' as const,
    };
  }
  pauseMaintenance(runId: string) {
    const previous = this.state.maintenance;
    if (this.maintenanceUncertain) throw new CloudError('unavailable');
    if (previous?.hold?.runId === runId) return;
    if (this.maintenanceHeld || previous?.lastRestore?.runId === runId) throw new CloudError('busy');
    const enabledIds = this.state.mirrors.filter(mirror => mirror.enabled && mirror.phase !== 'retained').map(mirror => mirror.id);
    return this.saveMaintenance({ hold: { runId, enabledIds }, lastRestore: previous?.lastRestore ?? null });
  }
  restoreMaintenance(runId: string, canRestore: (mirror: Mirror) => boolean) {
    const previous = this.state.maintenance;
    if (this.maintenanceUncertain) throw new CloudError('unavailable');
    if (!previous?.hold && previous?.lastRestore?.runId === runId) return;
    if (previous?.hold?.runId !== runId || this.activity().busy) throw new CloudError('busy');
    const ownedIds = new Set(previous.hold.enabledIds);
    const restored = this.state.mirrors.filter(mirror => ownedIds.has(mirror.id) && mirror.enabled &&
      mirror.phase !== 'retained' && mirror.phase !== 'failed' && mirror.failure === null && mirror.blocker === null &&
      this.state.connected && canRestore(mirror));
    const restoredIds = new Set(restored.map(mirror => mirror.id));
    // The hold overrides scheduling without erasing the user's enablement or
    // hiding an in-flight failure. Close ineligible folders before lifting it.
    const close = (state: State) => {
      for (const mirror of state.mirrors) {
        if (mirror.phase === 'retained' || restoredIds.has(mirror.id) || !mirror.enabled) continue;
        this.pauseMirror(mirror);
      }
    };
    return this.saveMaintenance({ hold: null, lastRestore: { runId, restored: restored.length, leftPaused: ownedIds.size - restored.length } }, close);
  }
  private async saveMaintenance(record: MaintenanceRecord, apply: (state: State) => void = () => {}) {
    if (!maintenanceRecord.safeParse(record).success) throw new CloudError('unavailable');
    this.maintenanceWriting = true;
    const task = this.saving.catch(() => {}).then(async () => {
      const previous = this.state.maintenance;
      const next = structuredClone(this.state);
      next.maintenance = record;
      apply(next);
      try { await this.repository.save(next); }
      catch {
        // The write may have committed before the error. Read back within the
        // same save queue before allowing any other state snapshot to persist.
        this.diagnose('maintenance_write', 'unavailable');
        const persisted = await this.repository.load().then(state => state ? state.maintenance : null, () => null);
        if (!isDeepStrictEqual(persisted, record)) {
          this.maintenanceUncertain = persisted === null || !isDeepStrictEqual(persisted, previous);
          throw new CloudError('unavailable');
        }
      }
      this.state.maintenance = record;
      apply(this.state);
    });
    this.saving = task;
    try { await task; } finally { this.maintenanceWriting = false; }
  }
  diagnostics(query: HistoryInput = {}) { return this.history.snapshot(query); }
  private save() {
    const task = this.saving.catch(() => {}).then(() => {
      if (this.maintenanceUncertain) throw new CloudError('unavailable');
      return this.repository.save(structuredClone(this.state));
    });
    this.saving = task; return task;
  }
  private saveRunStart(mirror: Mirror) {
    // Publish running only after its durable checkpoint. Other queued state
    // writes take their snapshots after this step, so a failed preflight cannot
    // leak a phantom running phase into a Pause or attention save.
    const task = this.saving.catch(() => {}).then(async () => {
      if (this.maintenanceUncertain) throw new CloudError('unavailable');
      const snapshot = structuredClone(this.state);
      snapshot.mirrors.find(item => item.id === mirror.id)!.phase = 'running';
      await this.repository.save(snapshot);
      if (mirror.blocker !== 'reconnect') mirror.phase = 'running';
    });
    this.saving = task; return task;
  }
  private saveRecovered(mirror: Mirror) {
    const task = this.saving.catch(() => {}).then(async () => {
      if (this.maintenanceUncertain || this.stopped) throw new CloudError('unavailable');
      const snapshot = structuredClone(this.state);
      const next = snapshot.mirrors.find(item => item.id === mirror.id)!;
      next.lastSuccess = this.clock(); next.failure = null; next.blocker = null;
      next.phase = next.enabled ? 'ready' : 'paused'; next.preserveConflicts = true;
      delete next.retry; delete next.recoveryHold;
      await this.repository.save(snapshot);
      const enabled = mirror.enabled;
      Object.assign(mirror, next, { enabled, phase: enabled ? 'ready' : 'paused' });
      delete mirror.retry; delete mirror.recoveryHold;
    });
    this.saving = task;
    return task;
  }
  private attention() {
    const now = Date.parse(this.clock());
    const item = attentionSnapshot(this.state.attentionState ?? emptyAttention(), this.state.lastSignInCompletedAt, now);
    return item ? { ...item, inlineVisible: [...this.inlineWindows.values()].some(until => until > now) } : null;
  }
  attentionPresence(windowId: string, visible: boolean) {
    if (this.stopped) return;
    const now = Date.parse(this.clock());
    for (const [id, until] of this.inlineWindows) if (until <= now) this.inlineWindows.delete(id);
    if (!visible) this.inlineWindows.delete(windowId);
    else if (this.inlineWindows.size < 32 || this.inlineWindows.has(windowId)) this.inlineWindows.set(windowId, now + 45_000);
  }
  // Attention writes deliberately do not acquire the native-operation mutex.
  attentionAction(generation: string, action: 'claim' | 'snooze'): Promise<boolean> {
    if (this.stopped) return Promise.reject(new CloudError('busy'));
    const task = this.attentionWrites.catch(() => {}).then(async () => {
      const current = this.attention();
      if (!current || current.generation !== generation || current.snoozedUntil) return false;
      const state = this.state.attentionState!;
      const now = Date.parse(this.clock());
      const deliveredAt = verifiedDate(state.deliveredAt, now);
      // Same-stage delivery is at most daily, even across reminder-generation
      // rollover. Unknown legacy delivery times cannot suppress indefinitely.
      const deliveredRecently = state.deliveredGeneration?.startsWith(`${current.stage}:`) && deliveredAt && now - Date.parse(deliveredAt) < DAY;
      if (action === 'claim' && (deliveredRecently || [...this.inlineWindows.values()].some(until => until > now))) return false;
      const before = structuredClone(state);
      if (action === 'snooze') { state.snoozedUntil = new Date(now + DAY).toISOString(); state.snoozedStage = current.stage; state.deliveredGeneration = null; }
      else { state.deliveredGeneration = generation; state.deliveredAt = new Date(now).toISOString(); }
      try { await this.save(); return true; }
      catch {
        // Connection rejection can advance this same object while persistence waits.
        if (this.state.attentionState === state && state.issue === before.issue && state.revision === before.revision) this.state.attentionState = before;
        this.diagnose('attention_write', 'unavailable'); throw new CloudError('unavailable');
      }
    });
    this.attentionWrites = task; return task;
  }
  private delayAccount() {
    const attempts = Math.min(MAX_RETRY_ATTEMPTS, (this.state.accountRetry?.attempts ?? 0) + 1);
    this.state.accountRetry = { attempts, after: Date.parse(this.clock()) + Math.min(MAX_ACCOUNT_DELAY, 60_000 * 2 ** (attempts - 1)) };
    this.connectionCheck = 'unavailable';
  }
  private noteAccountFailure(error: unknown) {
    const failure = error instanceof AccountUnavailable ? error.accountFailure : category(error);
    if (failure === 'authentication') this.connectionFailure(failure);
    else if (error instanceof AccountUnavailable && failure === 'source_changed') {
      this.state.accountBindingBlocked = true;
      delete this.state.accountRetry;
      this.connectionCheck = 'unavailable';
    } else if (failure === 'provider_rejected' || error instanceof AccountUnavailable) {
      if (!this.state.accountRetry || Date.parse(this.clock()) >= this.state.accountRetry.after) this.delayAccount();
    } else return false;
    return true;
  }
  recordAccountFailure(error: unknown) {
    if (this.noteAccountFailure(error)) return this.save();
  }
  private async probeAccount(stage: string) {
    try {
      if (this.state.accountRetry) await this.provider.checkAvailability();
      await this.provider.verifyConnection();
      this.connectionCheck = 'verified';
      if (this.state.accountRetry) { delete this.state.accountRetry; await this.save(); }
      return true;
    } catch (error) {
      const failure = category(error);
      if (failure === 'busy' || failure === 'interrupted') return false;
      if (!this.noteAccountFailure(error)) this.delayAccount();
      this.diagnose(stage, failure, { evidence: evidence(error) });
      await this.save();
      return false;
    }
  }
  private connectionFailure(failure: Failure) {
    if (failure !== 'authentication') return;
    this.connectionCheck = 'unavailable';
    delete this.state.accountRetry;
    const state = this.state.attentionState!;
    if (state.issue !== failure) { state.issue = failure; state.revision = (state.revision + 1) % Number.MAX_SAFE_INTEGER; }
    this.state.connected = false;
    this.requireResume(failure);
  }
  private folder(id: string) {
    const matches = this.state.mirrors.filter(item => item.id === id);
    if (matches.length !== 1) throw new CloudError('invalid_selection');
    return matches[0];
  }
  private exclusive<T>(operation: () => Promise<T>, syncing = false): Promise<T> {
    if (this.busy || this.controlsPending || this.stopped) return Promise.reject(new CloudError('busy'));
    this.busy = true; this.syncing = syncing;
    const task = operation().finally(() => { this.busy = false; this.syncing = false; this.current = null; });
    this.current = task; return task;
  }
  // Folder metadata and directory-only reads do not own a native sync turn.
  // Account/config changes remain exclusive; state snapshots still save in order.
  private control<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopped || (this.busy && !this.syncing) || this.controlsPending >= 32) return Promise.reject(new CloudError('busy'));
    this.controlsPending++;
    const task = this.controls.catch(() => {}).then(() => {
      if (this.stopped) throw new CloudError('busy');
      return operation();
    }).finally(() => { this.controlsPending--; });
    this.controls = task; return task;
  }
  async checkAvailability() { return this.provider.checkAvailability(); }
  private requireResume(failure: Failure = 'authentication') {
    // Authorization belongs to the account, not just the first folder that
    // encountered expiry. Preserve Pause/Disconnect and stronger safety stops.
    for (const mirror of this.state.mirrors) {
      if (!mirror.enabled || !mirror.initialized || mirror.phase === 'retained' || mirror.blocker !== null || mirror.failure !== null) continue;
      mirror.phase = 'failed'; mirror.failure = failure; mirror.blocker = 'reconnect';
    }
  }
  connect(credentials: { account: string; password: string }) {
    return this.exclusive(async () => {
      const previous = structuredClone(this.state), previousCheck = this.connectionCheck;
      this.requireResume();
      this.connectionCheck = 'unknown'; this.state.connected = false; this.state.challenge = null; this.discovered.clear();
      await this.save();
      try { return await this.applyConnection(await this.provider.connect(credentials)); }
      catch (error) {
        const failure = category(error);
        if (failure === 'invalid_selection') { this.state = previous; this.connectionCheck = previousCheck; }
        else this.noteAccountFailure(error);
        await this.save();
        this.diagnose('connect', failure, { evidence: evidence(error) });
        throw new CloudError(failure);
      }
    });
  }
  answerChallenge(answer: string) {
    return this.exclusive(async () => {
      if (!this.state.challenge) throw new CloudError('authentication');
      try { return await this.applyConnection(await this.provider.answerChallenge(answer)); }
      catch (error) { this.noteAccountFailure(error); await this.save(); this.diagnose('challenge', category(error), { evidence: evidence(error) }); throw new CloudError(category(error)); }
    });
  }
  private async applyConnection(result: Awaited<ReturnType<CloudProvider['connect']>>) {
    this.state.connected = result.connected; this.state.challenge = result.connected ? null : result.challenge;
    this.connectionCheck = result.connected ? 'verified' : 'unknown';
    if (result.connected) {
      // Provider returns connected only after the protected flow's verification read.
      this.state.lastSignInCompletedAt = verifiedDate(this.clock(), Date.parse(this.clock()));
      this.state.attentionState = emptyAttention();
      delete this.state.accountRetry;
      delete this.state.accountBindingBlocked;
      if (result.verifiedBinding) for (const mirror of this.state.mirrors) {
        if (!mirror.enabled || !mirror.initialized || mirror.blocker !== 'reconnect' ||
            mirror.recoveryHold || !this.provider.canResumeAfterSignIn?.(mirror)) continue;
        Object.assign(mirror, { phase: 'ready', blocker: null, failure: null });
        delete mirror.retry;
      }
    }
    await this.save(); return this.status();
  }
  browse(parent: string | null) {
    return this.control(async () => {
      if (!this.state.connected) throw new CloudError('authentication');
      if (parent !== null && !this.discovered.has(parent)) throw new CloudError('invalid_selection');
      try {
        const folders = await this.provider.listFolders(parent); this.connectionCheck = 'verified';
        for (const folder of folders) this.discovered.set(folder.id, folder);
        return folders;
      } catch (error) { this.connectionCheck = 'unavailable'; await this.recordAccountFailure(error); this.diagnose('browse', category(error), { evidence: evidence(error) }); throw new CloudError(category(error)); }
    });
  }
  select(folderId: string) {
    return this.control(async () => {
      if (!this.state.connected) throw new CloudError('authentication');
      const folder = this.discovered.get(folderId);
      if (!folder || this.state.mirrors.length >= 20 || this.state.mirrors.some(m => m.phase !== 'retained' && (m.folder.id === folder.id || m.folder.ancestors.includes(folder.id) || folder.ancestors.includes(m.folder.id)))) throw new CloudError('invalid_selection');
      const mirror: Mirror = { id: this.id(), folder, initialized: false, enabled: false, phase: 'paused', lastSuccess: null, failure: null, blocker: null };
      this.state.mirrors.push(mirror); await this.save(); return this.status();
    });
  }
  private checkCloudAdmission() {
    if (!this.state.connected) throw new CloudError('authentication');
    if (this.state.accountBindingBlocked) throw new CloudError('source_changed');
    if (this.state.accountRetry || this.maintenanceHeld) throw new CloudError('busy');
  }
  enable(id: string, resumeOnly = false) {
    const target = () => {
      this.checkCloudAdmission();
      const mirror = this.folder(id);
      if (mirror.phase === 'retained') throw new CloudError('invalid_selection');
      if (mirror.blocker !== null && mirror.blocker !== 'reconnect') throw new CloudError('recovery_required');
      if (resumeOnly && (!mirror.initialized || !(
        (mirror.phase === 'paused' && !mirror.enabled && mirror.failure === null && mirror.blocker === null) ||
        (mirror.phase === 'failed' && mirror.blocker === 'reconnect')
      ))) {
        throw new CloudError(mirror.phase === 'running' ? 'busy' : 'invalid_selection');
      }
      return mirror;
    };
    // Admit the user's intent now; the existing worker performs preparation or
    // retry on its next turn, never a second concurrent native command.
    if (this.busy && this.syncing) return this.control(async () => {
      const mirror = target();
      if (this.progress.has(id)) throw new CloudError('recovery_required');
      mirror.enabled = true; mirror.blocker = null;
      delete mirror.retry;
      if (mirror.failure === null) mirror.phase = 'ready';
      await this.save(); return this.status();
    });
    return this.exclusive(async () => {
      const mirror = target();
      if (!mirror.initialized) {
        mirror.enabled = true;
        mirror.phase = 'ready';
        await this.run(mirror, true);
      }
      else {
        mirror.enabled = true; mirror.blocker = null; delete mirror.retry; await this.save();
        if (mirror.failure !== null) await this.run(mirror, false);
        else { mirror.phase = 'ready'; await this.save(); }
      }
      return this.status();
    }, true);
  }
  retry(id: string, beforeRetry?: () => Promise<void>, manualOnly = false) {
    const target = () => {
      this.checkCloudAdmission();
      const mirror = this.folder(id);
      if (mirror.phase === 'retained') throw new CloudError('invalid_selection');
      if (!mirror.initialized || mirror.phase !== 'failed' || ![null, 'capacity', 'configuration', 'deletion_guard', 'retry_exhausted'].includes(mirror.blocker)) throw new CloudError('recovery_required');
      if (manualOnly && mirror.enabled && mirror.blocker === null) throw new CloudError('busy');
      return mirror;
    };
    return this.exclusive(async () => {
      if (beforeRetry) { target(); await beforeRetry(); }
      const mirror = target();
      // Explicit retry is also the conservative upgrade path for a legacy
      // failed initialized mirror. It always takes the ordinary native
      // bisync path; it never resyncs or clears the old outcome in advance.
      const prior = structuredClone(mirror);
      mirror.enabled = true; mirror.blocker = null; delete mirror.retry; await this.save();
      await this.run(mirror, false, false, false, prior);
      return this.status();
    }, true);
  }
  continueInterrupted(id: string) {
    return this.exclusive(async () => {
      this.checkCloudAdmission();
      const mirror = this.folder(id);
      if (!mirror.initialized || mirror.phase !== 'failed' || mirror.blocker !== 'rebuild' || !this.provider.continueInterrupted) throw new CloudError('recovery_required');
      if (mirror.recoveryHold?.dispatched) throw new CloudError('recovery_required');
      // Keep enabled exactly as the user left it. This is not Resume, Retry,
      // conflict resolution or permission to clear the durable recovery fence.
      await this.run(mirror, false, true);
      return this.status();
    }, true);
  }
  completeInitialRegistration(id: string) {
    return this.exclusive(async () => {
      const mirror = this.folder(id);
      if (mirror.initialized || mirror.enabled || mirror.phase !== 'failed' || mirror.failure !== 'source_changed' || mirror.blocker !== 'initialization' || mirror.initialCompletionAttempted || !this.provider.completeInitialRegistration) throw new CloudError('recovery_required');
      this.checkCloudAdmission();
      // Consume this explicit request durably BEFORE any possibly-applied native
      // work. A lost response/restart cannot blindly repeat it. Preserve the
      // original failure and disabled state until every check and save succeeds.
      mirror.initialCompletionAttempted = true;
      try { await this.save(); }
      catch (error) { this.diagnose('initial_completion/checking', category(error)); throw new CloudError('unavailable'); }
      this.completingInitial = id; this.progress.set(id, activity('checking'));
      let failure: Failure | null = null, proof: FailureEvidence | null = null;
      try {
        await this.history.begin('sync');
        await this.provider.completeInitialRegistration(structuredClone(mirror), value => {
          const safe = progressSnapshot(value);
          if (safe) { this.progress.set(id, safe); this.history.update(safe); }
        });
        if (this.stopped || !this.state.connected) throw new CloudError('interrupted');
        const previous = structuredClone(mirror);
        Object.assign(mirror, { initialized: true, enabled: false, phase: 'paused', failure: null, blocker: null, lastSuccess: this.clock() });
        try { await this.save(); }
        catch (error) { Object.assign(mirror, previous); throw error; }
      } catch (error) {
        failure = category(error); proof = evidence(error);
        await this.recordAccountFailure(error);
        this.diagnose(`initial_completion/${this.progress.get(id)?.stage ?? 'checking'}`, failure, this.history.context(proof));
        // Do not turn a possibly-applied command into an automatic retry or
        // replace the incident's original failure. History records this attempt.
      } finally {
        await this.history.finish(failure ? 'failed' : 'succeeded', failure, proof, failure ? this.progress.get(id)?.stage ?? 'checking' : null);
        this.progress.delete(id); this.completingInitial = null;
      }
      return this.status();
    });
  }
  pause(id: string) {
    return this.control(async () => {
      if (this.maintenanceUncertain) throw new CloudError('unavailable');
      const mirror = this.folder(id);
      if (mirror.phase === 'retained') throw new CloudError('invalid_selection');
      this.pauseMirror(mirror);
      await this.save(); return this.status();
    });
  }
  private pauseMirror(mirror: Mirror) {
    mirror.enabled = false;
    if (!['running', 'failed', 'retained'].includes(mirror.phase)) mirror.phase = 'paused';
  }
  rebuild(id: string, afterCloudDeletion = false, verifySource?: (mirror: Mirror) => Promise<void>) {
    return this.exclusive(async () => {
      this.checkCloudAdmission();
      const previous = this.folder(id);
      const eligible = afterCloudDeletion ? canReplaceAfterCloudDeletion(previous) :
        previous.phase === 'failed' && previous.blocker !== 'deletion_guard';
      if (!eligible || previous.replacementId || this.state.mirrors.length >= 20) throw new CloudError('recovery_required');
      const nextId = this.id();
      if (this.state.mirrors.some(mirror => mirror.id === nextId)) throw new CloudError('invalid_selection');
      try { await verifySource?.(structuredClone(previous)); }
      catch (error) { await this.recordAccountFailure(error); throw error; }
      if (this.maintenanceHeld || this.stopped) throw new CloudError('busy');
      this.checkCloudAdmission();

      // Record both identities before any native preparation. The replacement
      // starts disabled so an interruption cannot schedule another download.
      const next: Mirror = { id: nextId, folder: structuredClone(previous.folder), initialized: false,
        enabled: false, phase: 'failed', failure: 'interrupted', blocker: 'initialization', lastSuccess: null };
      const retained: Mirror = { ...previous, enabled: false, phase: 'retained', replacementId: next.id };
      const registration = this.saving.catch(() => {}).then(async () => {
        const snapshot = structuredClone(this.state);
        snapshot.mirrors[snapshot.mirrors.findIndex(mirror => mirror.id === id)] = retained;
        snapshot.mirrors.push(next);
        try { await this.repository.save(structuredClone(snapshot)); }
        catch {
          const saved = await this.repository.load().catch(() => undefined);
          if (!isDeepStrictEqual(saved?.mirrors, snapshot.mirrors)) throw new CloudError('unavailable');
          this.diagnose('fresh_mirror/registration', 'unavailable');
        }
        Object.assign(previous, retained);
        this.state.mirrors.push(next);
      });
      this.saving = registration;
      await registration;
      if (this.maintenanceHeld || this.stopped) throw new CloudError('busy');
      // Once the replacement has been registered, Pause can let its native
      // download drain using the same controls as any other sync.
      this.syncing = true;
      Object.assign(next, { enabled: true, phase: 'ready', failure: null, blocker: null });
      try { await this.run(next, true); }
      catch (error) {
        // Keep an unconfirmed download out of scheduling and local access.
        Object.assign(next, { enabled: false, initialized: false, phase: 'failed', failure: 'interrupted', blocker: 'initialization', lastSuccess: null });
        throw error;
      }
      return this.status();
    });
  }
  async tick(allowed = () => true) {
    const admitted = () => !this.stopped && this.state.connected && !this.maintenanceHeld && allowed();
    if (!admitted() || this.state.accountBindingBlocked) return true;
    if (this.busy || this.controlsPending) return false;
    if (this.state.accountRetry) {
      if (Date.parse(this.clock()) < this.state.accountRetry.after) return true;
      if (!await this.exclusive(() => this.probeAccount('account_recheck'))) return true;
    }
    const mirrors = this.state.mirrors.slice();
    const offset = mirrors.findIndex(mirror => mirror.id === this.lastScheduled) + 1;
    for (let i = 0; i < mirrors.length; i++) {
      if (!admitted() || this.state.accountRetry || this.state.accountBindingBlocked) break;
      if (this.busy || this.controlsPending) return false;
      const mirror = mirrors[(offset + i) % mirrors.length]!;
      if (!mirror.enabled || mirror.retry && Date.parse(this.clock()) < mirror.retry.after) continue;
      const checkpoint = mirror.initialized && mirror.phase === 'failed' && mirror.blocker === 'rebuild' &&
        !mirror.recoveryHold && !!this.provider.recoverCheckpoint;
      if (checkpoint || mirror.blocker === null && (mirror.phase === 'ready' || mirror.phase === 'failed')) {
        this.lastScheduled = mirror.id;
        try { await this.exclusive(() => this.run(mirror, !mirror.initialized, false, checkpoint), true); }
        catch (error) { if (!(error instanceof RunStartError)) throw error; }
      }
    }
    return true;
  }
  private blockerFor(failure: Failure | null, initial: boolean): Blocker | null {
    if (initial) return failure === null ? null : 'initialization';
    if (failure === 'authentication' || failure === 'provider_rejected') return 'reconnect';
    if (failure === 'configuration') return 'configuration';
    if (failure === 'capacity') return 'capacity';
    if (failure === 'deletion_guard') return 'deletion_guard';
    if (failure === 'invalid_selection') return 'configuration';
    if (failure === 'recovery_required' || failure === 'unknown') return 'rebuild';
    return null;
  }
  private assertRunConnection(mirror: Mirror) {
    if (mirror.blocker === 'reconnect') throw new CloudError(mirror.failure ?? 'authentication');
  }
  private async run(mirror: Mirror, initial: boolean, interrupted = false, checkpoint = false, prior = structuredClone(mirror)) {
    try { await this.saveRunStart(mirror); }
    catch (error) {
      this.diagnose(`${initial ? 'prepare' : 'sync'}/persist_start`, category(error));
      throw new RunStartError();
    }
    await this.history.begin(initial ? 'initial' : 'sync'); this.history.update(activity('checking'));
    this.progress.set(mirror.id, activity('checking'));
    let reporting = true; let completed = false; let failure: Failure | null = null; let proof: FailureEvidence | null = null;
    const report: ProgressReporter = value => {
      if (!reporting || mirror.phase !== 'running') return;
      const safe = progressSnapshot(value); if (safe) { this.progress.set(mirror.id, safe); this.history.update(safe); }
    };
    try {
      try {
        if (this.stopped) throw new CloudError('interrupted');
        this.assertRunConnection(mirror);
        if (checkpoint) await this.provider.recoverCheckpoint!(structuredClone(mirror), report);
        else if (interrupted) await this.provider.continueInterrupted!(structuredClone(mirror), report);
        else if (initial) await this.provider.prepareMirror(structuredClone(mirror), report);
        else await this.provider.synchronize(structuredClone(mirror), report);
        if (this.stopped) throw new CloudError('interrupted');
        // A concurrent directory read may have proved account authorization
        // invalid. A finishing child cannot silently clear that stronger stop.
        this.assertRunConnection(mirror);
        this.connectionCheck = 'verified';
        // Recorded after the provider operation returns, not proof of delivery to another device.
        if (!checkpoint) {
          mirror.initialized = true; mirror.lastSuccess = this.clock(); mirror.failure = null; mirror.blocker = null; mirror.phase = mirror.enabled ? 'ready' : 'paused';
          delete mirror.retry;
          delete mirror.recoveryHold;
        }
      } catch (error) {
        const shared = error instanceof AccountUnavailable || category(error) === 'provider_rejected';
        mirror.phase = 'failed'; mirror.failure = category(error); mirror.blocker = interrupted || checkpoint ? 'rebuild' : (error instanceof FolderIdentityChanged && !initial ? 'configuration' : this.blockerFor(mirror.failure, initial)); failure = mirror.failure; proof = evidence(error);
        const checkpointRetryable = checkpoint && proof?.kind === 'checkpoint_recovery' && !proof.dispatched &&
          (shared || ['sync_failed', 'authentication', 'provider_rejected'].includes(failure));
        if (checkpoint && failure !== 'busy' && !checkpointRetryable && !this.stopped) {
          mirror.recoveryHold = proof?.kind === 'checkpoint_recovery' ? proof : { kind: 'checkpoint_recovery', stage: 'pending_receipts', dispatched: false, command: null };
        }
        if (!shared && !initial && mirror.enabled && (mirror.blocker === null || checkpointRetryable && failure === 'sync_failed') && !this.stopped && failure !== 'busy') {
          const attempts = (mirror.retry?.attempts ?? 0) + 1;
          // The regular one-minute poll supplies the first delay. Increase the
          // interval after a repeated failure, preserving it across restarts.
          const delay = attempts === 1 ? 0 : Math.min(MAX_RETRY_DELAY, 2 ** (attempts - 1) * 60_000);
          mirror.retry = { attempts, after: Date.parse(this.clock()) + delay };
          if (attempts >= MAX_RETRY_ATTEMPTS) {
            if (checkpoint && proof?.kind === 'checkpoint_recovery') mirror.recoveryHold = proof;
            else mirror.blocker = 'retry_exhausted';
          }
        } else if (!shared && mirror.blocker !== null && failure !== 'busy') delete mirror.retry;
        const preflightFailure = shared && !(error instanceof AccountUnavailable && error.afterDispatch) &&
          failure !== 'authentication' && (!checkpoint || checkpointRetryable);
        const keepPrior = preflightFailure || failure === 'busy' && !initial && !interrupted && !checkpoint;
        const detail = this.history.context(proof);
        const commandId = error instanceof CloudError ? error.commandId : null;
        if (keepPrior) {
          const enabled = mirror.enabled && prior.enabled;
          Object.assign(mirror, prior, { enabled, phase: !enabled && prior.phase === 'ready' ? 'paused' : prior.phase });
        } else {
          if (initial) mirror.enabled = false;
          mirror.lastFault = { failure, run: detail.run ?? null, commandId, evidence: proof };
        }
        this.noteAccountFailure(error);
        this.diagnose(`${initial ? 'prepare' : 'sync'}/${this.progress.get(mirror.id)?.stage ?? 'checking'}`, failure,
          commandId ? { ...detail, commandId } : detail);
      }
      if (checkpoint && failure === null) await this.saveRecovered(mirror);
      else await this.save();
      completed = true;
      if (!failure && !initial && !interrupted && !mirror.preserveConflicts) {
        try { this.onSynced(mirror.id); } catch { /* A consumer cannot fail the scan. */ }
      }
    } catch (error) {
      if (checkpoint && failure === null) {
        // Keep scheduling fenced if the recovery receipt was verified but the
        // service failed to durably publish that it may resume.
        mirror.phase = prior.phase;
      }
      failure = category(error); proof = evidence(error); throw error;
    }
    finally {
      reporting = false;
      const failed = !completed || failure !== null;
      await this.history.finish(failed ? 'failed' : 'succeeded', failed ? failure ?? 'unknown' : null, proof, failed ? this.progress.get(mirror.id)?.stage ?? 'checking' : null);
      this.progress.delete(mirror.id);
    }
  }
  disconnect() {
    return this.exclusive(async () => {
      this.connectionCheck = 'unknown'; this.state.connected = false; this.state.challenge = null; this.discovered.clear();
      delete this.state.accountRetry;
      delete this.state.accountBindingBlocked;
      for (const mirror of this.state.mirrors) { mirror.enabled = false; if (mirror.blocker === null && mirror.phase !== 'retained') mirror.phase = 'paused'; }
      await this.save();
      try { await this.provider.disconnect(); } catch (error) { this.diagnose('disconnect', category(error), { evidence: evidence(error) }); throw new CloudError(category(error)); }
      return this.status();
    });
  }
  inventory() { return this.state.mirrors.filter(m => m.initialized || m.phase === 'retained').map(m => ({ id: m.id, name: m.folder.name, phase: m.phase, lastSuccess: m.lastSuccess })); }
  stop(): Promise<void> {
    this.stopped = true;
    return this.stopping ??= (async () => {
      this.provider.requestStop?.();
      await this.current?.catch(() => {});
      await this.controls.catch(() => {});
      await this.attentionWrites.catch(() => {});
      await this.saving.catch(() => {});
      await this.provider.stop();
    })();
  }
}
