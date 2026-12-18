import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { CloudError, activity } from '../core/ports.ts';
import type { CloudProvider, CloudFolder, Connection, Mirror, ProgressReporter } from '../core/ports.ts';
import type { CommandRunner, RcCall } from './rclone-process.ts';

const encode = (path: string) => Buffer.from(path).toString('base64url');
function decode(id: string): string {
  const path = Buffer.from(id, 'base64url').toString('utf8');
  if (encode(path) !== id || !path || path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path) || path.split('/').some(s => !s || s === '.' || s === '..')) throw new CloudError('invalid_selection');
  return path;
}
export const selectedRemote = (mirror: Mirror): `icloud:${string}` => `icloud:${decode(mirror.folder.id)}`;
export function providerFolderIdentity(value: unknown) {
  // The pinned iCloud backend appends the mutable ETag to its Drive item ID.
  if (typeof value !== 'string' || !value || value.length > 2048) return undefined;
  const stable = value.split('#', 1)[0];
  return stable ? createHash('sha256').update(stable).digest('hex') : undefined;
}
export type MirrorJob = { mirror: Mirror; kind: 'initial' | 'ordinary' | 'checkpoint' | 'continue' | 'complete_initial' };
type MirrorOwner = {
  run(job: MirrorJob, report?: ProgressReporter): Promise<void>;
  verifyConnection(): Promise<void>;
  canResumeAfterSignIn(mirror: Mirror): boolean;
  requestStop(): void;
};
export async function prepareDirectories(local: string, baseline: string) {
  await mkdir(local, { recursive: true, mode: 0o700 });
  await mkdir(baseline, { recursive: true, mode: 0o700 });
  // Initial resync is only for an unused pair of directories.
  if ((await readdir(local)).length || (await readdir(baseline)).length) throw new CloudError('recovery_required');
  await writeFile(join(baseline, 'preparing'), '', { flag: 'wx', mode: 0o600 });
}
export function transferReporter(report?: ProgressReporter): Parameters<CommandRunner>[2] {
  return report ? stats => {
    const complete = stats.totalFiles !== null && stats.files >= stats.totalFiles && (stats.totalBytes === null || stats.bytes >= stats.totalBytes);
    report({ ...stats, stage: stats.bytes || stats.totalBytes || stats.totalFiles ? 'transferring' : 'checking' });
    if (complete) report(activity('verifying'));
  } : undefined;
}
export const SYNC_TRANSFER_LIMIT = '2G';
export function syncArguments(remote: string, local: string, baseline: string, initial: boolean): string[] {
  return ['bisync', remote, local, '--workdir', baseline, '--conflict-resolve', 'none', '--conflict-loser', 'num',
    '--conflict-suffix', 'icloud-conflict,bb-conflict', '--compare', 'size,modtime', '--max-delete', '50',
    '--check-sync=true', '--create-empty-src-dirs', '--max-transfer', SYNC_TRANSFER_LIMIT, '--cutoff-mode', 'hard',
    '--resilient', '--recover', '--max-lock', '2m', ...(initial ? ['--resync'] : [])];
}
export class RcloneCloudProvider implements CloudProvider {
  private continuation: string | null = null;
  constructor(private readonly root: string, private readonly rc: RcCall,
    private readonly native: MirrorOwner, private readonly availability: () => Promise<void>,
    private readonly shutdown: () => Promise<void>) {}
  recoverCheckpoint(mirror: Mirror, report?: ProgressReporter) { return this.native.run({ mirror, kind: 'checkpoint' }, report); }
  continueInterrupted(mirror: Mirror, report?: ProgressReporter) { return this.native.run({ mirror, kind: 'continue' }, report); }
  completeInitialRegistration(mirror: Mirror, report?: ProgressReporter) { return this.native.run({ mirror, kind: 'complete_initial' }, report); }
  canResumeAfterSignIn(mirror: Mirror) { return this.native.canResumeAfterSignIn(mirror); }
  checkAvailability() { return this.availability(); }
  verifyConnection() { return this.native.verifyConnection(); }
  private async authResult(result: any): Promise<Connection> {
    // Provider help/error/defaults may contain secrets. Return fixed domain copy only.
    if (result?.Error) throw new CloudError('sync_failed');
    if (result?.State === '') {
      this.continuation = null;
      // A successful harmless read proves the session works before showing connected.
      await this.verifyConnection();
      return { connected: true, verifiedBinding: true };
    }
    if (typeof result?.State === 'string' && ['config_2fa', 'config_2fa_sms'].includes(result?.Option?.Name)) {
      this.continuation = result.State; return { connected: false, challenge: 'verification_code' };
    }
    throw new CloudError('unavailable');
  }
  async connect(credentials: { account: string; password: string }) {
    this.continuation = null;
    const result = await this.rc('config/create', { name: 'icloud', type: 'iclouddrive',
      parameters: { service: 'drive', apple_id: credentials.account, password: credentials.password },
      opt: { nonInteractive: true, obscure: true } });
    return this.authResult(result);
  }
  async answerChallenge(answer: string) {
    if (!this.continuation || !/^\d{6}$/.test(answer)) throw new CloudError('authentication');
    const result = await this.rc('config/update', { name: 'icloud', parameters: {},
      opt: { nonInteractive: true, continue: true, state: this.continuation, result: answer } });
    return this.authResult(result);
  }
  async listFolders(parent: string | null): Promise<CloudFolder[]> {
    const path = parent === null ? '' : decode(parent);
    const result = await this.rc('operations/list', { fs: 'icloud:', remote: path, opt: { dirsOnly: true } });
    if (!Array.isArray(result.list)) throw new CloudError('sync_failed');
    return result.list.map((item: any) => {
      if (!item.IsDir || typeof item.Name !== 'string' || !item.Name || /[\x00-\x1f\x7f/]/.test(item.Name) || item.Name === '.' || item.Name === '..') throw new CloudError('invalid_selection');
      const full = path ? `${path}/${item.Name}` : item.Name;
      const identity = providerFolderIdentity(item.ID);
      return { id: encode(full), name: item.Name, ancestors: path ? path.split('/').map((_, i, all) => encode(all.slice(0, i + 1).join('/'))) : [], ...(identity ? { identity } : {}) };
    });
  }
  localFolder(mirror: Mirror) {
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(mirror.id)) throw new CloudError('invalid_selection');
    return join(this.root, 'mirrors', mirror.id);
  }
  prepareMirror(mirror: Mirror, report?: ProgressReporter) { return this.native.run({ mirror, kind: 'initial' }, report); }
  synchronize(mirror: Mirror, report?: ProgressReporter) { return this.native.run({ mirror, kind: 'ordinary' }, report); }
  async disconnect() {
    this.continuation = null;
    const { remotes } = await this.rc('config/listremotes', {});
    if (remotes?.includes('icloud')) await this.rc('config/unset', { name: 'icloud', keys: ['password', 'cookies', 'trust_token', '_auth_session'] });
    await this.rc('fscache/clear', {});
  }
  requestStop() { this.native.requestStop(); }
  stop() { return this.shutdown(); }
}
