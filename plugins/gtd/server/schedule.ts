import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { jobTable, recording, type Checks, type Job } from '../application/checks.ts';

type Starts = (typeof jobTable)[Job]['starts'];
const everyMinute = '* * * * *';
/** BB schedules another module registers, through `recorded`. */
const registeredElsewhere: Starts[] = ['flow-history', 'deliver-mutations'];
type Seen = { generation: string; version: string }[];
export type MinuteWork = {
  lifetime: AbortSignal; write<T>(action: () => Promise<T>): Promise<T>;
  importsPending(): boolean; imports(): Promise<{ covered: number; result: string }>; startImports(signal: AbortSignal): Promise<unknown>;
  listings(signal: AbortSignal): Promise<unknown>; projection(signal: AbortSignal): Promise<void>; audit(signal: AbortSignal): Promise<Seen>;
  conversations(seen: Seen, auditMs: number, signal: AbortSignal): Promise<unknown>;
};

/**
 * GTD's scheduled jobs run only through `run`, which records each run as its job in jobTable, and every BB schedule
 * that starts one is registered here or through `recorded`. So no job is scheduled without its record.
 */
export function jobSchedule(bb: BbPluginApi, record: Checks) {
  return {
    run: record.run,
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
    start(work: MinuteWork) {
      bb.background.service('project-catalog-import', { async start(signal) {
        void work.startImports(AbortSignal.any([signal, work.lifetime, AbortSignal.timeout(180_000)]));
      } });
      bb.background.schedule('production-action-delivery', everyMinute, async () => {
        // The imports are a job until all six have finished.
        if (work.importsPending()) await record.run('imports', work.imports);
        const signal = AbortSignal.any([work.lifetime, AbortSignal.timeout(45_000)]);
        await work.listings(signal);
        await work.write(async () => {
          await work.projection(signal);
          const started = performance.now();
          let seen: Seen = [];
          await record.run('todo_audit', async () => (seen = await work.audit(signal)).length);
          await work.conversations(seen, performance.now() - started, signal);
        });
      });
    },
  };
}
