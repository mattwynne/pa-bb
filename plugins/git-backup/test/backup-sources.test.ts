import assert from 'node:assert/strict';
import test from 'node:test';
import { BackupSources, type VaultDirectoryGrant } from '../adapters/backup-sources.js';
import type { BackupSourcePort, VaultBackupSource } from '../core/ports.js';

const selection: VaultBackupSource = { kind: 'vault', vaultId: 'mirror-one', root: 'Current/Vault' };
const grant: VaultDirectoryGrant = { directory: '/mirror/Current/Vault', rootDev: '1', rootIno: '2' };

test('a revoked or replaced vault cannot leave a usable snapshot', async () => {
  for (const after of [null, { ...grant, rootIno: '3' }]) {
    let current: VaultDirectoryGrant | null = grant;
    const folders: BackupSourcePort = {
      async capture(source) {
        assert.deepEqual(source, { kind: 'folder', path: grant.directory });
        current = after;
        return { identity: '1:2', directory: grant.directory, files: [] };
      },
    };
    const sources = new BackupSources({ async resolve() { return current; } }, folders);
    await assert.rejects(sources.capture(selection, []), { message: 'source_unavailable' });
  }
});
