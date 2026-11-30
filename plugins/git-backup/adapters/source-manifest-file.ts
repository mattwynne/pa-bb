import { randomUUID } from 'node:crypto';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import type { SourceManifest, SourceManifestStore } from '../core/ports.js';

function hasCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isManifest(value: unknown): value is SourceManifest {
  if (!isRecord(value) || typeof value.identity !== 'string' || !value.identity ||
      typeof value.directory !== 'string' || !isAbsolute(value.directory) ||
      !Array.isArray(value.entries)) return false;
  const paths = new Set<string>();
  return value.entries.every((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.fingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/.test(entry.fingerprint) || paths.has(entry.path) ||
        entry.path.split('/').some(part => !part || part === '.' || part === '..' ||
          part.toLowerCase() === '.git' || part.includes('\0'))) return false;
    paths.add(entry.path);
    return true;
  });
}

export class SourceManifestFileError extends Error {
  constructor(readonly code: 'source_manifest_unreadable' | 'source_manifest_unwritable') {
    super(code);
  }
}

// The owner supplies a filename in the job's private directory outside the checkout.
export class SourceManifestFile implements SourceManifestStore {
  constructor(private readonly filename: string) {}

  async load(): Promise<SourceManifest | undefined> {
    try {
      const stored: unknown = JSON.parse(await readFile(this.filename, 'utf8'));
      if (!isRecord(stored) || stored.version !== 1 || !isManifest(stored.manifest)) {
        throw new SourceManifestFileError('source_manifest_unreadable');
      }
      return stored.manifest;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return undefined;
      throw new SourceManifestFileError('source_manifest_unreadable');
    }
  }

  async save(manifest: SourceManifest): Promise<void> {
    const temporary = `${this.filename}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify({ version: 1, manifest }));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.filename);
      const parent = await open(dirname(this.filename), 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } catch {
      await unlink(temporary).catch(() => undefined);
      throw new SourceManifestFileError('source_manifest_unwritable');
    }
  }
}
