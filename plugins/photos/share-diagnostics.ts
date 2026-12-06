import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { errorCategories, failure, PhotosError } from './errors.ts';
import type { Category } from './errors.ts';
import { GrainWriteValidationError, isValidationField, validationCodes } from './grain-write-error.ts';
import { destinationSummary } from './destination.ts';
import type { DestinationSummary } from './destination.ts';
import { GALLERY_LIMIT } from './share.ts';

const historyLimit = 20;
// Three ticket/fetch/encode attempts, GPS metadata, upload, plus review and rechecks.
const stageLimit = 12 * GALLERY_LIMIT + 8;
const elapsedMs = (start: number) => Math.max(0, Math.round(performance.now() - start));
const stageName = z.enum(['preflight', 'membership_check', 'rendition_tickets', 'photo_fetch',
  'photo_encode', 'photo_review', 'photo_upload', 'destination_recheck', 'apply_writes', 'verification_read']);
const shareOutcome = z.enum(['started', 'shared', 'failed', 'uncertain', 'not_sent']);
const stageFacts = z.object({
  source: z.enum(['large', 'medium', 'original']).optional(),
  reason: z.enum(['missing_preview', 'photo_metadata', 'photo_missing', 'photo_codec', 'photo_source_limit',
    'photo_pixel_limit', 'photo_decode', 'timeout', 'cancelled', 'review_invalid', 'review_expired', 'review_cancelled', 'review_unseen']).optional(),
  status: z.number().int().min(100).max(599).optional(),
  sizeBand: z.enum(['under_100_kb', '100_to_499_kb', '500_to_999_kb', '1_to_4_mb', '5_mb_or_more']).optional(),
  mcpResult: z.enum(['success', 'tool_error', 'invalid_result', 'protocol_error', 'timeout',
    'transport_error', 'cancelled', 'not_dispatched']).optional(),
  verification: z.enum(['matched', 'no_match', 'multiple_matches']).optional(),
});
const stageEntry = stageFacts.extend({
  stage: stageName,
  photo: z.number().int().min(1).max(GALLERY_LIMIT).optional(),
  offsetMs: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  outcome: z.enum(['ok', 'failed']),
  category: z.enum(errorCategories).optional(),
  hudCode: z.enum(validationCodes).optional(),
  field: z.string().max(64).refine(isValidationField).optional(),
});
export const shareSummary = z.object({
  operationId: z.uuid(),
  startedAt: z.iso.datetime(),
  photoCount: z.number().int().min(1).max(GALLERY_LIMIT),
  checkOnly: z.boolean(),
  destination: destinationSummary.optional(),
  outcome: shareOutcome,
  durationMs: z.number().int().nonnegative().nullable(),
});
const shareDiagnostic = shareSummary.extend({ timeline: z.array(stageEntry).max(stageLimit) });
export type ShareOutcome = z.infer<typeof shareOutcome>;
type StageFacts = z.infer<typeof stageFacts>;
type Stage = z.infer<typeof stageName>;
type Diagnostic = z.infer<typeof shareDiagnostic>;
export type ShareStep = <T>(stage: Stage, fallback: Category, run: (facts: StageFacts) => Promise<T>, photo?: number) => Promise<T>;
export type ShareTrace = {
  operationId: string; step: ShareStep;
  setDestination(destination: DestinationSummary): void;
  finish(outcome: Exclude<ShareOutcome, 'started'>): void;
};

export const unobservedStep: ShareStep = (_stage, _fallback, run) => run({});

export function byteBand(bytes: number): StageFacts['sizeBand'] {
  if (bytes < 100_000) return 'under_100_kb';
  if (bytes < 500_000) return '100_to_499_kb';
  if (bytes < 1_000_000) return '500_to_999_kb';
  if (bytes < 5_000_000) return '1_to_4_mb';
  return '5_mb_or_more';
}

