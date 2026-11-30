import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { GitHubAccessError } from './github.js';
import { fileFingerprint } from '../core/backup-run.js';
import { conflictFilename, readConflict, writeConflict } from './conflict-evidence.js';
import type { BackupConflict, BackupRepositoryPort, ExistingBranchChanges, GitDestination, OngoingBackupRepositoryPort, Reconciliation, SnapshotFile, SourceDelta, SourceSnapshot } from '../core/ports.js';

const execute = promisify(execFile);
type Authentication = string | { verify(remote: string): Promise<void> };
const fetchedRef = 'refs/git-backup/upstream';
const conflictRefs = 'refs/git-backup/conflict';
const maxCaptureBytes = 128 * 1024 * 1024;

type TreeEntry = { mode: string; oid: string; path: string };

function parseTree(stdout: string): TreeEntry[] {
  return stdout.split('\0').filter(Boolean).map(row => {
    const separator = row.indexOf('\t');
    const match = /^(\d{6}) (?:blob|tree|commit) ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(row.slice(0, separator));
    if (!match || separator === -1) throw new GitCheckoutError('snapshot', 'git_failed');
    return { mode: match[1], oid: match[2], path: row.slice(separator + 1) };
  });
}

export class GitCheckoutError extends Error {
  constructor(
    readonly operation: 'inspect' | 'initialize' | 'snapshot' | 'reconcile' | 'push',
    readonly reason: 'git_failed' | 'invalid_branch' | 'overlapping_source' | 'checkout_unavailable' | 'checkout_changed',
  ) {
    super(`${operation}: ${reason}`);
  }
}

function contains(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === '' || (suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix));
}

function hasCode(error: unknown, code: string | number): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code);
}

function backupPath(path: string): string[] {
  const segments = path.split('/');
  if (segments.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git' || part.includes('\0'))) {
    throw new GitCheckoutError('snapshot', 'checkout_changed');
  }
  return segments;
}

async function inspectPath(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
    return undefined;
  }
}

async function checkoutPath(root: string, path: string, createParents: boolean): Promise<string | undefined> {
  const segments = backupPath(path);
  let directory = root;
  for (const name of segments.slice(0, -1)) {
    directory = join(directory, name);
    const entry = await inspectPath(directory);
    if (entry && !entry.isDirectory()) throw new GitCheckoutError('snapshot', 'checkout_changed');
    if (!entry && !createParents) return undefined;
    if (!entry) await mkdir(directory, { mode: 0o700 });
  }
  const leaf = join(directory, segments.at(-1)!);
  const entry = await inspectPath(leaf);
  if (entry && !entry.isFile()) throw new GitCheckoutError('snapshot', 'checkout_changed');
  return entry || createParents ? leaf : undefined;
}

