import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { chmod, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { unsettledAdmissions } from '../core/mutations.ts';
import { cohortManifest } from './cohort-vault.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;
type Schema = 'main' | 'gtd_recovery_copy' | 'gtd_final_source';
const fileId = z.string().regex(/^[0-9]+:[0-9]+:-?[0-9]+$/u);
const claimSchema = z.object({ file: fileId, recoveryId: z.uuidv4() });
const handoverSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('sealed'), sealId: z.uuidv4(), sourceFile: fileId, claim: claimSchema.nullable() }),
  z.object({ role: z.literal('final'), sealId: z.uuidv4(), sourceFile: fileId, recoveryId: z.uuidv4(),
    digest: z.string().regex(/^[a-f0-9]{64}$/u), resumedFile: fileId.nullable() }),
]);
type Handover = z.infer<typeof handoverSchema>;
type Sealed = Extract<Handover, { role: 'sealed' }>;
type Final = Extract<Handover, { role: 'final' }>;

export class HandoverHold extends Error {
  constructor(readonly reason: 'file_identity' | 'legacy_pending' | 'admission_pending' | 'source_changed' |
    'copy_changed' | 'already_claimed' | 'inspection_only' | 'already_resumed') {
    super(reason);
  }
}

export function fileIdentity(path: string) {
  if (!isAbsolute(path)) throw new HandoverHold('file_identity');
  const info = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink !== 1n) throw new HandoverHold('file_identity');
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function readHandover(db: Database, schema: Schema = 'main'): Handover | undefined {
  if (!db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = 'gtd_cohort_handover'`).get())
    return;
  const row = db.prepare<[], { state: string }>(`SELECT state FROM ${schema}.gtd_cohort_handover WHERE singleton = 1`).get();
  return handoverSchema.parse(JSON.parse(row!.state));
}

function writeHandover(db: Database, schema: Schema, state: Handover) {
  db.prepare(`INSERT INTO ${schema}.gtd_cohort_handover VALUES (1, ?)
    ON CONFLICT(singleton) DO UPDATE SET state = excluded.state`).run(JSON.stringify(state));
}

// Phase 5 builds before the handover read only this marker. Keep it on
// both sides, including after promotion. Only the current code may reopen
// the file that claimed the seal.
export function legacyRecoveryId(db: Database, schema: Schema = 'main') {
  if (!db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = 'gtd_cohort_recovery'`).get())
    return;
  const row = db.prepare<[], { generation: string }>(`SELECT generation FROM ${schema}.gtd_cohort_recovery WHERE singleton = 1`).get();
  const id = z.uuidv4().safeParse(row?.generation);
  if (!id.success) throw new Error('GTD recovery fence is incomplete.');
  return id.data;
}

