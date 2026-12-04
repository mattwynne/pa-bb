import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import type { archiveCycleEvidence, FlowBounds } from './flow-contract.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;
type Pair = Extract<z.infer<typeof archiveCycleEvidence>, { status: 'verified' }>['pairs'][number];
type Totals = { paired: number; duration: number };

export function cycleBackfillStore(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_zero_flow_cycle_backfill (
    source TEXT NOT NULL, saved_at INTEGER NOT NULL, paired INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
    PRIMARY KEY(source, saved_at)
  ); CREATE TABLE IF NOT EXISTS inbox_zero_flow_cycle_backfill_runs (
    source TEXT NOT NULL, requested_from INTEGER NOT NULL, requested_to INTEGER NOT NULL,
    scanned_to INTEGER NOT NULL, checked_at INTEGER NOT NULL,
    PRIMARY KEY(source, requested_from, requested_to)
  );`);

  function firstLive(source: string) {
    return (db.prepare('SELECT MIN(previous_started) AS firstLive FROM inbox_zero_flow_archive_windows WHERE source = ?')
      .get(source) as { firstLive: number | null }).firstLive;
  }
  function totals(source: string, bounds: FlowBounds, first = firstLive(source)) {
    return db.prepare(`SELECT COALESCE(SUM(paired), 0) AS paired, COALESCE(SUM(duration_ms), 0) AS duration
      FROM inbox_zero_flow_cycle_backfill WHERE source = ? AND saved_at >= ? AND saved_at < ?`)
      .get(source, bounds.from, Math.min(bounds.to, first ?? bounds.to)) as Totals;
  }
  function eligible(source: string, requested: FlowBounds, first = firstLive(source)) {
    const baseline = first === null
      ? db.prepare('SELECT started FROM inbox_zero_flow_archive_cursor WHERE source = ?').get(source) as { started: number } | undefined
      : undefined;
    const to = Math.min(requested.to, first ?? baseline?.started ?? requested.to);
    return to > requested.from ? { from: requested.from, to } : null;
  }
  function inspect(source: string, requested: FlowBounds) {
    const first = firstLive(source);
    const range = eligible(source, requested, first);
    const remainder = range?.to ?? requested.from;
    const windows = db.prepare(`SELECT previous_started AS start, confirmed_before AS end, paired
      FROM inbox_zero_flow_archive_windows WHERE source = ? AND confirmed_before > ? AND previous_started < ?
      ORDER BY previous_started`).all(source, remainder, requested.to) as { start: number; end: number; paired: number }[];
    let coveredUntil = remainder;
    let liveObservedMs = 0;
    let pollBoundedPairs = 0;
    for (const { start, end, paired } of windows) {
      const clippedEnd = Math.min(requested.to, end);
      liveObservedMs += Math.max(0, clippedEnd - Math.max(coveredUntil, start));
      coveredUntil = Math.max(coveredUntil, clippedEnd);
      if (start >= requested.from && end <= requested.to) pollBoundedPairs += paired;
    }
    const live = db.prepare(`SELECT COUNT(*) AS paired FROM inbox_zero_flow_archive_exact
      WHERE source = ? AND saved_at >= ? AND saved_at < ?`).get(source, requested.from, requested.to) as { paired: number };
    const completed = db.prepare(`SELECT requested_from AS "from", scanned_to AS "to", checked_at AS checkedAt
      FROM inbox_zero_flow_cycle_backfill_runs WHERE source = ? AND requested_from = ? AND requested_to = ?`)
      .get(source, requested.from, requested.to) as (FlowBounds & { checkedAt: number }) | undefined;
    return { requested, eligible: range, lastCompleted: completed ?? null, backfilledPairs: totals(source, requested, first).paired,
      liveExactPairs: live.paired, pollBoundedPairs, liveObservedMs, remainderGapMs: requested.to - remainder - liveObservedMs };
  }
  function save(source: string, requested: FlowBounds, scanned: FlowBounds, pairs: Pair[], checkedAt: number) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = eligible(source, requested);
      if (current?.from !== scanned.from || current.to !== scanned.to) {
        db.exec('ROLLBACK');
        return false;
      }
      db.prepare('DELETE FROM inbox_zero_flow_cycle_backfill WHERE source = ? AND saved_at >= ? AND saved_at < ?')
        .run(source, scanned.from, scanned.to);
      const insert = db.prepare(`INSERT INTO inbox_zero_flow_cycle_backfill VALUES (?, ?, 1, ?)
        ON CONFLICT(source, saved_at) DO UPDATE SET paired = paired + 1, duration_ms = duration_ms + excluded.duration_ms`);
      for (const { savedAt, durationMs } of pairs) {
        if (savedAt < scanned.from || savedAt >= scanned.to || durationMs <= 0 || durationMs > savedAt) {
          throw new Error('Invalid Archive cycle observation.');
        }
        insert.run(source, savedAt, durationMs);
      }
      db.prepare(`INSERT INTO inbox_zero_flow_cycle_backfill_runs VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(source, requested_from, requested_to) DO UPDATE SET
        scanned_to = excluded.scanned_to, checked_at = excluded.checked_at`)
        .run(source, requested.from, requested.to, scanned.to, checkedAt);
      db.exec('COMMIT');
      return true;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return { firstLive, totals, inspect, save };
}
