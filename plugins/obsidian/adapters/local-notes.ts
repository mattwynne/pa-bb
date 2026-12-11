// Linux file primitives carried forward from the iCloud note store. All paths
// below a host-authorized mirror are traversed with no-follow directory handles.
import { constants, type BigIntStats, type Stats } from 'node:fs';
import { open, opendir, lstat, mkdir, rename, link, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MAX_NOTE_BYTES, VaultError } from '../core/ports.ts';

const NOTE_LIMITS = { bytes: MAX_NOTE_BYTES, entries: 10000, scanMs: 2000 };
export function validateRelativePath(path: string) {
  if (path.length > 1024 || /[\\\x00-\x1f\x7f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255)) throw new VaultError('invalid_path');
  return path;
}
export function validateNotePath(path: string) {
  if (!path.endsWith('.md')) throw new VaultError('invalid_path');
  return validateRelativePath(path);
}
export const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const physicalIdentity = ({ dev, ino, birthtimeNs }: BigIntStats) => [dev, ino, birthtimeNs].join(':');
const fdPath = (fd: number) => `/proc/self/fd/${fd}`;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
const directoryBindingLost = (error: unknown) => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException)?.code ?? '');
export const identity = (a: Pick<Stats, 'dev' | 'ino'>, b: Pick<Stats, 'dev' | 'ino'>) => a.dev === b.dev && a.ino === b.ino;
const same = (a: Stats, b: Stats) => identity(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const isConflictCopy = (name: string) => /\.(?:icloud|bb)-conflict[1-9][0-9]*$/.test(name);
type Version = { hash: string; info: Stats };
type Observation = Version & { text: string };
export const equivalent = (a: Version | null, b: Version | null) => a === null || b === null ? a === b : a.hash === b.hash && same(a.info, b.info);
export type SearchReader = { file: FileHandle; info: Stats; text: string; hash: string; readAt: string; verify(): Promise<void>; close(): Promise<void> };
export type DirectoryGrant = { directory: string; rootDev: string; rootIno: string };
export const vaultScopeFingerprint = (vaultId: string, root: string, { rootDev, rootIno }: Pick<DirectoryGrant, 'rootDev' | 'rootIno'>) =>
  digest(JSON.stringify([vaultId, root, rootDev, rootIno]));
// Positional reads never advance a descriptor inherited by ripgrep. Recheck the
// same pinned inode and exact bytes, not a replacement opened by its pathname.
async function pinFile(file: FileHandle, named: (info: Stats) => Promise<void>) {
  try {
    const before = await file.stat(), stamp = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > NOTE_LIMITS.bytes) throw new VaultError('unsupported');
    const read = async () => {
      const bytes = Buffer.alloc(before.size + 1); let count = 0;
      while (count < bytes.length) { const result = await file.read(bytes, count, bytes.length - count, count); if (!result.bytesRead) break; count += result.bytesRead; }
      if (count !== before.size) throw new VaultError('conflict');
      return bytes.subarray(0, count);
    };
    const bytes = await read(), hash = digest(bytes);
    const verify = async () => {
      const bytes = await read(), after = await file.stat({ bigint: true });
      // Exact nanosecond stamps avoid rounding a fast write down to the same
      // millisecond number.
      if (stamp.dev !== after.dev || stamp.ino !== after.ino || stamp.size !== after.size || stamp.mtimeNs !== after.mtimeNs || stamp.ctimeNs !== after.ctimeNs || digest(bytes) !== hash) throw new VaultError('conflict');
      await named(before);
    };
    await verify(); let closed = false;
    return { file, info: before, bytes, hash, readAt: new Date().toISOString(), verify, async close() { if (!closed) { closed = true; await file.close(); } } };
  } catch (error) { await file.close().catch(() => {}); throw error instanceof VaultError ? error : new VaultError('unavailable'); }
}
export async function pinSearchFile(file: FileHandle, named: (info: Stats) => Promise<void>): Promise<SearchReader> {
  const { bytes, ...reader } = await pinFile(file, named);
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (text.includes('\0')) throw new VaultError('unsupported');
    return { ...reader, text };
  } catch {
    await reader.close();
    throw new VaultError('unsupported');
  }
}
export class LocalNotes {
  async resolveNotePath(root: string, path: string, reportMissing = false): Promise<string> {
    validateNotePath(path);
    const parts = path.split('/');
    const resolved: string[] = [];
    let directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const deadline = Date.now() + NOTE_LIMITS.scanMs;
      for (const [index, part] of parts.entries()) {
        const normalized = part.normalize('NFC');
        const entries = await opendir(fdPath(directory.fd));
        let match: string | undefined;
        let count = 0;
        for await (const entry of entries) {
          if (++count > NOTE_LIMITS.entries) throw new VaultError('entry_cap');
          if (Date.now() > deadline) throw new VaultError('scan_timeout');
          if (entry.name.normalize('NFC') !== normalized) continue;
          if (match !== undefined) throw new VaultError('conflict', 'Resolve the canonically equivalent names in the vault, then reread the note.');
          match = entry.name;
        }
        if (match === undefined) throw new VaultError(reportMissing ? 'missing' : 'unavailable');
        resolved.push(match);
        validateRelativePath(resolved.join('/'));
        if (index < parts.length - 1) {
          const child = await open(join(fdPath(directory.fd), match), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          const parent = directory;
          directory = child;
          await parent.close();
        }
      }
      return resolved.join('/');
    } finally { await directory.close(); }
  }

