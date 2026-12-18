import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { AccountUnavailable, CloudError, evidence, type CheckpointStage } from '../core/ports.ts';
import { SYNC_TRANSFER_LIMIT } from './rclone-cloud-provider.ts';
import type { CommandRunner } from './rclone-process.ts';

const MAX_LISTING = 32 * 1024 * 1024;
const listingName = /^([^\x00-\x1f\x7f/]+)\.path([12])\.lst$/;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type Pair = { names: [string, string]; bytes: [Buffer, Buffer]; witness: string };
type Receipt = { phase: 'dispatched' | 'verified' | 'blocked'; checkpoint: string; final: string | null; stage: CheckpointStage };

async function ownedFile(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid?.() || (before.mode & 0o022) !== 0 ||
        before.size < 1 || before.size > limit) throw new CloudError('recovery_required');
    const data = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await lstat(path);
    if (offset !== before.size || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new CloudError('recovery_required');
    return data.subarray(0, offset);
  } finally { await file.close(); }
}

async function pair(directory: string, suffix = ''): Promise<Pair> {
  const names = (await readdir(directory)).filter(name => name.endsWith('.lst' + suffix) &&
    listingName.test(suffix ? name.slice(0, -suffix.length) : name)).sort()
    .map(name => suffix ? name.slice(0, -suffix.length) : name);
  if (names.length !== 2 || !names[0]!.endsWith('.path1.lst') || names[1] !== names[0]!.replace(/\.path1\.lst$/, '.path2.lst')) throw new CloudError('recovery_required');
  const paths = names as Pair['names'];
  const bytes = await Promise.all(paths.map(name => ownedFile(join(directory, name + suffix), MAX_LISTING))) as Pair['bytes'];
  return { names: paths, bytes, witness: digest(Buffer.from(JSON.stringify([paths, bytes.map(digest)]))) };
}

// Native rclone still holds its own bisync lock and restores its own listings.
// BB only copies evidence to an isolated workdir for read-only assessment.
export class CheckpointRecovery {
  constructor(private db: Database.Database, private root: string, private clock: () => number) {}

  start() {
    this.db.exec(`CREATE TABLE IF NOT EXISTS icloud_sync_checkpoint (
      mirror_id TEXT PRIMARY KEY, phase TEXT NOT NULL, checkpoint TEXT NOT NULL, final TEXT, stage TEXT NOT NULL
    );`);
  }

  status(id: string) {
    return this.db.prepare('SELECT phase, checkpoint, final, stage FROM icloud_sync_checkpoint WHERE mirror_id=?').get(id) as Receipt | undefined;
  }
  private save(id: string, receipt: Receipt) {
    this.db.prepare(`INSERT INTO icloud_sync_checkpoint VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(mirror_id) DO UPDATE SET phase=excluded.phase, checkpoint=excluded.checkpoint, final=excluded.final, stage=excluded.stage`)
      .run(id, receipt.phase, receipt.checkpoint, receipt.final, receipt.stage);
  }
  clearVerified(id: string) {
    this.db.prepare("DELETE FROM icloud_sync_checkpoint WHERE mirror_id=? AND phase='verified'").run(id);
  }

  async needsRecovery(id: string, directory: string) {
    const receipt = this.status(id);
    if (receipt && receipt.phase !== 'verified') return true;
    const files = await readdir(directory);
    const regular = files.filter(name => listingName.test(name));
    return regular.length !== 2 || !regular.some(name => name.endsWith('.path1.lst') &&
      regular.includes(name.replace(/\.path1\.lst$/, '.path2.lst')));
  }

