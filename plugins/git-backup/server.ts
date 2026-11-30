import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import { z } from 'zod';
import { BackupSources } from './adapters/backup-sources.js';
import { GitCheckout, GitCheckoutError } from './adapters/git-checkout.js';
import { GitHub, GitHubAccessError, type GitHubAccess } from './adapters/github.js';
import { createIdentity } from './adapters/git-identity.js';
import { LocalFolderError } from './adapters/local-folder.js';
import { SourceManifestFile } from './adapters/source-manifest-file.js';
import { BackupRun, SourceBindingChanged } from './core/backup-run.js';
import type { BackupPlan } from './core/ports.js';
import { QuietWindow } from './core/quiet-window.js';
import { BackupSetup, BackupSetupError } from './core/setup.js';
import { directoryGrant, rpcContract, summarySchema, vaultList } from './contract.js';

type Summary = z.infer<typeof summarySchema>;
type Job = { plan: BackupPlan; summary: Summary; github?: GitHubAccess };
type Draft = { job: Job; setup: BackupSetup; expires: number };
const keyPrefix = 'job:';
const retryMs = 60_000;

function failure(error: unknown): { code: string; message: string } {
  if (error instanceof LocalFolderError && error.code === 'snapshot_too_large') {
    return { code: error.code, message: 'This source exceeds the backup capture limit. Review the exclusion rules.' };
  }
  if (error instanceof LocalFolderError || error instanceof SourceBindingChanged) {
    return { code: 'source_unavailable', message: 'Check that the selected source folder is available and readable.' };
  }
  if (error instanceof BackupSetupError) {
    const messages = {
      review_required: 'Review the snapshot before enabling backup.',
      source_changed: 'The source changed after review. Preview the snapshot again.',
      destination_changed: 'The destination branch changed after review. Preview the snapshot again.',
    };
    return { code: error.code, message: messages[error.code] };
  }
  if (error instanceof GitHubAccessError) {
    const messages = {
      github_login: 'Sign in with GitHub CLI on the BB server.',
      github_repository: 'GitHub could not find that repository with the BB server’s login. Check its name and access.',
      github_private: 'Choose a private GitHub repository.',
      github_write_access: 'The GitHub CLI login needs write access to an active repository.',
      github_changed: 'This GitHub repository changed. Confirm the destination before setting up a replacement backup.',
    };
    return { code: error.code, message: messages[error.code] };
  }
  if (error instanceof GitCheckoutError) return { code: error.reason, message: 'Check the destination branch and Git authentication.' };
  return { code: 'unavailable', message: 'Git Backup could not complete the operation. Check the plugin status and try again.' };
}

