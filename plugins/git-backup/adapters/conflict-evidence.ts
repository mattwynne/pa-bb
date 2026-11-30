import { randomUUID } from 'node:crypto';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BackupConflict, SnapshotFile } from '../core/ports.js';

export const conflictFilename = 'git-backup-conflict.json';

function validOid(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

export async function readConflict(filename: string): Promise<BackupConflict | undefined> {
  try {
    const file = await open(filename, 'r');
    const header = Buffer.alloc(512);
    let prefix;
    try {
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      prefix = header.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
    const lineEnd = prefix.indexOf(10);
    if (lineEnd < 0) throw new Error('conflict_evidence_unreadable');
    const { version, state, reason, commit, remoteCommit } = JSON.parse(prefix.subarray(0, lineEnd).toString());
    if (version !== 1 || state !== 'conflict' || !['source_overlap', 'remote_history'].includes(reason) ||
        !validOid(commit) || (remoteCommit !== null && !validOid(remoteCommit))) {
      throw new Error('conflict_evidence_unreadable');
    }
    return { state, reason, commit, remoteCommit };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw new Error('conflict_evidence_unreadable');
  }
}

export async function writeConflict(
  filename: string, conflict: BackupConflict, upserts: readonly SnapshotFile[], removals: readonly string[],
): Promise<void> {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      // Write one entry at a time so retaining the source does not require
      // another full copy of the capture in memory.
      await file.writeFile(JSON.stringify({ version: 1, ...conflict }) + '\n');
      for (const path of removals) {
        await file.writeFile(JSON.stringify({ path, removed: true }) + '\n');
      }
      for (const { path, bytes, executable } of upserts) {
        await file.writeFile(JSON.stringify({ path, executable, base64: Buffer.from(bytes).toString('base64') }) + '\n');
      }
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, filename);
    const parent = await open(dirname(filename), 'r');
    try {
      await parent.sync();
    } finally {
      await parent.close();
    }
  } catch {
    await unlink(temporary).catch(() => undefined);
    throw new Error('conflict_evidence_unwritable');
  }
}
