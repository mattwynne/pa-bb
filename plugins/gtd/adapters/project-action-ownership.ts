import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import { actionEffectOutcome, checkedSaveOutcome, hasActionProjection, type ActionEffect } from '../application/action-delivery.ts';
import { sectionSaveResult } from '../contract.ts';
import { actionItemSource, changeActions, listActions, openActions, type ActionChange, type ActionTarget } from '../core/actions.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { deferDate, GtdError, projectAreaIds, type AreaSnapshot, type ProjectSnapshot } from '../core/model.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { sameValues, type ActionValues, type BoundAction } from '../domain/action.ts';
import type { ProjectState } from '../application/projects.ts';
import { sqliteProductionActionStore } from './action-sqlite.ts';
import { bindingId, bindingOf, ownerKind, productionActionRegistry, sameIdentity, projectIdKey, type Attempt, type Binding, type HoldReason,
  type OwnerKind, type Registry } from './project-action-registry.ts';
import { digest } from '../core/digest.ts';
import { Hold, Later, reason } from './owner-holds.ts';
import { isDeclaredAreaId, ownerInventory, stableProjectId, type Inventory, type Review } from './owner-inventory.ts';
import { ownerActions, type Request } from './owner-actions.ts';
import { ownerBinding, ownershipBatchLimit } from './owner-binding.ts';
import { ownerImports } from './owner-imports.ts';
import { todoDelivery } from './todo-delivery.ts';
import { ownerNotes, type NoteSnapshot } from './owner-notes.ts';
import { scopeOf, vaultAccess, type ObsidianCall, type Selected, type Selection } from './vault-access.ts';
import { pathKey } from '../core/path-key.ts';
import { areaFromNote, noteEvidence, rpcDeclined, projectFromNote, projectPlace, readVaultInventory, relativeFolder, vaultIdSchema, vaultRpc } from './obsidian.ts';
import type { CatalogScope, ImportedProject, MoveHistory, SqliteProjects } from './project-sqlite.ts';
import type { ImportedArea, SqliteAreas } from './area-sqlite.ts';
import type { AreaState } from '../application/areas.ts';
import { ProjectionHold } from './project-obsidian.ts';
import { frontLimit, minuteBatch, rotationPage, rotationResumes } from '../application/minute-batch.ts';
import { ownWrites } from '../application/own-writes.ts';
import { todoLook, type LookOwner } from '../application/todo-look.ts';
import { changeCheck, counterTime, sweepLimit, sweepTime } from '../application/change-check.ts';
import { normalizedTodo, observeTodo, plainTodo, renderTodo, todoNewline } from './todo-section.ts';

const hash = noteEvidence.shape.hash;
const pathInput = z.object({ vaultId: vaultIdSchema, path: relativeFolder, destination: relativeFolder.optional() });
type LegacyEvidence = { held: boolean; revision: string };
/** Obsidian's count of changes under the Projects and Areas folders, kept by its desktop watch; null when it cannot say. */
const folderCounter = z.string().regex(/^[a-f0-9-]{36}:\d{1,16}$/).nullable();
const readMethods = new Set(['vaultLocations', 'vaultInventory', 'inventoryRevision', 'readNoteSection', 'readSectionTask',
  'noteEvidence', 'noteSaveReceipt', 'gtdVaultStatus', 'moveReceipt',
  'readPerson', 'listChildren', 'vaultDirectoryEvidence', 'gtdOwnershipScope']);
const propertyWriter = z.object({ expectedHash: hash, operationId: z.uuid(),
  set: z.strictObject({ area: z.unknown().optional() }).optional(), remove: z.array(z.literal('area')).optional() });
const deferDateWriter = z.object({ expectedHash: hash, operationId: z.uuid() }).and(z.union([
  z.object({ set: z.strictObject({ 'defer-until': z.iso.date() }), remove: z.never().optional() }),
  z.object({ remove: z.tuple([z.literal('defer-until')]), set: z.never().optional() }),
]));
const writes = new Set(['applyNoteChange', 'writeNoteSection', 'createNote', 'writeProperties', 'movePath',
  'savePersonAvatar', 'savePersonBio', 'replayLocalMutation']);
const overlap = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function touches(ownerPath: string, path: string) {
  return [ownerPath, ownerPath.slice(0, -3)].some(value => overlap(pathKey(value), pathKey(path)));
}

