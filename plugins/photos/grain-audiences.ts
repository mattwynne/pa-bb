import { z } from 'zod';
import { destinationAudienceLimit, destinationPerson, groupDid } from './destination.ts';
import type { DestinationPerson } from './destination.ts';
import { failure, PhotosError } from './errors.ts';
import { grainDestinations } from './grain-destinations.ts';
import type { GrainCall } from './grain-destinations.ts';
import type { GrainSession } from './grain-oauth.ts';

const ttl = 3 * 60_000;
const maxEntries = 100;
const maxPages = 10;
const pageSize = 100;
const providerPerson = destinationPerson.pick({ did: true, handle: true }).extend({
  displayName: z.unknown().optional(), avatar: z.unknown().optional(), avatarThumb: z.unknown().optional(),
});
const memberPage = z.object({ response: z.object({
  group: z.object({ did: groupDid }),
  viewer: z.object({ member: z.literal(true) }),
  admins: z.array(providerPerson).max(destinationAudienceLimit),
  members: z.array(providerPerson).max(pageSize),
  cursor: z.string().max(2048).nullish(),
}) });
const profileResult = z.object({ response: providerPerson });

function avatarUrl(value: unknown, origin: string) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.href.length <= 2048 && url.protocol === 'https:' && !url.username && !url.password &&
        (url.origin === origin || url.origin === 'https://cdn.bsky.app')) return url.href;
  } catch { /* Use initials for malformed image URLs. */ }
  return null;
}

function person(input: z.infer<typeof providerPerson>, origin: string): DestinationPerson {
  return {
    did: input.did, handle: input.handle,
    displayName: destinationPerson.shape.displayName.safeParse(input.displayName).data ?? null,
    avatar: avatarUrl(input.avatarThumb, origin) ?? avatarUrl(input.avatar, origin),
  };
}

export function grainAudiences(call: GrainCall, lookup: () => Promise<GrainSession>,
  log: (message: string) => void, now = Date.now) {
  type Entry = { expires: number; people: DestinationPerson[] };
  let cache = new Map<string, Entry>();
  let pending = new Map<string, Promise<DestinationPerson[]>>();
  let connection = new AbortController();
  let queue = Promise.resolve();
  let service: { key: string; value: string; expires: number } | undefined;

  function invalidate() {
    connection.abort();
    connection = new AbortController();
    cache = new Map();
    pending = new Map();
    service = undefined;
  }

  async function get(id: string, expectedAccount: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const generation = connection.signal;
    const session = await lookup();
    generation.throwIfAborted();
    signal.throwIfAborted();
    if (session.account.did !== expectedAccount) throw new PhotosError('grain_sign_in');
    const scope = JSON.stringify([session.endpoint, session.account.did]);
    const key = JSON.stringify([scope, id]);
    const saved = cache.get(key);
    if (saved && saved.expires > now()) return saved.people;
    let task = pending.get(key);
    if (!task) {
      const entries = cache;
      const requests = pending;
      // The separate read client has one MCP session at a time. A cancelled
      // caller can leave a read in flight for another view of the same group.
      task = queue.then(async () => {
        generation.throwIfAborted();
        const read = AbortSignal.any([generation, AbortSignal.timeout(30_000)]);
        const { fresh, profile } = grainDestinations(call, lookup, session, read);
        if (service?.key !== scope || service.expires <= now()) {
          const discovered = await profile();
          read.throwIfAborted();
          service = { key: scope, value: discovered.service, expires: now() + ttl };
        }
        const serviceId = service.value;
        const query = async (method: string, params: Record<string, unknown>, cursor?: string) =>
          call(await fresh(), 'query', { method, service: serviceId, params, ...(cursor ? { cursor } : {}) }, read);
        const origin = new URL(session.endpoint).origin;
        const people = new Map<string, DestinationPerson>();
        if (id === 'profile') {
          const parsed = profileResult.safeParse(await query('social.grain.actor.getProfile', { actor: expectedAccount }));
          if (!parsed.success || parsed.data.response.did !== expectedAccount) throw new PhotosError('audience_result');
          people.set(expectedAccount, person(parsed.data.response, origin));
        } else {
          const cursors = new Set<string>();
          let cursor: string | undefined;
          do {
            const parsed = memberPage.safeParse(await query('social.grain.group.getMembers', { group: id, limit: pageSize }, cursor));
            if (!parsed.success || parsed.data.response.group.did !== id) throw new PhotosError('audience_result');
            const page = parsed.data.response;
            // Grain puts admins and moderators in admins. Join requests are a separate array.
            for (const item of [...page.admins, ...page.members]) {
              if (!people.has(item.did)) people.set(item.did, person(item, origin));
            }
            if (people.size > destinationAudienceLimit) throw new PhotosError('audience_incomplete');
            cursor = page.cursor || undefined;
            if (cursor) {
              if (cursors.has(cursor) || cursors.size >= maxPages - 1) throw new PhotosError('audience_incomplete');
              cursors.add(cursor);
            }
          } while (cursor);
        }
        read.throwIfAborted();
        await fresh();
        read.throwIfAborted();
        const result = [...people.values()];
        entries.delete(key);
        entries.set(key, { people: result, expires: now() + ttl });
        if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
        return result;
      }).catch(error => {
        const safe = failure(error, 'audience_result');
        if (safe.category === 'audience_result' || safe.category === 'audience_incomplete')
          log(`Photos destination_audience ${safe.category}`);
        throw safe;
      }).finally(() => requests.delete(key));
      pending.set(key, task);
      queue = task.then(() => {}, () => {});
    }
    const result = await task;
    signal.throwIfAborted();
    generation.throwIfAborted();
    return result;
  }

  return { get, invalidate };
}
