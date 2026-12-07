import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { cohortManifest } from './cohort-vault.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;

export function recoveryGeneration(db: Database): string | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gtd_cohort_recovery'").get())
    return;
  const row = db.prepare<[], { generation: string }>('SELECT generation FROM gtd_cohort_recovery WHERE singleton = 1').get();
  const generation = z.uuidv4().safeParse(row?.generation);
  if (!generation.success) throw new Error('GTD recovery fence is incomplete.');
  return generation.data;
}

export function recoveryManifest(db: Database) {
  const row = db.prepare<[], { manifest: string }>('SELECT manifest FROM gtd_cohort_scope WHERE singleton = 1').get();
  return cohortManifest.parse(JSON.parse(row!.manifest));
}

export async function backupCohort(db: Database) {
  const directory = await mkdtemp(join(tmpdir(), 'gtd-cohort-backup-'));
  const staging = join(directory, 'staging.db');
  const path = join(directory, 'recovery.db');
  const generation = randomUUID();
  try {
    await db.backup(staging);
    await chmod(staging, 0o600);
    db.prepare('ATTACH DATABASE ? AS gtd_recovery_copy').run(staging);
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE gtd_recovery_copy.gtd_cohort_recovery (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation TEXT NOT NULL
        ) STRICT`);
        db.prepare('INSERT INTO gtd_recovery_copy.gtd_cohort_recovery VALUES (1, ?)').run(generation);
      })();
      if (db.pragma('gtd_recovery_copy.integrity_check', { simple: true }) !== 'ok')
        throw new Error('GTD recovery copy failed its integrity check.');
    } finally {
      db.exec('DETACH DATABASE gtd_recovery_copy');
    }
    await rename(staging, path);
    return { path, generation };
  } catch {
    await rm(directory, { recursive: true, force: true });
    throw new Error('GTD cohort backup could not be published.');
  }
}
