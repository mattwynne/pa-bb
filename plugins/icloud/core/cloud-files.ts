import { z } from 'zod';
import type { Mirror } from './ports.ts';

// Read-only access to one configured folder's current iCloud Drive entries.
// It never enters the mirror's native turn, its local files, baselines,
// listings, locks, receipts or scheduling state. It works for a paused or
// failed mirror because cloud reads do not depend on local mirror health.
export const CLOUD_FILE_MAX_BYTES = 64 * 1024 * 1024;
export const CLOUD_LIST_MAX_RESULTS = 200;
// Bound a single provider listing; larger folders report incomplete results.
export const CLOUD_LIST_SCAN_LIMIT = 10_000;
const MAX_DEPTH = 16;

export const CLOUD_FILE_ERRORS = ['invalid_selection', 'authentication', 'busy', 'invalid_path', 'not_found', 'ambiguous',
  'not_a_file', 'too_large', 'source_changed', 'unavailable', 'storage_refused', 'cleanup_failed', 'cancelled'] as const;
export type CloudFileErrorCode = typeof CLOUD_FILE_ERRORS[number];
export class CloudFileError extends Error {
  constructor(readonly code: CloudFileErrorCode) { super(code); this.name = 'CloudFileError'; }
}
export const cloudFail = (code: CloudFileErrorCode): never => { throw new CloudFileError(code); };

export type CloudEntry = { name: string; isDir: boolean; size: number; modTime: string };
export type CloudListing = { entries: CloudEntry[]; complete: boolean };
export type CloudDownload = { stream: AsyncIterable<Uint8Array> & { destroy?(): void }; length: number | null };
// Provider boundary. Every method is a read; none may take the mirror's
// exclusive file access or start a native sync command.
export interface CloudFileSource {
  // Prove the bound Apple account and, when recorded, the folder identity.
  verify(mirror: Mirror, signal: AbortSignal): Promise<void>;
  list(mirror: Mirror, directory: string[], signal: AbortSignal): Promise<CloudListing>;
  open(mirror: Mirror, path: string[], signal: AbortSignal): Promise<CloudDownload>;
}
export type SaveFile = (input: { name: string; stream: CloudDownload['stream']; size: number; signal: AbortSignal;
  provenance: Record<string, unknown>; beforePublish: () => Promise<void> }) => Promise<{ path: string; sha256: string }>;

const folderId = z.string().min(1).max(128);
export const cloudListInput = z.object({
  folderId,
  directory: z.string().max(1024).optional().describe('Optional subfolder path relative to the configured folder, using / separators. Omit for the folder itself.'),
  nameFilter: z.string().min(1).max(255).optional().describe('Case-insensitive substring of the entry name.'),
  limit: z.number().int().min(1).max(CLOUD_LIST_MAX_RESULTS).optional(),
}).strict();
export const cloudFetchInput = z.object({
  folderId,
  path: z.string().min(1).max(1024).describe('Exact file path relative to the configured folder, as returned by icloud_list_cloud_files.'),
  expectedSize: z.number().int().min(0).max(CLOUD_FILE_MAX_BYTES).optional().describe('Size from the listing. A different current size is refused.'),
  expectedModTime: z.string().max(64).optional().describe('modTime from the listing. A different current modification time is refused.'),
}).strict();

const unsafeSegment = /[\\/\p{Cc}\p{Cf}\p{Cs}]/u;
export function validSegment(value: string) {
  return !!value && value !== '.' && value !== '..' && Buffer.byteLength(value) <= 255 && !unsafeSegment.test(value) && value.trim() === value;
}
export function splitPath(value: string, allowEmpty = false): string[] {
  if (value === '') return allowEmpty ? [] : cloudFail('invalid_path');
  const parts = value.split('/');
  if (parts.length > MAX_DEPTH || parts.some(part => !validSegment(part))) cloudFail('invalid_path');
  return parts;
}
// A saved file must be an ordinary visible name in its own private directory.
export function safeFileName(name: string) {
  return validSegment(name) && !name.startsWith('.') && !/[. ]$/.test(name);
}
const fold = (value: string) => value.normalize('NFC').toLowerCase();
const same = (a: string, b: string) => a.normalize('NFC') === b.normalize('NFC');
const view = (entry: CloudEntry, directory: string[]) => ({
  name: entry.name, path: [...directory, entry.name].join('/'), kind: entry.isDir ? 'directory' as const : 'file' as const,
  ...(entry.isDir ? {} : { size: entry.size }), modTime: entry.modTime,
});

export class CloudFiles {
  constructor(private readonly source: CloudFileSource, private readonly clock = () => new Date()) {}

