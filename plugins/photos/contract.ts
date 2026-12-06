import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { byteLength, GALLERY_LIMIT, TITLE_LIMIT, WORDS_LIMIT } from './share.ts';
import { accountDid, destinationAudience, destinationId, destinationList, visibility } from './destination.ts';
import { shareSummary } from './share-diagnostics.ts';

const appleState = z.enum(['disconnected', 'shared', 'unavailable']);
const id = z.string().uuid();
const entry = z.object({ name: z.string(), directory: z.boolean(), size: z.number().int().nonnegative().nullable() });
const group = z.object({ handle: z.string(), did: z.string().nullable() });
const signIn = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['signed_out', 'signing_in', 'expired', 'error']) }),
  z.object({ state: z.literal('signed_in'), handle: z.string() }),
]);
const error = z.object({ ok: z.literal(false), error: z.string() });
const success = <T extends z.ZodRawShape>(fields: T) => z.union([error, z.object({ ok: z.literal(true), ...fields })]);
const count = z.number().int().nonnegative().safe();
const recordId = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/);
const gallerySelection = z.object({
  library: recordId,
  ids: z.array(recordId).min(1).max(GALLERY_LIMIT).refine(ids => new Set(ids).size === ids.length),
}).strict();
const coordinate = z.string().max(32);
const reviewAccess = { job: id, review: id, expectedAccount: accountDid };
export const galleryReviewState = z.object({
  state: z.literal('review'), job: id, review: id, expiresAt: z.iso.datetime(),
  message: z.literal('Review the prepared original images before sharing. They may differ from your edits or crops.'),
  photos: z.array(z.object({ photo: count.min(1).max(GALLERY_LIMIT), width: count.min(1), height: count.min(1) })).min(1).max(GALLERY_LIMIT),
});
const date = z.iso.datetime().nullable();
const scope = z.object({ library: recordId, album: recordId.nullable(), savedFrom: recordId.optional(), order: z.enum(['newest', 'oldest']) }).strict();
const version = z.enum(['thumb', 'medium', 'large', 'original']);
const resource = z.object({ width: count.nullable(), height: count.nullable(), bytes: count.nullable(), type: z.string().nullable() });
const asset = z.object({
  id: recordId, created: date, added: date,
  sourceLibrary: recordId.optional(),
  width: count.nullable(), height: count.nullable(),
  kind: z.enum(['photo', 'video', 'live']), favorite: z.boolean(), filename: z.string().nullable(),
  duration: z.number().nonnegative().nullable(), versions: z.partialRecord(version, resource),
});
const month = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), offset: count, count });
const album = z.object({
  id: recordId, name: z.string(), kind: z.enum(['smart', 'album', 'folder']), parent: recordId.nullable(), count: count.nullable(),
});
const indexStatus = z.object({
  state: z.enum(['empty', 'indexing', 'ready', 'error']), indexed: count, total: count.nullable(),
  savedFromSupported: z.boolean().optional(), updatedAt: date, error: z.string().nullable(),
  snapshot: z.string().optional(),
});
const libraries = z.array(z.object({ id: recordId, name: z.string(), kind: z.enum(['personal', 'shared']) }));

export type Asset = z.infer<typeof asset>;
export type PhotoVersion = z.infer<typeof version>;
export type PhotoMonth = z.infer<typeof month>;
export type PhotoAlbum = z.infer<typeof album>;
export type PhotoIndex = z.infer<typeof indexStatus>;
export type PhotoScope = z.infer<typeof scope>;
export const photoLibrariesResult = success({ libraries });

