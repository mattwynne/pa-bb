import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const count = z.number().int().min(0).max(50_000);
export const trashTime = z.number().int().min(0).max(253402300799999);
const minimum = count.min(1).nullable();
export const trashReconstruction = z.strictObject({ lowerBound: count.min(1), asOf: trashTime });
const verified = z.strictObject({
  status: z.literal('verified'), asOf: trashTime, distinct: count, copies: count, deletedCopies: count,
  dated: count, ambiguous: count, missing: count, firstSavedAt: trashTime.nullable(), lastSavedAt: trashTime.nullable(),
  minimums: z.array(minimum).max(10000),
});
const unavailable = z.strictObject({ status: z.literal('unavailable'),
  reason: z.enum(['settings', 'identity', 'changed', 'coverage_limit', 'read_failed']) });
export const trashBalanceStart = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('started'), job: z.uuid() }), unavailable,
]);
export const trashBalanceRead = z.discriminatedUnion('status', [z.strictObject({ status: z.literal('running') }),
  unavailable, verified]);
export const trashProvenance = verified.omit({ status: true, minimums: true }).extend({
  method: z.literal('fastmail_imap_savedate_jmap_trash'),
  from: trashTime, cutover: trashTime, firstMeasured: z.number().int().nonnegative(),
  minimumAtCutover: minimum, sampleCount: z.number().int().min(0).max(9999),
  firstReconstructedAt: trashTime.nullable(), lastReconstructedAt: trashTime.nullable(),
});

type Plan = { status: 'eligible'; from: number; cutover: number; firstMeasured: number; cutoffs: number[] };
type Balance = z.infer<typeof verified>;

function validEvidence(result: Balance, cutoffs: number[]) {
  const { asOf, distinct, copies, deletedCopies, dated, ambiguous, missing, firstSavedAt, lastSavedAt, minimums } = result;
  if (asOf < cutoffs.at(-1)! || copies < distinct || copies + deletedCopies > 50_000 ||
      distinct !== dated + ambiguous + missing || minimums.length !== cutoffs.length) return false;
  if (!dated) return firstSavedAt === null && lastSavedAt === null && minimums.every(value => value === null);
  if (firstSavedAt === null || lastSavedAt === null || firstSavedAt > lastSavedAt || lastSavedAt + 1000 > asOf) return false;
  let previous = 0;
  return cutoffs.every((cutoff, index) => {
    const value = minimums[index] ?? 0;
    const valid = value >= previous && value <= dated &&
      (cutoff < firstSavedAt ? value === 0 : cutoff >= lastSavedAt ? value === dated : value > 0 && value < dated);
    previous = value;
    return valid;
  });
}

export function trashHistory(db: ReturnType<BbPluginApi['storage']['database']>, boundAccount: () => string | undefined) {
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_zero_trash_history (
    source TEXT PRIMARY KEY, evidence TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS inbox_zero_trash_history_samples (
    source TEXT NOT NULL, captured_at INTEGER NOT NULL, minimum INTEGER NOT NULL,
    PRIMARY KEY(source, captured_at)
  )`);

  function evidence(source: string) {
    const row = db.prepare('SELECT evidence FROM inbox_zero_trash_history WHERE source = ?').get(source) as
      { evidence: string } | undefined;
    return row ? trashProvenance.parse(JSON.parse(row.evidence)) : undefined;
  }

  function plan(source: string, from: number) {
    const saved = evidence(source);
    if (saved) return { status: saved.from === from ? 'already_verified' : 'already_backfilled', evidence: saved } as const;
    const live = db.prepare(`SELECT captured_at AS cutover, json_extract(counts, '$.Trash') AS firstMeasured
      FROM inbox_zero_folder_history WHERE source = ? AND json_extract(counts, '$.Trash') IS NOT NULL
      ORDER BY captured_at LIMIT 1`).get(source) as { cutover: number; firstMeasured: number } | undefined;
    if (!live) return { status: 'no_live_measurement' } as const;
    if (from >= live.cutover) return { status: 'empty_range', ...live } as const;
    const rows = db.prepare(`SELECT DISTINCT captured_at AS at FROM inbox_zero_folder_history
      WHERE source IN (?, ?) AND captured_at >= ? AND captured_at < ? ORDER BY captured_at LIMIT 10000`)
      .all(source, boundAccount() === source ? 'imported' : source, from, live.cutover) as { at: number }[];
    if (!rows.length) return { status: 'no_observations', ...live } as const;
    if (rows.length === 10000) return { status: 'coverage_limit' } as const;
    return { status: 'eligible', from, ...live, cutoffs: [...rows.map(row => row.at), live.cutover] } satisfies Plan;
  }

  function save(source: string, expected: Plan, result: Balance) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = plan(source, expected.from);
      const unchanged = current.status === 'eligible' && current.cutover === expected.cutover &&
        current.firstMeasured === expected.firstMeasured && current.cutoffs.length === expected.cutoffs.length &&
        current.cutoffs.every((at, index) => at === expected.cutoffs[index]);
      if (!unchanged || !verified.safeParse(result).success || !validEvidence(result, expected.cutoffs)) {
        db.exec('ROLLBACK');
        return current.status === 'already_verified' ? current : {
          status: unchanged ? 'invalid_evidence' : 'history_changed',
        } as const;
      }
      const insert = db.prepare('INSERT INTO inbox_zero_trash_history_samples VALUES (?, ?, ?)');
      let firstReconstructedAt: number | null = null, lastReconstructedAt: number | null = null, sampleCount = 0;
      for (const [index, capturedAt] of expected.cutoffs.slice(0, -1).entries()) {
        const value = result.minimums[index];
        if (value === null) continue;
        insert.run(source, capturedAt, value);
        firstReconstructedAt ??= capturedAt;
        lastReconstructedAt = capturedAt;
        sampleCount++;
      }
      const { status: _, minimums, ...coverage } = result;
      const metadata = trashProvenance.parse({
        ...coverage, method: 'fastmail_imap_savedate_jmap_trash', from: expected.from, cutover: expected.cutover,
        firstMeasured: expected.firstMeasured, minimumAtCutover: minimums.at(-1), sampleCount,
        firstReconstructedAt, lastReconstructedAt,
      });
      db.prepare('INSERT INTO inbox_zero_trash_history VALUES (?, ?)').run(source, JSON.stringify(metadata));
      db.exec('COMMIT');
      return { status: 'saved', evidence: metadata } as const;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return { plan, save, evidence, read(source: string, from: number, through: number) {
    return db.prepare(`SELECT captured_at AS at, minimum AS lowerBound FROM inbox_zero_trash_history_samples
      WHERE source = ? AND captured_at BETWEEN ? AND ?`).all(source, from, through) as { at: number; lowerBound: number }[];
  } };
}
