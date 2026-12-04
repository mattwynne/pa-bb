import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import type { FlowBounds } from './flow-contract.ts';
import { calendarDays } from './flow-range.ts';
import { samplePeriod } from './history-contract.ts';
import { completionCursor, completionEvidence, completionHistory, completionMeasure, completionPoll } from './completion-contract.ts';

type Cursor = z.infer<typeof completionCursor> & { started: number; cutover: number };
type Sample = z.infer<typeof completionPoll>;
type Snapshot = Extract<z.infer<typeof completionHistory>, { status: 'verified' }>;
type Evidence = z.infer<typeof completionEvidence>;
type Event = { lower: number; upper: number; basis: 'save' | 'poll' | 'surviving'; role: 'archive' | 'trash' | 'unknown' };
const maxHistoryWindows = 16;

export function completionStore(storage: BbPluginApi['storage']) {
  const db = storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS iz_completion_cursor (
    source TEXT PRIMARY KEY, archive TEXT NOT NULL, trash TEXT NOT NULL, state TEXT NOT NULL, started INTEGER NOT NULL, cutover INTEGER NOT NULL
  ); CREATE TABLE IF NOT EXISTS iz_completion_email (
    source TEXT NOT NULL, member TEXT NOT NULL, present INTEGER NOT NULL,
    lower_at INTEGER, upper_at INTEGER, basis TEXT, role TEXT,
    PRIMARY KEY(source, member)
  ); CREATE INDEX IF NOT EXISTS iz_completion_time ON iz_completion_email(source, upper_at) WHERE upper_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS iz_completion_present ON iz_completion_email(source, present) WHERE present = 1;
  CREATE TABLE IF NOT EXISTS iz_completion_live (
    source TEXT NOT NULL, from_at INTEGER NOT NULL, to_at INTEGER NOT NULL, PRIMARY KEY(source, from_at)
  ); CREATE TABLE IF NOT EXISTS iz_completion_history (
    source TEXT NOT NULL, from_at INTEGER NOT NULL, to_at INTEGER NOT NULL, evidence TEXT NOT NULL,
    PRIMARY KEY(source, from_at)
  );`);
  const getCursor = db.prepare('SELECT archive, trash, state, started, cutover FROM iz_completion_cursor WHERE source = ?');
  const cursor = (source: string) => getCursor.get(source) as Cursor | undefined;
  const setCursor = db.prepare(`INSERT INTO iz_completion_cursor VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET archive=excluded.archive, trash=excluded.trash, state=excluded.state, started=excluded.started`);
  const present = db.prepare(`INSERT INTO iz_completion_email(source,member,present) VALUES (?,?,1)
    ON CONFLICT(source,member) DO UPDATE SET present=1`);
  const newMember = db.prepare('INSERT OR IGNORE INTO iz_completion_email VALUES (?, ?, 1, ?, ?, ?, ?)');
  const remove = db.prepare('UPDATE iz_completion_email SET present=0 WHERE source=? AND member=? AND present=1');
  const countPresent = db.prepare('SELECT COUNT(*) AS count FROM iz_completion_email WHERE source=? AND present=1');
  const markHistory = db.prepare(`INSERT INTO iz_completion_email VALUES (?, ?, 0, ?, ?, 'surviving', ?)
    ON CONFLICT(source,member) DO UPDATE SET lower_at=excluded.lower_at, upper_at=excluded.upper_at, basis='surviving', role=excluded.role
      WHERE iz_completion_email.lower_at IS NULL OR excluded.lower_at < iz_completion_email.lower_at`);

  function transaction<T>(write: () => T) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function save(source: string, sample: Sample) {
    if (sample.status === 'unavailable') return false;
    try {
      return transaction(() => {
        const prior = cursor(source);
        if (prior && sample.startedAt <= prior.started) return false;
        if (sample.status === 'baseline') {
          if (new Set(sample.members).size !== sample.members.length) return false;
          db.prepare('UPDATE iz_completion_email SET present=0 WHERE source=? AND present=1').run(source);
          for (const member of sample.members) present.run(source, member);
        } else {
          if (!prior || sample.cursor.archive !== prior.archive || sample.cursor.trash !== prior.trash ||
            sample.previousState !== prior.state || sample.startedAt - prior.started > 3 * samplePeriod ||
            sample.checkedAt < sample.startedAt || sample.checkedAt - prior.started > 3 * samplePeriod ||
            new Set(sample.added.map(row => row.key)).size !== sample.added.length ||
            new Set(sample.removed).size !== sample.removed.length) return false;
          const reinserted = new Set(sample.added.map(row => row.key));
          for (const member of sample.removed) {
            if (!reinserted.has(member) && remove.run(source, member).changes !== 1) throw new Diverged();
          }
          for (const row of sample.added) {
            const exact = row.savedAt !== undefined && row.savedAt > prior.started && row.savedAt + 1000 <= sample.checkedAt;
            const lower = exact ? row.savedAt! : prior.started;
            const upper = exact ? lower + 1 : sample.checkedAt + 1;
            if (newMember.run(source, row.key, lower, upper, exact ? 'save' : 'poll', row.role).changes === 0) {
              present.run(source, row.key);
            }
          }
          if ((countPresent.get(source) as { count: number }).count !== sample.total) throw new Diverged();
          db.prepare('INSERT INTO iz_completion_live VALUES (?,?,?)').run(source, prior.started, sample.checkedAt + 1);
        }
        setCursor.run(source, sample.cursor.archive, sample.cursor.trash, sample.cursor.state, sample.startedAt,
          prior?.cutover ?? sample.startedAt);
        return true;
      });
    } catch (error) {
      if (error instanceof Diverged) return false;
      throw error;
    }
  }

  const overlap = db.prepare(`SELECT evidence FROM iz_completion_history WHERE source=? AND from_at < ? AND to_at > ?
    ORDER BY from_at LIMIT ${maxHistoryWindows}`);
  const coverage = (source: string, bounds: FlowBounds) =>
    (overlap.all(source, bounds.to, bounds.from) as { evidence: string }[]).map(row => completionEvidence.parse(JSON.parse(row.evidence)));

  function plan(source: string, request: FlowBounds) {
    const cutover = cursor(source)?.cutover;
    if (cutover === undefined) return { status: 'no_baseline' } as const;
    const range = { from: request.from, to: Math.min(request.to, cutover) };
    if (range.to <= range.from) return { status: 'outside_history' } as const;
    const prior = coverage(source, range);
    const verified = prior.find(row => row.from <= range.from && row.to >= range.to);
    if (verified) return { status: 'already_verified', evidence: verified } as const;
    const n = db.prepare('SELECT COUNT(*) AS count FROM iz_completion_history WHERE source=?').get(source) as { count: number };
    if (prior.length || n.count >= maxHistoryWindows) return { status: 'overlap_or_limit' } as const;
    return { status: 'eligible', range } as const;
  }

  function saveHistory(source: string, range: FlowBounds, result: Snapshot) {
    const unique = new Set(result.entries.map(([member]) => member));
    if (result.checkedAt < range.to || result.copies < result.distinct || unique.size !== result.entries.length ||
      result.usable + result.ambiguous + result.missing !== result.distinct || result.entries.length > result.usable ||
      result.entries.some(([, at]) => at < range.from || at >= range.to)) {
      return { status: 'invalid_evidence' } as const;
    }
    return transaction(() => {
      const current = plan(source, range);
      if (current.status !== 'eligible') return current;
      if (current.range.to !== range.to) return { status: 'outside_history' } as const;
      let earliest: number | null = null, latest: number | null = null;
      let entries = 0;
      for (const [member, at, role] of result.entries) {
        if (!markHistory.run(source, member, at, at + 1, role).changes) continue;
        earliest = earliest === null ? at : Math.min(earliest, at);
        latest = latest === null ? at : Math.max(latest, at);
        entries++;
      }
      const { checkedAt, distinct, copies, usable, ambiguous, missing } = result;
      const evidence = { ...range, checkedAt, distinct, copies, usable, ambiguous, missing, entries, earliest, latest };
      db.prepare('INSERT INTO iz_completion_history VALUES (?, ?, ?, ?)').run(source, range.from, range.to, JSON.stringify(evidence));
      return { status: 'saved', evidence } as const;
    });
  }

  const getEvents = db.prepare(`SELECT lower_at AS lower, upper_at AS upper, basis, role FROM iz_completion_email
    WHERE source=? AND upper_at > ? AND upper_at <= ? AND lower_at >= ? ORDER BY upper_at`);
  const getWindows = db.prepare(`SELECT from_at AS "from", to_at AS "to" FROM iz_completion_live
    WHERE source=? AND from_at < ? AND to_at > ? ORDER BY from_at`);
  function read(source: string, bounds: FlowBounds, bins: FlowBounds[]) {
    const history = coverage(source, bounds);
    const live = getWindows.all(source, bounds.to, bounds.from) as FlowBounds[];
    const observedDays = daysCovered(live, bounds);
    const reconstructedDays = daysCovered(history, bounds);
    const coveredDays = observedDays + reconstructedDays;
    const counts: (number | null)[] = bins.map(bin => live.some(window => intersects(window, bin)) || history.some(window => intersects(window, bin)) ? 0 : null);
    if (!coveredDays) return { completed: null, bins: counts };

    const completed: z.infer<typeof completionMeasure> = { count: 0, perDay: 0, coveredDays, observedDays, reconstructedDays,
      archived: 0, trashed: 0, unattributed: 0, observed: 0, observedExact: 0, reconstructed: 0, history };
    let index = 0;
    for (const row of getEvents.iterate(source, bounds.from, bounds.to, bounds.from) as Iterable<Event>) {
      while (row.upper > bins[index].to) index++;
      counts[index] = (counts[index] ?? 0) + 1;
      completed.count++;
      if (row.role === 'archive') completed.archived++;
      else if (row.role === 'trash') completed.trashed++;
      else completed.unattributed++;
      if (row.basis === 'surviving') completed.reconstructed++;
      else {
        completed.observed++;
        if (row.basis === 'save') completed.observedExact++;
      }
    }
    completed.perDay = completed.count / coveredDays;
    return { completed, bins: counts };
  }
  return { cursor, save, plan, saveHistory, read };
}

class Diverged extends Error {}
const intersects = (a: FlowBounds, b: FlowBounds) => a.from < b.to && a.to > b.from;
function daysCovered(windows: FlowBounds[], bounds: FlowBounds) {
  let days = 0;
  let end = bounds.from;
  for (const window of windows) {
    const from = Math.max(end, window.from);
    const to = Math.min(window.to, bounds.to);
    if (to > from) {
      days += calendarDays({ from, to });
      end = to;
    }
  }
  return days;
}
