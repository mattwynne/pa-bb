// Calls GTD's registered front doors in the fake host and returns each answer as the caller sees it, for tests that pin
// every answer a door can give: its value, its refusal words and the log lines it wrote.
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { Installation } from '../features/support/installation.ts';

export const source = 'vault';
type Ref = { source: string; id: string };
/** A BB thread as the synthetic host lists it, with GTD's links in its plugin metadata. */
export type Thread = {
  id: string; status?: 'active' | 'idle' | 'error' | 'pending' | 'starting' | 'stopping'; parentThreadId?: string; lifecycleOwnerThreadId?: string; sourceThreadId?: string;
  visibility?: 'visible' | 'hidden'; archived?: boolean;
  /** BB deleted the thread: its listing and archive no longer have it, but its plugin metadata stays readable, as BB keeps it. */
  deleted?: boolean;
  project?: Ref | Record<string, unknown>; area?: Ref | Record<string, unknown>;
  /** The request GTD started the thread for, as it records it in the thread's metadata. */
  creationRequest?: string;
  title?: string; createdAt?: number; archivedAt?: number;
  /** The plugin that started the thread, as BB records it. */
  originPluginId?: string;
};

/** A synthetic BB thread host: it lists, links, archives (with everything under a thread, as BB does) and spawns threads. */
export class ThreadHost {
  threads = new Map<string, Thread>();
  /** The next archive call throws. */
  failArchive = false;
  /** Runs as each archive call reaches BB, before BB archives anything. */
  beforeArchive?: () => Promise<void>;
  /** Link writes throw. */
  failLink = false;
  /** Spawning throws. */
  failSpawn = false;
  /** Spawning starts the thread, then its reply is lost. */
  loseReply = false;
  archiveCalls: string[] = [];
  /** Archiving a thread already archived answers it again, as BB may. */
  repeatArchived = false;
  spawned: { title: string; pluginMetadata: Record<string, unknown>; prompt: string }[] = [];
  /** What a hidden helper thread answers once it settles, as the Project naming helper reads it; none when undefined. */
  helperOutput?: string;
  /** Runs as each link write reaches BB, before BB stores it. */
  onLink?: (threadId: string, change: { set?: Record<string, unknown>; remove?: string[] }) => Promise<void>;
  /** Runs inside each spawn before the thread exists, to change something while GTD starts it. */
  onSpawn?: () => Promise<void>;
  /** Runs as GTD reads one thread's metadata, before BB answers, to change something between GTD's reads. */
  onMetadataRead?: (threadId: string) => void;
  /** Replaces a listing page before BB answers it. */
  onList?: (page: Thread[], args: { archived: boolean; offset: number }) => Thread[];
  /** Every thread call GTD made, in order, as `method` and its arguments (thread IDs, flags, offsets). */
  calls: string[] = [];
  /** Every call GTD made to BB, in order, as its method and its arguments without the signal, for comparing builds. */
  every: string[] = [];
  /** The methods BB does not answer until they are released, and the calls waiting on them. */
  private stalled?: { methods: Set<string>; when?: (method: string, args: Record<string, unknown>) => boolean; released: Promise<void> };
  waiting: string[] = [];
  /**
   * BB answers none of these methods until the returned release is called; then each waiting call goes on as if just made.
   * A call BB passes its signal to rejects when that signal aborts, as BB 0.50.1 does for every thread call GTD makes
   * except `archive`, `spawn` and `stop`, which it sends without one. A function chooses the calls by method and arguments.
   */
  stall(...methods: (string | ((method: string, args: Record<string, unknown>) => boolean))[]) {
    let release!: () => void;
    const when = methods.find(method => typeof method === 'function');
    this.stalled = { methods: new Set(methods.filter(method => typeof method === 'string')), ...(when && { when }),
      released: new Promise<void>(resolve => { release = resolve; }) };
    // Released calls are no longer waiting, at once.
    return () => { this.stalled = undefined; this.waiting = []; release(); };
  }
  /** Records a call and, when its method is stalled, waits for its release or, for a call BB passes its signal to, its abort. */
  async reached(method: string, args: Record<string, unknown> = {}) {
    const { signal, ...rest } = args as { signal?: AbortSignal };
    this.every.push(`${method} ${JSON.stringify(rest)}`);
    const stalled = this.stalled;
    if (!stalled || !stalled.methods.has(method) && !stalled.when?.(method, rest)) return;
    this.waiting.push(method);
    const honoured = !['threads.archive', 'threads.spawn', 'threads.stop'].includes(method) ? signal : undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(new DOMException('The operation was aborted', 'AbortError'));
        if (honoured?.aborted) return abort();
        honoured?.addEventListener('abort', abort, { once: true });
        void stalled.released.then(() => { honoured?.removeEventListener('abort', abort); resolve(); });
      });
    } finally { if (this.waiting.includes(method)) this.waiting.splice(this.waiting.indexOf(method), 1); }
  }
  add(...threads: Thread[]) { for (const thread of threads) this.threads.set(thread.id, thread); }
  /** The thread and every thread under it that BB archives with it: children, lifecycle dependents and hidden forks. */
  tree(id: string): string[] {
    const under = [...this.threads.values()].filter(t => !t.deleted).filter(t => t.parentThreadId === id || t.lifecycleOwnerThreadId === id
      || t.visibility === 'hidden' && t.sourceThreadId === id);
    return [id, ...under.flatMap(t => this.tree(t.id))];
  }
  archived() { return [...this.threads.values()].filter(t => t.archived).map(t => t.id).sort(); }
  /** BB's archive clock, for the order it lists archived threads in. */
  clock = 0;
  /** A thread as BB answers it. */
  dto(t: Thread) {
    return { id: t.id, title: t.title ?? null, titleFallback: t.title ? null : `Thread ${t.id}`, createdAt: t.createdAt ?? 1,
      status: t.status ?? 'idle', parentThreadId: t.parentThreadId ?? null, lifecycleOwnerThreadId: t.lifecycleOwnerThreadId ?? null,
      sourceThreadId: t.sourceThreadId ?? null, visibility: t.visibility ?? 'visible', archivedAt: t.archived ? t.archivedAt ?? 1 : null,
      originPluginId: t.originPluginId ?? null };
  }
  sdk() {
    const host = this;
    const metadata = (t: Thread) => ({ ...(t.project && { project: t.project }), ...(t.area && { area: t.area }) });
    return {
      projects: { async list(args: Record<string, unknown> = {}) { await host.reached('projects.list', args); return [{ id: 'personal', kind: 'personal' }]; } },
      threads: {
        async list({ archived, offset = 0, threadIds, originPluginId, ...rest }: { archived?: boolean; offset?: number; includeHidden?: boolean;
          limit?: number; threadIds?: readonly string[]; originPluginId?: string; signal?: AbortSignal } = {}) {
          await host.reached('threads.list', { archived, offset, threadIds, originPluginId, ...rest });
          host.calls.push(`list ${threadIds ? `threadIds=${threadIds.join(',')} ` : ''}${originPluginId ? `originPluginId=${originPluginId} ` : ''}` +
            `archived=${archived} offset=${offset} includeHidden=${rest.includeHidden} limit=${rest.limit}`);
          const page = [...host.threads.values()].filter(t => !t.deleted && (archived === undefined || !!t.archived === archived)
            && (!threadIds || threadIds.includes(t.id)) && (!originPluginId || t.originPluginId === originPluginId))
            .sort((a, b) => archived ? (b.archivedAt ?? 0) - (a.archivedAt ?? 0) : 0).slice(offset, offset + (rest.limit ?? 100));
          return (host.onList ? host.onList(page, { archived: !!archived, offset }) : page).map(t => host.dto(t));
        },
        async experimental_listPluginMetadata(args: { threadIds: string[]; signal?: AbortSignal }) {
          await host.reached('threads.experimental_listPluginMetadata', args);
          const { threadIds } = args;
          host.calls.push(`listPluginMetadata ${threadIds.join(',')}`);
          return { threads: threadIds.flatMap(id => {
            const t = host.threads.get(id);
            const all = t && { ...metadata(t), ...(t.creationRequest && { creationRequest: t.creationRequest }) };
            return all && Object.keys(all).length ? [{ threadId: id, metadata: all }] : [];
          }) };
        },
        async getPluginMetadata(args: { threadId: string; signal?: AbortSignal }) {
          await host.reached('threads.getPluginMetadata', args);
          const { threadId } = args;
          host.calls.push(`getPluginMetadata ${threadId}`);
          host.onMetadataRead?.(threadId);
          const t = host.threads.get(threadId);
          return t ? { ...metadata(t), ...(t.creationRequest && { creationRequest: t.creationRequest }) } : {};
        },
        async updatePluginMetadata(args: { threadId: string; set?: Record<string, Ref>; remove?: string[]; signal?: AbortSignal }) {
          await host.reached('threads.updatePluginMetadata', args);
          const { threadId, set = {}, remove = [] } = args;
          await host.onLink?.(threadId, { set, remove });
          if (host.failLink) throw new Error('PRIVATE_LINK_SENTINEL');
          const t = host.threads.get(threadId) ?? { id: threadId };
          for (const key of remove) delete (t as Record<string, unknown>)[key];
          Object.assign(t, set);
          host.threads.set(threadId, t);
          return metadata(t);
        },
        async archive(args: { threadId: string; signal?: AbortSignal }) {
          await host.reached('threads.archive', args);
          const { threadId } = args;
          host.archiveCalls.push(threadId);
          host.calls.push(`archive ${threadId}`);
          await host.beforeArchive?.();
          if (host.failArchive) throw new Error('PRIVATE_ARCHIVE_SENTINEL');
          if (host.threads.get(threadId)?.deleted) throw new Error('PRIVATE_NOT_FOUND_SENTINEL');
          const archivedThreadIds = host.tree(threadId).filter(id => host.repeatArchived || !host.threads.get(id)!.archived);
          for (const id of archivedThreadIds) Object.assign(host.threads.get(id)!, { archived: true, archivedAt: ++host.clock });
          return { ok: true, archivedThreadIds };
        },
        async get(args: { threadId: string; signal?: AbortSignal }) {
          await host.reached('threads.get', args);
          const { threadId } = args;
          host.calls.push(`get ${threadId}`);
          const t = host.threads.get(threadId);
          return { ...host.dto(t ?? { id: threadId }), deletedAt: t?.deleted ? 1 : null, originKind: null };
        },
        async spawn(input: { title: string; pluginMetadata: Record<string, unknown>; prompt: string }) {
          await host.reached('threads.spawn', input);
          if (host.failSpawn) throw new Error('PRIVATE_SPAWN_SENTINEL');
          await host.onSpawn?.();
          host.spawned.push({ title: input.title, pluginMetadata: input.pluginMetadata, prompt: input.prompt });
          const id = 'thread-' + randomUUID();
          host.add({ id, title: input.title, createdAt: Date.now(), originPluginId: 'gtd', ...input.pluginMetadata as Partial<Thread> });
          if (host.loseReply) throw new Error('PRIVATE_REPLY_SENTINEL');
          return host.dto(host.threads.get(id)!);
        },
        events: { async list(args: Record<string, unknown>) { await host.reached('threads.events.list', args); return []; } },
        async wait(args: Record<string, unknown>) { await host.reached('threads.wait', args); return { matched: host.helperOutput !== undefined }; },
        async output(args: Record<string, unknown>) { await host.reached('threads.output', args); return { output: host.helperOutput ?? null }; },
        async stop(args: Record<string, unknown>) { await host.reached('threads.stop', args); return { ok: true }; },
      },
    };
  }
}