/** Taking in an Area or defer date typed into a Project note (Plan 058), which the scheduled look drives. */
export type NoteEditLook = {
  look(owner: { projectId: string; generation: string; source: string; root: string; path: string }, properties: Record<string, unknown>,
    signal: AbortSignal): Promise<void>;
  urgent(notes: { path: string; properties: Record<string, unknown> }[], limit: number,
    place: (path: string) => ReturnType<typeof projectPlace>): string[];
  passed(): void;
};

export function projectActionOwnership(bb: BbPluginApi, select: () => Promise<Selection>,
  legacyEvidence: (binding: Binding) => LegacyEvidence,
  dispatch: <T>(run: () => Promise<T>) => Promise<T>,
  catalog?: SqliteProjects, areas?: SqliteAreas,
  listed?: (kind: OwnerKind, copy: { source: string; folder: string; items: string[] }) => void, noteEdits?: NoteEditLook,
  now: () => number = Date.now) {
  const db = bb.storage.database();
  const registry = productionActionRegistry(db);
  const { put } = registry;
  const { actions, requests: { find, pending, settle, recordSave }, ownsProject, owner, current, undelivered, localRow, initializeLocalActions,
    localActions, changeLocal, takeAction } = ownerActions({ db, registry: { put, page: registry.page, generation: registry.generation }, catalog, areas });
  const tails = new Map<string, Promise<unknown>>();
  const enteredWrites = new Set<{ source: string; path: string; destination?: string }>();
  function serial<T>(generation: string, run: () => Promise<T>) {
    const task = (tails.get(generation) ?? Promise.resolve()).then(run);
    const tail = task.catch(() => {});
    tails.set(generation, tail);
    return task.finally(() => { if (tails.get(generation) === tail) tails.delete(generation); });
  }
  const moveFence = (source: string, path: string, ownPlan?: string) =>
    registry.activeBindings(source).some(row => row.move_destination && row.move_plan !== ownPlan &&
      (touches(row.path, path) || touches(row.move_destination, path)));
  const rpc: ObsidianCall = (method, input, signal) => vaultRpc(bb.sdk, method, input, signal);
  const { selection, scope, refreshAccess, assertAccess, requireGrant, directory } =
    vaultAccess({ select, rpc, grants: { scopeAccess: registry.scopeAccess, recordScopeAccess: registry.recordScopeAccess }, warn: message => bb.log.warn(message) });
  const { snapshot, checkedSnapshot, checkedIdentity, verifyNext, readReceipt } = ownerNotes({ rpc, access: { scope, directory } });
  const { inventory, identity, inspect, audit, forgetListing } =
    ownerInventory({ readInventory: (input, signal) => readVaultInventory(bb.sdk, input, signal), rpc, snapshot, legacyEvidence, listed, notesTakenIn: !!noteEdits });
  const delivery = todoDelivery({ db, registry: { put, generation: registry.generation }, rpc, warn: message => bb.log.warn(message),
    notes: { snapshot, checkedSnapshot, checkedIdentity, verifyNext, readReceipt }, access: { scope, directory, assertAccess },
    owners: { actions, owner, current, ownsProject, requests: { pending, settle, recordSave } },
    noteFields: noteEdits && ((row, properties, signal) => row.kind !== 'area' && catalog?.imported(row.generation)
      ? noteEdits.look({ projectId: row.projectId, generation: row.generation, source: row.source, root: row.root, path: row.path },
        properties, signal) : undefined) });
  const { observe, recordHold, syncOrHold } = delivery;
  const { statusRow, status, activate, holdOwner, rebind, follow, attach } = ownerBinding({ db,
    registry: { put, generation: registry.generation, path: registry.path, page: registry.page }, info: message => bb.log.info(message),
    serial, access: { selection, refreshAccess, assertAccess }, snapshot,
    owners: { actions, owner, current, requests: { pending } }, delivery: { syncOrHold, forgetIdentityHeld: delivery.forgetIdentityHeld }, forgetListing });
  const { importAreas, importCatalog } = ownerImports({ catalog, areas,
    registry: { activePath: registry.activePath, activeBindings: registry.activeBindings, put }, access: { selection, refreshAccess }, snapshot,
    listing: { inventory, identity, inspect }, legacyEvidence, activate, initializeLocalActions });
  const guardedCall: BbPluginApi['sdk']['plugins']['callRpc'] = options => {
    const call = () => bb.sdk.plugins.callRpc(options);
    if (options.pluginId !== 'obsidian' || readMethods.has(options.method)) return call();
    return dispatch(async () => {
      if (!registry.hasActive()) return call();
      const raw = options.input as { change?: unknown; type?: unknown } | null;
      const change = options.method === 'applyNoteChange' ? raw?.change : raw;
      const target = pathInput.safeParse(change);
      if (!writes.has(options.method) || !target.success) throw new GtdError('invalid_source');
      const { vaultId, path, destination } = target.data;
      if (moveFence(vaultId, path) || destination && moveFence(vaultId, destination))
        throw new GtdError('source_unavailable');
      const bindings = registry.activeBindings(vaultId);
      const touching = bindings.filter(row => row.kind === 'area' && !destination
        ? pathKey(row.path) === pathKey(path) : touches(row.path, path) || destination && touches(row.path, destination));
      const signal = options.signal ?? AbortSignal.timeout(30_000);
      if (!touching.length) {
        const entered = { source: vaultId, path, destination };
        enteredWrites.add(entered);
        try { return await call(); } finally { enteredWrites.delete(entered); }
      }
      const row = touching.length === 1 ? registry.activePath(vaultId, pathKey(path)) : undefined;
      const allowed = options.method === 'writeProperties' && propertyWriter.safeParse(raw).success ||
        options.method === 'writeProperties' && deferDateWriter.safeParse(raw).success;
      if (!row || row.kind === 'area' || path !== row.path || !allowed) throw new GtdError('invalid_source');
      return serial(row.generation, async () => {
        const current = registry.generation(row.generation);
        if (!current?.active || current.path !== path || current.move || current.identityHeld || current.attempt || pending(row.generation))
          throw new GtdError('source_unavailable');
        await checkedSnapshot(current, signal);
        const result = await call();
        // The adjacent write may advance the whole-note hash. Keep local
        // action versions aligned with a checked readback under the same lock.
        try { await observe(current, await checkedSnapshot(current, signal), signal); }
        catch (error) { recordHold(current, reason(error)); }
        return result;
      });
    });
  };
  const guardedSdk: BbPluginApi['sdk'] = Object.create(bb.sdk, {
    plugins: { value: Object.create(bb.sdk.plugins, { callRpc: { value: guardedCall } }) },
  });

  /** The Project owners whose notes the minute's fresh listing shows with an Area or defer date GTD has not looked at. */
  async function editedNotes(signal: AbortSignal) {
    if (!noteEdits || !catalog) return [];
    const selected = await selection().catch(() => undefined);
    const access = selected && await refreshAccess(selected, true);
    const audited = selected && access ? await audit(selected, access, signal, false, 'project', 0) : undefined;
    if (!audited) return [];
    return noteEdits.urgent(audited.evidence.notes, frontLimit, audited.evidence.place).flatMap(id => {
      const generation = catalog.generation(id);
      const row = generation ? registry.generation(generation) : undefined;
      return row && row.active && !row.localOnly && ownerKind(row) === 'project' ? [row] : [];
    });
  }
  /**
   * Which owner notes' TODO sections changed since GTD last read them (Plan 061). Obsidian's folder counter only says
   * whether to look: when it has moved since the last complete check, is null or fails, GTD compares each note's version
   * with the one it last read, up to `sweepLimit` notes and `sweepTime` a minute, and reads the TODO section of a note
   * whose version differs. A section that differs from GTD's record waits until a later look, at least `settleTime` on,
   * finds the same section, so an edit part-way through, such as a line cut and not yet pasted, is not taken in; a
   * further change to the section starts the wait again. Only then is it queued. Kept in memory: a restart checks every
   * note once.
   */
  const check = changeCheck();
  const look = todoLook();
  const gtdWrites = ownWrites();
  async function readCounter(selected: Selected, signal: AbortSignal) {
    const folders = [...new Set([selected.projectsFolder, selected.areasFolder].map(folder => posix.join(selected.root, folder)))];
    const counter = await rpc('inventoryRevision', { vaultId: selected.source, folders }, AbortSignal.any([signal, AbortSignal.timeout(counterTime)]))
      .then(raw => folderCounter.parse(raw), () => null);
    for (const { level, outcome } of check.counterSeen(counter)) bb.log[level](`GTD todo_changes stage=counter outcome=${outcome}`);
    return counter;
  }
  /**
   * Compare one owner note with GTD's record: a changed TODO section starts to settle, and is queued once a later look
   * finds the same section. A note that has gone, or that Obsidian declines to show, is left to the rotation. Throws when
   * Obsidian did not answer.
   */
  async function compare(row: Registry, signal: AbortSignal) {
    const { generation } = row;
    const evidence = await rpc('noteEvidence', { vaultId: row.source, path: row.path, reportMissing: true }, signal)
      .catch(error => { if (rpcDeclined(error)) return null; throw error; });
    if (evidence === null) return look.notShown(generation);
    const { hash } = noteEvidence.parse(evidence);
    const prior = look.versionFound(lookOwner(row), hash, now());
    if (!prior) return;
    // A note in a sync conflict waits for the rotation, which holds it with words.
    const note = await snapshot(row, signal).catch(error => { if (rpcDeclined(error)) return undefined; throw error; });
    if (!note) return look.notShown(generation, hash);
    look.sectionFound(lookOwner(row), prior, note.hash, sectionDigest(note), asRead(row, note), now());
  }
  /** An owner as the look needs it: whether it is held, and the version of its note GTD last read or wrote. */
  const lookOwner = (row: Registry): LookOwner => ({ generation: row.generation, held: !!row.hold, record: row.baseline.hash });
  const sectionDigest = (note: NoteSnapshot) => digest([note.section, note.sectionNewline, note.sectionMissing]);
  /** Whether a note's TODO section is the one GTD last read or wrote. */
  const asRead = (row: Registry, note: NoteSnapshot) => note.section === row.baseline.text &&
    note.sectionNewline === row.baseline.newline && note.sectionMissing === row.baseline.missing;
  /**
   * Whether GTD may write its own Action change to an owner's note at this look (Plan 062): the note's version when its
   * TODO section is the one GTD last read or wrote; null when the note has gone or Obsidian declines to show it; undefined
   * when the section changed, which then settles as any edit does and is read with GTD's change in one pass. A change
   * elsewhere in the note does not wait. Throws when Obsidian did not answer.
   */
  async function writable(row: Registry, signal: AbortSignal) {
    const evidence = await rpc('noteEvidence', { vaultId: row.source, path: row.path, reportMissing: true }, signal)
      .catch(error => { if (rpcDeclined(error)) return null; throw error; });
    if (evidence === null) return null;
    const { hash } = noteEvidence.parse(evidence);
    // A save GTD started and has not confirmed is settled from its receipt before anything else, so its text is not
    // mistaken for the owner's edit.
    if (look.writableVersion({ ...lookOwner(row), saving: !!row.attempt }, hash)) return hash;
    const note = await snapshot(row, signal).catch(error => { if (rpcDeclined(error)) return undefined; throw error; });
    if (!note) return null;
    if (look.writableSection(lookOwner(row), note.hash, sectionDigest(note), asRead(row, note), now())) return note.hash;
  }
  const triedKey = (row: Registry) => digest([current(row), row.baseline.hash, row.hold ?? null]);
  /** The owners whose Action changes GTD may write at this look, oldest first. Reads GTD only. */
  function unwrittenOwners(selected: Selected, access: string) {
    // A held note waits for the rotation, or for the owner's next change to its TODO section. A note settling or
    // settled is read, and GTD's change written with it, through the settle step.
    return gtdWrites.waiting(undelivered()).map(generation => registry.generation(generation)).filter((row): row is Registry =>
      ready(row, selected, access) && ownsProject(row) && gtdWrites.mayWrite({ generation: row.generation, identityHeld: !!row.identityHeld,
        hold: row.hold, settling: look.waiting(row.generation) }, () => triedKey(row)));
  }
  const ready = (row: Registry | undefined, selected: Selected, access: string): row is Registry => !!row && row.active &&
    !row.localOnly && !row.move && digest(scopeOf(row)) === digest(selected) && row.fingerprint === access;
  /** The owners whose notes' TODO sections changed, in the order found, and how many notes this minute's check compared. */
  async function changedNotes(signal: AbortSignal) {
    const selected = await selection().catch(() => undefined);
    const access = selected && await refreshAccess(selected, false);
    const own = new Map<string, string>();
    if (!selected || !access) return { rows: [], swept: 0, own };
    const counter = await readCounter(selected, signal);
    look.nextLook();
    let swept = 0;
    const compared = new Set<string>();
    const time = AbortSignal.any([signal, AbortSignal.timeout(sweepTime)]);
    const compareOne = (row: Registry) => compare(row, time).then(() => { compared.add(row.generation); return 'compared'; },
      () => time.aborted ? 'stopped' : 'failed');
    // Notes settling or waiting to be read are looked at again first each minute, whether or not the counter moved.
    const again = look.waitingOwners().map(generation => {
      const row = registry.generation(generation);
      if (!ready(row, selected, access)) look.stopWaiting(generation);
      return row;
    }).filter(row => ready(row, selected, access));
    for (let i = 0; i < again.length && !time.aborted; i += 4)
      swept += (await Promise.all(again.slice(i, i + 4).map(compareOne))).filter(outcome => outcome === 'compared').length;
    // Then the owners with Action changes GTD has still to write, oldest first, as many as own-writes allows (Plan 062).
    const waiting = unwrittenOwners(selected, access);
    for (let i = 0; i < waiting.length && !gtdWrites.full(own) && !time.aborted; i += 4) {
      const batch = waiting.slice(i, i + 4);
      const versions = await Promise.all(batch.map(row => writable(row, time).catch(() => 'failed' as const)));
      for (const [index, version] of versions.entries()) {
        const row = batch[index]!;
        if (version === 'failed') continue;
        swept++;
        compared.add(row.generation);
        gtdWrites.found(own, row.generation, version, () => triedKey(row));
      }
    }
    const offset = check.due(counter);
    if (offset !== undefined) {
      const page = registry.page(sweepLimit + 1, offset, true);
      const limit = Math.min(page.length, sweepLimit);
      let done = 0;
      for (let i = 0; i < limit && !time.aborted; i += 4) {
        const batch = page.slice(i, Math.min(i + 4, limit));
        const outcomes = await Promise.all(batch.map(row => !ready(row, selected, access) || compared.has(row.generation) ? 'skipped' : compareOne(row)));
        // A batch the time limit cut short is compared again next minute.
        if (outcomes.includes('stopped')) break;
        swept += outcomes.filter(outcome => outcome === 'compared').length;
        if (outcomes.includes('failed')) check.failed();
        done = i + batch.length;
      }
      const event = check.paged(done, limit, page.length);
      if (event) bb.log[event.level](`GTD todo_changes stage=check outcome=${event.outcome}`);
    }
    for (const generation of look.queuedOwners())
      if (!ready(registry.generation(generation), selected, access)) look.unqueue(generation);
    return { rows: look.queuedOwners().map(generation => registry.generation(generation)!), swept, own };
  }
  async function syncRows(rows: Registry[], signal: AbortSignal, fresh: boolean, expected?: Map<string, string>) {
    const selected = await selection().catch(() => undefined);
    const selectedScope = selected && digest(selected);
    const inScope = (row: Registry) => selectedScope === digest(scopeOf(row));
    const selectedRows = rows.filter(row => row.active && !row.localOnly && inScope(row));
    const access = selected && selectedRows.length ? await refreshAccess(selected, true) : undefined;
    const kinds = [...new Set(selectedRows.filter(row => row.fingerprint === access).map(ownerKind))];
    const audits = new Map(selected && access ? await Promise.all(kinds.map(async kind =>
      [kind, await audit(selected, access, signal, fresh || kind === 'area', kind)] as const)) : []);
    const results: ReturnType<typeof statusRow>[] = [];
    for (let i = 0; i < rows.length; i += 4) {
      if (signal.aborted) break;
      results.push(...await Promise.all(rows.slice(i, i + 4).map(async row => {
        if (row.localOnly) return statusRow(row);
        const evidence = audits.get(ownerKind(row))?.evidence;
        // Obsidian is a view of GTD's catalog. The projection restores a missing Project note, and records a missing Area note.
        if (ownsProject(row) && evidence && !evidence.paths.has(pathKey(row.path))) {
          (row.kind === 'area' ? areas : catalog)?.reproject(row.generation);
          return statusRow(row);
        }
        return serial(row.generation, async () => {
          const current = registry.generation(row.generation)!;
          if (!current.active || current.move || current.path !== row.path) return statusRow(current);
          const ownerSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
          await syncOrHold(current, ownerSignal, latest => {
            const inventoryForScope = audits.get(ownerKind(latest));
            const selected = inScope(latest);
            if (selected) {
              requireGrant(latest, access);
              if (inventoryForScope) identity(inventoryForScope.evidence, latest.path, bindingId(latest),
                latest.kind === 'area' && latest.undeclared);
              // A complete audit can clear a hold on a later page only if its
              // scan started after this process learned of the identity problem.
              if (latest.identityHeld && (!inventoryForScope ||
                  inventoryForScope.checkedAt <= (delivery.identityHeldSince(latest.generation) ?? -Infinity))) throw new Hold('binding');
              if (inventoryForScope && (latest.identityHeld || latest.hold === 'inventory')) {
                put({ ...latest, identityHeld: undefined, hold: latest.hold === 'inventory' ? undefined : latest.hold });
                delivery.forgetIdentityHeld(latest.generation);
              }
            }
            return { incomplete: selected && !inventoryForScope, evidence: inventoryForScope?.evidence };
          }, expected?.get(row.generation));
          return statusRow(registry.generation(row.generation)!);
        });
      })));
    }
    return results;
  }
  async function sync(path: string | undefined, source: string | undefined, offset: number, signal: AbortSignal, kind: OwnerKind = 'project') {
    const rows = path ? registry.path(path, source).filter(row => ownerKind(row) === kind)
      : registry.page(ownershipBatchLimit + 1, offset, true);
    if (path && rows.length !== 1) return { state: 'held' as const, path, reason: 'binding' as const };
    const results = await serial('audit', () => syncRows(rows.slice(0, ownershipBatchLimit), signal, true));
    if (signal.aborted) return { state: 'held' as const, reason: 'unavailable' as const, owners: results };
    if (!rows.length && offset === 0) return status();
    if (rows.length === 1 && offset === 0) return results[0];
    return { state: 'multiple' as const, owners: results,
      nextOffset: rows.length > ownershipBatchLimit ? offset + ownershipBatchLimit : null };
  }
  let observationOffset = 0;
  return { request: find, status, guardedSdk, undelivered,
    importCatalog, importAreas, holdOwner, rebind, follow, attach, takeAction, localRow, localActions, changeLocal, initializeLocalActions,
    sync,
    syncScheduledPage: (signal: AbortSignal) => serial('audit', async () => {
      const page = registry.page(rotationPage + 1, observationOffset, true);
      const seen = delivery.openScheduledMinute();
      try {
        // Notes whose listed Area or defer date changed go first, then notes whose TODO section changed, then notes GTD
        // has its own Action changes to write to; the rotation's page follows.
        const edited = await editedNotes(signal);
        const changed = await changedNotes(signal);
        const batch = minuteBatch(edited, changed.rows, [...changed.own.keys()], generation => registry.generation(generation)!, page);
        const { front: urgent, rows } = batch;
        // GTD's own change is written only to the note version the look found, so an edit begun since waits to settle.
        const writing = new Map(batch.writing.map(({ generation }) => [generation, changed.own.get(generation)!]));
        // Once picked, a version is not picked again, whether the read takes it in or holds it. A note this minute
        // never reached waits for the next.
        const fast = look.take(urgent.map(({ generation }) => generation));
        let inspected: Awaited<ReturnType<typeof syncRows>> = [];
        try {
          delivery.forgetLeftForLater();
          inspected = rows.length ? await syncRows(rows, signal, false, writing) : [];
        } finally {
          for (const [generation, found] of fast) {
            const version = [...seen].reverse().find(entry => entry.generation === generation)?.version;
            const hold = registry.generation(generation)?.hold;
            look.afterRead(generation, found, { version, hold, reached: inspected.some(row => row.generation === generation) });
          }
        }
        if (writing.size) {
          const left = new Set(undelivered());
          for (const generation of writing.keys()) {
            const row = registry.generation(generation);
            const reached = !!row && !delivery.leftForLater(generation) && inspected.some(other => other.generation === generation);
            gtdWrites.afterWrite(generation, { written: !left.has(generation), reached, hold: row?.hold }, () => triedKey(row!));
          }
          const written = [...writing.keys()].filter(generation => !left.has(generation)).length;
          if (written) bb.log.info(`GTD todo_changes stage=write outcome=written notes=${written} waiting=${left.size}`);
        }
        const read = inspected.filter(row => fast.has(row.generation));
        if (read.length) bb.log.info(`GTD todo_changes stage=look outcome=taken_in notes=${read.filter(row => row.state === 'owned').length} ` +
          `held=${read.filter(row => row.state !== 'owned').length} swept=${changed.swept} settling=${look.settlingCount()}`);
        observationOffset = rotationResumes(batch, { offset: observationOffset, pageLength: page.length, inspected: inspected.length,
          aborted: signal.aborted });
        return seen;
      } finally {
        delivery.closeScheduledMinute();
        noteEdits?.passed();
      }
    }),
  };
}
