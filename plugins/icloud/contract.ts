import { defineRpcContract } from '@get-bb/plugin-sdk';
import { photosContract } from './core/photos-contract.ts';
import { z } from 'zod';
import { BLOCKERS, CHECKPOINT_STAGES } from './core/ports.ts';
import { diagnosticsSchema, historyQuerySchema, syncFailureSummarySchema } from './core/diagnostics.js';
import { traceQuerySchema, traceSnapshotSchema } from './core/rclone-trace.ts';
import { mirrorFileContract } from './core/mirror-file-contract.ts';
import { pushChangeSchema } from './core/push-change.ts';
const folder = z.object({ id: z.string(), name: z.string(), ancestors: z.array(z.string()) });
const progress = z.object({ stage: z.enum(['checking', 'backing_up_cloud', 'backing_up_local', 'saving_recovery', 'transferring', 'verifying']), bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), totalBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(), files: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), totalFiles: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(), reusedFiles: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() }).strict();
const local = z.object({ available: z.boolean(), writeAccess: z.enum(['ready', 'guarded', 'read_only', 'unavailable']).optional(), reason: z.enum(['ownership', 'recovery_required', 'source_changed']).nullable(), pendingAgeMs: z.number().int().nonnegative().nullable(), applicationBlocker: z.enum(['application_uncertain', 'native_recovery']).nullable() }).strict();
const mirror = z.object({ folderIdentityRecorded: z.boolean().optional(), replacementId: z.string().max(64).optional(), initialCompletionAttempted: z.boolean().optional(), completingInitial: z.boolean().optional(), id: z.string(), folder, initialized: z.boolean(), enabled: z.boolean(), phase: z.enum(['paused', 'ready', 'running', 'failed', 'retained']), lastSuccess: z.string().nullable(), failure: z.string().nullable(), blocker: z.enum(BLOCKERS).nullable(), retry: z.object({ attempts: z.number().int().positive(), after: z.number().int().nonnegative() }).optional(), preserveConflicts: z.literal(true).optional(), lastFault: syncFailureSummarySchema.optional(), recoveryHold: z.object({ kind: z.literal('checkpoint_recovery'), stage: z.enum(CHECKPOINT_STAGES), dispatched: z.boolean() }).optional(), retryPending: z.boolean(), recoveryPending: z.boolean().optional(), recovering: z.boolean(), progress: progress.nullable().optional(), local, filesystem: z.enum(['ready', 'legacy_pending', 'legacy_conflict', 'read_only', 'guarded', 'unavailable']) });
export const statusSchema = z.object({ accountBindingBlocked: z.literal(true).optional(), accountRetry: z.object({ attempts: z.number().int().min(1).max(8), after: z.number().int().nonnegative() }).optional(), maintenance: z.object({ admissionPaused: z.boolean(), active: z.boolean(), ready: z.boolean() }).strict().optional(), updatePause: z.object({ version: z.literal(1), jobId: z.string().uuid().nullable(), manualRecovery: z.boolean().optional() }).optional(), orphanedConflictAccessVersion: z.literal(1).optional(), mirrorFileAccessVersion: z.literal(1).nullable(), mirrorAccessVersion: z.literal(3).nullable(), connectionCheck: z.enum(['unknown', 'verified', 'unavailable']), lastSignInCompletedAt: z.string().nullable(), attention: z.object({ stage: z.enum(['reminder', 'authentication', 'provider_rejected']), generation: z.string().max(160), inlineVisible: z.boolean(), snoozedUntil: z.string().nullable() }).nullable(), connected: z.boolean(), challenge: z.enum(['verification_code', 'trusted_device']).nullable(), mirrors: z.array(mirror), available: z.boolean(), prerequisite: z.string().nullable() });
const id = z.object({ id: z.string().min(1).max(64) }).strict();
const pauseOrResume = z.union([id, z.object({ updateJob: z.string().uuid() }).strict()]);
export const rpcContract = defineRpcContract({
  ...photosContract,
  ...mirrorFileContract,
  status: { input: z.null(), output: statusSchema },
  attentionAction: { input: z.object({ generation: z.string().min(1).max(160), action: z.enum(['claim', 'snooze']) }).strict(), output: z.boolean() },
  attentionPresence: { input: z.object({ windowId: z.string().uuid(), visible: z.boolean() }).strict(), output: z.null() },
  diagnostics: { input: z.union([z.null(), historyQuerySchema]), output: diagnosticsSchema },
  rcloneLogs: { input: z.union([z.null(), traceQuerySchema]), output: traceSnapshotSchema },
  browse: { input: z.object({ parent: z.string().max(4096).nullable() }).strict(), output: z.array(folder) },
  select: { input: z.object({ folderId: z.string().min(1).max(4096) }).strict(), output: statusSchema },
  enable: { input: pauseOrResume, output: statusSchema }, retry: { input: id, output: statusSchema }, continueInterrupted: { input: id, output: statusSchema }, rebuild: { input: id.extend({ afterCloudDeletion: z.literal(true).optional() }), output: statusSchema }, pause: { input: pauseOrResume, output: statusSchema },
  completeInitialRegistration: { input: id, output: statusSchema },
  disconnect: { input: z.null(), output: statusSchema },
  pushChange: { input: pushChangeSchema, output: z.null() },
  inventory: { input: z.null(), output: z.array(z.object({ id: z.string(), name: z.string(), phase: z.string(), lastSuccess: z.string().nullable(), local })) },
});
