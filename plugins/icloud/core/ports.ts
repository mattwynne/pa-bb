import type { AttentionState } from './attention.ts';
import type { MaintenanceRecord } from './maintenance.ts';
// Domain ports: no command flags, config keys, remote syntax or raw errors.
export const FAILURES = ['unavailable', 'authentication', 'provider_rejected', 'configuration', 'capacity', 'deletion_guard', 'interrupted', 'sync_failed', 'source_changed', 'busy', 'invalid_selection', 'recovery_required', 'unknown'] as const;
export type Failure = typeof FAILURES[number];
export const NATIVE_ERRORS = ['prior_listing_missing', 'final_listing_mismatch', 'listing_unreadable', 'connection_interrupted'] as const;
export type NativeError = typeof NATIVE_ERRORS[number];
export const MIRROR_SIDES = ['cloud', 'local'] as const;
export type DeletionGuardEvidence = { side: typeof MIRROR_SIDES[number]; missing: number; previous: number };
export type CommandFailureEvidence = { kind: 'command_exit'; exitCode: number | null; native?: 'retryable_abort' | 'resync_required_abort' | 'unknown_fatal'; reason?: 'listing_failure'; actionable?: NativeError; deletionGuard?: DeletionGuardEvidence } | { kind: 'command_timeout' | 'command_output_limit' | 'command_signal' | 'command_start' | 'command_stopped' };
export const CHECKPOINT_STAGES = ['identity', 'pending_receipts', 'baseline', 'native_lock', 'preview', 'transfer', 'final_verification'] as const;
export type CheckpointStage = typeof CHECKPOINT_STAGES[number];
export type FailureEvidence = CommandFailureEvidence | { kind: 'post_run_reconcile'; reason: 'uncertain' | 'unavailable'; command: CommandFailureEvidence | null }
  | { kind: 'checkpoint_recovery'; stage: CheckpointStage; dispatched: boolean; command: CommandFailureEvidence | null };
