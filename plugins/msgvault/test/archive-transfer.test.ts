import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { transferArchiveState } from '../migration/archive-state.mjs';

test('archive transfer refuses sidecars, links and a changed rollback origin', async t => {
  const root = await mkdtemp(join(tmpdir(), 'msgvault-transfer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const old = join(root, 'plugins', 'email');
  const target = join(root, 'plugins', 'msgvault');
  const archive = join(old, 'msgvault', 'account');
  await mkdir(archive, { recursive: true });
  await writeFile(join(old, 'data.db'), 'synthetic-original');
  await writeFile(join(old, 'data.db-wal'), 'synthetic-wal');
  await assert.rejects(transferArchiveState(root, 'forward'), /databaseStillOpen/);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
  await rm(join(old, 'data.db-wal'));

  await symlink(join(old, 'data.db'), join(archive, 'link'));
  await assert.rejects(transferArchiveState(root, 'forward'), /unsupportedEntry/);
  await assert.rejects(lstat(target), { code: 'ENOENT' });
  await rm(join(archive, 'link'));

  const cache = join(archive, 'synthetic.parquet');
  await writeFile(cache, 'synthetic-cache', { mode: 0o600 });
  await transferArchiveState(root, 'forward');
  const destination = join(target, 'msgvault', 'account', 'synthetic.parquet');
  assert.equal((await lstat(destination, { bigint: true })).mtimeNs, (await lstat(cache, { bigint: true })).mtimeNs);
  assert.equal(await readFile(destination, 'utf8'), 'synthetic-cache');

  await writeFile(cache, 'synthetic-legacy-write');
  await assert.rejects(transferArchiveState(root, 'rollback'), /rollbackOriginChanged/);
  assert.equal(await readFile(cache, 'utf8'), 'synthetic-legacy-write');
  assert.equal(await readFile(destination, 'utf8'), 'synthetic-cache');
  assert.equal(await readFile(join(target, 'data.db'), 'utf8'), 'synthetic-original');
});