  async list(mirror: Mirror, input: z.infer<typeof cloudListInput>, signal: AbortSignal) {
    const directory = splitPath(input.directory ?? '', true);
    await this.source.verify(mirror, signal);
    const listing = await this.source.list(mirror, directory, signal);
    const filter = input.nameFilter === undefined ? null : fold(input.nameFilter);
    const visible = listing.entries.filter(entry => validSegment(entry.name));
    const matches = visible.filter(entry => filter === null || fold(entry.name).includes(filter))
      // Newest first: the usual target is a file the user has just saved.
      .sort((a, b) => b.modTime.localeCompare(a.modTime) || a.name.localeCompare(b.name, 'en'));
    const limit = input.limit ?? 50;
    return { directory: directory.join('/'), entries: matches.slice(0, limit).map(entry => view(entry, directory)),
      matched: matches.length, truncated: matches.length > limit, complete: listing.complete,
      ...(visible.length < listing.entries.length ? { omittedUnsafeNames: listing.entries.length - visible.length } : {}) };
  }

  private exact(listing: CloudListing, name: string) {
    const matches = listing.entries.filter(entry => same(entry.name, name));
    if (matches.length > 1) cloudFail('ambiguous');
    if (!matches.length) cloudFail(listing.complete ? 'not_found' : 'unavailable');
    return matches[0];
  }

  async fetch(mirror: Mirror, input: z.infer<typeof cloudFetchInput>, save: SaveFile, signal: AbortSignal) {
    const parts = splitPath(input.path);
    const directory = parts.slice(0, -1);
    if (!safeFileName(parts.at(-1)!)) cloudFail('invalid_path');
    await this.source.verify(mirror, signal);
    const entry = this.exact(await this.source.list(mirror, directory, signal), parts.at(-1)!);
    if (entry.isDir) cloudFail('not_a_file');
    if (!safeFileName(entry.name)) cloudFail('invalid_path');
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) cloudFail('unavailable');
    if (entry.size > CLOUD_FILE_MAX_BYTES) cloudFail('too_large');
    if ((input.expectedSize !== undefined && input.expectedSize !== entry.size) ||
        (input.expectedModTime !== undefined && input.expectedModTime !== entry.modTime)) cloudFail('source_changed');
    const path = [...directory, entry.name];
    const download = await this.source.open(mirror, path, signal);
    if (download.length !== null && download.length !== entry.size) {
      download.stream.destroy?.();
      cloudFail('source_changed');
    }
    const fetchedAt = this.clock().toISOString();
    const saved = await save({
      name: entry.name, stream: download.stream, size: entry.size, signal,
      provenance: { provider: 'iCloud Drive', folderId: mirror.id, path: path.join('/'), sizeBytes: entry.size, modTime: entry.modTime, fetchedAt },
      // Publish only if the cloud entry still has the listed version.
      beforePublish: async () => {
        const after = this.exact(await this.source.list(mirror, directory, signal), entry.name);
        if (after.isDir || after.size !== entry.size || after.modTime !== entry.modTime) cloudFail('source_changed');
      },
    });
    return { status: 'fetched' as const, path: saved.path, name: entry.name, source: path.join('/'),
      size: entry.size, modTime: entry.modTime, sha256: saved.sha256, fetchedAt };
  }
}

export function cloudFileError(code: CloudFileErrorCode) {
  const message = {
    invalid_selection: 'Use an exact configured folder ID from icloud_list_local_folders. A retained folder is read through its replacement ID.',
    authentication: 'Reconnect Apple in iCloud Settings. No file was read.',
    busy: 'iCloud maintenance, exclusive mirror access or another cloud fetch is active. Check maintenance status and try again later.',
    invalid_path: 'Use an exact relative path from icloud_list_cloud_files: no leading or trailing slash, empty, dot or dot-dot segments, control characters, or hidden file names.',
    not_found: 'No entry with that exact name is in that iCloud folder. List the folder again.',
    ambiguous: 'More than one iCloud entry has that exact name. Nothing was copied. Ask the user which file they mean or to rename one in iCloud.',
    not_a_file: 'That entry is a folder. List it using the directory option.',
    too_large: `The file is larger than ${CLOUD_FILE_MAX_BYTES / 1024 / 1024} MiB. Nothing was copied.`,
    source_changed: 'The iCloud account, folder or file changed or could not be verified since it was listed. Nothing was saved. List the folder again.',
    unavailable: 'iCloud could not complete the read. Check the directory path and the Apple connection in iCloud Settings. Nothing was saved.',
    storage_refused: 'Thread storage on the BB server refused the file. Nothing was saved.',
    cleanup_failed: 'Cleanup could not be confirmed. A partial file may remain in this thread storage. Inspect it before trying again.',
    cancelled: 'The read was cancelled or timed out. Nothing was saved.',
  }[code];
  return { code, message };
}
