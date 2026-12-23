import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Diagnose } from './review-diagnostics.ts';
import { normalizedTitle, type Association, type Inventory } from './topics.ts';

// Read projections of GTD's public browseInventory and readCorrespondence contracts.
const entry = z.object({ id: z.string(), title: z.string() });
const snapshot = z.object({ source: z.object({ id: z.string() }), complete: z.boolean() });
const areaId = z.string().min(1).max(1024);
const project = entry.extend({
  status: z.enum(['active', 'deferred', 'someday', 'done']).optional(),
  areaId: areaId.optional(),
  areaIds: z.array(areaId).max(8).optional(),
});
const catalog = z.object({
  projects: snapshot.extend({ projects: z.array(project).max(5000) }),
  areas: snapshot.extend({ areas: z.array(entry).max(5000) }).nullable(),
}).or(z.object({ waiting: z.unknown() }));
const links = z.object({ links: z.array(z.object({ url: z.string() })) });
const correspondence = z.object({ active: links, archived: links, snoozed: links })
  .or(z.object({ waiting: z.unknown() }));
const inventoryRevision = z.string().regex(/^[a-f0-9-]{36}:\d{1,16}$/).nullable();

export function topicInventory(bb: BbPluginApi, lifetime: AbortSignal, diagnose: Diagnose) {
  let current: Omit<Inventory, 'correspondence' | 'linksComplete'> & { projects: Association[] } | undefined;
  const indexed = new Map<string, { project: Association; urls: string[]; readAt: number }>();
  let cursor = 0;
  let pending: Promise<Inventory | undefined> | undefined;
  let warned = false;
  const key = (project: Association) => JSON.stringify([project.source, project.id]);
  async function read({ titles, indexLinks }: { titles: string[]; indexLinks: boolean }) {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(8000)]);
    const revision = await bb.sdk.plugins.callRpc({ pluginId: 'gtd', method: 'inventoryRevision',
      input: null, outputSchema: inventoryRevision, signal });
    if (!revision) return;
    if (current?.revision !== revision || !current.complete) {
      const snapshot = await bb.sdk.plugins.callRpc({ pluginId: 'gtd', method: 'browseInventory',
        input: { includeAreas: true }, outputSchema: catalog, signal });
      if ('waiting' in snapshot) return;
      const projects: Association[] = snapshot.projects.projects.map(project => ({
        id: project.id, title: project.title, source: snapshot.projects.source.id, kind: 'project',
      }));
      const areas: Association[] = snapshot.areas?.areas.map(area => ({
        ...area, source: snapshot.areas!.source.id, kind: 'area',
      })) ?? [];
      current = { revision, entries: [...projects, ...areas], projects,
        // Mirror GTD's projectAreaIds, including the legacy single-Area representation.
        projectDetails: Object.fromEntries(snapshot.projects.projects.map(({ id, status, areaIds, areaId }) =>
          [id, { status, areaIds: areaIds ?? (areaId ? [areaId] : []) }])),
        complete: Boolean(snapshot.projects.complete && snapshot.areas?.complete) };
      const known = new Set(projects.map(key));
      for (const id of indexed.keys()) if (!known.has(id)) indexed.delete(id);
      cursor = 0;
    }
    const { projects, entries, complete, projectDetails } = current;
    const names = new Set(titles.map(normalizedTitle));
    const targets = projects.filter(project => names.has(normalizedTitle(project.title)) &&
      Date.now() - (indexed.get(key(project))?.readAt ?? 0) >= 60_000).slice(0, 4);
    // Refresh saved links in bounded batches. InventoryRevision describes the
    // catalogue and does not cover edits to Project correspondence.
    for (let count = 0; indexLinks && targets.length < 8 && count < projects.length; count++) {
      const project = projects[cursor++ % projects.length];
      if (!targets.includes(project)) targets.push(project);
    }
    let failed = false;
    for (const project of targets) {
      const id = key(project);
      try {
        const result = await bb.sdk.plugins.callRpc({ pluginId: 'gtd', method: 'readCorrespondence',
          input: { source: project.source, id: project.id }, outputSchema: correspondence, signal });
        if ('waiting' in result) { indexed.delete(id); failed = true; continue; }
        indexed.set(id, { project, readAt: Date.now(),
          urls: [result.active, result.archived, result.snoozed].flatMap(group => group.links.map(link => link.url)) });
      } catch {
        indexed.delete(id);
        failed = true;
        if (signal.aborted) break;
      }
    }
    const confirmed = await bb.sdk.plugins.callRpc({ pluginId: 'gtd', method: 'inventoryRevision',
      input: null, outputSchema: inventoryRevision, signal });
    if (confirmed !== revision) return;
    if ((!complete || failed) && !warned && !lifetime.aborted) diagnose('topic_gtd_lookup', 'incomplete');
    warned = !complete || failed;
    return { revision, entries, complete, projectDetails, linksComplete: indexed.size === projects.length,
      correspondence: projects.flatMap(project => {
        const found = indexed.get(key(project));
        return found ? [{ project, urls: found.urls }] : [];
      }) };
  }
  return (hints: Parameters<typeof read>[0]) => pending ??= read(hints).catch(() => {
    if (!warned && !lifetime.aborted) diagnose('topic_gtd_lookup', 'unavailable');
    warned = true;
    return undefined;
  }).finally(() => { pending = undefined; });
}
