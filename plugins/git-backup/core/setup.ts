import { createHash, randomUUID } from 'node:crypto';
import { sourceManifest } from './backup-run.js';
import type { BackupPlan, BackupRepositoryPort, BackupSourcePort, ExistingBranchChanges, GitDestination, SourceManifestStore, SourceSnapshot } from './ports.js';

export type BackupPreview = {
  id: string;
  destination: GitDestination;
  includedPaths: readonly string[];
  exclusions: readonly string[];
  changes?: ExistingBranchChanges & { baseline: string };
};

type ReviewedBackup = {
  id: string;
  plan: BackupPlan;
  fingerprint: string;
  baseline: string | null;
};

export class BackupSetupError extends Error {
  constructor(readonly code: 'review_required' | 'source_changed' | 'destination_changed') {
    super(code);
  }
}

export function snapshotFingerprint(snapshot: SourceSnapshot): string {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([snapshot.identity, snapshot.directory]));
  for (const file of snapshot.files) {
    const contents = createHash('sha256').update(file.bytes).digest('hex');
    hash.update(JSON.stringify([file.path, file.executable, contents]));
  }
  return hash.digest('hex');
}

export class BackupSetup {
  private reviewed?: ReviewedBackup;

  constructor(
    private readonly source: BackupSourcePort,
    private readonly repository: BackupRepositoryPort,
    private readonly manifests: SourceManifestStore,
  ) {}

  async review(plan: BackupPlan): Promise<BackupPreview> {
    const selected = structuredClone(plan);
    const snapshot = await this.source.capture(selected.source, selected.exclusions);
    const baseline = await this.repository.remoteHead(selected.destination);
    const changes = baseline === null ? undefined :
      { baseline, ...await this.repository.compareBaseline(selected.destination, baseline, snapshot) };

    const id = randomUUID();
    this.reviewed = { id, plan: selected, fingerprint: snapshotFingerprint(snapshot), baseline };
    return {
      id,
      destination: { ...selected.destination },
      includedPaths: snapshot.files.map(file => file.path),
      exclusions: [...selected.exclusions],
      ...(changes ? { changes } : {}),
    };
  }

  async enable(previewId: string): Promise<string> {
    const selected = this.reviewed;
    if (!selected || selected.id !== previewId) throw new BackupSetupError('review_required');
    this.reviewed = undefined;

    const { plan, fingerprint, baseline } = selected;
    const snapshot = await this.source.capture(plan.source, plan.exclusions);
    if (snapshotFingerprint(snapshot) !== fingerprint) throw new BackupSetupError('source_changed');
    if (await this.repository.remoteHead(plan.destination) !== baseline) {
      throw new BackupSetupError('destination_changed');
    }

    const commit = await this.repository.firstSnapshot(plan.destination, snapshot, baseline);
    await this.manifests.save(sourceManifest(snapshot));
    await this.repository.push(plan.destination);
    return commit;
  }
}
