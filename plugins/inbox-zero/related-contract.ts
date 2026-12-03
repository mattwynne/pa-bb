import { z } from 'zod';
import { decisionRef, finding, original } from './review-contract.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
export const relatedSearch = decisionRef.extend({
  query: z.string().trim().min(1).max(160).regex(/^[^\x00-\x1f\x7f]+$/),
});
export const relatedMatches = z.strictObject({
  matches: z.array(z.strictObject({ original, mailboxIds: z.array(id).max(128) })).max(10), incomplete: z.boolean(),
});
export const relatedSelection = relatedSearch.extend({ emailIds: z.array(id).min(1).max(4) });
export const relatedConfirmation = z.strictObject({
  kind: z.enum(['link', 'scout']), originals: z.array(original).min(1).max(5),
  wording: finding.pick({ summary: true, action: true, uncertainty: true }).optional(),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const relatedRpc = {
  relatedFind: { input: relatedSearch, output: relatedMatches },
  relatedPreview: { input: relatedSelection, output: z.strictObject({ originals: z.array(original).min(1).max(5), proof: digest }) },
  relatedAttach: { input: relatedSelection.extend({ proof: digest,
    wording: finding.pick({ summary: true, action: true, uncertainty: true }).optional() }), output: z.strictObject({ revision: z.number().int().positive() }) },
  relatedScout: { input: relatedSelection.extend({ proof: digest }),
    output: z.strictObject({ findings: z.array(finding).max(8).nullable() }) },
};
export type RelatedSearch = z.infer<typeof relatedSearch>;
export type RelatedSelection = z.infer<typeof relatedSelection>;
export type RelatedMatches = z.infer<typeof relatedMatches>;
