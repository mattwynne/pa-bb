import { z } from 'zod';

export const photoViewTool = 'photos_view';
export const photoViewRenderer = 'view-journal-photo';
export const allowPhotoView = 'allow-photo-view';
export const photoViewPayload = z.object({
  review: z.uuid(),
  library: z.enum(['personal', 'shared']),
  captured: z.iso.datetime().nullable(),
}).strict();
export const photoViewPreview = {
  input: photoViewPayload.pick({ review: true }),
  output: z.object({ jpeg: z.string().max(1_333_336).nullable() }),
};