  private async parent(root: string | FileHandle, path: string, validatedFolder = false, failure?: 'missing' | 'filesystem') {
    if (!validatedFolder) validateRelativePath(path);
    const handles: FileHandle[] = [];
    try {
      let folder: FileHandle;
      if (typeof root === 'string') { folder = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); handles.push(folder); }
      else folder = root;
      for (const part of path.split('/').slice(0, -1)) {
        folder = await open(join(fdPath(folder.fd), part), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        handles.push(folder);
      }
      return { handles, folder, path: join(fdPath(folder.fd), path.split('/').at(-1)!), close: async () => { await Promise.all(handles.map(h => h.close())); } };
    } catch (error) {
      await Promise.all(handles.map(h => h.close().catch(() => {})));
      if (failure === 'filesystem' || failure === 'missing' && missing(error)) throw error;
      if (error instanceof VaultError) throw error;
      throw new VaultError('invalid_path');
    }
  }
  private async readAt(path: string, expectedNoteIdentity?: string) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const reader = await pinSearchFile(file, async info => {
      if (!same(info, await lstat(path))) throw new VaultError('conflict');
    });
    try {
      if (expectedNoteIdentity && digest(physicalIdentity(await file.stat({ bigint: true }))) !== expectedNoteIdentity)
        throw new VaultError('conflict');
      return { text: reader.text, hash: reader.hash, info: reader.info };
    }
    finally { await reader.close(); }
  }
  private async readBytesAt(path: string) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const reader = await pinFile(file, async info => {
      if (!same(info, await lstat(path))) throw new VaultError('conflict');
    });
    try { return { bytes: reader.bytes, hash: reader.hash, info: reader.info }; }
    finally { await reader.close(); }
  }
  // Exact identity is internal collision evidence, never a consumer CAS hash.
  observe(root: string, path: string, expectedNoteIdentity?: string) {
    return this.observeFile(root, path, entry => this.readAt(entry, expectedNoteIdentity));
  }
  observeBytes(root: string, path: string) { return this.observeFile(root, path, entry => this.readBytesAt(entry), true); }
  private async observeFile<T extends Version>(root: string, path: string, read: (entry: string) => Promise<T>, allowMissing = false) {
    let parent: Awaited<ReturnType<LocalNotes['parent']>> | undefined;
    try {
      try { parent = await this.parent(root, path, false, allowMissing ? 'missing' : undefined); }
      catch (error) { if (allowMissing && missing(error)) return null; throw error; }
      let result: T | null;
      try { result = await read(parent.path); }
      catch (e) { if (!missing(e)) throw e; result = null; }
      const fresh = await this.parent(root, path);
      try {
        if (!identity(await parent.folder.stat(), await fresh.folder.stat())) throw new VaultError('conflict');
        if (result && !same(result.info, await lstat(fresh.path))) throw new VaultError('conflict');
        if (!result) {
          try { await lstat(fresh.path); throw new VaultError('conflict'); }
          catch (e) { if (!missing(e)) throw e; }
        }
      } finally { await fresh.close(); }
      return result;
    } catch (e) { throw e instanceof VaultError ? e : new VaultError('unavailable'); }
    finally { await parent?.close(); }
  }
  async read(root: string, path: string, reportMissing = false) {
    validateNotePath(path);
    const result = await this.observe(root, path);
    if (!result) throw new VaultError(reportMissing ? 'missing' : 'unavailable');
    return { text: result.text, hash: result.hash, readAt: new Date(Date.now()).toISOString(), complete: true as const };
  }
  conflictCopies(root: string, path: string, inspect = false) { return this.scanConflictCopies(root, path, entry => this.readAt(entry), inspect); }
  binaryConflictCopies(root: string, path: string) { return this.scanConflictCopies(root, path, entry => this.readBytesAt(entry)); }
  private async scanConflictCopies<T extends Version>(root: string, path: string, read: (entry: string) => Promise<T>, inspect = false) {
    const parent = await this.parent(root, path);
    try {
      const name = path.split('/').at(-1)!;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp(`^${escaped}\\.(icloud-conflict|bb-conflict)([1-9][0-9]*)$`);
      const found: Array<{ path: string; side: 'icloud' | 'bb'; number: number; observation: T }> = [];
      const folder = await opendir(fdPath(parent.folder.fd), { bufferSize: 32 });
      let count = 0;
      for await (const entry of folder) {
        if (++count > NOTE_LIMITS.entries) throw new VaultError('conflict', 'Inspect the conflict copies in the vault directory.');
        const match = pattern.exec(entry.name); if (!match) continue;
        if (found.length >= 32) throw new VaultError('conflict', 'Inspect the conflict copies in the vault directory.');
        const number = Number(match[2]); if (!Number.isSafeInteger(number)) throw new VaultError('conflict', 'Inspect the conflict copies in the vault directory.');
        const copyPath = validateRelativePath(path.slice(0, path.length - name.length) + entry.name);
        const side = match[1] === 'icloud-conflict' ? 'icloud' : 'bb';
        try {
          if (!entry.isFile()) throw new VaultError('conflict', 'Inspect the conflict copies in the vault directory.');
          const observation = await read(join(fdPath(parent.folder.fd), entry.name));
          found.push({ path: copyPath, side, number, observation });
        } catch (error) {
          if (!inspect || side !== 'icloud') throw error;
          if (missing(error) || (entry.isFile() && error instanceof VaultError && error.category === 'conflict'))
            throw new VaultError('conflict', 'The incoming copy changed during inspection. Run exact-path status again.');
          throw new VaultError('incoming_unreadable', 'Check the preserved iCloud copy in the vault directory. Run exact-path status again when it is a readable Markdown file within the note size limit.');
        }
      }
      const fresh = await this.parent(root, path);
      try { if (!identity(await parent.folder.stat(), await fresh.folder.stat())) throw new VaultError('conflict', 'Inspect the conflict copies in the vault directory.'); }
      finally { await fresh.close(); }
      return found;
    } catch (e) { throw e instanceof VaultError ? e : new VaultError('conflict', 'Inspect the conflict copies in the vault directory.'); }
    finally { await parent.close(); }
  }
  async desktopRoot(grant: DirectoryGrant, prefix: string, selection: 'desktop' | 'caller' = 'desktop') {
    let root: FileHandle | undefined;
    let access: 'binding_changed' | undefined = 'binding_changed';
    try {
      root = await open(grant.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const mirror = await root.stat({ bigint: true });
      if (mirror.dev.toString() !== grant.rootDev || mirror.ino.toString() !== grant.rootIno) throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
      // A caller's path can fail independently of the verified mirror binding.
      if (selection === 'caller') access = undefined;
      const parent = await this.parent(root, prefix ? prefix + '/.obsidian' : '.obsidian', false, 'filesystem');
      try {
        const settings = await lstat(parent.path, { bigint: true });
        if (!settings.isDirectory()) throw new VaultError('source_unavailable', undefined, false, access);
        const info = await parent.folder.stat({ bigint: true });
        return { prefix, directory: join(grant.directory, prefix), dev: info.dev, ino: info.ino, settingsDev: settings.dev, settingsIno: settings.ino };
      } finally { await parent.close(); }
    } catch (error) {
      if (directoryBindingLost(error)) throw new VaultError('source_unavailable', undefined, false, access);
      if (error instanceof VaultError) throw error;
      throw new VaultError('source_unavailable', undefined, false, 'temporary');
    } finally { await root?.close(); }
  }
  async rootIdentity(root: string) {
    const handle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { return await handle.stat(); } finally { await handle.close(); }
  }

  async children(root: string, folder: string) {
    validateRelativePath(folder);
    const parent = await this.parent(root, folder + '/.md', true);
    const entries: Array<{ name: string; kind: 'directory' | 'markdown' }> = [];
    let incomplete = false, seen = 0, bytes = 0;
    const started = Date.now();
    try {
      const directory = await opendir(fdPath(parent.folder.fd));
      for await (const child of directory) {
        if (++seen > 5000 || Date.now() - started > NOTE_LIMITS.scanMs) { incomplete = true; break; }
        if (child.isSymbolicLink()) { incomplete = true; continue; }
        const kind = child.isDirectory() ? 'directory' : child.isFile() && child.name.endsWith('.md') ? 'markdown' : null;
        if (!kind) continue;
        try { validateRelativePath(folder + '/' + child.name); } catch { incomplete = true; continue; }
        bytes += Buffer.byteLength(child.name) + 40;
        if (bytes > 512 * 1024) { incomplete = true; break; }
        entries.push({ name: child.name, kind });
      }
    } finally { await parent.close(); }
    return { entries: entries.sort((a, b) => a.name.localeCompare(b.name, 'en')), incomplete };
  }

  // A bounded, complete tree for a checked project move. Unlike Desktop
  // inventory, this sees hidden paths and refuses unsupported entries.
  async projectMoveTree(root: Awaited<ReturnType<LocalNotes['desktopRoot']>>, signal?: AbortSignal) {
    const rows: Array<{ path: string; kind: 'folder' | 'file'; identity: string; saveVersion?: string; hash?: string; text?: string }> = [];
    const names = new Set<string>();
    let bytes = 0;
    const walk = async (directory: FileHandle, prefix: string, depth: number) => {
      const dir = fdPath(directory.fd);
      for await (const child of await opendir(dir)) {
        signal?.throwIfAborted();
        if (!prefix && child.name === '.obsidian' && child.isDirectory()) continue;
        const raw = validateRelativePath(prefix + child.name);
        const path = raw.normalize('NFC');
        const key = path.toLocaleLowerCase('und');
        if (depth > 16 || rows.length >= 512) throw new VaultError('capacity');
        if (names.has(key) || child.name.startsWith('.') || isConflictCopy(child.name)) throw new VaultError('conflict');
        names.add(key);
        const entry = join(dir, child.name);
        const stat = await lstat(entry, { bigint: true });
        const physical = physicalIdentity(stat);
        if (stat.isDirectory()) {
          const handle = await open(entry, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try {
            const pinned = await handle.stat({ bigint: true });
            if (pinned.dev !== stat.dev || pinned.ino !== stat.ino) throw new VaultError('conflict');
            rows.push({ path, kind: 'folder', identity: physical });
            await walk(handle, raw + '/', depth + 1);
          } finally { await handle.close(); }
        } else {
          const markdown = path.endsWith('.md');
          if (!stat.isFile() || stat.nlink !== 1n ||
              (!markdown && !/\.(png|jpe?g|gif|webp|pdf|mp3|wav|mp4)$/i.test(path))) throw new VaultError('unsupported');
          bytes += Number(stat.size);
          if (bytes > 4 * MAX_NOTE_BYTES) throw new VaultError('capacity');
          const note = markdown ? await this.readAt(entry) : await this.readBytesAt(entry);
          if (BigInt(note.info.dev) !== stat.dev || BigInt(note.info.ino) !== stat.ino) throw new VaultError('conflict');
          rows.push({ path, kind: 'file', identity: physical, hash: note.hash,
            saveVersion: [note.info.dev, note.info.ino, note.info.birthtimeMs].join(':'),
            ...('text' in note && { text: note.text }) });
        }
      }
    };
    const handle = await open(root.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat({ bigint: true });
      if (stat.dev !== root.dev || stat.ino !== root.ino) throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
      const settings = await lstat(join(fdPath(handle.fd), '.obsidian'), { bigint: true });
      if (!settings.isDirectory() || settings.dev !== root.settingsDev || settings.ino !== root.settingsIno)
        throw new VaultError('source_unavailable', undefined, false, 'binding_changed');
      await walk(handle, '', 0);
    } finally { await handle.close(); }
    rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const rootIdentity = [root.dev, root.ino, root.settingsDev, root.settingsIno].join(':');
    const revision = (replacement?: { path: string; hash: string; identity: string }) => digest(JSON.stringify([rootIdentity,
      rows.map(({ path, kind, identity, hash }) => path === replacement?.path
        ? [path, kind, replacement.identity, replacement.hash] : [path, kind, identity, hash])]));
    return { revision: revision(), revisionAfterSave: revision, rows };
  }

  async vaultRoots(root: string) {
    const roots: string[] = [];
    const started = Date.now();
    const warnings = new Set<string>();
    let incomplete = false, entries = 0;
    const scanLimited = (entryCapReached: boolean) => {
      if (entryCapReached) warnings.add('entry_cap');
      if (Date.now() - started > NOTE_LIMITS.scanMs) warnings.add('scan_timeout');
      return warnings.size > 0;
    };
    const walk = async (path: string, relative: string, depth: number) => {
      if (scanLimited(entries >= NOTE_LIMITS.entries) || depth > 32 || roots.length >= 100) { incomplete = true; return; }
      const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const pinned = fdPath(handle.fd);
        try {
          const marker = await open(join(pinned, '.obsidian'), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          await marker.close();
          roots.push(relative);
          return;
        } catch (error) { if (!missing(error)) incomplete = true; }
        const directory = await opendir(pinned);
        for await (const child of directory) {
          entries++;
          if (scanLimited(entries > NOTE_LIMITS.entries)) { incomplete = true; break; }
          if (!child.isDirectory() || ['.obsidian', '.git', 'node_modules'].includes(child.name)) continue;
          const next = relative ? relative + '/' + child.name : child.name;
          try { validateRelativePath(next); await walk(join(pinned, child.name), next, depth + 1); }
          catch { incomplete = true; }
        }
      } finally { await handle.close(); }
    };
    await walk(root, '', 0);
    return { roots: roots.sort(), incomplete, warnings: [...warnings] };
  }

  // Staging names are reserved in paired iCloud sync. Stage and destination
  // share a parent so publication is atomic (and creation never clobbers).
  async publish(root: string, path: string, content: string | Buffer, expected: Version | null,
    before: (stage: Stats) => Promise<void>, check: () => Promise<void>, dispatch: () => void, committed: () => void,
    expectedNoteIdentity?: string) {
    const binary = typeof content !== 'string';
    const bytes = binary ? content : Buffer.from(content);
    if (bytes.length > NOTE_LIMITS.bytes || (!binary && (bytes.toString() !== content || content.includes('\0')))) throw new VaultError('unsupported');
    const observe = (identity?: string) => binary ? this.observeBytes(root, path) : this.observe(root, path, identity);
    const parent = await this.parent(root, path);
    const stage = join(fdPath(parent.folder.fd), `.bb-mirror-${randomUUID()}.tmp`);
    let staged = false;
    try {
      const file = await open(stage, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, expected ? expected.info.mode & 0o777 : 0o600);
      staged = true;
      let info: Stats;
      try {
        if (expected) await file.chmod(expected.info.mode & 0o777);
        await file.writeFile(bytes);
        await file.sync();
        info = await file.stat();
      } finally { await file.close(); }
      await before(info);
      await check();
      const fresh = await this.parent(root, path);
      try {
        if (!identity(await parent.folder.stat(), await fresh.folder.stat()) ||
            !equivalent(await observe(expectedNoteIdentity), expected)) throw new VaultError('conflict');
        dispatch();
        if (expected) await rename(stage, fresh.path);
        else await link(stage, fresh.path);
        committed();
        if (!expected) await unlink(stage);
        staged = false;
        await fresh.folder.sync();
        const result = await observe();
        if (!result || !identity(info, result.info) || result.hash !== digest(bytes)) throw new VaultError('uncertain');
      } finally { await fresh.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new VaultError('conflict');
      throw error;
    } finally {
      try { if (staged) await unlink(stage).catch(() => {}); }
      finally { await parent.close(); }
    }
  }

  private async statEntry(path: string) {
    try { return await lstat(path); }
    catch (error) { if (missing(error)) return null; throw error; }
  }

  async entry(root: string, path: string) {
    const parent = await this.parent(root, path);
    try {
      const info = await this.statEntry(parent.path);
      await this.verifyParent(root, path, parent.folder);
      return info;
    } finally { await parent.close(); }
  }

  async removeCopy(root: string, path: string, expected: Observation) {
    const parent = await this.parent(root, path);
    try {
      if (!equivalent(await this.observe(root, path), expected)) throw new VaultError('uncertain');
      await this.verifyParent(root, path, parent.folder);
      await unlink(parent.path);
      await parent.folder.sync();
    } finally { await parent.close(); }
  }

  // Replace a file with one of its conflict copies in the same folder.
  async promoteCopy(root: string, copyPath: string, path: string, expected: Observation) {
    const parent = await this.parent(root, copyPath);
    try {
      if (copyPath.slice(0, copyPath.lastIndexOf('/') + 1) !== path.slice(0, path.lastIndexOf('/') + 1)) throw new VaultError('invalid_path');
      if (!equivalent(await this.observe(root, copyPath), expected)) throw new VaultError('uncertain');
      await this.verifyParent(root, copyPath, parent.folder);
      await rename(parent.path, join(fdPath(parent.folder.fd), path.split('/').at(-1)!));
      await parent.folder.sync();
    } finally { await parent.close(); }
  }

  /**
   * Make one empty folder in an existing folder. Anything already with the name, in any letter case as iCloud compares
   * names, is left alone. The folder is made whole or not at all; a failure to sync its parent afterwards is uncertain.
   */
  async makeFolder(root: string, path: string): Promise<'created' | 'exists' | 'occupied'> {
    const parent = await this.parent(root, path);
    try {
      const name = path.split('/').at(-1)!, key = (value: string) => value.normalize('NFC').toLocaleLowerCase('und');
      // The folder is GTD's only when it is the one entry with the name; anything else with it occupies the name.
      const existing = async () => {
        let exact = false, other = false;
        for await (const entry of await opendir(fdPath(parent.folder.fd))) {
          if (key(entry.name) !== key(name)) continue;
          if (entry.name === name && entry.isDirectory()) exact = true; else other = true;
        }
        return other ? 'occupied' as const : exact ? 'exists' as const : null;
      };
      const found = await existing();
      if (found) return found;
      await this.verifyParent(root, path, parent.folder);
      try { await mkdir(parent.path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return await existing() ?? 'occupied';
        throw error;
      }
      try { await parent.folder.sync(); } catch { throw new VaultError('uncertain'); }
      // On a file system that tells letter cases apart, another entry with the name may have come between the check
      // and the make: the folder is not counted as made, and nothing is removed.
      if (await existing() !== 'exists') throw new VaultError('uncertain');
      return 'created';
    } finally { await parent.close(); }
  }

  async syncParent(root: string, path: string) {
    const parent = await this.parent(root, path);
    try { await parent.folder.sync(); } finally { await parent.close(); }
  }

  private async verifyParent(root: string, path: string, folder: FileHandle) {
    const fresh = await this.parent(root, path);
    try {
      if (!identity(await folder.stat(), await fresh.folder.stat())) throw new VaultError('conflict');
    } finally { await fresh.close(); }
  }
}
