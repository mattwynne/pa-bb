export type FolderBackupSource = { kind: 'folder'; path: string };
export type VaultBackupSource = { kind: 'vault'; vaultId: string; root: string };
export type BackupSource = FolderBackupSource | VaultBackupSource;

export type GitDestination = {
  remote: string;
  branch: string;
};

export type BackupPlan = {
  source: BackupSource;
  destination: GitDestination;
  exclusions: readonly string[];
};

export type SnapshotFile = {
  path: string;
  bytes: Uint8Array;
  executable: boolean;
};

export type SourceSnapshot = {
  identity: string;
  directory: string;
  files: readonly SnapshotFile[];
};

export interface BackupSourcePort {
  capture(source: BackupSource, exclusions: readonly string[]): Promise<SourceSnapshot>;
}

export type ExistingBranchChanges = {
  added: readonly string[];
  modified: readonly string[];
  retained: number;
};

export interface BackupRepositoryPort {
  remoteHead(destination: GitDestination): Promise<string | null>;
  compareBaseline(destination: GitDestination, baseline: string, snapshot: SourceSnapshot): Promise<ExistingBranchChanges>;
  firstSnapshot(destination: GitDestination, snapshot: SourceSnapshot, baseline: string | null): Promise<string>;
  push(destination: GitDestination): Promise<void>;
}

export type SourceManifest = {
  identity: string;
  directory: string;
  entries: ReadonlyArray<{ path: string; fingerprint: string }>;
};

export interface SourceManifestStore {
  load(): Promise<SourceManifest | undefined>;
  save(manifest: SourceManifest): Promise<void>;
}

export type SourceDelta = {
  directory: string;
  upserts: readonly SnapshotFile[];
  removals: readonly string[];
  previousFingerprints: ReadonlyMap<string, string>;
};

export type BackupConflict = {
  state: 'conflict';
  reason: 'source_overlap' | 'remote_history';
  commit: string;
  remoteCommit: string | null;
};

export type Reconciliation =
  | { state: 'ready'; commit: string; remoteCommit: string | null }
  | { state: 'unavailable'; commit: string }
  | BackupConflict;

export interface OngoingBackupRepositoryPort {
  reconcile(destination: GitDestination): Promise<Reconciliation>;
  conflictStatus(): Promise<BackupConflict | undefined>;
  captureDelta(delta: SourceDelta, upstream: Exclude<Reconciliation, BackupConflict>): Promise<string | null | BackupConflict>;
  localHead(): Promise<string>;
  remoteHead(destination: GitDestination): Promise<string | null>;
  push(destination: GitDestination, commit: string): Promise<void>;
}
