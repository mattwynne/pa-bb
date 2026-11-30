import { constants } from 'node:fs';
import { mkdir, open, readdir } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FILE_LIMITS, FileError, FileStore, validateFilePath } from './file-store.ts';
import type { CommandRunner } from './rclone-process.ts';

type Target = { mirrorId: string; revision: number; path: string };
const uuid = z.string().uuid();
const archiveSchema = z.object({ mirrorId: z.string(), path: z.string(), duplicatePath: z.string(),
  hash: z.string().regex(/^[0-9a-f]{64}$/), bytes: z.base64() }).strict();
const cloudListing = z.array(z.object({ Name: z.string(), IsDir: z.boolean(), Size: z.number(), ModTime: z.string() })).max(FILE_LIMITS.entries);
type CloudEntry = z.infer<typeof cloudListing>[number];
const blocked = <T extends 'cloud_evidence_unavailable' | 'cloud_versions_changed' | 'baseline_required' | 'sync_unavailable'>(dependency: T) =>
  ({ status: 'blocked' as const, dependency });

function copyPattern(name: string) {
  return new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.(?:icloud|bb)-conflict[1-9][0-9]*$', 'i');
}

function timestampParts(value: string) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:?\d\d)$/.exec(value);
  if (!match) return null;
  const second = Date.parse(match[1]! + match[3]!.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(second) ? { second, nanos: Number((match[2] ?? '').padEnd(9, '0')) } : null;
}

async function boundedText(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new FileError('capacity');
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== info.size) throw new FileError('uncertain');
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await file.close(); }
}

// Read existing listings under the native turn. A remote-only addition is
// otherwise copied back by bisync instead of treating local absence as a delete.
async function baselineContains(directory: string, side: 1 | 2, path: string, size: number, modified: number | string) {
  const suffix = `.path${side}.lst`;
  const names = (await readdir(directory)).filter(name => name.endsWith(suffix));
  if (names.length !== 1) return false;
  const ending = ' ' + JSON.stringify(path);
  const records = (await boundedText(join(directory, names[0]!), 32 * 1024 * 1024)).split('\n')
    .filter(line => line.endsWith(ending));
  if (records.length !== 1 || !records[0]!.startsWith('- ')) return false;
  const [, bytes, , , timestamp] = records[0]!.slice(0, -ending.length).trim().split(/\s+/);
  const recorded = timestampParts(timestamp ?? '');
  if (Number(bytes) !== size || !recorded) return false;
  if (typeof modified === 'number') return recorded.second + Math.floor(recorded.nanos / 1e6) === modified;
  const current = timestampParts(modified);
  return !!current && recorded.second === current.second && recorded.nanos === current.nanos;
}

export class OrphanedCopies {
  private tokens = new Map<string, { root: string; target: Target; version: string; expires: number }>();
  private directory: string;

  constructor(root: string, private files: FileStore, private run: CommandRunner, private now = Date.now) {
    this.directory = join(root, 'orphaned-conflict-recovery');
  }

  private async observe(root: string, path: string) {
    if (!validateFilePath(path).endsWith('.md')) throw new FileError('invalid_path');
    const copies = await this.files.conflictCopies(root, path, true);
    const copy = copies[0];
    if (copies.length !== 1 || copy?.side !== 'bb') return null;
    const canonical = await this.files.observe(root, path);
    if (!canonical || !canonical.bytes.equals(copy.observation.bytes)) return null;
    try {
      // Match the existing note reader's UTF-8 and NUL restrictions.
      if (new TextDecoder('utf-8', { fatal: true }).decode(canonical.bytes).includes('\0')) return null;
    } catch { return null; }
    const duplicatePath = `${path}.bb-conflict${copy.number}`;
    const stamp = ({ hash, info }: typeof canonical) => [hash, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs];
    return { canonical, duplicatePath, copy, version: JSON.stringify([duplicatePath, stamp(canonical), stamp(copy.observation)]) };
  }

  async inspect(root: string, target: Target, check: () => void) {
    const seen = await this.observe(root, target.path);
    check();
    if (!seen) return null;
    if (this.tokens.size >= 128) this.tokens.delete(this.tokens.keys().next().value!);
    const token = randomUUID();
    const expires = this.now() + 5 * 60_000;
    this.tokens.set(token, { root, target, version: seen.version, expires });
    return { token, duplicatePath: seen.duplicatePath, hash: seen.canonical.hash, bytes: seen.canonical.info.size,
      expiresAt: new Date(expires).toISOString() };
  }

  private async cloudCopies(remote: string, path: string) {
    const folder = posix.dirname(path);
    const name = posix.basename(path);
    const raw = await this.run(['lsjson', folder === '.' ? remote : remote + '/' + folder, '--no-mimetype'], true);
    return cloudListing.parse(JSON.parse(raw)).filter(item => copyPattern(name).test(item.Name));
  }

  private async cloudCopyMatches(remote: string, duplicatePath: string, expectedHash: string, size: number, copies: CloudEntry[]) {
    const copy = copies[0];
    if (copies.length !== 1 || !copy || copy.Name !== posix.basename(duplicatePath) || copy.IsDir || copy.Size !== size) return false;
    const output = await this.run(['hashsum', 'SHA-256', remote + '/' + duplicatePath, '--download', '--max-transfer', String(FILE_LIMITS.bytes + 1)], true);
    return output === `${expectedHash}  ${copy.Name}\n`;
  }

