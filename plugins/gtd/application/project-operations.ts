import { safeError } from '../domain/errors.ts';
import type { ChildArea, AreaCommands } from './areas.ts';
import type { ProjectCommands, ProjectOutcome, ProjectState, ProjectStore, StatusRoute } from './projects.ts';
import type { DoneThreads } from '../domain/hold-words.ts';

type Ref = { source: string; id: string };
type Blocked = { state: 'blocked'; message: string };
/**
 * What archiving a Done Project's linked threads did: every thread BB archived, whether a thread was left open for the
 * caller, and the counts GTD records for the Done.
 */
export type ThreadsArchived = { archived: number; callerLeftOpen: boolean;
  record: { linked: number; archived: number; already: number; leftOpen: number } };
export type ProjectChange = { name: string } | { status: 'active' | 'deferred' | 'someday' | 'done' } | { areaPaths: string[] };

/** What the Project operations need from GTD: its catalog and commands, write admission, the import, and BB's threads. */
export type ProjectPorts = {
  catalog: { store: Pick<ProjectStore, 'transaction' | 'get' | 'request'>; scope(): { source: string } | undefined;
    resolve(ref: Ref): { project: ProjectState } | undefined; aliasOwner(path: string): unknown;
    alias(path: string, id: string): void; setBody(id: string, body: string): void;
    /** Record what the Done a request made did to its linked threads, once. */
    doneThreads(requestId: string, threads: DoneThreads): void };
  projects: ProjectCommands; areaCommands: AreaCommands;
  area(ref: Ref): { area: { id: string } } | undefined; areasReady(): boolean;
  /** Which child Area each nested note GTD has listed but does not yet know would become, from the configured Areas folder. */
  childAreas(): Promise<(path: string) => ChildArea | undefined>;
  /** The Project title a note path names, when it is a valid Markdown note name. */
  noteTitle(path: string): string | undefined;
  writes: { withWrite<T>(run: () => Promise<T>): Promise<T>; admit(signal: AbortSignal): void; lifetime: AbortSignal };
  blocked(): Blocked; waiting(): string; invalidate(): void; newId(): string;
  emoji: { leading(title: string): unknown; choose(title: string, signal: AbortSignal): Promise<string | undefined> };
  /** Archive the unarchived threads linked to this Project, leaving open what would reach the `keep` thread. */
  archiveThreads(project: Ref, signal: AbortSignal, keep: string | undefined): Promise<ThreadsArchived>;
  warn(line: string): void; diagnose(stage: 'project_create', error: unknown, signal: AbortSignal): void;
  /** One page of the Project listing, as every listing door reads it. */
  list(input: { status: 'active'; cursor?: string }, signal: AbortSignal, owner: string):
    Promise<{ coverage: string; source: { id: string }; projects: { id: string; title: string }[]; nextCursor?: string | null }>;
};

