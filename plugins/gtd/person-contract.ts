import { z } from 'zod';

export const imageBytes = 1024 * 1024;
export const imageBase64 = z.base64().min(4).max(4 * Math.ceil(imageBytes / 3));
const imageMime = z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const pageUrl = z.url({ protocol: /^https?$/ }).max(2048)
  .refine(value => /^https?:\/\//i.test(value) && !/[\s<>\\\x00-\x1f\x7f]/.test(value) && !/^https?:\/\/[^/?#]*@/i.test(value));
const version = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
export const bioText = z.string().trim().min(1).max(600).regex(/^[^\x00-\x1f\x7f]+$/);
export const bioSource = z.object({ title: z.string().trim().min(1).max(160), url: pageUrl }).strict();
export const bioReview = z.object({ text: bioText, sources: z.array(bioSource).min(1).max(6) }).strict();
export const bioResearch = z.discriminatedUnion('outcome', [
  bioReview.extend({ outcome: z.literal('draft') }),
  z.object({ outcome: z.literal('insufficient_evidence') }).strict(),
]);
export const bioDraftResult = z.discriminatedUnion('outcome', [
  bioResearch.options[0].extend({ draftId: uuid }),
  bioResearch.options[1],
  z.object({ outcome: z.literal('unavailable') }).strict(),
]);
export const personReference = z.object({
  source: z.string().min(1).max(64), id: z.string().min(1).max(1024).describe('Person ID from GTD, or the exact path of a note directly in the People folder.'),
}).strict();
export const personAvatar = z.object({
  path: z.string().max(1024), mime: imageMime, base64: imageBase64, source: pageUrl.optional(),
}).strict();
export const personPortrait = personAvatar.pick({ mime: true, base64: true });
export const peopleListInput = z.object({
  offset: z.number().int().min(0).max(10000).default(0),
  area: z.object({
    source: personReference.shape.source,
    id: z.string().min(1).max(1024).describe('Exact Area ID from the GTD Areas inventory.'),
  }).strict().optional(),
}).strict();
export const peopleList = z.object({
  source: personReference.shape.source,
  people: z.array(z.object({ id: personReference.shape.id, name: z.string(), notePath: z.string().max(1024), organization: z.string().optional(),
    noteMissing: z.literal(true).optional().describe('The People note has gone; GTD shows its last copy.') }).strict()).max(50),
  nextOffset: z.number().int().nullable(),
}).strict();
export const peopleResolveInput = z.object({
  links: z.array(z.string().min(1).max(300)).max(100)
    .describe('People link targets as written in action text, such as "People/Alex Example".'),
}).strict();
export const peopleResolved = z.object({
  source: personReference.shape.source,
  people: z.array(z.object({
    link: z.string(), id: personReference.shape.id, name: z.string(),
    href: z.string().regex(/^\/plugins\/gtd\/people\/[A-Za-z0-9_-]{1,12000}$/),
  }).strict()).max(100),
}).strict();
export const personRelationships = z.object({
  relationships: z.array(z.object({
    kind: z.enum(['area', 'project']), id: z.string().max(1024), title: z.string(), role: z.string().max(512),
  }).strict()),
}).strict();
export const personPage = z.object({
  name: z.string(), organization: z.string().optional(), initials: z.string(), version,
  bio: z.string().max(4096).optional(), photoContext: z.string().max(160).optional(),
  avatar: personAvatar.nullable(), avatarUnavailable: z.literal(true).optional(), noteMissing: z.literal(true).optional(), href: z.string(),
  obsidianHref: z.url({ protocol: /^obsidian$/, hostname: /^open$/ }).optional(),
}).strict();
export const avatarLookup = personReference.extend({
  organization: z.string().trim().max(160).optional().describe('Public context to override the suggested affiliation for Brave. Use an empty string for name only.'),
});
export const bioSave = personReference.extend({ draftId: uuid, text: bioText, operationId: uuid });
export const bioSaved = z.object({
  operationId: uuid,
  outcome: z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']),
  reason: z.enum(['changed', 'expired', 'invalid_section', 'busy', 'unavailable']).optional(),
}).strict();
/** The bio review form: the text to review, its sources, and, once a save was not saved, its answer. */
export const bioReviewForm = bioReview.extend({ notSaved: bioSaved.optional() }).strict();
export const photoCandidate = z.object({
  id: uuid, provider: z.enum(['profile', 'gravatar', 'brave']), label: z.string().max(200),
  thumbnail: z.union([z.object({ url: pageUrl }), z.object({ mime: imageMime, base64: imageBase64 })]),
  source: pageUrl.optional(),
}).strict();
export const avatarResults = z.object({
  version,
  candidates: z.array(photoCandidate).max(9),
  providers: z.object({
    profiles: z.enum(['no_links', 'no_match', 'ready', 'unavailable']).optional(),
    contacts: z.literal('unsupported'),
    gravatar: z.enum(['disabled', 'no_email', 'no_match', 'ready', 'unavailable']),
    brave: z.enum(['unconfigured', 'no_match', 'ready', 'unavailable']),
  }),
}).strict();
export const avatarSave = personReference.extend({
  expectedHash: version, operationId: uuid, attachmentOperationId: uuid,
  selection: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('candidate'), candidateId: uuid }).strict(),
    z.object({ kind: z.literal('image'), base64: imageBase64, source: pageUrl.optional() }).strict(),
  ]),
}).refine(input => input.operationId !== input.attachmentOperationId);
export const avatarSaved = z.object({
  operationId: uuid, attachmentOperationId: uuid, attachmentPath: z.string().max(1024).optional(),
  outcome: z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']),
  reason: z.enum(['changed', 'invalid_section', 'invalid_image', 'attachment_conflict', 'busy', 'expired', 'unavailable']).optional(),
}).strict();
