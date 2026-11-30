import { createHash } from 'node:crypto';
import type {
  BackupConflict, BackupPlan, BackupSourcePort, OngoingBackupRepositoryPort, SnapshotFile, SourceDelta,
  SourceManifest, SourceManifestStore, SourceSnapshot,
} from './ports.js';

export function fileFingerprint(file: SnapshotFile): string {
  return createHash('sha256').update(file.executable ? '1' : '0').update(file.bytes).digest('hex');
}

export function sourceManifest(snapshot: SourceSnapshot): SourceManifest {
  return {
    identity: snapshot.identity,
    directory: snapshot.directory,
    entries: snapshot.files.map(file => ({ path: file.path, fingerprint: fileFingerprint(file) })),
  };
}

export class SourceBindingChanged extends Error {
  constructor() {
    super('source_binding_changed');
  }
}

export function sourceDelta(previous: SourceManifest, snapshot: SourceSnapshot, next: SourceManifest): SourceDelta {
  if (previous.identity !== next.identity || previous.directory !== next.directory) throw new SourceBindingChanged();
  const former = new Map(previous.entries.map(entry => [entry.path, entry.fingerprint]));
  const current = new Map(next.entries.map(entry => [entry.path, entry.fingerprint]));
  return {
    directory: next.directory,
    upserts: snapshot.files.filter(file => former.get(file.path) !== current.get(file.path)),
    removals: previous.entries.filter(entry => !current.has(entry.path)).map(entry => entry.path),
    previousFingerprints: former,
  };
}

export class SourceManifestMissing extends Error {
  constructor() {
    super('source_manifest_missing');
  }
}

export type DeliveryStatus = BackupConflict | {
  state: 'pending' | 'delivered';
  commit: string;
};

export class BackupRun {
  constructor(
    private readonly plan: BackupPlan,
    private readonly source: BackupSourcePort,
    private readonly repository: OngoingBackupRepositoryPort,
    private readonly manifests: SourceManifestStore,
  ) {}

  async capture(): Promise<void> {
    if (await this.repository.conflictStatus()) return;
    const previous = await this.manifests.load();
    if (!previous) throw new SourceManifestMissing();
    const snapshot = await this.source.capture(this.plan.source, this.plan.exclusions);
    const next = sourceManifest(snapshot);
    const delta = sourceDelta(previous, snapshot, next);
    if (delta.upserts.length === 0 && delta.removals.length === 0) return;
    const upstream = await this.repository.reconcile(this.plan.destination);
    if (upstream.state === 'conflict') return;
    const captured = await this.repository.captureDelta(delta, upstream);
    if (captured && typeof captured !== 'string') return;
    const commit = captured ?? upstream.commit;
    await this.manifests.save(next);
    if (upstream.state === 'ready' && commit !== upstream.remoteCommit) await this.deliver(commit);
  }

  async deliveryStatus(): Promise<DeliveryStatus> {
    const conflict = await this.repository.conflictStatus();
    if (conflict) return conflict;
    const commit = await this.repository.localHead();
    const observed = await this.observeDelivery(commit);
    return { state: observed === 'equal' ? 'delivered' : 'pending', commit };
  }

  async retryDelivery(): Promise<DeliveryStatus> {
    const upstream = await this.repository.reconcile(this.plan.destination);
    if (upstream.state === 'conflict') return upstream;
    const { commit } = upstream;
    if (upstream.state === 'unavailable') return { state: 'pending', commit };
    if (upstream.remoteCommit === commit) return { state: 'delivered', commit };
    return this.deliver(commit);
  }

  private async deliver(commit: string): Promise<DeliveryStatus> {
    try {
      await this.repository.push(this.plan.destination, commit);
      return { state: 'delivered', commit };
    } catch {
      // Read back the destination in case it accepted an interrupted push.
      const observed = await this.observeDelivery(commit);
      return { state: observed === 'equal' ? 'delivered' : 'pending', commit };
    }
  }

  private async observeDelivery(commit: string): Promise<'equal' | 'different' | 'unavailable'> {
    try {
      const remote = await this.repository.remoteHead(this.plan.destination);
      return remote === commit ? 'equal' : 'different';
    } catch {
      return 'unavailable';
    }
  }
}
