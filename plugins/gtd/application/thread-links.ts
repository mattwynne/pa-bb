import { GtdError, TimeLimitReached } from '../domain/errors.ts';

type Ref = { source: string; id: string };
type Target = Ref & { kind: LinkKind };
/** A Project or Area, by the reference a caller gave. */
export type ThreadLinkTarget = Target;
type BeforeWrite = () => void | boolean | Promise<void | boolean>;

/**
 * A Project's or Area's conversations are of two kinds: email correspondence and BB threads. GTD owns the link to each.
 * BB owns the thread itself; GTD keeps a copy of just enough of it to list it without asking BB (ADR 0015).
 */
export type LinkKind = 'project' | 'area';
/** A thread's link to a Project or Area, by the reference GTD wrote or BB held when GTD imported its links. */
export type ThreadLink = { kind: LinkKind; source: string; id: string };
/** GTD's copy of a BB thread, for display: its title (or BB's fallback title), whether it is archived, and when it was created. */
export type ThreadCopy = { title: string; archived: boolean; createdAt: number };
export type ScannedLink = ThreadLink & ThreadCopy & { threadId: string };
/** A recorded link with the copy of its thread and when GTD last refreshed that copy from BB. */
export type RecordedLink = ScannedLink & { refreshedAt: number };

/** GTD's record of its thread links. Each call is one statement or runs inside `transaction`. */
export interface ThreadLinkStore {
  transaction<T>(run: () => T): T;
  /** Whether GTD has imported the links BB held before GTD kept its own. */
  imported(): boolean;
  /** Replace a thread's links with `link`, or remove them. */
  set(threadId: string, link: ThreadLink | null, copy: ThreadCopy, at: number): void;
  links(threadIds: string[]): RecordedLink[];
  /** The threads linked to any of these references of one kind and source, newest first. */
  linkedTo(kind: LinkKind, source: string, ids: string[]): RecordedLink[];
  /** Refresh the copy of a recorded thread: whether its title or archived state changed, or that GTD records no link for it. */
  refresh(threadId: string, copy: ThreadCopy, at: number): 'changed' | 'unchanged' | 'unrecorded';
  /** Add one link to a thread's links. */
  add(threadId: string, link: ThreadLink, copy: ThreadCopy, at: number): void;
  /** Forget a thread's links, and that its copy failed. */
  remove(threadId: string): boolean;
  /** Recorded threads, least recently refreshed first. */
  stalest(limit: number): string[];
  /** Whether BB's metadata lacks GTD's last decision for a thread, because writing its copy there failed. */
  copyFailed(threadId: string, failed: boolean, at: number): void;
  copyFailures(): string[];
  /** Replace every link with those BB held, except the threads in `keep`, and mark the import done. */
  import(links: ScannedLink[], keep: ReadonlySet<string>, at: number): void;
  all(): RecordedLink[];
}

/** What GTD asks BB about threads. BB owns them; GTD reads them only to refresh its copy, at the import, or before an archive. */
export type ThreadBb = {
  /** The threads BB has among these IDs, hidden and archived ones included. One BB does not have is left out. */
  threads(threadIds: string[], signal: AbortSignal): Promise<Map<string, ThreadCopy>>;
  /** Whether BB has deleted a thread it no longer lists; false when BB still has it or cannot say. */
  deleted(threadId: string, signal: AbortSignal): Promise<boolean>;
  /** Write a link to the thread's metadata in BB, the copy the previous build reads. */
  copy(threadId: string, link: ThreadLink | null): Promise<void>;
  /**
   * Whether BB's copy of the thread's link may be older than GTD's record: a copy GTD stopped waiting for at its limit may
   * have landed after a later one, and no copy BB confirmed has followed it.
   */
  inDoubt(threadId: string): boolean;
  /** Every GTD link BB holds in thread metadata, with each thread's copy; the walk's warnings when it is incomplete. */
  scan(signal: AbortSignal): Promise<{ links: ScannedLink[]; warnings: string[] }>;
  /** The threads GTD started for a request, found among the threads GTD started since `since` (all of them when null). */
  started(requestId: string, since: number | null, signal: AbortSignal): Promise<{ threadId: string; links: ThreadLink[]; copy: ThreadCopy }[]>;
  /** A new thread's GTD links and the request GTD started it for, from its metadata. */
  metadata(threadId: string, signal: AbortSignal): Promise<{ creationRequest?: string; links: ThreadLink[] }>;
};

