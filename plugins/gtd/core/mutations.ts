import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import { mutationCommand } from '../contract.ts';

export type Command = z.output<typeof mutationCommand>;
export type MutationResult = 'applied' | 'needs_attention' | 'retry' | 'unresolved';
type State = 'pending' | 'applied' | 'needs_attention';
type Row = {
  request_id: string; caller: string; command: string; scope: string; target: string;
  dependency: string | null; waiting_for_move: string | null; state: State; prepared: string | null; reason: MutationResult | null;
};

export function unsettledAdmissions(db: ReturnType<BbPluginApi['storage']['database']>,
  schema: 'main' | 'gtd_recovery_copy' = 'main', cohortScope: string | null = null) {
  return !!db.prepare(`SELECT 1 FROM ${schema}.gtd_mutations
    WHERE state != 'applied' AND (state = 'pending' OR prepared IS NOT NULL)
      AND (? IS NULL OR scope != ? OR prepared IS NOT NULL) LIMIT 1`).get(cohortScope, cohortScope);
}

export function mutations(bb: BbPluginApi, run: (command: Command, scope: string, caller: string,
  prepared: string | null, remember: (change: string) => void, signal: AbortSignal, waitingForMove: string | null) => Promise<MutationResult>) {
  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS gtd_mutations (
    sequence INTEGER PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, caller TEXT NOT NULL, command TEXT NOT NULL,
    scope TEXT NOT NULL, target TEXT NOT NULL, dependency TEXT, state TEXT NOT NULL, prepared TEXT,
    retry_at INTEGER NOT NULL DEFAULT 0, reason TEXT, waiting_for_move TEXT
  );
  CREATE INDEX IF NOT EXISTS gtd_mutations_pending ON gtd_mutations (target, sequence) WHERE state = 'pending'`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('gtd_mutations') WHERE name = 'waiting_for_move'").get())
    db.exec('ALTER TABLE gtd_mutations ADD COLUMN waiting_for_move TEXT');
  const find = db.prepare('SELECT * FROM gtd_mutations WHERE request_id = ?');
  const insert = db.prepare(`INSERT INTO gtd_mutations (request_id, caller, command, scope, target, dependency, waiting_for_move, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`);
  const next = db.prepare(`SELECT work.* FROM gtd_mutations work
    LEFT JOIN gtd_mutations prerequisite ON prerequisite.request_id = work.dependency
    WHERE work.state = 'pending' AND work.retry_at <= ?
      AND (work.dependency IS NULL OR prerequisite.state = 'applied')
      AND NOT EXISTS (SELECT 1 FROM gtd_mutations earlier WHERE earlier.state = 'pending'
        AND earlier.target = work.target AND earlier.sequence < work.sequence
        AND (earlier.dependency IS NULL OR earlier.dependency = work.dependency
          OR EXISTS (SELECT 1 FROM gtd_mutations dep WHERE dep.request_id = earlier.dependency AND dep.state = 'applied')))
    ORDER BY work.sequence LIMIT 1`);
  const savePreparation = db.prepare('UPDATE gtd_mutations SET prepared = ? WHERE request_id = ?');
  const update = db.prepare('UPDATE gtd_mutations SET state = ?, reason = ?, retry_at = ?, prepared = ? WHERE request_id = ?');
  const controller = new AbortController();
  let task: Promise<void> | undefined;
  let wakeRequested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function read(caller: string, requestId: string) {
    const row = find.get(requestId) as Row | undefined;
    return row?.caller === caller ? row : undefined;
  }

  async function drain() {
    for (let count = 0; count < 32 && !controller.signal.aborted; count++) {
      const row = next.get(Date.now()) as Row | undefined;
      if (!row) return;
      let result: MutationResult;
      let prepared = row.prepared;
      try {
        result = await run(mutationCommand.parse(JSON.parse(row.command)), row.scope, row.caller, prepared, change => {
          savePreparation.run(change, row.request_id);
          prepared = change;
        }, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]), row.waiting_for_move);
      } catch { result = 'retry'; }
      if (controller.signal.aborted) return;
      const pending = result === 'retry' || result === 'unresolved';
      update.run(pending ? 'pending' : result, result, pending ? Date.now() + 5_000 : 0,
        result === 'applied' ? null : prepared, row.request_id);
      if (result !== 'applied' && result !== row.reason)
        bb.log.warn(`GTD mutation stage=delivery outcome=${result} requestId=${row.request_id}`);
    }
  }

  function tick() {
    if (controller.signal.aborted) return Promise.resolve();
    if (task) return task;
    wakeRequested = false;
    task = drain().catch(() => { bb.log.warn('GTD mutation stage=tracking outcome=unavailable'); }).finally(() => {
      task = undefined;
      if (wakeRequested) wake();
    });
    return task;
  }

  function wake() {
    if (controller.signal.aborted || timer) return;
    if (task) { wakeRequested = true; return; }
    timer = setTimeout(() => { timer = undefined; void tick(); }, 0);
    timer.unref();
  }

  bb.background.schedule('deliver-mutations', '* * * * *', tick);
  wake();
  bb.onDispose(async () => {
    controller.abort();
    clearTimeout(timer);
    await task;
  });

  return {
    prior(caller: string, command: Command) {
      const row = find.get(command.requestId) as Row | undefined;
      return row ? row.caller === caller && row.command === JSON.stringify(command) ? 'accepted' as const : 'rejected' as const : undefined;
    },
    accept(caller: string, command: Command, scope: string, target: string, dependency?: string, waitingForMove?: string) {
      const prior = this.prior(caller, command);
      if (prior) return prior;
      if (controller.signal.aborted) return 'rejected' as const;
      insert.run(command.requestId, caller, JSON.stringify(command), scope, target, dependency ?? null, waitingForMove ?? null);
      wake();
      return 'accepted' as const;
    },
    request(caller: string, id: string) {
      const row = read(caller, id);
      return row ? { scope: row.scope, command: mutationCommand.parse(JSON.parse(row.command)) } : undefined;
    },
    rebindWaitingForMove(planId: string, scope: string, target: string) {
      db.prepare(`UPDATE gtd_mutations SET target = ? WHERE waiting_for_move = ? AND scope = ?
        AND state = 'pending' AND prepared IS NULL`).run(target, planId, scope);
    },
    outcome(caller: string, id: string): State | 'not_found' {
      let row = read(caller, id);
      if (!row) return 'not_found';
      const state = row.state;
      while (row?.state === 'pending' && row.dependency) row = read(caller, row.dependency);
      return row?.state === 'needs_attention' ? 'needs_attention' : state;
    },
    attention() {
      return (db.prepare(`SELECT request_id, command FROM gtd_mutations WHERE state = 'needs_attention'
        ORDER BY sequence DESC LIMIT 20`).all() as Pick<Row, 'request_id' | 'command'>[]).map(row => ({
        requestId: row.request_id, command: mutationCommand.parse(JSON.parse(row.command)),
      }));
    },
    ownershipEvidence(vault: string, touches: (path: unknown) => boolean, move?: { planId: string; scope: string }) {
      const rows = db.prepare(`SELECT sequence, request_id, target, state, prepared, waiting_for_move, scope FROM gtd_mutations
        WHERE NOT json_valid(target) OR json_extract(target, '$[0]') = ? ORDER BY sequence`)
        .iterate(vault) as Iterable<Pick<Row, 'request_id' | 'target' | 'state' | 'prepared' | 'waiting_for_move' | 'scope'> & { sequence: number }>;
      const exact: [number, string, State][] = [];
      let held = false;
      for (const row of rows) {
        let path: unknown;
        try { path = JSON.parse(row.target)[1]; } catch {}
        const prepared = row.prepared === null ? undefined : JSON.parse(row.prepared);
        if (typeof path !== 'string' || touches(path) || prepared?.vaultId === vault && touches(prepared.path)) {
          exact.push([row.sequence, row.request_id, row.state]);
          // This row was admitted against this move's journal and has no legacy write to settle.
          const waiting = move && typeof path === 'string' && row.waiting_for_move === move.planId &&
            row.scope === move.scope && row.prepared === null;
          held ||= row.state === 'pending' && !waiting || row.state !== 'applied' && row.prepared !== null;
        }
      }
      return { held, rows: exact };
    },
    cutoverEvidence(scope: string, vaultId: string, excludedScope = '') {
      return db.prepare<[string, string, string], { pending: number; unresolved: number }>(`SELECT
        count(*) FILTER (WHERE state = 'pending') AS pending,
        count(*) FILTER (WHERE state != 'applied' AND prepared IS NOT NULL) AS unresolved
        FROM gtd_mutations WHERE state != 'applied' AND (scope = ? OR
          CASE WHEN json_valid(target) THEN json_extract(target, '$[0]') = ? ELSE true END)
          AND scope != ?`).get(scope, vaultId, excludedScope)!;
    },
  };
}
