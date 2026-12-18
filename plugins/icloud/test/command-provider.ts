// Raw CLI fixture for tests that exercise a synthetic command independently of
// the runtime. Integration tests use the real MirrorRuntime owner.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { activity, CloudError, category } from '../core/ports.ts';
import { prepareDirectories, RcloneCloudProvider, selectedRemote, syncArguments, transferReporter } from '../adapters/rclone-cloud-provider.ts';
import type { CommandRunner, RcCall } from '../adapters/rclone-process.ts';

export function commandProvider(root: string, rc: RcCall, run: CommandRunner, available: () => Promise<void>, stop: () => Promise<void>, requestStop = () => {}) {
  const verifyConnection = async () => {
    await rc('fscache/clear', {});
    await rc('operations/list', { fs: 'icloud:', remote: '', opt: { dirsOnly: true } });
  };
  return new RcloneCloudProvider(root, rc, {
    requestStop, verifyConnection,
    canResumeAfterSignIn: () => false,
    async run({ mirror, kind }, report) {
      const initial = kind === 'initial';
      if (!initial && kind !== 'ordinary') throw new CloudError('recovery_required');
      const local = join(root, 'mirrors', mirror.id), baseline = join(root, 'baselines', mirror.id);
      if (initial) {
        await rc('rc/noop', {});
        await prepareDirectories(local, baseline);
      } else {
        const marker = await readFile(join(baseline, 'initialized'), 'utf8').catch(() => null);
        if (!mirror.initialized || marker !== '1') throw new CloudError('recovery_required');
      }
      report?.(activity('checking'));
      try { await run(syncArguments(selectedRemote(mirror), local, baseline, initial), false, transferReporter(report)); }
      catch (error) {
        if (!initial && category(error) === 'sync_failed') {
          try { await verifyConnection(); }
          catch (proof) {
            if (category(proof) === 'authentication')
              throw new CloudError('authentication', (error as CloudError).evidence ?? undefined, (error as CloudError).commandId);
          }
        }
        throw error;
      }
      report?.(activity('verifying'));
      if (initial) await writeFile(join(baseline, 'initialized'), '1', { mode: 0o600 });
    },
  }, available, stop);
}