/** One change at a time per thread, across GTD's link commands and Done's archive. */
export function perThread() {
  const running = new Map<string, Promise<unknown>>();
  return async <T>(threadId: string, action: () => Promise<T>): Promise<T> => {
    const previous = running.get(threadId);
    const task = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(action);
    running.set(threadId, task);
    try { return await task; }
    finally { if (running.get(threadId) === task) running.delete(threadId); }
  };
}
export type PerThread = ReturnType<typeof perThread>;

const unconfirmed = 'Association was not confirmed. Refresh the thread before another change. Its coding environment was not moved.';

/** What the thread-link operations need: GTD's record, BB's threads, GTD's suggestions for them, and how GTD resolves a link. */
export type ThreadLinkPorts = {
  /** The link GTD writes for a target: by its GTD ID once it has one. Throws when GTD does not have the target. */
  threads: { linkFor(target: Target, signal: AbortSignal, suggestion: boolean): Promise<ThreadLink>;
    resolveTarget(target: Target, signal: AbortSignal): Promise<{ title: string }> };
  record: ThreadLinkStore;
  bb: Pick<ThreadBb, 'threads' | 'copy' | 'inDoubt'>;
  lock: PerThread;
  clock(): number;
  /** Tell the pages that show a thread's link that it changed. */
  changed(threadId: string): void;
  /** Built after these operations, which it calls back to link a thread automatically. */
  suggestions(): { current(threadId: string, signal: AbortSignal): Promise<Target | null>; suppress(threadId: string): void };
  /** The ID GTD has for a Project or Area reference, once GTD has imported them. */
  projects(): ((ref: Ref) => string | undefined) | undefined; areas(): ((ref: Ref) => string | undefined) | undefined;
  withWrite<T>(run: () => Promise<T>): Promise<T>; warn(line: string): void;
  /** Whether GTD is shutting down. */
  closing(): boolean;
};

