import test from 'node:test';
import assert from 'node:assert/strict';
import { RcloneBisyncObservation } from '../adapters/rclone-bisync-observation.ts';
import { diagnosticMessage } from '../adapters/diagnostic-log.ts';
import { CloudError, category, evidence } from '../core/ports.ts';
test('v2 ownership, startup, application, maintenance and conflict failures name their fixed boundaries', () => {
  for (const stage of ['startup', 'mirror_owner', 'mirror_start', 'file_apply', 'file_maintenance', 'file_inspect_conflict', 'file_resolve_conflict']) {
    assert.equal(diagnosticMessage(stage, 'unavailable'), `iCloud ${stage} unavailable`);
  }
});
test('diagnostic log fields whitelist stages, categories, sequences and exit evidence', () => {
  assert.equal(diagnosticMessage('sync/backing_up_cloud', 'sync_failed', { run: 12, evidence: { kind: 'command_exit', exitCode: 4 } }), 'iCloud sync/backing_up_cloud sync_failed run=12 evidence=command_exit exit=4');
  assert.equal(diagnosticMessage('sync/checking', 'interrupted', { run: 13, evidence: { kind: 'command_timeout' } }), 'iCloud sync/checking interrupted run=13 evidence=command_timeout');
  assert.equal(diagnosticMessage('history_retention', 'capacity'), 'iCloud history_retention capacity');
  assert.equal(diagnosticMessage('sync/checking', 'sync_failed', { run: 14, evidence: { kind: 'command_exit', exitCode: 7, native: 'retryable_abort', reason: 'listing_failure' } }), 'iCloud sync/checking sync_failed run=14 evidence=command_exit exit=7 native=retryable_abort reason=listing_failure');
  assert.equal(diagnosticMessage('sync/checking', 'recovery_required', { run: 15, evidence: { kind: 'command_exit', exitCode: 7, native: 'resync_required_abort' } }), 'iCloud sync/checking recovery_required run=15 evidence=command_exit exit=7 native=resync_required_abort');
  assert.equal(diagnosticMessage('sync/checking', 'recovery_required', { evidence: { kind: 'command_exit', exitCode: 7, native: 'unknown_fatal' } }), 'iCloud sync/checking recovery_required evidence=command_exit exit=7 native=unknown_fatal');
  const spoof = diagnosticMessage('sync/checking', 'sync_failed', { evidence: { kind: 'command_exit', exitCode: 7, native: 'sentinel-provider', reason: 'sentinel-private' } } as any);
  assert.equal(spoof, 'iCloud sync/checking sync_failed evidence=command_exit exit=7');
  const unsafe = diagnosticMessage('sentinel-private-stage', 'sentinel-category', { run: 'sentinel-account', evidence: { kind: 'command_exit', exitCode: 'sentinel-password', message: 'sentinel-file' } } as any);
  assert.equal(unsafe, 'iCloud unknown unknown evidence=command_exit exit=unknown'); assert.doesNotMatch(unsafe, /sentinel/);
  for (const code of [-1, 0, 11, Infinity, NaN, 3.5]) assert.match(diagnosticMessage('schedule', 'unknown', { evidence: { kind: 'command_exit', exitCode: code } }), /exit=unknown$/);
  const error = new CloudError('sentinel-category' as any, { kind: 'sentinel-evidence' } as any);
  assert.equal(category(error), 'unknown'); assert.equal(evidence(error), null);
});

test('application fields reject private data and keep recovery stage attribution', () => {
  assert.equal(diagnosticMessage('file_application_recovery', 'unavailable', { evidence: null, application: { stage: 'PRIVATE_SENTINEL', outcome: 'PRIVATE_SENTINEL' } }), 'iCloud file_application_recovery unavailable application_stage=unknown outcome=uncertain');
});

test('post-run reconciliation evidence keeps only fixed reasons and validated native evidence', () => {
  const error = new CloudError('recovery_required', { kind: 'post_run_reconcile', reason: 'uncertain', command: { kind: 'command_exit', exitCode: 7, native: 'retryable_abort', reason: 'listing_failure', message: 'PRIVATE_SENTINEL' }, cause: 'PRIVATE_SENTINEL' } as any);
  assert.equal(diagnosticMessage('sync/checking', category(error), { evidence: evidence(error) }), 'iCloud sync/checking recovery_required evidence=post_run_reconcile reason=uncertain command=command_exit exit=7 native=retryable_abort reason=listing_failure');
  const unsafe = new CloudError('recovery_required', { kind: 'post_run_reconcile', reason: 'PRIVATE_SENTINEL', command: { kind: 'PRIVATE_SENTINEL', message: 'PRIVATE_SENTINEL' } } as any);
  assert.deepEqual(evidence(unsafe), { kind: 'post_run_reconcile', reason: 'unavailable', command: null });
  assert.doesNotMatch(JSON.stringify(error) + JSON.stringify(unsafe), /PRIVATE_SENTINEL/);
});
test('first actionable native template is fixed and omits the interpolated listing data', () => {
  const observation = new RcloneBisyncObservation();
  observation.observe({ time: '2026-01-01T00:00:00Z', level: 'error', source: 'bisync/operations.go:209',
    msg: 'Bisync critical error: cannot read prior listing of Path1: synthetic-private-provider-path' });
  observation.observe({ time: '2026-01-01T00:00:01Z', level: 'error', source: 'bisync/operations.go:209',
    msg: 'Bisync critical error: path1 and path2 are out of sync, run --resync to recover' });
  assert.equal(observation.actionable(), 'listing_unreadable');
  const logged = diagnosticMessage('sync/verifying', 'recovery_required', { run: 1,
    commandId: '12345678-1234-4123-8123-123456789abc',
    evidence: { kind: 'command_exit', exitCode: 7, native: 'resync_required_abort', actionable: observation.actionable() } });
  assert.match(logged, /command_id=12345678-1234-4123-8123-123456789abc.*first_error=listing_unreadable/);
  assert.doesNotMatch(logged, /synthetic-private/);
});
