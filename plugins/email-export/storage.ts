import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, readlink, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { ExportError } from './errors.ts';

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_RDWR | constants.O_NONBLOCK;
const fdPath = (file: FileHandle) => '/proc/self/fd/' + file.fd;

export async function publishPdf(root: string, bytes: Buffer, signal: AbortSignal) {
  if (process.platform !== 'linux' || !posix.isAbsolute(root) || posix.normalize(root) !== root ||
      root === '/' || /^\/(proc|sys|dev)(\/|$)/.test(root) || /[\x00-\x1f\x7f]/.test(root))
    throw new ExportError('unsupported_storage');
  signal.throwIfAborted();
  const segment = 'email-export-' + randomUUID();
  const name = 'message.pdf';
  const handles: FileHandle[] = [];
  let parent = '', directory = '';
  let created = false, partial = false, published = false;
  try {
    let current = await open('/', directoryFlags);
    handles.push(current);
    for (const part of root.split('/').filter(Boolean)) {
      current = await open(fdPath(current) + '/' + part, directoryFlags);
      handles.push(current);
    }
    parent = fdPath(current) + '/' + segment;
    await mkdir(parent, { mode: 0o700 });
    created = true;
    const dir = await open(parent, directoryFlags);
    handles.push(dir);
    directory = fdPath(dir);
    const file = await open(directory + '/.partial', fileFlags, 0o600);
    handles.push(file);
    partial = true;
    await file.writeFile(bytes);
    await file.sync();
    const stat = await file.stat();
    const stored = Buffer.alloc(bytes.length);
    let offset = 0;
    while (offset < stored.length) {
      const value = await file.read(stored, offset, stored.length - offset, offset);
      if (!value.bytesRead) throw new ExportError('readback_failed');
      offset += value.bytesRead;
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes.length || !stored.equals(bytes))
      throw new ExportError('readback_failed');
    const verifyLocation = async () => {
      if (await readlink(directory) !== posix.join(root, segment)) throw new ExportError('save_failed');
      signal.throwIfAborted();
    };
    await verifyLocation();
    await link(directory + '/.partial', directory + '/' + name);
    published = true;
    await unlink(directory + '/.partial');
    partial = false;
    await dir.sync();
    await verifyLocation();
    return {
      name, path: segment + '/' + name, absolutePath: posix.join(root, segment, name),
      mimeType: 'application/pdf', sizeBytes: stored.length, sha256: createHash('sha256').update(stored).digest('hex'),
    };
  } catch (error) {
    let cleanupFailed = false;
    const cleanup = async (fn: () => Promise<void>) => { try { await fn(); } catch { cleanupFailed = true; } };
    if (published) await cleanup(() => unlink(directory + '/' + name));
    if (partial) await cleanup(() => unlink(directory + '/.partial'));
    if (created) await cleanup(() => rmdir(parent));
    if (cleanupFailed) throw new ExportError('cleanup_failed');
    signal.throwIfAborted();
    if (error instanceof ExportError) throw error;
    throw new ExportError('save_failed');
  } finally {
    for (const handle of handles.reverse()) await handle.close().catch(() => {});
  }
}
