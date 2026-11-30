import { z } from 'zod';

export const imageBytes = 1024 * 1024;
export const imageBase64 = z.base64().min(4).max(4 * Math.ceil(imageBytes / 3));
const imageMime = z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const pageUrl = z.url({ protocol: /^https?$/ }).max(2048)
  .refine(value => /^https?:\/\//i.test(value) && !/[\s<>\\\x00-\x1f\x7f]/.test(value) && !/^https?:\/\/[^/?#]*@/i.test(value));
const version = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
export const personReference = z.object({
  source: z.string().min(1).max(64), id: z.string().min(1).max(1024).describe('Exact People note path from GTD relationships.'),
}).strict();
export const personAvatar = z.object({
  path: z.string().max(1024), mime: imageMime, base64: imageBase64, source: pageUrl.optional(),
}).strict();
export const personPage = z.object({
  name: z.string(), organization: z.string().optional(), initials: z.string(), version,
  avatar: personAvatar.nullable(), avatarUnavailable: z.literal(true).optional(), href: z.string(),
}).strict();
export const avatarLookup = personReference.extend({
  organization: z.string().trim().min(1).max(160).optional().describe('Public organization or context for the name search.'),
});
export const photoCandidate = z.object({
  id: uuid, provider: z.enum(['gravatar', 'brave']), label: z.string().max(200),
  thumbnail: z.union([z.object({ url: pageUrl }), z.object({ mime: imageMime, base64: imageBase64 })]),
  source: pageUrl.optional(),
}).strict();
export const avatarResults = z.object({
  version,
  candidates: z.array(photoCandidate).max(7),
  providers: z.object({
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
  reason: z.enum(['changed', 'invalid_section', 'invalid_image', 'attachment_conflict', 'expired', 'unavailable']).optional(),
}).strict();
