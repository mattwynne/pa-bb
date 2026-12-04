import { z } from 'zod';

const relative = z.string().min(1).max(1024).refine(path => !/[\\\x00-\x1f\x7f]/.test(path) &&
  path.split('/').every(part => part.length > 0 && part !== '.' && part !== '..'));
const hash = z.string().regex(/^[0-9a-f]{64}$/);
// A change the authorized consumer has already applied to the local mirror.
export const pushChangeSchema = z.object({
  mirrorId: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
  change: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('write'), path: relative, hash: hash.optional(), baseHash: hash.nullable().optional(), operationId: z.uuid().optional() }).strict(),
    z.object({ kind: z.literal('move'), path: relative, destination: relative, directory: z.literal(true).optional() }).strict(),
  ]),
}).strict();
export type PushChange = z.infer<typeof pushChangeSchema>['change'];
