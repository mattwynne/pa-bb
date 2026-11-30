import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { After, Given, Then, When, World } from '@cucumber/cucumber';
import { GitCheckout } from '../../adapters/git-checkout.js';
import { LocalFolderSource } from '../../adapters/local-folder.js';
import { SourceManifestFile } from '../../adapters/source-manifest-file.js';
import type { BackupPlan } from '../../core/ports.js';
import { BackupSetup, type BackupPreview } from '../../core/setup.js';

interface SnapshotWorld extends World {
  root: string;
  plan: BackupPlan;
  setup: BackupSetup;
  preview: BackupPreview;
  originalFiles: Record<string, string>;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

Given('a local folder containing {string} and an excluded file {string}', async function (this: SnapshotWorld, included: string, excluded: string) {
  this.root = await mkdtemp(join(tmpdir(), 'git-backup-spec-'));
  const source = join(this.root, 'source');
  await mkdir(source);
  this.originalFiles = { [included]: 'Welcome to the folder.\n', [excluded]: 'Local scratch.\n' };
  for (const [path, contents] of Object.entries(this.originalFiles)) {
    await writeFile(join(source, path), contents);
  }
  this.plan = {
    source: { kind: 'folder', path: source },
    destination: { remote: join(this.root, 'remote.git'), branch: 'main' },
    exclusions: [excluded],
  };
  this.setup = new BackupSetup(new LocalFolderSource(), new GitCheckout(join(this.root, 'checkout')),
    new SourceManifestFile(join(this.root, 'source-manifest.json')));
});

Given('a private Git destination with an empty backup branch', async function (this: SnapshotWorld) {
  await mkdir(this.plan.destination.remote, { mode: 0o700 });
  git(this.plan.destination.remote, 'init', '--bare', '--initial-branch', this.plan.destination.branch);
});

When('I review the proposed backup', async function (this: SnapshotWorld) {
  this.preview = await this.setup.review(this.plan);
});

Then('the proposal identifies the destination branch and includes only {string}', function (this: SnapshotWorld, expected: string) {
  assert.deepEqual(this.preview.destination, this.plan.destination);
  assert.deepEqual(this.preview.includedPaths, [expected]);
});

Then('the destination has no backup commits', function (this: SnapshotWorld) {
  assert.equal(git(this.plan.destination.remote, 'for-each-ref', 'refs/heads'), '');
});

When('I enable the reviewed backup', async function (this: SnapshotWorld) {
  await this.setup.enable(this.preview.id);
});

Then('the destination contains a snapshot with only {string}', function (this: SnapshotWorld, expected: string) {
  const { remote, branch } = this.plan.destination;
  assert.equal(git(remote, 'ls-tree', '-r', '--name-only', branch), expected);
  assert.equal(git(remote, 'rev-list', '--count', branch), '1');
  const contents = execFileSync('git', ['-C', remote, 'show', `${branch}:${expected}`], { encoding: 'utf8' });
  assert.equal(contents, this.originalFiles[expected]);
});

Then('the source folder is unchanged', async function (this: SnapshotWorld) {
  assert.equal(this.plan.source.kind, 'folder');
  const source = this.plan.source.path;
  assert.deepEqual((await readdir(source)).sort(), Object.keys(this.originalFiles).sort());
  for (const [path, contents] of Object.entries(this.originalFiles)) {
    assert.equal(await readFile(join(source, path), 'utf8'), contents);
  }
});

After(async function (this: SnapshotWorld) {
  if (this.root) await rm(this.root, { recursive: true, force: true });
});
