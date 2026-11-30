import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GitCheckout } from '../adapters/git-checkout.js';
import { LocalFolderSource } from '../adapters/local-folder.js';
import { BackupSetup } from '../core/setup.js';

test('the first backup extends the reviewed tip and retains remote-only files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'git-backup-baseline-'));
  const source = join(directory, 'source'), seed = join(directory, 'seed'), remote = join(directory, 'remote.git');
  const git = (cwd: string, ...args: string[]) => execFileSync('git',
    ['-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    await Promise.all([mkdir(source), mkdir(seed), mkdir(remote)]);
    git(seed, 'init', '-b', 'main');
    git(remote, 'init', '--bare');
    await writeFile(join(seed, 'edited.md'), 'before');
    await writeFile(join(seed, 'same.md'), 'same');
    await writeFile(join(seed, 'remote.md'), 'keep');
    git(seed, 'add', '.');
    git(seed, 'commit', '-m', 'Baseline');
    git(seed, 'push', remote, 'main');
    const baseline = git(seed, 'rev-parse', 'HEAD');
    await writeFile(join(source, 'edited.md'), 'after');
    await writeFile(join(source, 'same.md'), 'same');
    await writeFile(join(source, 'new.md'), 'added');

    const repository = new GitCheckout(join(directory, 'backup'));
    const setup = new BackupSetup(new LocalFolderSource(), repository, { async load() { return undefined; }, async save() {} });
    const preview = await setup.review({ source: { kind: 'folder', path: source }, destination: { remote, branch: 'main' }, exclusions: [] });
    assert.deepEqual(preview.changes, { baseline, added: ['new.md'], modified: ['edited.md'], retained: 1 });
    assert.equal(git(remote, 'rev-parse', 'main'), baseline);
    const pushed = await setup.enable(preview.id);
    assert.equal(git(remote, 'rev-parse', 'main'), pushed);
    assert.equal(git(remote, 'rev-parse', 'main^'), baseline);
    assert.equal(git(remote, 'show', 'main:remote.md'), 'keep');
    assert.equal(git(remote, 'diff', '--name-status', 'main^', 'main'), 'M\tedited.md\nA\tnew.md');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
