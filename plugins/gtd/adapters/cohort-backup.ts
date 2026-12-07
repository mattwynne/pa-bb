import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { cohortManifest } from './cohort-vault.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;

export function recoveryId(db: Database): string | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gtd_cohort_recovery'").get())
    return;
  const row = db.prepare<[], { generation: string }>('SELECT generation FROM gtd_cohort_recovery WHERE singleton = 1').get();
  const id = z.uuidv4().safeParse(row?.generation);
  if (!id.success) throw new Error('GTD recovery fence is incomplete.');
  return id.data;
}

export function recoveryManifest(db: Database) {
  const row = db.prepare<[], { manifest: string }>('SELECT manifest FROM gtd_cohort_scope WHERE singleton = 1').get();
  return cohortManifest.parse(JSON.parse(row!.manifest));
}

async function syncPath(path: string) {
  const handle = await open(path, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

export async function backupCohort(db: Database) {
  if (!isAbsolute(db.name)) throw new Error('GTD backup requires a file-backed plugin database.');
  const parent = dirname(db.name);
  const directory = await mkdtemp(join(parent, 'cohort-backup-'));
  const staging = join(directory, 'staging.db');
  const path = join(directory, 'recovery.db');
  const id = randomUUID();
  try {
    await db.backup(staging);
    await chmod(staging, 0o600);
    db.prepare('ATTACH DATABASE ? AS gtd_recovery_copy').run(staging);
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE gtd_recovery_copy.gtd_cohort_recovery (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation TEXT NOT NULL
        ) STRICT`);
        db.prepare('INSERT INTO gtd_recovery_copy.gtd_cohort_recovery VALUES (1, ?)').run(id);
      })();
      if (db.pragma('gtd_recovery_copy.integrity_check', { simple: true }) !== 'ok')
        throw new Error('GTD recovery copy failed its integrity check.');
    } finally {
      db.exec('DETACH DATABASE gtd_recovery_copy');
    }
    await syncPath(staging);
    await rename(staging, path);
    await syncPath(directory);
    await syncPath(parent);
    return { path, recoveryId: id };
  } catch {
    await rm(directory, { recursive: true, force: true });
    throw new Error('GTD cohort backup could not be published.');
  }
}