async function writeSnapshotFile(path: string, bytes: Uint8Array, mode: number): Promise<void> {
  const temporary = join(dirname(path), `.git-backup-${randomUUID()}.tmp`);
  await writeFile(temporary, bytes, { flag: 'wx', mode });
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

async function pruneEmptyParents(root: string, path: string): Promise<void> {
  for (let directory = dirname(path); directory !== root; directory = dirname(directory)) {
    try {
      await rmdir(directory);
    } catch (error) {
      if (hasCode(error, 'ENOTEMPTY') || hasCode(error, 'EEXIST')) return;
      throw error;
    }
  }
}

function gitEnvironment(identity?: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return {
    ...inherited,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    ...(identity ? {
      GIT_ALLOW_PROTOCOL: 'ssh',
      GIT_SSH_COMMAND: "ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -i '" + identity.replaceAll("'", "'\\''") + "'",
    } : {}),
  };
}

export class GitCheckout implements BackupRepositoryPort, OngoingBackupRepositoryPort {
  constructor(private readonly directory: string, private readonly authentication?: Authentication) {}

  private args(directory: string, ...args: string[]): string[] {
    return [
      '-C', directory, '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false',
      '-c', 'core.filemode=true', '-c', 'user.name=Git Backup', '-c', 'user.email=git-backup@localhost',
      ...(typeof this.authentication === 'object' ? [
        '-c', 'credential.helper=', '-c', 'credential.https://github.com.helper=!gh auth git-credential',
        '-c', 'http.followRedirects=false',
      ] : []),
      ...args,
    ];
  }

  private environment(): NodeJS.ProcessEnv {
    if (typeof this.authentication === 'object') {
      return { ...gitEnvironment(), GIT_ALLOW_PROTOCOL: 'https', GH_PROMPT_DISABLED: '1', GH_DEBUG: '' };
    }
    return gitEnvironment(this.authentication);
  }

  private verifyRemote(remote: string): Promise<void> | undefined {
    if (typeof this.authentication === 'object') return this.authentication.verify(remote);
  }

  private run(directory: string, ...args: string[]): Promise<{ stdout: string }> {
    return execute('git', this.args(directory, ...args), { env: this.environment(), timeout: 30_000, maxBuffer: 1024 * 1024 });
  }

  async conflictStatus(): Promise<BackupConflict | undefined> {
    return readConflict(join(this.directory, '.git', conflictFilename));
  }

  private async holdConflict(
    directory: string, reason: BackupConflict['reason'], commit: string, remoteCommit: string | null, delta?: SourceDelta,
  ): Promise<BackupConflict> {
    await this.run(directory, 'update-ref', `${conflictRefs}/local`, commit);
    if (remoteCommit !== null) await this.run(directory, 'update-ref', `${conflictRefs}/upstream`, remoteCommit);
    const conflict: BackupConflict = { state: 'conflict', reason, commit, remoteCommit };
    await writeConflict(join(directory, '.git', conflictFilename), conflict, delta?.upserts ?? [], delta?.removals ?? []);
    return conflict;
  }

  private async treeEntries(directory: string, commit: string, path: string, recursive = false): Promise<TreeEntry[]> {
    const { stdout } = await this.run(directory, 'ls-tree', '-z', '--full-tree', ...(recursive ? ['-r'] : []),
      commit, '--', `:(top,literal)${path}`);
    return parseTree(stdout);
  }

  private async blobFingerprint(directory: string, entry: TreeEntry): Promise<string> {
    if (!['100644', '100755'].includes(entry.mode)) return 'non-file';
    const { stdout: size } = await this.run(directory, 'cat-file', '-s', entry.oid);
    if (Number(size) > maxCaptureBytes) return 'oversized';
    const { stdout: bytes } = await execute('git', this.args(directory, 'cat-file', 'blob', entry.oid), {
      env: this.environment(), encoding: 'buffer', timeout: 30_000, maxBuffer: maxCaptureBytes,
    });
    return fileFingerprint({ path: entry.path, bytes, executable: entry.mode === '100755' });
  }

  private async overlaps(directory: string, commit: string, delta: SourceDelta): Promise<boolean> {
    const removals = new Set(delta.removals);
    const entries = new Map<string, Promise<TreeEntry | undefined>>();
    const lookup = (path: string) => {
      const loading = entries.get(path) ?? this.treeEntries(directory, commit, path)
        .then(rows => rows.find(entry => entry.path === path));
      entries.set(path, loading);
      return loading;
    };
    const changes = [
      ...delta.removals.map(path => ({ path, incoming: undefined })),
      ...delta.upserts.map(file => ({ path: file.path, incoming: fileFingerprint(file) })),
    ];
    for (const { path, incoming } of changes) {
      const segments = backupPath(path);
      for (let index = 1; index < segments.length; index++) {
        const ancestorPath = segments.slice(0, index).join('/');
        const ancestor = await lookup(ancestorPath);
        if (ancestor && ancestor.mode !== '040000' && !removals.has(ancestorPath)) return true;
      }
      const current = await lookup(path);
      if (current?.mode === '040000' && incoming !== undefined && !delta.previousFingerprints.has(path)) {
        // A source folder may legitimately become a file if every existing
        // descendant was captured before and is deleted by this same delta.
        const descendants = await this.treeEntries(directory, commit, path, true);
        if (descendants.every(entry => removals.has(entry.path))) continue;
      }
      const fingerprint = current && await this.blobFingerprint(directory, current);
      if (fingerprint !== delta.previousFingerprints.get(path) && fingerprint !== incoming) return true;
    }
    return false;
  }

  async remoteHead(destination: GitDestination): Promise<string | null> {
    await this.verifyRemote(destination.remote);
    const base = dirname(this.directory);
    const ref = `refs/heads/${destination.branch}`;
    try {
      await this.run(base, 'check-ref-format', ref);
    } catch {
      throw new GitCheckoutError('inspect', 'invalid_branch');
    }

    try {
      const { stdout } = await this.run(base, 'ls-remote', '--exit-code', '--refs', '--', destination.remote, ref);
      const [oid, returnedRef] = stdout.trimEnd().split('\t');
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) || returnedRef !== ref) {
        throw new GitCheckoutError('inspect', 'git_failed');
      }
      return oid;
    } catch (error) {
      if (hasCode(error, 2)) return null;
      throw new GitCheckoutError('inspect', 'git_failed');
    }
  }

  async reconcile(destination: GitDestination): Promise<Reconciliation> {
    const held = await this.conflictStatus();
    if (held) return held;
    const commit = await this.localHead();
    let remoteCommit;
    try {
      remoteCommit = await this.remoteHead(destination);
    } catch (error) {
      if (error instanceof GitHubAccessError || (error instanceof GitCheckoutError && error.reason === 'git_failed')) {
        return { state: 'unavailable', commit };
      }
      throw error;
    }
    if (remoteCommit === null || remoteCommit === commit) return { state: 'ready', commit, remoteCommit };

    const directory = await realpath(this.directory);
    const ref = `refs/heads/${destination.branch}`;
    try {
      const branch = await this.run(directory, 'symbolic-ref', '--quiet', 'HEAD');
      const status = await this.run(directory, 'status', '--porcelain=v1', '--untracked-files=all', '--ignored');
      if (branch.stdout.trimEnd() !== ref || status.stdout !== '') {
        throw new GitCheckoutError('reconcile', 'checkout_changed');
      }

      try {
        await this.run(directory, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
          '--', destination.remote, `+${ref}:${fetchedRef}`);
      } catch {
        return { state: 'unavailable', commit };
      }
      // Fetch can observe a later branch tip than ls-remote.
      remoteCommit = (await this.run(directory, 'rev-parse', '--verify', `${fetchedRef}^{commit}`)).stdout.trim();

      try {
        await this.run(directory, 'merge-base', commit, remoteCommit);
      } catch (error) {
        if (!hasCode(error, 1)) throw error;
        return this.holdConflict(directory, 'remote_history', commit, remoteCommit);
      }

      try {
        await this.run(directory, 'rebase', '--no-autostash', '--no-update-refs', '--no-fork-point', remoteCommit);
      } catch (error) {
        const unmerged = await this.run(directory, 'ls-files', '--unmerged', '-z');
        if (!unmerged.stdout) throw error;
        await this.run(directory, 'rebase', '--abort');
        return this.holdConflict(directory, 'remote_history', commit, remoteCommit);
      }
      return { state: 'ready', commit: await this.localHead(), remoteCommit };
    } catch (error) {
      if (error instanceof GitCheckoutError) throw error;
      throw new GitCheckoutError('reconcile', 'git_failed');
    }
  }

  private async fetchBaseline(directory: string, destination: GitDestination, baseline: string): Promise<void> {
    await this.verifyRemote(destination.remote);
    await this.run(directory, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      '--', destination.remote, `refs/heads/${destination.branch}:${fetchedRef}`);
    const actual = (await this.run(directory, 'rev-parse', '--verify', `${fetchedRef}^{commit}`)).stdout.trim();
    if (actual !== baseline) throw new GitCheckoutError('inspect', 'checkout_changed');
  }

  private async baselineChanges(directory: string, baseline: string, snapshot: SourceSnapshot): Promise<ExistingBranchChanges> {
    const { stdout } = await this.run(directory, 'ls-tree', '-rzt', '--full-tree', baseline);
    const entries = new Map(parseTree(stdout).map(entry => [entry.path, entry]));
    const added: string[] = [], modified: string[] = [];
    const sourcePaths = new Set(snapshot.files.map(file => file.path));
    for (const file of snapshot.files) {
      const segments = backupPath(file.path);
      for (let end = 1; end < segments.length; end++) {
        const parent = entries.get(segments.slice(0, end).join('/'));
        if (parent && parent.mode !== '040000') throw new GitCheckoutError('inspect', 'checkout_changed');
      }
      const previous = entries.get(file.path);
      if (!previous) { added.push(file.path); continue; }
      if (previous.mode !== '100644' && previous.mode !== '100755') throw new GitCheckoutError('inspect', 'checkout_changed');
      const mode = file.executable ? '100755' : '100644';
      const blob = createHash(baseline.length === 64 ? 'sha256' : 'sha1')
        .update('blob ' + file.bytes.length + '\0').update(file.bytes).digest('hex');
      if (previous.oid !== blob || previous.mode !== mode) modified.push(file.path);
    }
    const retained = Array.from(entries.values()).filter(entry => entry.mode !== '040000' && !sourcePaths.has(entry.path)).length;
    return { added, modified, retained };
  }

  async compareBaseline(destination: GitDestination, baseline: string, snapshot: SourceSnapshot): Promise<ExistingBranchChanges> {
    const directory = await mkdtemp(join(dirname(this.directory), 'baseline-'));
    try {
      await this.run(directory, 'init', '--bare', '--template=', baseline.length === 64 ? '--object-format=sha256' : '--object-format=sha1');
      await this.fetchBaseline(directory, destination, baseline);
      return await this.baselineChanges(directory, baseline, snapshot);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async firstSnapshot(destination: GitDestination, snapshot: SourceSnapshot, baseline: string | null = null): Promise<string> {
    let directory: string;
    try {
      directory = join(await realpath(dirname(this.directory)), basename(this.directory));
      if (contains(snapshot.directory, directory) || contains(directory, snapshot.directory)) {
        throw new GitCheckoutError('initialize', 'overlapping_source');
      }
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (error instanceof GitCheckoutError) throw error;
      throw new GitCheckoutError('initialize', 'checkout_unavailable');
    }

    try {
      await this.run(directory, 'init', '--template=', '--initial-branch', destination.branch,
        ...(baseline?.length === 64 ? ['--object-format=sha256'] : []));
      const info = join(directory, '.git', 'info');
      await mkdir(info, { recursive: true });
      await writeFile(join(info, 'attributes'), '* -text -eol -filter -working-tree-encoding -ident\n');
      let files: readonly SnapshotFile[] = snapshot.files;
      if (baseline !== null) {
        await this.fetchBaseline(directory, destination, baseline);
        const changes = await this.baselineChanges(directory, baseline, snapshot);
        await this.run(directory, 'checkout', '--no-recurse-submodules', '-B', destination.branch, baseline);
        const changed = new Set([...changes.added, ...changes.modified]);
        if (changed.size === 0) return baseline;
        files = files.filter(file => changed.has(file.path));
      }
      for (const file of files) {
        const path = (await checkoutPath(directory, file.path, true))!;
        await writeSnapshotFile(path, file.bytes, file.executable ? 0o700 : 0o600);
      }
      await this.run(directory, 'add', '--force', '--all', '--', '.');
      await this.run(directory, 'commit', '--allow-empty', '--no-gpg-sign', '-m', 'Back up folder');
      const { stdout } = await this.run(directory, 'rev-parse', 'HEAD');
      return stdout.trim();
    } catch {
      throw new GitCheckoutError('snapshot', 'git_failed');
    }
  }

  async captureDelta(delta: SourceDelta, upstream: Exclude<Reconciliation, BackupConflict>): Promise<string | null | BackupConflict> {
    const held = await this.conflictStatus();
    if (held) return held;
    try {
      const directory = await realpath(this.directory);
      if (contains(delta.directory, directory) || contains(directory, delta.directory)) {
        throw new GitCheckoutError('snapshot', 'overlapping_source');
      }

      const top = await this.run(directory, 'rev-parse', '--show-toplevel');
      const status = await this.run(directory, 'status', '--porcelain=v1', '--untracked-files=all', '--ignored');
      if (top.stdout.trimEnd() !== directory || status.stdout !== '') {
        throw new GitCheckoutError('snapshot', 'checkout_changed');
      }
      if (await this.localHead() !== upstream.commit) throw new GitCheckoutError('snapshot', 'checkout_changed');
      if (await this.overlaps(directory, upstream.commit, delta)) {
        const remote = upstream.state === 'ready' ? upstream.remoteCommit : null;
        return this.holdConflict(directory, 'source_overlap', upstream.commit, remote, delta);
      }
      for (const removal of delta.removals) {
        const path = await checkoutPath(directory, removal, false);
        if (path) {
          await unlink(path);
          await pruneEmptyParents(directory, path);
        }
      }
      for (const file of delta.upserts) {
        const path = (await checkoutPath(directory, file.path, true))!;
        await writeSnapshotFile(path, file.bytes, file.executable ? 0o700 : 0o600);
      }
      await this.run(directory, 'add', '--force', '--all', '--', '.');
      try {
        await this.run(directory, 'diff', '--cached', '--quiet', '--exit-code');
        return null;
      } catch (error) {
        if (!hasCode(error, 1)) throw error;
      }
      await this.run(directory, 'commit', '--no-gpg-sign', '-m', 'Back up folder');
      const { stdout } = await this.run(directory, 'rev-parse', 'HEAD');
      return stdout.trim();
    } catch (error) {
      if (error instanceof GitCheckoutError) throw error;
      throw new GitCheckoutError('snapshot', 'git_failed');
    }
  }

  async localHead(): Promise<string> {
    try {
      const directory = await realpath(this.directory);
      const top = await this.run(directory, 'rev-parse', '--show-toplevel');
      if (top.stdout.trimEnd() !== directory) throw new GitCheckoutError('inspect', 'checkout_changed');
      const { stdout } = await this.run(directory, 'rev-parse', '--verify', 'HEAD^{commit}');
      return stdout.trim();
    } catch (error) {
      if (error instanceof GitCheckoutError) throw error;
      throw new GitCheckoutError('inspect', 'checkout_unavailable');
    }
  }

  async push(destination: GitDestination, commit?: string): Promise<void> {
    await this.verifyRemote(destination.remote);
    try {
      if (await this.conflictStatus()) throw new GitCheckoutError('push', 'checkout_changed');
      if (commit && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw new GitCheckoutError('push', 'git_failed');
      await this.run(this.directory, 'push', '--porcelain', '--', destination.remote, `${commit ?? 'HEAD'}:refs/heads/${destination.branch}`);
    } catch {
      throw new GitCheckoutError('push', 'git_failed');
    }
  }
}
