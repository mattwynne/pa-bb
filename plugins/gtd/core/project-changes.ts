import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { noteEvidence, ObsidianBackend, readVaultInventory, relativeFolder, vaultOptions, type ProjectEvidence } from '../adapters/obsidian.ts';
import { readThreadReferences } from './thread-references.ts';
import { areaIdsSchema, deferDate, projectAreaIds, statuses } from './model.ts';
import { projectActionInput, projectName, projectTitle, reference } from '../contract.ts';
import { noteSaveReceipt } from '../contract.ts';
import { isDeepStrictEqual } from 'node:util';
import { chooseProjectEmoji, leadingEmoji, parseProjectEmoji } from './project-emoji.ts';
import { noteOperationId as operationId } from './operation-id.ts';
import { hasProjectCompanion, statusMoveDestination } from './project-move-target.ts';
import type { OwnedProjectMove, projectActionOwnership } from '../adapters/project-action-ownership.ts';

export const changeNames = [
  'gtd_browse_area_targets',
  'gtd_prepare_project_change',
  'gtd_check_project_change',
  'gtd_defer_project',
  'gtd_change_project',
  'gtd_apply_project_change',
] as const;
const projectMove = z.enum(['standalone', 'paired']);
const moveOutcome = z.enum(['moved_locally_pending_sync', 'moved_supported_links_updated', 'moved_links_partial', 'project_move_partial', 'not_moved', 'uncertain']);
type MoveOutcome = z.infer<typeof moveOutcome>;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const deferInput = z.object({
  id: relativeFolder.refine(id => id.endsWith('.md'), 'Use the exact project landing-note ID.'),
  deferUntil: deferDate,
}).strict();
export const deferToolInput = deferInput.extend({
  id: reference.shape.id, source: reference.shape.source.optional(), requestId: z.uuid().optional(),
});
const savedLocally = 'saved_locally_pending_sync';
function relativeAreaReference(value: unknown) {
  if (typeof value !== 'string') return false;
  try { return /^\.{1,2}\//.test(decodeURIComponent(value.trim().replace(/^\[\[/, ''))); }
  catch { return false; }
}
function localFieldHash(value: unknown) {
  return createHash('sha256').update(JSON.stringify({ value })).digest('hex');
}
const planLifetime = 7 * 86400000;
export const browseInput = z
  .object({ folder: relativeFolder.optional(), offset: z.number().int().min(0).max(5000).optional() })
  .strict();
const changeParameters = z.object({
  source: z.string().min(1).max(128),
  id: relativeFolder,
  areaPath: relativeFolder.nullable().optional(),
  areaPaths: areaIdsSchema.optional(),
  status: z.enum(statuses).optional(),
}).strict();
const oneChange = (x: z.infer<typeof changeParameters>) => [x.areaPath, x.areaPaths, x.status].filter(value => value !== undefined).length === 1;
export const prepareInput = changeParameters.extend({ expectedHash: hash }).refine(oneChange, 'Choose exactly one change.');
export const changeInput = changeParameters.extend({
  requestId: z.uuid().optional(), name: projectTitle.optional(),
}).refine(({ name, ...change }) => name === undefined ? oneChange(change) :
  [change.areaPath, change.areaPaths, change.status].every(value => value === undefined), 'Choose exactly one change.');
export const applyInput = z.object({ planId: z.string().uuid() }).strict();
export const checkInput = z
  .object({
    planId: z.string().uuid(),
    receipt: z
      .object({
        operationId: z.string().uuid(),
        vaultId: z.string(),
        path: relativeFolder,
        destination: relativeFolder,
        physical: z.literal('moved_locally_pending_sync'),
        outcome: z.literal('moved_supported_links_updated'),
      })
      .optional(),
    finishLinks: z.boolean().optional(),
  })
  .strict();
const moveReceipt = z.object({
  operationId: z.string().uuid(), vaultId: z.string(), path: relativeFolder, destination: relativeFolder,
  outcome: z.enum(['moved_locally_pending_sync', 'not_moved', 'uncertain']),
  localExpectedHash: hash.optional(),
  legacy: z.object({
    paired: z.boolean(),
    expectedHash: hash.optional(),
    root: relativeFolder.optional(),
    outcome: moveOutcome,
  }).optional(),
});
const outcomeFor = (receipt: z.infer<typeof moveReceipt> | null): MoveOutcome | null =>
  receipt?.legacy?.outcome ?? receipt?.outcome ?? null;
type Config = { vaultId: string; projectsFolder: string; areasFolder: string };
type Reactivation = { owner: string; destination: string; date: string; planId: string; cleanupId?: string };
type ReactivationFailure = 'inventory_unavailable' | 'candidate_blocked' | 'move_blocked' | 'move_unconfirmed' |
  'links_pending' | 'cleanup_unconfirmed';
export const pacificCalendar = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Vancouver', year: 'numeric', month: '2-digit', day: '2-digit',
});
const reactivationRetryMs = 15 * 60_000;
type Plan = {
  config: Config;
  source: string;
  id: string;
  owner: string;
  expectedHash: string;
  areaPath?: string | null;
  areaPaths?: string[];
  destination?: string;
  project?: z.infer<typeof projectMove>;
  originalArea?: string;
  originalAreas?: string[];
  settled?: true;
  threads: string[];
  direct?: true;
  noteAttempted?: boolean;
  noteRefused?: true;
  ownedGeneration?: string;
  folderOperation?: string;
  folderAttempted?: boolean;
  relativeAreaDeclaration?: unknown;
  areaOperation?: string;
  status?: string;
  standalone?: true;
  reviewProof?: string;
};
const assignmentPaths = (plan: Plan) => plan.areaPaths ?? (plan.areaPath ? [plan.areaPath] : []);
const originalAreaPaths = (plan: Plan) => plan.originalAreas ?? (plan.originalArea ? [plan.originalArea] : []);
const areaValue = (paths: string[]) => paths.length === 1 ? paths[0] : paths;
function assignmentMatches(plan: Plan, props: Record<string, unknown>, observed: readonly string[]) {
  const paths = assignmentPaths(plan);
  return paths.length
    ? isDeepStrictEqual(props.area, areaValue(paths)) && isDeepStrictEqual(observed, paths)
    : !Object.hasOwn(props, 'area') && observed.length === 0;
}
type Deferral = {
  owner: string;
  destination: string;
  date: string;
  fieldHash: string;
  movePlan?: string;
  dateAttempt?: string;
  completed?: 'deferred' | 'move_repairs_pending';
};
class ChangeError extends Error {}
const refuse = (message: string): never => {
  throw new ChangeError(message);
};
export function checkSuppliedMoveReceipt(receipt: z.infer<typeof checkInput>['receipt'], move?: {
  operationId: string; source: string | null; owner: string | null; destination?: string | null; refused?: boolean;
}) {
  if (receipt && (!move || move.refused || receipt.operationId !== move.operationId || receipt.vaultId !== move.source ||
      receipt.path !== move.owner || receipt.destination !== move.destination))
    refuse('The receipt does not match this project plan.');
}
export function safeChangeError(e: unknown) {
  return e instanceof ChangeError
    ? e.message
    : 'Evidence unavailable or changed. Inspect the plan, note and receipts before any further write.';
}
export function projectChanges(bb: BbPluginApi, settings: () => Promise<Config & { automaticReactivation?: boolean }>,
  reactivationClock = Date.now, chooseEmoji = chooseProjectEmoji, cohortFence?: (source: string, id: string) => boolean,
  production?: Pick<ReturnType<typeof projectActionOwnership>, 'reviewMove' | 'runMove' | 'moveFence' | 'fence'>,
  catalog?: { ownsProject(source: string, path: string): boolean; ownsPlan(planId: string): boolean }) {
  const db = bb.storage.database();
  db.exec(
    `CREATE TABLE IF NOT EXISTS project_change_plans (id TEXT PRIMARY KEY, created INTEGER NOT NULL, plan TEXT NOT NULL, move_op TEXT, attempted TEXT NOT NULL DEFAULT '[]')`,
  );
  db.exec(`CREATE TABLE IF NOT EXISTS project_deferrals (
    scope TEXT NOT NULL, owner TEXT NOT NULL, destination TEXT NOT NULL, created INTEGER NOT NULL,
    move_plan TEXT, complete INTEGER NOT NULL, request TEXT NOT NULL, PRIMARY KEY (scope, owner)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_reactivation_runs (
    scope TEXT PRIMARY KEY, completed_day TEXT NOT NULL, attempt_day TEXT NOT NULL, retry_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS project_reactivations (
    scope TEXT NOT NULL, owner TEXT NOT NULL, plan_id TEXT NOT NULL UNIQUE,
    request TEXT NOT NULL, PRIMARY KEY (scope, owner)
  )`);
  if (catalog) db.exec(`CREATE TABLE IF NOT EXISTS gtd_imported_move_outcomes (
    id TEXT PRIMARY KEY, evidence TEXT NOT NULL
  ) STRICT`);
  type HistoricalMoveOutcome = {
    state: 'links_verified' | 'move_not_verified';
    operationId: string;
    source: string;
    owner: string;
    destination: string;
    folderOperationId?: string;
    moveOutcome: 'moved_locally_pending_sync' | 'moved_supported_links_updated' | 'not_moved';
  };
  function retainHistoricalMoves(scope: { source: string; root: string; projectsFolder: string; areasFolder: string }) {
    const selection = [scope.source, scope.root].filter(Boolean).join('/');
    const rows = db.prepare<[string, string, string, string], { id: string; move_op: string | null; plan: string }>(`
      SELECT id, move_op, plan FROM project_change_plans
      WHERE json_extract(plan, '$.settled') = 1
        AND json_extract(plan, '$.source') = ?
        AND json_extract(plan, '$.config.vaultId') = ?
        AND json_extract(plan, '$.config.projectsFolder') = ?
        AND json_extract(plan, '$.config.areasFolder') = ?
    `).all(scope.source, selection, scope.projectsFolder, scope.areasFolder);
    const insert = db.prepare('INSERT OR IGNORE INTO gtd_imported_move_outcomes VALUES (?, ?)');
    for (const row of rows) {
      const plan = JSON.parse(row.plan) as Plan;
      if (plan.standalone || !plan.destination) continue;
      const operationId = plan.direct || plan.project ? row.id : row.move_op;
      // The old workflow records move_op after reading both physical receipts
      // and checking thread links. It sets settled once the binding is saved.
      // A panel can also close a refused rename without a confirmed move_op.
      const verified = !plan.noteRefused && operationId === row.move_op && row.move_op !== null;
      const refused = plan.noteRefused && row.move_op === null;
      if ((!verified && !refused) || !operationId || !z.uuid().safeParse(operationId).success) continue;
      const evidence: HistoricalMoveOutcome = {
        state: verified ? 'links_verified' : 'move_not_verified',
        operationId, source: plan.source, owner: plan.owner, destination: plan.destination,
        ...(plan.folderOperation && { folderOperationId: plan.folderOperation }),
        moveOutcome: refused ? 'not_moved' : plan.direct ? 'moved_locally_pending_sync' : 'moved_supported_links_updated',
      };
      insert.run(row.id, JSON.stringify(evidence));
    }
  }

  function historicalMove(input: z.infer<typeof checkInput>) {
    if (!catalog) return;
    const row = db.prepare<[string], { evidence: string }>('SELECT evidence FROM gtd_imported_move_outcomes WHERE id = ?').get(input.planId);
    if (!row) return;
    const { source, ...outcome } = JSON.parse(row.evidence) as HistoricalMoveOutcome;
    checkSuppliedMoveReceipt(input.receipt, { ...outcome, source, refused: outcome.state !== 'links_verified' });
    return outcome;
  }

  const active = new Set<string>();
  const deferring = new Set<string>();
  async function scope() {
    const { vaultId, projectsFolder, areasFolder } = await settings();
    if (vaultId === '__none__') return refuse('Choose a vault first.');
    const [source, ...rest] = vaultId.split('/');
    const root = rest.join('/');
    return {
      config: { vaultId, projectsFolder, areasFolder },
      source,
      root,
      areas: [root, areasFolder].filter(Boolean).join('/'),
      projects: [root, projectsFolder].filter(Boolean).join('/'),
    };
  }
  async function unchanged(config: Config) {
    if (JSON.stringify((await scope()).config) !== JSON.stringify(config))
      refuse('GTD settings changed. Stop and inspect the selected source.');
  }
  const rpc = (method: string, input: object, signal: AbortSignal) =>
    bb.sdk.plugins.callRpc<unknown>({
      pluginId: 'obsidian',
      method,
      input: JSON.parse(JSON.stringify(input)),
      signal,
      outputSchema: z.unknown(),
    });
  async function inventory(s: Awaited<ReturnType<typeof scope>>, signal: AbortSignal) {
    const e: ProjectEvidence = { owners: new Map(), entries: new Set() };
    const list = await new ObsidianBackend(
      bb.sdk,
      { vaultId: s.source, root: s.root, folder: s.config.projectsFolder, areasFolder: s.config.areasFolder },
      e,
    ).readProjects(signal);
    if (!list.complete)
      refuse('Complete project and ownership evidence is required. No changes made.');
    return { e, rows: list.projects };
  }
  async function observeNote(vaultId: string, path: string, signal: AbortSignal, operationId?: string) {
    return noteEvidence.parse(await rpc('noteEvidence', { vaultId, path, operationId }, signal));
  }
  async function writeProperties(vaultId: string, path: string, expectedHash: string, change: {set?: Record<string, string | string[]>; remove?: string[]}, signal: AbortSignal, operationId?: string) {
    const result = noteSaveReceipt.parse(await rpc('writeProperties',
      { vaultId, path, expectedHash, operationId, ...change }, signal));
    if (operationId && result.operationId !== operationId) refuse('Unexpected property write receipt.');
    return result.outcome;
  }
  async function confirmArea(s: Awaited<ReturnType<typeof scope>>, path: string, signal: AbortSignal) {
    const result = await readVaultInventory(bb.sdk, { vaultId: s.source, root: s.root, folders: [posix.dirname(path)], fields: ['title'] }, signal);
    if (result.incomplete || result.notes.filter(note => note.path === path && !note.malformed).length !== 1)
      refuse('The exact Area note was not confirmed.');
  }
  async function confirmAreaTarget(s: Awaited<ReturnType<typeof scope>>, path: string, signal: AbortSignal) {
    const target = path.replace(/\/$/, '');
    if (!relativeFolder.safeParse(target).success || !target.startsWith(s.areas + '/'))
      refuse('Select an exact Area target under the configured Areas folder.');
    if (!path.endsWith('/')) {
      if (!path.endsWith('.md')) refuse('Select an exact Area note or folder.');
      return confirmArea(s, path, signal);
    }
    const result = await readVaultInventory(bb.sdk, { vaultId: s.source, root: s.root, folders: [posix.dirname(target)], fields: [] }, signal);
    if (result.incomplete || !result.folders.includes(target) || result.notes.some(note => note.path === target + '.md'))
      refuse('The exact Area folder was not confirmed.');
  }
  async function browse(input: z.infer<typeof browseInput>, signal: AbortSignal) {
    const s = await scope();
    const folder = input.folder ?? s.areas;
    if (folder !== s.areas && !folder.startsWith(s.areas + '/'))
      refuse('Choose a folder inside the configured Areas folder.');
    if (s.root && !(await vaultOptions(bb.sdk, signal)).vaults.some((v) => v.selection === s.config.vaultId))
      refuse('Selected vault is unavailable.');
    const data = await readVaultInventory(bb.sdk, { vaultId: s.source, root: s.root, folders: [folder], fields: [] }, signal);
    const children = [
      ...data.notes.filter(note => posix.dirname(note.path) === folder).map(note => ({ path: note.path, kind: 'note' })),
      ...data.folders.filter(path => posix.dirname(path) === folder).map(path => ({ path, kind: 'folder' })),
    ].sort((a, b) => a.path.localeCompare(b.path, 'en'));
    const start = input.offset ?? 0;
    let bytes = 0;
    const entries = [];
    for (const entry of children.slice(start, start + 100)) {
      bytes += Buffer.byteLength(entry.path) + 80;
      if (bytes > 40000) break;
      entries.push(entry);
    }
    await unchanged(s.config);
    return {
      source: s.source,
      folder,
      entries,
      incomplete: data.incomplete || !data.folders.includes(folder),
      nextOffset: start + entries.length < children.length ? start + entries.length : null,
    };
  }
  async function prepare(input: z.infer<typeof prepareInput> | (z.infer<typeof reference> & { expectedHash: string; name: string }), signal: AbortSignal,
    s?: Awaited<ReturnType<typeof scope>>, observed?: Awaited<ReturnType<typeof inventory>>, fromPanel = false, previewOnly = false, standalone?: { attach?: (planId: string, destination: string) => void }) {
    s ??= await scope();
    if (input.source !== s.source) refuse('Wrong project source.');
    if (catalog?.ownsProject(input.source, input.id) && !standalone)
      refuse('This Project uses GTD status. Use the Project status command.');
    if (cohortFence?.(input.source, input.id)) refuse('The disposable cohort owns this project note.');
    if (production?.moveFence(input.source, input.id)) refuse('Inspect the existing project move before starting another change.');
    const { e, rows } = observed ?? await inventory(s, signal);
    const item = rows.find((p) => p.id === input.id);
    if (!item) return refuse('Exact project not found. If already moved, inspect the original plan.');
    const owner = item.id;
    if (standalone && 'status' in input && item.status === input.status) return { state: 'already_complete', owner };
    if (!owner.endsWith('.md') || !e.owners.has(owner)) refuse('A confirmed project landing note is required.');
    const p: Plan = {
      config: s.config,
      source: s.source,
      id: item.id,
      owner,
      expectedHash: input.expectedHash,
      threads: [],
      direct: true,
      ...(standalone && { standalone: true }),
    };
    // Legacy note moves also require time-ordered operation IDs.
    const now = Date.now();
    const id = operationId(now);
    let next;
    if ('areaPath' in input && input.areaPath !== undefined || 'areaPaths' in input && input.areaPaths !== undefined) {
      p.areaPath = input.areaPath;
      p.areaPaths = input.areaPaths === undefined ? undefined : [...new Set(input.areaPaths)];
      const paths = assignmentPaths(p);
      if (p.areaPath && (!p.areaPath.endsWith('.md') || /[\[\]#|%]/.test(p.areaPath)))
        refuse('Select an exact Area note path without link syntax.');
      for (const path of paths) await confirmAreaTarget(s, path, signal);
      if (assignmentMatches(p, e.owners.get(owner)!, projectAreaIds(item)))
        return { state: 'already_complete', owner };
      next = { tool: 'gtd_apply_project_change' as const, input: { planId: id } };
    } else {
      let destinationStem: string;
      if ('name' in input) {
        destinationStem = posix.join(posix.dirname(owner), input.name);
        p.status = item.status;
      } else {
        const statusName = input.status![0].toUpperCase() + input.status!.slice(1);
        const target = statusMoveDestination(s.projects, owner, input.status!, e.entries);
        if (target.reason === 'status_folder_missing')
          return refuse(`Create a ${statusName} folder directly under the configured Projects folder in Obsidian, then retry.`);
        if (target.reason === 'status_folder_ambiguous')
          return refuse(`Resolve the duplicate ${statusName} folders under the configured Projects folder in Obsidian, then retry.`);
        destinationStem = target.stem;
        p.status = input.status;
      }
      p.project = hasProjectCompanion(owner, e.entries) ? 'paired' : 'standalone';
      p.destination = destinationStem + '.md';
      if (p.destination === owner && item.status === p.status) return { state: 'already_complete', owner };
      if (!relativeFolder.safeParse(p.destination).success) refuse('Use a shorter project name.');
      p.originalArea = item.areaId;
      p.originalAreas = item.areaIds;
      const declaration = e.owners.get(owner)?.area;
      if (projectAreaIds(item).length && (Array.isArray(declaration) ? declaration : [declaration]).some(relativeAreaReference))
        p.relativeAreaDeclaration = declaration;
      if (e.entries.has(destinationStem) || e.entries.has(destinationStem + '.md'))
        refuse('Destination note or support folder already exists.');
      if (!standalone) {
        const refs = await readThreadReferences(bb.sdk, s.source, signal, false);
        if (refs.warnings.length || refs.refs.some((r) => r.id === p.destination))
          refuse('Thread coverage is incomplete or destination already has references.');
        p.threads = refs.refs.filter((r) => r.id === item.id).map((r) => r.threadId);
        if (!fromPanel && p.threads.length > 20) refuse('More than 20 linked conversations; manual review required.');
      }
      if (p.project === 'paired') p.folderOperation = operationId(now);
      await production?.reviewMove(p.source, p.owner, p.destination, p.project === 'paired', p.expectedHash, signal)
        .catch(() => refuse('GTD could not verify settled TODOs and the exact project destination. Check ownership status and any pending delivery.'));
      next = { tool: 'gtd_apply_project_change' as const, input: { planId: id } };
    }
    await unchanged(s.config);
    const reviewProof = localFieldHash([p.owner, p.destination, p.status, p.project,
      p.threads.sort(), originalAreaPaths(p), p.relativeAreaDeclaration ?? null]);
    if (standalone) p.reviewProof = reviewProof;
    if (previewOnly) return { state: 'prepared', owner, destination: p.destination, linkedThreads: p.threads.length, reviewProof };
    db.prepare(`DELETE FROM project_change_plans WHERE created < ? AND (
      json_extract(plan, '$.settled') = 1 OR (move_op IS NULL AND attempted = '[]'
      AND json_extract(plan, '$.direct') = 1 AND json_extract(plan, '$.ownedGeneration') IS NULL
      AND NOT coalesce(json_extract(plan, '$.noteAttempted'),0) AND NOT coalesce(json_extract(plan, '$.folderAttempted'),0))
    ) AND NOT EXISTS (
      SELECT 1 FROM project_deferrals WHERE move_plan = project_change_plans.id AND complete = 0
    ) AND NOT EXISTS (
      SELECT 1 FROM project_reactivations WHERE plan_id = project_change_plans.id
    )${catalog ? ' AND NOT EXISTS (SELECT 1 FROM gtd_standalone_delivery WHERE plan_id = project_change_plans.id)' : ''}`).run(now - planLifetime);
    if ((db.prepare('SELECT COUNT(*) AS n FROM project_change_plans').get() as { n: number }).n >= 256)
      refuse('Plan capacity reached.');
    const insert = () => db.prepare('INSERT INTO project_change_plans(id,created,plan) VALUES (?,?,?)').run(id, now, JSON.stringify(p));
    const attach = standalone?.attach;
    if (attach) db.transaction(() => {
      if (!p.destination) refuse('This Project status plan has no destination.');
      attach(id, p.destination!);
      insert();
    }).immediate();
    else insert();
    return {
      state: 'prepared',
      planId: id,
      owner,
      previousArea: item.areaId ?? null,
      previousAreas: projectAreaIds(item),
      previousDeclaration: e.owners.get(owner)?.area ?? null,
      linkedThreads: p.threads.length,
      reviewProof,
      destination: p.destination,
      next,
      notice:
        'This read prepares a change. Apply it once with the returned GTD operation.',
    };
  }
  function storedPlan(planId: string, recovering = false) {
    const row = db.prepare('SELECT plan,move_op,attempted,created FROM project_change_plans WHERE id=?')
      .get(planId) as { plan: string; move_op: string | null; attempted: string; created: number } | undefined;
    if (!row) return refuse('Plan not found. Inspect any original operation receipt.');
    const plan = JSON.parse(row.plan) as Plan;
    if (!plan.standalone && (catalog?.ownsProject(plan.source, plan.owner) ||
        plan.destination && catalog?.ownsProject(plan.source, plan.destination)))
      refuse('This pre-import plan is fenced for the GTD-owned Project.');
    if (cohortFence?.(plan.source, plan.owner) || plan.destination && cohortFence?.(plan.source, plan.destination))
      refuse('The disposable cohort fences this plan. Inspect its original Obsidian receipts.');
    const pending = !plan.settled && (catalog?.ownsPlan(planId) || plan.ownedGeneration || row.move_op || row.attempted !== '[]' || plan.noteAttempted || plan.folderAttempted || !plan.direct);
    if (!recovering && !pending && row.created < Date.now() - planLifetime)
      return refuse('Plan expired. Inspect the original operation receipt.');
    return { ...row, plan };
  }
  function recordPlan(planId: string, plan: Plan) {
    db.prepare('UPDATE project_change_plans SET plan=? WHERE id=?').run(JSON.stringify(plan), planId);
  }
  async function moveRecord(plan: Plan, operationId: string, path: string, destination: string,
    signal: AbortSignal, dispatch?: { step: 'note' | 'folder' | 'replay_note'; entering: () => void; owned?: OwnedProjectMove }) {
    let result;
    if (dispatch?.owned) result = await dispatch.owned.deliver(dispatch.step, dispatch.entering);
    else if (dispatch) {
      dispatch.entering();
      result = await rpc('movePath', { vaultId: plan.source, operationId, path, destination, kind: dispatch.step,
        ...(dispatch.step === 'note' ? { expectedHash: plan.expectedHash } : {}) }, signal);
    } else result = await rpc('moveReceipt', { vaultId: plan.source, operationId,
      ...(plan.ownedGeneration && path === plan.owner && { includeLocalExpectedHash: true }) }, signal);
    const receipt = moveReceipt.nullable().parse(result);
    if (receipt && (receipt.operationId !== operationId || receipt.vaultId !== plan.source ||
        receipt.path !== path || receipt.destination !== destination || (plan.direct && receipt.legacy)))
      refuse('The stored move receipt does not match this project change.');
    if (receipt && !plan.direct && plan.project && (receipt.legacy?.paired !== (plan.project === 'paired') ||
        receipt.legacy.expectedHash !== plan.expectedHash ||
        (receipt.legacy.root ?? '') !== plan.config.vaultId.split('/').slice(1).join('/')))
      refuse('The earlier move receipt does not match the recorded project change.');
    if (receipt && !dispatch && plan.ownedGeneration && path === plan.owner &&
        (receipt.localExpectedHash !== undefined && receipt.localExpectedHash !== plan.expectedHash ||
        receipt.outcome === 'moved_locally_pending_sync' && receipt.localExpectedHash !== plan.expectedHash))
      refuse('The move receipt does not match the original project revision.');
    return receipt;
  }
  async function confirmMoveDestination(planId: string, signal: AbortSignal) {
    const { plan, move_op } = storedPlan(planId, true);
    const operation = plan.direct || plan.project ? planId : move_op;
    if (!plan.destination || !operation) return false;
    return (await moveRecord(plan, operation, plan.owner, plan.destination, signal))?.outcome === 'moved_locally_pending_sync';
  }
  async function advanceMove(planId: string, signal: AbortSignal, startNote: boolean,
    beforeWrite?: () => Promise<void>, owned?: OwnedProjectMove) {
    if (active.has(planId)) refuse('A project change is already in use.');
    active.add(planId);
    try {
      const { plan } = storedPlan(planId, true);
      if (!plan.direct || !plan.destination || plan.settled) return;
      await unchanged(plan.config);
      const { owner, destination } = plan;
      const verifyBeforeWrite = async () => {
        await unchanged(plan.config);
        await beforeWrite?.();
        signal.throwIfAborted();
      };
      let noteReceipt = await moveRecord(plan, planId, owner, destination, signal);
      if (!noteReceipt && !plan.noteRefused && (startNote && !plan.noteAttempted || owned)) {
        await verifyBeforeWrite();
        const step = plan.noteAttempted ? 'replay_note' : 'note';
        noteReceipt = await moveRecord(plan, planId, owner, destination, signal, { step, owned, entering() {
          plan.noteAttempted = true;
          recordPlan(planId, plan);
        } });
        if (owned && noteReceipt?.outcome === 'not_moved') {
          plan.noteRefused = true;
          recordPlan(planId, plan);
        }
        if (owned && noteReceipt?.outcome === 'moved_locally_pending_sync')
          noteReceipt = await moveRecord(plan, planId, owner, destination, signal);
      }
      if (noteReceipt?.outcome !== 'moved_locally_pending_sync' || plan.noteRefused) return;
      if (plan.folderOperation) {
        const folderFrom = owner.slice(0, -3), folderTo = destination.slice(0, -3);
        let folderReceipt = await moveRecord(plan, plan.folderOperation, folderFrom, folderTo, signal);
        if (!folderReceipt && !plan.folderAttempted) {
          await verifyBeforeWrite();
          folderReceipt = await moveRecord(plan, plan.folderOperation, folderFrom, folderTo, signal, { step: 'folder', owned, entering() {
            plan.folderAttempted = true;
            recordPlan(planId, plan);
          } });
        }
        if (folderReceipt?.outcome !== 'moved_locally_pending_sync') return;
      }
      const paths = originalAreaPaths(plan);
      if (plan.relativeAreaDeclaration === undefined || !paths.length || plan.areaOperation) return;
      const s = await scope();
      const { rows } = await inventory(s, signal);
      const item = rows.find(row => row.id === destination);
      if (!item || isDeepStrictEqual(projectAreaIds(item), paths)) return;
      const current = await observeNote(plan.source, destination, signal);
      if (!isDeepStrictEqual(current.properties.area, plan.relativeAreaDeclaration)) return;
      for (const path of paths) {
        if (path.endsWith('/')) {
          const folder = path.slice(0, -1);
          const result = await readVaultInventory(bb.sdk, { vaultId: plan.source, root: s.root, folders: [folder], fields: [] }, signal);
          if (result.incomplete || !result.folders.includes(folder) || result.notes.some(note => note.path === folder + '.md')) return;
        } else {
          await confirmArea(s, path, signal);
        }
      }
      await verifyBeforeWrite();
      if (!await confirmMoveDestination(planId, signal)) return;
      const areaOperation = operationId();
      const entering = () => {
        plan.areaOperation = areaOperation;
        recordPlan(planId, plan);
      };
      const area = areaValue(paths);
      if (owned) {
        const result = noteSaveReceipt.parse(await owned.repairArea({ expectedHash: current.hash, operationId: areaOperation, area }, entering));
        if (result.operationId !== areaOperation) refuse('Unexpected property write receipt.');
      } else {
        entering();
        await writeProperties(plan.source, destination, current.hash, { set: { area } }, signal, areaOperation);
      }
    } finally {
      active.delete(planId);
    }
  }
  async function checkPlan(input: z.infer<typeof checkInput>, signal: AbortSignal, recovering: boolean,
    beforeWrite?: () => Promise<void>, owned?: OwnedProjectMove) {
    if (active.has(input.planId)) refuse('Plan already in use.');
    active.add(input.planId);
    try {
      const { plan: p, ...row } = storedPlan(input.planId, recovering);
      if (p.standalone && p.settled) {
        checkSuppliedMoveReceipt(input.receipt, { operationId: input.planId, source: p.source, owner: p.owner,
          destination: p.destination, refused: p.noteRefused });
        return { state: p.noteRefused ? 'move_not_verified' : 'links_verified',
          operationId: input.planId, moveOutcome: p.noteRefused ? 'not_moved' as const : 'moved_locally_pending_sync' as const };
      }
      await unchanged(p.config);
      const s = await scope();
      if (!p.destination) {
        const { e, rows } = await inventory(s, signal);
        const source = rows.find((r) => r.id === p.id);
        if (input.finishLinks || input.receipt) refuse('This plan has no move.');
        const props = e.owners.get(p.owner);
        const ok = source?.id === p.owner && props && assignmentMatches(p, props, projectAreaIds(source));
        return {
          state: ok ? 'verified' : 'not_verified',
          owner: p.owner,
          requestedArea: p.areaPath,
          observedArea: source?.areaId ?? null,
          requestedAreas: assignmentPaths(p),
          observedAreas: projectAreaIds(source),
        };
      }
      const operationId = p.direct || p.project ? input.planId : row.move_op ?? input.receipt?.operationId;
      if (input.receipt && (operationId !== input.receipt.operationId || input.receipt.vaultId !== s.source ||
        input.receipt.path !== p.owner || input.receipt.destination !== p.destination))
        return refuse('The receipt does not match this project plan.');
      const receipt = operationId ? await moveRecord(p, operationId, p.owner, p.destination, signal) : null;
      const folderReceipt = p.folderOperation ? await moveRecord(
        p, p.folderOperation, p.owner.slice(0, -3), p.destination.slice(0, -3), signal,
      ) : undefined;
      const moveOutcome = outcomeFor(receipt) ?? (p.noteRefused ? 'not_moved' : null);
      if (p.standalone && moveOutcome === 'not_moved') checkSuppliedMoveReceipt(input.receipt);
      const settleOwned = async (moved: boolean) => {
        try {
          await owned!.settle(moved, () => {
            if (!moved && p.standalone) p.noteRefused = true;
            p.settled = true;
            recordPlan(input.planId, p);
          });
          return true;
        } catch {
          bb.log.warn('GTD project_move ownership_settlement_held');
          return false;
        }
      };
      const held = () => ({
        state: 'move_not_verified' as const, operationId: operationId ?? null,
        folderOperationId: p.folderOperation ?? null, moveOutcome: 'uncertain' as const,
        action: 'The project TODO binding remains held. Inspect the move, exact owner and TODO section before continuing.',
      });
      if (p.noteRefused && receipt && receipt.outcome !== 'not_moved') return held();
      if (owned && moveOutcome === 'not_moved') {
        if (p.folderAttempted || folderReceipt || !await settleOwned(false)) return held();
      }
      if (receipt?.outcome !== 'moved_locally_pending_sync' ||
          (p.folderOperation && folderReceipt?.outcome !== 'moved_locally_pending_sync')) return {
        state: 'move_not_verified', operationId: operationId ?? null,
        folderOperationId: p.folderOperation ?? null,
        moveOutcome: receipt?.outcome === 'moved_locally_pending_sync' ? 'project_move_partial' as const : moveOutcome,
        action: 'Inspect the note and folder move receipts before repeating any write.',
      };
      const { e, rows } = await inventory(s, signal);
      const source = rows.find((r) => r.id === p.owner);
      const destinationId = p.destination;
      const destination = rows.find((r) => r.id === destinationId);
      const stem = p.destination.slice(0, -3);
      const sourceFolder = p.owner.slice(0, -3);
      if (
        source || e.entries.has(p.owner) || e.entries.has(sourceFolder) ||
        !destination ||
        destination.status !== p.status || !isDeepStrictEqual(projectAreaIds(destination), originalAreaPaths(p)) ||
        e.entries.has(stem) !== (p.project === 'paired')
      ) return {
        state: 'move_not_verified',
        sourcePresent: !!source,
        destinationPresent: !!destination,
        operationId: operationId ?? null,
        moveOutcome: moveOutcome,
        action: 'Inspect the Obsidian move receipt and check the project inventory. For a partial or uncertain operation, do not replay.',
      };
      // Standalone settlement binds the destination as an alias of the same
      // Project. Existing stable IDs and established path aliases stay valid.
      const refs = p.standalone ? { refs: [], warnings: [] } : await readThreadReferences(bb.sdk, s.source, signal, false);
      if (refs.warnings.length) refuse('Thread coverage incomplete.');
      await unchanged(s.config);
      const ids = new Set(p.standalone ? [] : p.threads);
      const before = refs.refs.filter((r) => r.id === p.id);
      const after = refs.refs.filter((r) => r.id === destinationId);
      if (before.length + after.length !== ids.size || [...before, ...after].some((r) => !ids.has(r.threadId)))
        refuse('Thread associations changed independently. Stop for reconciliation.');
      const completedState = moveOutcome === 'moved_supported_links_updated' || moveOutcome === 'moved_locally_pending_sync'
        ? 'links_verified' : 'move_repairs_pending';
      if (!input.finishLinks)
        return {
          state: before.length || p.ownedGeneration && !p.settled && completedState === 'links_verified' ? 'links_pending' : completedState,
          remaining: before.length,
          atDestination: after.length,
          moveOutcome: moveOutcome,
          operationId: receipt.operationId,
        };
      if (moveOutcome === 'uncertain') return refuse('Inspect the uncertain move before finishing conversations.');
      if (owned && before.length) {
        try { await owned.verifyDestination(); }
        catch {
          bb.log.warn('GTD project_move ownership_destination_held');
          return held();
        }
      }
      const attempted = JSON.parse(row.attempted) as string[];
      for (const ref of before) {
        if (attempted.includes(ref.threadId))
          return {
            state: 'reconciliation_required',
            action: 'An earlier write was entered; inspect, do not retry.',
          };
        await unchanged(s.config);
        await beforeWrite?.();
        signal.throwIfAborted();
        const currentMove = await moveRecord(p, receipt.operationId, p.owner, destinationId, signal);
        if (currentMove?.outcome !== 'moved_locally_pending_sync')
          refuse('The note move is no longer confirmed. Inspect before updating conversations.');
        const meta = await bb.sdk.threads.getPluginMetadata({ threadId: ref.threadId });
        const current = z.object({ source: z.literal(s.source), id: z.literal(p.id) }).safeParse(meta.project);
        if (!current.success) refuse('Thread reference changed; stop.');
        if (!owned && [p.id, p.owner, destinationId].some(path => production?.fence(s.source, path)))
          refuse('An owned project or pending move fences these conversation links. Inspect the original move receipt.');
        signal.throwIfAborted();
        attempted.push(ref.threadId);
        db.prepare('UPDATE project_change_plans SET move_op=?, attempted=? WHERE id=?').run(
          receipt.operationId, JSON.stringify(attempted),
          input.planId,
        );
        await bb.sdk.threads.updatePluginMetadata({
          threadId: ref.threadId,
          set: { project: { source: s.source, id: destinationId } },
        });
        const updated = await bb.sdk.threads.getPluginMetadata({ threadId: ref.threadId });
        if (
          !z.object({ source: z.literal(s.source), id: z.literal(destinationId) }).safeParse(updated.project)
            .success
        )
          refuse('Thread write not verified. Inspect before continuing.');
      }
      if (!before.length)
        db.prepare('UPDATE project_change_plans SET move_op=? WHERE id=?').run(receipt.operationId, input.planId);
      if (completedState === 'links_verified') {
        if (owned) {
          if (p.areaOperation && (await observeNote(p.source, destinationId, signal, p.areaOperation)).receipt !== savedLocally ||
              !await settleOwned(true)) return held();
        } else if (p.ownedGeneration && !p.settled) return held();
        else {
          p.settled = true;
          recordPlan(input.planId, p);
        }
      }
      return { state: completedState, atDestination: ids.size, moveOutcome: moveOutcome, operationId: receipt.operationId };
    } finally {
      active.delete(input.planId);
    }
  }
  async function finishMove(input: z.infer<typeof checkInput>, signal: AbortSignal, start: boolean,
    recovering = false, beforeWrite?: () => Promise<void>) {
    const { plan, move_op } = storedPlan(input.planId, recovering);
    if (input.receipt && (input.receipt.operationId !== (plan.direct || plan.project ? input.planId : move_op ?? input.receipt.operationId) ||
        input.receipt.vaultId !== plan.source || input.receipt.path !== plan.owner || input.receipt.destination !== plan.destination))
      refuse('The receipt does not match this project plan.');
    const run = async (owned?: OwnedProjectMove) => {
      const deliver = () => advanceMove(input.planId, signal, start, beforeWrite, owned);
      if (start || owned) await deliver().catch(() => bb.log.warn('GTD project_move reply_unconfirmed'));
      if (!owned) await advanceMove(input.planId, signal, false, beforeWrite);
      return checkPlan({ ...input, finishLinks: true }, signal, recovering, beforeWrite, owned);
    };
    if (!production || !plan.direct || !plan.destination || plan.settled) return run();
    return production.runMove({ source: plan.source, path: plan.owner, destination: plan.destination,
      planId: input.planId, expectedHash: plan.expectedHash, folderOperation: plan.folderOperation, generation: plan.ownedGeneration },
    signal, start, generation => {
      const { plan: original } = storedPlan(input.planId, recovering);
      if (original.standalone && original.settled) refuse('This Project move is already settled.');
      if (original.noteAttempted || original.folderAttempted) refuse('Inspect the earlier move before binding TODO ownership.');
      original.ownedGeneration = generation;
      recordPlan(input.planId, original);
    }, run);
  }

  const check = async (input: z.infer<typeof checkInput>, signal: AbortSignal, recovering = false, beforeWrite?: () => Promise<void>) =>
    historicalMove(input) ?? (input.finishLinks ? finishMove(input, signal, false, recovering, beforeWrite)
      : checkPlan(input, signal, recovering));

  async function apply(input: z.infer<typeof applyInput>, signal: AbortSignal) {
    const { plan } = storedPlan(input.planId);
    const s = await scope();
    await unchanged(plan.config);
    if (!plan.direct) return check(input, signal);
    if (plan.destination) return finishMove(input, signal, true);

    if (active.has(input.planId)) refuse('A project change is already in use.');
    active.add(input.planId);
    try {
      const { e } = await inventory(s, signal);
      if (!e.owners.has(plan.owner)) refuse('A confirmed project landing note is required.');
      const paths = assignmentPaths(plan);
      for (const path of paths) await confirmAreaTarget(s, path, signal);
      if (!plan.noteAttempted) {
        await unchanged(plan.config);
        signal.throwIfAborted();
        plan.noteAttempted = true;
        recordPlan(input.planId, plan);
        try {
          await writeProperties(plan.source, plan.owner, plan.expectedHash,
            paths.length ? { set: { area: areaValue(paths) } } : { remove: ['area'] }, signal, input.planId);
        } catch {
          bb.log.warn('GTD area_assignment reply_unconfirmed');
        }
      }
    } finally { active.delete(input.planId); }
    return check(input, signal);
  }
  async function prepareStandaloneStatus(input: { source: string; id: string; status: 'active' | 'done' }, signal: AbortSignal,
    options: { expectedHash?: string; preview?: boolean; attach?: (planId: string, destination: string) => void } = {}) {
    const s = await scope();
    if (s.source !== input.source || !catalog?.ownsProject(input.source, input.id)) return refuse('Wrong project source.');
    const expectedHash = options.expectedHash ?? (await observeNote(s.source, input.id, signal)).hash;
    return prepare({ ...input, expectedHash }, signal, s, undefined, false, options.preview, options);
  }
  function standalonePlan(planId: string) {
    const row = db.prepare<[string], { plan: string }>('SELECT plan FROM project_change_plans WHERE id = ?').get(planId);
    const p = row && JSON.parse(row.plan) as Plan;
    if (p?.standalone && p.destination && (p.status === 'active' || p.status === 'done'))
      return { source: p.source, from: p.owner, to: p.destination, status: p.status as 'active' | 'done', settled: !!p.settled,
        refused: !!p.noteRefused, expectedHash: p.expectedHash, reviewProof: p.reviewProof };
  }

  function retireUndispatchedStatus(planId: string, source: string, path: string, generation?: string, checkOnly = false) {
    if (active.has(planId) || !catalog?.ownsPlan(planId)) return;
    const row = db.prepare<[string], { plan: string; move_op: string | null; attempted: string }>(
      'SELECT plan, move_op, attempted FROM project_change_plans WHERE id = ?').get(planId);
    if (!row || row.move_op || row.attempted !== '[]') return;
    const plan = JSON.parse(row.plan) as Plan;
    if (!plan.standalone || !plan.destination || plan.settled || plan.source !== source || plan.owner !== path ||
        plan.ownedGeneration !== generation || plan.noteAttempted || plan.noteRefused || plan.folderAttempted || plan.areaOperation)
      return;
    if (!checkOnly) recordPlan(planId, { ...plan, settled: true, noteRefused: true });
    return plan.destination;
  }

  async function change(input: z.infer<typeof changeInput>, signal: AbortSignal) {
    const s = await scope();
    if (s.source !== input.source) refuse('Wrong project source.');
    const observed = await inventory(s, signal);
    const item = observed.rows.find(p => p.id === input.id);
    if (!item) return refuse('Exact project not found.');
    const note = await observeNote(s.source, item.id, signal);
    const { hash: expectedHash } = note;
    const checked = await prepare({ ...input, expectedHash }, signal, s, observed);
    if (!checked.next || !checked.planId) return checked;
    try {
      return { planId: checked.planId, ...await apply({ planId: checked.planId }, signal) };
    } catch {
      bb.log.warn('GTD project_change write_unconfirmed');
      return { state: 'unconfirmed', planId: checked.planId, action: 'Inspect this GTD change before trying another write.' };
    }
  }
  const panelChanges = new Map<string, symbol>();
  async function archiveConversations(source: string, id: string, signal: AbortSignal, aliases: string[] = []) {
    const ids = new Set([id, ...aliases]);
    const { refs, warnings } = await readThreadReferences(bb.sdk, source, signal, false);
    if (warnings.length) throw new Error('Incomplete thread listing.');
    for (const ref of refs) {
      if (ref.archived || !ids.has(ref.id)) continue;
      signal.throwIfAborted();
      const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: ref.threadId });
      const linked = reference.safeParse(metadata.project).data;
      if (linked?.source !== source || !ids.has(linked.id)) continue;
      const result = await bb.sdk.threads.archive({ threadId: ref.threadId, signal });
      if (!result.archivedThreadIds.includes(ref.threadId) &&
          !(await bb.sdk.threads.get({ threadId: ref.threadId, signal })).archivedAt)
        throw new Error('Thread archive unconfirmed.');
    }
    const result = await readThreadReferences(bb.sdk, source, signal, false);
    if (result.warnings.length || result.refs.some(ref => ids.has(ref.id) && !ref.archived))
      throw new Error('Thread archive incomplete.');
  }

  async function applyFromPanel(input: z.infer<typeof projectActionInput>, signal: AbortSignal,
    selectedScope?: Awaited<ReturnType<typeof scope>>) {
    if (input.change.kind === 'reopen') return { state: 'blocked' as const, message: 'Use the Project status tool to reopen this project.' };
    if (input.change.kind === 'rename' && !projectName.safeParse(input.change.name).success)
      return { state: 'blocked' as const, message: 'Use a valid Obsidian filename.' };
    const key = JSON.stringify([input.source, input.id]);
    if (panelChanges.has(key)) return { state: 'blocked' as const, message: 'A change for this project is already running.' };
    const lock = Symbol();
    panelChanges.set(key, lock);
    let writing = false;
    let moved = false;
    let movedToDone = false;
    let moveOperation: string | undefined;
    let renameDestination: string | undefined;
    try {
      const s = selectedScope ?? await scope();
      if (selectedScope) await unchanged(s.config);
      if (s.source !== input.source) refuse('Wrong project source.');
      const observed = await inventory(s, signal);
      const item = observed.rows.find(p => p.id === input.id);
      if (!item) return refuse('Exact project not found.');
      const note = await observeNote(s.source, item.id, signal);
      const { hash: expectedHash } = note;
      const change = input.change;
      const target = { source: input.source, id: input.id, expectedHash };
      const plan = await prepare(change.kind === 'rename' ? { ...target, name: change.name }
        : prepareInput.parse({ ...target, ...(change.kind === 'done' ? { status: 'done' } : { areaPaths: change.areaPaths }) }),
      signal, s, observed, true);
      await unchanged(s.config);
      if (!plan.next) {
        if (change.kind === 'rename') return { state: 'renamed' as const, id: input.id, message: 'The project already has this name.' };
        if (change.kind === 'area') return { state: 'assigned' as const, message: 'Project Areas are already up to date.' };
        moved = true;
        await archiveConversations(s.source, input.id, signal);
        return { state: 'done' as const, message: 'All linked threads are archived.' };
      }

      const destination = plan.destination;
      if (destination) {
        const destinationKey = JSON.stringify([s.source, destination]);
        if (panelChanges.has(destinationKey)) refuse('A change for the destination project is already running.');
        panelChanges.set(destinationKey, lock);
        moveOperation = plan.planId;
        if (change.kind === 'rename') renameDestination = destination;
      }
      writing = true;
      const result = await apply({ planId: plan.planId! }, signal);
      if (change.kind === 'area' && result.state === 'verified')
        return { state: 'assigned' as const, message: 'Project Areas saved locally. iCloud sync is pending.' };
      if (change.kind === 'rename' && result.state === 'move_not_verified' && result.moveOutcome === 'not_moved') {
        const { plan: refusedPlan } = storedPlan(plan.planId!, true);
        refusedPlan.settled = true;
        recordPlan(plan.planId!, refusedPlan);
        bb.log.warn('GTD project_panel rename_refused');
        return { state: 'blocked' as const, message: 'Obsidian could not rename the note. Check the project and destination name before trying again.' };
      }
      if (destination && result.state === 'links_verified') {
        if (change.kind === 'rename') return { state: 'renamed' as const, id: destination, message: 'Project renamed in Obsidian.' };
        moved = true;
        movedToDone = item.status !== 'done';
        await archiveConversations(s.source, destination, signal);
        return { state: 'done' as const, movedToDone, message: 'Project moved to Done locally and all linked threads archived.' };
      }
      throw new Error('Project change unconfirmed.');
    } catch (error) {
      bb.log.warn(`GTD project_panel ${moved ? 'archive_incomplete' : writing ? 'write_unconfirmed' : 'prepare_blocked'}`);
      if (moved) return { state: 'partial' as const, movedToDone, message: 'Project is in Done. Some thread archives are unconfirmed. Open Done and choose Archive linked threads to check the remaining threads.' };
      if (writing && renameDestination && moveOperation) {
        const confirmed = await confirmMoveDestination(moveOperation, AbortSignal.timeout(3_000)).catch(() => false);
        return { state: 'unconfirmed' as const, message: `Project rename is unconfirmed. Inspect GTD plan and Obsidian move receipt ${moveOperation} before trying again.`,
          moveRecovery: { planId: moveOperation, destination: renameDestination, ...(confirmed ? { confirmedId: renameDestination } : {}) } };
      }
      if (writing) return { state: 'unconfirmed' as const, message: moveOperation
        ? `Project ${input.change.kind === 'rename' ? 'rename' : 'completion'} is unconfirmed. Inspect GTD plan and Obsidian move receipt ${moveOperation} before trying again.`
        : 'Area assignment is unconfirmed. Inspect the project note and Obsidian receipts before trying again.' };
      return { state: 'blocked' as const, message: error instanceof ChangeError ? error.message : 'Could not prepare the project change. Refresh GTD and check Obsidian access.' };
    } finally {
      for (const [id, owner] of panelChanges) if (owner === lock) panelChanges.delete(id);
    }
  }

  async function prefixEmoji(input: z.infer<typeof reference>, signal: AbortSignal) {
    let stage = 'project_read';
    try {
      const s = await scope();
      if (s.source !== input.source) refuse('Wrong project source.');
      const { rows } = await inventory(s, signal);
      if (!rows.some(project => project.id === input.id)) refuse('Exact project not found. List GTD projects for its current ID.');
      const title = posix.basename(input.id, '.md');
      if (leadingEmoji(title)) return { state: 'skipped' as const, id: input.id };
      stage = 'model';
      const emoji = parseProjectEmoji(await chooseEmoji(title, signal));
      if (!emoji) {
        bb.log.warn('GTD project_emoji model invalid_output');
        return { state: 'unavailable' as const, id: input.id, message: 'The helper did not return a single emoji.' };
      }
      const name = `${emoji} ${title}`;
      if (projectName.safeParse(name).data !== name) {
        bb.log.warn('GTD project_emoji rename invalid_name');
        return { state: 'blocked' as const, id: input.id, message: 'The prefixed title would be an invalid Obsidian filename.' };
      }
      signal.throwIfAborted();
      stage = 'rename';
      const change = await applyFromPanel({ ...input, change: { kind: 'rename', name } }, signal, s);
      if (change.state === 'renamed') return { state: 'renamed' as const, id: change.id };
      if (change.state === 'unconfirmed' && change.moveRecovery)
        return { state: 'unconfirmed' as const, id: change.moveRecovery.confirmedId ?? input.id, recovery: change.moveRecovery, message: change.message };
      return { state: 'blocked' as const, id: input.id, message: change.message };
    } catch (error) {
      bb.log.warn(`GTD project_emoji ${stage} ${signal.aborted ? 'cancelled' : 'unavailable'}`);
      return { state: 'unavailable' as const, id: input.id, message: error instanceof ChangeError ? error.message :
        stage === 'model' ? 'The Haiku helper is unavailable.' : 'Project evidence is unavailable. Refresh GTD and check Obsidian access.' };
    }
  }
  async function defer(input: z.infer<typeof deferInput>, signal: AbortSignal) {
    const s = await scope();
    if (cohortFence?.(s.source, input.id)) refuse('The disposable cohort owns this project note.');
    const key = JSON.stringify([s.config.vaultId, s.config.projectsFolder]);
    if (deferring.has(key)) refuse('A deferral is in progress in this Projects folder. Wait for its result before retrying.');
    deferring.add(key);
    try {
      return await deferInScope(s, key, input, signal);
    } finally {
      deferring.delete(key);
    }
  }

  async function deferInScope(s: Awaited<ReturnType<typeof scope>>, key: string,
    { id, deferUntil }: z.infer<typeof deferInput>, signal: AbortSignal) {
    const now = Date.now();
    db.prepare('DELETE FROM project_deferrals WHERE complete = 1 AND created < ?').run(now - planLifetime);
    const pending = db.prepare(`SELECT request FROM project_deferrals WHERE scope = ? AND complete = 0
      AND (owner = ? OR destination = ?) LIMIT 1`).get(key, id, id) as { request: string } | undefined;
    let request: Deferral;
    const dateEvidence = async (path: string, attempt?: string) => {
      const observed = await observeNote(s.source, path, signal, attempt);
      const value = observed.properties['defer-until'];
      return { ...observed, fieldHash: localFieldHash(value), matches: value === deferUntil };
    };
    const inDeferred = (path: string, e: ProjectEvidence) => {
      const folder = posix.dirname(path);
      return e.entries.has(folder) && posix.dirname(folder) === s.projects &&
        posix.basename(folder).toLowerCase() === 'deferred';
    };
    const confirmsDestination = () => !request.movePlan ? true : confirmMoveDestination(request.movePlan, signal);
    const saveRequest = (r: Deferral) => db.prepare(`INSERT INTO project_deferrals
      (scope, owner, destination, created, move_plan, complete, request) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(scope,owner) DO UPDATE SET destination=excluded.destination, created=excluded.created,
      move_plan=excluded.move_plan, complete=excluded.complete, request=excluded.request`).run(
      key, r.owner, r.destination, now, r.movePlan ?? null, r.completed ? 1 : 0, JSON.stringify(r));
    const forgetRequest = () => db.prepare('DELETE FROM project_deferrals WHERE scope = ? AND owner = ?').run(key, request.owner);
    if (pending) {
      request = JSON.parse(pending.request) as Deferral;
      if (request.date !== deferUntil && id !== request.destination)
        return { state: 'deferral_pending', id: request.destination, deferUntil: request.date,
          moveOperationId: request.movePlan ?? null, dateOperationId: request.dateAttempt ?? null,
          action: 'Retry the original ID and date to reconcile the pending deferral. To change it, first confirm the current Deferred project ID.' };
    } else {
      const observed = await inventory(s, signal);
      const item = observed.rows.find(p => p.id === id);
      if (!item) {
        const old = db.prepare('SELECT request FROM project_deferrals WHERE scope = ? AND owner = ? AND complete = 1')
          .get(key, id) as { request: string } | undefined;
        if (!old) return refuse('Exact project ID not found in the configured source. List projects for its current ID.');
        request = JSON.parse(old.request) as Deferral;
        if (!observed.e.owners.has(request.destination) || !inDeferred(request.destination, observed.e))
          return refuse('The earlier destination is no longer in Deferred. List projects for its current ID.');
        if (request.date === deferUntil && (await dateEvidence(request.destination)).matches && await confirmsDestination()) {
          await unchanged(s.config);
          return { state: request.completed, id: request.destination, deferUntil, dateVerified: true, moveOperationId: request.movePlan };
        }
        return { state: 'project_id_changed', id: request.destination, action: 'Use the exact current ID to change the date.' };
      }
      if (!observed.e.owners.has(id)) refuse('A confirmed project landing note is required.');
      const baseline = await dateEvidence(id);
      request = { owner: id, destination: id, date: deferUntil, fieldHash: baseline.fieldHash };
      if ((db.prepare('SELECT COUNT(*) AS n FROM project_deferrals WHERE complete = 0').get() as { n: number }).n >= 256)
        refuse('Deferral recovery capacity reached. Inspect unresolved deferrals before starting another.');
      if (!inDeferred(id, observed.e)) {
        const plan = await prepare({ source: s.source, id, expectedHash: baseline.hash, status: 'deferred' }, signal, s, observed);
        if (!plan.destination || !plan.planId) return refuse('The Deferred destination is unavailable.');
        request.destination = plan.destination;
        request.movePlan = plan.planId;
        const overlapping = db.prepare(`SELECT 1 FROM project_deferrals WHERE scope = ? AND complete = 0
          AND (owner = ? OR destination = ?)`).get(key, request.destination, request.destination);
        if (overlapping) {
          db.prepare('DELETE FROM project_change_plans WHERE id = ?').run(plan.planId);
          refuse('An unresolved deferral holds this destination. Inspect the earlier move.');
        }
        saveRequest(request);
      }
    }

    let moveOutcome: MoveOutcome | null = null;
    const result = () => ({
      id: moveOutcome === 'not_moved' ? request.owner : request.destination,
      deferUntil, moveOperationId: request.movePlan ?? null, moveOutcome,
    });
    const partial = (state: 'not_moved' | 'move_unconfirmed' | 'destination_unconfirmed' | 'date_unconfirmed' | 'date_changed' | 'date_not_saved', action: string) => {
      bb.log.warn(`GTD project_defer ${state}`);
      return { ...result(), state, dateVerified: false, dateOperationId: request.dateAttempt ?? null, action };
    };
    let outcome: NonNullable<Deferral['completed']> = 'deferred';
    if (request.movePlan) {
      try {
        const operation = { planId: request.movePlan };
        const checked = await finishMove(operation, signal, true, true);
        moveOutcome = checked.moveOutcome ?? null;
        if (checked.state === 'move_not_verified' && checked.moveOutcome === 'not_moved') {
          forgetRequest();
          return partial('not_moved', 'Obsidian confirmed that the project stayed in place. Inspect the move receipt before preparing a fresh deferral.');
        }
        if (checked.state !== 'links_verified' && checked.state !== 'move_repairs_pending')
          return partial('move_unconfirmed', 'Inspect the Obsidian move receipt and captured conversation updates. Retry the same deferral after reconciling any partial or uncertain work.');
        outcome = checked.state === 'links_verified' ? 'deferred' : 'move_repairs_pending';
      } catch {
        return partial('move_unconfirmed', 'Inspect the Obsidian move receipt and captured conversation updates, then retry this same deferral to check their current state.');
      }
    }

    try {
      const { e } = await inventory(s, signal);
      if (!e.owners.has(request.destination) || !inDeferred(request.destination, e))
        return partial('destination_unconfirmed', 'Confirm the exact landing note in Deferred, then retry the same deferral.');
      const observed = await dateEvidence(request.destination, request.dateAttempt);
      if (!await confirmsDestination())
        return partial('destination_unconfirmed', 'The moved note could not be confirmed at its destination. Inspect it before changing the date.');
      await unchanged(s.config);
      if (request.date !== deferUntil) {
        if (request.dateAttempt && (!observed.receipt || observed.receipt === 'uncertain'))
          return partial('date_unconfirmed', 'Inspect the earlier date save receipt before changing the date again.');
        request.date = deferUntil;
        request.fieldHash = observed.fieldHash;
        delete request.dateAttempt;
      }
      if (!observed.matches) {
        if (request.dateAttempt && (!observed.receipt || observed.receipt === 'uncertain'))
          return partial('date_unconfirmed', 'Inspect the date save receipt and the current defer-until field before updating it.');
        if (observed.fieldHash !== request.fieldHash || observed.receipt === savedLocally)
          return partial('date_changed', 'The defer-until field changed during this request. Review the current value in Obsidian. Use the current Deferred ID with a newly chosen date, or set the original requested date in Obsidian and repeat this request to verify it.');
        signal.throwIfAborted();
        request.dateAttempt = operationId();
        saveRequest(request);
        const saved = await writeProperties(s.source, request.destination, observed.hash,
          { set: { 'defer-until': deferUntil } }, signal, request.dateAttempt);
        if (saved === 'not_saved') {
          const failed = partial('date_not_saved', 'Obsidian declined the versioned date save. Review the current note, then retry this same deferral.');
          delete request.dateAttempt;
          saveRequest(request);
          return failed;
        }
        if (!(await dateEvidence(request.destination, request.dateAttempt)).matches || !await confirmsDestination())
          return partial('date_unconfirmed', 'Inspect the date save receipt and the current defer-until field before updating it.');
        await unchanged(s.config);
      }
      request.completed = outcome;
      if (request.movePlan) saveRequest(request);
      else forgetRequest();
      if (outcome === 'move_repairs_pending') bb.log.warn('GTD project_defer move_repairs_pending');
      return { ...result(), state: outcome, dateVerified: true, dateOperationId: request.dateAttempt ?? null,
        ...(outcome === 'move_repairs_pending' ? { action: 'Inspect the Obsidian move receipt for unfinished note-link repairs.' } : {}) };
    } catch {
      return partial('date_unconfirmed', 'Retry this same deferral to check the Deferred note and any saved date receipt.');
    }
  }
  async function reactivate(signal: AbortSignal, startup: boolean) {
    const enabled = async () => !signal.aborted && (await settings()).automaticReactivation === true;
    if (!await enabled()) return;
    const s = await scope();
    const key = JSON.stringify([s.config.vaultId, s.config.projectsFolder]);
    const now = reactivationClock();
    const day = pacificCalendar.format(now);
    const previous = db.prepare('SELECT completed_day, attempt_day, retry_at FROM project_reactivation_runs WHERE scope = ?').get(key) as
      { completed_day: string; attempt_day: string; retry_at: number } | undefined;
    if (previous && (previous.completed_day >= day ||
        (!startup && previous.attempt_day === day && previous.retry_at > now))) return;

    const failures = new Map<ReactivationFailure, { count: number; operations: string[] }>();
    const fail = (failure: ReactivationFailure, planId?: string) => {
      const entry = failures.get(failure) ?? { count: 0, operations: [] };
      entry.count++;
      if (planId && entry.operations.length < 3) entry.operations.push(planId);
      failures.set(failure, entry);
    };
    const unfinished = db.prepare('SELECT request FROM project_reactivations WHERE scope = ? ORDER BY owner').all(key) as { request: string }[];
    const pending = new Set<string>();
    const save = (request: Reactivation) => db.prepare(`INSERT INTO project_reactivations (scope,owner,plan_id,request)
      VALUES (?,?,?,?) ON CONFLICT(scope,owner) DO UPDATE SET request=excluded.request`)
      .run(key, request.owner, request.planId, JSON.stringify(request));
    const finish = (request: Reactivation) =>
      db.prepare('DELETE FROM project_reactivations WHERE scope = ? AND owner = ?').run(key, request.owner);
    const evidence = async (path: string, attempt?: string) => {
      const observed = await observeNote(s.source, path, signal, attempt);
      return { ...observed, present: Object.hasOwn(observed.properties, 'defer-until'),
        date: deferInput.shape.deferUntil.safeParse(observed.properties['defer-until']).data ?? null };
    };
    const beforeWrite = async () => {
      await unchanged(s.config);
      if (!await enabled()) refuse('Automatic reactivation is paused.');
      signal.throwIfAborted();
    };
    const recover = async (request: Reactivation) => {
      const operation = { planId: request.planId };
      let stage: ReactivationFailure = 'move_unconfirmed';
      try {
        const checked = await finishMove(operation, signal, true, true, beforeWrite);
        if (checked.moveOutcome === 'not_moved') {
          finish(request);
          return fail('move_blocked', request.planId);
        }
        if (checked.state === 'move_not_verified') return fail(stage, request.planId);

        stage = 'links_pending';
        if (checked.state !== 'links_verified') return fail(stage, request.planId);

        stage = 'cleanup_unconfirmed';
        const current = await evidence(request.destination, request.cleanupId);
        if (!await confirmMoveDestination(operation.planId, signal)) return fail(stage, request.planId);
        // A changed field belongs to the later edit. A confirmed receipt also
        // settles an earlier cleanup even if a date has since been added.
        if (!current.present || current.date !== request.date || current.receipt === savedLocally)
          return finish(request);
        if (request.cleanupId && current.receipt !== 'not_saved') return fail(stage, request.planId);

        await beforeWrite();
        request.cleanupId = operationId();
        save(request);
        const outcome = await writeProperties(s.source, request.destination, current.hash,
          { remove: ['defer-until'] }, signal, request.cleanupId);
        if (outcome === 'not_saved') {
          delete request.cleanupId;
          save(request);
          return fail(stage, request.planId);
        }
        const after = await evidence(request.destination, request.cleanupId);
        if ((after.present && after.date === request.date && after.receipt !== savedLocally) ||
            !await confirmMoveDestination(operation.planId, signal))
          return fail(stage, request.planId);
        finish(request);
      } catch {
        fail(stage, request.planId);
      }
    };

    for (const row of unfinished) {
      if (!await enabled()) return;
      const request = JSON.parse(row.request) as Reactivation;
      pending.add(request.owner);
      await recover(request);
    }
    try {
      const { rows, e } = await inventory(s, signal);
      for (const { id, status } of rows) {
        const folder = posix.dirname(id);
        if (status !== 'deferred' || posix.dirname(folder) !== s.projects || posix.basename(folder).toLowerCase() !== 'deferred' ||
            !e.owners.has(id) || pending.has(id)) continue;
        if (!await enabled()) return;
        let request: Reactivation | undefined;
        try {
          const { hash, date } = await evidence(id);
          if (!date || date > day) continue;
          const deferral = db.prepare('SELECT 1 FROM project_deferrals WHERE scope = ? AND complete = 0 AND (owner = ? OR destination = ?)').get(key, id, id);
          if (deferral) { fail('candidate_blocked'); continue; }
          const plan = await prepare({ source: s.source, id, expectedHash: hash, status: 'active' }, signal, s);
          if (!plan.destination || !plan.planId) { fail('candidate_blocked'); continue; }
          await beforeWrite();
          const verified = await evidence(id);
          if (verified.date !== date || verified.hash !== hash || date > pacificCalendar.format(reactivationClock())) continue;
          request = { owner: id, destination: plan.destination, date, planId: plan.planId };
          save(request);
          await recover(request);
        } catch {
          fail(request ? 'move_unconfirmed' : 'candidate_blocked', request?.planId);
        }
      }
    } catch {
      fail('inventory_unavailable');
    }
    if (!await enabled()) return;
    db.prepare(`INSERT INTO project_reactivation_runs (scope,completed_day,attempt_day,retry_at) VALUES (?,?,?,?)
      ON CONFLICT(scope) DO UPDATE SET completed_day=excluded.completed_day,attempt_day=excluded.attempt_day,retry_at=excluded.retry_at`)
      .run(key, failures.size ? previous?.completed_day ?? '' : day, day, failures.size ? reactivationClock() + reactivationRetryMs : 0);
    for (const [stage, { count, operations }] of failures)
      bb.log.warn(`GTD reactivation ${stage} count=${count}${operations.length ? ` move_operations=${operations.join(',')}` : ''}`);
  }
  return { browse, prepare, prepareStandaloneStatus, standalonePlan, retireUndispatchedStatus,
    retainHistoricalMoves, check, apply, change, defer, applyFromPanel, prefixEmoji, reactivate, archiveConversations };
}
