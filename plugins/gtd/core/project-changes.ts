import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { relativeFolder } from '../adapters/obsidian.ts';
import type { ListingCopies } from '../application/listings.ts';
import type { ChildArea } from '../application/areas.ts';
import { posix } from 'node:path';
import type { PerThread } from '../application/thread-links.ts';
import { threadsById } from './thread-references.ts';
import { bbLimits, withinBb } from '../adapters/time-limit.ts';
import { areaIdsSchema, deferDate, statuses } from './model.ts';
import { projectName, projectTitle, reference } from '../contract.ts';
import type { ThreadsArchived } from '../application/project-operations.ts';

export const changeNames = ['gtd_browse_area_targets', 'gtd_defer_project', 'gtd_change_project'] as const;
export const deferToolInput = z.object({
  id: reference.shape.id, source: reference.shape.source.optional(), requestId: z.uuid().optional(), deferUntil: deferDate,
}).strict();
export const browseInput = z
  .object({ folder: relativeFolder.optional(), offset: z.number().int().min(0).max(5000).optional() })
  .strict();
const changeParameters = z.object({
  source: z.string().min(1).max(128),
  id: relativeFolder,
  areaPath: relativeFolder.nullable().optional(),
  areaPaths: areaIdsSchema.optional(),
  status: z.enum(statuses).optional(),
}).strict();
const oneChange = (x: z.infer<typeof changeParameters>) => [x.areaPath, x.areaPaths, x.status].filter(value => value !== undefined).length === 1;
export const changeInput = changeParameters.extend({
  requestId: z.uuid().optional(), name: projectTitle.optional(),
}).refine(({ name, ...change }) => name === undefined ? oneChange(change) :
  [change.areaPath, change.areaPaths, change.status].every(value => value === undefined), 'Choose exactly one change.');
type Config = { vaultId: string; projectsFolder: string; areasFolder: string };
export const pacificCalendar = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit',
});
class ChangeError extends Error {}
const refuse = (message: string): never => {
  throw new ChangeError(message);
};
export function safeChangeError(e: unknown) {
  return e instanceof ChangeError
    ? e.message
    : 'Evidence unavailable or changed. Inspect the Project and its notes before any further write.';
}

/** Browse the configured Areas folder one level at a time, from GTD's copy of it. Reads only. */
export function areaTargets(settings: () => Promise<Config>, copies: Pick<ListingCopies, 'targets'>) {
  async function scope() {
    const { vaultId, areasFolder } = await settings();
    if (vaultId === '__none__') return refuse('Choose a vault first.');
    const [source, ...rest] = vaultId.split('/');
    return { source, areas: [rest.join('/'), areasFolder].filter(Boolean).join('/') };
  }
  return async function browse(input: z.infer<typeof browseInput>) {
    const s = await scope();
    const folder = input.folder ?? s.areas;
    if (folder !== s.areas && !folder.startsWith(s.areas + '/'))
      refuse('Choose a folder inside the configured Areas folder.');
    const copy = copies.targets(folder);
    // Until the first listing, or after the settings name another folder, GTD has no copy to offer.
    if (!copy || copy.source !== s.source || copy.root !== s.areas) refuse('GTD has not listed this Areas folder yet. Try again in a minute.');
    const start = input.offset ?? 0;
    let bytes = 0;
    const entries = [];
    for (const entry of copy!.entries.slice(start, start + 100)) {
      bytes += Buffer.byteLength(entry.path) + 80;
      if (bytes > 40000) break;
      entries.push(entry);
    }
    return {
      source: s.source,
      folder,
      entries,
      nextOffset: start + entries.length < copy!.entries.length ? start + entries.length : null,
    };
  };
}

/** What Done's archive reads: the threads GTD records for the Project, whether one is still linked to it, and the per-thread lock. */
export type ArchivePorts = {
  linked(): { references: string[]; threads: { threadId: string }[] };
  /** Whether GTD's record still links the thread to the Project. */
  stillLinked(threadId: string): boolean;
  lock: PerThread;
};
const archiveEvidenceLimit = 20_000;
/**
 * BB's open threads, hidden ones included, for what archiving a linked thread would reach. BB lists them by offset, so a thread
 * that leaves the open threads while the listing runs can move a later thread onto a page already read. The listing is
 * complete only if every thread it listed is still open once it ends; otherwise it is read again, up to three times.
 */
async function openThreads(bb: BbPluginApi, signal: AbortSignal) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const open: Awaited<ReturnType<typeof bb.sdk.threads.list>> = [];
    for (let offset = 0; ; ) {
      signal.throwIfAborted();
      if (offset >= archiveEvidenceLimit) throw new Error('Incomplete thread listing.');
      const page = await withinBb(bb.log, 'threads.list', bbLimits.read, signal, limited =>
        bb.sdk.threads.list({ archived: false, includeHidden: true, offset, limit: 100, signal: limited }));
      if (!page.length) break;
      if (page.some(t => open.some(seen => seen.id === t.id))) throw new Error('Incomplete thread listing.');
      open.push(...page);
      offset += page.length;
    }
    const still = await threadsById(bb.sdk, bb.log, open.map(t => t.id), signal);
    if (open.every(t => still.get(t.id)?.archivedAt == null && still.has(t.id))) return still;
  }
  throw new Error('Incomplete thread listing.');
}
/**
 * Archive the unarchived threads GTD's record links to a Project; BB archives each with everything under it. Each archive
 * first checks, under the thread's lock, that the record still links it and that BB still has it open. Given a `keep`
 * thread, leave open each linked thread whose archive would reach it; a thread with a turn pending, starting, running or
 * stopping is archived like any other (Plan 077). Each call to BB has its own limit; the first that runs out, or the
 * caller giving up, ends the whole archive: no further call is made, and the caller answers it unconfirmed (Plan 074).
 */
