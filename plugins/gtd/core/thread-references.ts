import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { reference } from '../contract.ts';
import type { ScannedLink, ThreadBb, ThreadCopy, ThreadLink } from '../application/thread-links.ts';
import { bbLimits, unending, withinBb } from '../adapters/time-limit.ts';
import { TimeLimitReached } from '../domain/errors.ts';

type Sdk = BbPluginApi['sdk'];
type Log = Pick<BbPluginApi['log'], 'warn'>;
type Listed = { id: string; title?: string | null; titleFallback?: string | null; archivedAt?: number | null; createdAt?: number };

/** GTD's copy of a thread as BB lists it: its title, or BB's fallback title when it has none. */
export const copyOf = (thread: Listed): ThreadCopy =>
  ({ title: thread.title ?? thread.titleFallback ?? '', archived: thread.archivedAt != null, createdAt: thread.createdAt ?? 0 });
/** The GTD links a thread's metadata holds; one GTD cannot read is left out, and named in `invalid`. */
const linksOf = (metadata: Record<string, unknown>, invalid?: () => void): ThreadLink[] => (['project', 'area'] as const).flatMap(kind => {
  if (metadata[kind] === undefined) return [];
  const ref = reference.safeParse(metadata[kind]);
  if (!ref.success) { invalid?.(); return []; }
  return [{ kind, source: ref.data.source, id: ref.data.id }];
});
const chunks = <T>(values: T[], size = 200) => Array.from({ length: Math.ceil(values.length / size) }, (_, i) => values.slice(i * size, (i + 1) * size));

/** Threads by ID, hidden and archived ones included, 200 per call, each within its own limit. BB leaves out a thread it does not have. */
export async function threadsById(sdk: Sdk, log: Log, threadIds: string[], signal: AbortSignal) {
  const found = new Map<string, Awaited<ReturnType<Sdk['threads']['list']>>[number]>();
  for (const chunk of chunks([...new Set(threadIds)])) {
    signal.throwIfAborted();
    for (const thread of await withinBb(log, 'threads.list', bbLimits.read, signal, limited =>
      sdk.threads.list({ threadIds: chunk, includeHidden: true, limit: chunk.length, signal: limited }))) found.set(thread.id, thread);
  }
  return found;
}

/**
 * GTD's view of BB's threads: reads by ID, the one-time walk for the import, the bounded lookup of a start, and the metadata
 * copy. Each call has its own time limit (Plan 074).
 */
