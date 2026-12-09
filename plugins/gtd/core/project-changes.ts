import { posix } from 'node:path';
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { readVaultInventory, relativeFolder, vaultOptions } from '../adapters/obsidian.ts';
import { readThreadReferences } from './thread-references.ts';
import { areaIdsSchema, deferDate, statuses } from './model.ts';
import { projectTitle, reference } from '../contract.ts';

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

/** Browse the configured Areas folder one level at a time. Reads only. */
export function areaTargets(bb: BbPluginApi, settings: () => Promise<Config>) {
  async function scope() {
    const { vaultId, projectsFolder, areasFolder } = await settings();
    if (vaultId === '__none__') return refuse('Choose a vault first.');
    const [source, ...rest] = vaultId.split('/');
    const root = rest.join('/');
    return { config: { vaultId, projectsFolder, areasFolder }, source, root, areas: [root, areasFolder].filter(Boolean).join('/') };
  }
  return async function browse(input: z.infer<typeof browseInput>, signal: AbortSignal) {
    const s = await scope();
    const folder = input.folder ?? s.areas;
    if (folder !== s.areas && !folder.startsWith(s.areas + '/'))
      refuse('Choose a folder inside the configured Areas folder.');
    if (s.root && !(await vaultOptions(bb.sdk, signal)).vaults.some((v) => v.selection === s.config.vaultId))
      refuse('Selected vault is unavailable.');
    const data = await readVaultInventory(bb.sdk, { vaultId: s.source, root: s.root, folders: [folder], fields: [] }, signal);
    const children = [
      ...data.notes.filter(note => posix.dirname(note.path) === folder).map(note => ({ path: note.path, kind: 'note' })),
      ...data.folders.filter(path => posix.dirname(path) === folder).map(path => ({ path, kind: 'folder' })),
    ].sort((a, b) => a.path.localeCompare(b.path, 'en'));
    const start = input.offset ?? 0;
    let bytes = 0;
    const entries = [];
    for (const entry of children.slice(start, start + 100)) {
      bytes += Buffer.byteLength(entry.path) + 80;
      if (bytes > 40000) break;
      entries.push(entry);
    }
    if (JSON.stringify((await scope()).config) !== JSON.stringify(s.config))
      refuse('GTD settings changed. Stop and inspect the selected source.');
    return {
      source: s.source,
      folder,
      entries,
      incomplete: data.incomplete || !data.folders.includes(folder),
      nextOffset: start + entries.length < children.length ? start + entries.length : null,
    };
  };
}

/** Archive every BB thread linked to a Project under its ID or an earlier path. */
export async function archiveConversations(bb: BbPluginApi, source: string, id: string, signal: AbortSignal, aliases: string[] = []) {
  const ids = new Set([id, ...aliases]);
  const { refs, warnings } = await readThreadReferences(bb.sdk, source, signal, false);
  if (warnings.length) throw new Error('Incomplete thread listing.');
  for (const ref of refs) {
    if (ref.archived || !ids.has(ref.id)) continue;
    signal.throwIfAborted();
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: ref.threadId });
    const linked = reference.safeParse(metadata.project).data;
    if (linked?.source !== source || !ids.has(linked.id)) continue;
    const result = await bb.sdk.threads.archive({ threadId: ref.threadId, signal });
    if (!result.archivedThreadIds.includes(ref.threadId) &&
        !(await bb.sdk.threads.get({ threadId: ref.threadId, signal })).archivedAt)
      throw new Error('Thread archive unconfirmed.');
  }
  const result = await readThreadReferences(bb.sdk, source, signal, false);
  if (result.warnings.length || result.refs.some(ref => ids.has(ref.id) && !ref.archived))
    throw new Error('Thread archive incomplete.');
}