export async function archiveConversations(bb: BbPluginApi, ports: ArchivePorts, signal: AbortSignal, keep?: string): Promise<ThreadsArchived> {
  const ids = [...new Set(ports.linked().threads.map(ref => ref.threadId))];
  const current = await threadsById(bb.sdk, bb.log, ids, signal);
  const left = new Map<string, 'caller' | 'unlisted'>();
  if (keep !== undefined) {
    // What archiving a thread reaches is read from BB's open threads, as BB archives them: no BB call lists a thread's
    // hidden lifecycle dependents by ID.
    const open = await openThreads(bb, signal);
    // BB's cascade also follows archived intermediates. Walk up from the caller and read any missing ancestors by ID.
    const protectedIds = new Set<string>();
    const pending = ids.some(id => open.has(id)) ? [keep] : [];
    while (pending.length) {
      const id = pending.pop()!;
      if (protectedIds.has(id)) continue;
      if (protectedIds.size >= archiveEvidenceLimit) throw new Error('Incomplete caller ancestry.');
      protectedIds.add(id);
      const thread = open.get(id) ?? (await threadsById(bb.sdk, bb.log, [id], signal)).get(id);
      if (thread?.parentThreadId) pending.push(thread.parentThreadId);
      if (thread?.lifecycleOwnerThreadId) pending.push(thread.lifecycleOwnerThreadId);
      if (thread?.visibility === 'hidden' && thread.sourceThreadId) pending.push(thread.sourceThreadId);
    }
    for (const id of ids) {
      if (!open.has(id)) {
        // Open when Done read it, but not in the complete listing after: archived or deleted in between. What its archive
        // would reach is not known, so Done leaves it alone, and does not count it as left open.
        if (current.get(id) && current.get(id)!.archivedAt == null) left.set(id, 'unlisted');
        continue;
      }
      if (protectedIds.has(id)) left.set(id, 'caller');
    }
  }
  const archived = new Set<string>();
  for (const threadId of ids) {
    if (!current.get(threadId) || current.get(threadId)!.archivedAt != null || left.has(threadId)) continue;
    signal.throwIfAborted();
    await ports.lock(threadId, async () => {
      if (!ports.stillLinked(threadId)) return;
      const now = await threadsById(bb.sdk, bb.log, [threadId], signal);
      if (!now.get(threadId) || now.get(threadId)!.archivedAt != null) return;
      // BB is sent the archive without a signal: GTD stops waiting at its limit or when its caller gives up, and it may still land.
      const result = await withinBb(bb.log, 'threads.archive', bbLimits.archive, signal, () => bb.sdk.threads.archive({ threadId, signal }),
        { cancels: false, leaves: true });
      for (const id of result.archivedThreadIds) archived.add(id);
      if (!result.archivedThreadIds.includes(threadId) &&
          !(await withinBb(bb.log, 'threads.get', bbLimits.read, signal, limited => bb.sdk.threads.get({ threadId, signal: limited }))).archivedAt)
        throw new Error('Thread archive unconfirmed.');
    });
  }
  // The check reads the record again, and BB's state of each thread it still links by ID.
  const remaining = [...new Set(ports.linked().threads.map(ref => ref.threadId))].filter(id => !left.has(id));
  if ([...(await threadsById(bb.sdk, bb.log, remaining, signal)).values()].some(thread => thread.archivedAt == null))
    throw new Error('Thread archive incomplete.');
  const leftOpen = ids.filter(id => !archived.has(id) && left.get(id) === 'caller').length;
  return { archived: archived.size, callerLeftOpen: leftOpen > 0,
    // `linked` is GTD's record; a thread BB no longer had is in none of the other counts.
    record: { linked: ids.length, archived: ids.filter(id => archived.has(id)).length, leftOpen,
      already: ids.filter(id => !archived.has(id) && left.get(id) !== 'caller' && current.get(id)?.archivedAt != null).length } };
}

/** Which child Area a nested note in a known top-level Area becomes: one gtd_browse_area_targets offers from GTD's copy of the Areas folder. */
export function childAreas(listed: (path: string) => boolean, areas: { id: string; parentId?: string; notePath?: string }[]) {
  return (path: string): ChildArea | undefined => {
    if (!path.endsWith('.md') || path !== posix.normalize(path)) return;
    const parent = areas.find(area => !area.parentId && path.startsWith(area.notePath!.replace(/\/$|\.md$/u, '') + '/'));
    if (!parent || !listed(path)) return;
    return { parentId: parent.id, title: posix.basename(path, '.md'), path };
  };
}
/** The Project title a proposed note path names, when it is a valid Markdown note name. */
export function noteTitle(path: string) {
  const name = posix.basename(path, '.md');
  return path.endsWith('.md') && projectName.safeParse(name).success ? name : undefined;
}
