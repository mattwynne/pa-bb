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

async function verifyLegacyOrigin(candidate, legacy) {
  const origin = join(candidate, '.email-migration');
  if (!(await stat(origin))?.isFile() || !(await stat(join(legacy, 'data.db')))?.isFile() ||
      await readFile(origin, 'utf8') !== await fingerprint(legacy)) {
    throw new Error('rollbackOriginChanged');
  }
}

async function withArchiveLock(dataDir, operation) {
  const root = join(await realpath(dataDir), 'plugins');
  if (!(await lstat(root)).isDirectory()) throw new Error('unsafeStorageRoot');
  const lock = join(root, '.msgvault-migration-lock');
  await mkdir(lock, { mode: 0o700 });
  try { return await operation(root); }
  finally { await rmdir(lock); }
}

// Call after verifying the active candidate and while the legacy plugin remains disabled.
export async function retainOriginal(dataDir) {
  return withArchiveLock(dataDir, async root => {
    const legacy = join(root, 'email');
    const candidate = join(root, 'msgvault');
    if (!(await stat(legacy))?.isDirectory() || !(await stat(candidate))?.isDirectory()) {
      throw new Error('sourceMissing');
    }
    await verifyLegacyOrigin(candidate, legacy);
    const backup = await mkdtemp(join(root, '..', 'msgvault-recovery-'));
    const retained = join(backup, 'email');
    await rename(legacy, retained);
    await verifyLegacyOrigin(candidate, retained);
    return backup;
  });
}

// Caller must have disabled the installations, drained MsgVault and stopped BB.
// This transfers only plugin-owned state. BB's host database is never opened.
export async function transferArchiveState(dataDir, direction) {
  if (!['forward', 'rollback', 'rollback-move'].includes(direction)) throw new Error('invalidDirection');
  return withArchiveLock(dataDir, async root => {
    const forward = direction === 'forward';
    const source = join(root, forward ? 'email' : 'msgvault');
    const target = join(root, forward ? 'msgvault' : 'email');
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
    if (!forward) await verifyLegacyOrigin(source, target);
    const work = await mkdtemp(join(root, '.msgvault-migration-'));
    const staged = direction === 'rollback-move' ? source : join(work, 'verified-copy');
    if (staged !== source) {
      const before = await fingerprint(source);
      await mkdir(staged, { mode: 0o700 });
      for (const name of stateEntries) {
        const path = join(source, name);
        if (!await stat(path)) continue;
        // MsgVault verifies the analytics file mtimes at nanosecond precision.
        await execute('cp', ['-pPR', path, join(staged, name)], { maxBuffer: 16 * 1024 });
      }
      if (before !== await fingerprint(staged)) throw new Error('verificationFailed');
      if (forward) {
        await writeFile(join(staged, '.email-migration'), before, { mode: 0o600, flag: 'wx' });
      }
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
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [offline, direction, dataDir, ...extra] = process.argv.slice(2);
  if (!dataDir || extra.length ||
      !(offline === '--offline' && ['forward', 'rollback', 'rollback-move'].includes(direction) ||
        offline === '--legacy-disabled' && direction === 'retain-original')) {
    console.error('Usage: node archive-state.mjs --offline forward|rollback|rollback-move <BB data directory>');
    console.error('       node archive-state.mjs --legacy-disabled retain-original <BB data directory>');
    process.exitCode = 2;
  } else {
    try {
      if (direction === 'retain-original') {
        console.log(await retainOriginal(dataDir));
      } else {
        await transferArchiveState(dataDir, direction);
        console.log('Verified MsgVault archive transfer completed.');
      }
    } catch (error) {
      const known = ['unsafeStorageRoot', 'sourceMissing', 'destinationExists', 'rollbackOriginalMissing', 'rollbackOriginChanged',
        'databaseStillOpen', 'verificationFailed', 'unsupportedEntry'];
      const category = known.includes(error.message) ? error.message : 'filesystem';
      console.error('MsgVault archive transfer stopped (' + category + '). Inspect both plugin data locations before continuing.');
      process.exitCode = 1;
    }
  }
}