  async recover(id: string, args: string[], run: CommandRunner, validate: (afterDispatch?: boolean) => Promise<void>) {
    const directory = args[args.indexOf('--workdir') + 1]!;
    const existing = this.status(id);
    let stage: CheckpointStage = 'identity', dispatched = false, witness = existing?.checkpoint ?? '';
    try {
      await validate();
      if (existing?.phase === 'dispatched' || existing?.phase === 'blocked') {
        stage = existing.stage;
        dispatched = true;
        throw new CloudError('recovery_required');
      }
      if (existing?.phase === 'verified') {
        stage = 'final_verification';
        dispatched = true;
        const final = await pair(directory);
        if (final.witness !== existing.final) throw new CloudError('recovery_required');
        await this.verify(args, run);
        await validate(true);
        return;
      }
      stage = 'baseline';
      const older = await pair(directory, '-old');
      witness = older.witness;
      const regular = (await readdir(directory)).filter(name => listingName.test(name));
      if (regular.length >= 2) throw new CloudError('recovery_required');
      for (const name of regular) {
        const index = older.names.indexOf(name);
        if (index < 0 || digest(await ownedFile(join(directory, name), MAX_LISTING)) !== digest(older.bytes[index]!))
          throw new CloudError('recovery_required');
      }
      // Respect native lock expiration. No deletion, rewriting or override.
      const lock = join(directory, older.names[0].replace(/\.path1\.lst$/, '.lck'));
      const lockInfo = await lstat(lock).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      if (lockInfo) {
        stage = 'native_lock';
        const data = JSON.parse((await ownedFile(lock, 16_384)).toString('utf8'));
        const expires = typeof data.TimeExpires === 'string' ? Date.parse(data.TimeExpires) : NaN;
        if (!Number.isFinite(expires) || expires > this.clock() + 130_000) throw new CloudError('recovery_required');
        if (expires >= this.clock()) throw new CloudError('busy');
      }
      stage = 'preview';
      const preview = await mkdtemp(join(this.root, 'checkpoint-'));
      try {
        await Promise.all(older.names.map((name, i) => writeFile(join(preview, name), older.bytes[i]!, { mode: 0o600, flag: 'wx' })));
        const previewArgs = args.slice();
        previewArgs[previewArgs.indexOf('--workdir') + 1] = preview;
        const check = previewArgs.slice();
        check[check.indexOf('--check-sync=true')] = '--check-sync=only';
        await run(check);
        await run([...previewArgs, '--dry-run']);
      } finally { await rm(preview, { recursive: true, force: true }); }
      stage = 'identity';
      await validate();
      stage = 'baseline';
      if ((await pair(directory, '-old')).witness !== witness) throw new CloudError('recovery_required');
      stage = 'transfer';
      this.save(id, { phase: 'dispatched', checkpoint: witness, final: null, stage });
      dispatched = true;
      await run(args);
      stage = 'final_verification';
      const final = await pair(directory);
      await this.verify(args, run);
      await validate(true);
      if ((await pair(directory)).witness !== final.witness) throw new CloudError('recovery_required');
      this.save(id, { phase: 'verified', checkpoint: witness, final: final.witness, stage });
    } catch (error) {
      if (!dispatched && error instanceof CloudError && error.category === 'busy') throw error;
      if (dispatched) this.save(id, { phase: 'blocked', checkpoint: witness, final: null, stage });
      const proof = evidence(error);
      const reason = error instanceof CloudError && (error.category === 'authentication' || error.category === 'provider_rejected') ? error.category
        : !dispatched && (stage === 'identity' && error instanceof CloudError && error.category === 'sync_failed' ||
          proof?.kind === 'command_exit' && (proof.exitCode === 5 || proof.native === 'retryable_abort' && proof.reason === 'listing_failure'))
          ? 'sync_failed' : 'recovery_required';
      const details = { kind: 'checkpoint_recovery' as const, stage, dispatched,
        command: proof && proof.kind !== 'checkpoint_recovery' && proof.kind !== 'post_run_reconcile' ? proof : null };
      if (error instanceof AccountUnavailable) throw new AccountUnavailable(reason, details, error.commandId, error.accountFailure, dispatched);
      throw new CloudError(reason, details, error instanceof CloudError ? error.commandId : null);
    }
  }

  private async verify(args: string[], run: CommandRunner) {
    const listings = args.slice();
    listings[listings.indexOf('--check-sync=true')] = '--check-sync=only';
    await run(listings);
    await run(['check', args[1]!, args[2]!, '--download', '--retries', '1', '--low-level-retries', '1',
      '--max-transfer', SYNC_TRANSFER_LIMIT, '--cutoff-mode', 'hard']);
  }
}
