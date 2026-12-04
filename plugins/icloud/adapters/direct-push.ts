import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { category } from '../core/ports.ts';
import type { Mirror } from '../core/ports.ts';
import type { PushChange } from '../core/push-change.ts';
import { FileStore } from './file-store.ts';
import type { RcloneProcess } from './rclone-process.ts';
import { selectedRemote } from './rclone-cloud-provider.ts';

export type PushOutcome = 'sent' | 'skipped' | string;
export type PushReceipt = { operationId: string; commandId: string | null; outcome: 'sent' | 'unconfirmed' };
type Version = { size: number; modTime: number; dir: boolean };
type Rc = (method: string, body: Record<string, unknown>) => Promise<any>;

const same = (a: Version | undefined, b: Version | undefined) =>
  !!a && !!b && a.size === b.size && Math.abs(a.modTime - b.modTime) < 1000;
// bisync writes Go timestamps with nanoseconds and a colon-free offset.
const listingTime = (value: string) => {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?([+-]\d\d)(\d\d)$/.exec(value);
  return match ? Date.parse(`${match[1]}.${(match[2] ?? '').padEnd(3, '0').slice(0, 3)}${match[3]}:${match[4]}`) : NaN;
};

// A queued push may outlive the name associated with its save receipt. Only
// upload a private snapshot with the receipt's exact hash. Renames and changed
// cloud paths stay with bisync, which compares both sides of the baseline.
export class DirectPush {
  private pending = 0;
  private sent = new Map<string, Version>();
  private files: FileStore;
  constructor(private rc: Rc, private run: RcloneProcess['run'], private root: string,
    private turn: <T>(id: string, action: (root: string) => Promise<T>) => Promise<T>,
    private eligible: (id: string) => Mirror | null,
    private report: (outcome: PushOutcome, kind: string, elapsedMs: number, mirrorId: string, receipt?: PushReceipt) => void,
    private recordDispatch?: (mirrorId: string, receipt: PushReceipt) => void) {
    this.files = new FileStore(join(root, 'note-operations'));
  }

  async push(mirrorId: string, change: PushChange) {
    const kind = change.kind === 'move' && change.directory ? 'folder_move' : change.kind;
    if (change.kind !== 'write' || !change.hash || change.baseHash === undefined || this.pending >= 8) return;
    const started = performance.now();
    let commandId: string | null = null;
    this.pending++;
    try {
      const outcome = await this.turn(mirrorId, root => this.apply(mirrorId, root, change, id => {
        if (change.operationId) this.recordDispatch?.(mirrorId, { operationId: change.operationId, commandId: id, outcome: 'unconfirmed' });
        commandId = id;
      }))
        .catch(error => category(error));
      const receipt = change.operationId && commandId && (outcome === 'sent' || outcome === 'unconfirmed')
        ? { operationId: change.operationId, commandId, outcome } as const : undefined;
      this.report(outcome, kind, Math.round(performance.now() - started), mirrorId, receipt);
    } finally { this.pending--; }
  }

  private async apply(id: string, root: string, change: Extract<PushChange, { kind: 'write' }>, onDispatch: (id: string) => void): Promise<PushOutcome> {
    const mirror = this.eligible(id);
    if (!mirror) return 'unavailable';
    const remote = selectedRemote(mirror);
    const key = `${id}\0${change.path}`;
    const listed = await this.listed(id, change.path);
    const previous = this.sent.get(key);
    const now = await this.stat(remote, change.path);
    if (now ? now.dir || !(same(now, previous) || same(now, listed)) : !!(previous || listed)) return 'skipped';
    const destination = `${remote}/${change.path}`;
    const remoteHash = () => this.run(['hashsum', 'SHA-256', destination, '--download', '--retries', '1', '--low-level-retries', '1'], true)
      .then(out => /^[a-f0-9]{64} {2}[^\r\n]+\r?\n?$/.test(out) ? out.slice(0, 64) : null);
    if (now && (!change.baseHash || await remoteHash() !== change.baseHash)) return 'skipped';
    if (!now && change.baseHash !== null) return 'skipped';
    const source = await this.files.observe(root, change.path);
    if (!source || source.hash !== change.hash) return 'skipped';
    const staging = await mkdtemp(join(this.root, 'push-'));
    try {
      const snapshot = join(staging, 'content');
      await writeFile(snapshot, source.bytes, { mode: 0o600, flag: 'wx' });
      const mtime = source.info.mtimeMs / 1000;
      await utimes(snapshot, mtime, mtime);
      if (!this.eligible(id)) return 'skipped';
      // Wait for the native process to exit before releasing the turn. An RC
      // HTTP timeout alone cannot establish that a copy has stopped.
      let confirmed;
      try {
        await this.run(['copyto', snapshot, destination, '--ignore-times', '--retries', '1', '--low-level-retries', '1'], false, undefined, onDispatch);
        if (await remoteHash() !== source.hash) return 'unconfirmed';
        confirmed = await this.stat(remote, change.path);
        if (!confirmed || confirmed.dir || !same(confirmed, { size: source.info.size, modTime: source.info.mtimeMs, dir: false })) return 'unconfirmed';
      } catch { return 'unconfirmed'; }
      if (this.sent.size >= 4096) this.sent.clear();
      this.sent.set(key, confirmed);
      return 'sent';
    } finally { await rm(staging, { recursive: true, force: true }); }
  }

  private async stat(remote: string, path: string): Promise<Version | null> {
    const { item } = await this.rc('operations/stat', { fs: remote, remote: path, opt: {} }) ?? {};
    if (!item) return null;
    return { size: Number(item.Size), modTime: Date.parse(item.ModTime), dir: item.IsDir === true };
  }

  // The scan's cloud-side listing (path1) records what iCloud held when bisync last finished.
  private async listed(id: string, path: string): Promise<Version | undefined> {
    const directory = join(this.root, 'baselines', id);
    const names = (await readdir(directory)).filter(file => file.endsWith('.path1.lst'));
    if (names.length !== 1) throw new Error('baseline unavailable');
    const suffix = ' ' + JSON.stringify(path);
    for (const line of (await readFile(join(directory, names[0]), 'utf8')).split('\n')) {
      if (!line.startsWith('- ') || !line.endsWith(suffix)) continue;
      const [, size, , , time] = line.slice(0, -suffix.length).trim().split(/\s+/);
      return { size: Number(size), modTime: listingTime(time ?? ''), dir: false };
    }
    return undefined;
  }
}
