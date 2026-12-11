import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { actionEffectOutcome, checkedSaveOutcome, hasActionProjection, type ActionEffect } from '../application/action-delivery.ts';
import { sectionSaveResult } from '../contract.ts';
import { actionItemSource } from '../core/actions.ts';
import { digest } from '../core/digest.ts';
import { noteOperationId } from '../core/operation-id.ts';
import type { OwnerActions, Request } from './owner-actions.ts';
import { Hold, Later, reason } from './owner-holds.ts';
import type { Inventory } from './owner-inventory.ts';
import type { NoteSnapshot, OwnerNotes } from './owner-notes.ts';
import { sameIdentity, type Attempt, type HoldReason, type productionActionRegistry, type Registry } from './project-action-registry.ts';
import { normalizedTodo, observeTodo, renderTodo, todoNewline } from './todo-section.ts';
import type { ObsidianCall, VaultAccess } from './vault-access.ts';

/**
 * The delivery for one owner, run under its lock: take in an edit to its note's TODO section, write GTD's Action list
 * back, settle a save from its receipt, and hold the owner, with the reason, when any of that cannot be done exactly.
 * It also keeps what the scheduled minute needs to know of each delivery: the versions read while a minute is open,
 * and the owners left for the next look.
 */

type Db = ReturnType<BbPluginApi['storage']['database']>;
type Registered = ReturnType<typeof productionActionRegistry>;

