import { z } from 'zod';

export const accountDid = z.string().max(512).regex(/^did:[a-z]+:[a-zA-Z0-9.:%_-]+$/);
export const groupDid = z.string().trim().max(2048).regex(/^did:(?:plc:[a-z2-7]{24}|web:[a-zA-Z0-9.%:-]+)$/);
export const groupHandle = z.string().trim().toLowerCase().max(253)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/);
export const destinationId = z.union([z.literal('profile'), groupDid]);
export const visibility = z.enum(['members', 'public']);
const name = z.string().trim().min(1).max(640).regex(/^[^\x00-\x1f\x7f]+$/);
export const destinationSummary = z.object({ kind: z.enum(['group', 'profile']), name });
const profile = z.object({ kind: z.literal('profile'), id: z.literal('profile'), name, visibility: z.literal('public'), unavailable: z.null() });
const group = z.object({
  kind: z.literal('group'), id: groupDid, handle: groupHandle, name, visibility: visibility.nullable(),
  unavailable: z.enum(['spaces', 'permissions', 'galleries', 'unknown']).nullable(),
});
export const destinationList = z.object({
  accountDid,
  destinations: z.array(z.discriminatedUnion('kind', [profile, group])).max(1001),
  defaultId: groupDid.nullable(), lastId: destinationId.nullable(),
});
export type DestinationList = z.infer<typeof destinationList>;
export type Destination = DestinationList['destinations'][number];
export type DestinationSummary = z.infer<typeof destinationSummary>;

export const publicProfile = profile.parse({
  kind: 'profile', id: 'profile', name: 'My public profile', visibility: 'public', unavailable: null,
});

export function destinationDetail(destination: Destination) {
  switch (destination.unavailable) {
    case 'spaces': return 'Your server can’t post to this group.';
    case 'permissions': return 'You don’t have permission to post.';
    case 'galleries': return 'This group doesn’t accept galleries.';
    case 'unknown': return 'Grain didn’t confirm gallery visibility.';
  }
  if (destination.visibility === 'members') return 'Members only';
  return destination.kind === 'profile' ? 'Public — anyone can see' : 'Public group — anyone can see';
}

export function preferredDestination(list: DestinationList | null) {
  if (!list) return undefined;
  const available = (id: string | null) => list.destinations.find(item => item.id === id && !item.unavailable);
  return available(list.lastId) ?? available(list.defaultId);
}
