import { createHash } from 'node:crypto';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Diagnose } from './review-diagnostics.ts';
import { matchingCandidateLimit } from './gtd-matching.ts';
import { normalizedTitle, type Association, type Inventory } from './topics.ts';
import type { InventoryReader } from './topic-associations.ts';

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
const filingLimit = 3200;
const ordinal = z.number().int().nonnegative();
const topicEvidence = z.object({
  source: z.string().min(1).max(1024),
  projects: z.array(project.required({ status: true, areaIds: true })).max(5000),
  areas: z.array(entry).max(5000),
  filings: z.array(z.tuple([ordinal, ordinal])).max(filingLimit).nullable(),
}).or(z.object({ waiting: z.unknown() })).or(z.object({ incomplete: z.literal(true) }));
const unknownMethod = z.object({ status: z.literal(404),
  body: z.object({ ok: z.literal(false), error: z.object({ code: z.literal('unknown_method') }) }) });
const topicKey = z.string().max(2048).regex(/^https:\/\/app\.fastmail\.com\/mail\/[^\s<>\\\x00-\x1f\x7f]+$/u);
type Hints = Parameters<InventoryReader>[0];

export function topicInventory(bb: BbPluginApi, lifetime: AbortSignal, diagnose: Diagnose) {
  let current: Omit<Inventory, 'correspondence' | 'linksComplete'> & { projects: Association[] } | undefined;
  const indexed = new Map<string, { urls: string[]; readAt: number }>();
  let cursor = 0;
  let pending: Promise<Inventory | undefined> | undefined;
  let scanning: 'prepare' | 'verify' | 'confirming' | undefined;
  let warned = false;
  const key = (project: Association) => JSON.stringify([project.source, project.id]);
  async function readLegacy({ titles, indexLinks, review }: Hints, signal: AbortSignal) {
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
      // GTD advances this revision for correspondence edits as well as catalogue changes.
      if (current?.revision !== revision) indexed.clear();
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
    const expired = (project: Association) => {
      const entry = indexed.get(key(project));
      return !entry || Date.now() - entry.readAt >= 60_000;
    };
    const targets: Association[] = [];
    if (review && complete && entries.length <= matchingCandidateLimit) {
      // Fill the index before judging. Share recent reads in one GTD revision
      // across preparations, but check competing filings and owner rechecks afresh.
      targets.push(...(review === 'verify' ? projects : projects.filter(expired)));
    } else {
      const names = new Set(titles.map(normalizedTitle));
      targets.push(...projects.filter(project => names.has(normalizedTitle(project.title)) && expired(project)).slice(0, 4));
      for (let count = 0; indexLinks && targets.length < 8 && count < projects.length; count++) {
        const project = projects[cursor++ % projects.length];
        if (!targets.includes(project)) targets.push(project);
      }
    }
    let failed = false;
    const inspect = async (project: Association) => {
      const id = key(project);
      try {
        const result = await bb.sdk.plugins.callRpc({ pluginId: 'gtd', method: 'readCorrespondence',
          input: { source: project.source, id: project.id }, outputSchema: correspondence, signal });
        if ('waiting' in result) { indexed.delete(id); failed = true; return; }
        indexed.set(id, { readAt: Date.now(),
          urls: [result.active, result.archived, result.snoozed].flatMap(group => group.links.map(link => link.url)) });
      } catch {
        indexed.delete(id);
        failed = true;
      }
    };
    for (let i = 0; i < targets.length; i += 4) {
      signal.throwIfAborted();
      await Promise.all(targets.slice(i, i + 4).map(inspect));
    }
    // A caller arriving after this request begins needs a revision sampled
    // during its own lookup, even if the pending scan also verified links.
    scanning = 'confirming';
    const confirmed = await bb.sdk.plugins.callRpc({ pluginId: 'gtd', method: 'inventoryRevision',
      input: null, outputSchema: inventoryRevision, signal });
    if (confirmed !== revision) {
      if (!lifetime.aborted) diagnose('topic_gtd_lookup', 'incomplete');
      return;
    }
    if ((!complete || failed) && !warned && !lifetime.aborted) diagnose('topic_gtd_lookup', 'incomplete');
    warned = !complete || failed;
    return { revision, entries, complete, projectDetails, linksComplete: indexed.size === projects.length,
      linksUnavailable: failed || (Boolean(review) && indexed.size !== projects.length),
      correspondence: projects.flatMap(project => {
        const found = indexed.get(key(project));
        return found ? [{ project, urls: found.urls }] : [];
      }) };
  }
  async function legacy(hints: Hints): Promise<Inventory | undefined> {
    // Share compatible reads until confirmation begins, without letting a
    // catalogue-only read swallow a foreground correspondence check.
    while (pending) {
      if (scanning !== 'confirming' && (!hints.review || scanning === 'verify' || scanning === hints.review)) return pending;
      await pending;
    }
    scanning = hints.review;
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(8000)]);
    return pending = readLegacy(hints, signal).catch(() => {
      if (!warned && !lifetime.aborted) diagnose('topic_gtd_lookup', 'unavailable');
      warned = true;
      return undefined;
    }).finally(() => { pending = undefined; });
  }

  return async (hints: Hints): Promise<Inventory | undefined> => {
    if (!hints.keys) return legacy(hints);
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(8000)]);
    // Every scoped request samples its own evidence. A later verification
    // must see filings made after an earlier request reached GTD.
    const keys = [...new Set(hints.keys)].filter(key => topicKey.safeParse(key).success).slice(0, filingLimit);
    try {
      const snapshot = await bb.sdk.plugins.callRpc({ pluginId: 'gtd', method: 'readTopicEvidence',
        input: { keys }, outputSchema: topicEvidence, signal });
      signal.throwIfAborted();
      if ('waiting' in snapshot || 'incomplete' in snapshot) {
        if (!warned) diagnose('topic_gtd_lookup', 'incomplete');
        warned = true;
        return;
      }
      const projects: Association[] = snapshot.projects.map(({ id, title }) =>
        ({ id, title, source: snapshot.source, kind: 'project' }));
      const areas: Association[] = snapshot.areas.map(area => ({ ...area, source: snapshot.source, kind: 'area' }));
      const entries = [...projects, ...areas];
      const projectDetails = Object.fromEntries(snapshot.projects.map(({ id, status, areaIds }) => [id, { status, areaIds }]));
      const filings = new Map<Association, string[]>();
      for (const [keyIndex, projectIndex] of snapshot.filings ?? []) {
        const key = keys[keyIndex];
        const project = projects[projectIndex];
        if (!key || !project) throw new Error('Invalid GTD Topic evidence');
        const found = filings.get(project);
        if (found) found.push(key);
        else filings.set(project, [key]);
      }
      if (!snapshot.filings && !warned) diagnose('topic_gtd_lookup', 'incomplete');
      warned = !snapshot.filings;
      const revision = createHash('sha256').update(JSON.stringify([entries, projectDetails])).digest('hex');
      return { revision, entries, projectDetails, complete: true, linksComplete: false,
        linksUnavailable: !snapshot.filings, correspondenceKeys: new Set(snapshot.filings ? keys : []),
        correspondence: projects.flatMap(project => {
          const urls = filings.get(project);
          return urls ? [{ project, urls }] : [];
        }) };
    } catch (error) {
      // The host SDK reports an absent method as HTTP 404 with this exact
      // error body. The plugin harness uses the typed RPC error instead.
      if (!signal.aborted && (unknownMethod.safeParse(error).success ||
          error instanceof experimental_PluginRpcCallError && error.code === 'unknown_method')) return legacy(hints);
      if (!warned && !lifetime.aborted) diagnose('topic_gtd_lookup', 'unavailable');
      warned = true;
      return undefined;
    }
  };
}