/** Each user operation on a thread's GTD link, for every front door that offers it. GTD's record is the link; BB keeps a copy. */
export function threadLinkOperations(ports: ThreadLinkPorts) {
  const { threads, suggestions, record, bb } = ports;
  // One link change runs at a time per thread. An explicit change outranks an automatic one that has not yet written.
  const explicitLinkChanges = new Map<string, number>();
  const changeLink = <T>(threadId: string, action: () => Promise<T>, automatic = false) => ports.withWrite(async () => {
    if (!automatic) explicitLinkChanges.set(threadId, (explicitLinkChanges.get(threadId) ?? 0) + 1);
    try { return await ports.lock(threadId, action); }
    finally {
      if (!automatic) {
        const remaining = explicitLinkChanges.get(threadId)! - 1;
        if (remaining) explicitLinkChanges.set(threadId, remaining);
        else explicitLinkChanges.delete(threadId);
      }
    }
  });
  /**
   * Link a thread to a target, or remove its link. GTD commits first, and that is the answer; it then writes the link's copy
   * to the thread's metadata in BB, which the previous build reads. A copy that fails is logged and counted, never retried.
   */
  async function associate(threadId: string, target: Target | null, signal: AbortSignal, beforeWrite: BeforeWrite, suggestion = false) {
    let link: ThreadLink | null = null;
    try {
      link = target && await threads.linkFor(target, signal, suggestion);
      signal.throwIfAborted();
      // GTD records only a thread BB has.
      const copy = (await bb.threads([threadId], signal)).get(threadId);
      if (!copy) throw new Error('Thread unavailable.');
      signal.throwIfAborted();
      if (await beforeWrite() === false) return null;
      signal.throwIfAborted();
      record.transaction(() => record.set(threadId, link, copy, ports.clock()));
    } catch { ports.warn('GTD association unconfirmed'); throw new Error(unconfirmed); }
    ports.changed(threadId);
    try {
      await bb.copy(threadId, link);
      // An earlier copy that may land after this one could leave BB older than GTD's record: it stays marked until a copy follows it.
      if (!bb.inDoubt(threadId)) record.copyFailed(threadId, false, ports.clock());
    } catch {
      ports.warn('GTD thread_link_copy unconfirmed');
      record.copyFailed(threadId, true, ports.clock());
    }
    return null;
  }
  return {
    /** Link on verified turn evidence unless an explicit change came first or the evidence no longer holds. */
    autoLink: (threadId: string, target: Target, signal: AbortSignal, eligible: () => Promise<boolean>, activeOnly = true) => changeLink(threadId, async () => {
      if (explicitLinkChanges.has(threadId) || signal.aborted) return;
      try {
        await associate(threadId, target, signal, async () => {
          if (!await eligible() || explicitLinkChanges.has(threadId)) return false;
          signal.throwIfAborted();
          suggestions().suppress(threadId);
          return true;
        }, activeOnly);
      } catch { /* The association logs unconfirmed results. */ }
    }, true),
    /** Link a thread to a Project or an Area, or remove its link with `project` null. A manual change supersedes any suggestion. */
    associate: ({ threadId, project, area }: { threadId: string; project?: Ref | null; area?: Ref }, signal: AbortSignal) =>
      changeLink(threadId, () => associate(threadId, area ? { ...area, kind: 'area' } : project ? { ...project, kind: 'project' } : null, signal,
        () => suggestions().suppress(threadId))),
    /**
     * Link a thread to an Active Project on its agent's own initiative, as `associate` links it, unless `refusal` finds a reason
     * against it. The check runs under the thread's lock, before GTD resolves the Project and again just before it writes, so a
     * manual change made first always wins. Answers the refusal, or nothing once linked.
     */
    agentLink: <R>(threadId: string, project: Ref, signal: AbortSignal, refusal: () => Promise<R | undefined>) =>
      changeLink(threadId, async () => {
        let refused: R | undefined;
        try { refused = await refusal(); }
        catch { ports.warn('GTD agent_link outcome=unconfirmed stage=check'); throw new Error(unconfirmed); }
        if (refused !== undefined) return refused;
        await associate(threadId, { ...project, kind: 'project' }, signal, async () => {
          refused = await refusal();
          if (refused !== undefined) return false;
          signal.throwIfAborted();
          suggestions().suppress(threadId);
          return true;
        }, true);
        return refused;
      }),
    /** Each thread's link, from GTD's record, by the ID GTD has for its Project or Area now. */
    read(threadIds: string[]) {
      if (!record.imported()) throw new Error('GTD has not recorded its thread links yet.');
      const links: Record<string, { project?: unknown; area?: unknown }> = Object.fromEntries(threadIds.map(id => [id, {}]));
      const findProject = ports.projects(), findArea = ports.areas();
      for (const { threadId, kind, source, id } of record.links(threadIds)) {
        const ref = { source, id };
        // A Project link shows only a Project GTD has; an Area link made by path shows the Area that path leads to, or stays as it is.
        if (kind === 'project') {
          const projectId = findProject?.(ref);
          const shown = findProject ? projectId && { source, id: projectId } : ref;
          if (shown) links[threadId]!.project = shown;
        } else {
          const areaId = findArea?.(ref);
          links[threadId]!.area = areaId ? { source, id: areaId } : ref;
        }
      }
      return links;
    },
    /** The suggestion GTD holds for a thread, with its target's title, or null. */
    async readSuggestion(threadId: string, signal: AbortSignal) {
      const target = await suggestions().current(threadId, signal);
      if (!target) return null;
      try {
        const item = await threads.resolveTarget(target, signal);
        if (await suggestions().current(threadId, signal)) return { ...target, title: item.title };
      } catch {
        // A check that could not be made, because its caller gave up or GTD is shutting down, never answers that there is none.
        if (signal.aborted || ports.closing()) throw new GtdError('cancelled');
        ports.warn('GTD thread_suggestion target_unavailable');
      }
      return null;
    },
    /** Accept or dismiss the suggestion GTD holds for a thread, if it is still the one the caller saw. */
    decideSuggestion: ({ threadId, target, decision }: { threadId: string; target: Target; decision: 'accept' | 'dismiss' }, signal: AbortSignal) =>
      changeLink(threadId, async () => {
        const current = await suggestions().current(threadId, signal);
        if (!current || current.kind !== target.kind || current.id !== target.id || current.source !== target.source)
          throw new Error('This suggestion is no longer available. Refresh the thread.');
        signal.throwIfAborted();
        if (decision === 'accept') await associate(threadId, current, signal, async () => {
          if (!await suggestions().current(threadId, signal)) throw new Error('This suggestion is no longer available.');
          suggestions().suppress(threadId);
        }, true);
        else suggestions().suppress(threadId);
        return null;
      }),
  };
}
export type ThreadLinkOperations = ReturnType<typeof threadLinkOperations>;

