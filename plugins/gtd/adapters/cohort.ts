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
import { changeRoles, roleChanges } from '../application/roles.ts';
import { changeSavedConversations, conversationEffectSatisfied, reconcileConversations, sameConversations,
  type ConversationCommand } from '../application/saved-conversations.ts';
import type { Attempt, Baseline, LinkRequest, Request, State } from '../application/cohort-values.ts';
import { inventorySource } from './obsidian.ts';
import { correspondenceView } from './owned-correspondence.ts';
import { conversationId, type CorrespondenceWrite, type LinkResult } from '../core/correspondence-tools.ts';
import { editRelationships, relationshipsHeading } from '../core/relationships.ts';
import type { areaStandardInput, relationshipUpdate, standardSaveResult } from '../contract.ts';
import type { z } from 'zod';
import { cohortStore, hasCohort } from './cohort-sqlite.ts';
import { actionSection, cohortManifest, cohortVault, CohortHold, digest, type CohortScope, type CohortManifest } from './cohort-vault.ts';

type Direct = Exclude<ActionCommand, { kind: 'reconcile' }>;
type DirectInput = (ActionChange | (ActionTarget & { operation: 'undoCompletion'; line: number; sectionVersion: string;
  previousStatus?: 'todo' | 'in_progress' })) | { operation: 'editById'; actionId: string; status: ActionValues['status'] }
  | { operation: 'editByText'; text: string; status: ActionValues['status'] };
type ActionView = { text: string; hash: string };
type HoldReason = CohortHold['reason'] | 'unavailable';
type ChangeOutcome = Request['state'] | 'changed' | 'missing_action' | 'invalid_section' | 'unavailable';
type Surface = 'actions' | 'correspondence' | 'roles' | 'standard' | 'reference' | 'legacy-write';
interface ActionCohort {
  manifest: CohortManifest;
  guardedSdk: BbPluginApi['sdk'];
  scope: string;
  matchesSelection(selection: CohortScope): boolean;
  route(target: ActionTarget, surface: Surface): 'owned' | 'fenced' | 'legacy';
  readInventory(signal: AbortSignal): Promise<{ projects: ProjectSnapshot; areas: AreaSnapshot }>;
  verifyCorrespondenceNote(target: string, path: string, hash: string, signal: AbortSignal): Promise<void>;
  readCorrespondence(signal: AbortSignal, settled?: true): Promise<{
    hash: string; version: string; correspondence: NonNullable<ReturnType<typeof correspondenceView>>;
  }>;
  inspectCorrespondence(input: LinkRequest): LinkResult | undefined;
  changeCorrespondence(input: CorrespondenceWrite, request: LinkRequest | undefined, signal: AbortSignal): Promise<LinkResult>;
  saveAreaStandard(input: z.output<typeof areaStandardInput>, signal: AbortSignal): Promise<z.output<typeof standardSaveResult>>;
  referenceData(signal: AbortSignal): Promise<NonNullable<State['references']> & { complete: boolean }>;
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
  request(id: string): Request | undefined;
  ownerId(target: ActionTarget): string;
  status(): { generation: string; source: string; projectId: string; areaId: string; path: string;
    observation: number; active: boolean; pending: boolean; hold: HoldReason | null };
  sync(signal: AbortSignal): Promise<'ready' | HoldReason>;
  rename(signal: AbortSignal): Promise<boolean>;
}

