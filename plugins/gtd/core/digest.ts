import { createHash } from 'node:crypto';

/** GTD's digest of a value for comparing records: SHA-256 of its JSON, in hex. */
export const digest = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