/** One installation with front doors that answer as the caller sees them. */
export class Doors {
  constructor(readonly installation: Installation, readonly threads: ThreadHost) {}
  private logged = 0;
  /** An RPC method's answer, or `{ thrown }` with the message the caller receives. */
  async rpc(method: string, input: unknown, signal?: AbortSignal): Promise<any> {
    try { return await this.installation.host.harness.behavior.callRpc(method, input, signal ? { signal } : {}); }
    catch (error) { return { thrown: (error as Error).message }; }
  }
  /** An RPC method's answer to another BB plugin, by default Inbox Zero, or `{ thrown }` with the message it receives. */
  async plugin(method: string, input: unknown, { pluginId = 'inbox-zero', signal }: { pluginId?: string; signal?: AbortSignal } = {}): Promise<any> {
    try {
      return await this.installation.host.harness.behavior.callRpc(method, input,
        { experimental_caller: { kind: 'plugin', pluginId }, ...(signal && { signal }) });
    } catch (error) { return { thrown: (error as Error).message }; }
  }
  /** A tool's answer: its JSON value, or its words when it answers text; `isError` when it refused. */
  async tool(name: string, input: unknown, threadId = 'thr_caller', signal?: AbortSignal): Promise<any> {
    try {
      const result = await this.installation.host.harness.behavior.callAgentTool(name, input, { threadId, ...(signal && { signal }) });
      if (typeof result === 'string') return { text: result };
      const text = (result.content[0] as { text: string }).text;
      let value: unknown = text;
      try { value = JSON.parse(text); } catch { /* words */ }
      return result.isError ? { isError: true, answer: value } : value;
    } catch (error) { return { thrown: (error as Error).message }; }
  }
  /** GTD has suggested this target for the thread, as its classifier records it. */
  suggest(threadId: string, target: { kind: 'project' | 'area' } & Ref) {
    this.installation.host.bb.storage.database().prepare('INSERT OR REPLACE INTO thread_suggestions (thread_id, attempted, target) VALUES (?, 2, ?)')
      .run(threadId, JSON.stringify(target));
  }
  /**
   * GTD imports the links BB holds again, as an installation does once: for tests that place links in BB's metadata, as the
   * previous build wrote them. Runs the scheduled pass that retries the import.
   */
  async importLinks() {
    this.installation.host.bb.storage.database().prepare('DELETE FROM gtd_thread_link_catalog').run();
    await this.installation.host.harness.behavior.runSchedule('production-action-delivery');
    this.threads.calls = [];
    this.logs();
  }
  /** GTD's record of a thread's links, as GTD's database holds it. */
  recorded(threadId: string) {
    return this.installation.host.bb.storage.database().prepare(
      'SELECT kind, source, gtd_id AS id, title, archived FROM gtd_thread_links WHERE thread_id = ? ORDER BY kind').all(threadId);
  }
  /** The log lines written since the last call. */
  logs() {
    const entries = this.installation.host.harness.inspection.logEntries;
    const lines = entries.slice(this.logged).map(entry => `${entry.level} ${entry.message}`);
    this.logged = entries.length;
    return lines;
  }
  dispose() { return this.installation.host.harness.lifecycle.dispose(); }
}

