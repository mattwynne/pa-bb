import { isAbsolute } from 'node:path';
import type { BackupSource, BackupSourcePort, SourceSnapshot, VaultBackupSource } from '../core/ports.js';
import { LocalFolderError, LocalFolderSource } from './local-folder.js';

export type VaultDirectoryGrant = {
  directory: string;
  rootDev: string;
  rootIno: string;
};

export interface VaultDirectoryPort {
  resolve(vault: Pick<VaultBackupSource, 'vaultId' | 'root'>): Promise<VaultDirectoryGrant | null>;
}

function binding(grant: VaultDirectoryGrant): string {
  return grant.rootDev + ':' + grant.rootIno;
}

export class BackupSources implements BackupSourcePort {
  constructor(
    private readonly vaults: VaultDirectoryPort,
    private readonly folders: BackupSourcePort = new LocalFolderSource(),
  ) {}

  async directory(source: BackupSource): Promise<string> {
    if (source.kind === 'folder') return source.path;
    return (await this.vaultGrant(source)).directory;
  }

  async capture(source: BackupSource, exclusions: readonly string[]): Promise<SourceSnapshot> {
    if (source.kind === 'folder') return this.folders.capture(source, exclusions);
    const before = await this.vaultGrant(source);
    const snapshot = await this.folders.capture({ kind: 'folder', path: before.directory }, exclusions);
    const after = await this.vaultGrant(source);
    if (snapshot.identity !== binding(before) || binding(before) !== binding(after) ||
        snapshot.directory !== before.directory || before.directory !== after.directory) {
      throw new LocalFolderError('source_unavailable');
    }
    return snapshot;
  }

  private async vaultGrant({ vaultId, root }: VaultBackupSource): Promise<VaultDirectoryGrant> {
    try {
      const grant = await this.vaults.resolve({ vaultId, root });
      if (grant && isAbsolute(grant.directory) && /^\d{1,20}$/.test(grant.rootDev) && /^\d{1,20}$/.test(grant.rootIno)) {
        return grant;
      }
    } catch {
      // Producer diagnostics may contain private paths. Report a bounded category.
    }
    throw new LocalFolderError('source_unavailable');
  }
}
