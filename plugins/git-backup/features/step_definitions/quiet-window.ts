import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Given, Then, When, type World } from '@cucumber/cucumber';
import { GitCheckout } from '../../adapters/git-checkout.js';
import { LocalFolderSource } from '../../adapters/local-folder.js';
import { SourceManifestFile } from '../../adapters/source-manifest-file.js';
import type { BackupPlan } from '../../core/ports.js';
import { BackupSetup } from '../../core/setup.js';
import { BackupRun } from '../../core/backup-run.js';
import { QuietWindow } from '../../core/quiet-window.js';

interface QuietWorld extends World {
  root: string;
  sourcePath: string;
  plan: BackupPlan;
  scheduler: QuietWindow;
  time: number;
  lastChange: number;
  restart(): Promise<void>;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

Given('an enabled backup with a successful snapshot', async function (this: QuietWorld) {
  this.root = await mkdtemp(join(tmpdir(), 'git-backup-quiet-'));
  this.sourcePath = join(this.root, 'source');
  const remote = join(this.root, 'remote.git');
  const source = new LocalFolderSource();
  const repositoryPath = join(this.root, 'checkout');
  const manifestPath = join(this.root, 'source-manifest.json');
  this.plan = { source: { kind: 'folder', path: this.sourcePath }, destination: { remote, branch: 'main' }, exclusions: [] };
  await mkdir(this.sourcePath);
  await mkdir(remote);
  await writeFile(join(this.sourcePath, 'Plan.md'), 'Original\n');
  await writeFile(join(this.sourcePath, 'Old.md'), 'To be deleted\n');
  git(remote, 'init', '--bare', '--initial-branch', 'main');
  const setup = new BackupSetup(source, new GitCheckout(repositoryPath), new SourceManifestFile(manifestPath));
  await setup.enable((await setup.review(this.plan)).id);
  this.restart = async () => {
    const run = new BackupRun(this.plan, new LocalFolderSource(),
      new GitCheckout(repositoryPath), new SourceManifestFile(manifestPath));
    this.time = 0;
    this.scheduler = new QuietWindow({ now: () => this.time }, () => run.capture());
    this.scheduler.start();
    await this.scheduler.runDue();
  };
  await this.restart();
});

When('an included file changes and another is deleted {int} seconds later', async function (this: QuietWorld, delay: number) {
  await writeFile(join(this.sourcePath, 'Plan.md'), 'Changed\n');
  this.scheduler.changed();
  this.time += delay * 1000;
  await rm(join(this.sourcePath, 'Old.md'));
  this.lastChange = this.time;
  this.scheduler.changed();
});

Then('no new snapshot is taken during the next {int} seconds', async function (this: QuietWorld, delay: number) {
  this.time += delay * 1000;
  await this.scheduler.runDue();
  assert.equal(git(this.plan.destination.remote, 'rev-list', '--count', 'main'), '1');
});

When('the folder has been quiet for {int} seconds', async function (this: QuietWorld, seconds: number) {
  this.time = this.lastChange + seconds * 1000;
  await this.scheduler.runDue();
});

Then('one new snapshot records both changes', function (this: QuietWorld) {
  const remote = this.plan.destination.remote;
  assert.equal(git(remote, 'rev-list', '--count', 'main'), '2');
  assert.equal(git(remote, 'ls-tree', '-r', '--name-only', 'main'), 'Plan.md');
  assert.equal(git(remote, 'show', 'main:Plan.md'), 'Changed');
});

When('included files keep changing with less than {int} seconds between changes', async function (this: QuietWorld, quietSeconds: number) {
  const interval = (quietSeconds - 10) * 1000;
  for (let elapsed = 0; elapsed < 600_000; elapsed += interval) {
    this.time = elapsed;
    await writeFile(join(this.sourcePath, 'Plan.md'), `Continuing edit ${elapsed}\n`);
    this.scheduler.changed();
    await this.scheduler.runDue();
  }
  assert.equal(git(this.plan.destination.remote, 'rev-list', '--count', 'main'), '1');
});

Then('a new snapshot is taken after {int} minutes', async function (this: QuietWorld, minutes: number) {
  this.time = minutes * 60_000;
  await this.scheduler.runDue();
  assert.equal(git(this.plan.destination.remote, 'rev-list', '--count', 'main'), '2');
  assert.equal(git(this.plan.destination.remote, 'show', 'main:Plan.md'), 'Continuing edit 550000');
});

When('a file changes without a notification', async function (this: QuietWorld) {
  await writeFile(join(this.sourcePath, 'Plan.md'), 'Missed notification\n');
});

Then('the next periodic scan captures the change', async function (this: QuietWorld) {
  const due = this.scheduler.nextDueAt;
  assert.notEqual(due, undefined);
  this.time = due!;
  await this.scheduler.runDue();
  assert.equal(git(this.plan.destination.remote, 'rev-list', '--count', 'main'), '3');
  assert.equal(git(this.plan.destination.remote, 'show', 'main:Plan.md'), 'Missed notification');
});

When('another edit occurs while the backup service is stopped', async function (this: QuietWorld) {
  await writeFile(join(this.sourcePath, 'Plan.md'), 'Edited while stopped\n');
});

Then('it is captured after the service restarts', async function (this: QuietWorld) {
  await this.restart();
  assert.equal(git(this.plan.destination.remote, 'rev-list', '--count', 'main'), '4');
  assert.equal(git(this.plan.destination.remote, 'show', 'main:Plan.md'), 'Edited while stopped');
});

Then('a later scan of the same files creates no additional commit', async function (this: QuietWorld) {
  const due = this.scheduler.nextDueAt;
  assert.notEqual(due, undefined);
  this.time = due!;
  await this.scheduler.runDue();
  assert.equal(git(this.plan.destination.remote, 'rev-list', '--count', 'main'), '4');
});
