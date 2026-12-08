import { createHash } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import type { noteChange, noteChangeOutcome } from '../contract.ts';
import { noteOperationId } from './operation-id.ts';
import type { Obsidian } from './service.ts';

type Change = z.infer<typeof noteChange>;
type Outcome = z.infer<typeof noteChangeOutcome>;
type Request = { digest: string; operation_id: string; outcome: 'accepted' | 'rejected' | null };

export function noteChanges(bb: BbPluginApi, vault: Obsidian) {
  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS note_change_requests (
    request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, operation_id TEXT NOT NULL, outcome TEXT, vault_id TEXT
  )`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('note_change_requests') WHERE name = 'vault_id'").get())
    db.exec('ALTER TABLE note_change_requests ADD COLUMN vault_id TEXT');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('note_change_requests') WHERE name = 'path'").get())
    db.exec('ALTER TABLE note_change_requests ADD COLUMN path TEXT');
  const find = db.prepare('SELECT digest, operation_id, outcome FROM note_change_requests WHERE request_id = ?');
  const claim = db.prepare('INSERT INTO note_change_requests (request_id, digest, operation_id, vault_id, path) VALUES (?, ?, ?, ?, ?)');
  const bindLegacy = db.prepare('UPDATE note_change_requests SET vault_id = ?, path = ? WHERE request_id = ? AND path IS NULL');
  const finish = db.prepare('UPDATE note_change_requests SET outcome = ? WHERE request_id = ?');
  const active = new Map<string, { digest: string; task: Promise<Outcome> }>();

  return ({ requestId, change, excludedProjectId, excludedProjectIds = [], excludedAreaIds = [] }: {
    requestId: string; change: Change; excludedProjectId?: string; excludedProjectIds?: string[]; excludedAreaIds?: string[];
  }, signal: AbortSignal): Promise<Outcome> => {
    const digest = createHash('sha256').update(JSON.stringify(change)).digest('hex');
    const current = active.get(requestId);
    if (current) return current.digest === digest ? current.task : Promise.resolve('rejected');
    const prior = find.get(requestId) as Request | undefined;
    if (prior?.digest !== undefined && prior.digest !== digest) return Promise.resolve('rejected');
    if (prior?.outcome) return Promise.resolve(prior.outcome);
    if (signal.aborted) return Promise.resolve('retry');

    const operationId = prior?.operation_id ?? noteOperationId();
    if (!prior) claim.run(requestId, digest, operationId, change.vaultId, change.path);
    else bindLegacy.run(change.vaultId, change.path, requestId);
    const fenced = new Set([...excludedProjectIds, ...excludedAreaIds].map(id => id.toLowerCase()));
    if (excludedProjectId) fenced.add(excludedProjectId.toLowerCase());
    const task = vault.applyNoteChange(change, operationId, Boolean(prior), signal, fenced).then(outcome => {
      if (outcome === 'accepted' || outcome === 'rejected') finish.run(outcome, requestId);
      return outcome;
    }).finally(() => active.delete(requestId));
    active.set(requestId, { digest, task });
    return task;
  };
}

export function pendingNoteChanges(db: ReturnType<BbPluginApi['storage']['database']>, vaultId: string) {
  // A legacy ticket cannot be attributed without its original request.
  return !!db.prepare('SELECT 1 FROM note_change_requests WHERE outcome IS NULL AND (vault_id IS NULL OR vault_id = ?) LIMIT 1')
    .get(vaultId);
}

export function pendingNoteChangeAt(db: ReturnType<BbPluginApi['storage']['database']>, vaultId: string,
  overlaps: (path: string) => boolean) {
  const rows = db.prepare(`SELECT path FROM note_change_requests WHERE outcome IS NULL AND (vault_id IS NULL OR vault_id = ?)`)
    .iterate(vaultId) as Iterable<{ path: string | null }>;
  for (const { path } of rows) if (path === null || overlaps(path)) return true;
  return false;
}
