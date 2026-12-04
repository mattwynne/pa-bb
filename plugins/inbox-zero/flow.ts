import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { archiveCursor, archivePoll, arrivalCounts, archiveCycleEvidence, cycleBackfillRpc, flowRpc,
  type Flow, type FlowBounds } from './flow-contract.ts';
import { calendarDays, flowBins } from './flow-range.ts';
import { samplePeriod, type historyRpc } from './history-contract.ts';
import type { completionStore } from './completion-store.ts';
import { cycleBackfillStore } from './cycle-backfill.ts';

type Poll = z.infer<typeof archivePoll>;
type Cursor = z.infer<typeof archiveCursor>;
type Sources = z.infer<typeof historyRpc.historySources.output>;
type ArchiveTotal = { entries: number; days: number; paired: number; lower: number; upper: number };

export function archiveFlow(storage: BbPluginApi['storage']) {
  const db = storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_zero_flow_archive_cursor (
    source TEXT PRIMARY KEY, mailbox TEXT NOT NULL, state TEXT NOT NULL, started INTEGER NOT NULL
  ); CREATE TABLE IF NOT EXISTS inbox_zero_flow_archive_members (
    source TEXT NOT NULL, member TEXT NOT NULL, PRIMARY KEY(source, member)
  ); CREATE TABLE IF NOT EXISTS inbox_zero_flow_archive_windows (
    source TEXT NOT NULL, started INTEGER NOT NULL, confirmed_before INTEGER NOT NULL,
    previous_started INTEGER NOT NULL, covered_days REAL NOT NULL, entries INTEGER NOT NULL,
    paired INTEGER NOT NULL, lower_ms INTEGER NOT NULL, upper_ms INTEGER NOT NULL,
    PRIMARY KEY(source, confirmed_before)
  ); CREATE TABLE IF NOT EXISTS inbox_zero_flow_archive_exact (
    source TEXT NOT NULL, saved_at INTEGER NOT NULL, duration_ms INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS inbox_zero_flow_archive_exact_range ON inbox_zero_flow_archive_exact(source, saved_at);`);
  const backfill = cycleBackfillStore(db);

  function cursor(source: string) {
    return db.prepare('SELECT mailbox AS mailboxId, state, started FROM inbox_zero_flow_archive_cursor WHERE source = ?')
      .get(source) as (Cursor & { started: number }) | undefined;
  }

  function save(source: string, sample: Poll) {
    const clear = () => {
      db.prepare('DELETE FROM inbox_zero_flow_archive_cursor WHERE source = ?').run(source);
      db.prepare('DELETE FROM inbox_zero_flow_archive_members WHERE source = ?').run(source);
    };
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = cursor(source);
      const insert = db.prepare('INSERT OR IGNORE INTO inbox_zero_flow_archive_members VALUES (?, ?)');
      if (sample.status === 'unavailable') clear();
      else if (sample.status === 'baseline' && (!previous || sample.startedAt > previous.started)) {
        clear();
        for (const member of sample.members) insert.run(source, member);
        db.prepare('INSERT INTO inbox_zero_flow_archive_cursor VALUES (?, ?, ?, ?)')
          .run(source, sample.cursor.mailboxId, sample.cursor.state, sample.startedAt);
      } else if (sample.status === 'observed' && previous?.mailboxId === sample.cursor.mailboxId &&
          sample.previousState === previous.state && sample.startedAt > previous.started && sample.startedAt - previous.started <= 3 * samplePeriod &&
          sample.checkedAt >= sample.startedAt) {
        const entries = sample.added.filter(({ member }) => insert.run(source, member).changes === 1);
        const current = new Set(sample.added.map(row => row.member));
        const remove = db.prepare('DELETE FROM inbox_zero_flow_archive_members WHERE source = ? AND member = ?');
        for (const member of sample.removed) {
          if (!current.has(member)) remove.run(source, member);
        }
        const { total } = db.prepare('SELECT COUNT(*) AS total FROM inbox_zero_flow_archive_members WHERE source = ?')
          .get(source) as { total: number };
        if (total !== sample.total || total > 50_000) {
          clear();
          db.exec('COMMIT');
          return false;
        }
        let paired = 0, lower = 0, upper = 0;
        const insertExact = db.prepare('INSERT INTO inbox_zero_flow_archive_exact VALUES (?, ?, ?)');
        for (const { receivedAt, savedAt } of entries) {
          if (receivedAt === null || receivedAt > sample.checkedAt) continue;
          if (savedAt !== undefined && savedAt > receivedAt && savedAt > previous.started && savedAt + 1000 <= sample.checkedAt) {
            insertExact.run(source, savedAt, savedAt - receivedAt);
          } else {
            paired++;
            lower += Math.max(0, previous.started - receivedAt);
            upper += sample.checkedAt - receivedAt;
          }
        }
        db.prepare('INSERT INTO inbox_zero_flow_archive_windows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(source, sample.startedAt, sample.checkedAt + 1, previous.started,
            calendarDays({ from: previous.started, to: sample.startedAt }), entries.length, paired, lower, upper);
        db.prepare('UPDATE inbox_zero_flow_archive_cursor SET state = ?, started = ? WHERE source = ?')
          .run(sample.cursor.state, sample.startedAt, source);
      }
      db.exec('COMMIT');
      return true;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  function read(source: string, bounds: FlowBounds, bins: FlowBounds[]) {
    const aggregate = db.prepare(`SELECT COALESCE(SUM(entries), 0) AS entries, COALESCE(SUM(covered_days), 0) AS days,
        COALESCE(SUM(paired), 0) AS paired, COALESCE(SUM(lower_ms), 0) AS lower, COALESCE(SUM(upper_ms), 0) AS upper
      FROM inbox_zero_flow_archive_windows WHERE source = ? AND confirmed_before > ? AND confirmed_before <= ?
        AND previous_started >= ?`);
    const live = bins.map(bin => aggregate.get(source, bin.from, bin.to, bounds.from) as ArchiveTotal);
    const exact = db.prepare(`SELECT COUNT(*) AS paired, COALESCE(SUM(duration_ms), 0) AS duration
      FROM inbox_zero_flow_archive_exact WHERE source = ? AND saved_at >= ? AND saved_at < ?`)
      .get(source, bounds.from, bounds.to) as { paired: number; duration: number };
    const firstLive = backfill.firstLive(source);
    const cutoff = Math.min(bounds.to, firstLive ?? bounds.to);
    const historical = db.prepare(`SELECT captured_at AS at, emails FROM inbox_zero_archive_distinct
      WHERE source = ? AND captured_at >= ? AND captured_at < ? ORDER BY captured_at`)
      .all(source, bounds.from, cutoff) as { at: number; emails: number }[];
    const survivors = bins.map(() => ({ entries: 0, days: 0 }));
    let index = 0;
    for (let i = 1; i < historical.length; i++) {
      const before = historical[i - 1];
      const after = historical[i];
      while (after.at >= bins[index].to) index++;
      survivors[index].entries += after.emails - before.emails;
      survivors[index].days += calendarDays({ from: before.at, to: after.at });
    }
    return { live, survivors, exact, backfilled: backfill.totals(source, bounds, firstLive) };
  }

  return { cursor, save, read, backfill };
}

export function summarizeFlow(bounds: FlowBounds, bins: FlowBounds[], queried: FlowBounds[], arrivals: (number | null)[],
  evidence: ReturnType<ReturnType<typeof archiveFlow>['read']>,
  completion?: ReturnType<ReturnType<typeof completionStore>['read']>): Flow {
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const arrivalsDays = sum(queried.map((bin, i) => arrivals[i] === null ? 0 : calendarDays(bin)));
  const arrivalTotal = sum(arrivals.map(value => value ?? 0));
  const observedDays = sum(evidence.live.map(bin => bin.days));
  const survivingDays = sum(evidence.survivors.map(bin => bin.days));
  const observedEntries = sum(evidence.live.map(bin => bin.entries));
  const survivingEntries = sum(evidence.survivors.map(bin => bin.entries));
  const archiveDays = observedDays + survivingDays;
  const archiveTotal = observedEntries + survivingEntries;
  const backfilled = evidence.backfilled.paired;
  const exact = evidence.exact.paired + backfilled;
  const duration = evidence.exact.duration + evidence.backfilled.duration;
  const paired = sum(evidence.live.map(bin => bin.paired)) + exact;
  return {
    selectedDays: calendarDays(bounds),
    arrivals: arrivalsDays ? { count: arrivalTotal, coveredDays: arrivalsDays, perDay: arrivalTotal / arrivalsDays } : null,
    arrivalStatus: !queried.length ? 'outside' : !arrivalsDays ? 'unavailable' : arrivals.includes(null) ? 'partial' : 'available',
    completed: completion?.completed ?? null,
    archive: archiveDays ? { count: archiveTotal, coveredDays: archiveDays, perDay: archiveTotal / archiveDays } : null,
    observedDays, survivingDays, observedEntries, survivingEntries,
    cycle: paired ? { paired, exact, backfilled, lowerMs: (sum(evidence.live.map(bin => bin.lower)) + duration) / paired,
      upperMs: (sum(evidence.live.map(bin => bin.upper)) + duration) / paired } : null,
    bins: bins.map((bin, i) => {
      const live = evidence.live[i], historical = evidence.survivors[i];
      return { ...bin, arrivals: arrivals[i] ?? null, completed: completion?.bins[i] ?? null, archive: live.days || historical.days ? live.entries + historical.entries : null };
    }),
  };
}

export function registerMailFlow(bb: BbPluginApi, sources: () => Sources, completion?: ReturnType<typeof completionStore>) {
  const store = archiveFlow(bb.storage);
  const lifetime = new AbortController();
  let collecting: Promise<void> | undefined;
  let backfilling: Promise<z.infer<typeof cycleBackfillRpc.flowBackfillCycles.output>> | undefined;
  const cached = new Map<string, { count: number; expires: number }>();
  const pending = new Map<string, Promise<(number | null)[]>>();
  const cacheLimit = 256;

  function collect() {
    if (collecting || lifetime.signal.aborted) return;
    collecting = (async () => {
      try {
        const source = sources().find(row => row.id.startsWith('fastmail:'))?.id;
        if (!source) return;
        const input: Record<string, string | number | Cursor> = { accountId: source.slice('fastmail:'.length) };
        const previous = store.cursor(source);
        if (previous && Date.now() - previous.started <= 3 * samplePeriod) {
          input.cursor = { mailboxId: previous.mailboxId, state: previous.state };
          input.previousStartedAt = previous.started;
        }
        const sample = await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroArchivePoll',
          input, outputSchema: archivePoll, signal: lifetime.signal });
        lifetime.signal.throwIfAborted();
        if (!store.save(source, sample)) bb.log.warn('Inbox Zero archive_flow baseline_diverged');
      } catch {
        if (!lifetime.signal.aborted) bb.log.warn('Inbox Zero archive_flow collection_failed');
      }
    })().finally(() => { collecting = undefined; });
    return collecting;
  }
  bb.background.schedule('archive-flow', '*/15 * * * *', collect);
  void collect();
  bb.onDispose(async () => {
    lifetime.abort();
    await Promise.allSettled([collecting, backfilling, ...pending.values()]);
  });

  async function receive(source: string, ranges: FlowBounds[]) {
    if (source === 'imported' || !ranges.length || lifetime.signal.aborted) return ranges.map(() => null);
    const keys = ranges.map(range => JSON.stringify([source, range.from, range.to]));
    const started = Date.now();
    const known = keys.map(key => {
      const value = cached.get(key);
      return value && value.expires > started ? value.count : undefined;
    });
    const missing = ranges.filter((_, index) => known[index] === undefined);
    if (!missing.length) return known as number[];
    const key = JSON.stringify([source, missing]);
    let read = pending.get(key);
    if (!read) {
      if (pending.size >= 4) return known.map(value => value ?? null);
      read = (async () => {
        try {
          const counts = await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroArrivalCounts',
            input: { accountId: source.slice('fastmail:'.length), ranges: missing },
            outputSchema: arrivalCounts, signal: lifetime.signal });
          if (counts.length !== missing.length) throw new Error('Incomplete totals');
          return counts;
        } catch {
          if (!lifetime.signal.aborted) bb.log.warn('Inbox Zero arrival_flow read_failed');
          return missing.map(() => null);
        }
      })().finally(() => pending.delete(key));
      pending.set(key, read);
    }
    const counts = await read;
    let offset = 0;
    return known.map((value, index) => {
      if (value !== undefined) return value;
      const count = counts[offset++];
      if (count !== null) {
        cached.set(keys[index], { count, expires: started + 5 * 60_000 });
        if (cached.size > cacheLimit) cached.delete(cached.keys().next().value!);
      }
      return count;
    });
  }

  async function read({ source, from, to }: z.infer<typeof flowRpc.flowRead.input>) {
    requireSource(source);
    const bounds = { from, to };
    const bins = flowBins(bounds);
    // Do not represent time after the read as observed. Stable completed bins can be reused across ranges.
    const asOf = Math.floor(Date.now() / 1000) * 1000;
    const queried = bins.filter(bin => bin.from < asOf).map(bin => ({ from: bin.from, to: Math.min(bin.to, asOf) }));
    const arrivals = await receive(source, queried);
    return summarizeFlow(bounds, bins, queried, arrivals, store.read(source, bounds, bins), completion?.read(source, bounds, bins));
  }

  function requireSource(source: string) {
    if (!sources().some(row => row.id === source)) {
      throw new experimental_PluginRpcRefusal({ code: 'not_found', message: 'This Inbox Zero history source is unavailable.' });
    }
  }
  type BackfillResult = z.infer<typeof cycleBackfillRpc.flowBackfillCycles.output>;
  async function applyBackfill(source: string, requested: FlowBounds, range: FlowBounds, signal: AbortSignal): Promise<BackfillResult> {
    const inspect = () => store.backfill.inspect(source, requested);
    let result: z.infer<typeof archiveCycleEvidence>;
    try {
      result = await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroArchiveCycleRead',
        input: { accountId: source.slice('fastmail:'.length), ...range }, outputSchema: archiveCycleEvidence, signal });
      signal.throwIfAborted();
    } catch {
      if (!signal.aborted) bb.log.warn('Inbox Zero archive_cycle_backfill provider_read_failed');
      return { ...inspect(), status: 'unavailable', reason: 'read_failed' };
    }
    if (result.status === 'unavailable') return { ...inspect(), ...result };
    if (result.pairs.length > result.candidates || result.candidates > result.searched) {
      bb.log.warn('Inbox Zero archive_cycle_backfill invalid_provider_counts');
      return { ...inspect(), status: 'unavailable', reason: 'read_failed' };
    }
    try {
      if (!store.backfill.save(source, requested, range, result.pairs, Date.now())) {
        return { ...inspect(), status: 'unavailable', reason: 'changed' };
      }
    } catch {
      bb.log.warn('Inbox Zero archive_cycle_backfill storage_failed');
      return { ...inspect(), status: 'unavailable', reason: 'storage_unavailable' };
    }
    return { ...inspect(), status: result.pairs.length ? 'saved' : 'empty', searched: result.searched, candidates: result.candidates };
  }

  bb.rpc.register({ ...flowRpc, ...cycleBackfillRpc }, {
    flowRead: (input, context) => {
      if (context.experimental_caller.kind !== 'client') {
        throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Use the Inbox Zero mail flow tool.' });
      }
      return read(input);
    },
    async flowBackfillCycles({ source, from, to, apply }, context): Promise<BackfillResult> {
      if (context.experimental_caller.kind !== 'client') {
        throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Use the Inbox Zero cycle backfill RPC from BB.' });
      }
      requireSource(source);
      const requested = { from, to };
      const plan = store.backfill.inspect(source, requested);
      if (!apply) return { ...plan, status: 'preview' };
      if (!plan.eligible) return { ...plan, status: 'no_range' };
      if (backfilling) return { ...plan, status: 'unavailable', reason: 'busy' };
      const signal = AbortSignal.any([lifetime.signal, context.experimental_signal ?? lifetime.signal]);
      if (signal.aborted) return { ...plan, status: 'unavailable', reason: 'read_failed' };
      backfilling = applyBackfill(source, requested, plan.eligible, signal).finally(() => { backfilling = undefined; });
      return backfilling;
    },
  }, { experimental_discoverable: false });
  bb.agents.registerTool({
    name: 'inbox_zero_mail_flow',
    parameters: flowRpc.flowRead.input,
    description: 'Read the Inbox Zero mail flow chart metrics and bins for a source from inbox_zero_folder_history and an exact [from,to) range in epoch milliseconds. Completed counts each message once across system Archive and Trash, using first observed entry live and first verified surviving save before cutover. It reports covered Vancouver days, folder attribution and history sample sizes. Arrivals count distinct surviving Fastmail emails by receivedAt, excluding current Sent and Drafts and the draft keyword. Archive counts are lower bounds from new system Archive memberships against a verified baseline between polls and historical surviving Archive memberships. Rates use covered Vancouver calendar days, including fractions. Cycle reports mean duration bounds in milliseconds. Exact counts validated Fastmail save dates within the range, including the backfilled subset reconstructed from surviving Archive messages. Other pairs and Archive throughput retain poll-window attribution. Null means unavailable.',
    execute: async input => JSON.stringify(await read(input)),
  });
}
