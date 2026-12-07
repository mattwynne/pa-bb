import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import type { ActionChange, ActionTarget } from '../core/actions.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { GtdError, type AreaSnapshot, type ProjectSnapshot } from '../core/model.ts';
import { noteOperationId } from '../core/operation-id.ts';
import type { ActionValues, BoundAction } from '../domain/action.ts';
import { actionEffectOutcome, checkedSaveOutcome, hasActionProjection } from '../application/action-delivery.ts';
import { changeRoles } from '../application/roles.ts';
import { changeSavedConversations } from '../application/saved-conversations.ts';
import { correspondenceView } from './owned-correspondence.ts';
import type { CorrespondenceWrite } from '../core/correspondence-tools.ts';
import type { correspondenceReceipt } from '../contract.ts';
import { editRelationships, relationshipsHeading } from '../core/relationships.ts';
import type { areaStandardInput, relationshipUpdate, standardSaveResult } from '../contract.ts';
import type { z } from 'zod';
import { cohortStore, hasCohort, type State, type Request, type Baseline, type Attempt } from './cohort-sqlite.ts';
import { actionSection, cohortManifest, cohortVault, CohortHold, digest, type CohortScope, type CohortManifest } from './cohort-vault.ts';

type Direct = Exclude<ActionCommand, { kind: 'reconcile' }>;
type DirectInput = (ActionChange | (ActionTarget & { operation: 'undoCompletion'; line: number; sectionVersion: string;
  previousStatus?: 'todo' | 'in_progress' })) | { operation: 'editById'; actionId: string; status: ActionValues['status'] }
  | { operation: 'editByText'; text: string; status: ActionValues['status'] };
type ActionView = { text: string; hash: string };
type HoldReason = CohortHold['reason'] | 'unavailable';
type ChangeOutcome = Request['state'] | 'changed' | 'missing_action' | 'invalid_section' | 'unavailable';
interface ActionCohort {
  manifest: CohortManifest;
  guardedSdk: BbPluginApi['sdk'];
  scope: string;
  matchesSelection(selection: CohortScope): boolean;
  protectsReference(target: ActionTarget): boolean;
  actionRoute(target: ActionTarget): 'cohort' | 'reserved' | 'legacy';
  readInventory(signal: AbortSignal): Promise<{ projects: ProjectSnapshot; areas: AreaSnapshot }>;
  ownsCorrespondence(target: ActionTarget): boolean;
  verifyCorrespondenceNote(path: string, hash: string, signal: AbortSignal): Promise<void>;
  readCorrespondence(signal: AbortSignal, settled?: true): Promise<{
    hash: string; correspondence: NonNullable<ReturnType<typeof correspondenceView>>;
  }>;
  changeCorrespondence(input: CorrespondenceWrite, signal: AbortSignal): Promise<z.output<typeof correspondenceReceipt>>;
  ownsRelationships(target: ActionTarget): boolean;
  ownsAreaStandard(target: ActionTarget): boolean;
  saveAreaStandard(input: z.output<typeof areaStandardInput>, signal: AbortSignal): Promise<z.output<typeof standardSaveResult>>;
  referenceData(signal: AbortSignal): Promise<NonNullable<State['references']>>;
  readEnumeratedRelationships(target: ActionTarget, signal: AbortSignal): Promise<{ person: string; name: string; role: string }[] | undefined>;
  readRelationships(target: ActionTarget, signal: AbortSignal): Promise<{
    state: 'ready'; version: string; peopleFolder: string; relationships: { person: string; name: string; role: string }[];
  }>;
  changeRelationships(input: z.output<typeof relationshipUpdate>, signal: AbortSignal): Promise<
    { outcome: 'unchanged' } |
    { outcome: 'not_saved'; reason: 'unavailable' | 'changed' | 'invalid_section' | 'person_missing' } |
    { outcome: 'saved_locally_pending_sync' | 'uncertain'; operationId: string }
  >;
  read(target: ActionTarget, signal: AbortSignal): Promise<ActionView>;
  readEnumeratedActions(target: ActionTarget, signal: AbortSignal): Promise<ActionView | null>;
  next(signal: AbortSignal): Promise<{ text: string | null }>;
  change(id: string, target: ActionTarget, input: DirectInput, signal: AbortSignal, inspectResult?: (priorStatus: string | undefined) => void): Promise<ChangeOutcome>;
  completionVersion(target: ActionTarget): string;
  boundArea(path: string, properties: Record<string, unknown>, notes: ReadonlySet<string>): string | undefined;
  resolve(target: ActionTarget, signal: AbortSignal): Promise<{ id: string; title: string; stableId: string } | undefined>;
  saveState(id: string): { state: Request['state']; saveId: string | null } | undefined;
  ownerId(target: ActionTarget): string;
  actionId(requestId: string): string | undefined;
  commitState(requestId: string): 'committed' | 'not_found';
  status(): { generation: string; source: string; projectId: string; areaId: string; path: string;
    observation: number; active: boolean; pending: boolean; hold: HoldReason | null };
  sync(signal: AbortSignal): Promise<'ready' | HoldReason>;
  rename(signal: AbortSignal): Promise<boolean>;
}

