import { z } from 'zod';
import { destinationId, destinationSummary, groupDid, groupHandle, publicProfile } from './destination.ts';
import type { Destination } from './destination.ts';
import { PhotosError } from './errors.ts';
import type { GrainSession } from './grain-oauth.ts';
import type { GrainConfiguration } from './grain.ts';
import type { GrainGroup } from './grain-settings.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';

export type GrainCall = (config: GrainConfiguration, tool: string, args: Record<string, unknown>, signal: AbortSignal,
  onDispatch?: () => void, operationId?: string) => Promise<unknown>;

export const feedMethod = 'social.grain.feed.getFeed';
const feedProfile = z.object({ view: z.object({ view: z.object({
  service: z.string().max(512).regex(/^did:[a-z]+:[a-zA-Z0-9.:%_-]+#grain_appview$/),
  launch: z.array(z.object({ params: z.object({ feed: z.string().max(512) }) })).max(30),
}) }) });
const groupPage = z.object({ response: z.object({
  cursor: z.string().max(2048).nullish(),
  groups: z.array(z.object({
    did: groupDid, handle: groupHandle, displayName: z.unknown().optional(),
    galleries: z.string().optional(),
    viewer: z.object({ spacesUnsupported: z.boolean().optional(), member: z.boolean().optional(), canPost: z.boolean().optional() }).nullish(),
  })).max(50),
}) });

function providerResult<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new PhotosError('destination_result');
  return parsed.data;
}

export function grainDestinations(call: GrainCall, lookup: () => Promise<GrainSession>, session: GrainSession,
  signal: AbortSignal, operationId?: string) {
  async function fresh() {
    const current = await lookup();
    if (current.endpoint !== session.endpoint || current.account.did !== session.account.did)
      throw new PhotosError('grain_sign_in');
    return { endpoint: current.endpoint, token: current.access };
  }

  async function profile() {
    return providerResult(feedProfile, await call(await fresh(), 'describe_method', { method: feedMethod },
      signal, undefined, operationId)).view.view;
  }

  type Group = Extract<Destination, { kind: 'group' }>;

  async function groups(service: string, wanted?: string) {
    const destinations = new Map<string, Group>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = providerResult(groupPage, await call(await fresh(), 'query', {
        method: 'social.grain.group.listGroups', service,
        params: { member: session.account.did, limit: 50 }, ...(cursor ? { cursor } : {}),
      }, signal, undefined, operationId)).response;
      for (const item of result.groups) {
        if (item.viewer?.member === false || destinations.has(item.did)) continue;
        const displayName = destinationSummary.shape.name.safeParse(item.displayName);
        const visibility = item.galleries === 'members' || item.galleries === 'public' ? item.galleries : null;
        const unavailable = item.viewer?.spacesUnsupported ? 'spaces' : item.viewer?.canPost === false ? 'permissions'
          : item.galleries === 'none' ? 'galleries' : visibility ? null : 'unknown';
        destinations.set(item.did, { kind: 'group', id: item.did, handle: item.handle,
          name: displayName.data ?? item.handle, visibility, unavailable });
      }
      if (wanted && destinations.has(wanted)) break;
      cursor = result.cursor || undefined;
      if (cursor) {
        if (cursors.has(cursor)) throw new PhotosError('destination_result');
        if (cursors.size >= 19) throw new PhotosError('destination_incomplete');
        cursors.add(cursor);
      }
    } while (cursor);
    return [...destinations.values()];
  }

  return {
    fresh, profile, groups,
    async list(setting: GrainGroup | null, lastId: string | null) {
      const listed = await groups((await profile()).service);
      const defaultGroup = setting && listed.find(item => setting.did ? item.id === setting.did : item.handle === setting.handle);
      return { accountDid: session.account.did, destinations: [publicProfile, ...listed], defaultId: defaultGroup?.id ?? null, lastId };
    },
  };
}

export const destinationMigration = `ALTER TABLE grain_gallery_attempts RENAME COLUMN group_did TO destination;
  ALTER TABLE grain_gallery_attempts ADD COLUMN destination_name TEXT;
  CREATE TABLE grain_destination_preferences (
    endpoint TEXT NOT NULL, actor TEXT NOT NULL, destination TEXT NOT NULL, PRIMARY KEY (endpoint, actor)
  )`;

export function destinationPreferences(db: ReturnType<BbPluginApi['storage']['database']>) {
  const read = db.prepare('SELECT destination FROM grain_destination_preferences WHERE endpoint = ? AND actor = ?');
  const write = db.prepare(`INSERT INTO grain_destination_preferences (endpoint, actor, destination) VALUES (?, ?, ?)
    ON CONFLICT(endpoint, actor) DO UPDATE SET destination = excluded.destination`);
  return {
    get(session: GrainSession) {
      const row = read.get(session.endpoint, session.account.did) as { destination: string } | undefined;
      return destinationId.safeParse(row?.destination).data ?? null;
    },
    set(session: GrainSession, destination: string) {
      write.run(session.endpoint, session.account.did, destination);
    },
  };
}