/** What reading a Project's or Area's linked threads needs: GTD's record, and every reference GTD holds for a target. */
export type LinkedThreadPorts = {
  record: Pick<ThreadLinkStore, 'imported' | 'linkedTo'>;
  /** The GTD ID a reference names and every earlier path GTD holds for it, or nothing when GTD does not have it. */
  references(target: Target): string[];
};

/**
 * The threads linked to the Project or Area a reference names, open and archived, from GTD's record: by the reference itself,
 * its GTD ID and every earlier path GTD holds for it. Refused until GTD has imported the links BB held.
 */
export const linkedThreads = (ports: LinkedThreadPorts) => (target: Target) => {
  if (!ports.record.imported()) throw new Error('GTD has not recorded its thread links yet.');
  const references = [...new Set([target.id, ...ports.references(target)])];
  return { source: target.source, references, threads: ports.record.linkedTo(target.kind, target.source, references) };
};
export type LinkedThreads = ReturnType<typeof linkedThreads>;

/** One of a Project's or Area's threads, as GTD's copy shows it. */
export type LinkedThread = { threadId: string; title: string; archived: boolean; createdAt: number };
/**
 * The threads a Project's or Area's page lists, and its read tool answers: each once, open ones first, then archived, each
 * newest first. An Area's list leaves out a thread that is also linked to a Project GTD has, which that Project lists.
 */
export const linkedThreadList = (ports: LinkedThreadPorts & { record: Pick<ThreadLinkStore, 'links'> }) => {
  const linked = linkedThreads(ports);
  return (target: Target): LinkedThread[] => {
    const { threads } = linked(target);
    const projects = new Set(target.kind === 'area' ? ports.record.links(threads.map(thread => thread.threadId))
      .filter(link => link.kind === 'project' && ports.references(link).length).map(link => link.threadId) : []);
    const list = new Map<string, LinkedThread>();
    for (const { threadId, title, archived, createdAt } of threads)
      if (!projects.has(threadId) && !list.has(threadId)) list.set(threadId, { threadId, title, archived, createdAt });
    return [...list.values()].sort((left, right) => Number(left.archived) - Number(right.archived) || right.createdAt - left.createdAt
      || (left.threadId < right.threadId ? -1 : 1));
  };
};

const day = 24 * 60 * 60_000;
/** How many recorded threads each scheduled pass refreshes: one BB call. */
export const refreshPage = 200;
type ImportState = { state: 'not_started' | 'running' | 'waiting' | 'imported'; reason?: string };

