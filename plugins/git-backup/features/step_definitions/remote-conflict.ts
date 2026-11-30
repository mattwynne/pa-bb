import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Given, Then, When, type World } from '@cucumber/cucumber';
import { GitCheckout } from '../../adapters/git-checkout.js';
import { LocalFolderSource } from '../../adapters/local-folder.js';
import { SourceManifestFile } from '../../adapters/source-manifest-file.js';
import { BackupRun } from '../../core/backup-run.js';
import { conflictFilename } from '../../adapters/conflict-evidence.js';
import type { BackupPlan } from '../../core/ports.js';
import { BackupSetup } from '../../core/setup.js';

interface ConflictWorld extends World {
  root: string;
  sourcePath: string;
  remotePath: string;
  checkoutPath: string;
  remoteCommit: string;
  restart: () => BackupRun;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

Given('the remote and the source have changed the same note incompatibly', async function (this: ConflictWorld) {
  this.root = await mkdtemp(join(tmpdir(), 'git-backup-conflict-'));
  this.sourcePath = join(this.root, 'source');
  this.remotePath = join(this.root, 'remote.git');
  this.checkoutPath = join(this.root, 'checkout');
  const writer = join(this.root, 'remote-writer');
  await mkdir(this.sourcePath);
  await mkdir(this.remotePath);
  const plan: BackupPlan = {
    source: { kind: 'folder', path: this.sourcePath },
    destination: { remote: this.remotePath, branch: 'main' },
    exclusions: [],
  };
  const manifestPath = join(this.root, 'source-manifest.json');
  await writeFile(join(this.sourcePath, 'shared.md'), 'Original\n');
  git(this.remotePath, 'init', '--bare', '--initial-branch', 'main');
  const setup = new BackupSetup(new LocalFolderSource(), new GitCheckout(this.checkoutPath), new SourceManifestFile(manifestPath));
  await setup.enable((await setup.review(plan)).id);
  this.restart = () => new BackupRun(plan, new LocalFolderSource(), new GitCheckout(this.checkoutPath), new SourceManifestFile(manifestPath));

  git(this.root, 'clone', '--quiet', this.remotePath, writer);
  await writeFile(join(writer, 'shared.md'), 'Written at remote\n');
  git(writer, 'add', '--', 'shared.md');
  git(writer, 'commit', '--quiet', '-m', 'Remote edit');
  git(writer, 'push', '--quiet', 'origin', 'main');
  this.remoteCommit = git(this.remotePath, 'rev-parse', 'main');
  await writeFile(join(this.sourcePath, 'shared.md'), 'Written at source\n');
});

When('the backup runs', async function (this: ConflictWorld) {
  await this.restart().capture();
});

Then('both versions remain recoverable', async function (this: ConflictWorld) {
  assert.equal(git(this.remotePath, 'rev-parse', 'main'), this.remoteCommit);
  assert.equal(git(this.checkoutPath, 'show', 'refs/git-backup/conflict/upstream:shared.md'), 'Written at remote');
  assert.equal(await readFile(join(this.sourcePath, 'shared.md'), 'utf8'), 'Written at source\n');
  await writeFile(join(this.sourcePath, 'shared.md'), 'An edit after the conflict\n');
  const evidence = await readFile(join(this.checkoutPath, '.git', conflictFilename), 'utf8');
  const retained = JSON.parse(evidence.split('\n')[1]);
  assert.equal(Buffer.from(retained.base64, 'base64').toString(), 'Written at source\n');
  assert.equal(retained.path, 'shared.md');
});

Then('delivery reports a conflict that needs review', async function (this: ConflictWorld) {
  const worker = this.restart();
  assert.equal((await worker.deliveryStatus()).state, 'conflict');
  assert.equal((await worker.retryDelivery()).state, 'conflict');
  assert.equal(git(this.remotePath, 'rev-parse', 'main'), this.remoteCommit);
});

Then('the source folder is unchanged by reconciliation', async function (this: ConflictWorld) {
  const paths = (await readdir(this.sourcePath)).sort();
  if (!this.restart) {
    assert.deepEqual(paths, ['remote.md', 'source.md', 'unpublished.md']);
    assert.equal(await readFile(join(this.sourcePath, 'remote.md'), 'utf8'), 'Original\n');
    assert.equal(await readFile(join(this.sourcePath, 'unpublished.md'), 'utf8'), 'Captured offline\n');
    assert.equal(await readFile(join(this.sourcePath, 'source.md'), 'utf8'), 'Written at source\n');
    return;
  }
  assert.deepEqual(paths, ['shared.md']);
  assert.equal(await readFile(join(this.sourcePath, 'shared.md'), 'utf8'), 'An edit after the conflict\n');
});
