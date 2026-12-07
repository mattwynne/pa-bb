import { posix } from 'node:path';
import { z } from 'zod';

const noteText = z.string().trim().min(1).max(160).regex(/^[^\x00-\x1f\x7f]+$/);
export const personSummary = (id: string, properties: Record<string, unknown>) => {
  const name = noteText.safeParse(properties.name).data ?? posix.basename(id, '.md');
  const organization = noteText.safeParse(properties.organization ?? properties.organisation).data;
  return { name, ...(organization ? { organization } : {}) };
};
