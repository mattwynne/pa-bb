import { setTimeout as delay } from 'node:timers/promises';
import { cliCommand, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { trashBalanceRead, trashBalanceStart, trashTime, type trashHistory } from './trash-history.ts';

export function trashBackfillCommands(bb: BbPluginApi, store: ReturnType<typeof trashHistory>, currentSource: () => string | undefined) {
  const lifetime = new AbortController();
  let pending: Promise<void> | undefined;
  let outcome: object | undefined;
  bb.onDispose(async () => { lifetime.abort(); await pending; });
  const reply = (result: object, exitCode = 0) => ({ exitCode, stdout: JSON.stringify(result) });
  return {
    'backfill-trash-balance': cliCommand({
      summary: 'Reconstruct the historical system Trash population lower bound',
      positionals: [{ name: 'from', description: 'Inclusive Unix milliseconds, through the first direct Trash measurement', required: true }],
      options: { apply: { type: 'boolean', description: 'Scan Fastmail and save the verified aggregate locally' } },
      run(input) {
        const from = trashTime.safeParse(Number(input.positionals.from));
        if (!from.success) return reply({ status: 'invalid_start' }, 1);
        const source = currentSource();
        if (!source) return reply({ status: 'no_account' }, 1);
        const plan = store.plan(source, from.data);
        if (plan.status !== 'eligible') return reply(plan);
        const { cutoffs, ...summary } = plan;
        const window = { ...summary, observations: cutoffs.length - 1 };
        if (!input.options.apply) return reply(window);
        if (pending || lifetime.signal.aborted) return reply({ status: 'busy' }, 1);
        outcome = { ...window, status: 'running' };
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(245_000)]);
        pending = (async () => {
          try {
            const result = await readTrashBalance(bb, source.slice('fastmail:'.length), cutoffs, signal);
            signal.throwIfAborted();
            const saved = result.status === 'unavailable' ? result : store.save(source, plan, result);
            outcome = saved;
            if (saved.status === 'invalid_evidence' || saved.status === 'history_changed') {
              bb.log.warn('Inbox Zero trash_backfill ' + saved.status);
            }
          } catch {
            outcome = { status: 'unavailable', reason: signal.aborted ? 'interrupted' : 'read_or_save_failed' };
            if (!lifetime.signal.aborted) bb.log.warn('Inbox Zero trash_backfill read_or_save_failed');
          }
        })().finally(() => { pending = undefined; });
        return reply(outcome);
      },
    }),
    'trash-backfill-status': cliCommand({
      summary: 'Read the latest Trash balance reconstruction outcome',
      run() {
        const source = currentSource();
        const saved = source && store.evidence(source);
        return reply(outcome ?? (saved ? { status: 'already_verified', evidence: saved } : { status: 'idle' }));
      },
    }),
  };
}

export async function readTrashBalance(bb: Pick<BbPluginApi, 'sdk' | 'log'>, accountId: string,
  cutoffs: number[], signal: AbortSignal) {
  const start = await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroTrashBalanceStart',
    input: { accountId, cutoffs }, outputSchema: trashBalanceStart, signal });
  if (start.status === 'unavailable') return start;
  try {
    for (;;) {
      signal.throwIfAborted();
      const result = await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroTrashBalanceRead',
        input: { job: start.job }, outputSchema: trashBalanceRead, signal });
      if (result.status !== 'running') return result;
      await delay(1500, undefined, { signal });
    }
  } finally {
    try {
      await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroTrashBalanceCancel',
        input: { job: start.job }, outputSchema: z.null(), signal: AbortSignal.timeout(5000) });
    } catch {
      if (!signal.aborted) bb.log.warn('Inbox Zero trash_backfill cleanup_unconfirmed');
    }
  }
}
