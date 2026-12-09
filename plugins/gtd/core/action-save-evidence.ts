import { cliCommand, PluginCliError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { vaultRpc } from '../adapters/obsidian.ts';
import { errorCodes } from './model.ts';

const id = z.uuid();
export const actionSaveEvidenceTool = 'gtd_inspect_action_save';
const stages = z.enum(['preparing', 'obsidian_request', 'obsidian_reply']);
type Stage = z.infer<typeof stages>;
const outcomes = z.enum(['saved_locally_pending_sync', 'not_saved', 'unchanged', 'uncertain']);
type Outcome = z.infer<typeof outcomes>;
const categories = z.enum([...errorCodes, 'changed', 'invalid_section', 'missing_action', 'nested_actions', 'busy',
  'not_saved', 'uncertain', 'unknown', 'reply_unavailable', 'receipt_mismatch', 'evidence_storage_unavailable']);
const entry = z.object({ stage: stages, outcome: outcomes.nullable(), category: categories.nullable(), at: z.iso.datetime() });
const receipt = z.strictObject({
  source: z.enum(['obsidian_ledger', 'icloud_receipt', 'obsidian_pending']),
  stage: z.enum(['intent_recorded', 'publication_dispatched', 'terminal_receipt']),
  outcome: outcomes.exclude(['unchanged']),
  at: z.iso.datetime(),
});
const receiptLookup = z.strictObject({
  receipt: receipt.nullable(), coverage: z.enum(['available', 'unavailable', 'no_connected_vault']),
});

export function actionSaveEvidence(bb: BbPluginApi, ownedRequest?: (id: string) =>
  { state: 'local' | 'applied' | 'unchanged' | 'pending' | 'needs_attention'; saveId: string | null } | undefined) {
  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS action_save_evidence (
    operation_id TEXT PRIMARY KEY, stage TEXT NOT NULL, outcome TEXT, category TEXT, at TEXT NOT NULL
  )`);
  const storageWarning = (operationId: string) => bb.log.warn(`GTD actions_write evidence_storage_unavailable operationId=${operationId}`);
  // Keep recent operation metadata only. This index owns neither saves nor their receipts.
  const begin = (operationId: string) => {
    try {
      return db.transaction(() => {
        const inserted = db.prepare(`INSERT OR IGNORE INTO action_save_evidence VALUES (?, 'preparing', NULL, NULL, ?)`)
          .run(operationId, new Date().toISOString()).changes === 1;
        db.exec(`DELETE FROM action_save_evidence WHERE rowid IN (
          SELECT rowid FROM action_save_evidence ORDER BY rowid DESC LIMIT -1 OFFSET 2048
        )`);
        return inserted;
      })();
    } catch { storageWarning(operationId); return true; }
  };
  const record = (operationId: string, stage: Stage, outcome: Outcome | null, category?: string) => {
    const safe = category ? categories.safeParse(category).data ?? 'unknown' : null;
    try {
      db.prepare('UPDATE action_save_evidence SET stage = ?, outcome = ?, category = ?, at = ? WHERE operation_id = ?')
        .run(stage, outcome, safe, new Date().toISOString(), operationId);
    } catch { storageWarning(operationId); }
    if (safe) bb.log.warn(`GTD actions_write ${safe} stage=${stage} operationId=${operationId}`);
  };
  const inspect = async (operationId: string, signal: AbortSignal) => {
    const owned = ownedRequest?.(operationId);
    if (owned) return {
      operationId, domainCommit: 'committed', localSaveOperationId: owned.saveId,
      status: owned.state === 'local' ? 'saved_in_gtd' : owned.state === 'applied' ? 'confirmed_local_save' : owned.state === 'unchanged' ? 'unchanged' : 'unresolved',
      delivery: owned.state,
    };
    let gtd: z.infer<typeof entry> | null = null;
    let gtdCoverage: 'available' | 'unavailable' = 'available';
    try {
      const row = db.prepare('SELECT stage, outcome, category, at FROM action_save_evidence WHERE operation_id = ?').get(operationId);
      if (row) gtd = entry.parse(row);
    } catch { gtdCoverage = 'unavailable'; }
    // A GTD rejection/no-op during preparation never called Obsidian.
    const beforeRequest = gtd?.stage === 'preparing' && gtd.outcome !== null;
    let obsidian: z.infer<typeof receiptLookup> | null = null;
    if (!beforeRequest) {
      try {
        obsidian = receiptLookup.parse(await vaultRpc(bb.sdk, 'actionSaveReceipt', { operationId }, signal));
      } catch { obsidian = { receipt: null, coverage: 'unavailable' }; }
    }
    const saved = obsidian?.receipt;
    const terminal = saved?.stage === 'terminal_receipt' && saved.outcome !== 'uncertain' ? saved.outcome : null;
    const inconsistent = terminal && gtd?.outcome && gtd.outcome !== 'uncertain' && terminal !== gtd.outcome;
    const outcome = inconsistent ? null : terminal ?? gtd?.outcome;
    const status = outcome === 'saved_locally_pending_sync' ? 'confirmed_local_save'
      : outcome === 'not_saved' ? 'rejected_before_publication'
        : outcome === 'unchanged' ? 'unchanged' : 'unresolved';
    const missingEvidence = inconsistent ? 'consistent_operation_evidence' : status !== 'unresolved' ? null
      : saved || gtd?.stage === 'obsidian_request' || gtd?.stage === 'obsidian_reply' ? 'terminal_publication_or_rejection_evidence'
        : gtd ? 'completed_preparation_or_dispatch_evidence' : 'operation_record';
    return {
      operationId, status, lastKnownStage: saved?.stage ?? gtd?.stage ?? null, missingEvidence,
      gtd, gtdCoverage, obsidian,
    };
  };

  bb.agents.registerTool({
    name: actionSaveEvidenceTool, parameters: z.strictObject({ operationId: id }),
    description: 'Read-only lookup for a GTD action save using its exact operation UUID. Use after Save unconfirmed or a lost reply. Reports the last known stage, sanitized category, receipt coverage and missing evidence. Share the structured result with Toolsmith when requested. Do not replay an unresolved save.',
    async execute({ operationId }, context) {
      return { content: [{ type: 'text', text: JSON.stringify(await inspect(operationId, context.signal)) }] };
    },
  });
  const command = cliCommand({ summary: 'Inspect one action save by its exact operation ID (read-only)', options: {
    'operation-id': { type: 'string', required: true, description: 'Exact operation UUID from the save' },
  }, async run(input, context) {
    const parsed = id.safeParse(input.options['operation-id']);
    if (!parsed.success) throw new PluginCliError('Supply the exact operation UUID.', { code: 'invalid_input' });
    return { exitCode: 0, stdout: JSON.stringify(await inspect(parsed.data, context.signal ?? AbortSignal.timeout(10000))) };
  } });
  return { begin, record, command };
}