  private async archive(root: string, target: Target, token: string, duplicatePath: string, hash: string, bytes: Buffer) {
    if (root === this.directory || this.directory.startsWith(root + '/')) throw new FileError('unavailable');
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    const dir = await open(this.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const info = await dir.stat();
      if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new FileError('unavailable');
      const location = `/proc/self/fd/${dir.fd}`;
      // Retain recovery files until the operator explicitly retires them.
      if ((await readdir(location)).length >= 64) throw new FileError('capacity');
      const name = join(location, token + '.json');
      const file = await open(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await file.writeFile(JSON.stringify({ mirrorId: target.mirrorId, path: target.path, duplicatePath, hash, bytes: bytes.toString('base64') }));
        await file.sync();
      } finally { await file.close(); }
      await dir.sync();
      const parent = await open(posix.dirname(this.directory), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await parent.sync(); } finally { await parent.close(); }
    } finally { await dir.close(); }
  }

  async cleanup(root: string, target: Target, token: string, remote: string, baseline: string,
    check: () => void, diagnose: (category: string) => void) {
    const entry = this.tokens.get(token);
    if (!entry || entry.expires <= this.now() || entry.root !== root || entry.target.mirrorId !== target.mirrorId ||
      entry.target.revision !== target.revision || entry.target.path !== target.path) throw new FileError('conflict');
    const verify = async () => {
      const seen = await this.observe(root, target.path);
      check();
      if (!seen || seen.version !== entry.version || entry.expires <= this.now()) throw new FileError('conflict');
      return seen;
    };
    const seen = await verify();
    let cloud: CloudEntry | undefined;
    try {
      const copies = await this.cloudCopies(remote, target.path);
      cloud = copies[0];
      if (cloud) {
        if (!await this.cloudCopyMatches(remote, seen.duplicatePath, seen.canonical.hash, seen.canonical.info.size, copies))
          return blocked('cloud_versions_changed');
        const current = await this.cloudCopies(remote, target.path);
        if (current.length !== 1 || JSON.stringify(current[0]) !== JSON.stringify(cloud)) return blocked('cloud_versions_changed');
      }
    } catch {
      diagnose('unavailable');
      return blocked('cloud_evidence_unavailable');
    }
    if (cloud) {
      try {
        const [remoteListed, localListed] = await Promise.all([
          baselineContains(baseline, 1, seen.duplicatePath, cloud.Size, cloud.ModTime),
          baselineContains(baseline, 2, seen.duplicatePath, seen.copy.observation.info.size, Math.trunc(seen.copy.observation.info.mtimeMs)),
        ]);
        if (!remoteListed || !localListed) return blocked('baseline_required');
      } catch {
        diagnose('unavailable');
        return blocked('baseline_required');
      }
    }
    await verify();
    this.tokens.delete(token);
    await this.archive(root, target, token, seen.duplicatePath, seen.canonical.hash, seen.copy.observation.bytes);
    await this.files.removeOrphanedCopy(root, target.path, seen.copy.number, seen.copy.observation, async () => { await verify(); });
    return this.verify(root, target, token, remote, check, diagnose);
  }

  async verify(root: string, target: Target, token: string, remote: string, check: () => void, diagnose: (category: string) => void) {
    uuid.parse(token);
    let receipt: z.infer<typeof archiveSchema>;
    try { receipt = archiveSchema.parse(JSON.parse(await boundedText(join(this.directory, token + '.json'), 2 * FILE_LIMITS.bytes))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { status: 'unknown_recovery_id' as const };
      throw new FileError('uncertain');
    }
    if (receipt.mirrorId !== target.mirrorId || receipt.path !== target.path) return { status: 'unknown_recovery_id' as const };
    const details = { recoveryId: token, duplicatePath: receipt.duplicatePath, hash: receipt.hash };
    const local = async () => {
      const copies = await this.files.conflictCopies(root, target.path, true);
      const canonical = await this.files.observe(root, target.path);
      check();
      if (copies.length) return 'mirror_candidates_present' as const;
      if (!canonical || canonical.hash !== receipt.hash || !canonical.bytes.equals(Buffer.from(receipt.bytes, 'base64'))) return 'canonical_changed' as const;
      return null;
    };
    const initial = await local();
    if (initial) return { ...details, status: 'uncertain' as const, dependency: initial };
    let dependency: 'cloud_evidence_unavailable' | 'native_bisync_pending' | 'cloud_versions_changed' | null = 'cloud_evidence_unavailable';
    try {
      const cloud = await this.cloudCopies(remote, target.path);
      dependency = !cloud.length ? null : await this.cloudCopyMatches(remote, receipt.duplicatePath, receipt.hash, Buffer.from(receipt.bytes, 'base64').length, cloud)
        ? 'native_bisync_pending' : 'cloud_versions_changed';
    }
    catch { diagnose('unavailable'); }
    const after = await local();
    if (after) return { ...details, status: 'uncertain' as const, dependency: after };
    return dependency ? { ...details, status: 'mirror_removed' as const, dependency } : { ...details, status: 'cloud_absence_verified' as const };
  }
}
