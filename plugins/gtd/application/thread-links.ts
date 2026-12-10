type Ref = { source: string; id: string };
type Target = Ref & { kind: 'project' | 'area' };
type BeforeWrite = () => void | boolean | Promise<void | boolean>;

/** What the thread-link operations need: BB's threads and GTD's suggestions for them, and how GTD resolves a link. */
export type ThreadLinkPorts = {
  threads: { associate(threadId: string, target: Target | null, signal: AbortSignal, beforeWrite: BeforeWrite, suggestion?: boolean): Promise<null>;
    resolveTarget(target: Target, signal: AbortSignal): Promise<{ title: string }> };
  /** Built after these operations, which it calls back to link a thread automatically. */
  suggestions(): { current(threadId: string, signal: AbortSignal): Promise<Target | null>; suppress(threadId: string): void };
  /** Each thread's plugin metadata, for the threads that have any. */
  metadata(threadIds: string[], signal: AbortSignal): Promise<{ threadId: string; metadata: Record<string, unknown> }[]>;
  reference(value: unknown): Ref | undefined;
  /** The ID GTD has for a Project or Area reference, once GTD has imported them. */
  projects(): ((ref: Ref) => string | undefined) | undefined; areas(): ((ref: Ref) => string | undefined) | undefined;
  withWrite<T>(run: () => Promise<T>): Promise<T>; warn(line: string): void;
};

/** Each user operation on a thread's GTD link, for every front door that offers it. */
export function threadLinkOperations(ports: ThreadLinkPorts) {
  const { threads, suggestions } = ports;
  // One link change runs at a time per thread. An explicit change outranks an automatic one that has not yet written.
  const linkChanges = new Map<string, Promise<unknown>>();
  const explicitLinkChanges = new Map<string, number>();
  const changeLink = <T>(threadId: string, action: () => Promise<T>, automatic = false) => ports.withWrite(async () => {
    if (!automatic) explicitLinkChanges.set(threadId, (explicitLinkChanges.get(threadId) ?? 0) + 1);
    const previous = linkChanges.get(threadId);
    const task = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(action);
    linkChanges.set(threadId, task);
    try { return await task; }
    finally {
      if (linkChanges.get(threadId) === task) linkChanges.delete(threadId);
      if (!automatic) {
        const remaining = explicitLinkChanges.get(threadId)! - 1;
        if (remaining) explicitLinkChanges.set(threadId, remaining);
        else explicitLinkChanges.delete(threadId);
      }
    }
  });
  return {
    /** Link a thread to the target GTD suggested, unless an explicit change came first or the suggestion no longer holds. */
    autoLink: (threadId: string, target: Target, signal: AbortSignal, eligible: () => Promise<boolean>) => changeLink(threadId, async () => {
      if (explicitLinkChanges.has(threadId) || signal.aborted) return;
      try {
        await threads.associate(threadId, target, signal, async () => {
          if (!await eligible() || explicitLinkChanges.has(threadId)) return false;
          signal.throwIfAborted();
          suggestions().suppress(threadId);
          return true;
        }, true);
      } catch { /* The shared association path logs unconfirmed results. */ }
    }, true),
    /** Link a thread to a Project, or remove its link. A manual change supersedes any suggestion. */
    associate: ({ threadId, project }: { threadId: string; project: Ref | null }, signal: AbortSignal) =>
      changeLink(threadId, () => threads.associate(threadId, project && { ...project, kind: 'project' }, signal, () => suggestions().suppress(threadId))),
    /** Each thread's link, by the ID GTD has for its Project or Area now. A link GTD cannot read shows as it is. */
    async read(threadIds: string[], signal: AbortSignal) {
      const links: Record<string, { project?: unknown; area?: unknown }> = Object.fromEntries(threadIds.map(id => [id, {}]));
      const read = await ports.metadata(threadIds, signal);
      // Whether GTD has imported its Projects and Areas, as of when the links arrived.
      const findProject = ports.projects(), findArea = ports.areas();
      for (const { threadId, metadata: { project, area } } of read) {
        const projectRef = ports.reference(project), areaRef = ports.reference(area);
        // A Project link shows only a Project GTD has; an Area link made by path shows the Area that path leads to, or stays as it is.
        const projectId = projectRef && findProject?.(projectRef), areaId = areaRef && findArea?.(areaRef);
        const shownProject = projectRef && findProject ? projectId && { source: projectRef.source, id: projectId } : project;
        const shownArea = areaRef && areaId ? { source: areaRef.source, id: areaId } : area;
        links[threadId] = { ...(shownProject !== undefined && { project: shownProject }), ...(shownArea !== undefined && { area: shownArea }) };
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
        if (!signal.aborted) ports.warn('GTD thread_suggestion target_unavailable');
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
        if (decision === 'accept') await threads.associate(threadId, current, signal, async () => {
          if (!await suggestions().current(threadId, signal)) throw new Error('This suggestion is no longer available.');
          suggestions().suppress(threadId);
        }, true);
        else suggestions().suppress(threadId);
        return null;
      }),
  };
}
export type ThreadLinkOperations = ReturnType<typeof threadLinkOperations>;

/** A thread linked to a GTD Project or Area, by the reference its BB metadata holds, as BB's thread scan reads it. */
export type LinkedThread = { threadId: string; archived: boolean; kind: 'project' | 'area'; id: string };
/** What reading a Project's or Area's linked threads needs: BB's scan of every thread's links, and what GTD knows of a reference. */
export type LinkedThreadPorts<Open> = {
  /** Every thread linked to anything in one source, open then archived; `areas` false leaves Area links unread. */
  scan(source: string, signal: AbortSignal, areas: boolean): Promise<{ refs: LinkedThread[]; warnings: string[]; open: Open[] }>;
  /** The GTD ID a reference names and every earlier path GTD holds for it, or nothing when GTD does not have it. */
  references(target: Target): string[];
};

/**
 * The threads linked to the Project or Area a reference names, open and archived: by the reference itself, its GTD ID and
 * every earlier path GTD holds for it. With the scan's warnings, and the open threads it listed, for what archiving one
 * would reach. A link GTD cannot read is a warning when it is of the target's kind, or of either kind with `everyKind`.
 */
export const linkedThreads = <Open>(ports: LinkedThreadPorts<Open>) => async (target: Target, signal: AbortSignal, everyKind = false) => {
  const references = [...new Set([target.id, ...ports.references(target)])];
  const { refs, warnings, open } = await ports.scan(target.source, signal, everyKind || target.kind === 'area');
  return { source: target.source, references, threads: refs.filter(ref => ref.kind === target.kind && references.includes(ref.id)), warnings, open };
};
export type LinkedThreads<Open> = ReturnType<typeof linkedThreads<Open>>;