/** What keeping the record in step with BB needs. */
export type ThreadRecordPorts = {
  record: ThreadLinkStore; bb: ThreadBb; clock(): number;
  /** GTD's thread starts that BB has not confirmed and GTD has not yet recorded a thread for, requested since `since`. */
  starts: { pending(since: number): { requestId: string; requestedAt: number | null }[]; found(requestId: string, threadId: string): boolean };
  /** The per-thread lock link commands and Done take. */
  lock: PerThread;
  /** Whether GTD has the Project or Area a link names. */
  known(link: ThreadLink): boolean;
  changed(threadIds: string[]): void;
  log: { info(line: string): void; warn(line: string): void };
};

/**
 * GTD's record follows BB: by BB's events, by a scheduled refresh of the recorded threads (the backstop for events GTD missed
 * while it was down), and, once, by importing the links BB held before GTD kept its own. It writes only GTD's database.
 */
export function threadLinkRecord(ports: ThreadRecordPorts) {
  const { record, bb, starts } = ports;
  let importState: ImportState = { state: 'not_started' };
  let lastPass: { finishedAt: number; refreshed: number; changed: number; gone: number; startsFound: number } | undefined;
  /**
   * Record the thread GTD started for a request, as BB holds its links, under the thread's lock. Only once per request, and only
   * while GTD records no link for the thread and BB's copy of it is not in doubt, so a change made since is never undone by
   * BB's older copy (Plan 074).
   */
  const recordStart = (requestId: string, threadId: string, links: ThreadLink[], copy: ThreadCopy) => ports.lock(threadId, async () => {
    const recorded = record.transaction(() => {
      if (!starts.found(requestId, threadId)) return false;
      if (!record.links([threadId]).length && !bb.inDoubt(threadId))
        for (const link of links) record.add(threadId, link, copy, ports.clock());
      return true;
    });
    if (recorded) ports.changed([threadId]);
  });
  /** The thread GTD started for a request, found among the threads GTD started since it asked; recorded when there is one. */
  async function findStart(requestId: string, requestedAt: number | null, signal: AbortSignal) {
    const found = await bb.started(requestId, requestedAt, signal);
    if (found.length === 1) await recordStart(requestId, found[0]!.threadId, found[0]!.links, found[0]!.copy);
    return found.map(thread => thread.threadId);
  }
  return {
    /** BB announced a thread as it is now: GTD's copy follows, if GTD records a link for it. */
    observed(threadId: string, copy: ThreadCopy) {
      if (record.refresh(threadId, copy, ports.clock()) === 'changed') ports.changed([threadId]);
    },
    /** BB deleted a thread: GTD forgets its link. */
    deleted(threadId: string) {
      if (record.remove(threadId)) ports.changed([threadId]);
    },
    /** A new thread appeared in BB: if GTD started it for a request it has not recorded, record its link now. */
    async created(threadId: string, signal: AbortSignal) {
      const waiting = starts.pending(ports.clock() - day);
      if (!waiting.length) return;
      const { creationRequest, links } = await bb.metadata(threadId, signal);
      if (!creationRequest || !waiting.some(start => start.requestId === creationRequest)) return;
      const copy = (await bb.threads([threadId], signal)).get(threadId);
      if (!copy) return;
      await recordStart(creationRequest, threadId, links, copy);
    },
    findStart,
    /**
     * One scheduled pass: refresh the copy of the least recently refreshed threads by ID, forget those BB has deleted, and look
     * for each thread GTD started in the last day whose start it never heard back about.
     */
    async refresh(signal: AbortSignal) {
      if (!record.imported()) return { covered: 0, result: 'waiting' };
      const ids = record.stalest(refreshPage);
      const found = ids.length ? await bb.threads(ids, signal) : new Map<string, ThreadCopy>();
      const missing = ids.filter(id => !found.has(id));
      const gone = new Set<string>(), unchecked = new Set<string>();
      let reached: TimeLimitReached | undefined;
      for (const id of missing) {
        // A check at its limit says nothing about the thread: GTD asks BB nothing more this pass, and leaves it and the threads
        // not yet checked as they were. The copies BB did answer are kept (Plan 074).
        if (reached) { unchecked.add(id); continue; }
        try { if (await bb.deleted(id, signal)) gone.add(id); }
        catch (error) {
          if (!(error instanceof TimeLimitReached)) throw error;
          reached = error;
          unchecked.add(id);
        }
      }
      const at = ports.clock(), touched: string[] = [];
      record.transaction(() => {
        for (const id of ids) {
          if (unchecked.has(id)) continue;
          const copy = found.get(id);
          if (gone.has(id)) { if (record.remove(id)) touched.push(id); continue; }
          // A thread BB does not list but has not deleted keeps its copy, and waits its turn again.
          const kept = copy ?? record.links([id])[0];
          if (kept && record.refresh(id, kept, at) === 'changed') touched.push(id);
        }
      });
      if (reached) {
        if (touched.length) ports.changed(touched);
        throw reached;
      }
      let startsFound = 0;
      for (const start of starts.pending(at - day)) {
        signal.throwIfAborted();
        if ((await findStart(start.requestId, start.requestedAt, signal)).length === 1) startsFound++;
      }
      lastPass = { finishedAt: ports.clock(), refreshed: ids.length, changed: touched.length - gone.size, gone: gone.size, startsFound };
      if (touched.length) ports.changed(touched);
      if (gone.size || startsFound) ports.log.info(`GTD thread_links refreshed=${ids.length} gone=${gone.size} starts_found=${startsFound}`);
      return { covered: ids.length, result: 'complete' };
    },
    /**
     * Once: import every GTD link BB holds in thread metadata, exactly as BB holds it, with each thread's copy. A thread whose
     * last change GTD could not copy to BB keeps GTD's record. A walk that warns leaves the import waiting and unmarked.
     */
    async importLinks(signal: AbortSignal) {
      if (record.imported()) return;
      importState = { state: 'running' };
      let scanned: Awaited<ReturnType<ThreadBb['scan']>>;
      try { scanned = await bb.scan(signal); }
      catch { scanned = { links: [], warnings: [signal.aborted ? 'cancelled' : 'unavailable'] }; }
      if (scanned.warnings.length) {
        const reason = [...scanned.warnings].sort().join(',');
        importState = { state: 'waiting', reason };
        ports.log.warn(`GTD catalog stage=thread_link_import outcome=waiting reason=${reason}`);
        return;
      }
      const keep = new Set(record.copyFailures());
      try { record.transaction(() => record.import(scanned.links, keep, ports.clock())); }
      catch (error) { importState = { state: 'waiting', reason: 'unavailable' }; throw error; }
      importState = { state: 'imported' };
      // Reads that waited for the import (the pages' lists, each thread's link) read the record now.
      ports.changed([...new Set(scanned.links.map(link => link.threadId))]);
      const unknown = scanned.links.filter(link => !ports.known(link)).length;
      ports.log.info(`GTD catalog stage=thread_link_import outcome=imported links=${scanned.links.length} ` +
        `threads=${new Set(scanned.links.map(link => link.threadId)).size} unknown_targets=${unknown} kept=${keep.size}`);
    },
    /** The import's state, for `catalog status`. */
    importState: () => record.imported() ? { state: 'imported' as const } : importState,
    /** What GTD records, in counts, for `catalog status`; nothing until the import. */
    status() {
      if (!record.imported()) return undefined;
      const links = record.all();
      const count = (kind: LinkKind) => links.filter(link => link.kind === kind).length;
      return { state: 'imported', project: count('project'), area: count('area'), threads: new Set(links.map(link => link.threadId)).size,
        archived: new Set(links.filter(link => link.archived).map(link => link.threadId)).size,
        unknownTargets: links.filter(link => !ports.known(link)).length, copyFailures: record.copyFailures().length,
        ...(lastPass && { lastPass }) };
    },
  };
}
export type ThreadLinkRecord = ReturnType<typeof threadLinkRecord>;