/** Each user operation on a Project, for every front door that offers it. */
export function projectOperations(ports: ProjectPorts) {
  const { catalog, projects, areaCommands, writes } = ports;
  /** Prefix a catalog Project's title with one emoji the helper chooses. */
  async function prefixEmoji(id: string, signal: AbortSignal, given = id) {
    const project = catalog.store.get(id);
    if (!project) return { state: 'blocked' as const, id: given, message: 'Exact project not found. List GTD projects for its current ID.' };
    if (ports.emoji.leading(project.title)) return { state: 'skipped' as const, id };
    try {
      const emoji = await ports.emoji.choose(project.title, AbortSignal.any([signal, writes.lifetime]));
      if (!emoji) return { state: 'unavailable' as const, id, message: 'The helper did not return a single emoji.' };
      const outcome = projects.rename({ requestId: ports.newId(), id, title: `${emoji} ${project.title}` });
      return outcome.state === 'applied' ? { state: 'renamed' as const, id }
        : { state: 'blocked' as const, id, message: 'The prefixed title is invalid or already in use.' };
    } catch {
      ports.warn(`GTD project_emoji model ${signal.aborted ? 'cancelled' : 'unavailable'}`);
      return { state: 'unavailable' as const, id, message: 'The Haiku helper is unavailable.' };
    }
  }
  /** Create a Project in GTD's catalog, optionally with the body for its first note and the path its caller asked for. */
  async function createInCatalog(input: { requestId: string; title: string; areaIds: string[]; body?: string; path?: string },
    signal: AbortSignal, onCreated?: (id: string) => void) {
    signal.throwIfAborted();
    let fresh = false;
    const outcome = catalog.store.transaction(() => {
      // A path that already refers to another Project is in use, unless this is a retry of the same request.
      if (input.path && catalog.aliasOwner(input.path) && !catalog.store.request(input.requestId)) return { state: 'exists' } as const;
      const result = projects.create(input, () => { fresh = true; });
      if (result.state !== 'applied' && result.state !== 'unchanged') return result;
      if (result.state === 'applied' && input.body !== undefined) catalog.setBody(result.project.id, input.body);
      // The requested path stays a reference to the new Project, as Inbox Zero's proposed path does.
      if (input.path) catalog.alias(input.path, result.project.id);
      return result;
    });
    if (outcome.state === 'exists') return { state: 'exists' } as const;
    if (outcome.state !== 'applied' && outcome.state !== 'unchanged') return { state: 'blocked' } as const;
    if (outcome.state === 'applied') await prefixEmoji(outcome.project.id, signal);
    if (fresh) onCreated?.(outcome.project.id);
    return { state: 'created' as const, id: outcome.project.id };
  }
  const creating = (signal: AbortSignal, create: () => Promise<{ state: 'created'; id: string } | { state: 'exists' | 'blocked' }>) =>
    writes.withWrite(async () => {
      try { return await create(); }
      catch (error) {
        ports.diagnose('project_create', error, signal);
        return { state: 'blocked' } as const;
      }
    });
  /** Rename or file a catalog Project. */
  async function renameOrFile(ref: Ref & { requestId: string }, change: Exclude<ProjectChange, { status: string }>): Promise<ProjectOutcome> {
    const record = catalog.resolve(ref);
    if (!record) return { state: 'not_found' };
    const id = record.project.id, requestId = ref.requestId;
    if ('name' in change) return projects.rename({ requestId, id, title: change.name });
    if (!ports.areasReady()) return { state: 'invalid' };
    const childArea = await ports.childAreas();
    // Each reference is an Area ID or a path GTD knows. A nested note GTD does not yet know becomes a child Area.
    const areaIds: string[] = [], children: ChildArea[] = [];
    for (const path of change.areaPaths) {
      const known = ports.area({ source: ref.source, id: path });
      if (known) { areaIds.push(known.area.id); continue; }
      const child = childArea(path);
      if (!child) return { state: 'invalid' };
      children.push(child);
    }
    return areaCommands.fileProject({ requestId, projectId: id, areaIds, children });
  }
  /** Prefix the title of the Project a reference names, as the tool and the CLI do. */
  const prefix = (ref: Ref, signal: AbortSignal) => writes.withWrite(async () => {
    try {
      if (!catalog.scope()) return { state: 'blocked' as const, id: ref.id, message: ports.waiting() };
      // A reference GTD does not resolve, including one naming another source, is an unknown Project.
      return await prefixEmoji(catalog.resolve(ref)?.project.id ?? '', signal, ref.id);
    } finally { ports.invalidate(); }
  });
  return {
    prefixEmoji,
    prefix,
    /**
     * Prefix up to `limit` active Projects whose titles have no emoji, chosen from complete listing pages before any rename,
     * stopping at the first that is neither renamed nor skipped. A listing that fails or is partial renames nothing.
     */
    async prefixActive(limit: number, owner: string, caller?: AbortSignal) {
      const signal = AbortSignal.any([caller ?? writes.lifetime, AbortSignal.timeout(120_000)]);
      const targets: Ref[] = [];
      let cursor: string | undefined;
      try {
        do {
          const page = await ports.list({ status: 'active', cursor }, signal, owner);
          if (page.coverage !== 'complete') return { state: 'incomplete' as const };
          for (const project of page.projects) {
            if (!ports.emoji.leading(project.title)) targets.push({ source: page.source.id, id: project.id });
            if (targets.length >= limit) break;
          }
          cursor = page.nextCursor ?? undefined;
        } while (cursor && targets.length < limit);
      } catch (error) { return { state: 'unlisted' as const, error: safeError(error, signal) }; }
      const results: Awaited<ReturnType<typeof prefix>>[] = [];
      for (const target of targets) {
        const result = await prefix(target, signal);
        results.push(result);
        if (result.state !== 'renamed' && result.state !== 'skipped') return { state: 'stopped' as const, results };
      }
      return { state: 'prefixed' as const, results };
    },
    /** Create an active Project, in one Area or none. */
    create: (input: { source: string; areaId?: string; name: string; operationId: string }, signal: AbortSignal, onCreated?: (id: string) => void) =>
      // Before the import there is nowhere to create it: refuse at once rather than wait for write admission.
      !catalog.scope() ? Promise.resolve({ state: 'blocked' } as const) : creating(signal, async () => {
      const local = catalog.scope();
      if (!local || input.source !== local.source) return { state: 'blocked' } as const;
      const area = input.areaId ? ports.area({ source: input.source, id: input.areaId }) : undefined;
      if (input.areaId && (!ports.areasReady() || !area)) return { state: 'blocked' } as const;
      return createInCatalog({ requestId: input.operationId, title: input.name, areaIds: area ? [area.area.id] : [] }, signal, onCreated);
    }),
    /** Create a Project from the note its caller proposes: the note's name, body and path. */
    createFromNote: (input: Ref & { text: string; operationId: string }, signal: AbortSignal, onCreated?: (id: string) => void) => creating(signal, async () => {
      const title = ports.noteTitle(input.id);
      if (input.source !== catalog.scope()?.source || title === undefined) return { state: 'blocked' } as const;
      return createInCatalog({ requestId: input.operationId, title, areaIds: [], body: input.text, path: input.id }, signal, onCreated);
    }),
    /**
     * Rename, file or change the status of a Project, recording who changed a status (`route`). When it is Done, archive
     * its linked threads; `keep` names the calling thread, which is never archived, nor any thread whose archive would
     * reach it. The Done's journal entry then records what the archive did, or that it ended unconfirmed; if GTD stops
     * first, it records nothing, and the Done says nothing of its threads (Plan 077).
     */
    async change(ref: Ref & { requestId?: string }, change: ProjectChange, signal: AbortSignal,
      { keep, route }: { keep?: string; route: StatusRoute }) {
      writes.admit(signal);
      if (!catalog.scope()) return ports.blocked();
      return writes.withWrite(async (): Promise<ProjectOutcome & { threads?: ThreadsArchived | 'unconfirmed' }> => {
        signal.throwIfAborted();
        const requestId = ref.requestId ?? ports.newId();
        if (!('status' in change)) return renameOrFile({ ...ref, requestId }, change);
        const { status } = change;
        if (status === 'deferred') return { state: 'invalid' };
        const record = catalog.resolve(ref);
        if (!record) return { state: 'not_found' };
        const { id } = record.project;
        // A replay can return 'applied' again. Check the receipt in the same transaction as the change.
        const { outcome, madeDone } = catalog.store.transaction(() => {
          const first = status === 'done' && !catalog.store.request(requestId);
          const outcome = projects.setStatus({ requestId, id, status, route });
          return { outcome, madeDone: first && outcome.state === 'applied' };
        });
        if (status !== 'done' || !('project' in outcome)) return outcome;
        // A replayed request answers what it did then: archive only a Project that is Done now.
        if (catalog.store.get(id)?.status !== 'done') return outcome;
        const threads = await ports.archiveThreads({ source: ref.source, id }, signal, keep).catch(() => {
          ports.warn('GTD project_done thread_archive_unconfirmed');
          return 'unconfirmed' as const;
        });
        if (madeDone && !writes.lifetime.aborted)
          catalog.doneThreads(requestId, threads === 'unconfirmed' ? { unconfirmed: true } : threads.record);
        return { ...outcome, threads };
      });
    },
    /** Defer a Project to a local calendar date. Without a source, the catalog's. */
    async defer(input: { source?: string; id: string; requestId?: string; deferUntil: string }, signal: AbortSignal) {
      writes.admit(signal);
      return writes.withWrite(async () => {
        const scope = catalog.scope();
        if (!scope) return ports.blocked();
        const record = catalog.resolve({ source: input.source ?? scope.source, id: input.id });
        if (!record) return { state: 'not_found' } as const;
        return projects.defer({ requestId: input.requestId ?? ports.newId(), id: record.project.id, date: input.deferUntil });
      });
    },
  };
}

/** Each user operation on an Area that GTD's Project front doors offer: an Area keeps its ID, Projects and links through a rename. */
export const areaOperations = ({ areaCommands, area, areasReady, blocked, writes, newId }: ProjectPorts) => ({
  async rename(input: Ref & { newFilename: string; requestId?: string }, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!areasReady()) return blocked();
    const found = area(input);
    return !found ? { state: 'not_found' as const } : writes.withWrite(async () =>
      areaCommands.rename({ requestId: input.requestId ?? newId(), id: found.area.id, title: input.newFilename.slice(0, -3) }));
  },
});