export function todoDelivery({ db, registry, rpc, warn, notes, access, owners, noteFields }: {
  db: Db; registry: Pick<Registered, 'put' | 'generation'>; rpc: ObsidianCall; warn: (message: string) => void;
  notes: Pick<OwnerNotes, 'snapshot' | 'checkedSnapshot' | 'checkedIdentity' | 'verifyNext' | 'readReceipt'>;
  access: Pick<VaultAccess, 'scope' | 'directory' | 'assertAccess'>;
  owners: Pick<OwnerActions, 'actions' | 'owner' | 'current' | 'ownsProject'> & { requests: Pick<OwnerActions['requests'], 'pending' | 'settle' | 'recordSave'> };
  /** Take in a Project note's Area and defer date (Plan 058), when the note is one GTD does that for; otherwise nothing. */
  noteFields?: (row: Registry, properties: Record<string, unknown>, signal: AbortSignal) => Promise<void> | undefined }) {
  const { put } = registry;
  const { snapshot, checkedSnapshot, checkedIdentity, verifyNext, readReceipt } = notes;
  const { scope, directory, assertAccess } = access;
  const { actions, owner, current, ownsProject, requests: { pending, settle, recordSave } } = owners;
  async function observe(row: Registry, note: NoteSnapshot, signal: AbortSignal) {
    if (note.sectionMissing && !row.baseline.missing) throw new Hold('heading_missing');
    const section = { text: note.section, newline: note.sectionNewline, missing: note.sectionMissing };
    const rows = observeTodo(note.section, note.sectionNewline);
    if (note.hash === row.baseline.hash) {
      if (section.text === row.baseline.text && section.newline === row.baseline.newline &&
          section.missing === row.baseline.missing) return row;
      // An older saved attempt may have retained the draft before provider
      // newline normalisation. Refill the bytes for the same verified revision.
      if (normalizedTodo(row.baseline.text, note.sectionNewline ?? todoNewline(note.section)) !== note.section)
        throw new Hold('gtd_fault');
      const updated = { ...row, baseline: { ...row.baseline, ...section } };
      put(updated);
      return updated;
    }
    await verifyNext(row, note, signal);
    const repeated = await snapshot(row, signal);
    if (digest(repeated) !== digest(note)) throw new Hold('observation');
    await scope(row);
    assertAccess(row);
    signal.throwIfAborted();
    let restoredDelete = false;
    const updated = db.transaction(() => {
      const observation = row.observation + 1;
      const request = pending(row.generation);
      const effect = request && JSON.parse(request.effect) as ActionEffect;
      const baseline = row.baseline;
      const target = effect?.values === null ? baseline.actions.find(action => action.id === effect.actionId) : undefined;
      if (request && target) {
        const observed = rows.find(({ value }) => value.title === target.title);
        const before = observed && observeTodo(baseline.text, baseline.newline).find(({ value }) => value.title === target.title);
        if (observed && !before) throw new Hold('gtd_fault');
        if (observed && before && actionItemSource(baseline.text, before.span) !== actionItemSource(section.text, observed.span)) {
          // Restore the original action before reconciling the edited item.
          const restored = actions.commands.execute({ kind: 'edit', restore: true, patch: {},
            owner: owner(row), actionId: target.id, requestId: `production:${row.generation}:restore:${request.id}` });
          if (!('actionId' in restored)) throw new Hold('gtd_fault');
          settle(request.id, 'needs_attention');
          restoredDelete = true;
        }
      }
      const result = actions.commands.execute({ kind: 'reconcile', requestId: `production:${row.generation}:observe:${observation}`,
        owner: owner(row), baseline: row.baseline.actions, actions: rows.map(row => row.value) });
      if (!('baseline' in result) || !result.baseline)
        throw new Hold(result.status === 'rejected' && result.reason === 'duplicate_title' ? 'duplicate_action' : 'gtd_fault');
      const updated = { ...row, observation, baseline: { hash: note.hash, actions: [...result.baseline], ...section } };
      put(updated);
      return updated;
    }).immediate();
    if (restoredDelete) warn('GTD ownership stage=sync outcome=needs_attention reason=changed_item');
    return updated;
  }
  async function receipt(row: Registry, attempt: Attempt, signal: AbortSignal) {
    const result = await readReceipt(row, attempt.operationId, signal);
    if (!result) return { state: 'absent' } as const;
    return checkedSaveOutcome(attempt.expectedHash, {
      receipt: result?.outcome ?? null, receiptHash: result?.hash, receiptPreviousHash: result?.previousHash,
    });
  }
  function attemptRequest(row: Registry, attempt: Attempt) {
    if (!attempt.requestId && ownsProject(row)) return;
    const request = pending(row.generation);
    if (!request || request.id !== attempt.requestId || request.save_id !== attempt.operationId) throw new Hold('receipt');
    return request;
  }
  function confirmAttempt(row: Registry, attempt: Attempt, request: Request | undefined, savedHash: string,
    text: string, newline?: Registry['baseline']['newline']) {
    db.transaction(() => {
      if (request) settle(request.id, actionEffectOutcome(JSON.parse(request.effect), attempt.actions, true));
      put({ ...row, attempt: undefined, baseline: { hash: savedHash, actions: attempt.actions, text, newline } });
    }).immediate();
  }
  async function recoverAreaReceipt(row: Registry, attempt: Attempt, signal: AbortSignal) {
    await scope(row);
    await directory(row, signal);
    const request = attemptRequest(row, attempt);
    if (attempt.expectedHash !== row.baseline.hash) throw new Hold('receipt');
    // An Area generation keeps its original source and path while its save is pending.
    // The exact receipt certifies those bytes even if the current Area no longer binds.
    const result = await receipt(row, attempt, signal);
    if (result.state === 'saved') {
      await scope(row);
      assertAccess(row);
      signal.throwIfAborted();
      const newline = row.baseline.newline ?? todoNewline(attempt.text);
      confirmAttempt(row, attempt, request, result.hash, normalizedTodo(attempt.text, newline), newline);
    }
    return result;
  }
  type ReceiptCheck = Awaited<ReturnType<typeof receipt>>;
  async function settleAttempt(row: Registry, attempt: Attempt, signal: AbortSignal, replay: boolean, initial?: ReceiptCheck) {
    let result = initial ?? await receipt(row, attempt, signal);
    if (result.state === 'absent' && replay) {
      await checkedIdentity(row, signal);
      const { operationId, expectedHash, text } = attempt;
      // The provider checks nonpublication before replaying the original CAS.
      // A later note edit can cause a conclusive refusal without a receipt.
      const reply = sectionSaveResult.parse(await rpc('replayLocalMutation', { type: 'section', vaultId: row.source, path: row.path,
        operationId, expectedHash, text, heading: 'TODO' }, signal));
      if (reply.operationId !== operationId) throw new Hold('receipt');
      result = await receipt(row, attempt, signal);
      if (result.state === 'absent' && reply.outcome === 'not_saved') result = { state: 'refused' };
    }
    const request = attemptRequest(row, attempt);
    if (result.state === 'refused') { put({ ...row, attempt: undefined }); return; }
    if (result.state !== 'saved') throw new Hold('receipt');
    const savedHash = result.hash;
    const identity = await checkedIdentity(row, signal);
    const readback = identity.hash === savedHash ? await snapshot(row, signal) : undefined;
    if (readback && (readback.hash !== savedHash || !sameIdentity(row, readback.properties) || readback.sectionMissing ||
        normalizedTodo(attempt.text, readback.sectionNewline ?? todoNewline(readback.section)) !== readback.section))
      throw new Hold('receipt');
    await scope(row);
    confirmAttempt(row, attempt, request, savedHash, readback?.section ?? attempt.text, readback?.sectionNewline);
  }
  /** Owners the minute left for the next look because their note changed after the look checked it. */
  const later = new Set<string>();
  /** The version of each note read by a delivery while a scheduled minute is open, for the other sections GTD keeps in it. */
  let openMinute: { generation: string; version: string }[] | undefined;
  /**
   * Add a version a delivery read to the open scheduled minute's record, and say whether a minute is open. Any delivery
   * while one is open adds here, including one the minute did not start, such as a rebind by a projection that a page or
   * tool woke: its version joins that minute's record, and it takes in the note's Area and defer date (Plan 058). Faults
   * found and left in Plan 063.
   */
  function addToOpenMinute(generation: string, version: string) {
    openMinute?.push({ generation, version });
    return !!openMinute;
  }
  /** When GTD's look first found each owner held for its identity, by this process's clock. */
  const identityHeldAt = new Map<string, number>();
  async function syncDelivery(row: Registry, signal: AbortSignal, areaReceipt?: ReceiptCheck | Hold, expected?: string) {
    if (row.identityHeld) throw new Hold('binding');
    if (row.attempt) {
      if (areaReceipt instanceof Hold) throw areaReceipt;
      await scope(row);
      await directory(row, signal);
      await settleAttempt(row, row.attempt, signal, true, areaReceipt);
      // A save settled here changed the note GTD's look checked: the version to find is the one GTD has now saved.
      if (expected !== undefined) expected = registry.generation(row.generation)!.baseline.hash;
    }
    row = registry.generation(row.generation)!;
    const observed = await checkedSnapshot(row, signal);
    if (expected !== undefined && observed.hash !== expected) throw new Later(row.generation);
    const inMinute = addToOpenMinute(row.generation, observed.hash);
    // The scheduled look takes in the note's Area and defer date under this owner's lock. It never holds up the actions.
    const fields = inMinute ? noteFields?.(row, observed.properties, signal) : undefined;
    if (fields) await fields.catch(() => warn('GTD note_fields stage=take_in outcome=failed'));
    row = await observe(row, observed, signal);
    const request = pending(row.generation);
    const values = current(row);
    const local = ownsProject(row);
    const changed = hasActionProjection(values, row.baseline.actions);
    if (!request && !local && changed) throw new Hold('observation');
    const effect = request && JSON.parse(request.effect) as ActionEffect;
    const superseded = !!effect && actionEffectOutcome(effect, values, false) === 'needs_attention';
    if (request && superseded) settle(request.id, 'needs_attention');
    if (!changed) {
      if (request && !superseded)
        settle(request.id, local ? 'needs_attention' : actionEffectOutcome(effect!, row.baseline.actions, false));
      return;
    }
    if (!local && (!request || superseded)) return;
    const saveRequest = superseded ? undefined : request;
    signal.throwIfAborted();
    const attempt: Attempt = { requestId: saveRequest?.id, operationId: noteOperationId(),
      expectedHash: observed.hash, text: renderTodo({ ...row.baseline, newline: observed.sectionNewline ?? row.baseline.newline }, values), actions: values };
    db.transaction(() => {
      put({ ...row, attempt });
      if (saveRequest) recordSave(saveRequest.id, attempt.operationId);
    }).immediate();
    const result = sectionSaveResult.parse(await rpc('writeNoteSection', { vaultId: row.source, path: row.path,
      operationId: attempt.operationId, expectedHash: attempt.expectedHash, text: attempt.text, heading: 'TODO' }, signal));
    if (result.operationId !== attempt.operationId) throw new Hold('receipt');
    if (result.outcome === 'not_saved') {
      // A correlated definitive initial reply permits a new checked attempt.
      put({ ...row, attempt: undefined });
      throw new Hold(result.reason === 'changed' ? 'observation' : 'receipt');
    }
    await settleAttempt(row, attempt, signal, false);
  }
  function recordHold(row: Registry, hold: HoldReason) {
    if (row.hold === hold && (hold !== 'binding' || row.identityHeld)) return;
    put({ ...row, hold, identityHeld: hold === 'binding' ? true : row.identityHeld });
    if (hold === 'binding' && !row.identityHeld) identityHeldAt.set(row.generation, performance.now());
    if (row.hold !== hold) warn(`GTD ownership stage=sync outcome=held reason=${hold}`);
  }
  async function syncOrHold(row: Registry, signal: AbortSignal,
    checkInventory?: (row: Registry) => { incomplete: boolean; evidence?: Inventory }, expected?: string) {
    try {
      const areaReceipt = row.kind === 'area' && row.attempt
        ? await recoverAreaReceipt(row, row.attempt, signal).catch(error => new Hold(reason(error))) : undefined;
      const audit = checkInventory?.(registry.generation(row.generation)!);
      await syncDelivery(registry.generation(row.generation)!, signal, areaReceipt, expected);
      const next = registry.generation(row.generation)!;
      if (audit?.incomplete) recordHold(next, 'inventory');
      else if (next.hold && next.hold !== 'inventory') put({ ...next, hold: undefined });
      return true;
    } catch (error) {
      if (error instanceof Later) later.add(error.generation);
      else recordHold(registry.generation(row.generation)!, reason(error));
      return false;
    }
  }
  return { observe, recordHold, syncOrHold,
    /** A scheduled minute begins: the record of versions read, which it reads and returns at its end. */
    openScheduledMinute() { openMinute = []; return openMinute; },
    closeScheduledMinute() { openMinute = undefined; },
    /** The minute's delivery begins: no owner is yet left for the next look. */
    forgetLeftForLater() { later.clear(); },
    leftForLater: (generation: string) => later.has(generation),
    identityHeldSince: (generation: string) => identityHeldAt.get(generation),
    forgetIdentityHeld(generation: string) { identityHeldAt.delete(generation); },
  };
}
export type TodoDelivery = ReturnType<typeof todoDelivery>;
