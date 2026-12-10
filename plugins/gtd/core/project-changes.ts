import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { relativeFolder } from '../adapters/obsidian.ts';
import type { ListingCopies } from '../application/listings.ts';
import type { ChildArea } from '../application/areas.ts';
import { posix } from 'node:path';
import type { LinkedThreads } from '../application/thread-links.ts';
import { areaIdsSchema, deferDate, statuses } from './model.ts';
import { projectName, projectTitle, reference } from '../contract.ts';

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

/** A Project's linked threads, as `linkedThreads` reads them, with the open threads the scan listed. */
type Linked = Awaited<ReturnType<LinkedThreads<Awaited<ReturnType<BbPluginApi['sdk']['threads']['list']>>[number]>>>;
/**
 * Archive the unarchived threads `read` finds linked to a Project; BB archives each with everything under it. Given a `keep`
 * thread, leave open each linked thread whose archive would reach it or a turn that is running, queued, starting or stopping.
 */
export async function archiveConversations(bb: BbPluginApi, read: (signal: AbortSignal) => Promise<Linked>, signal: AbortSignal, keep?: string) {
  const { source, references, threads, warnings, open } = await read(signal);
  const ids = new Set(references);
  if (warnings.length) throw new Error('Incomplete thread listing.');
  const under = (id: string): typeof open => [open.find(t => t.id === id)!, ...open.filter(t => t.parentThreadId === id
    || t.lifecycleOwnerThreadId === id || t.visibility === 'hidden' && t.sourceThreadId === id).flatMap(t => under(t.id))];
  const left = new Map<string, 'caller' | 'running'>();
  for (const ref of keep === undefined ? [] : threads) {
    if (ref.archived) continue;
    const reached = under(ref.threadId);
    if (reached.some(t => t.id === keep)) left.set(ref.threadId, 'caller');
    else if (reached.some(t => !['idle', 'error'].includes(t.status))) left.set(ref.threadId, 'running');
  }
  const archived = new Set<string>();
  for (const ref of threads) {
    if (ref.archived || left.has(ref.threadId)) continue;
    signal.throwIfAborted();
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: ref.threadId });
    const linked = reference.safeParse(metadata.project).data;
    if (linked?.source !== source || !ids.has(linked.id)) continue;
    const result = await bb.sdk.threads.archive({ threadId: ref.threadId, signal });
    for (const id of result.archivedThreadIds) archived.add(id);
    if (!result.archivedThreadIds.includes(ref.threadId) &&
        !(await bb.sdk.threads.get({ threadId: ref.threadId, signal })).archivedAt)
      throw new Error('Thread archive unconfirmed.');
  }
  // The check reads the links again, against the references it archived by.
  const result = await read(signal);
  if (result.warnings.length || result.threads.some(ref => ids.has(ref.id) && !ref.archived && !left.has(ref.threadId)))
    throw new Error('Thread archive incomplete.');
  const reasons = [...left.values()];
  return { archived: archived.size, callerLeftOpen: reasons.includes('caller'), leftRunning: reasons.filter(r => r === 'running').length };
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
