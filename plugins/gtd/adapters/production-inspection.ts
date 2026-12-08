import { lstatSync, realpathSync } from 'node:fs';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { unsettledAdmissions } from '../core/mutations.ts';
import { fileIdentity, HandoverHold, legacyRecoveryId, publishFencedBackup, snapshotDigest } from './cohort-handover.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;
const receiptTable = 'gtd_production_inspection';
const receiptSchema = z.strictObject({
  version: z.literal(1), kind: z.literal('production_inspection'), recoveryId: z.uuidv4(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
});

export function hasProductionInspectionFence(db: Database) {
  const names = db.prepare<[], { name: string }>(`SELECT name FROM sqlite_schema WHERE name IN
    ('gtd_production_inspection', 'gtd_cohort_recovery', 'gtd_cohort_scope')`).all().map(row => row.name);
  // An orphaned compatibility marker still holds if the receipt is missing.
  return names.includes(receiptTable) || names.includes('gtd_cohort_recovery') && !names.includes('gtd_cohort_scope');
}

function describe(db: Database, schema: 'main' | 'gtd_recovery_copy') {
  const row = db.prepare<[], { owners: number; activeOwners: number; retainedAttempts: number }>(`
    SELECT count(*) AS owners, count(*) FILTER (WHERE active = 1) AS activeOwners,
      count(*) FILTER (WHERE json_type(checkpoint, '$.attempt') = 'object') AS retainedAttempts
    FROM ${schema}.gtd_production_owners`).get()!;
  const requests = db.prepare<[], { pendingProduction: number }>(`
    SELECT count(*) AS pendingProduction FROM ${schema}.gtd_production_requests WHERE state = 'pending'`).get()!;
  return { ...row, ...requests, unsettledAdmissions: unsettledAdmissions(db, schema) };
}

export function inspectProductionBackup(db: Database) {
  return db.transaction(() => {
    const row = db.prepare<[], { receipt: string }>(`SELECT receipt FROM ${receiptTable} WHERE singleton = 1`).get();
    const receipt = receiptSchema.parse(JSON.parse(row!.receipt));
    if (legacyRecoveryId(db) !== receipt.recoveryId ||
        db.pragma('integrity_check', { simple: true }) !== 'ok' ||
        snapshotDigest(db, 'main', receiptTable) !== receipt.digest)
      throw new HandoverHold('copy_changed');
    return { state: 'fenced' as const, verification: 'verified' as const, receipt, ...describe(db, 'main') };
  })();
}

function identifySource(path: string) {
  if (lstatSync(path).isSymbolicLink()) throw new HandoverHold('file_identity');
  return { identity: fileIdentity(path), path: realpathSync(path) };
}

export function productionInspectionBackup(db: Database) {
  // Bind the backup command to the file at plugin load. This protects the
  // managed backup operation, not admission to an unmarked database.
  let source: ReturnType<typeof identifySource> | undefined;
  try { source = identifySource(db.name); } catch { /* In-memory or unverifiable storage. */ }
  const checkSource = () => {
    if (!source) throw new HandoverHold('file_identity');
    const current = identifySource(db.name);
    if (source.identity !== current.identity || source.path !== current.path)
      throw new HandoverHold('source_changed');
    if (legacyRecoveryId(db)) throw new HandoverHold('inspection_only');
  };
  return () => publishFencedBackup(db, { prefix: 'ownership-inspection-', filename: 'inspection.db', checkSource,
    markCopy(recoveryId) {
      checkSource();
      const schema = 'gtd_recovery_copy';
      const digest = snapshotDigest(db, schema, receiptTable);
      // A source commit during the online backup can invalidate the comparison.
      // Hold publication if the attached snapshot and live rows disagree.
      if (snapshotDigest(db, 'main', receiptTable) !== digest) throw new HandoverHold('source_changed');
      const receipt = receiptSchema.parse({ version: 1, kind: 'production_inspection', recoveryId, digest });
      db.exec(`CREATE TABLE ${schema}.${receiptTable} (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), receipt TEXT NOT NULL
      ) STRICT`);
      db.prepare(`INSERT INTO ${schema}.${receiptTable} VALUES (1, ?)`).run(JSON.stringify(receipt));
      return { state: 'fenced' as const, verification: 'verified' as const, receipt, ...describe(db, schema) };
    },
  });
}