export function applyResult(error: unknown, dispatched: boolean): StageFacts['mcpResult'] {
  if (!dispatched) return 'not_dispatched';
  switch (failure(error, 'grain_transport').category) {
    case 'grain_tool': case 'grain_validation': return 'tool_error';
    case 'grain_protocol': return 'protocol_error';
    case 'timeout': return 'timeout';
    case 'cancelled': return 'cancelled';
    default: return 'transport_error';
  }
}

export const shareDiagnosticsMigration = `CREATE TABLE grain_share_diagnostics (
  operation_id TEXT PRIMARY KEY, receipt TEXT NOT NULL
)`;

export function shareDiagnostics(db: ReturnType<BbPluginApi['storage']['database']>, log: (message: string) => void) {
  const insert = db.prepare('INSERT INTO grain_share_diagnostics (operation_id, receipt) VALUES (?, ?)');
  const update = db.prepare('UPDATE grain_share_diagnostics SET receipt = ? WHERE operation_id = ?');
  const prune = db.prepare('DELETE FROM grain_share_diagnostics WHERE rowid NOT IN (SELECT rowid FROM grain_share_diagnostics ORDER BY rowid DESC LIMIT ?)');
  const list = db.prepare('SELECT receipt FROM grain_share_diagnostics ORDER BY rowid DESC LIMIT ?');
  const get = db.prepare('SELECT receipt FROM grain_share_diagnostics WHERE operation_id = ?');
  const read = (row: unknown) => shareDiagnostic.parse(JSON.parse((row as { receipt: string }).receipt));
  const begin = db.transaction((value: Diagnostic) => {
    insert.run(value.operationId, JSON.stringify(value));
    prune.run(historyLimit);
  });
  return {
    list: () => list.all(historyLimit).map(row => shareSummary.parse(read(row))),
    get(operationId: string) {
      const row = get.get(operationId);
      return row ? read(row) : null;
    },
    start(photoCount: number, checkOnly: boolean): ShareTrace {
      const started = performance.now();
      const receipt: Diagnostic = {
        operationId: randomUUID(), startedAt: new Date().toISOString(), photoCount, checkOnly,
        outcome: 'started', durationMs: null, timeline: [],
      };
      const { operationId } = receipt;
      let available = true;
      function save(action: () => void) {
        if (!available) return;
        try { action(); }
        catch {
          available = false;
          log(`Photos share_diagnostics storage operation=${operationId}`);
        }
      }
      save(() => begin(receipt));
      const persist = () => save(() => update.run(JSON.stringify(receipt), operationId));
      const step: ShareStep = async (stage, fallback, run, photo) => {
        const at = performance.now();
        const facts: StageFacts = {};
        let error: PhotosError | undefined;
        try { return await run(facts); }
        catch (cause) {
          error = failure(cause, fallback);
          throw error;
        } finally {
          const validation = error instanceof GrainWriteValidationError ? error : undefined;
          const parsed = stageEntry.safeParse({
            ...facts, ...(error && stageFacts.shape.reason.safeParse(error.category).success && { reason: error.category }),
            stage, photo, offsetMs: Math.max(0, Math.round(at - started)), durationMs: elapsedMs(at),
            outcome: error ? 'failed' : 'ok', category: error?.category,
            hudCode: validation?.code, field: validation?.field,
          });
          if (parsed.success && receipt.timeline.length < stageLimit) {
            receipt.timeline.push(parsed.data);
            persist();
          }
          if (error) {
            const details = [parsed.data?.hudCode, parsed.data?.field].filter(Boolean).join(' ');
            const source = stageFacts.shape.source.safeParse(facts.source).data;
            const position = stageEntry.shape.photo.safeParse(photo).data;
            log(`Photos ${stage} ${error.category}${position ? ` photo=${position}` : ''}${source ? ` source=${source}` : ''}${details ? ` ${details}` : ''} operation=${operationId}`);
          }
        }
      };
      return {
        operationId, step,
        setDestination(destination) { receipt.destination = destinationSummary.parse(destination); persist(); },
        finish(outcome) {
          receipt.outcome = outcome;
          receipt.durationMs = elapsedMs(started);
          persist();
        },
      };
    },
  };
}
