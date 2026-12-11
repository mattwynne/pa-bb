import { rotationPage } from './minute-batch.ts';

const minute = 60_000;
/**
 * The scheduled work GTD does: how often each job is due, and what starts it, a BB schedule or the job it runs inside.
 * Four BB schedules start them all (server/schedule.ts).
 */
export const jobTable = {
  listings:        { every: minute,      starts: 'production-action-delivery' },
  projection:      { every: minute,      starts: 'production-action-delivery' },
  people_follow:   { every: minute,      starts: 'projection' },
  people_versions: { every: 5 * minute,  starts: 'people_follow' },
  standards:       { every: 5 * minute,  starts: 'projection' },
  todo_audit:      { every: minute,      starts: 'production-action-delivery' },
  conversations:   { every: minute,      starts: 'production-action-delivery' },
  thread_links:    { every: minute,      starts: 'production-action-delivery' },
  imports:         { every: minute,      starts: 'production-action-delivery' },
  plugin_requests: { every: minute,      starts: 'deliver-mutations' },
  reactivation:    { every: minute,      starts: 'project-reactivation' },
  history:         { every: 60 * minute, starts: 'flow-history' },
} as const;
export type Job = keyof typeof jobTable;
/** One run as GTD records it: times, how many notes or entities it covered, and a result category. Never names or content. */
export type JobRun = { job: Job; startedAt: number; finishedAt: number | null; covered: number | null; ms: number | null; result: string | null;
  /** When a run last finished with a result GTD can stand on; a run Obsidian refused or left incomplete does not count. */
  okAt: number | null };
export interface CheckStore { put(run: JobRun): void; all(): JobRun[]; owners(): number }
/** What a run reports: how many it covered, or that and its result category, or nothing. */
export type Outcome = number | { covered: number; result: string } | void;

/** Results after which what the job copies or compares is current. A job that does not record its result counts as run. */
const ok = new Set(['complete', 'held', 'unread', 'not_recorded']);
/** The jobs that run once GTD's first imports have finished. */
const afterImports: Job[] = ['projection', 'people_follow', 'people_versions', 'standards', 'todo_audit', 'conversations', 'thread_links'];

/** How many owner notes the TODO audit's rotation reads each minute. */
export const auditPage = rotationPage;

/**
 * When each scheduled job last started and finished, kept where a restart does not lose it. A job is overdue when it
 * has not finished with a result GTD can stand on within three of its intervals while GTD runs. A quiet run logs nothing; this record is how it is seen.
 */
export function checks(store: CheckStore, clock: () => number) {
  const startedAt = clock();
  return {
    /** Run one job's work and record it. A run that reports nothing is recorded as run, with its outcome not recorded. */
    async run<T extends Outcome>(job: Job, work: () => Promise<T> | T): Promise<T> {
      const at = clock(), last = store.all().find(run => run.job === job);
      store.put({ finishedAt: null, covered: null, ms: null, result: null, okAt: null, ...last, job, startedAt: at });
      let outcome: Outcome = undefined, result = 'failed';
      try {
        outcome = await work();
        result = typeof outcome === 'object' ? outcome.result : outcome === undefined ? 'not_recorded' : 'complete';
        return outcome as T;
      } finally {
        const finished = clock();
        store.put({ job, startedAt: at, finishedAt: finished, ms: finished - at, result, okAt: ok.has(result) ? finished : last?.okAt ?? null,
          covered: typeof outcome === 'number' ? outcome : outcome?.covered ?? null });
      }
    },
    /**
     * Every job's last run and whether it is overdue. Until the first imports finish, the jobs that follow them do not
     * run; after, the imports do not.
     */
    status(imported: boolean) {
      const now = clock(), runs = new Map(store.all().map(run => [run.job, run]));
      const done = new Set<Job>(imported ? ['imports'] : afterImports);
      const jobs = (Object.keys(jobTable) as Job[]).map(job => {
        const run = runs.get(job), interval = jobTable[job].every;
        return { job, intervalMs: interval, startedAt: run?.startedAt ?? null, finishedAt: run?.finishedAt ?? null,
          covered: run?.covered ?? null, ms: run?.ms ?? null, result: run?.result ?? null, okAt: run?.okAt ?? null,
          overdue: !done.has(job) && now - Math.max(run?.okAt ?? 0, startedAt) > 3 * interval };
      });
      const owners = store.owners();
      return { checkedAt: now, jobs, auditRotation: { owners, perMinute: auditPage, minutes: Math.ceil(owners / auditPage) } };
    },
  };
}
export type Checks = ReturnType<typeof checks>;

type Scheduler = { background: { schedule(name: string, cron: string, run: () => unknown): unknown } };
/** The plugin API with each named schedule's runs recorded as a job; other schedules run as they were. */
export function recording<T extends Scheduler>(bb: T, record: Checks, jobs: Record<string, Job>): T {
  const background = Object.create(bb.background) as T['background'];
  background.schedule = (name, cron, run) => bb.background.schedule(name, cron,
    jobs[name] ? () => record.run(jobs[name]!, async () => void await run()) : run);
  return Object.assign(Object.create(bb) as T, { background });
}
