import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { After, Given, Then, When, World } from '@cucumber/cucumber';
import { GitCheckout } from '../../adapters/git-checkout.js';
import { BackupSources, type VaultDirectoryPort } from '../../adapters/backup-sources.js';
import { SourceManifestFile } from '../../adapters/source-manifest-file.js';
import { BackupRun } from '../../core/backup-run.js';
import type { BackupPlan } from '../../core/ports.js';
import { BackupSetup } from '../../core/setup.js';

interface VaultWorld extends World {
  vaultFixture?: string;
  vaultPlan: BackupPlan;
  vaultSetup: BackupSetup;
  vaultRun: BackupRun;
  vaultAvailable: boolean;
  sourceFailure: unknown;
  deliveredTip: string;
}

function git(directory: string, ...args: string[]): string {
  return execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
}

Given('a connected Obsidian vault named {string} with a local copy', async function (this: VaultWorld, name: string) {
  this.vaultFixture = await mkdtemp(join(tmpdir(), 'git-backup-vault-'));
  this.vaultAvailable = true;
  const selectedRoot = 'Current/' + name;
  const selected = join(this.vaultFixture, 'mirror', selectedRoot);
  const other = join(this.vaultFixture, 'mirror', 'Archive', name);
  await mkdir(selected, { recursive: true });
  await mkdir(other, { recursive: true });
  await writeFile(join(selected, 'Findings.md'), '# Current findings\n');
  await writeFile(join(other, 'Old notes.md'), '# Old notes\n');

  const vaults: VaultDirectoryPort = {
    resolve: async (vault) => {
      const path = vault.vaultId === 'mirror-1' && vault.root === selectedRoot
        ? (this.vaultAvailable ? selected : null)
        : other;
      if (!path) return null;
      const { dev, ino } = await stat(path, { bigint: true });
      return { directory: path, rootDev: String(dev), rootIno: String(ino) };
    },
  };
  const remote = join(this.vaultFixture, 'remote.git');
  await mkdir(remote);
  git(remote, 'init', '--bare', '--initial-branch', 'main');
  this.vaultPlan = {
    source: { kind: 'vault', vaultId: 'mirror-1', root: selectedRoot },
    destination: { remote, branch: 'main' },
    exclusions: [],
  };
  const source = new BackupSources(vaults);
  const repository = new GitCheckout(join(this.vaultFixture, 'checkout'));
  const manifests = new SourceManifestFile(join(this.vaultFixture, 'manifest.json'));
  this.vaultSetup = new BackupSetup(source, repository, manifests);
  this.vaultRun = new BackupRun(this.vaultPlan, source, repository, manifests);
});

When('I back up the connected vault', async function (this: VaultWorld) {
  const preview = await this.vaultSetup.review(this.vaultPlan);
  await this.vaultSetup.enable(preview.id);
});

Then('its local files are captured for the selected destination', function (this: VaultWorld) {
  const { remote, branch } = this.vaultPlan.destination;
  assert.equal(git(remote, 'ls-tree', '-r', '--name-only', branch), 'Findings.md');
  assert.equal(git(remote, 'show', branch + ':Findings.md'), '# Current findings');
  this.deliveredTip = git(remote, 'rev-parse', branch);
});

When('that vault becomes unavailable', async function (this: VaultWorld) {
  this.vaultAvailable = false;
  try { await this.vaultRun.capture(); }
  catch (error) { this.sourceFailure = error; }
});

Then('the backup reports that its source is unavailable', function (this: VaultWorld) {
  assert.ok(this.sourceFailure instanceof Error);
  assert.equal(this.sourceFailure.message, 'source_unavailable');
});

Then('the previous backup remains available', function (this: VaultWorld) {
  const { remote, branch } = this.vaultPlan.destination;
  assert.equal(git(remote, 'rev-parse', branch), this.deliveredTip);
  assert.equal(git(remote, 'show', branch + ':Findings.md'), '# Current findings');
});

After(async function (this: VaultWorld) {
  if (this.vaultFixture) await rm(this.vaultFixture, { recursive: true, force: true });
});