export function bbThreads(sdk: Sdk, pluginId: string, log: Log): ThreadBb {
  /** The threads with a copy GTD stopped waiting for that may still land, and how many. */
  const landing = new Map<string, number>();
  /**
   * The threads whose copy in BB may be older than GTD's record, because a copy GTD stopped waiting for may have landed after
   * a later one. Cleared by a later copy BB confirms that was sent when none was still landing.
   */
  const doubted = new Set<string>();
  const read = <T>(operation: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>) =>
    withinBb(log, operation, bbLimits.read, signal, run);
  return {
    async threads(threadIds, signal) {
      return new Map([...await threadsById(sdk, log, threadIds, signal)].map(([id, thread]) => [id, copyOf(thread)]));
    },
    async deleted(threadId, signal) {
      try { return (await read('threads.get', signal, limited => sdk.threads.get({ threadId, signal: limited })) as { deletedAt?: number | null }).deletedAt != null; }
      catch (error) {
        // A read at its limit says nothing about the thread: it ends the caller's pass.
        if (error instanceof TimeLimitReached) throw error;
        const { status, code, message } = error as { status?: number; code?: string; message?: string };
        return status === 404 || code === 'thread_not_found' || /not found/i.test(message ?? '');
      }
    },
    /** Not cancelled at its limit: GTD stops waiting, the copy may still land, and BB's copy is in doubt until one follows it. */
    async copy(threadId, link) {
      const alone = !landing.has(threadId);
      const sending = sdk.threads.updatePluginMetadata({ threadId, ...(link
        ? { set: { [link.kind]: { source: link.source, id: link.id } }, remove: [link.kind === 'project' ? 'area' : 'project'] }
        : { remove: ['project', 'area'] }) });
      try {
        await withinBb(log, 'threads.updatePluginMetadata', bbLimits.copy, unending, () => sending, { cancels: false });
        if (alone) doubted.delete(threadId);
      } catch (error) {
        if (error instanceof TimeLimitReached) {
          doubted.add(threadId);
          landing.set(threadId, (landing.get(threadId) ?? 0) + 1);
          void sending.then(() => undefined, () => undefined).then(() => {
            const left = landing.get(threadId)! - 1;
            if (left) landing.set(threadId, left); else landing.delete(threadId);
          });
        }
        throw error;
      }
    },
    inDoubt: threadId => doubted.has(threadId),
    /** Every thread, open then archived, 100 per page with one metadata call per page. The import is its only use. */
    async scan(signal) {
      const links: ScannedLink[] = [], warnings = new Set<string>(), seen = new Set<string>();
      for (const archived of [false, true]) {
        for (let offset = 0; ; ) {
          signal.throwIfAborted();
          if (offset >= 20000) { warnings.add('thread_scan_limit'); break; }
          const page = await read('threads.list', signal, limited => sdk.threads.list({ archived, includeHidden: true, offset, limit: 100, signal: limited }));
          if (!page.length) break;
          const ids = page.map(t => t.id);
          if (ids.some(id => seen.has(id))) { warnings.add('thread_listing_changed'); break; }
          for (const id of ids) seen.add(id);
          const data = await read('threads.listPluginMetadata', signal, limited => sdk.threads.experimental_listPluginMetadata({ threadIds: ids, signal: limited }));
          const returned = new Set<string>();
          for (const t of data.threads) {
            if (!ids.includes(t.threadId) || returned.has(t.threadId)) throw new Error('Unexpected metadata response');
            returned.add(t.threadId);
            const copy = copyOf(page.find(thread => thread.id === t.threadId)!);
            for (const link of linksOf(t.metadata, () => warnings.add('invalid_thread_reference'))) links.push({ threadId: t.threadId, ...link, ...copy });
          }
          // The BB SDK returns sparse metadata: an omitted thread has no plugin metadata.
          offset += page.length;
        }
      }
      return { links, warnings: [...warnings] };
    },
    /**
     * The threads GTD started, open and archived, as BB lists the threads a plugin started. Open ones are few; archived ones come
     * most recently archived first, so the lookup stops at those archived before the request. Reads the metadata of each thread
     * created since the request, and answers those started for it.
     */
    async started(requestId, since, signal) {
      // BB and GTD read one clock; the margin covers a request recorded just after BB created the thread.
      const after = since === null ? -Infinity : since - 60_000;
      const candidates: Listed[] = [];
      for (const archived of [false, true]) {
        for (let offset = 0; ; offset += 100) {
          signal.throwIfAborted();
          if (offset >= 2000) throw new Error('Too many threads to look through.');
          const page = await read('threads.list', signal, limited =>
            sdk.threads.list({ originPluginId: pluginId, archived, includeHidden: true, offset, limit: 100, signal: limited }));
          candidates.push(...page.filter(thread => (thread.createdAt ?? Infinity) >= after));
          if (page.length < 100 || archived && (page.at(-1)!.archivedAt ?? Infinity) < after) break;
        }
      }
      const found = [];
      for (const chunk of chunks(candidates.map(thread => thread.id))) {
        for (const { threadId, metadata } of (await read('threads.listPluginMetadata', signal, limited =>
          sdk.threads.experimental_listPluginMetadata({ threadIds: chunk, signal: limited }))).threads) {
          if (metadata.creationRequest !== requestId) continue;
          found.push({ threadId, links: linksOf(metadata), copy: copyOf(candidates.find(thread => thread.id === threadId)!) });
        }
      }
      return found;
    },
    async metadata(threadId, signal) {
      const metadata = await read('threads.getPluginMetadata', signal, limited => sdk.threads.getPluginMetadata({ threadId, signal: limited }));
      return { ...(typeof metadata.creationRequest === 'string' && { creationRequest: metadata.creationRequest }), links: linksOf(metadata) };
    },
  };
}