export default async function plugin(bb: BbPluginApi) {
  const root = join(dirname(bb.storage.database().name), 'jobs');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const kv = bb.storage.kv;
  const jobs = new Map<string, Job>();
  const drafts = new Map<string, Draft>();
  const active = new Map<string, Promise<void>>();
  const requests = new Set<Promise<unknown>>();
  const watchers = new Map<string, FSWatcher>();
  const schedules = new Map<string, QuietWindow>();
  const nextDelivery = new Map<string, number>();
  let stopping = false;

  const github = new GitHub();
  const parts = (id: string, access?: GitHubAccess) => {
    const directory = join(root, id);
    return {
      directory, key: join(directory, 'ssh'),
      checkout: new GitCheckout(join(directory, 'checkout'), access ? { verify: remote => github.verify(access, remote) } : join(directory, 'ssh')),
      manifest: new SourceManifestFile(join(directory, 'source-manifest.json')),
    };
  };
  const sources = new BackupSources({
    async resolve(input) {
      return bb.sdk.plugins.callRpc({ pluginId: 'obsidian', method: 'backupVaultDirectory', input, outputSchema: directoryGrant });
    },
  });
  const vaults = async () => {
    try {
      return await bb.sdk.plugins.callRpc({ pluginId: 'obsidian', method: 'vaultLocations', input: null, outputSchema: vaultList });
    } catch {
      return { vaults: [], incomplete: true };
    }
  };
  const store = (job: Job) => kv.set(keyPrefix + job.summary.id, job);
  const existing = (id: string) => {
    const job = jobs.get(id);
    if (!job) throw new Error('Backup job is unavailable.');
    return job;
  };
  const schedule = (job: Job) => {
    const id = job.summary.id;
    let window = schedules.get(id);
    if (!window) {
      window = new QuietWindow({ now: () => performance.now() }, () => work(job, true));
      window.start();
      schedules.set(id, window);
    }
    return window;
  };

  const watchSource = async (job: Job, window: QuietWindow) => {
    const { id } = job.summary;
    if (watchers.has(id) || job.summary.paused || stopping) return;
    try {
      const directory = await sources.directory(job.plan.source);
      if (job.summary.paused || stopping) return;
      const watcher = watch(directory, { recursive: true, persistent: false }, (_, file) => {
        if (job.summary.paused) return;
        if (file && file.split('/').some(part => part.toLowerCase() === '.git')) return;
        if (file && job.plan.exclusions.some(pattern => posix.matchesGlob(file, pattern) || file.startsWith(pattern + '/'))) return;
        window.changed();
      });
      watcher.on('error', () => {
        watcher.close();
        watchers.delete(id);
        bb.log.warn('Git Backup watcher unavailable; periodic capture remains scheduled');
      });
      watchers.set(id, watcher);
    } catch {
      // A capture reports source availability. Periodic captures can rearm the watcher.
    }
  };

  const work = async (job: Job, capture: boolean): Promise<void> => {
    const { id } = job.summary;
    if (job.summary.paused || stopping) return;
    if (active.has(id)) return active.get(id);
    const task = (async () => {
      const { checkout, manifest } = parts(id, job.github);
      const backup = new BackupRun(job.plan, sources, checkout, manifest);
      let changed = false;
      try {
        if (!await manifest.load()) throw new Error('incomplete_setup');
        if (capture) {
          await backup.capture();
          await watchSource(job, schedule(job));
        }
        const due = (nextDelivery.get(id) ?? 0) <= performance.now();
        if (due) nextDelivery.set(id, performance.now() + retryMs);
        const status = due ? await backup.retryDelivery() : await backup.deliveryStatus();
        changed = job.summary.state !== status.state || job.summary.localCommit !== status.commit;
        job.summary.localCommit = status.commit;
        job.summary.state = status.state;
        if (status.state === 'delivered' && (changed || !job.summary.lastPushed)) {
          job.summary.lastPushed = new Date().toISOString();
          changed = true;
        }
        if (changed && status.state === 'pending') bb.log.warn('Git Backup delivery pending');
        if (changed && status.state === 'conflict') bb.log.warn('Git Backup reconciliation conflict');
      } catch (error) {
        const problem = failure(error);
        const state = problem.code === 'source_unavailable' ? 'source_unavailable' : 'failed';
        changed = job.summary.state !== state;
        if (changed) bb.log.warn('Git Backup capture ' + problem.code);
        job.summary.state = state;
      }
      if (changed) await store(job);
    })();
    active.set(id, task);
    try { await task; }
    finally { active.delete(id); }
  };

  for (const key of await kv.list(keyPrefix)) {
    const job = await kv.get<Job>(key);
    if (job && summarySchema.safeParse(job.summary).success && key === keyPrefix + job.summary.id) jobs.set(job.summary.id, job);
  }

  const guarded = <A extends unknown[], T>(stage: string, fn: (...args: A) => Promise<T>) =>
    async (...args: A): Promise<T> => {
      if (stopping) throw new Error('Git Backup is stopping. Try again after reload.');
      const request = fn(...args);
      requests.add(request);
      try { return await request; }
      catch (error) {
        const problem = failure(error);
        bb.log.warn('Git Backup ' + stage + ' ' + problem.code);
        throw new Error(problem.message);
      } finally { requests.delete(request); }
    };

  const previewOutput = async (draft: Draft) => {
    const preview = await draft.setup.review(draft.job.plan);
    const { changes } = preview;
    return {
      ...preview, includedPaths: [...preview.includedPaths], exclusions: [...preview.exclusions],
      changes: changes && { ...changes, added: [...changes.added], modified: [...changes.modified] },
    };
  };

  const prepare = async (plan: BackupPlan, access?: GitHubAccess) => {
    if (stopping || drafts.size >= 16) throw new Error('setup_capacity');
    const id = randomUUID(), paths = parts(id, access);
    const label = plan.source.kind === 'folder' ? basename(plan.source.path) : (await vaults()).vaults.find(v =>
      plan.source.kind === 'vault' && v.id === plan.source.vaultId && v.root === plan.source.root)?.name;
    if (!label) throw new LocalFolderError('source_unavailable');
    await mkdir(paths.directory, { mode: 0o700 });
    const summary: Summary = { id, label, destination: plan.destination, paused: false, state: 'starting', localCommit: null, lastPushed: null };
    const draft: Draft = {
      job: { plan, summary, ...(access ? { github: access } : {}) },
      setup: new BackupSetup(sources, paths.checkout, paths.manifest),
      expires: performance.now() + 30 * 60_000,
    };
    drafts.set(id, draft);
    return { id, paths, draft };
  };

  const handlers = {
    status: async () => Array.from(jobs.values(), job => job.summary),
    vaults,
    createKey: guarded('key_setup', async (plan: z.infer<typeof rpcContract.createKey.input>) => {
      const { id, paths } = await prepare(plan);
      try { return { id, publicKey: await createIdentity(paths.key) }; }
      catch (error) {
        drafts.delete(id);
        await rm(paths.directory, { recursive: true, force: true });
        throw error;
      }
    }),
    prepareGitHub: guarded('github_setup', async ({ repository, branch, source, exclusions }: z.infer<typeof rpcContract.prepareGitHub.input>) => {
      const { login, ...access } = await github.connect(repository);
      const { id, paths, draft } = await prepare({ source, exclusions, destination: { branch, remote: github.remote(access) } }, access);
      try { return { id, login, preview: await previewOutput(draft) }; }
      catch (error) {
        drafts.delete(id);
        await rm(paths.directory, { recursive: true, force: true });
        throw error;
      }
    }),
    preview: guarded('preview', async ({ id }: { id: string }) => {
      const draft = drafts.get(id);
      if (!draft || draft.expires <= performance.now()) throw new BackupSetupError('review_required');
      return previewOutput(draft);
    }),
    enable: guarded('enable', async ({ id, previewId }: { id: string; previewId: string }) => {
      const draft = drafts.get(id);
      if (!draft || draft.expires <= performance.now()) throw new BackupSetupError('review_required');
      drafts.delete(id);
      const job = draft.job;
      await store(job);
      try {
        const commit = await draft.setup.enable(previewId);
        Object.assign(job.summary, { localCommit: commit, state: 'delivered', lastPushed: new Date().toISOString() });
      } catch (error) {
        const { checkout, manifest } = parts(id, job.github);
        if (!await manifest.load()) {
          await kv.delete(keyPrefix + id);
          drafts.set(id, draft);
          throw error;
        }
        Object.assign(job.summary, { localCommit: await checkout.localHead(), state: 'pending' });
        bb.log.warn('Git Backup first snapshot delivery pending');
      }
      jobs.set(id, job);
      await store(job);
      schedule(job);
      return job.summary;
    }),
    pause: guarded('pause', async ({ id, paused }: { id: string; paused: boolean }) => {
      const job = existing(id);
      job.summary.paused = paused;
      await store(job);
      if (paused) {
        watchers.get(id)?.close();
        watchers.delete(id);
        schedules.delete(id);
        await active.get(id);
      }
      return job.summary;
    }),
    run: guarded('run', async ({ id }: { id: string }) => {
      const job = existing(id);
      await active.get(id);
      nextDelivery.delete(id);
      await work(job, true);
      return job.summary;
    }),
  };
  bb.rpc.register(rpcContract, handlers);
  for (const name of ['status', 'vaults', 'createKey', 'prepareGitHub', 'preview', 'enable', 'pause', 'run'] as const) {
    const action = handlers[name] as (input: unknown) => Promise<unknown>;
    const inputSchema = rpcContract[name].input;
    const parameters = inputSchema instanceof z.ZodObject ? inputSchema : z.object({}).strict();
    bb.agents.registerTool({
      name: name === 'prepareGitHub' ? 'git_backup_prepare_github' : 'git_backup_' + name.replace(/[A-Z]/g, letter => '_' + letter.toLowerCase()),
      description: {
        status: 'List the Git Backup jobs and their local and remote status.',
        vaults: 'List Obsidian vaults selectable as backup sources.',
        prepareGitHub: 'Verify a private GitHub repository with the BB host login and preview the exact files before enabling backup.',
        createKey: 'Prepare a backup destination and create a repository-scoped SSH public key.',
        preview: 'Preview the exact files and Git destination before enabling a backup.',
        enable: 'Enable and push a reviewed backup after explicit user approval for that preview.',
        pause: 'Pause or resume one Git Backup job at the user’s request.',
        run: 'Run one enabled backup now at the user’s request.',
      }[name],
      parameters,
      execute: async input => ({ content: [{ type: 'text' as const, text: JSON.stringify(await action(input)) }] }),
    });
  }
  bb.agents.registerTool({
    name: 'git_backup_browse_folders',
    description: 'List subdirectories on the BB server for local folder selection.',
    parameters: z.object({ path: z.string().startsWith('/').max(4096).optional() }).strict(),
    execute: guarded('browse', async ({ path }: { path?: string }) => {
      const { primaryHostId } = await bb.sdk.system.config();
      if (!primaryHostId) throw new LocalFolderError('source_unavailable');
      const listing = await bb.sdk.hosts.directory({ hostId: primaryHostId, ...(path ? { path } : {}) });
      const directories = listing.entries.filter(entry => entry.kind === 'directory');
      return { content: [{ type: 'text' as const, text: JSON.stringify({
        directory: listing.directory, parent: listing.parent, entries: directories.slice(0, 200),
        incomplete: directories.length > 200,
      }) }] };
    }),
  });
  bb.background.service('capture', {
    async start(signal) {
      // Detect a missing Git executable before starting work.
      await new Promise<void>((resolve, reject) => execFile('git', ['--version'], { timeout: 5000 },
        error => error ? reject(new Error('Install Git on the BB server.')) : resolve()));
      while (!signal.aborted && !stopping) {
        for (const [id, draft] of drafts) if (draft.expires < performance.now()) {
          drafts.delete(id);
          await rm(parts(id).directory, { recursive: true, force: true });
        }
        for (const job of jobs.values()) {
          if (job.summary.paused || active.has(job.summary.id)) continue;
          const window = schedule(job);
          const due = window.nextDueAt;
          if (due !== undefined && due <= performance.now()) void window.runDue().catch(() => bb.log.warn('Git Backup worker capture failed'));
          else if (job.summary.state === 'pending' && (nextDelivery.get(job.summary.id) ?? 0) <= performance.now()) {
            void work(job, false).catch(() => bb.log.warn('Git Backup worker delivery failed'));
          }
        }
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, 1000);
          signal.addEventListener('abort', done, { once: true });
        });
      }
    },
  });
  bb.onDispose(async () => {
    stopping = true;
    for (const watcher of watchers.values()) watcher.close();
    await Promise.allSettled([...active.values(), ...requests]);
  });
}