export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: z.object({ apple: appleState, grain: z.string().nullable(), group: group.nullable(), grainSignIn: signIn }) },
  browse: {
    input: z.object({ parent: z.object({ listing: id, index: z.number().int().nonnegative().nullable() }).strict().nullable() }).strict(),
    output: z.union([error, z.object({ ok: z.literal(true), listing: id, total: z.number(), entries: z.array(entry) })]),
  },
  page: {
    input: z.object({ listing: id, offset: z.number().int().nonnegative() }).strict(),
    output: z.union([error, z.object({ ok: z.literal(true), entries: z.array(entry) })]),
  },
  download: {
    input: z.object({ listing: id, index: z.number().int().nonnegative(), mode: z.enum(['download', 'preview']) }).strict(),
    output: z.union([error, z.object({ ok: z.literal(true), ticket: id })]),
  },
  photoLibraries: { input: z.null(), output: success({ libraries, selected: recordId.nullable() }) },
  saveJournalLibrary: { input: z.object({ library: recordId }).strict(), output: success({}) },
  photoIndexStatus: { input: z.object({ library: recordId }).strict(), output: success(indexStatus.shape) },
  photoSavedFrom: {
    input: z.object({ library: recordId, offset: count, limit: count.min(1).max(100) }).strict(),
    output: success({ apps: z.array(z.object({ id: recordId, name: recordId, count })).max(100),
      more: z.boolean(), revision: count, pending: count, complete: z.boolean(), failed: z.boolean() }),
  },
  photoAssets: { input: scope.extend({ offset: count, limit: count.min(1).max(200) }).strict(),
    output: success({ total: count, assets: z.array(asset).max(200), incomplete: z.boolean().optional() }) },
  photoMonths: { input: scope, output: success({ months: z.array(month) }) },
  photoAlbums: { input: z.object({ library: recordId }).strict(), output: success({ albums: z.array(album) }) },
  photoVersionTickets: { input: z.object({ library: recordId, ids: z.array(recordId).min(1).max(200), version,
    refreshMissingPreviews: z.boolean().optional() }).strict(),
    output: success({ tickets: z.record(recordId, id.nullable()),
      originalOrientations: z.record(recordId, z.number().int().min(1).max(8).nullable()).optional() }) },
  grainSignIn: { input: z.null(), output: signIn },
  recentShares: { input: z.null(), output: z.array(shareSummary).max(20) },
  destinations: { input: z.null(), output: success(destinationList.shape) },
  destinationAudience: { input: z.object({ destination: destinationId, expectedAccount: accountDid }).strict(), output: success(destinationAudience.shape) },
  rememberDestination: { input: z.object({ destination: destinationId, expectedAccount: accountDid.optional() }).strict(), output: success({}) },
  galleryLocations: {
    input: gallerySelection,
    output: success({ locations: z.array(z.union([z.null(), z.literal('unavailable'),
      z.object({ latitude: coordinate, longitude: coordinate })])).max(GALLERY_LIMIT) }),
  },
  shareGallery: {
    input: gallerySelection.extend({
      job: id, destination: destinationId, expectedAccount: accountDid.optional(), expectedVisibility: visibility.optional(), checkOnly: z.boolean().optional(),
      title: z.string().trim().min(1).refine(value => byteLength(value) <= TITLE_LIMIT),
      words: z.string().trim().refine(value => byteLength(value) <= WORDS_LIMIT),
    }).strict(),
    output: success({}),
  },
  galleryReviewImage: {
    input: gallerySelection.extend({ ...reviewAccess, photo: count.min(1).max(GALLERY_LIMIT) }).strict(),
    output: success({ jpeg: z.string().max(1_333_336), width: count.min(1), height: count.min(1) }),
  },
  galleryReview: {
    input: gallerySelection.extend({ ...reviewAccess, action: z.enum(['approve', 'cancel']) }).strict(),
    output: success({}),
  },
  galleryProgress: {
    input: z.object({ job: id }).strict(),
    output: z.discriminatedUnion('state', [
      galleryReviewState,
      z.object({ state: z.enum(['checking', 'posting', 'missing']) }),
      z.object({ state: z.enum(['preparing', 'uploading']), current: count, total: count }),
      z.object({ state: z.literal('not_sent') }),
      z.object({ state: z.literal('shared'), url: z.string().nullable() }),
      z.object({ state: z.literal('failed'), message: z.string() }),
      z.object({ state: z.literal('uncertain'), message: z.string() }),
    ]),
  },
  checkGrain: { input: z.null(), output: z.union([error, z.object({ ok: z.literal(true) })]) },
});
