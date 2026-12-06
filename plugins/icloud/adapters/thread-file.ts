// Stream one fetched cloud file into the current thread's storage. Linux
// directory descriptors pin every write inside the host-provided root.
import { constants } from 'node:fs';
import { open, mkdir, link, unlink, rmdir, readlink } from 'node:fs/promises';
import { posix } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { CloudFileError, cloudFail, safeFileName } from '../core/cloud-files.ts';
import type { SaveFile } from '../core/cloud-files.ts';

export function threadFileSaver(root: () => Promise<string>, options: { platform?: string; directoryName?: () => string } = {}): SaveFile {
  return async ({ name, stream, size, signal, provenance, beforePublish }) => {
    const handles: Awaited<ReturnType<typeof open>>[] = [];
    let directory = '', parent = '', segment = '';
    let madeDirectory = false, partial = false, receipt = false, published = false;
    try {
      const base = await root();
      signal.throwIfAborted();
      if ((options.platform ?? process.platform) !== 'linux' || !posix.isAbsolute(base) || posix.normalize(base) !== base || base === '/' ||
          /^\/(proc|dev|sys)(\/|$)/.test(base) || /[\x00-\x1f\x7f]/.test(base)) cloudFail('storage_refused');
      if (!safeFileName(name)) cloudFail('invalid_path');
      let current = await open('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(current);
      for (const part of base.split('/').filter(Boolean)) {
        current = await open(`/proc/self/fd/${current.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(current);
      }
      parent = `/proc/self/fd/${current.fd}`;
      segment = options.directoryName?.() ?? `icloud-${randomUUID()}`;
      if (!/^icloud-[a-z0-9-]{1,64}$/.test(segment)) cloudFail('storage_refused');
      await mkdir(`${parent}/${segment}`, { mode: 0o700 }); madeDirectory = true; // EEXIST refuses; never reuse.
      const dir = await open(`${parent}/${segment}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(dir);
      directory = `/proc/self/fd/${dir.fd}`;
      const flags = constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_RDWR | constants.O_NONBLOCK;
      const file = await open(`${directory}/.partial`, flags, 0o600); handles.push(file); partial = true;
      const hash = createHash('sha256');
      let written = 0;
      const chunks = stream[Symbol.asyncIterator]();
      while (true) {
        let next: IteratorResult<Uint8Array>;
        // Provider stream failures are transport failures, not storage refusals.
        try { next = await chunks.next(); } catch { return cloudFail(signal.aborted ? 'cancelled' : 'unavailable'); }
        if (next.done) break;
        signal.throwIfAborted();
        const chunk = next.value;
        const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        // Never accept more bytes than the listed version.
        if (bytes.length > size - written) cloudFail('source_changed');
        hash.update(bytes);
        for (let offset = 0; offset < bytes.length;) offset += (await file.write(bytes, offset, bytes.length - offset, written + offset)).bytesWritten;
        written += bytes.length;
      }
      signal.throwIfAborted();
      if (written !== size) cloudFail('source_changed');
      await file.sync();
      const sha256 = hash.digest('hex');
      // Read back the bytes on disk before publication.
      const verify = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
      let offset = 0;
      while (offset < size) {
        const read = await file.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!read.bytesRead) cloudFail('storage_refused');
        verify.update(buffer.subarray(0, read.bytesRead)); offset += read.bytesRead;
      }
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size || verify.digest('hex') !== sha256) cloudFail('storage_refused');
      if (await readlink(directory) !== posix.join(base, segment)) cloudFail('storage_refused');
      await beforePublish();
      signal.throwIfAborted();
      const manifest = await open(`${directory}/.provenance.json`, flags, 0o600); handles.push(manifest); receipt = true;
      await manifest.writeFile(JSON.stringify({ ...provenance, sha256 })); await manifest.sync();
      // Atomic no-replace publication. A partial file is never returned.
      await link(`${directory}/.partial`, `${directory}/${name}`); published = true;
      await unlink(`${directory}/.partial`); partial = false;
      await dir.sync();
      if (await readlink(directory) !== posix.join(base, segment) || (await file.stat()).nlink !== 1) cloudFail('storage_refused');
      return { path: `${segment}/${name}`, sha256 };
    } catch (error) {
      (stream as { destroy?(): void }).destroy?.();
      // Remove only entries this attempt created, never a colliding directory.
      let cleanupFailed = false;
      for (const [created, path] of [[published, `${directory}/${name}`], [partial, `${directory}/.partial`], [receipt, `${directory}/.provenance.json`]] as const) {
        if (created) try { await unlink(path); } catch { cleanupFailed = true; }
      }
      if (madeDirectory) try { await rmdir(`${parent}/${segment}`); } catch { cleanupFailed = true; }
      if (cleanupFailed) cloudFail('cleanup_failed');
      if (error instanceof CloudFileError) throw error;
      return cloudFail(signal.aborted ? 'cancelled' : 'storage_refused');
    } finally { for (const handle of handles.reverse()) await handle.close().catch(() => {}); }
  };
}
