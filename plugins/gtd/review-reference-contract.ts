import { z } from 'zod';

export const reviewReference = z.strictObject({
  source: z.string().min(1).max(1100), id: z.string().min(1).max(1024),
});
export const reviewReferenceInput = z.strictObject({
  threadId: z.string().min(1).max(128),
  project: reviewReference.optional(), area: reviewReference.optional(),
});
const displayReference = z.object({
  title: z.string(), href: z.string().regex(/^\/plugins\/gtd\/(areas|projects)\/[A-Za-z0-9_-]+$/),
});
export type DisplayReference = z.output<typeof displayReference>;
export const reviewReferences = z.object({ areas: z.array(displayReference), project: displayReference.optional() });
export const reviewReferenceRpc = {
  input: z.strictObject({ rows: z.array(reviewReferenceInput).max(50) }),
  output: z.record(z.string(), reviewReferences),
};
