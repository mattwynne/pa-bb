import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { jobTable, recording, type Checks, type Job } from '../application/checks.ts';
import type { Imports, Readiness } from './imports.ts';
import type { ObsidianSync } from './sync.ts';
import type { Writes } from './writes.ts';
import type { ThreadLinkRecord } from '../application/thread-links.ts';

type Starts = (typeof jobTable)[Job]['starts'];
const everyMinute = '* * * * *';
/** BB schedules another module registers, through `recorded`. */
const registeredElsewhere: Starts[] = ['flow-history', 'deliver-mutations'];
type Seen = { generation: string; version: string }[];
type Work = { writes: Writes; imports: Imports; ready: Readiness; sync: ObsidianSync; production: { syncScheduledPage(signal: AbortSignal): Promise<Seen> };
  threadRecord: Pick<ThreadLinkRecord, 'refresh'> };

/**
 * GTD's scheduled jobs run only through `run`, which records each run as its job in jobTable, and every BB schedule
 * that starts one is registered here or through `recorded`. So no job is scheduled without its record.
 */
export function jobSchedule(bb: BbPluginApi, record: Checks, { writes, imports, ready, sync, production, threadRecord }: Work) {
  return {
    /** The plugin API core/flow.ts and core/mutations.ts schedule through: their runs are recorded as their jobs. */
    recorded: recording(bb, record, Object.fromEntries((Object.entries(jobTable) as [Job, (typeof jobTable)[Job]][])
      .filter(([, { starts }]) => registeredElsewhere.includes(starts)).map(([job, { starts }]) => [starts, job]))),
    /** Each minute, and once at start, reactivate deferred Projects that are due. */
    startReactivation(tick: (startup?: boolean) => Promise<void> | undefined) {
      bb.background.schedule('project-reactivation', everyMinute, () => record.run('reactivation', async () => { await tick(); }));
      bb.background.service('project-reactivation-startup', { async start(signal) {
        if (!signal.aborted) void tick(true);
      } });
    },
    /** The one-time imports at start, and each minute the jobs that keep GTD and Obsidian in step, in this order. */
    start() {
      bb.background.service('project-catalog-import', { async start(signal) {
        void imports.start(AbortSignal.any([signal, writes.lifetime, AbortSignal.timeout(180_000)]));
      } });
      bb.background.schedule('production-action-delivery', everyMinute, async () => {
        // The imports are a job until all seven have finished.
        if (ready.imports() < 7) await record.run('imports', imports.retry);
        const signal = AbortSignal.any([writes.lifetime, AbortSignal.timeout(45_000)]);
        await sync.refreshListings(signal);
        await writes.withWrite(async () => {
          await sync.runProjection(signal);
          const started = performance.now();
          let seen: Seen = [];
          await record.run('todo_audit', async () => (seen = await production.syncScheduledPage(signal)).length);
          await sync.refreshConversations(seen, performance.now() - started, signal);
        });
        // GTD's copy of its linked threads, refreshed from BB. It writes only GTD's database, so it runs outside write admission.
        await record.run('thread_links', () => threadRecord.refresh(signal)).catch(() => undefined);
      });
    },
  };
}
