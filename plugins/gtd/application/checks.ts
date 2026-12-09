/** The scheduled work GTD does, each with how often it runs. */
export const jobIntervals = {
  listings: 60_000, projection: 60_000, people_follow: 60_000, people_versions: 5 * 60_000, standards: 5 * 60_000,
  todo_audit: 60_000, conversations: 60_000, imports: 60_000, plugin_requests: 60_000, reactivation: 60_000, history: 60 * 60_000,
} as const;
export type Job = keyof typeof jobIntervals;
/** One run as GTD records it: times, how many notes or entities it covered, and a result category. Never names or content. */
export type JobRun = { job: Job; startedAt: number; finishedAt: number | null; covered: number | null; ms: number | null; result: string | null };
export interface CheckStore { put(run: JobRun): void; all(): JobRun[]; owners(): number }
/** What a run reports: how many it covered, or that and its result. */
export type Outcome = number | { covered: number; result: string } | void;

/** The jobs that run once GTD's first imports have finished. */
const afterImports: Job[] = ['projection', 'people_follow', 'people_versions', 'standards', 'todo_audit', 'conversations'];

/** How many owner notes the TODO audit reads each minute. */
export const auditPage = 16;

/**
 * When each scheduled job last started and finished, kept where a restart does not lose it. A job is overdue when it
 * has not finished within three of its intervals while GTD runs. A quiet run logs nothing;
 * this record is how it is seen.
 */
export function checks(store: CheckStore, clock: () => number) {
  const startedAt = clock();
  return {
    async run<T extends Outcome>(job: Job, work: () => Promise<T> | T): Promise<T> {
      const at = clock(), last = store.all().find(run => run.job === job);
      store.put({ job, startedAt: at, finishedAt: last?.finishedAt ?? null, covered: last?.covered ?? null, ms: last?.ms ?? null,
        result: last?.result ?? null });
      let outcome: Outcome = undefined, result = 'failed';
      try {
        outcome = await work();
        result = typeof outcome === 'object' ? outcome.result : 'complete';
        return outcome as T;
      } finally {
        const finished = clock();
        store.put({ job, startedAt: at, finishedAt: finished, ms: finished - at, result,
          covered: typeof outcome === 'number' ? outcome : typeof outcome === 'object' ? outcome.covered : null });
      }
    },
    /**
     * Every job's last run and whether it is overdue. Until the first imports finish, the jobs that follow them do not
     * run; after, the imports do not.
     */
    status(imported: boolean) {
      const now = clock(), runs = new Map(store.all().map(run => [run.job, run]));
      const done = new Set<Job>(imported ? ['imports'] : afterImports);
      const jobs = (Object.keys(jobIntervals) as Job[]).map(job => {
        const run = runs.get(job), interval = jobIntervals[job];
        return { job, intervalMs: interval, startedAt: run?.startedAt ?? null, finishedAt: run?.finishedAt ?? null,
          covered: run?.covered ?? null, ms: run?.ms ?? null, result: run?.result ?? null,
          overdue: !done.has(job) && now - Math.max(run?.finishedAt ?? 0, startedAt) > 3 * interval };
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
