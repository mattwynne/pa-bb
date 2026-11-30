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

interface DeliveryWorld extends World {
  root: string;
  sourcePath: string;
  destinationPath: string;
  offlinePath: string;
  checkoutPath: string;
  makeRun(): BackupRun;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

Given('an enabled backup whose remote is temporarily unavailable', async function (this: DeliveryWorld) {
  this.root = await mkdtemp(join(tmpdir(), 'git-backup-delivery-'));
  this.sourcePath = join(this.root, 'source');
  this.destinationPath = join(this.root, 'remote.git');
  this.offlinePath = join(this.root, 'offline.git');
  this.checkoutPath = join(this.root, 'checkout');
  const manifest = join(this.root, 'source-manifest.json');
  const plan: BackupPlan = {
    source: { kind: 'folder', path: this.sourcePath },
    destination: { remote: this.destinationPath, branch: 'main' },
    exclusions: [],
  };
  await mkdir(this.sourcePath);
  await writeFile(join(this.sourcePath, 'Plan.md'), 'Original\n');
  await mkdir(this.destinationPath);
  git(this.destinationPath, 'init', '--bare', '--initial-branch', 'main');
  const setup = new BackupSetup(new LocalFolderSource(), new GitCheckout(this.checkoutPath),
    new SourceManifestFile(manifest));
  await setup.enable((await setup.review(plan)).id);
  await rename(this.destinationPath, this.offlinePath);

  this.makeRun = () => new BackupRun(plan, new LocalFolderSource(), new GitCheckout(this.checkoutPath),
    new SourceManifestFile(manifest));
});

When('a changed folder is captured', async function (this: DeliveryWorld) {
  await writeFile(join(this.sourcePath, 'Plan.md'), 'Captured while offline\n');
  await this.makeRun().capture();
});

Then('the new snapshot is available locally and delivery is pending', async function (this: DeliveryWorld) {
  const local = git(this.checkoutPath, 'rev-parse', 'HEAD');
  assert.equal(git(this.checkoutPath, 'show', 'HEAD:Plan.md'), 'Captured while offline');
  assert.equal(git(this.offlinePath, 'show', 'main:Plan.md'), 'Original');
  assert.deepEqual(await this.makeRun().deliveryStatus(), { state: 'pending', commit: local });
});

When('the destination becomes available again', async function (this: DeliveryWorld) {
  await rename(this.offlinePath, this.destinationPath);
  await this.makeRun().retryDelivery();
});

Then('the snapshot is delivered without requiring another source edit', async function (this: DeliveryWorld) {
  const local = git(this.checkoutPath, 'rev-parse', 'HEAD');
  assert.equal(git(this.destinationPath, 'rev-parse', 'main'), local);
  assert.equal(git(this.destinationPath, 'rev-list', '--count', 'main'), '2');
  assert.deepEqual(await this.makeRun().deliveryStatus(), { state: 'delivered', commit: local });
});