function matchesLinkIntent(request: LinkRequest, command: ConversationCommand) {
  if (request.kind === 'add')
    return command.kind === 'add' && command.url === request.url && command.title === request.title && command.status === request.status;
  if (request.kind === 'archive')
    return command.kind === 'archive' && conversationId(command.url) === request.conversationId;
  if (!('urls' in command) || command.urls.length !== 1 || conversationId(command.urls[0]) !== request.conversationId)
    return false;
  if (request.kind === 'unsnooze') return command.kind === 'unsnooze';
  return (command.kind === 'snooze' || command.kind === 'reschedule') && command.returnDate === request.returnDate;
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
  const { request: find, projectState, transaction } = persistence;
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
    const rolesAt = (table: string | undefined) => table === undefined ? [] : vault.readRoleTable(table).roles;
    function rolesSatisfied(request: Request, rows: ReturnType<typeof rolesAt>) {
      const { before, after } = JSON.parse(request.effect) as { before: ReturnType<typeof rolesAt>; after: ReturnType<typeof rolesAt> };
      const actual = new Map(rows.map(row => [row.personId, row.role]));
      return roleChanges(before, after).every(change => actual.get(change.personId) ===
        (change.operation === 'set' ? change.role : undefined));
    }
    const observe = transaction((state: State, evidence: Awaited<ReturnType<typeof inspect>>) => {
      if (evidence.hash === state.heldHash) throw new CohortHold('observation');
      const references = kind === 'project' && parsed.people && digest(state.references?.revisions ?? null) !== digest(evidence.references.revisions)
        ? evidence.references : undefined;
      if (!state.heldHash && evidence.hash === state.baseline?.hash) {
        // Older disposable checkpoints lacked a proved correspondence baseline.
        if (evidence.correspondence && !state.baseline.correspondence &&
            !sameConversations(state.conversations ?? [], evidence.correspondence.rows)) throw new CohortHold('receipt');
        if (references) persistence.recordReferenceChange(state.references, references);
        if (references || evidence.ownedInventory || evidence.correspondence && !state.baseline.correspondence)
          put({ ...state, references: references ?? state.references, inventory: evidence.ownedInventory ?? state.inventory,
            baseline: { ...state.baseline, correspondence: evidence.correspondence } });
        return true;
      }
      if (state.baseline && evidence.correspondence && !state.baseline.correspondence) throw new CohortHold('receipt');
      if (!state.baseline && binding.hash !== evidence.hash) throw new CohortHold('binding');
      const observation = state.observation + 1;
      const result = app.commands.execute({ kind: 'reconcile', owner, requestId: `observation:${generation}:${kind === 'area' ? 'area:' : ''}${observation}`,
        actions: evidence.actions, baseline: state.baseline?.actions });
      const accepted = result.status === 'committed' || result.status === 'unchanged';
      if (accepted && !result.baseline) throw new Error('Missing observation binding.');
      if (accepted && references) persistence.recordReferenceChange(state.references, references);
      const previousRoles = rolesAt(state.roleTable);
      const roles = accepted && evidence.roleTable !== undefined
        ? changeRoles(state.roles ?? [], roleChanges(previousRoles, rolesAt(evidence.roleTable))) ?? state.roles ?? []
        : state.roles;
      const conversations = accepted && evidence.correspondence
        ? reconcileConversations(state.conversations ?? [], state.baseline?.correspondence?.rows ?? [], evidence.correspondence.rows)
        : state.conversations;
      const observationId = 'observation:' + observation;
      if (roles && digest(roles) !== digest(state.roles ?? null)) ledger.journal(observationId, 'roles', state.roles, roles);
      if (conversations && digest(conversations) !== digest(state.conversations ?? null))
        ledger.journal(observationId, 'links', state.conversations, conversations);
      put({ ...state, observation, heldHash: accepted ? undefined : evidence.hash,
        ...(accepted && references && { references }),
        ...(accepted && evidence.ownedInventory && { inventory: evidence.ownedInventory }),
        roles, conversations,
        roleTable: accepted ? evidence.roleTable : state.roleTable,
        baseline: accepted ? { hash: evidence.hash, actions: result.baseline!, correspondence: evidence.correspondence } : state.baseline });
      return accepted;
    });

    const isAction = (row: Request) => row.action_id !== null;
    function clearRefused(state: State, attempt: Attempt) {
      transaction(() => {
        if (attempt.delivery === 'standard') ledger.settle('needs_attention');
        put({ ...state, attempt: undefined });
      })();
    }

    async function confirmAttempt(state: State, signal: AbortSignal, recover = false) {
      const attempt = state.attempt!;
      let receipt = await vault.receipt(state.path, attempt.operationId, signal, kind);
      if (recover && receipt.receipt === null) {
        const observed = await inspect(projectState().path, signal, kind);
        if (observed.hash !== attempt.expectedHash) throw new CohortHold('receipt');
        if (attempt.delivery === 'links' && !attempt.projection) {
          // Earlier attempts did not retain a preview. Exact pre-save bytes
          // let the provider prepare the original operation now.
          const projection = await vault.previewCorrespondence(attempt.input, signal);
          if (!state.conversations || !sameConversations(state.conversations, projection.sections.rows))
            throw new CohortHold('receipt');
          attempt.projection = projection;
          put(state);
        }
        await dispatchSave(state, signal, true);
        receipt = await vault.receipt(state.path, attempt.operationId, signal, kind);
      }
      const outcome = checkedSaveOutcome(attempt.expectedHash, receipt);
      if (outcome.state === 'refused') {
        clearRefused(state, attempt);
        throw new CohortHold('receipt');
      }
      if (outcome.state !== 'saved') throw new CohortHold('receipt');
      const baseline: Baseline = { ...state.baseline!, hash: outcome.hash };
      let roleTable = state.roleTable;
      let conversations = state.conversations;
      switch (attempt.delivery) {
        case 'actions': baseline.actions = attempt.actions; break;
        case 'roles': roleTable = attempt.text; break;
        case 'standard': break;
        case 'links': {
          const projected = attempt.projection;
          if (projected && projected.hash !== outcome.hash) throw new CohortHold('receipt');
          const saved = projected?.sections ?? await vault.readSavedCorrespondence(state.path, outcome.hash, signal);
          if (!conversations || !sameConversations(conversations, saved.rows)) throw new CohortHold('receipt');
          baseline.correspondence = saved;
          conversations = saved.rows;
          break;
        }
      }
      await vault.identity(signal);
      transaction(() => {
        const request = ledger.pending();
        if (attempt.delivery === 'actions') {
          if (request && isAction(request)) ledger.settle(actionEffectOutcome(JSON.parse(request.effect), baseline.actions, true));
        } else if (request && attempt.delivery === 'roles') {
          ledger.settle(rolesSatisfied(request, rolesAt(roleTable)) ? 'applied' : 'needs_attention');
        } else ledger.settle('applied');
        put({ ...state, attempt: undefined, baseline, roleTable, conversations });
      })();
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
      const saving = attempt.delivery === 'links'
        ? vault.saveCorrespondence(attempt.input, signal, replay)
        : vault.save(state.path, { ...attempt, heading: attempt.delivery === 'roles' ? relationshipsHeading :
          attempt.delivery === 'standard' ? 'Standard' : 'TODO' }, signal, replay);
      const result = await saving.catch(error => {
        if (replay) throw new CohortHold('receipt');
        throw error;
      });
      if (result.operationId !== attempt.operationId) throw new CohortHold('receipt');
      if (result.outcome === 'not_saved') {
        // A missing receipt is not negative evidence during replay. The
        // provider's recovery gate may have declined an expired operation.
        if (!replay) clearRefused(state, attempt);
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
      const request = ledger.pending();
      if (request?.id.startsWith('roles:')) {
        const changes = roleChanges(rolesAt(state.roleTable), state.roles!);
        if (!changes.length) {
          ledger.settle(rolesSatisfied(request, rolesAt(state.roleTable)) ? 'unchanged' : 'needs_attention');
        } else {
          const text = renderRoles(state, changes);
          await publish(state, { delivery: 'roles', operationId: noteOperationId(), expectedHash: baseline.hash, text }, signal);
        }
        return;
      }
      if (request?.id.startsWith('correspondence:')) {
        const { command, operationId } = JSON.parse(request.effect) as { command?: ConversationCommand; operationId?: string };
        if (!command || !operationId || !state.conversations || !baseline.correspondence) throw new CohortHold('receipt');
        if (sameConversations(state.conversations, baseline.correspondence.rows)) {
          ledger.settle(conversationEffectSatisfied(command, baseline.correspondence.rows) ? 'unchanged' : 'needs_attention');
          return;
        }
        if (!conversationEffectSatisfied(command, state.conversations)) throw new CohortHold('observation');
        const saveId = request.save_id ? noteOperationId() : operationId;
        const input = { ...command, source: parsed.vaultId, id: state.path, expectedHash: baseline.hash, operationId: saveId };
        const projection = await vault.previewCorrespondence(input, signal);
        if (!sameConversations(state.conversations, projection.sections.rows)) throw new CohortHold('observation');
        await publish(state, { delivery: 'links', operationId: saveId, expectedHash: baseline.hash, input, projection }, signal);
        return;
      }
      if (request?.id.startsWith('standard:')) {
        const { text, expectedHash, operationId } = JSON.parse(request.effect);
        if (expectedHash !== baseline.hash) ledger.settle('needs_attention');
        else await publish(state, { delivery: 'standard', text, expectedHash, operationId }, signal);
        return;
      }
      const actions = bound();
      if (!hasActionProjection(actions, baseline.actions)) {
        if (request && isAction(request)) ledger.settle(actionEffectOutcome(JSON.parse(request.effect), baseline.actions, false));
        return;
      }
      const text = actionSection(actions, vault.contextNames, { text: observed.text, baseline: baseline.actions });
      await publish(state, { delivery: 'actions', operationId: noteOperationId(), expectedHash: baseline.hash, text, actions }, signal);
    }

    async function publish(state: State, attempt: Attempt, signal: AbortSignal) {
      await vault.identity(signal);
      signal.throwIfAborted();
      transaction(() => {
        put({ ...state, attempt });
        ledger.recordAttempt(attempt.operationId);
      }).immediate();
      await dispatchSave(get(), signal);
      await confirmAttempt(get(), signal);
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
      const correspondence = state.conversations && correspondenceView(state.conversations);
      if (!isActive() || !correspondence || !state.baseline) throw new CohortHold('binding');
      return { hash: state.baseline.hash, version: digest([generation, owner.id, state.conversations]), correspondence };
    }
    const commitOwned = transaction((id: string, fingerprint: string, surface: 'roles' | 'links',
      before: unknown, after: unknown, effect: unknown, state: State) => {
      ledger.submit(id, fingerprint, 'pending', null, effect);
      ledger.journal(id, surface, before, after);
      put(state);
    });
    const linkResult = (operationId: string, row: Request): LinkResult => ({
      operationId, outcome: row.state === 'applied' ? 'saved_locally_pending_sync' : row.state === 'unchanged' ? 'unchanged' :
        row.state === 'needs_attention' ? 'not_saved' : 'uncertain',
    });
    const inspectCorrespondence = (input: LinkRequest) => {
      const prior = find('correspondence:' + input.operationId);
      if (!prior) return;
      if (prior.owner_kind !== kind || prior.digest !== digest(input))
        return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' } as const;
      return linkResult(input.operationId, prior);
    };
    const changeCorrespondence: ActionCohort['changeCorrespondence'] = async (input, request, signal) => {
      const { operationId, source, id: target, expectedHash, ...command } = input;
      const id = 'correspondence:' + operationId;
      if (request) {
        const sameTarget = request.source === source && request.id === target && request.operationId === operationId;
        if (!sameTarget || !matchesLinkIntent(request, command))
          return { operationId, outcome: 'not_saved', reason: 'changed' };
        const prior = inspectCorrespondence(request);
        if (prior) return prior;
      } else if (find(id)) {
        return { operationId, outcome: 'not_saved', reason: 'changed' };
      }
      if (await trySync(signal) !== 'ready' || ledger.pending()) return { operationId, outcome: 'not_saved' };
      const state = get();
      if (!state.conversations || state.baseline?.hash !== expectedHash)
        return { operationId, outcome: 'not_saved', reason: 'changed' };
      const before = state.conversations;
      const changed = changeSavedConversations(before, command);
      if (!changed || !correspondenceView(changed)) return { operationId, outcome: 'not_saved', reason: 'invalid_section' };
      if (target === project.path && state.path !== target && (await inspect(state.path, signal)).sourceOccupied)
        return { operationId, outcome: 'not_saved', reason: 'changed' };
      const affected = new Set('urls' in command ? command.urls : [command.url]);
      const legacy = new Set(state.baseline.correspondence?.legacyUrls.filter(url => !affected.has(url)));
      const rows = [...changed.filter(row => !legacy.has(row.url)), ...changed.filter(row => legacy.has(row.url))];
      signal.throwIfAborted();
      commitOwned(id, digest(request ?? { source, target, operationId, command }), 'links', before, rows,
        { before, after: rows, command, operationId, request }, { ...state, conversations: rows });
      await trySync(signal);
      return linkResult(operationId, find(id)!);
    };
    function renderRoles(state: State, changes: ReturnType<typeof roleChanges>) {
      const { table } = vault.readRoleTable(state.roleTable!);
      if (!changes.length) return state.roleTable!;
      const text = editRelationships(table, changes.map(change => ({
        ...change, person: vault.pathsByPerson.get(change.personId)!,
      })));
      if (!text || text.length > 16000 || roleChanges(vault.readRoleTable(text).roles, state.roles!).length)
        throw new CohortHold('section');
      return text;
    }
    function rolesView() {
      const state = get();
      if (!isActive() || !state.roles || state.roleTable === undefined) throw new CohortHold('binding');
      const text = renderRoles(state, roleChanges(rolesAt(state.roleTable), state.roles));
      const { table } = vault.readRoleTable(text);
      return { state: 'ready' as const, version: digest([generation, owner.id, state.roles, text]), peopleFolder: vault.peopleFolder,
        relationships: table.rows.map(({ person, name, role }) => ({ person, name, role })) };
    }
    const changeRelationships: ActionCohort['changeRelationships'] = async (input, signal) => {
      const id = 'roles:' + input.operationId;
      const fingerprint = digest(input);
      const prior = find(id);
      if (prior) {
        if (prior.digest !== fingerprint || prior.owner_kind !== kind) return { outcome: 'not_saved', reason: 'changed' };
        if (prior.state === 'pending') await trySync(signal);
        return roleSaveResult(find(id)!);
      }
      if (await trySync(signal) !== 'ready' || ledger.pending()) return { outcome: 'not_saved', reason: 'unavailable' };
      if (rolesView().version !== input.version) return { outcome: 'not_saved', reason: 'changed' };
      if (input.changes.some(change => !vault.peopleByPath.has(change.person)))
        return { outcome: 'not_saved', reason: 'person_missing' };
      const state = get();
      const roles = changeRoles(state.roles!, input.changes.map(change => ({ ...change, personId: vault.peopleByPath.get(change.person)! })));
      if (!roles || !roleChanges(state.roles!, roles).length) {
        ledger.submit(id, fingerprint, 'unchanged', null, { roles: [] });
        return { outcome: 'unchanged' };
      }
      try { renderRoles({ ...state, roles }, roleChanges(rolesAt(state.roleTable), roles)); }
      catch (error) {
        if (error instanceof CohortHold) return { outcome: 'not_saved', reason: 'invalid_section' };
        throw error;
      }
      signal.throwIfAborted();
      commitOwned(id, fingerprint, 'roles', state.roles, roles, { before: state.roles, after: roles }, { ...state, roles });
      await trySync(signal);
      return roleSaveResult(find(id)!);
    };
    function roleSaveResult(saved: Request): Awaited<ReturnType<ActionCohort['changeRelationships']>> {
      if (saved.state === 'unchanged') return { outcome: 'unchanged' };
      if (saved.state === 'needs_attention') return { outcome: 'not_saved', reason: 'changed' };
      return { operationId: saved.save_id ?? saved.id.slice('roles:'.length),
        outcome: saved.state === 'applied' ? 'saved_locally_pending_sync' : 'uncertain' };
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
        signal.throwIfAborted();
        ledger.submit(id, fingerprint, 'pending', null, { text, expectedHash, operationId });
        try { await publish(state, { operationId, expectedHash, text, delivery: 'standard' }, signal); }
        catch (error) { hold(error, kind); }
        result = find(id)!;
      }
      return { operationId, outcome: result.state === 'applied' ? 'saved_locally_pending_sync' :
        result.state === 'needs_attention' ? 'not_saved' : 'uncertain' };
    };
    return { id: owner.id, get, view, observe, trySync, change, rename, next, rolesView, changeRelationships,
      correspondenceSnapshot, inspectCorrespondence, changeCorrespondence, saveAreaStandard,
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

  function route(target: ActionTarget, surface: Surface) {
    if (!vault.protectsReference(target)) return 'legacy';
    if (target.kind === 'project' && target.id === project.renameTo && projectState().path !== project.renameTo)
      return 'fenced';
    const hasOwner = target.kind === 'project' || !!areaOwner;
    switch (surface) {
      case 'reference': return 'owned';
      case 'actions': return hasOwner ? 'owned' : 'legacy';
      case 'roles': return hasOwner && parsed.people ? 'owned' : 'fenced';
      case 'correspondence': return target.kind === 'project' && parsed.correspondence ? 'owned' : 'fenced';
      case 'standard': return target.kind === 'area' && areaOwner ? 'owned' : 'fenced';
      case 'legacy-write': return 'fenced';
    }
  }
  const stop = new AbortController();
  bb.onDispose(async () => { closing = true; stop.abort(); await active; });
  bb.background.schedule('sync-disposable-action-cohort', '* * * * *', () =>
    serialize(() => syncAll(AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]))).then(() => {}));

  return {
    manifest: parsed, guardedSdk: vault.guardedSdk, matchesSelection: vault.matchesSelection,
    route, scope,
    async readInventory(signal) {
      await vault.identity(signal);
      const source = await vault.sourceStatus(signal);
      const state = projectState();
      const data = state.inventory;
      if (!isActive() || !data || state.move) throw new CohortHold('binding');
      const warnings = currentHold() ? ['source_partial' as const] : [];
      const coverage = { complete: !warnings.length, warnings };
      return {
        projects: { source: inventorySource(source, parsed.root, parsed.projectsFolder, data.observedAt), ...coverage, projects: [{
          id: state.path, title: data.project.title, status: data.project.status,
          ...(data.project.areaIds.includes(data.area.id) && { areaId: parsed.area.path }),
        }] },
        areas: { source: inventorySource(source, parsed.root, parsed.areasFolder, data.observedAt), ...coverage, areas: [{ id: parsed.area.path, title: data.area.title }] },
      };
    },
    async verifyCorrespondenceNote(target, path, hash, signal) {
      const before = projectState();
      if (before.path !== path || before.move) throw new CohortHold('binding');
      if (target === project.path && path !== target && (await inspect(path, signal)).sourceOccupied)
        throw new CohortHold('binding');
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
    inspectCorrespondence: projectOwner.inspectCorrespondence,
    changeCorrespondence: (input, request, signal) => serialize(async () => {
      if (await activate(signal) !== 'ready') return { operationId: input.operationId, outcome: 'not_saved' };
      return projectOwner.changeCorrespondence(input, request, signal);
    }),
    saveAreaStandard: (input, signal) => serialize(async () => {
      if (!areaOwner || await activate(signal) !== 'ready') return { operationId: input.operationId, outcome: 'not_saved' };
      return areaOwner.saveAreaStandard(input, signal);
    }),
    async referenceData(signal) {
      await vault.identity(signal);
      const data = projectState().references;
      if (!isActive() || !data || referenceHeld()) throw new CohortHold('binding');
      return { ...data, complete: !currentHold() };
    },
    async readEnumeratedRelationships(target, signal) {
      if (route(target, 'roles') !== 'owned') return undefined;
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
      const ownership = route(target, 'reference');
      if (ownership === 'legacy') return undefined;
      if (ownership === 'fenced') throw new CohortHold('binding');
      await vault.identity(signal);
      const state = projectState();
      if (!state.baseline || state.move) throw new CohortHold('binding');
      const binding = target.kind === 'project' ? project : parsed.area;
      const path = target.kind === 'project' ? state.path : binding.path;
      return { id: path, title: posix.basename(path, '.md'), stableId: binding.id };
    },
    request: find,
    ownerId: target => ownerFor(target).id,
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