export function deletionGuardEvidence(value: unknown): DeletionGuardEvidence | undefined {
  if (!value || typeof value !== 'object') return;
  const { side, missing, previous } = value as Record<string, unknown>;
  if ((side !== 'cloud' && side !== 'local') || typeof missing !== 'number' || typeof previous !== 'number' ||
      !Number.isSafeInteger(missing) || !Number.isSafeInteger(previous) || missing < 1 || previous < missing) return;
  return { side, missing, previous };
}
function commandFailureEvidence(value: unknown): CommandFailureEvidence | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  if (input.kind === 'command_exit') {
    const deletionGuard = input.exitCode === 1 ? deletionGuardEvidence(input.deletionGuard) : undefined;
    return { kind: 'command_exit', exitCode: typeof input.exitCode === 'number' && Number.isInteger(input.exitCode) && input.exitCode >= 1 && input.exitCode <= 10 ? input.exitCode : null,
      ...(['retryable_abort', 'resync_required_abort', 'unknown_fatal'].includes(input.native as string) ? { native: input.native as 'retryable_abort' | 'resync_required_abort' | 'unknown_fatal' } : {}),
      ...(NATIVE_ERRORS.includes(input.actionable as NativeError) ? { actionable: input.actionable as NativeError } : {}),
      ...(input.reason === 'listing_failure' ? { reason: 'listing_failure' as const } : {}),
      ...(deletionGuard ? { deletionGuard } : {}) };
  }
  if (['command_timeout', 'command_output_limit', 'command_signal', 'command_start', 'command_stopped'].includes(input.kind as string)) return { kind: input.kind as Exclude<CommandFailureEvidence['kind'], 'command_exit'> };
  return null;
}
export function failureEvidence(value: unknown): FailureEvidence | null {
  if (value && typeof value === 'object' && (value as Record<string, unknown>).kind === 'checkpoint_recovery') {
    const input = value as Record<string, unknown>;
    if (!CHECKPOINT_STAGES.includes(input.stage as CheckpointStage) || typeof input.dispatched !== 'boolean') return null;
    return { kind: 'checkpoint_recovery', stage: input.stage as CheckpointStage, dispatched: input.dispatched, command: commandFailureEvidence(input.command) };
  }
  if (value && typeof value === 'object' && (value as Record<string, unknown>).kind === 'post_run_reconcile') {
    const input = value as Record<string, unknown>;
    return { kind: 'post_run_reconcile', reason: input.reason === 'uncertain' ? 'uncertain' : 'unavailable', command: commandFailureEvidence(input.command) };
  }
  return commandFailureEvidence(value);
}
export class CloudError extends Error {
  readonly category: Failure;
  readonly evidence: FailureEvidence | null;
  readonly commandId: string | null;
  constructor(category: Failure, evidence?: FailureEvidence, commandId?: string | null) {
    super(category); this.name = 'CloudError'; this.category = category; this.evidence = failureEvidence(evidence);
    this.commandId = safeCommandId(commandId);
  }
}
// An account-level read failed. Callers can back off the account without
// treating an individual mirror or its last verified local binding as broken.
export class AccountUnavailable extends CloudError {
  constructor(failure: Failure, proof?: FailureEvidence | null, commandId?: string | null,
    readonly accountFailure = failure, readonly afterDispatch = false) {
    super(failure, proof ?? undefined, commandId);
  }
}
export class FolderIdentityChanged extends CloudError {
  constructor() { super('source_changed'); }
}
export const safeCommandId = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value) ? value : null;
export type Challenge = 'verification_code' | 'trusted_device';
// Connected means the protected authentication flow and verification read succeeded.
export type Connection = { connected: true; verifiedBinding?: true } | { connected: false; challenge: Challenge };
export type CloudFolder = { id: string; name: string; ancestors: string[]; identity?: string };
export const BLOCKERS = ['reconnect', 'configuration', 'capacity', 'deletion_guard', 'initialization', 'rebuild', 'retry_exhausted'] as const;
export type Blocker = typeof BLOCKERS[number];
export type SyncFailureSummary = { failure: Failure; run: number | null; commandId: string | null; evidence: FailureEvidence | null };
export type Mirror = { replacementId?: string; initialCompletionAttempted?: boolean; retry?: { attempts: number; after: number }; lastFault?: SyncFailureSummary; recoveryHold?: Extract<FailureEvidence, { kind: 'checkpoint_recovery' }>; preserveConflicts?: true; id: string; folder: CloudFolder; initialized: boolean; enabled: boolean; phase: 'paused' | 'ready' | 'running' | 'failed' | 'retained'; lastSuccess: string | null; failure: Failure | null; blocker: Blocker | null };
export type MirrorStatus = Mirror & { retryPending: boolean; recoveryPending?: boolean; recovering: boolean };
export type SyncStage = 'checking' | 'backing_up_cloud' | 'backing_up_local' | 'saving_recovery' | 'transferring' | 'verifying';
export type TransferProgress = { bytes: number; totalBytes: number | null; files: number; totalFiles: number | null };
export type SyncProgress = TransferProgress & { stage: SyncStage; reusedFiles?: number };
export type ProgressReporter = (progress: SyncProgress) => void;
export const activity = (stage: SyncStage): SyncProgress => ({ stage, bytes: 0, totalBytes: null, files: 0, totalFiles: null });
export type AccountRetry = { attempts: number; after: number };
export type State = { accountRetry?: AccountRetry; accountBindingBlocked?: true; connected: boolean; challenge: Challenge | null; mirrors: Mirror[]; lastSignInCompletedAt?: string | null; attentionState?: AttentionState; maintenance?: MaintenanceRecord };
export interface CloudProvider {
  checkAvailability(): Promise<void>;
  verifyConnection(): Promise<void>;
  canResumeAfterSignIn?(mirror: Mirror): boolean;
  connect(credentials: { account: string; password: string }): Promise<Connection>;
  answerChallenge(answer: string): Promise<Connection>;
  listFolders(parent: string | null): Promise<CloudFolder[]>;
  prepareMirror(mirror: Mirror, report?: ProgressReporter): Promise<void>;
  synchronize(mirror: Mirror, report?: ProgressReporter): Promise<void>;
  // Explicit assessment plus one ordinary native continuation; never Retry.
  continueInterrupted?(mirror: Mirror, report?: ProgressReporter): Promise<void>;
  recoverCheckpoint?(mirror: Mirror, report?: ProgressReporter): Promise<void>;
  // One explicit completion of an already-downloaded, registration-failed mirror.
  completeInitialRegistration?(mirror: Mirror, report?: ProgressReporter): Promise<void>;
  disconnect(): Promise<void>;
  // Close admission and interrupt work without releasing its native owner.
  requestStop?(): void;
  stop(): Promise<void>;
  // Explicit consuming-integration boundary, never settings path selection.
  localFolder(mirror: Mirror): string;
}
export interface StateRepository { load(): Promise<State | undefined>; save(state: State): Promise<void> }
export const emptyState = (): State => ({ connected: false, challenge: null, mirrors: [] });
export function category(error: unknown): Failure { return error instanceof CloudError && FAILURES.includes(error.category) ? error.category : 'unknown'; }
export function evidence(error: unknown): FailureEvidence | null { return error instanceof CloudError ? failureEvidence(error.evidence) : null; }
export type DiagnosticContext = {
  run?: number;
  commandId?: string;
  evidence: FailureEvidence | null;
  application?: { stage: string; outcome: string };
  photoAlbum?: { stage: string; reason?: string };
};
export type Diagnose = (stage: string, failure: string, details?: DiagnosticContext) => void;
