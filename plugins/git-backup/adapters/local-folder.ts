import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, posix } from 'node:path';
import type { BackupSource, BackupSourcePort, FolderBackupSource, SnapshotFile, SourceSnapshot } from '../core/ports.js';

export class LocalFolderError extends Error {
  constructor(readonly code: 'source_unavailable' | 'source_changed' | 'snapshot_too_large') {
    super(code);
  }
}

function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.ctimeNs === after.ctimeNs;
}

async function readBytes(file: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
    if (bytesRead === 0) throw new LocalFolderError('source_changed');
    offset += bytesRead;
  }
  return bytes;
}

export class LocalFolderSource implements BackupSourcePort {
  constructor(private readonly maxBytes = 128 * 1024 * 1024) {}

  async capture(source: BackupSource, exclusions: readonly string[]): Promise<SourceSnapshot> {
    try {
      if (source.kind !== 'folder') throw new LocalFolderError('source_unavailable');
      return await this.read(source, exclusions);
    } catch (error) {
      if (error instanceof LocalFolderError) throw error;
      throw new LocalFolderError('source_unavailable');
    }
  }

  private async read(source: FolderBackupSource, exclusions: readonly string[]): Promise<SourceSnapshot> {
    if (!isAbsolute(source.path)) throw new LocalFolderError('source_unavailable');
    const root = await realpath(source.path);
    if (root === posix.parse(root).root) throw new LocalFolderError('source_unavailable');
    const binding = await lstat(root, { bigint: true });
    if (!binding.isDirectory()) throw new LocalFolderError('source_unavailable');

    const files: SnapshotFile[] = [];
    let remaining = this.maxBytes;
    const scan = async (relativeDirectory: string) => {
      const directory = join(root, relativeDirectory);
      const before = await lstat(directory, { bigint: true });
      if (!before.isDirectory()) throw new LocalFolderError('source_changed');
      for (const name of (await readdir(directory)).sort()) {
        const relativePath = relativeDirectory ? `${relativeDirectory}/${name}` : name;
        if (name.toLowerCase() === '.git' || exclusions.some(pattern =>
          relativePath === pattern || posix.matchesGlob(relativePath, pattern),
        )) continue;

        const path = join(directory, name);
        const observed = await lstat(path, { bigint: true });
        if (observed.isDirectory()) {
          await scan(relativePath);
          continue;
        }
        if (!observed.isFile()) continue;

        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const current = await file.stat({ bigint: true });
          if (!current.isFile() || !sameFile(observed, current)) throw new LocalFolderError('source_changed');
          if (current.size > BigInt(remaining)) throw new LocalFolderError('snapshot_too_large');
          const bytes = await readBytes(file, Number(current.size));
          if (!sameFile(current, await file.stat({ bigint: true }))) throw new LocalFolderError('source_changed');
          if (files.length >= 10_000) throw new LocalFolderError('snapshot_too_large');
          files.push({ path: relativePath, bytes, executable: Boolean(current.mode & 0o100n) });
          remaining -= bytes.length;
        } finally {
          await file.close();
        }
      }
      if (!sameFile(before, await lstat(directory, { bigint: true }))) throw new LocalFolderError('source_changed');
    };

    await scan('');
    if (await realpath(source.path) !== root || !sameFile(binding, await lstat(root, { bigint: true }))) {
      throw new LocalFolderError('source_changed');
    }
    return { directory: root, identity: `${binding.dev}:${binding.ino}`, files };
  }
}
