import { rcConnectionFailure } from './rclone-connection-failure.ts';
import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readFile, lstat, writeFile, unlink } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { CloudError } from '../core/ports.ts';
import type { Failure, TransferProgress } from '../core/ports.ts';
import { RcloneStatsStream } from './rclone-stats.ts';
import { RcloneBisyncObservation } from './rclone-bisync-observation.ts';
import { RcloneTrace } from './rclone-trace.ts';

// Ordinary bisync gets an outer deadline. Listings and comparisons can run
// quietly, so neither log activity nor transfer counters reset the deadline.
export const COMMAND_TIMEOUTS = { listing: 5 * 60_000, transfer: 15 * 60_000, initialBisync: 20 * 60_000, bisync: 60 * 60_000 } as const;
export const FLOCK_BINARY = '/usr/bin/flock';
const executeLocal = promisify(execFile);

export function safeEnvironment(): NodeJS.ProcessEnv {
  // Never inherit provider options, credentials, proxies or BB process secrets.
  return { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME, LANG: 'C.UTF-8', GOMEMLIMIT: '256MiB' };
}
// rclone 1.76.1 serves only named remotes, so connection-string parameters in a
// served URL are refused. This alias names Photos for the daemon alone and
// leaves the saved config unchanged.
const PHOTOS_REMOTE = 'icloudphotos';
const photosRemoteEnvironment = { RCLONE_CONFIG_ICLOUDPHOTOS_TYPE: 'alias', RCLONE_CONFIG_ICLOUDPHOTOS_REMOTE: 'icloud,service=photos:' };
export type CommandRunner = (args: string[], capture?: boolean, report?: (stats: TransferProgress) => void) => Promise<string>;
export type RcCall = (method: string, body: Record<string, unknown>) => Promise<any>;
export class RcloneProcess {
  private binary: string | null = null;
  private child: ChildProcess | null = null;
  private children = new Set<ChildProcess>();
  private fileWork: { controller: AbortController; task: Promise<unknown> } | null = null;
  private started: Promise<void> | null = null;
  private acquiring: Promise<void> | null = null;
  private stopping = false;
  private stopped: Promise<void> | null = null;
  private released: Promise<void> | null = null;
  private interruptions = new Map<ChildProcess, NodeJS.Timeout>();
  private lock: Awaited<ReturnType<typeof open>> | null = null;
  private ownsLock = false;
  private socket: string;
  private config: string;
  private helper: string;
  private key: string;
  readonly trace: RcloneTrace;
  // Constructor-only generated-fixture control. Never supplied by server/RPC/env.
  constructor(readonly root: string, private explicitBinary?: string, private testBandwidth?: string, traceWarning?: () => void, private stopGraceMs = 95_000) {
    if (!Number.isSafeInteger(stopGraceMs) || stopGraceMs < 1 || stopGraceMs > 95_000) throw new CloudError('configuration');
    this.trace = new RcloneTrace(join(root, 'rclone-logs'), traceWarning);
    if (testBandwidth && !/^[1-9][0-9]{0,6}[kM]$/.test(testBandwidth)) throw new CloudError('configuration');
    this.socket = join(root, 'control.sock'); this.config = join(root, 'state', 'rclone.conf');
    this.helper = join(root, 'secrets', 'read-key.cjs'); this.key = join(root, 'secrets', 'config.key');
  }
  // Synthetic stock-rclone fixtures inject their binary and use local aliases.
  get acceptsFixtureAlias() { return this.explicitBinary !== undefined; }
  async checkAvailability() {
    if (process.platform !== 'linux') throw new CloudError('unavailable');
    try {
      await readFile(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8');
      const version = await this.execute(FLOCK_BINARY, ['--version'], true, 10_000);
      if (!/^flock from util-linux /m.test(version)) throw new Error();
    } catch { throw new CloudError('unavailable'); }
    for (const candidate of this.explicitBinary ? [this.explicitBinary] : ['rclone', '/usr/local/bin/rclone', '/usr/bin/rclone']) {
      try {
        const version = await this.execute(candidate, ['version', '--config', '/dev/null'], true, 10_000);
        if (!/^rclone v1\.(?:75\.2|76\.[01])\r?\n/.test(version)) continue;
        this.binary = candidate; return;
      } catch { /* Try only fixed candidate paths, never emit raw spawn errors. */ }
    }
    throw new CloudError('unavailable');
  }
  private async secureDirectory(path: string) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    const info = await lstat(path);
    if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new CloudError('unavailable');
    await chmod(path, 0o700);
  }
  private flags(checkers: 2 | 4 = 2) {
    const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
    return ['--config', this.config, '--password-command', [process.execPath, this.helper, this.key].map(quote).join(' '),
      '--ask-password=false', '--cache-dir', join(this.root, 'cache'), '--log-level', 'ERROR',
      '--transfers', '2', '--checkers', String(checkers), '--buffer-size', '4M', '--bwlimit', '8M', '--timeout', '30s', '--contimeout', '15s', ...(this.testBandwidth ? ['--bwlimit', this.testBandwidth] : [])];
  }
  async readPhotoConfig(signal: AbortSignal): Promise<{ account: string; cookies: string }> {
    // config dump is a local decryption command. It has no remote argument,
    // does not start a backend, and takes neither the mirror lock nor an RC turn.
    if (!this.binary || this.stopping) throw new CloudError('unavailable');
    try {
      const file = await open(this.config, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 64 * 1024) throw new Error();
        if (!/^RCLONE_ENCRYPT_V0:$/m.test(await file.readFile('utf8'))) throw new Error();
      } finally { await file.close(); }
      const { stdout } = await executeLocal(this.binary, [...this.flags(), 'config', 'dump'], {
        signal, timeout: 10_000, maxBuffer: 64 * 1024, env: safeEnvironment(),
      });
      const remote = JSON.parse(stdout).icloud;
      if (typeof remote?.apple_id !== 'string' || !remote.apple_id || typeof remote.cookies !== 'string' || !remote.cookies) throw new CloudError('authentication');
      return { account: remote.apple_id, cookies: remote.cookies };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof CloudError) throw error;
      throw new CloudError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'authentication' : 'configuration');
    }
  }
  async ensureOwnership() {
    if (this.stopping) throw new CloudError('interrupted');
    if (!this.ownsLock || this.acquiring) {
      const attempt = this.acquiring ??= this.acquire();
      try { await attempt; }
      finally { if (this.acquiring === attempt) this.acquiring = null; }
    }
    if (this.stopping) throw new CloudError('interrupted');
  }
  async ensure() {
    await this.ensureOwnership();
    const attempt = this.started ??= this.startDaemon();
    try { await attempt; }
    catch (error) { if (this.started === attempt) this.started = null; throw error; }
    if (this.stopping) throw new CloudError('interrupted');
    if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null) throw new CloudError('unavailable');
  }
  private async hasLiveParentDaemon() {
    try {
      const children = (await readFile(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean);
      for (const pid of children) {
        try {
          const args = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
          if (args.includes('rcd') && args.some((arg, index) => arg === '--rc-addr' && args[index + 1] === `unix://${this.socket}`)) return true;
        } catch { /* A child may exit between the bounded proc reads. */ }
      }
    } catch { throw new CloudError('configuration'); }
    return false;
  }
  private async acquire() {
    if (!isAbsolute(this.root) || Buffer.byteLength(this.socket) > 100) throw new CloudError('unavailable');
    // BB loads the replacement generation before disposing its predecessor.
    // A same-parent daemon is therefore live ownership, not an orphan to kill.
    if (await this.hasLiveParentDaemon()) throw new CloudError('busy');
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const root = await lstat(this.root);
    if (!root.isDirectory() || root.uid !== process.getuid?.()) throw new CloudError('configuration');
    const lockPath = join(this.root, 'worker.lock');
    try {
      this.lock = await open(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      const info = await this.lock.stat();
      if (!info.isFile() || info.uid !== process.getuid?.()) throw new Error();
      // flock operates on the inherited open file description. The lock then
      // remains held by every command child that inherits this descriptor,
      // even if the Node parent crashes, and vanishes when the last holder exits.
      const acquired = spawnSync(FLOCK_BINARY, ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'], { env: safeEnvironment(), stdio: ['ignore', 'ignore', 'ignore', this.lock.fd] });
      if (acquired.status === 75) throw new CloudError('busy');
      if (acquired.status !== 0) throw new CloudError('configuration');
      this.ownsLock = true;
    } catch (error) {
      await this.lock?.close().catch(() => {}); this.lock = null;
      throw error instanceof CloudError ? error : new CloudError('configuration');
    }
    // Close the race between observing the predecessor and acquiring an
    // unlocked legacy marker. Do not mutate either pathname while it is live.
    try {
      if (await this.hasLiveParentDaemon()) throw new CloudError('busy');
      await this.checkAvailability();
    } catch (error) {
      await this.lock.close().catch(() => {}); this.lock = null; this.ownsLock = false;
      throw error;
    }
  }
  private async startDaemon() {
    try {
      await this.secureDirectory(this.root);
      for (const dir of ['state', 'secrets', 'cache', 'mirrors', 'baselines']) await this.secureDirectory(join(this.root, dir));
      // Start capture only after proving native ownership. Never trace account
      // setup, control-socket bodies, credential helpers or generic commands.
      await this.trace.start();
      let hasConfig = false;
      try { const data = await readFile(this.config, 'utf8'); hasConfig = true; if (!/^RCLONE_ENCRYPT_V0:$/m.test(data)) throw new CloudError('recovery_required'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (hasConfig) {
        const keyInfo = await lstat(this.key);
        if (!keyInfo.isFile() || keyInfo.isSymbolicLink()) throw new CloudError('recovery_required');
      } else {
        try { const handle = await open(this.key, 'wx', 0o600); await handle.writeFile(randomBytes(48).toString('base64')); await handle.close(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      await chmod(this.key, 0o600);
      // Helper emits only to the child's private password pipe, never the BB logger.
      await writeFile(this.helper, "const fs = require('node:fs'); process.stdout.write(fs.readFileSync(process.argv[2], 'utf8'));\n", { mode: 0o600 });
      if (!hasConfig) {
        await writeFile(this.config, '', { mode: 0o600, flag: 'wx' });
        await this.execute(this.binary!, ['config', 'encryption', 'set', ...this.flags()], false, 30_000, undefined, 'generic');
      }
      await chmod(this.config, 0o600);
      // An orphaned control daemon cannot own sync work, and the flock proves
      // no old transfer child is still active. Retire it before rebinding.
      await this.rawCall('core/quit', {}, AbortSignal.timeout(2000)).catch(() => {});
      await unlink(this.socket).catch(() => {});
      if (this.stopping) throw new CloudError('interrupted');
      const child = spawn(this.binary!, ['rcd', '--rc-addr', `unix://${this.socket}`, '--rc-no-auth', '--rc-serve', '--rc-serve-no-modtime', ...this.flags()], { env: { ...safeEnvironment(), ...photosRemoteEnvironment }, stdio: 'ignore' });
      this.child = child;
      child.on('error', () => {});
      child.once('close', () => {
        if (this.child === child) { this.child = null; this.started = null; }
      });
      for (let attempt = 0; attempt < 100; attempt++) {
        if (this.stopping) throw new CloudError('interrupted');
        if (child.exitCode !== null || child.signalCode !== null) throw new CloudError('unavailable');
        try { await this.rawCall('rc/noop', {}, AbortSignal.timeout(500)); await chmod(this.socket, 0o600); return; } catch { await new Promise(resolve => setTimeout(resolve, 50)); }
      }
      throw new CloudError('unavailable');
    } catch (error) {
      if (this.child) await this.drain(this.child);
      throw error instanceof CloudError ? error : new CloudError('unavailable');
    }
  }
  private rawCall(method: string, body: Record<string, unknown>, signal?: AbortSignal, limit = 4 * 1024 * 1024): Promise<any> {
    return new Promise((resolve, reject) => {
      const fail = () => reject(new CloudError('unavailable'));
      const req = request({ socketPath: this.socket, path: `/${method}`, method: 'POST', signal, headers: { 'Content-Type': 'application/json' } }, res => {
        let data = ''; let size = 0;
        res.setEncoding('utf8');
        res.on('data', chunk => { size += Buffer.byteLength(chunk); if (size > limit) { req.destroy(); fail(); } else data += chunk; });
        res.on('error', fail);
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new CloudError(rcConnectionFailure(method, body, res.statusCode, data)));
          }
          try { resolve(JSON.parse(data)); } catch { fail(); }
        });
      });
      req.setTimeout(120_000, () => { req.destroy(); fail(); }); req.on('error', fail);
      req.end(JSON.stringify(body));
    });
  }
  async call(method: string, body: Record<string, unknown>) {
    await this.ensure();
    if (this.stopping) throw new CloudError('interrupted');
    if (this.fileWork) throw new CloudError('busy');
    const daemon = this.child;
    try { return await this.rawCall(method, body); }
    catch (error) {
      if (daemon && error instanceof CloudError && error.category === 'unavailable' && !this.stopping) {
        // A provider read can time out while the control daemon stays healthy.
        // Retire only a daemon that also fails a local liveness probe.
        try { await this.rawCall('rc/noop', {}, AbortSignal.timeout(2000)); }
        catch { await this.drain(daemon); }
      }
      throw error;
    }
  }
  async listPhotos(parts: string[], signal: AbortSignal) {
    await this.ensure();
    signal.throwIfAborted();
    if (this.fileWork) throw new CloudError('busy');
    return this.rawCall('operations/list', { fs: 'icloud,service=photos:', remote: parts.join('/'),
      opt: { recurse: false, noModTime: true, noMimeType: true } }, signal, 48 * 1024 * 1024);
  }
  async openPhoto(parts: string[], signal: AbortSignal) {
    await this.ensure();
    signal.throwIfAborted();
    if (this.fileWork) throw new CloudError('busy');
    const path = `/${encodeURIComponent(`[${PHOTOS_REMOTE}:]`)}/${parts.map(encodeURIComponent).join('/')}`;
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ socketPath: this.socket, path, signal }, resolve);
      req.on('error', () => reject(new CloudError('unavailable')));
      req.end();
    });
  }
  // Read-only Drive reads through the owned daemon. Like photo reads they never
  // enter a native turn, take the flock or touch local mirror files, and they
  // refuse while exclusive mirror file access is held or the owner is stopping.
  private async driveRead(signal: AbortSignal) {
    await this.ensure();
    signal.throwIfAborted();
    if (this.stopping) throw new CloudError('interrupted');
    if (this.fileWork) throw new CloudError('busy');
  }
  async listDrive(parts: string[], signal: AbortSignal) {
    await this.driveRead(signal);
    return this.rawCall('operations/list', { fs: 'icloud:', remote: parts.join('/'), opt: { recurse: false, noMimeType: true } }, signal, 16 * 1024 * 1024);
  }
  async statDrive(parts: string[], signal: AbortSignal) {
    await this.driveRead(signal);
    return this.rawCall('operations/stat', { fs: 'icloud:', remote: parts.join('/'), opt: {} }, signal);
  }
  async driveAccount(signal: AbortSignal) {
    await this.driveRead(signal);
    return this.rawCall('config/get', { name: 'icloud' }, signal);
  }
  async openDrive(parts: string[], signal: AbortSignal) {
    await this.driveRead(signal);
    const path = `/${encodeURIComponent('[icloud:]')}/${parts.map(encodeURIComponent).join('/')}`;
    return new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({ socketPath: this.socket, path, signal }, resolve);
      req.on('error', () => reject(new CloudError('unavailable')));
      req.end();
    });
  }
  // Same native generation and inherited flock as run(), not a second mutex
  // claiming to exclude rclone. No native command may start during this work.
  async withFiles<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    await this.ensureOwnership();
    if (this.stopping || this.fileWork || this.children.size) throw new CloudError('busy');
    if (!this.ownsLock || !this.lock) throw new CloudError('unavailable');
    const controller = new AbortController();
    const task = Promise.resolve().then(() => operation(controller.signal));
    this.fileWork = { controller, task };
    try { return await task; } finally { this.fileWork = null; }
  }
  async run(args: string[], capture = false, report?: (stats: TransferProgress) => void, onCommand?: (id: string) => void) {
    await this.ensure();
    if (this.fileWork || this.stopping) throw new CloudError('busy');
    const command = args[0];
    const stats = report ? ['--use-json-log', '--stats', '1s', '--stats-log-level', 'NOTICE', '--log-level', command === 'bisync' ? 'DEBUG' : 'NOTICE'] : command === 'bisync' ? ['--use-json-log', '--log-level', 'DEBUG'] : [];
    const timeout = command === 'bisync' ? args.includes('--resync') ? COMMAND_TIMEOUTS.initialBisync : COMMAND_TIMEOUTS.bisync : command === 'lsjson' ? COMMAND_TIMEOUTS.listing : COMMAND_TIMEOUTS.transfer;
    // Four checkers measurably shorten ordinary scans; a first full transfer stays conservative.
    const checkers = command === 'bisync' && !args.includes('--resync') ? 4 : 2;
    return this.execute(this.binary!, [...args, ...this.flags(checkers), ...stats], capture, timeout, report, command === 'bisync' ? 'bisync' : 'generic', checkers, onCommand);
  }
  private execute(binary: string, args: string[], capture: boolean, timeout: number | null, report?: (stats: TransferProgress) => void, context: 'bisync' | 'generic' = 'generic', checkers?: 2 | 4, onCommand?: (id: string) => void): Promise<string> {
    if (this.stopping) return Promise.reject(new CloudError('interrupted', { kind: 'command_stopped' }));
    return new Promise((resolve, reject) => {
      const observer = context === 'bisync' ? new RcloneBisyncObservation() : null;
      const commandId = randomUUID(), started = performance.now();
      onCommand?.(commandId);
      const elapsed = () => Math.max(0, Math.round(performance.now() - started));
      const trace = (entry: Parameters<RcloneTrace['append']>[0]) => { if (observer || onCommand) this.trace.append(entry); };
      trace({ at: new Date().toISOString(), commandId, elapsedMs: 0, event: 'command_start', ...(timeout === null ? {} : { timeoutMs: timeout }), ...(context === 'bisync' && checkers ? { checkers } : {}) });
      const stdio: any[] = ['ignore', capture ? 'pipe' : 'ignore', report || observer ? 'pipe' : 'ignore'];
      if (this.lock) stdio.push(this.lock.fd);
      const child = spawn(binary, args, { env: safeEnvironment(), stdio });
      const stats = report || observer ? new RcloneStatsStream(report, record => {
        observer?.observe(record);
        if (observer) this.trace.record(commandId, elapsed(), record);
      }) : null;
      child.stderr?.on('data', chunk => stats?.write(chunk));
      this.children.add(child); let output = ''; let overflow = false; let timedOut = false;
      child.stdout?.on('data', chunk => { if (output.length + chunk.length > 4 * 1024 * 1024) { overflow = true; child.kill('SIGKILL'); } else output += chunk; });
      const timer = timeout === null ? null : setTimeout(() => {
        timedOut = true;
        trace({ at: new Date().toISOString(), commandId, elapsedMs: elapsed(), event: 'command_timeout', timeoutMs: timeout });
        this.interrupt(child);
      }, timeout);
      timer?.unref();
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        clearTimeout(this.interruptions.get(child)); this.interruptions.delete(child);
        this.children.delete(child);
      };
      let settled = false;
      child.on('error', () => {
        settled = true; cleanup();
        trace({ at: new Date().toISOString(), commandId, elapsedMs: elapsed(), event: 'command_end', outcome: 'failed', evidence: 'command_start' });
        void this.trace.flush().then(() => reject(new CloudError('unavailable', { kind: 'command_start' }, commandId)));
      });
      child.on('close', (code, signal) => {
        stats?.end(); cleanup();
        if (settled) return;
        settled = true;
        if (code === 0 && !overflow && !timedOut && !this.stopping) {
          trace({ at: new Date().toISOString(), commandId, elapsedMs: elapsed(), event: 'command_end', outcome: 'succeeded', exitCode: 0 });
          void this.trace.flush().then(() => resolve(output));
        }
        else {
          const exited = !this.stopping && !overflow && !timedOut && !signal;
          const native = exited && code === 7 ? observer?.decision() : undefined;
          const deletionGuard = exited && code === 1 ? observer?.deletionGuard() : undefined;
          const actionable = observer?.actionable();
          const proof = this.stopping ? { kind: 'command_stopped' as const } : overflow ? { kind: 'command_output_limit' as const } : timedOut ? { kind: 'command_timeout' as const } : signal ? { kind: 'command_signal' as const } : { kind: 'command_exit' as const, exitCode: code, ...(native ? { native, ...(observer?.reason() ? { reason: observer.reason() } : {}) } : {}), ...(actionable ? { actionable } : {}), ...(deletionGuard ? { deletionGuard } : {}) };
          let failure: Failure;
          if (this.stopping || timedOut || signal) failure = 'interrupted';
          else if (deletionGuard) failure = 'deletion_guard';
          else if (context === 'bisync' && code === 7) failure = native === 'retryable_abort' ? 'sync_failed' : 'recovery_required';
          else if (context === 'bisync' && code === 2) failure = 'recovery_required';
          else if (context === 'generic' && code === 2) failure = 'configuration';
          else if (context === 'generic' && code === 8) failure = 'capacity';
          else if (context === 'generic' && code === 7) failure = 'recovery_required';
          else failure = 'sync_failed';
          trace({ at: new Date().toISOString(), commandId, elapsedMs: elapsed(), event: 'command_end', outcome: 'failed', evidence: proof.kind, exitCode: code !== null && code >= 0 && code <= 10 ? code : null });
          void this.trace.flush().then(() => reject(new CloudError(failure, proof, commandId)));
        }
      });
    });
  }
  private interrupt(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null || this.interruptions.has(child)) return;
    // Do not send repeated SIGINTs: native bisync uses its grace period to
    // finish critical cleanup. Escalate once if that bounded grace expires.
    const timer = setTimeout(() => child.kill('SIGKILL'), this.stopGraceMs); timer.unref();
    this.interruptions.set(child, timer); child.kill('SIGINT');
  }
  requestStop() {
    this.stopping = true;
    this.fileWork?.controller.abort();
    for (const child of this.children) this.interrupt(child);
    // Keep the RC daemon and inherited flock alive for entered callbacks and
    // the runtime's post-run reconciliation. stop() releases them after drain.
  }
  stop(): Promise<void> {
    this.requestStop();
    return this.stopped ??= (async () => {
      await this.acquiring?.catch(() => {});
      await this.started?.catch(() => {});
      await this.release();
    })();
  }
  private drain(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise(resolve => {
      child.once('close', () => {
        clearTimeout(this.interruptions.get(child)); this.interruptions.delete(child); resolve();
      });
      if (!child.pid) return;
      this.interrupt(child);
    });
  }
  private release(): Promise<void> {
    return this.released ??= (async () => {
      await this.fileWork?.task.catch(() => {});
      const children = [...this.children, ...(this.child ? [this.child] : [])];
      await Promise.all(children.map(child => this.drain(child)));
      await this.trace.stop();
      if (this.ownsLock) await unlink(this.socket).catch(() => {});
      await this.lock?.close().catch(() => {}); this.lock = null;
      this.ownsLock = false;
    })();
  }
}
