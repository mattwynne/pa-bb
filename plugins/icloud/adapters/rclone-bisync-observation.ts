import { deletionGuardEvidence } from '../core/ports.ts';
import type { DeletionGuardEvidence, NativeError } from '../core/ports.ts';

// Verified stock rclone v1.75.2, v1.76.0 and v1.76.1 native log sites. JSON's `source` is set by rclone's
// slog handler from the caller, not taken from a backend's message/object.
// Never retain msg, object, cause, paths, or any other provider-supplied field.
export type BisyncDecision = 'retryable_abort' | 'resync_required_abort' | 'unknown_fatal';
export type BisyncReason = 'listing_failure';
const retrySites = ['bisync/operations.go:201', 'bisync/operations.go:217'];
const resyncSites = ['bisync/operations.go:210', 'bisync/operations.go:226'];
const listingSites = ['bisync/operations.go:313', 'bisync/operations.go:329'];
// v1.75.2, and v1.76.0 and v1.76.1 with and without tracked rename exclusions.
const deletionSites = ['bisync/deltas.go:557', 'bisync/deltas.go:567', 'bisync/deltas.go:572'];
function observeDeletionGuard(value: Record<string, unknown>): DeletionGuardEvidence | undefined {
  if (value.level !== 'error' || value.object !== 'Safety abort' || value.objectType !== 'string' ||
      typeof value.source !== 'string' || !deletionSites.includes(value.source) ||
      typeof value.time !== 'string' || value.time.length > 40 || !Number.isFinite(Date.parse(value.time)) ||
      typeof value.msg !== 'string' || value.msg.length > 64 * 1024 ||
      Object.keys(value).some(key => !['time', 'level', 'msg', 'source', 'object', 'objectType'].includes(key))) return;
  const match = /^too many deletes \(>(\d{1,3})%, (\d{1,16}) of (\d{1,16})(?: after excluding \d{1,16} tracked renames)?\) on Path([12]) .+\. Run with --force if desired\.$/.exec(value.msg);
  if (!match) return;
  const [, limit, missing, previous, side] = match;
  if (Number(missing) / Number(previous) <= Number(limit) / 100) return;
  // The plugin always passes the iCloud remote first and the local mirror second.
  return deletionGuardEvidence({ side: side === '1' ? 'cloud' : 'local', missing: Number(missing), previous: Number(previous) });
}
// v1 is deliberately restricted to these audited source sites and native
// wrappers. Match the fixed template prefix and discard all interpolated data.
const criticalSites = ['bisync/operations.go:200', 'bisync/operations.go:209', 'bisync/operations.go:216', 'bisync/operations.go:225'];
function actionableV1(value: Record<string, unknown>): NativeError | undefined {
  if (value.level !== 'error' || typeof value.msg !== 'string' || value.msg.length > 64 * 1024 ||
      typeof value.source !== 'string' || !criticalSites.includes(value.source) ||
      Object.keys(value).some(key => !['time', 'level', 'msg', 'source'].includes(key)) ||
      typeof value.time !== 'string' || value.time.length > 40 || !Number.isFinite(Date.parse(value.time))) return;
  const message = value.msg.replace(/^\x1b\[31m|\x1b\[0m$/g, '');
  if (message === 'Bisync critical error: path1 and path2 are out of sync, run --resync to recover') return 'final_listing_mismatch';
  if (message.startsWith('Bisync critical error: cannot find prior Path1 or Path2 listings, likely due to critical error on prior run \n')) return 'prior_listing_missing';
  if (/^Bisync critical error: cannot read prior listing of Path[12]: /.test(message)) return 'listing_unreadable';
  if (/^Bisync critical error: (?:Get|Post|Put|Delete) "[^"\n]*": (?:dial tcp .+: (?:i\/o timeout|connect: connection refused)|context deadline exceeded)$/.test(message)) return 'connection_interrupted';
}
const native = (record: unknown, sources: readonly string[], message: string, color?: string): boolean => {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const value = record as Record<string, unknown>;
  if (Object.keys(value).some(key => !['time', 'level', 'msg', 'source'].includes(key))) return false;
  return typeof value.time === 'string' && value.time.length <= 40 && !Number.isNaN(Date.parse(value.time)) &&
    value.level === 'error' && sources.some(source => value.source === source) &&
    (value.msg === message || (color !== undefined && value.msg === `\x1b[${color}m${message}\x1b[0m`));
};
export class RcloneBisyncObservation {
  private retry = false;
  private resync = false;
  private listing = false;
  private uncertain = false;
  private firstActionable?: NativeError;
  private deletion?: DeletionGuardEvidence;
  observe(record: unknown | null) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) { this.uncertain = true; return; }
    const retry = native(record, retrySites, 'Bisync aborted. Error is retryable without --resync due to --resilient mode.', '33');
    const resync = native(record, resyncSites, 'Bisync aborted. Must run --resync to recover.', '31');
    if (retry) this.retry = true;
    if (resync) this.resync = true;
    if (native(record, listingSites, 'There were errors while building listings. Aborting as it is too dangerous to continue.', '31')) this.listing = true;
    // A forged native marker with unexpected attributes is not proof; reject
    // rather than treating a separate valid marker as permission to retry.
    const value = record as Record<string, unknown>;
    this.firstActionable ??= actionableV1(value);
    this.deletion ??= observeDeletionGuard(value);
    if (typeof value.source === 'string' && [...retrySites, ...resyncSites].includes(value.source) &&
      !retry && !resync) this.uncertain = true;
  }
  decision(): BisyncDecision { return !this.uncertain && this.retry && !this.resync ? 'retryable_abort' : !this.uncertain && this.resync && !this.retry ? 'resync_required_abort' : 'unknown_fatal'; }
  reason(): BisyncReason | undefined { return !this.uncertain && this.listing ? 'listing_failure' : undefined; }
  actionable(): NativeError | undefined { return this.uncertain ? undefined : this.firstActionable; }
  deletionGuard(): DeletionGuardEvidence | undefined { return this.uncertain ? undefined : this.deletion; }
}
