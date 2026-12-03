import { z } from 'zod';
import { decisionRef, finding, original, relatedCandidates, subjectTerms } from './review-contract.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
export const relatedSearch = decisionRef.extend({
  query: subjectTerms,
});
export const relatedMatches = relatedCandidates;
export const relatedSelection = relatedSearch.extend({ emailIds: z.array(id).min(1).max(4) });
const mergeOptions = z.array(decisionRef.extend({
  summary: finding.shape.summary, sourceIds: finding.shape.sourceIds,
})).max(8);
export const relatedConfirmation = z.strictObject({
  kind: z.enum(['link', 'scout', 'keep']), originals: z.array(original).min(1).max(10),
  combine: mergeOptions.optional(),
  wording: finding.pick({ summary: true, action: true, uncertainty: true, hints: true }).optional(),
});
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const relatedRpc = {
  relatedFind: { input: relatedSearch, output: relatedMatches },
  relatedPreview: { input: relatedSelection, output: z.strictObject({ originals: z.array(original).min(1).max(5), proof: digest, mergeable: mergeOptions.optional() }) },
  relatedAttach: { input: relatedSelection.extend({ proof: digest,
    merge: z.array(decisionRef).max(8).optional(), wording: relatedConfirmation.shape.wording }), output: z.strictObject({ revision: z.number().int().positive() }) },
  relatedKeep: { input: decisionRef, output: z.strictObject({ revision: z.number().int().positive() }) },
  relatedScout: { input: relatedSelection.extend({ proof: digest }),
    output: z.strictObject({ findings: z.array(finding).max(8).nullable() }) },
};
export type RelatedSearch = z.infer<typeof relatedSearch>;
export type RelatedSelection = z.infer<typeof relatedSelection>;
export type RelatedMatches = z.infer<typeof relatedMatches>;
