import { setTimeout as delay } from 'node:timers/promises';
import { cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { completionStore } from './completion-store.ts';
import { completionBounds, completionCursor, completionHistory, completionHistoryPage, completionHistoryStart, completionPoll } from './completion-contract.ts';
import { samplePeriod } from './history-contract.ts';
import { trashBackfillCommands } from './trash-backfill.ts';
import type { folderHistory } from './history.ts';

export function registerCompletion(bb: BbPluginApi, { sources, trash }: ReturnType<typeof folderHistory>) {
  const store = completionStore(bb.storage);
  const lifetime = new AbortController();
  const currentSource = () => sources().find(row => row.id.startsWith('fastmail:'))?.id;
  let collection: Promise<void> | undefined;
  let rebaseline = false;

  function collect() {
    if (collection || lifetime.signal.aborted) return;
    const source = currentSource();
    if (!source) return;
    collection = (async () => {
      try {
        const prior = store.cursor(source);
        const input: CompletionInput = { accountId: source.slice('fastmail:'.length) };
        if (prior && !rebaseline && Date.now() - prior.started <= 3 * samplePeriod) {
          input.cursor = { archive: prior.archive, trash: prior.trash, state: prior.state };
          input.previousStartedAt = prior.started;
        }
        const sample = await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroCompletionPoll', input,
          outputSchema: completionPoll, signal: lifetime.signal });
        lifetime.signal.throwIfAborted();
        if (sample.status === 'unavailable') return;
        rebaseline = !store.save(source, sample);
        if (rebaseline) bb.log.warn('Inbox Zero completion_poll baseline_diverged');
      } catch {
        if (!lifetime.signal.aborted) bb.log.warn('Inbox Zero completion_poll read_failed');
      }
    })().finally(() => { collection = undefined; });
    return collection;
  }
  let backfill: Promise<void> | undefined;
  let outcome: { status: string; reason?: string; evidence?: unknown } = { status: 'idle' };

  bb.background.schedule('completion-flow', '*/15 * * * *', collect);
  void collect();
  bb.onDispose(async () => {
    lifetime.abort();
    await Promise.allSettled([collection, backfill]);
  });

  bb.cli.register(defineCli({ name: 'inbox-zero', summary: 'Manage Inbox Zero Mail flow history', commands: {
    ...trashBackfillCommands(bb, trash, currentSource),
    'backfill-completions': cliCommand({
      summary: 'Reconstruct first surviving Archive or Trash saves before the live cutover',
      positionals: [
        { name: 'from', description: 'Inclusive UTC Unix milliseconds', required: true },
        { name: 'to', description: 'Exclusive UTC Unix milliseconds, trimmed to the live cutover', required: true },
      ],
      options: { apply: { type: 'boolean', description: 'Scan Fastmail and save verified local history' } },
      run(input) {
        const respond = (result: object, exitCode = 0) => ({ exitCode, stdout: JSON.stringify(result) });
        const range = completionBounds.safeParse({ from: Number(input.positionals.from), to: Number(input.positionals.to) });
        if (!range.success || range.data.from >= range.data.to || range.data.to > Date.now() ||
          range.data.to - range.data.from > 733 * 86_400_000) return respond({ status: 'invalid_range' }, 1);
        const source = currentSource();
        if (!source) return respond({ status: 'no_account' }, 1);
        const planned = store.plan(source, range.data);
        if (!input.options.apply || planned.status !== 'eligible') return respond(planned);
        if (backfill || lifetime.signal.aborted) return respond({ status: 'busy' }, 1);
        outcome = { status: 'running' };
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(245_000)]);
        backfill = (async () => {
          try {
            const result = await readCompletionHistory(bb, source.slice('fastmail:'.length), planned.range, signal);
            signal.throwIfAborted();
            outcome = result.status === 'unavailable' ? result : store.saveHistory(source, planned.range, result);
            if (outcome.status === 'invalid_evidence') bb.log.warn('Inbox Zero completion_backfill invalid_evidence');
          } catch {
            outcome = { status: 'unavailable', reason: signal.aborted ? 'interrupted' : 'read_or_save_failed' };
            if (!lifetime.signal.aborted) bb.log.warn('Inbox Zero completion_backfill read_or_save_failed');
          }
        })().finally(() => { backfill = undefined; });
        return respond({ status: 'running', range: planned.range });
      },
    }),
    'completion-backfill-status': cliCommand({
      summary: 'Read the running or latest completion reconstruction outcome',
      run() { return { exitCode: 0, stdout: JSON.stringify(outcome) }; },
    }),
  } }));
  return store;
}

type CompletionInput = { accountId: string; cursor?: z.infer<typeof completionCursor>; previousStartedAt?: number };


export async function readCompletionHistory(bb: Pick<BbPluginApi, 'sdk' | 'log'>, accountId: string,
  range: z.infer<typeof completionBounds>, signal: AbortSignal): Promise<z.infer<typeof completionHistory>> {
  const start = await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroCompletionHistoryStart',
    input: { accountId, ...range }, outputSchema: completionHistoryStart, signal });
  if (start.status === 'unavailable') return start;
  const entries: Extract<z.infer<typeof completionHistory>, { status: 'verified' }>['entries'] = [];
  let header: string | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      const page = await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroCompletionHistoryPage',
        input: { job: start.job, offset: entries.length }, outputSchema: completionHistoryPage, signal });
      if (page.status === 'unavailable') return page;
      if (page.status === 'running') {
        if (header !== undefined) return { status: 'unavailable', reason: 'read_failed' };
        await delay(1500, undefined, { signal });
        continue;
      }
      const { status: _, offset, total, entries: data, ...sample } = page;
      const identity = JSON.stringify([total, sample]);
      if ((header !== undefined && header !== identity) || offset !== entries.length ||
        data.length !== Math.min(1000, total - offset)) return { status: 'unavailable', reason: 'read_failed' };
      header = identity;
      for (const entry of data) entries.push(entry);
      if (entries.length === total) return { status: 'verified', ...sample, entries };
    }
  } finally {
    try {
      await bb.sdk.plugins.callRpc({ pluginId: 'fastmail', method: 'inboxZeroCompletionHistoryCancel',
        input: { job: start.job }, outputSchema: z.null(), signal: AbortSignal.timeout(5000) });
    } catch {
      if (!signal.aborted) bb.log.warn('Inbox Zero completion_backfill cleanup_unconfirmed');
    }
  }
}
