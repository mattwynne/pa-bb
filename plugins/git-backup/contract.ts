import { z } from 'zod';
import { githubRepository } from './adapters/github.js';

const id = z.uuid();
const branch = z.string().trim().min(1).max(150).default('main');
const sshRemote = z.string().trim().max(1024).refine(value =>
  /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)[a-zA-Z0-9][a-zA-Z0-9.-]*:[a-zA-Z0-9_./-]+$/.test(value) ||
  /^ssh:\/\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*(?::[0-9]{1,5})?\/[a-zA-Z0-9_./-]+$/.test(value),
  'Enter an SSH Git URL without embedded credentials.');
export const sourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('folder'), path: z.string().trim().startsWith('/').min(2).max(4096) }),
  z.object({ kind: z.literal('vault'), vaultId: z.string().min(1).max(256), root: z.string().max(1024) }),
]);
const sshDestination = z.object({ remote: sshRemote, branch });
const githubRemote = z.string().regex(/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\.git$/);
const destination = z.object({ remote: z.union([sshRemote, githubRemote]), branch });
export const setupSchema = z.object({ source: sourceSchema, destination: sshDestination, exclusions: z.array(z.string().min(1).max(1024)).max(128) });

const githubSetup = setupSchema.omit({ destination: true }).extend({ repository: githubRepository, branch });
const snapshotPreview = z.object({
  id, destination, includedPaths: z.array(z.string()), exclusions: z.array(z.string()),
  changes: z.object({ baseline: z.string(), added: z.array(z.string()), modified: z.array(z.string()), retained: z.number() }).optional(),
});

export const vaultList = z.object({
  vaults: z.array(z.object({ id: z.string(), root: z.string(), name: z.string() })).max(2000),
  incomplete: z.boolean(),
});
export const directoryGrant = z.object({
  directory: z.string().startsWith('/'),
  rootDev: z.string().regex(/^\d{1,20}$/),
  rootIno: z.string().regex(/^\d{1,20}$/),
});
export const summarySchema = z.object({
  id,
  label: z.string(),
  destination,
  paused: z.boolean(),
  state: z.enum(['starting', 'delivered', 'pending', 'conflict', 'source_unavailable', 'failed']),
  localCommit: z.string().nullable(),
  lastPushed: z.string().nullable(),
});
export const rpcContract = {
  status: { input: z.null(), output: z.array(summarySchema) },
  vaults: { input: z.null(), output: vaultList },
  createKey: { input: setupSchema, output: z.object({ id, publicKey: z.string() }) },
  prepareGitHub: { input: githubSetup, output: z.object({ id, login: z.string(), preview: snapshotPreview }) },
  preview: {
    input: z.object({ id }),
    output: snapshotPreview,
  },
  enable: { input: z.object({ id, previewId: id }), output: summarySchema },
  pause: { input: z.object({ id, paused: z.boolean() }), output: summarySchema },
  run: { input: z.object({ id }), output: summarySchema },
} as const;
