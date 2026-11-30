import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Given, Then, When, type World } from '@cucumber/cucumber';
import { GitCheckout } from '../../adapters/git-checkout.js';
import { LocalFolderSource } from '../../adapters/local-folder.js';
import { SourceManifestFile } from '../../adapters/source-manifest-file.js';
import { BackupRun } from '../../core/backup-run.js';
import type { BackupPlan } from '../../core/ports.js';
import { BackupSetup } from '../../core/setup.js';

interface ReconcileWorld extends World {
  root: string;
  sourcePath: string;
  remotePath: string;
  checkoutPath: string;
  remoteCommit: string;
  unpublishedCommit: string;
  run: BackupRun;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

Given('the remote contains an edit absent from the source folder', async function (this: ReconcileWorld) {
  this.root = await mkdtemp(join(tmpdir(), 'git-backup-reconcile-'));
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
  for (const file of ['remote.md', 'unpublished.md', 'source.md']) {
    await writeFile(join(this.sourcePath, file), 'Original\n');
  }
  git(this.remotePath, 'init', '--bare', '--initial-branch', 'main');
  const source = new LocalFolderSource();
  const checkout = new GitCheckout(this.checkoutPath);
  const manifests = new SourceManifestFile(join(this.root, 'source-manifest.json'));
  const setup = new BackupSetup(source, checkout, manifests);
  await setup.enable((await setup.review(plan)).id);
  this.run = new BackupRun(plan, source, checkout, manifests);

  git(this.root, 'clone', '--quiet', this.remotePath, writer);
  await writeFile(join(writer, 'remote.md'), 'Written at remote\n');
  git(writer, 'add', '--', 'remote.md');
  git(writer, 'commit', '--quiet', '-m', 'Remote edit');
  git(writer, 'push', '--quiet', 'origin', 'main');
  this.remoteCommit = git(this.remotePath, 'rev-parse', 'main');
});

Given('the backup has an unpublished commit for a different file', async function (this: ReconcileWorld) {
  const offline = join(this.root, 'offline.git');
  await rename(this.remotePath, offline);
  try {
    await writeFile(join(this.sourcePath, 'unpublished.md'), 'Captured offline\n');
    await this.run.capture();
    this.unpublishedCommit = git(this.checkoutPath, 'rev-parse', 'HEAD');
  } finally {
    await rename(offline, this.remotePath);
  }
});

When('the source changes another file and the backup runs', async function (this: ReconcileWorld) {
  await writeFile(join(this.sourcePath, 'source.md'), 'Written at source\n');
  await this.run.capture();
});

Then('the delivered history contains all three edits', async function (this: ReconcileWorld) {
  assert.equal(git(this.remotePath, 'show', 'main:remote.md'), 'Written at remote');
  assert.equal(git(this.remotePath, 'show', 'main:unpublished.md'), 'Captured offline');
  assert.equal(git(this.remotePath, 'show', 'main:source.md'), 'Written at source');
  assert.equal(git(this.remotePath, 'rev-parse', 'main~2'), this.remoteCommit);
  assert.notEqual(git(this.remotePath, 'rev-parse', 'main~1'), this.unpublishedCommit);
  assert.equal(git(this.remotePath, 'show', 'main~1:source.md'), 'Original');
});
