import { cliCommand, PluginCliError } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Failure, MirrorStatus } from '../core/ports.ts';

const actions = ['status', 'pause', 'resume', 'retry', 'continue_interrupted', 'create_fresh_mirror'] as const;
export const folderControlInput = z.object({
  action: z.enum(actions),
  folderId: z.string().min(1).max(128),
}).strict();
type Input = z.infer<typeof folderControlInput>;

export function folderStatus(mirror: MirrorStatus) {
  const { id, initialized, enabled, phase, failure, blocker, retryPending, retry, recovering, recoveryPending, recoveryHold, lastFault, lastSuccess, replacementId } = mirror;
  return { id, initialized, enabled, phase, failure, blocker, retryPending, ...(retry ? { retry } : {}),
    recovering, ...(recoveryPending ? { recoveryPending } : {}), ...(recoveryHold ? { recoveryHold } : {}), ...(lastFault ? { lastFault } : {}),
    ...(replacementId ? { replacementId } : {}), lastSuccess };
}

export function folderControlError(failure: Failure) {
  const statusHint = 'Read folder status and check iCloud Settings before taking further action.';
  switch (failure) {
    case 'invalid_selection': return { code: failure, message: 'The exact configured folder ID or its current state does not match the requested action.', hint: statusHint };
    case 'authentication': return { code: failure, message: 'Reconnect Apple in iCloud Settings before starting sync.', hint: statusHint };
    case 'busy': return { code: failure, message: 'A sync, scheduled retry, or hold prevents this action, or the request was cancelled.', hint: statusHint };
    case 'source_changed': return { code: failure, message: 'BB could not verify the selected iCloud folder or its account.', hint: statusHint };
    case 'recovery_required': return { code: failure, message: 'The folder requires a different recovery action.', hint: 'Check its blocker and follow the recovery steps in iCloud Settings.' };
    default: return { code: failure, message: 'iCloud could not confirm the folder action.', hint: statusHint };
  }
}

type Folder = ReturnType<typeof folderStatus> & {
  applicationBlocker: 'application_uncertain' | 'native_recovery' | null;
};
type Result = { ok: true; action: Input['action']; connected: boolean; accountRetry?: MirrorStatus['retry']; accountBindingBlocked?: true; folder: Folder; replacement?: Folder } |
  { ok: false; action: Input['action']; error: ReturnType<typeof folderControlError> };
export type FolderControl = (input: Input, signal?: AbortSignal) => Promise<Result>;

export function folderCommands(control: FolderControl, list: () => object) {
  const json = { type: 'boolean', description: 'Emit machine-readable errors as JSON' } as const;
  const operation = (action: Input['action'], summary: string) => cliCommand({
    summary,
    options: { 'folder-id': { type: 'string', required: true, description: 'Exact configured mirror ID from bb icloud folder list.' }, json },
    async run({ options }, { signal }) {
      const input = folderControlInput.safeParse({ action, folderId: options['folder-id'] });
      if (!input.success) throw new PluginCliError('Supply an exact configured mirror ID.', { code: 'invalid_selection' });
      const result = await control(input.data, signal);
      return {
        exitCode: result.ok ? 0 : 1, stdout: JSON.stringify(result),
        ...(result.ok ? {} : { stderr: result.error.message }),
      };
    },
  });
  return {
    'folder list': cliCommand({ summary: 'List configured mirror IDs and folder names.', options: { json },
      run: () => ({ exitCode: 0, stdout: JSON.stringify(list()) }) }),
    'folder status': operation('status', 'Read status for one configured iCloud folder.'),
    'folder pause': operation('pause', 'Pause scheduling for one iCloud folder and allow any running sync to finish.'),
    'folder resume': operation('resume', 'Resume an initialized, paused or reconnected iCloud folder.'),
    'folder retry': operation('retry', 'Retry an eligible failed iCloud folder using ordinary sync checks.'),
    'folder continue-interrupted': operation('continue_interrupted', 'Continue an initialized failed folder with a rebuild blocker. Requires an explicit request for this exact folder.'),
    'folder create-fresh-mirror': operation('create_fresh_mirror', 'After intentional iCloud deletions stop this exact mirror, download a fresh mirror and keep the old folder separately. Requires an explicit request for this exact folder.'),
  };
}