function writeLegacyRecoveryId(db: Database, schema: Schema, id: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.gtd_cohort_recovery (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation TEXT NOT NULL
  ) STRICT`);
  db.prepare(`INSERT INTO ${schema}.gtd_cohort_recovery VALUES (1, ?)
    ON CONFLICT(singleton) DO UPDATE SET generation = excluded.generation`).run(id);
}

function withFullSync<T>(db: Database, run: () => T) {
  const previous = db.pragma('synchronous', { simple: true });
  db.pragma('synchronous = FULL');
  try { return run(); }
  finally { db.pragma(`synchronous = ${previous}`); }
}

export function recoveryFence(db: Database) {
  const handover = readHandover(db);
  const recoveryId = legacyRecoveryId(db);
  if (handover && !recoveryId) {
    // Backfill databases made by the first, unpublished handover build.
    return withFullSync(db, () => db.transaction(() => {
      const current = readHandover(db);
      if (current) writeLegacyRecoveryId(db, 'main', current.role === 'sealed' ? current.sealId : current.recoveryId);
      return current;
    }).immediate());
  }
  return handover ?? (recoveryId ? { role: 'inspection' as const, recoveryId } : undefined);
}

export function resumedOnThisFile(db: Database, final: Final) {
  if (!final.resumedFile) return false;
  try { return fileIdentity(db.name) === final.resumedFile; }
  catch (error) {
    if (!(error instanceof HandoverHold)) throw error;
    return false;
  }
}

export function recoveryManifest(db: Database) {
  const row = db.prepare<[], { manifest: string }>('SELECT manifest FROM gtd_cohort_scope WHERE singleton = 1').get();
  return cohortManifest.parse(JSON.parse(row!.manifest));
}

export function sealCohort(db: Database, scope: string) {
  const sourceFile = fileIdentity(db.name);
  return withFullSync(db, () => db.transaction(() => {
    const existing = readHandover(db);
    if (existing?.role === 'final') throw new HandoverHold('already_resumed');
    if (existing?.sourceFile === sourceFile) {
      if (existing.claim) throw new HandoverHold('already_claimed');
      return existing.sealId;
    }
    if (existing) throw new HandoverHold('source_changed');
    if (legacyRecoveryId(db)) throw new HandoverHold('inspection_only');
    if (unsettledAdmissions(db, 'main', scope)) throw new HandoverHold('legacy_pending');
    const sealId = randomUUID();
    db.exec(`CREATE TABLE gtd_cohort_handover (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), state TEXT NOT NULL
    ) STRICT`);
    writeHandover(db, 'main', { role: 'sealed', sourceFile, sealId, claim: null });
    writeLegacyRecoveryId(db, 'main', sealId);
    return sealId;
  }).immediate());
}

function sealedSource(db: Database, schema: Schema, sourceFile: string, sealId: string) {
  const state = readHandover(db, schema);
  if (state?.role !== 'sealed' || state.sourceFile !== sourceFile || state.sealId !== sealId)
    throw new HandoverHold('source_changed');
  return state;
}

export function unsealCohort(db: Database, seal: Sealed) {
  withFullSync(db, () => db.transaction(() => {
    const current = sealedSource(db, 'main', fileIdentity(db.name), seal.sealId);
    if (current.claim) throw new HandoverHold('already_claimed');
    db.exec('DROP TABLE gtd_cohort_handover; DROP TABLE gtd_cohort_recovery');
  }).immediate());
}

// Hash logical SQLite contents under a snapshot/lock. Page layout, WAL state
// and checkpointing can differ even when the database contents agree.
export function snapshotDigest(db: Database, schema: Schema, receiptTable = '') {
  const hash = createHash('sha256');
  const append = (value: unknown) => hash.update(JSON.stringify(value) + '\n');
  append([db.pragma(`${schema}.user_version`, { simple: true }), db.pragma(`${schema}.application_id`, { simple: true })]);
  const objects = db.prepare<[string], { type: string; name: string; sql: string | null }>(`
    SELECT type, name, sql FROM ${schema}.sqlite_schema
    WHERE tbl_name NOT IN ('gtd_cohort_handover', 'gtd_cohort_recovery', ?) ORDER BY type, name`).all(receiptTable);
  for (const object of objects) {
    append(object);
    if (object.type !== 'table') continue;
    const table = '"' + object.name.replaceAll('"', '""') + '"';
    for (const row of db.prepare<[], unknown[]>(`SELECT _rowid_, * FROM ${schema}.${table} ORDER BY _rowid_`).raw().safeIntegers().iterate())
      append(row.map(value => Buffer.isBuffer(value) ? ['blob', value.toString('hex')] : [typeof value, String(value)]));
  }
  return hash.digest('hex');
}

export function claimFinalCopy(db: Database, originalPath: string) {
  const copy = readHandover(db);
  if (copy?.role !== 'final') throw new HandoverHold('inspection_only');
  const file = fileIdentity(db.name);
  const sourceFile = fileIdentity(originalPath);
  if (sourceFile === file || sourceFile !== copy.sourceFile || copy.resumedFile && copy.resumedFile !== file)
    throw new HandoverHold('file_identity');

  // The stock storage connection has URI filenames disabled. Keep the
  // absolute path and stat checks around ATTACH, which may create a missing
  // file if an operator removes the original during this unsupported race.
  db.prepare('ATTACH DATABASE ? AS gtd_final_source').run(originalPath);
  try {
    db.pragma('gtd_final_source.synchronous = FULL');
    // Commit only to the original here. Its write lock serializes digest,
    // claim and unseal checks. The claim itself identifies this target file
    // even if the process stops before writing anything to the target.
    db.transaction(() => {
      if (fileIdentity(originalPath) !== sourceFile || fileIdentity(db.name) !== file)
        throw new HandoverHold('file_identity');
      const source = sealedSource(db, 'gtd_final_source', sourceFile, copy.sealId);
      if (source.claim && (source.claim.file !== file || source.claim.recoveryId !== copy.recoveryId))
        throw new HandoverHold('already_claimed');
      if (snapshotDigest(db, 'gtd_final_source') !== copy.digest) throw new HandoverHold('source_changed');
      if (snapshotDigest(db, 'main') !== copy.digest) throw new HandoverHold('copy_changed');
      if (unsettledAdmissions(db)) throw new HandoverHold('admission_pending');
      // The original may still carry the first handover build's schema if
      // only the target has reloaded with the compatibility fix.
      if (!legacyRecoveryId(db, 'gtd_final_source')) writeLegacyRecoveryId(db, 'gtd_final_source', source.sealId);
      if (!source.claim) writeHandover(db, 'gtd_final_source', { ...source, claim: { file, recoveryId: copy.recoveryId } });
    }).immediate();
  } finally {
    db.exec('DETACH DATABASE gtd_final_source');
  }
  withFullSync(db, () => db.transaction(() => {
    if (fileIdentity(db.name) !== file || fileIdentity(originalPath) !== sourceFile) throw new HandoverHold('file_identity');
    if (snapshotDigest(db, 'main') !== copy.digest) throw new HandoverHold('copy_changed');
    writeHandover(db, 'main', { ...copy, resumedFile: file });
  }).immediate());
}

async function syncPath(path: string) {
  const handle = await open(path, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

export async function publishFencedBackup<T>(db: Database, options: {
  prefix: 'cohort-backup-' | 'ownership-inspection-';
  filename: 'final.db' | 'recovery.db' | 'inspection.db';
  markCopy: (recoveryId: string) => T;
  checkSource?: () => void;
}) {
  if (!isAbsolute(db.name)) throw new Error('GTD backup requires a file-backed plugin database.');
  const parent = dirname(db.name);
  const directory = await mkdtemp(join(parent, options.prefix));
  const staging = join(directory, 'staging.db');
  const path = join(directory, options.filename);
  const id = randomUUID();
  try {
    options.checkSource?.();
    await db.backup(staging);
    await chmod(staging, 0o600);
    db.prepare('ATTACH DATABASE ? AS gtd_recovery_copy').run(staging);
    let status;
    try {
      // Publish one self-contained file, including the copy's committed markers.
      if (db.pragma('gtd_recovery_copy.journal_mode = DELETE', { simple: true }) !== 'delete')
        throw new Error('GTD backup could not close the copy journal.');
      db.pragma('gtd_recovery_copy.synchronous = FULL');
      status = db.transaction(() => {
        writeLegacyRecoveryId(db, 'gtd_recovery_copy', id);
        return options.markCopy(id);
      }).immediate();
      if (db.pragma('gtd_recovery_copy.integrity_check', { simple: true }) !== 'ok')
        throw new Error('GTD recovery copy failed its integrity check.');
    } finally {
      db.exec('DETACH DATABASE gtd_recovery_copy');
    }
    await syncPath(staging);
    options.checkSource?.();
    await rename(staging, path);
    await syncPath(directory);
    await syncPath(parent);
    return { path, recoveryId: id, ...status };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    if (error instanceof HandoverHold) throw error;
    throw new Error('GTD backup could not be published.');
  }
}

export async function backupCohort(db: Database, handover?: { seal: Sealed; scope: string; cohortEvidenceHeld: () => boolean }) {
  if (handover && fileIdentity(db.name) !== handover.seal.sourceFile) throw new HandoverHold('file_identity');
  return publishFencedBackup(db, { prefix: 'cohort-backup-', filename: handover ? 'final.db' : 'recovery.db', markCopy(id) {
    if (!handover) {
      db.exec('DROP TABLE IF EXISTS gtd_recovery_copy.gtd_cohort_handover');
      return;
    }
    const sourceFile = fileIdentity(db.name);
    const current = sealedSource(db, 'main', sourceFile, handover.seal.sealId);
    const copied = sealedSource(db, 'gtd_recovery_copy', sourceFile, current.sealId);
    if (current.claim || copied.claim) throw new HandoverHold('already_claimed');
    if (unsettledAdmissions(db, 'gtd_recovery_copy', handover.scope)) throw new HandoverHold('legacy_pending');
    writeHandover(db, 'gtd_recovery_copy', { role: 'final', sealId: current.sealId, sourceFile: current.sourceFile,
      recoveryId: id, digest: snapshotDigest(db, 'gtd_recovery_copy'), resumedFile: null });
    if (handover.cohortEvidenceHeld()) return { resume: 'held', reason: 'cohort_evidence_held' } as const;
    if (unsettledAdmissions(db, 'gtd_recovery_copy')) return { resume: 'held', reason: 'admission_pending' } as const;
    return { resume: 'candidate' } as const;
  } });
}
