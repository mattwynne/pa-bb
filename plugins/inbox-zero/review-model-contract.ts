import { z } from 'zod';

const catalogId = z.string().min(1).max(256).regex(/^\S+$/);
export const reviewModel = z.strictObject({
  providerId: catalogId,
  model: catalogId,
  reasoningLevel: catalogId,
  serviceTier: catalogId.optional(),
});
export type ReviewModel = z.infer<typeof reviewModel>;

export const defaultReviewModel: ReviewModel = {
  providerId: 'codex',
  model: 'gpt-6.2-sol',
  reasoningLevel: 'medium',
};

export const reviewModelRpc = {
  reviewModelRead: { input: z.null(), output: reviewModel },
  reviewModelSave: { input: reviewModel, output: reviewModel },
};
