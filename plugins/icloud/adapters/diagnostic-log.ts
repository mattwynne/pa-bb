import { FAILURES, failureEvidence, safeCommandId } from '../core/ports.ts';
import type { Diagnose, DiagnosticContext, Failure, CommandFailureEvidence } from '../core/ports.ts';
function commandProof(proof: CommandFailureEvidence) {
  if (proof.kind !== 'command_exit') return proof.kind;
  const guard = proof.deletionGuard;
  return `${proof.kind} exit=${proof.exitCode ?? 'unknown'}${proof.native ? ` native=${proof.native}` : ''}${proof.reason ? ` reason=${proof.reason}` : ''}${proof.actionable ? ` first_error=${proof.actionable}` : ''}${guard ? ` side=${guard.side} missing=${guard.missing} previous=${guard.previous}` : ''}`;
}
export function diagnosticMessage(stage: string, failure: string, details?: DiagnosticContext): string {
  const safeStage = /^(prerequisite|startup|connect|challenge|browse|disconnect|restore_connection|account_(binding|probe|recheck)|attention_write|update_pause|maintenance_(write|restore)|restart|schedule|history_read|history_write|history_retention|rclone_log_(read|write)|direct_push|photos_(browse|page|ticket|download)|photo_(libraries|assets|saved_from|months|albums|index_(refresh|session|status|storage)|version_(tickets|download|stream))|cloud_file_(list|fetch)|folder_control\/(status|pause|resume|retry|continue_interrupted|create_fresh_mirror)|fresh_mirror\/registration|mirror_directory(?:_grant)?|mirror_(persisted_access|owner(?:_recheck)?|start|configure|list)|file_(write_check|apply|application_recovery|maintenance|read|commit|move|receipts|inspect_conflict|resolve_conflict|inspect_orphan|cleanup_orphan|verify_orphan)|(sync|prepare|initial_completion)\/(checking|backing_up_cloud|backing_up_local|saving_recovery|transferring|verifying|persist_start))$/.test(stage) ? stage : 'unknown';
  const safeFailure = FAILURES.includes(failure as Failure) || ['source_unavailable', 'rate_limited', 'not_connected', 'invalid_path', 'unsupported', 'conflict', 'cancelled', 'uncertain', 'operation_reused', 'operation_expired', 'cursor_expired', 'invalid_query', 'skipped', 'unconfirmed', 'not_found', 'ambiguous', 'not_a_file', 'too_large', 'storage_refused', 'cleanup_failed'].includes(failure) ? failure : 'unknown';
  const run = typeof details?.run === 'number' && Number.isSafeInteger(details.run) && details.run > 0 ? ` run=${details.run}` : '';
  const commandId = safeCommandId(details?.commandId);
  const evidence = failureEvidence(details?.evidence);
  const proof = evidence ? ` evidence=${evidence.kind === 'checkpoint_recovery'
    ? `checkpoint_recovery check=${evidence.stage} dispatched=${evidence.dispatched}${evidence.command ? ` command=${commandProof(evidence.command)}` : ''}`
    : evidence.kind === 'post_run_reconcile' ? `post_run_reconcile reason=${evidence.reason}${evidence.command ? ` command=${commandProof(evidence.command)}` : ''}` : commandProof(evidence)}` : '';
  const application = details?.application;
  const boundary = application ? ` application_stage=${['native_lock', 'reconcile', 'observe', 'conflict_capture', 'stage_write', 'journal_write', 'publish', 'checkpoint', 'checkpoint_complete'].includes(application.stage) ? application.stage : 'unknown'} outcome=${['unapplied', 'applied', 'conflict', 'uncertain'].includes(application.outcome) ? application.outcome : 'uncertain'}` : '';
  const photoAlbum = details?.photoAlbum;
  const albumStage = photoAlbum && ['catalog', 'count', 'page', 'records'].includes(photoAlbum.stage) ? photoAlbum.stage : 'unknown';
  const albumReason = photoAlbum?.reason && ['auth', 'zone_missing', 'album_index', 'bad_request', 'sync_token', 'limited', 'http'].includes(photoAlbum.reason)
    ? photoAlbum.reason : 'unknown';
  const album = safeStage === 'photo_assets' && photoAlbum ? ` album_stage=${albumStage} cloudkit_reason=${albumReason}` : '';
  return `iCloud ${safeStage} ${safeFailure}${run}${commandId ? ` command_id=${commandId}` : ''}${proof}${boundary}${album}`;
}
export function diagnosticLogger(warn: (message: string) => void): Diagnose {
  return (stage, failure, details) => warn(diagnosticMessage(stage, failure, details));
}
