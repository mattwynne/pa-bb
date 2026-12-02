import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rmdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const stateEntries = ['data.db', 'msgvault', 'secrets'];

async function stat(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}

async function fingerprint(directory) {
  const hash = createHash('sha256');
  async function visit(relative) {
    const path = join(directory, relative);
    const entry = await lstat(path, { bigint: true });
    if (!entry.isFile() && !entry.isDirectory()) throw new Error('unsupportedEntry');
    hash.update(JSON.stringify([relative, String(entry.mode)]));
    if (entry.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await visit(join(relative, name));
    } else {
      hash.update(JSON.stringify([String(entry.size), String(entry.mtimeNs), await digest(path)]));
    }
  }
  for (const name of stateEntries) {
    if (await stat(join(directory, name))) await visit(name);
  }
  return hash.digest('hex');
}

// Caller must have disabled the installations, drained MsgVault and stopped BB.
// This moves only plugin-owned state. BB's host database is never opened.
export async function transferArchiveState(dataDir, direction) {
  if (direction !== 'forward' && direction !== 'rollback') throw new Error('invalidDirection');
  const root = join(await realpath(dataDir), 'plugins');
  if (!(await lstat(root)).isDirectory()) throw new Error('unsafeStorageRoot');
  const forward = direction === 'forward';
  const source = join(root, forward ? 'email' : 'msgvault');
  const target = join(root, forward ? 'msgvault' : 'email');
  const receipt = '.email-migration';
  const lock = join(root, '.msgvault-migration-lock');
  await mkdir(lock, { mode: 0o700 });
  try {
    if (!(await stat(source))?.isDirectory() || !(await stat(join(source, 'data.db')))?.isFile()) {
      throw new Error('sourceMissing');
    }
    const targetEntry = await stat(target);
    if (forward && targetEntry) throw new Error('destinationExists');
    if (!forward && !targetEntry?.isDirectory()) throw new Error('rollbackOriginalMissing');
    // BB closes its plugin-owned SQLite handle on disable. A nonempty WAL
    // here means that the operator needs to recheck the shutdown.
    for (const path of [source, ...(targetEntry ? [target] : [])]) {
      const wal = await stat(join(path, 'data.db-wal'));
      if (wal && (!wal.isFile() || wal.size !== 0)) throw new Error('databaseStillOpen');
      if (await stat(join(path, 'data.db-shm'))) throw new Error('databaseStillOpen');
    }
    if (!forward) {
      const origin = join(source, receipt);
      const oldDb = join(target, 'data.db');
      if (!(await stat(origin))?.isFile() || !(await stat(oldDb))?.isFile() ||
          await readFile(origin, 'utf8') !== await fingerprint(target)) {
        throw new Error('rollbackOriginChanged');
      }
    }
    const before = await fingerprint(source);
    const work = await mkdtemp(join(root, '.msgvault-migration-'));
    const staged = join(work, 'verified-copy');
    await mkdir(staged, { mode: 0o700 });
    for (const name of stateEntries) {
      const path = join(source, name);
      if (!await stat(path)) continue;
      // MsgVault's analytics manifest compares file mtimes at nanosecond
      // precision. Node's timestamp-preserving copy loses that precision.
      await execute('cp', ['-pPR', path, join(staged, name)], { maxBuffer: 16 * 1024 });
    }
    if (before !== await fingerprint(staged)) throw new Error('verificationFailed');
    if (forward) {
      await writeFile(join(staged, receipt), before, { mode: 0o600, flag: 'wx' });
    }
    // Preserve the original installation's directory when rolling back newer
    // changes. Keep it beside the staged copy for interrupted recovery.
    if (targetEntry) await rename(target, join(work, 'original-email'));
    try {
      await rename(staged, target);
    } catch (error) {
      if (targetEntry && !await stat(target)) await rename(join(work, 'original-email'), target);
      throw error;
    }
    if (forward) await rmdir(work);
  } finally {
    await rmdir(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [offline, direction, dataDir, ...extra] = process.argv.slice(2);
  if (offline !== '--offline' || !dataDir || extra.length || !['forward', 'rollback'].includes(direction)) {
    console.error('Usage: node archive-state.mjs --offline forward|rollback <BB data directory>');
    process.exitCode = 2;
  } else {
    try {
      await transferArchiveState(dataDir, direction);
      console.log('Verified MsgVault archive copy published.');
    } catch (error) {
      const known = ['unsafeStorageRoot', 'sourceMissing', 'destinationExists', 'rollbackOriginalMissing', 'rollbackOriginChanged',
        'databaseStillOpen', 'verificationFailed', 'unsupportedEntry'];
      const category = known.includes(error.message) ? error.message : 'filesystem';
      console.error('MsgVault archive transfer stopped (' + category + '). Inspect both plugin data locations before continuing.');
      process.exitCode = 1;
    }
  }
}