/** An installation over a synthetic vault and thread host. `imported` runs the one-time import first. */
export async function doors(setup: (installation: Installation) => void = () => {}, options: ConstructorParameters<typeof Installation>[0] = {},
  imported = true) {
  const threads = new ThreadHost();
  const installation = new Installation({ ...options, sdk: { ...threads.sdk(), ...options.sdk } });
  setup(installation);
  if (imported) await installation.imported(); else await installation.ready;
  const result = new Doors(installation, threads);
  result.logs();
  return result;
}

/** An aborted signal. */
export const aborted = () => { const controller = new AbortController(); controller.abort(); return controller.signal; };

/**
 * GTD's own limits on a call, driven by the test: `AbortSignal.timeout` for these figures, set by GTD's time-limit helper,
 * answers a signal the test fires, so no real seconds pass. Every other timer, including a job's with the same figure, is real.
 */
export function limitClock(t: TestContext, figures: number[]) {
  const fired: { ms: number; limit: AbortController }[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (!figures.includes(ms) || !new Error().stack?.includes('withinLimit')) return timeout(ms);
    const limit = new AbortController();
    fired.push({ ms, limit });
    return limit.signal;
  });
  return {
    set: () => fired.map(({ ms }) => ms),
    /** The limit of the call made `n`th with this figure runs out. */
    run: (ms: number, n = 0) => fired.filter(row => row.ms === ms)[n]!.limit.abort(new DOMException('The operation timed out.', 'TimeoutError')),
  };
}