export function actionCohort(bb: BbPluginApi, selected: () => Promise<CohortScope>, manifest: string | undefined,
  legacyPending: (scope: string, vault: string) => boolean): ActionCohort | undefined {
  const db = bb.storage.database();
  if (manifest === undefined) {
    // A restart without the reviewed manifest cannot reactivate a legacy writer.
    if (hasCohort(db)) throw new Error('GTD disposable cohort manifest is required for this database.');
    return;
  }
  if (manifest.length > 16000) throw new Error('Invalid GTD disposable cohort manifest.');
  let parsed: CohortManifest;
  try { parsed = cohortManifest.parse(JSON.parse(manifest)); }
  catch { throw new Error('Invalid GTD disposable cohort manifest.'); }

  const vault = cohortVault(bb.sdk, parsed, selected);
  const { project, generation } = parsed;
  const persistence = cohortStore(db, parsed);
  const { find, projectState, transaction } = persistence;
  const scope = digest(parsed);
  const app = actionApplication(persistence.actions, randomUUID);
  const inspect = (projectPath: string, signal: AbortSignal, kind?: ActionTarget['kind']) =>
    vault.inspect(projectPath, signal, kind, !!projectState().references);

  let active = Promise.resolve<unknown>(undefined);
  let closing = false;
  const holds = new Map<ActionTarget['kind'], HoldReason>();
  const currentHold = () => holds.get('project') ?? holds.get('area');
  const referenceHeld = () => [...holds.values()].some(reason => reason === 'binding' || reason === 'scope');
  function serialize<T>(run: () => Promise<T>) {
    const task = active.then(() => {
      if (closing) throw new GtdError('cancelled');
      return run();
    });
    active = task.catch(() => {});
    return task;
  }
  const hold = (error: unknown, kind: ActionTarget['kind'] = 'project') => {
    const reason = error instanceof CohortHold ? error.reason : 'unavailable';
    if (holds.get(kind) !== reason) bb.log.warn(`GTD cohort_sync held ${kind} ${reason}`);
    holds.set(kind, reason);
    return reason;
  };
  function makeOwner(kind: ActionTarget['kind']) {
    const binding = kind === 'project' ? parsed.project : parsed.area;
    const owner = { kind, id: binding.id };
    const ledger = persistence.owner(kind, binding.id);
    const { get, put } = ledger;
    const current = () => app.queries.list(owner);
    const bound = (): BoundAction[] => current().map(({ id, title, status, contexts }) => ({ id, title, status, contexts }));
    const version = () => digest(kind === 'area' ? [generation, owner.id, current()] : [generation, current()]);
    const view = () => ({ text: actionSection(current(), vault.contextNames), hash: version() });
    const directId = (id: string) => `direct:${generation}:${id}`;
    const observe = transaction((state: State, evidence: Awaited<ReturnType<typeof inspect>>) => {
      if (evidence.hash === state.heldHash) throw new CohortHold('observation');
      const references = kind === 'project' && parsed.people && digest(state.references?.revisions ?? null) !== digest(evidence.references.revisions)
        ? evidence.references : undefined;
      if (!state.heldHash && evidence.hash === state.baseline?.hash) {
        if (references) {
          persistence.recordReferenceChange(state.references, references);
          put({ ...state, references });
        }
        return true;
      }
      if (!state.baseline && binding.hash !== evidence.hash) throw new CohortHold('binding');
      const observation = state.observation + 1;
      const result = app.commands.execute({ kind: 'reconcile', owner, requestId: `observation:${generation}:${kind === 'area' ? 'area:' : ''}${observation}`,
        actions: evidence.actions, baseline: state.baseline?.actions });
      const accepted = result.status === 'committed' || result.status === 'unchanged';
      if (accepted && !result.baseline) throw new Error('Missing observation binding.');
      if (accepted && references) persistence.recordReferenceChange(state.references, references);
      put({ ...state, observation, heldHash: accepted ? undefined : evidence.hash,
        ...(accepted && references && { references }),
        ...(accepted && evidence.ownedInventory && { inventory: evidence.ownedInventory }),
        ...(accepted && evidence.correspondence && { correspondence: evidence.correspondence }),
        ...(accepted && evidence.roleTable !== undefined && {
          roleTable: evidence.roleTable, roles: vault.readRoleTable(evidence.roleTable).roles,
        }),
        baseline: accepted ? { hash: evidence.hash, actions: result.baseline! } : state.baseline });
      return accepted;
    });

    const settle = transaction((state: State, baseline: Baseline, saved: boolean) => {
      const request = ledger.pending();
      if (request) ledger.settle(actionEffectOutcome(JSON.parse(request.effect), baseline.actions, saved));
      put({ ...state, attempt: undefined, baseline });
    });
    const settleAttempt = transaction((state: State, attempt: Attempt, savedHash?: string) => {
      if (!attempt.heading && !attempt.correspondence) {
        if (savedHash) settle(state, { hash: savedHash, actions: attempt.actions }, true);
        else put({ ...state, attempt: undefined });
        return;
      }
      ledger.settle(savedHash ? 'applied' : 'needs_attention');
      const roleTable = attempt.heading === relationshipsHeading && savedHash ? attempt.text : state.roleTable;
      put({ ...state, attempt: undefined,
        ...(attempt.heading === relationshipsHeading && { roleTable, roles: vault.readRoleTable(roleTable!).roles }),
        ...(attempt.correspondence && !savedHash && { correspondence: attempt.correspondence.before }),
        baseline: savedHash ? { hash: savedHash, actions: attempt.actions } : state.baseline });
    });
    async function confirmAttempt(state: State, signal: AbortSignal, recover = false) {
      const attempt = state.attempt!;
      let receipt = await vault.receipt(state.path, attempt.operationId, signal, kind);
      if (recover && receipt.receipt === null) {
        const observed = await inspect(projectState().path, signal, kind);
        if (observed.hash !== attempt.expectedHash) throw new CohortHold('receipt');
        await dispatchSave(state, signal, true);
        receipt = await vault.receipt(state.path, attempt.operationId, signal, kind);
      }
      const outcome = checkedSaveOutcome(attempt.expectedHash, receipt);
      if (outcome.state === 'refused') {
        settleAttempt(state, attempt);
        return;
      }
      if (outcome.state !== 'saved') throw new CohortHold('receipt');
      await vault.identity(signal);
      settleAttempt(state, attempt, outcome.hash);
    }

    async function confirmMove(state: State, signal: AbortSignal, recover = false) {
      const move = state.move!;
      let receipt = await vault.moveReceipt(move.operationId, signal);
      if (recover && receipt === null) {
        const source = await inspect(project.path, signal);
        if (source.hash !== move.expectedHash || source.hasCompanion || source.destinationOccupied) throw new CohortHold('move');
        try { await vault.move(move.operationId, move.expectedHash, signal, true); }
        catch { throw new CohortHold('move'); }
        receipt = await vault.moveReceipt(move.operationId, signal);
      }
      if (!receipt || receipt.operationId !== move.operationId || receipt.vaultId !== parsed.vaultId ||
          receipt.path !== project.path || receipt.destination !== project.renameTo ||
          receipt.localExpectedHash !== move.expectedHash) throw new CohortHold('move');
      if (receipt.outcome === 'not_moved') { put({ ...state, move: undefined }); return false; }
      if (receipt.outcome !== 'moved_locally_pending_sync') throw new CohortHold('move');
      const checked = await inspect(project.renameTo, signal);
      if (checked.hash !== move.expectedHash) throw new CohortHold('move');
      put({ ...state, path: project.renameTo, move: undefined,
        ...(checked.ownedInventory && { inventory: checked.ownedInventory }) });
      return true;
    }

    async function dispatchSave(state: State, signal: AbortSignal, replay = false) {
      const attempt = state.attempt!;
      const saving = attempt.correspondence
        ? vault.saveCorrespondence(attempt.correspondence.input, signal, replay)
        : vault.save(state.path, attempt, signal, replay);
      const result = await saving.catch(error => {
        if (replay) throw new CohortHold('receipt');
        throw error;
      });
      if (result.operationId !== attempt.operationId) throw new CohortHold('receipt');
      if (result.outcome === 'not_saved') {
        settleAttempt(state, attempt);
        throw new CohortHold(result.reason === 'changed' ? 'observation' : 'receipt');
      }
    }

    async function sync(signal: AbortSignal) {
      const before = get();
      if (before.move || before.attempt) await vault.identity(signal);
      if (before.move) await confirmMove(before, signal, true);
      if (get().attempt) await confirmAttempt(get(), signal, true);
      const observed = await inspect(projectState().path, signal, kind);
      if (!observe(get(), observed)) throw new CohortHold('observation');
      const state = get();
      const baseline = state.baseline!;
      const actions = bound();
      if (!hasActionProjection(actions, baseline.actions)) {
        settle(state, baseline, false);
        return;
      }
      const text = actionSection(actions, vault.contextNames, { text: observed.text, baseline: baseline.actions });
      await vault.identity(signal);
      signal.throwIfAborted();
      const attempt = { operationId: noteOperationId(), expectedHash: baseline.hash, text, actions };
      transaction(() => {
        put({ ...state, attempt });
        ledger.recordAttempt(attempt.operationId);
      })();
      await dispatchSave(get(), signal);
      await confirmAttempt(get(), signal);
      if (get().baseline?.hash === observed.hash) throw new CohortHold('receipt');
    }
    async function trySync(signal: AbortSignal) {
      try { await sync(signal); holds.delete(kind); return 'ready' as const; }
      catch (error) { return hold(error, kind); }
    }

    const commit = transaction((id: string, fingerprint: string, command: Direct) => {
      const result = app.commands.execute(command);
      if (result.status === 'rejected' || result.status === 'unresolved' || !result.actionId) return result;
      const action = current().find(row => row.id === result.actionId);
      if (command.kind !== 'delete') {
        // Refuse an action the restricted Markdown adapter cannot project.
        actionSection(current(), vault.contextNames);
      }
      const values = command.kind === 'delete' ? null : command.kind === 'add' ? {
        title: action!.title, status: action!.status, contexts: action!.contexts,
      } : Object.fromEntries(Object.keys(command.patch).map(key => [key, action![key as keyof ActionValues]]));
      // The checked sync immediately before admission established the no-write state.
      ledger.submit(id, fingerprint, result.status === 'unchanged' ? 'unchanged' : 'pending',
        result.actionId, { actionId: result.actionId, values });
      return result;
    });

    function translate(id: string, input: DirectInput): Direct | 'changed' | 'missing_action' {
      const base = { owner, requestId: directId(id) };
      const actions = current();
      if ('version' in input && input.version !== undefined && input.version !== version()) return 'changed';
      if (input.operation === 'undoCompletion' && input.sectionVersion !== digestSection(view().text)) return 'changed';
      if (input.operation === 'add') {
        const values = splitActionContexts(withActionContexts(input.text, '', input.contexts));
        return { ...base, kind: 'add', title: values.body, contexts: values.names };
      }
      const matched = input.operation === 'editById' ? input.actionId
        : input.operation === 'editByText' ? actions.find(action =>
          withActionContexts(action.title, '', [...action.contexts]) === input.text)?.id
        : actions[input.line - 1]?.id;
      if (!matched) return 'missing_action';
      const target = { ...base, actionId: matched };
      if (input.operation === 'delete') return { ...target, kind: 'delete' };
      if (input.operation === 'undoCompletion') return { ...target, kind: 'edit', patch: { status: input.previousStatus ?? 'todo' } };
      if (input.operation !== 'edit') return { ...target, kind: 'edit', patch: { status: input.status } };
      const row = actions[input.line - 1];
      const change = input.text !== undefined || input.contexts !== undefined
        ? splitActionContexts(withActionContexts(input.text ?? row.title,
          withActionContexts(row.title, '', [...row.contexts]), input.contexts)) : undefined;
      const status = input.status ?? (input.complete === undefined ? undefined : input.complete ? 'done' : 'todo');
      return { ...target, kind: 'edit', patch: { ...(change && { title: change.body, contexts: change.names }), ...(status && { status }) } };
    }
    const digestSection = (text: string) => createHash('sha256').update(text.replace(/\r\n?/g, '\n')).digest('hex');

    const change = async (id: string, input: DirectInput, signal: AbortSignal, inspectResult?: (priorStatus: string | undefined) => void) => {
      const fingerprint = digest(input);
      const prior = find(id);
      if (prior) {
        if (prior.owner_kind !== kind || prior.digest !== fingerprint) return 'changed' as const;
        if (prior.state === 'pending') await trySync(signal);
        return find(id)!.state;
      }
      // Pull ahead of a new command so old views cannot target the wrong action.
      const readiness = await trySync(signal);
      if (readiness !== 'ready' || ledger.pending()) return 'unavailable' as const;
      const command = translate(id, input);
      if (typeof command === 'string') return command;
      const contexts = command.kind === 'add' ? command.contexts : command.kind === 'edit' ? command.patch.contexts : undefined;
      if (contexts?.some(name => !vault.contextNames.has(name))) return 'invalid_section' as const;
      const previous = command.kind === 'edit' ? current().find(row => row.id === command.actionId)?.status : undefined;
      let result;
      try { result = commit(id, fingerprint, command); }
      catch (error) {
        if (error instanceof CohortHold && error.reason === 'section') return 'invalid_section' as const;
        throw error;
      }
      if (result.status === 'rejected' || result.status === 'unresolved') return 'invalid_section' as const;
      if (result.status === 'unchanged') return 'unchanged' as const;
      inspectResult?.(previous);
      await trySync(signal);
      return find(id)!.state;
    };
    const rename = async (signal: AbortSignal) => {
      const state = get();
      try {
        if (state.move) { await vault.identity(signal); return await confirmMove(state, signal, true); }
        if (state.path === project.renameTo) return true;
        await sync(signal);
        const observed = await inspect(state.path, signal);
        if (observed.hasCompanion || observed.destinationOccupied || observed.hash !== get().baseline?.hash) throw new CohortHold('move');
        signal.throwIfAborted();
        const move = { operationId: noteOperationId(), expectedHash: observed.hash };
        put({ ...get(), move });
        await vault.move(move.operationId, move.expectedHash, signal);
        return await confirmMove(get(), signal);
      } catch (error) { hold(error, kind); return false; }
    };
    const next = async (signal: AbortSignal) => {
      await vault.identity(signal);
      if (!isActive()) throw new CohortHold('binding');
      const action = app.queries.next(owner)[0];
      return { text: action ? withActionContexts(action.title, '', [...action.contexts]) : null };
    };
    function correspondenceSnapshot() {
      const state = get();
      const correspondence = state.correspondence && correspondenceView(state.correspondence.rows);
      if (!isActive() || !correspondence || !state.baseline) throw new CohortHold('binding');
      return { hash: state.baseline.hash, correspondence };
    }
    async function publishAttempt(id: string, fingerprint: string, effect: unknown, state: State,
      attempt: Attempt, signal: AbortSignal) {
      await vault.identity(signal);
      signal.throwIfAborted();
      transaction(() => {
        ledger.submit(id, fingerprint, 'pending', null, effect);
        ledger.recordAttempt(attempt.operationId);
        put({ ...state, attempt });
      }).immediate();
      try {
        await dispatchSave(get(), signal);
        await confirmAttempt(get(), signal);
      } catch (error) { hold(error, kind); }
      return find(id)!;
    }
    const changeCorrespondence: ActionCohort['changeCorrespondence'] = async (input, signal) => {
      const { operationId, ...command } = input;
      const id = 'correspondence:' + operationId;
      // expectedHash is a precondition for new admissions. The same command
      // can be retried after its delivery changes the current note version.
      const { expectedHash, ...intent } = command;
      const fingerprint = digest(intent);
      const prior = find(id);
      const savedResult = () => {
        const row = find(id)!;
        return { operationId, outcome: row.state === 'applied' ? 'saved_locally_pending_sync' as const :
          row.state === 'needs_attention' ? 'not_saved' as const : 'uncertain' as const };
      };
      if (prior) {
        if (prior.digest !== fingerprint) return { operationId, outcome: 'not_saved', reason: 'changed' };
        if (prior.state === 'pending') await trySync(signal);
        return savedResult();
      }
      if (await trySync(signal) !== 'ready') return { operationId, outcome: 'not_saved' };
      const state = get();
      if (!state.correspondence || state.baseline?.hash !== expectedHash)
        return { operationId, outcome: 'not_saved', reason: 'changed' };
      const before = state.correspondence;
      const snoozed = new Map(before.rows.filter(row => row.status === 'snoozed').map(row => [row.url, row]));
      const rows = changeSavedConversations([
        ...before.rows.filter(row => row.status !== 'snoozed'), ...before.snoozedOrder.map(url => snoozed.get(url)!),
      ], intent);
      if (!rows || !correspondenceView(rows)) return { operationId, outcome: 'not_saved', reason: 'invalid_section' };
      const affected = new Set('urls' in intent ? intent.urls : [intent.url]);
      const legacyUrls = before.legacyUrls.filter(url => !affected.has(url));
      const inLegacy = new Set(legacyUrls);
      const ordered = [...rows.filter(row => !inLegacy.has(row.url)), ...rows.filter(row => inLegacy.has(row.url))];
      const snoozedOrder = ordered.filter(row => row.status === 'snoozed').map(row => row.url);
      const attempt: Attempt = { operationId, expectedHash, actions: state.baseline.actions, text: '',
        correspondence: { input: { ...input, id: state.path }, before } };
      await publishAttempt(id, fingerprint, { before: before.rows, after: ordered },
        { ...state, correspondence: { rows: ordered, legacyUrls, snoozedOrder } }, attempt, signal);
      return savedResult();
    };
    function rolesView() {
      const state = get();
      const text = state.attempt?.heading === relationshipsHeading ? state.attempt.text : state.roleTable;
      if (!isActive() || !state.roles || text === undefined) throw new CohortHold('binding');
      const { table } = vault.readRoleTable(text);
      const roles = new Map(state.roles.map(row => [row.personId, row.role]));
      return { state: 'ready' as const, version: digest([generation, owner.id, state.roles, text]), peopleFolder: vault.peopleFolder,
        relationships: table.rows.map(({ person, name }) => ({ person, name, role: roles.get(vault.peopleByPath.get(person)!)! })) };
    }
    const changeRelationships: ActionCohort['changeRelationships'] = async (input, signal) => {
      const id = 'roles:' + input.operationId;
      const fingerprint = digest(input);
      const prior = find(id);
      if (prior) {
        if (prior.digest !== fingerprint || prior.owner_kind !== kind) return { outcome: 'not_saved', reason: 'changed' };
        if (prior.state === 'pending') await trySync(signal);
        return roleSaveResult(id);
      }
      if (await trySync(signal) !== 'ready') return { outcome: 'not_saved', reason: 'unavailable' };
      if (rolesView().version !== input.version) return { outcome: 'not_saved', reason: 'changed' };
      if (input.changes.some(change => !vault.peopleByPath.has(change.person)))
        return { outcome: 'not_saved', reason: 'person_missing' };
      const state = get();
      const baseline = state.baseline!;
      const roles = changeRoles(state.roles!, input.changes.map(change => ({ ...change, personId: vault.peopleByPath.get(change.person)! })));
      if (!roles) {
        ledger.submit(id, fingerprint, 'unchanged', null, { roles: [] });
        return { outcome: 'unchanged' };
      }
      const { table } = vault.readRoleTable(state.roleTable!);
      const text = editRelationships(table, input.changes);
      if (!text || text.length > 16000 || digest(vault.readRoleTable(text).roles) !== digest(roles))
        return { outcome: 'not_saved', reason: 'invalid_section' };
      const attempt: Attempt = { operationId: noteOperationId(), expectedHash: baseline.hash, text,
        actions: baseline.actions, heading: relationshipsHeading };
      await publishAttempt(id, fingerprint, { before: state.roles, after: roles }, { ...state, roles }, attempt, signal);
      return roleSaveResult(id);
    };
    function roleSaveResult(id: string): Awaited<ReturnType<ActionCohort['changeRelationships']>> {
      const saved = find(id)!;
      if (saved.state === 'unchanged') return { outcome: 'unchanged' };
      if (saved.state === 'needs_attention') return { outcome: 'not_saved', reason: 'changed' };
      return { operationId: saved.save_id!, outcome: saved.state === 'applied' ? 'saved_locally_pending_sync' : 'uncertain' };
    }
    const saveAreaStandard: ActionCohort['saveAreaStandard'] = async (input, signal) => {
      const { operationId, expectedHash, text } = input;
      const id = 'standard:' + operationId;
      const fingerprint = digest(input);
      let result = find(id);
      if (result) {
        if (result.digest !== fingerprint || result.owner_kind !== kind)
          return { operationId, outcome: 'not_saved', reason: 'changed' };
        if (result.state === 'pending') {
          await trySync(signal);
          result = find(id)!;
        }
      } else {
        if (await trySync(signal) !== 'ready') return { operationId, outcome: 'not_saved' };
        const state = get();
        if (state.baseline?.hash !== expectedHash) return { operationId, outcome: 'not_saved', reason: 'changed' };
        const attempt: Attempt = { operationId, expectedHash, text, actions: state.baseline.actions, heading: 'Standard' };
        result = await publishAttempt(id, fingerprint, { heading: 'Standard' }, state, attempt, signal);
      }
      return { operationId, outcome: result.state === 'applied' ? 'saved_locally_pending_sync' :
        result.state === 'needs_attention' ? 'not_saved' : 'uncertain' };
    };
    return { id: owner.id, get, view, observe, trySync, change, rename, next, rolesView, changeRelationships,
      correspondenceSnapshot, changeCorrespondence, saveAreaStandard,
      completionVersion: () => digestSection(view().text),
      async read(signal: AbortSignal) {
        await vault.identity(signal);
        if (!isActive()) throw new CohortHold('binding');
        return view();
      },
    };
  }
  const projectOwner = makeOwner('project');
  const areaOwner = parsed.areaActions ? makeOwner('area') : undefined;
  const ownerFor = (target: ActionTarget) => target.kind === 'area' ? areaOwner! : projectOwner;
  const isActive = () => !!projectState().baseline && (!areaOwner || !!areaOwner.get().baseline);

  async function activate(signal: AbortSignal) {
    if (!areaOwner || isActive()) return 'ready';
    try {
      if (legacyPending(scope, parsed.vaultId)) throw new CohortHold('legacy_pending');
      const path = projectState().path;
      const project = await inspect(path, signal);
      const area = await inspect(path, signal, 'area');
      if (project.hash !== area.projectHash || project.areaHash !== area.hash ||
          digest(project.references.revisions) !== digest(area.references.revisions)) throw new CohortHold('observation');
      if (legacyPending(scope, parsed.vaultId)) throw new CohortHold('legacy_pending');
      signal.throwIfAborted();
      transaction(() => {
        if (!projectOwner.observe(projectOwner.get(), project) || !areaOwner.observe(areaOwner.get(), area))
          throw new CohortHold('observation');
      }).immediate();
      return 'ready';
    } catch (error) { return hold(error); }
  }

  async function syncAll(signal: AbortSignal) {
    const activeBefore = isActive();
    const activation = await activate(signal);
    if (activation !== 'ready') return activation;
    if (areaOwner && !activeBefore) { holds.clear(); return 'ready'; }
    const project = await projectOwner.trySync(signal);
    const area = await areaOwner?.trySync(signal);
    return project !== 'ready' ? project : area ?? 'ready';
  }

  function actionRoute(target: ActionTarget) {
    if (!vault.protectsReference(target)) return 'legacy';
    if (target.kind === 'area') return parsed.areaActions ? 'cohort' : 'legacy';
    return target.id === project.renameTo && projectState().path !== project.renameTo ? 'reserved' : 'cohort';
  }
  const stop = new AbortController();
  bb.onDispose(async () => { closing = true; stop.abort(); await active; });
  bb.background.schedule('sync-disposable-action-cohort', '* * * * *', () =>
    serialize(() => syncAll(AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]))).then(() => {}));

  return {
    manifest: parsed, guardedSdk: vault.guardedSdk, matchesSelection: vault.matchesSelection,
    protectsReference: vault.protectsReference, actionRoute, scope,
    async readInventory(signal) {
      await vault.identity(signal);
      const state = projectState();
      const data = state.inventory;
      if (!isActive() || !data || state.move) throw new CohortHold('binding');
      const warnings = currentHold() ? ['source_partial' as const] : [];
      const coverage = { complete: !warnings.length, warnings };
      return {
        projects: { source: data.projectSource, ...coverage, projects: [{
          id: state.path, title: data.project.title, status: data.project.status,
          ...(data.project.areaIds.includes(data.area.id) && { areaId: parsed.area.path }),
        }] },
        areas: { source: data.areaSource, ...coverage, areas: [{ id: parsed.area.path, title: data.area.title }] },
      };
    },
    ownsCorrespondence: target => !!parsed.correspondence && target.kind === 'project' && actionRoute(target) === 'cohort',
    async verifyCorrespondenceNote(path, hash, signal) {
      const before = projectState();
      if (before.path !== path || before.move) throw new CohortHold('binding');
      await vault.verifyProjectRevision(path, hash, signal);
      const after = projectState();
      if (after.path !== path || after.move) throw new CohortHold('binding');
    },
    async readCorrespondence(signal, settled) {
      if (settled) return serialize(async () => {
        if (await activate(signal) !== 'ready' || await projectOwner.trySync(signal) !== 'ready')
          throw new CohortHold('receipt');
        return projectOwner.correspondenceSnapshot();
      });
      await vault.identity(signal);
      return projectOwner.correspondenceSnapshot();
    },
    changeCorrespondence: (input, signal) => serialize(async () => {
      if (await activate(signal) !== 'ready') return { operationId: input.operationId, outcome: 'not_saved' };
      return projectOwner.changeCorrespondence(input, signal);
    }),
    ownsRelationships: target => !!parsed.people && actionRoute(target) === 'cohort',
    ownsAreaStandard: target => target.kind === 'area' && actionRoute(target) === 'cohort',
    saveAreaStandard: (input, signal) => serialize(async () => {
      if (!areaOwner || await activate(signal) !== 'ready') return { operationId: input.operationId, outcome: 'not_saved' };
      return areaOwner.saveAreaStandard(input, signal);
    }),
    async referenceData(signal) {
      await vault.identity(signal);
      const data = projectState().references;
      if (!isActive() || !data || referenceHeld()) throw new CohortHold('binding');
      return data;
    },
    async readEnumeratedRelationships(target, signal) {
      if (!parsed.people || !vault.protectsReference(target)) return undefined;
      const selected = ownerFor(target);
      if (selected.get().path !== target.id || selected.get().move) throw new CohortHold('binding');
      if (parsed.ownedInventory) await vault.identity(signal);
      else await inspect(projectState().path, signal, target.kind);
      if (selected.get().path !== target.id || selected.get().move) throw new CohortHold('binding');
      return selected.rolesView().relationships;
    },
    async readRelationships(target, signal) {
      await vault.identity(signal);
      if (referenceHeld()) throw new CohortHold('binding');
      return ownerFor(target).rolesView();
    },
    changeRelationships: (input, signal) => serialize(async () => {
      if (await activate(signal) !== 'ready') return { outcome: 'not_saved', reason: 'unavailable' };
      return ownerFor(input).changeRelationships(input, signal);
    }),
    read: (target, signal) => ownerFor(target).read(signal),
    change: (id, target, input, signal, inspectResult) => serialize(async () => {
      if (await activate(signal) !== 'ready') return 'unavailable';
      return ownerFor(target).change(id, input, signal, inspectResult);
    }),
    async readEnumeratedActions(target, signal) {
      // Inventory rows name physical occupants. An old alias can only be
      // used as a reference to the cohort and cannot identify a new row.
      const selected = ownerFor(target);
      const state = selected.get();
      if (state.path !== target.id || state.move) return null;
      if (parsed.ownedInventory) await vault.identity(signal);
      else await inspect(projectState().path, signal, target.kind);
      if (selected.get().path !== state.path || selected.get().move) return null;
      if (!isActive()) throw new CohortHold('binding');
      return selected.view();
    },
    completionVersion: target => ownerFor(target).completionVersion(),
    boundArea(path: string, properties: Record<string, unknown>, notes: ReadonlySet<string>) {
      const state = projectState();
      if (state.baseline && state.path === path && properties.id === project.id && properties.area === parsed.area.id &&
          notes.has(parsed.area.path)) return parsed.area.path;
    },
    async resolve(target: ActionTarget, signal: AbortSignal) {
      if (!vault.protectsReference(target)) return undefined;
      if (actionRoute(target) === 'reserved') throw new CohortHold('binding');
      await vault.identity(signal);
      const state = projectState();
      if (!state.baseline || state.move) throw new CohortHold('binding');
      const binding = target.kind === 'project' ? project : parsed.area;
      const path = target.kind === 'project' ? state.path : binding.path;
      return { id: path, title: posix.basename(path, '.md'), stableId: binding.id };
    },
    saveState(id: string) {
      const row = find(id);
      return row && { state: row.state, saveId: row.save_id };
    },
    ownerId: target => ownerFor(target).id,
    actionId: (requestId: string) => find(requestId)?.action_id ?? undefined,
    commitState: (requestId: string) => find(requestId)?.state ? 'committed' as const : 'not_found' as const,
    status: () => ({ generation, source: parsed.vaultId, projectId: project.id, path: projectState().path, areaId: parsed.area.id,
      observation: projectState().observation, active: isActive(), pending: persistence.pending(), hold: currentHold() ?? null }),
    sync: (signal: AbortSignal) => serialize(() => syncAll(signal)),
    rename: signal => serialize(async () => {
      if (await activate(signal) !== 'ready') return false;
      if (areaOwner?.get().attempt) return false;
      return projectOwner.rename(signal);
    }),
    next: signal => projectOwner.next(signal),
  };
}
