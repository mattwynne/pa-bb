import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { actionApplication, type ActionCommand } from '../application/actions.ts';
import type { ActionChange, ActionTarget } from '../core/actions.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { readThreadReferences } from '../core/thread-references.ts';
import { GtdError, type AreaSnapshot, type ProjectSnapshot } from '../core/model.ts';
import { noteOperationId } from '../core/operation-id.ts';
import type { ActionValues, BoundAction } from '../domain/action.ts';
import { actionEffectOutcome, checkedSaveOutcome, hasActionProjection } from '../application/action-delivery.ts';
import { changeRoles, roleChanges } from '../application/roles.ts';
import { changeSavedConversations, conversationEffectSatisfied, reconcileConversations, sameConversations,
  type ConversationCommand } from '../application/saved-conversations.ts';
import type { LinkRequest } from '../application/cohort-values.ts';
import type { Attempt, Baseline, CheckedMoveAttempt, PairedMove, Request, State } from './cohort-checkpoint.ts';
import { changeProject, observeContext, observePerson, observeProject, projectEffectSuperseded, sameAreas, type ProjectCommand, type PersonValues, type ProjectValues } from '../application/catalog.ts';
import { catalogStore, type BioDelivery, type Creation, type ProjectDelivery, type ProjectReview } from './catalog-sqlite.ts';
import { inventorySource, projectFromNote } from './obsidian.ts';
import { correspondenceView } from './owned-correspondence.ts';
import { conversationId, type CorrespondenceWrite, type LinkResult } from '../core/correspondence-tools.ts';
import { editRelationships, relationshipTable, relationshipsHeading } from '../core/relationships.ts';
import type { areaStandardInput, createProjectResult, relationshipUpdate, standardSaveResult } from '../contract.ts';
import type { z } from 'zod';
import { cohortStore, hasCohort } from './cohort-sqlite.ts';
import { actionSection, cohortManifest, cohortVault, CohortHold, digest, cohortNoteLimit, moveDestinationOccupied, pathKey, projectMoveSteps,
  type CohortScope, type CohortManifest, type CreatedBinding, type ProjectMoveEvidence } from './cohort-vault.ts';

type Direct = Exclude<ActionCommand, { kind: 'reconcile' }>;
type DirectInput = (ActionChange | (ActionTarget & { operation: 'undoCompletion'; line: number; sectionVersion: string;
  previousStatus?: 'todo' | 'in_progress' })) | { operation: 'editById'; actionId: string; status: ActionValues['status'] }
  | { operation: 'editByText'; text: string; status: ActionValues['status'] };
type ActionView = { text: string; hash: string };
type HoldReason = CohortHold['reason'] | 'unavailable';
type ChangeOutcome = Request['state'] | 'changed' | 'missing_action' | 'invalid_section' | 'unavailable';
type Surface = 'actions' | 'correspondence' | 'roles' | 'standard' | 'reference' | 'legacy-write';
type MoveProgress = {
  state: 'pending' | 'needs_attention';
  reason?: CohortHold['detail'] | HoldReason;
  nextAction?: string;
  note: StepProgress;
  folder: StepProgress;
};
type StepProgress = { path: string; destination: string; operationId?: string;
  originalOperationId?: string; state: 'confirmed' | 'refused' | 'unconfirmed' | 'not_started' };
type CatalogOutcome = { state: 'applied' | 'pending' | 'blocked'; id: string; planId?: string; moveProgress?: MoveProgress };

function sameReviewedPair(review: ProjectMoveEvidence, proof: ProjectMoveEvidence) {
  return isDeepStrictEqual(review, review.affected ? { ...proof, revision: review.revision } : proof);
}
interface ActionCohort {
  createProject(area: string, title: string, operationId: string, signal: AbortSignal): Promise<z.output<typeof createProjectResult>>;

  updateProject(id: string, edit: ProjectCommand, signal: AbortSignal, standaloneOnly?: true): Promise<CatalogOutcome>;
  prepareProject(id: string, command: ProjectCommand, expectedHash: string, signal: AbortSignal):
    Promise<{ state: 'prepared' | 'already_complete' | 'blocked'; id: string; destination?: string; planId?: string;
      next?: { tool: 'gtd_apply_project_change'; input: { planId: string } } }>;
  applyProject(planId: string, signal: AbortSignal): Promise<CatalogOutcome | undefined>;
  projectThreadReferences(signal: AbortSignal): Promise<string[]>;
  checkProject(planId: string, signal: AbortSignal, resume?: boolean): Promise<CatalogOutcome | { state: 'prepared'; id: string; planId: string } | undefined>;
  reactivate(day: string, signal: AbortSignal): Promise<void>;
  personData(path: string, signal: AbortSignal): Promise<{ values: PersonValues; hash: string }>;
  inspectBio(path: string, draftId: string, operationId: string, bio: string, signal: AbortSignal):
    Promise<Awaited<ReturnType<ActionCohort['saveBio']>> | undefined>;
  saveBio(path: string, draftId: string, expectedHash: string, operationId: string, bio: string, signal: AbortSignal):
    Promise<{ operationId: string; outcome: 'saved_locally_pending_sync' | 'not_saved' | 'uncertain' }>;

  manifest: CohortManifest;
  guardedSdk: BbPluginApi['sdk'];
  scope: string;
  matchesSelection(selection: CohortScope): boolean;
  route(target: ActionTarget, surface: Surface): 'owned' | 'fenced' | 'legacy';
  readInventory(signal: AbortSignal): Promise<{ projects: ProjectSnapshot; areas: AreaSnapshot }>;
  verifyCorrespondenceNote(target: string, path: string, hash: string, signal: AbortSignal): Promise<void>;
  readCorrespondence(target: ActionTarget, signal: AbortSignal, settled?: true): Promise<{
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
  next(target: ActionTarget, signal: AbortSignal): Promise<{ text: string | null }>;
  change(id: string, target: ActionTarget, input: DirectInput, signal: AbortSignal, inspectResult?: (priorStatus: string | undefined) => void): Promise<ChangeOutcome>;
  completionVersion(target: ActionTarget): string;
  boundArea(path: string, properties: Record<string, unknown>, notes: ReadonlySet<string>): string | undefined;
  resolve(target: ActionTarget, signal: AbortSignal, storedThreadLink?: true): Promise<{ id: string; title: string; stableId: string } | undefined>;
  request(id: string): Request | undefined;
  ownerId(target: ActionTarget): string;
  status(): { generation: string; source: string; projectId: string; areaId: string; path: string;
    observation: number; active: boolean; pending: boolean; hold: HoldReason | null };
  sync(signal: AbortSignal): Promise<'ready' | HoldReason>;
  inspectRecovery(signal: AbortSignal): Promise<RecoveryEvidence>;
  checkResumable(signal: AbortSignal): Promise<{ ready: true } | { ready: false; evidence: RecoveryEvidence }>;
  cohortEvidenceHeld(): boolean;
  rename(signal: AbortSignal): Promise<boolean>;
}

type RecoveryEvidence = { project: string; area: string; vault: string; createdProjects?: { id: string; state: string }[] };

const projectTemplate = (id: string, area: string) => `---
id: ${id}
area: ${area}
---

## TODO

## ${relationshipsHeading}

${relationshipTable}
`;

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
  mode: 'recovery' | { legacyPending: (scope: string, vault: string) => boolean }): ActionCohort | undefined {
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

  const recovering = mode === 'recovery';
  const vault = cohortVault(bb.sdk, parsed, selected, recovering);
  const { project, generation } = parsed;
  const persistence = cohortStore(db, parsed, recovering);
  const { request: find, projectState, transaction } = persistence;
  const catalog = parsed.ownedInventory ? catalogStore(db) : undefined;
  const scope = digest(parsed);
  const projectFolder = posix.join(parsed.root, parsed.projectsFolder);
  const liveCreations = () => catalog?.liveCreations() ?? [];
  const hasPendingCreation = () => liveCreations().some(row => row.state === 'pending');
  const pendingBios = () => catalog?.pendingBios() ?? [];
  const searchCreatedProject = (target: ActionTarget) =>
    target.kind === 'project' && target.source === parsed.vaultId ? catalog?.liveCreation(target.id) : undefined;
  const currentProject = () => catalog?.get('project', project.id);
  const baselineProject = (state: State) => state.baseline?.project;

  const app = actionApplication(persistence.actions, randomUUID);
  const observationRequest = (ownerPrefix: string, sequence: number) => `observation:${generation}:${ownerPrefix}${sequence}`;
  if (catalog && !currentProject() && !recovering) {
    const previous = projectState().inventory;
    if (previous) transaction(() => {
      const { id, title, status, areaIds, deferUntil } = previous.project;
      catalog.put('project', id, 'checked_checkpoint', 'checkpoint', { title, status, areaIds, deferUntil: deferUntil ?? null });
      catalog.put('area', previous.area.id, 'checked_checkpoint', 'checkpoint', { title: previous.area.title });
    }).immediate();
  }
  if (catalog && !recovering) {
    // The previous checkpoint could retain a refused proposal. A later
    // delivery or an observation confirming that same bio takes precedence.
    const checkpoint = projectState().references?.people;
    transaction(() => {
      for (const row of catalog.latestRefusedBios()) {
        const baseline = checkpoint?.[row.person];
        if (baseline && baseline.bio !== row.attempt.patch.bio) compensateBio(row);
      }
    }).immediate();
  }
  const createdBindings = () => new Map(liveCreations().map(row => [row.path, row.id]));
  const inspect = (projectPath: string, signal: AbortSignal, kind?: ActionTarget['kind'], destination?: string, created?: CreatedBinding) =>
    vault.inspect(projectPath, signal, kind, !!projectState().references, destination, createdBindings(), created);
  const checkCreatedBinding = (created: CreatedBinding, signal: AbortSignal) =>
    vault.checkCreatedBinding(projectState().path, created, createdBindings(), signal);
  const observeCreatedProject = (created: CreatedBinding, signal: AbortSignal) =>
    vault.observeCreatedProject(projectState().path, created, createdBindings(), signal);

  let active = Promise.resolve<unknown>(undefined);
  let closing = false;
  const holds = new Map<string, HoldReason>();
  const initializationHolds = new Map<string, HoldReason>();
  let pairedHold: { operationId: string; reason: NonNullable<MoveProgress['reason']> } | undefined;
  const currentHold = () => holds.get(project.id) ?? holds.get(parsed.area.id) ?? holds.values().next().value;
  const referenceHeld = () => [...holds.values()].some(reason => reason === 'binding' || reason === 'scope');
  function serialize<T>(run: () => Promise<T>) {
    const task = active.then(() => {
      if (closing) throw new GtdError('cancelled');
      return run();
    });
    active = task.catch(() => {});
    return task;
  }
  const hold = (error: unknown, kind: ActionTarget['kind'] = 'project', id = project.id, ownerHolds = holds) => {
    const reason = error instanceof CohortHold ? error.reason : 'unavailable';
    if (ownerHolds.get(id) !== reason)
      bb.log.warn(`GTD ${ownerHolds === initializationHolds ? 'cohort_owner_init' : 'cohort_sync'} held ${kind} ${reason}`);
    ownerHolds.set(id, reason);
    return reason;
  };
  function importReferences(state: State, evidence: NonNullable<State['references']>) {
    if (!catalog) {
      persistence.recordReferenceChange(state.references, evidence);
      return evidence;
    }
    const pending = new Set(pendingBios().map(row => row.person));
    const previous = state.references;
    const people = { ...evidence.people };
    const revisions = evidence.revisions.map(row => {
      const person = row.id && evidence.people?.[row.id];
      if (!person) {
        const name = posix.basename(row.path, '.md');
        const observed = observeContext({ name, color: evidence.colors[name] });
        catalog.put('context', row.id ?? name, 'observation:' + row.hash, 'obsidian', observed);
        return row;
      }
      const id = row.id!;
      const baseline = previous?.people?.[id];
      if (pending.has(id)) {
        const revision = previous?.revisions.find(revision => revision.id === id);
        if (!baseline || !revision) throw new CohortHold('receipt');
        people[id] = baseline;
        return revision;
      }
      const current = catalog.get('person', id);
      catalog.put('person', id, 'observation:' + row.hash, 'obsidian', current && baseline ? observePerson(current, baseline, person) : person);
      return row;
    });
    const directory = evidence.directory.map(row => pending.has(row.id)
      ? previous?.directory.find(person => person.id === row.id) ?? row : row);
    return { ...evidence, revisions, people, directory };
  }

  function compensateBio(row: BioDelivery) {
    const request = 'bio:' + row.operation;
    const before = catalog!.beforeLatestBioChange(row.person, request);
    const current = catalog!.get('person', row.person);
    if (before && current?.bio === row.attempt.patch.bio)
      catalog!.put('person', row.person, request + ':refused', 'gtd', { ...current, bio: before.bio });
  }

  async function settleBio(row: BioDelivery, signal: AbortSignal, recover: boolean) {
    const path = vault.pathsByPerson.get(row.person)!;
    const attempt = row.attempt;
    const getReceipt = () => vault.note(path, signal, { operationId: attempt.operationId });
    function refuseBio() {
      transaction(() => {
        compensateBio(row);
        catalog!.setBioState(row.operation, 'refused');
      }).immediate();
    }
    async function publish(replay: boolean) {
      const result = await vault.fieldSave(path, attempt.expectedHash, attempt.operationId, attempt.patch, signal, replay);
      if (result.operationId !== attempt.operationId) throw new CohortHold('receipt');
      return result.outcome;
    }
    await vault.identity(signal);
    if (!recover && await publish(false) === 'not_saved') { refuseBio(); return; }
    let receipt = await getReceipt();
    if (recover && receipt.receipt === null) {
      const checked = await vault.note(path, signal, { personBio: true });
      if (checked.properties.id !== row.person) throw new CohortHold('binding');
      if (checked.hash !== attempt.expectedHash) throw new CohortHold('receipt');
      if (await publish(true) === 'not_saved') { refuseBio(); return; }
      receipt = await getReceipt();
    }
    if (receipt.properties.id !== row.person) throw new CohortHold('binding');
    const outcome = checkedSaveOutcome(attempt.expectedHash, receipt);
    if (outcome.state === 'refused' && receipt.receiptHash === attempt.savedHash) { refuseBio(); return; }
    if (outcome.state !== 'saved' || outcome.hash !== attempt.savedHash) throw new CohortHold('receipt');
    await vault.identity(signal);
    transaction(() => {
      projectOwner.confirmBio(row.person, outcome.hash, attempt.patch.bio);
      catalog!.setBioState(row.operation, 'applied');
    }).immediate();
  }
  function makeOwner(kind: ActionTarget['kind'], created?: Creation) {
    const binding = created ?? (kind === 'project' ? parsed.project : parsed.area);
    const owner = { kind, id: binding.id };
    const ledger = persistence.owner(kind, binding.id, created && true);
    const { get, put } = ledger;
    const primaryProject = kind === 'project' && !created;
    const readObservation = (signal: AbortSignal) => inspect(projectState().path, signal, kind, undefined, created);
    const ownsRequest = (request: Request) => request.owner_kind === kind && request.owner_id === owner.id;
    const current = () => app.queries.list(owner);
    const bound = (): BoundAction[] => current().map(({ id, title, status, contexts }) => ({ id, title, status, contexts }));
    const version = () => digest(primaryProject ? [generation, current()] : [generation, owner.id, current()]);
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
      const incomingReferences = primaryProject && parsed.people && (digest(state.references?.revisions ?? null) !== digest(evidence.references.revisions) ||
        catalog && !state.references?.people)
        ? evidence.references : undefined;
      const inventory = evidence.ownedInventory;
      const observed = evidence.createdProject ?? (primaryProject && inventory ? {
        title: inventory.project.title, status: inventory.project.status, areaIds: inventory.project.areaIds,
        deferUntil: inventory.project.deferUntil ?? null,
      } : undefined);
      function importCatalog() {
        if (!catalog || !inventory) return;
        const request = 'observation:' + evidence.hash;
        if (kind === 'area') catalog.put('area', parsed.area.id, request, 'obsidian', { title: inventory.area.title });
        if (observed) {
          const current = primaryProject ? catalog.get('project', owner.id) : undefined;
          const baseline = baselineProject(state);
          catalog.put('project', owner.id, request, 'obsidian', current && baseline ? observeProject(current, baseline, observed) : observed);
        }
      }
      if (!state.heldHash && evidence.hash === state.baseline?.hash) {
        // Older disposable checkpoints lacked a proved correspondence baseline.
        if (evidence.correspondence && !state.baseline.correspondence &&
            !sameConversations(state.conversations ?? [], evidence.correspondence.rows)) throw new CohortHold('receipt');
        const references = incomingReferences && importReferences(state, incomingReferences);
        importCatalog();
        if (references || evidence.ownedInventory || evidence.correspondence && !state.baseline.correspondence)
          put({ ...state, references: references ?? state.references, inventory: undefined, observedAt: inventory?.observedAt ?? state.observedAt,
            baseline: { ...state.baseline, project: observed ?? state.baseline.project, correspondence: evidence.correspondence } });
        return true;
      }
      if (state.baseline && evidence.correspondence && !state.baseline.correspondence) throw new CohortHold('receipt');
      if (!state.baseline && binding.hash !== evidence.hash) throw new CohortHold('binding');
      const observation = state.observation + 1;
      const observationOwner = created ? owner.id + ':' : kind === 'area' ? 'area:' : '';
      const result = app.commands.execute({ kind: 'reconcile', owner, requestId: observationRequest(observationOwner, observation),
        actions: evidence.actions, baseline: state.baseline?.actions });
      const accepted = result.status === 'committed' || result.status === 'unchanged';
      if (accepted && !result.baseline) throw new Error('Missing observation binding.');
      const references = accepted && incomingReferences && importReferences(state, incomingReferences);
      if (accepted) importCatalog();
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
        ...(accepted && inventory && { inventory: undefined, observedAt: inventory.observedAt }),
        roles, conversations,
        roleTable: accepted ? evidence.roleTable : state.roleTable,
        baseline: accepted ? { hash: evidence.hash, actions: result.baseline!, project: observed, correspondence: evidence.correspondence } : state.baseline });
      return accepted;
    });

    const isAction = (row: Request) => row.action_id !== null;
    function clearRefused(state: State, attempt: Attempt) {
      transaction(() => {
        if (attempt.delivery === 'standard') ledger.settle('needs_attention');
        put({ ...state, attempt: undefined });
      })();
    }

    function checkedDeferral(attempt: Extract<Attempt, { delivery: 'project_fields' }>, effect: ProjectDelivery) {
      const { pair, after } = effect;
      if (!pair?.afterSave || attempt.expectedHash !== pair.noteHash || attempt.savedHash !== pair.afterSave.noteHash ||
          attempt.patch.deferUntil !== after.deferUntil || attempt.patch.area !== undefined) throw new CohortHold('receipt');
      return pair;
    }

    async function confirmAttempt(state: State, signal: AbortSignal, recover = false,
      verifiedReceipt?: Awaited<ReturnType<typeof vault.receipt>>) {
      const attempt = state.attempt!;
      if (recover && created) await checkCreatedBinding(created, signal);
      let receipt = verifiedReceipt ?? await vault.receipt(state.path, attempt.operationId, signal, owner.id);
      if (recover && receipt.receipt === null) {
        const observed = await readObservation(signal);
        if (observed.hash !== attempt.expectedHash) throw new CohortHold('receipt');
        if (attempt.delivery === 'project_fields') {
          const request = ledger.pending();
          if (request?.id.startsWith('catalog:')) {
            const effect = JSON.parse(request.effect) as ProjectDelivery;
            if (effect.companion) {
              const pair = checkedDeferral(attempt, effect);
              const proof = await vault.moveEvidence(state.path, projectMoveSteps(state.path, effect.destination), signal,
                { deferUntil: effect.after.deferUntil }, pair.affected ? { path: state.path, destination: effect.destination } : undefined);
              if (!sameReviewedPair(pair, proof)) throw new CohortHold('move');
            }
          }
        }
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
        receipt = await vault.receipt(state.path, attempt.operationId, signal, owner.id);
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
        case 'project_fields':
          if (attempt.savedHash !== outcome.hash) throw new CohortHold('receipt');
          baseline.project = attempt.projected;
          break;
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
        } else if (attempt.delivery !== 'project_fields') ledger.settle('applied');
        let pairedFieldSave = state.pairedFieldSave;
        if (attempt.delivery === 'project_fields' && request?.id.startsWith('catalog:')) {
          const effect = JSON.parse(request.effect) as ProjectDelivery;
          if (effect.pair?.afterSave) {
            checkedDeferral(attempt, effect);
            if (request.save_id !== attempt.operationId) throw new CohortHold('receipt');
            pairedFieldSave = attempt.operationId;
          }
        }
        put({ ...state, attempt: undefined, pairedFieldSave, baseline, roleTable, conversations });
      })();
    }

    async function inspectRecovery(signal: AbortSignal, mode: 'inspect' | 'resume') {
      const state = get();
      const request = ledger.pending();
      const attempt = state.attempt;
      if (state.move) return 'move_held';
      if (mode === 'resume' && state.heldHash) return 'observation_held';
      if (!attempt) return request ? 'unprepared_held' : 'settled';
      if (!state.baseline || !request || request.save_id !== attempt.operationId ||
          state.baseline.hash !== attempt.expectedHash ||
          !(attempt.delivery === 'actions' && isAction(request) ||
            attempt.delivery === 'links' && request.id.startsWith('correspondence:') && attempt.projection))
        return 'unsupported_attempt';
      if (created) await checkCreatedBinding(created, signal);
      const receipt = await vault.receipt(state.path, attempt.operationId, signal, owner.id);
      if (receipt.receipt === null) return 'receipt_not_found';
      if (receipt.receipt === 'uncertain') return 'receipt_uncertain_held';
      const outcome = checkedSaveOutcome(attempt.expectedHash, receipt);
      if (outcome.state === 'refused') return 'receipt_refused_held';
      if (outcome.state !== 'saved' || attempt.delivery === 'links' && attempt.projection?.hash !== outcome.hash)
        return 'receipt_mismatch_held';
      if (mode === 'resume') return 'receipt_confirmed_held';
      // The exact receipt advances the baseline to the original save. Inspect
      // current revisions separately, since the note may have changed again.
      signal.throwIfAborted();
      await confirmAttempt(state, signal, false, receipt);
      return ledger.pending() ? 'pending' : 'receipt_checked';
    }

    async function confirmMove(state: State, signal: AbortSignal, recover = false) {
      const move = state.move!;
      if (move.paired) return confirmPairedMove(state, move, signal, recover);
      const destination = move.destination ?? project.renameTo;
      const from = state.path;
      let receipt = await vault.moveReceipt(move.operationId, signal);
      if (recover && receipt === null) {
        const source = await inspect(from, signal, kind, destination);
        if (source.hash !== move.expectedHash || source.hasCompanion || source.destinationOccupied) throw new CohortHold('move');
        if (move.destination) await verifyMoveReferences(state, destination, signal);
        try { await vault.move(move.operationId, move.expectedHash, signal, true, from, destination); }
        catch { throw new CohortHold('move'); }
        receipt = await vault.moveReceipt(move.operationId, signal);
      }
      if (!receipt || receipt.operationId !== move.operationId || receipt.vaultId !== parsed.vaultId ||
          receipt.path !== from || receipt.destination !== destination ||
          receipt.localExpectedHash !== move.expectedHash) throw new CohortHold('move');
      if (receipt.outcome === 'not_moved') { put({ ...state, move: undefined }); return false; }
      if (receipt.outcome !== 'moved_locally_pending_sync') throw new CohortHold('move');
      const checked = await inspect(destination, signal);
      if (checked.paths.includes(from) || checked.folders.includes(from.slice(0, -3)) || (!move.destination && checked.hash !== move.expectedHash)) throw new CohortHold('move');
      put(movedState(state, destination, checked));
      return true;
    }

    function movedState(state: State, destination: string, checked: Awaited<ReturnType<typeof inspect>>) {
      const moved = projectFromNote(projectFolder, destination);
      if (!moved || moved === 'invalid') throw new CohortHold('move');
      const baseline = state.baseline!;
      return { ...state, path: destination, move: undefined, pairedFieldSave: undefined,
        aliases: [...new Set([...(state.aliases ?? []), state.path])],
        baseline: { ...baseline, ...(baseline.project && { project: { ...baseline.project, title: moved.title, status: moved.status } }) },
        ...(checked.ownedInventory && { observedAt: checked.ownedInventory.observedAt }) };
    }

    async function confirmPairedMove(state: State, move: PairedMove, signal: AbortSignal, recover: boolean) {
      const request = ledger.pending();
      if (!request?.id.startsWith('catalog:')) throw new CohortHold('move');
      const { destination, pair } = JSON.parse(request.effect) as ProjectDelivery;
      if (destination !== move.destination) throw new CohortHold('move');
      if (!pair) throw new CohortHold('move', 'missing_reviewed_links');
      const [note, folder] = projectMoveSteps(state.path, move.destination);
      const scope = pair.affected ? note : undefined;
      let { paired } = move;
      if (paired.folderConfirmed && (!paired.folder || !paired.noteConfirmed)) throw new CohortHold('move');
      const saveMove = () => put({ ...state, move: { ...move, paired } });
      async function evidence(path: string, steps: typeof note[]) {
        try { return await vault.moveEvidence(path, steps, signal, undefined, scope); }
        catch (error) {
          signal.throwIfAborted();
          throw new CohortHold('move', 'link_evidence_unavailable');
        }
      }

      async function deliver(step: typeof note, attempt: CheckedMoveAttempt | undefined,
        checkedRevision: () => Promise<string>, checkpoint: (attempt: CheckedMoveAttempt) => void, expectedHash?: string) {
        const outcome = attempt && await pairedReceipt(step, attempt, signal, expectedHash);
        if (outcome === 'moved_locally_pending_sync') return;
        const revision = await checkedRevision();
        const replay = !!attempt && outcome === undefined && recover;
        if (!attempt || outcome === 'not_moved') {
          signal.throwIfAborted();
          attempt = { operationId: noteOperationId(), revision,
            ...(attempt && { originalOperationId: attempt.originalOperationId ?? attempt.operationId }) };
          checkpoint(attempt);
        } else if (!replay && revision !== attempt.revision) {
          throw new CohortHold('move', 'affected_evidence_changed');
        }
        // Replay the exact prepared input. If the complete tree has changed,
        // its checked dispatch can record a refusal only after establishing
        // nonpublication. That receipt permits a fresh checked attempt.
        await verifyMoveReferences(state, move.destination, signal);
        await vault.checkedMove(step, attempt.operationId, attempt.revision, signal, replay, expectedHash);
        const delivered = await pairedReceipt(step, attempt, signal, expectedHash);
        if (delivered !== 'moved_locally_pending_sync')
          throw new CohortHold('move', delivered === 'not_moved' ? 'move_refused' : 'move_receipt_unconfirmed');
      }

      if (!paired.noteConfirmed) {
        await deliver(note, { operationId: move.operationId, revision: paired.noteRevision,
          originalOperationId: paired.originalNoteOperationId }, async () => {
          // Fresh admission just checked this snapshot and the adapter still
          // compares it at dispatch. Recovery must also reprove the effects.
          if (!recover) return paired.noteRevision;
          const proof = await evidence(note.path, [note, folder]);
          if ((!scope && proof.revision !== paired.noteRevision) || proof.noteHash !== move.expectedHash ||
              proof.noteIdentity !== paired.noteIdentity || proof.current !== paired.original ||
              proof.projected[0] !== paired.afterNote || proof.projected[1] !== paired.afterFolder)
            throw new CohortHold('move', 'affected_evidence_changed');
          return proof.revision;
        }, attempt => {
          move = { ...move, operationId: attempt.operationId };
          paired = { ...paired, noteRevision: attempt.revision, originalNoteOperationId: attempt.originalOperationId };
          saveMove();
        }, move.expectedHash);
        paired = { ...paired, noteConfirmed: true };
        saveMove();
      }
      if (!paired.folderConfirmed) {
        await deliver(folder, paired.folder, async () => {
          const proof = await evidence(note.destination, [folder]);
          if (proof.noteIdentity !== paired.noteIdentity || proof.current !== paired.afterNote ||
              proof.projected[0] !== paired.afterFolder) throw new CohortHold('move', 'affected_evidence_changed');
          return proof.revision;
        }, folder => {
          paired = { ...paired, folder };
          saveMove();
        });
        paired = { ...paired, folderConfirmed: true };
        saveMove();
      }
      const checked = await inspect(note.destination, signal);
      await verifyMoveReferences(state, move.destination, signal);
      const final = await evidence(note.destination, []);
      if (final.noteIdentity !== paired.noteIdentity || final.current !== paired.afterFolder || final.noteHash !== checked.hash)
        throw new CohortHold('move', 'affected_evidence_changed');
      signal.throwIfAborted();
      transaction(() => {
        if (ledger.pending()?.id !== request.id || !isDeepStrictEqual(get().move, { ...move, paired }))
          throw new CohortHold('move');
        const moved = movedState(state, move.destination, checked);
        put(moved);
        if (!observe(moved, checked)) throw new CohortHold('observation');
        ledger.settle('applied');
      }).immediate();
      return true;
    }

    async function dispatchSave(state: State, signal: AbortSignal, replay = false) {
      const attempt = state.attempt!;
      let expectedNoteIdentity: string | undefined;
      if (attempt.delivery === 'project_fields') {
        const request = ledger.pending();
        if (request?.id.startsWith('catalog:')) {
          const effect = JSON.parse(request.effect) as ProjectDelivery;
          if (effect.companion) expectedNoteIdentity = checkedDeferral(attempt, effect).noteIdentity;
        }
      }
      const saving = attempt.delivery === 'links'
        ? vault.saveCorrespondence(attempt.input, signal, replay)
        : attempt.delivery === 'project_fields'
          ? vault.fieldSave(state.path, attempt.expectedHash, attempt.operationId, attempt.patch, signal, replay, expectedNoteIdentity)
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
      if (before.move) {
        await confirmMove(before, signal, true);
        if (before.move.paired) return;
      }
      if (get().attempt) await confirmAttempt(get(), signal, true);
      const observed = await readObservation(signal);
      if (!observe(get(), observed)) throw new CohortHold('observation');
      const state = get();
      const baseline = state.baseline!;
      const request = ledger.pending();
      if (request?.id.startsWith('catalog:')) {
        const { before: prior, after: desired, destination, companion, pair } = JSON.parse(request.effect) as ProjectDelivery;
        const projected = baseline.project!;
        const current = currentProject()!;
        if (projectEffectSuperseded(prior, desired, current)) {
          ledger.settle('needs_attention');
          return;
        }
        // An earlier request with no paired proof may continue from an
        // existing move checkpoint, but cannot adopt a newly observed pair.
        if (companion && (!pair || destination === state.path)) throw new CohortHold('move');
        const assignmentChanged = !sameAreas(current.areaIds, projected.areaIds);
        if (assignmentChanged || current.deferUntil !== projected.deferUntil) {
          const patch = { type: 'project_fields' as const,
            ...(assignmentChanged && { area: current.areaIds[0] ?? null }),
            ...(current.deferUntil !== projected.deferUntil && { deferUntil: current.deferUntil }) };
          const operationId = noteOperationId();
          if (pair) {
            if (!pair.afterSave || assignmentChanged || patch.deferUntil !== desired.deferUntil) throw new CohortHold('move');
            const proof = await vault.moveEvidence(state.path, projectMoveSteps(state.path, destination), signal,
              { deferUntil: desired.deferUntil }, pair.affected ? { path: state.path, destination } : undefined);
            if (baseline.hash !== proof.noteHash || !sameReviewedPair(pair, proof)) throw new CohortHold('move');
          }
          const savedHash = await vault.fieldPreview(state.path, baseline.hash, operationId, patch, signal);
          if (pair && savedHash !== pair.afterSave?.noteHash) throw new CohortHold('move');
          await publish(state, { delivery: 'project_fields', operationId, expectedHash: baseline.hash,
            savedHash, patch, projected: { ...projected, areaIds: current.areaIds, deferUntil: current.deferUntil } }, signal);
        }
        if (destination !== state.path) {
          const ready = get();
          const observed = await inspect(ready.path, signal, kind, destination);
          if (!!companion !== observed.hasCompanion || observed.destinationOccupied || observed.hash !== ready.baseline?.hash ||
              !observed.folders.includes(posix.dirname(destination))) throw new CohortHold('move');
          if (!companion) await verifyMoveReferences(ready, destination, signal);
          const saveOperationId = pair?.afterSave ? ready.pairedFieldSave : undefined;
          if (pair?.afterSave && (!saveOperationId || saveOperationId !== ledger.pending()?.save_id))
            throw new CohortHold('receipt');
          const proof = companion ? await vault.moveEvidence(ready.path, projectMoveSteps(ready.path, destination), signal,
            saveOperationId ? { saveOperationId } : undefined, pair?.affected ? { path: ready.path, destination } : undefined) : undefined;
          if (proof) {
            if (!pair || observed.hash !== proof.noteHash) throw new CohortHold('move');
            const { afterSave, ...reviewed } = pair;
            if (afterSave) {
              const { savedRevision, noteHash, current, projected } = proof;
              if (!isDeepStrictEqual({ revision: savedRevision, noteHash, current, projected }, afterSave)) throw new CohortHold('move');
            } else if (!sameReviewedPair(reviewed, proof)) throw new CohortHold('move');
          }
          signal.throwIfAborted();
          const move = { operationId: noteOperationId(), expectedHash: observed.hash, destination,
            ...(proof && { paired: { original: proof.current, afterNote: proof.projected[0], afterFolder: proof.projected[1],
              noteRevision: proof.revision, noteIdentity: proof.noteIdentity } }) };
          put({ ...ready, move });
          if (!proof) await vault.move(move.operationId, move.expectedHash, signal, false, ready.path, destination);
          if (!await confirmMove(get(), signal)) throw new CohortHold('move');
          if (proof) return;
          if (!observe(get(), await inspect(destination, signal))) throw new CohortHold('observation');
        }
        ledger.settle('applied');
        return;
      }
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
      try { await sync(signal); holds.delete(owner.id); if (primaryProject) pairedHold = undefined; return 'ready' as const; }
      catch (error) {
        const reason = hold(error, kind, owner.id);
        const move = get().move;
        if (primaryProject && move?.paired)
          pairedHold = { operationId: move.operationId, reason: (error instanceof CohortHold ? error.detail : undefined) ?? reason };
        return reason;
      }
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
      if (input.operation === 'undoCompletion' && input.sectionVersion !== completionVersion()) return 'changed';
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
    const completionVersion = () => created ? digest([generation, owner.id, view().text]) : digestSection(view().text);

    const change = async (id: string, input: DirectInput, signal: AbortSignal, inspectResult?: (priorStatus: string | undefined) => void) => {
      const fingerprint = digest(input);
      const prior = find(id);
      if (prior) {
        if (!ownsRequest(prior) || prior.digest !== fingerprint) return 'changed' as const;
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
      } catch (error) { hold(error, kind, owner.id); return false; }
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
      if (!ownsRequest(prior) || prior.digest !== digest(input))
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
        if (prior.digest !== fingerprint || !ownsRequest(prior)) return { outcome: 'not_saved', reason: 'changed' };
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
        if (result.digest !== fingerprint || !ownsRequest(result))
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
        catch (error) { hold(error, kind, owner.id); }
        result = find(id)!;
      }
      return { operationId, outcome: result.state === 'applied' ? 'saved_locally_pending_sync' :
        result.state === 'needs_attention' ? 'not_saved' : 'uncertain' };
    };
    return { id: owner.id, get, view, observe, ledger,
      confirmBio(person: string, hash: string, bio: string) {
        const state = get();
        const references = state.references!;
        const people = references.people!;
        put({ ...state, references: { ...references, people: { ...people, [person]: { ...people[person], bio } },
          revisions: references.revisions.map(row => row.id === person ? { ...row, hash } : row) } });
      }, trySync, change, rename, next, rolesView, changeRelationships, inspectRecovery, readObservation,
      correspondenceSnapshot, inspectCorrespondence, changeCorrespondence, saveAreaStandard,
      completionVersion,
      async read(signal: AbortSignal) {
        await vault.identity(signal);
        if (!isActive()) throw new CohortHold('binding');
        return view();
      },
    };
  }
  const projectOwner = makeOwner('project');
  const areaOwner = parsed.areaActions ? makeOwner('area') : undefined;
  const createdOwners = new Map<string, ReturnType<typeof makeOwner>>();
  function createdOwner(row: Creation) {
    let owner = createdOwners.get(row.id);
    if (!owner) {
      owner = makeOwner('project', row);
      createdOwners.set(row.id, owner);
    }
    return owner;
  }
  const hasCreatedOwner = (row: Creation) => row.state === 'applied' && persistence.hasCreatedOwner(row.id);
  function ownerFor(target: ActionTarget) {
    const created = searchCreatedProject(target);
    if (!created) return target.kind === 'area' ? areaOwner! : projectOwner;
    if (!hasCreatedOwner(created)) throw new CohortHold('binding');
    return createdOwner(created);
  }
  const isActive = () => !!projectState().baseline && (!areaOwner || !!areaOwner.get().baseline);

  async function activate(signal: AbortSignal) {
    if (!areaOwner || isActive()) return 'ready';
    try {
      if (recovering || mode.legacyPending(scope, parsed.vaultId)) throw new CohortHold('legacy_pending');
      const path = projectState().path;
      const project = await inspect(path, signal);
      const area = await inspect(path, signal, 'area');
      if (project.hash !== area.projectHash || project.areaHash !== area.hash ||
          digest(project.references.revisions) !== digest(area.references.revisions)) throw new CohortHold('observation');
      if (recovering || mode.legacyPending(scope, parsed.vaultId)) throw new CohortHold('legacy_pending');
      signal.throwIfAborted();
      transaction(() => {
        if (!projectOwner.observe(projectOwner.get(), project) || !areaOwner.observe(areaOwner.get(), area))
          throw new CohortHold('observation');
      }).immediate();
      return 'ready';
    } catch (error) { return hold(error); }
  }

  function verifyCreationTemplate(row: Creation) {
    if (row.text !== projectTemplate(row.id, parsed.area.id) ||
        createHash('sha256').update(row.text).digest('hex') !== row.hash) throw new CohortHold('receipt');
  }

  async function settleCreation(row: Creation, signal: AbortSignal, recover: boolean) {
    verifyCreationTemplate(row);
    await vault.identity(signal);
    const readReceipt = () => vault.noteSaveReceipt(row.path, row.operation, signal);
    let receipt = recover ? await readReceipt() : null;
    if (!receipt) {
      const checked = await inspect(projectState().path, signal, 'project', row.path);
      if (checked.destinationOccupied || !checked.folders.includes(posix.dirname(row.path)) ||
          checked.paths.length >= cohortNoteLimit) throw new CohortHold('binding');
      if (await creationReferenceConflict(row.path, signal)) throw new CohortHold('binding');
      const result = await vault.create(row.path, row.operation, row.text, signal, recover);
      if (result.operationId !== row.operation) throw new CohortHold('receipt');
      if (!recover && result.outcome === 'not_saved') {
        catalog!.refuseCreation.immediate(row);
        return;
      }
      receipt = await readReceipt();
    }
    if (receipt?.previousHash !== null || receipt.hash !== row.hash) throw new CohortHold('receipt');
    if (receipt.outcome === 'not_saved') {
      catalog!.refuseCreation.immediate(row);
      return;
    }
    if (receipt.outcome !== 'saved_locally_pending_sync') throw new CohortHold('receipt');
    if (await creationReferenceConflict(row.path, signal)) throw new CohortHold('binding');
    await checkCreatedBinding(row, signal);
    const checked = await vault.note(row.path, signal);
    if (checked.properties.id !== row.id) throw new CohortHold('binding');
    await vault.identity(signal);
    signal.throwIfAborted();
    catalog!.saveCreation({ ...row, state: 'applied' });
  }

  async function initializeCreatedOwner(row: Creation, signal: AbortSignal) {
    // Both earlier and current applied rows attest to the exact creation save.
    verifyCreationTemplate(row);
    if (persistence.hasCreatedWriterEvidence(row.id) || persistence.hasUnassignedRequests())
      throw new CohortHold('receipt');
    try {
      if (await creationReferenceConflict(row.path, signal)) throw new CohortHold('binding');
      const owner = createdOwner(row);
      const checked = await owner.readObservation(signal);
      await vault.verifyProjectRevision(row.path, row.id, checked.hash, signal);
      signal.throwIfAborted();
      transaction(() => {
        const empty = app.commands.execute({ kind: 'reconcile', owner: { kind: 'project', id: row.id },
          requestId: observationRequest(row.id + ':', 0), actions: [] });
        if (empty.status !== 'unchanged' || !empty.baseline || empty.baseline.length) throw new CohortHold('observation');
        const initial: State = { path: row.path, observation: 0, roles: [], roleTable: relationshipTable, conversations: [],
          baseline: { hash: row.hash, actions: empty.baseline, correspondence: { rows: [], legacyUrls: [], snoozedOrder: [] },
            project: { title: posix.basename(row.path, '.md'), status: 'active', areaIds: [parsed.area.id], deferUntil: null } },
        };
        if (!owner.observe(initial, checked)) throw new CohortHold('observation');
      }).immediate();
      initializationHolds.delete(row.id);
    } catch (error) {
      hold(error, 'project', row.id, initializationHolds);
      const checked = await observeCreatedProject(row, signal);
      signal.throwIfAborted();
      catalog!.put('project', row.id, 'observation:' + checked.hash, 'obsidian', checked.values);
    }
    holds.delete(row.id);
  }

  async function creationReferenceConflict(path: string, signal: AbortSignal) {
    const { refs, warnings } = await readThreadReferences(bb.sdk, parsed.vaultId, signal, false);
    if (warnings.length) throw new CohortHold('binding');
    await vault.identity(signal);
    return refs.some(ref => pathKey(ref.id) === pathKey(path));
  }

  async function syncAll(signal: AbortSignal) {
    if (recovering) throw new CohortHold('scope');
    const activeBefore = isActive();
    const activation = await activate(signal);
    if (activation !== 'ready') return activation;
    if (areaOwner && !activeBefore) { holds.clear(); return 'ready'; }
    let bioHold: HoldReason | undefined;
    for (const row of pendingBios()) {
      try { await settleBio(row, signal, true); }
      catch (error) { bioHold = hold(error); }
    }
    const project = await projectOwner.trySync(signal);
    if (bioHold && project === 'ready') holds.set(parsed.project.id, bioHold);
    let auxiliaryHold = bioHold;
    for (const creation of liveCreations()) {
      try {
        if (hasCreatedOwner(creation)) {
          const synced = await createdOwner(creation).trySync(signal);
          if (synced !== 'ready') auxiliaryHold ??= synced;
        } else {
          if (creation.state === 'pending') await settleCreation(creation, signal, true);
          const row = catalog!.creation(creation.operation)!;
          if (row.state === 'applied') await initializeCreatedOwner(row, signal);
          else holds.delete(row.id);
        }
      } catch (error) {
        const reason = hold(error, 'project', creation.id);
        auxiliaryHold ??= reason;
      }
    }
    const area = await areaOwner?.trySync(signal);
    return project !== 'ready' ? project : auxiliaryHold ?? area ?? 'ready';
  }

  function route(target: ActionTarget, surface: Surface) {
    const created = searchCreatedProject(target);
    if (created) {
      return surface === 'reference' ||
        hasCreatedOwner(created) && (surface === 'actions' || surface === 'roles' || surface === 'correspondence')
        ? 'owned' : 'fenced';
    }
    const knownAlias = target.kind === 'project' && target.source === parsed.vaultId &&
      (projectState().path === target.id || projectState().aliases?.includes(target.id));
    if (!knownAlias && !vault.protectsReference(target)) {
      const cohortId = parsed.ownedInventory && target.source === parsed.vaultId && /^(project|area)-[a-f0-9-]{36}$/i.test(target.id);
      return cohortId || vault.ownsPath(target) ? 'fenced' : 'legacy';
    }
    if (target.kind === 'project' && target.id === project.renameTo && !knownAlias)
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
  async function pairedReceipt(step: ReturnType<typeof projectMoveSteps>[number], attempt: CheckedMoveAttempt,
    signal: AbortSignal, expectedHash?: string) {
    const receipt = await vault.moveReceipt(attempt.operationId, signal);
    if (!receipt) return;
    if (receipt.operationId !== attempt.operationId || receipt.vaultId !== parsed.vaultId ||
        receipt.path !== step.path || receipt.destination !== step.destination ||
        receipt.localExpectedTree !== attempt.revision || (expectedHash && receipt.localExpectedHash !== expectedHash) ||
        receipt.outcome === 'uncertain') throw new CohortHold('move', 'move_receipt_unconfirmed');
    return receipt.outcome;
  }

  async function pairedProgress(state: State, move: PairedMove, effect: ProjectDelivery, signal: AbortSignal,
    unavailable?: HoldReason): Promise<MoveProgress> {
    const [note, folder] = projectMoveSteps(state.path, move.destination);
    async function stepProgress(step: typeof note, attempt: CheckedMoveAttempt | undefined,
      confirmed?: true, hash?: string): Promise<StepProgress & { reason?: MoveProgress['reason'] }> {
      const { path, destination } = step;
      if (!attempt) return { path, destination, state: 'not_started' };
      const summary = { path, destination, operationId: attempt.operationId, originalOperationId: attempt.originalOperationId };
      try {
        const receipt = confirmed ? 'moved_locally_pending_sync' : unavailable ? undefined :
          await pairedReceipt(step, attempt, signal, hash);
        return { ...summary, state: receipt === 'moved_locally_pending_sync' ? 'confirmed' :
          receipt === 'not_moved' ? 'refused' : 'unconfirmed', ...(receipt === 'not_moved' && { reason: 'move_refused' as const }) };
      } catch {
        return { ...summary, state: 'unconfirmed', reason: 'move_receipt_unconfirmed' };
      }
    }
    const progress = await Promise.all([
      stepProgress(note, { operationId: move.operationId, revision: move.paired.noteRevision,
        originalOperationId: move.paired.originalNoteOperationId }, move.paired.noteConfirmed, move.expectedHash),
      stepProgress(folder, move.paired.folder, move.paired.folderConfirmed),
    ]);
    signal.throwIfAborted();
    const reason = !effect.pair ? 'missing_reviewed_links' : unavailable ??
      (pairedHold?.operationId === move.operationId ? pairedHold.reason : undefined) ?? progress[0].reason ?? progress[1].reason;
    const nextAction = reason === 'missing_reviewed_links'
      ? 'Inspect the recorded move receipts and the original references before repairing the pair.'
      : reason === 'move_receipt_unconfirmed' || reason === 'move_refused'
        ? 'Inspect the exact Obsidian operation receipt and check this plan again.'
        : reason === 'destination_thread_references'
          ? 'Inspect the BB thread references for the destination project.'
          : reason ? 'Inspect the source and destination files, support folder, and their references before checking this plan again.' : undefined;
    const [{ reason: _noteReason, ...noteProgress }, { reason: _folderReason, ...folderProgress }] = progress;
    return { state: reason ? 'needs_attention' : 'pending', reason, nextAction, note: noteProgress, folder: folderProgress };
  }

  async function proposeProject(id: string, command: ProjectCommand, signal: AbortSignal, standaloneOnly?: true): Promise<ProjectReview | undefined> {
    const state = projectState();
    const before = currentProject();
    if (!before || !state.baseline?.project || (id !== state.path && id !== project.id)) return;
    if (command.kind === 'assign' && command.areaIds.some(id => id !== parsed.area.id)) return;
    if (command.kind === 'rename' && command.title !== posix.basename(project.renameTo, '.md')) return;
    const after = changeProject(before, command);
    let destination = state.path;
    const observed = await inspect(state.path, signal);
    if (observed.hash !== state.baseline.hash) return;
    if (after.title !== before.title) {
      if (state.path !== project.path) return;
      destination = project.renameTo;
    }
    if (after.status !== before.status) {
      const candidates = observed.folders.filter(folder => posix.dirname(folder) === projectFolder &&
        (posix.basename(folder).toLowerCase() === after.status ||
          after.status === 'done' && posix.basename(folder).toLowerCase() === 'completed'));
      if (!candidates.length && after.status === 'active' && posix.dirname(project.path) === projectFolder)
        candidates.push(projectFolder);
      if (candidates.length !== 1) return;
      destination = posix.join(candidates[0], posix.basename(state.path));
    }
    let pair: ProjectMoveEvidence | undefined;
    if (destination !== state.path) {
      if (moveDestinationOccupied(observed.paths, observed.folders, destination) ||
          !observed.folders.includes(posix.dirname(destination)) || (observed.hasCompanion && standaloneOnly)) return;
      await verifyMoveReferences(state, destination, signal);
      if (observed.hasCompanion) {
        const deferUntil = before.deferUntil === after.deferUntil ? undefined : after.deferUntil;
        pair = await vault.moveEvidence(state.path, projectMoveSteps(state.path, destination), signal,
          deferUntil === undefined ? undefined : { deferUntil }, { path: state.path, destination });
        if (pair.noteHash !== observed.hash) return;
      }
    }
    return { id, command, hash: observed.hash, effect: { before, after, destination, ...(pair && { companion: true, pair }) }, expires: Date.now() + 7 * 86400000 };
  }

  async function verifyMoveReferences(state: State, destination: string, signal: AbortSignal) {
    const { refs, warnings } = await readThreadReferences(bb.sdk, parsed.vaultId, signal, false);
    const reviewed = destination === project.path || state.aliases?.includes(destination);
    if (warnings.length || !reviewed && refs.some(ref => pathKey(ref.id) === pathKey(destination)))
      throw new CohortHold('move', 'destination_thread_references');
    await vault.identity(signal);
  }

  async function updateProject(id: string, command: ProjectCommand, signal: AbortSignal, planId?: string, standaloneOnly?: true): Promise<CatalogOutcome> {
    const blocked = { state: 'blocked' as const, id };
    if (!catalog || !isActive()) return blocked;
    try {
      const plan = planId && catalog?.review(planId);
      const request = 'catalog:' + (planId ?? randomUUID());
      const previous = planId && find(request);
      const pending = projectOwner.ledger.pending();
      if (previous || pending?.id.startsWith('catalog:')) {
        const row = previous || pending!;
        if (row.digest !== digest([id, command]) || planId && row.id !== request) return blocked;
        const effect = JSON.parse(row.effect) as ProjectDelivery;
        if (standaloneOnly && effect.companion) return blocked;
        if (row.state === 'pending') await projectOwner.trySync(signal);
        return projectResult(row.id, effect.destination);
      }
      if (pending || areaOwner?.get().attempt || await projectOwner.trySync(signal) !== 'ready') return blocked;
      const state = projectState();
      const proposal = await proposeProject(id, command, signal, standaloneOnly);
      if (!proposal || plan && (plan.expires <= Date.now() || plan.hash !== proposal.hash || !isDeepStrictEqual(plan.effect, proposal.effect)))
        return blocked;
      const { before, after, destination } = proposal.effect;
      if (isDeepStrictEqual(before, after)) return { state: 'applied', id: state.path };
      signal.throwIfAborted();
      transaction(() => {
        catalog.put('project', project.id, request, 'gtd', after);
        projectOwner.ledger.submit(request, digest([id, command]), 'pending', null, proposal.effect);
      }).immediate();
      await projectOwner.trySync(signal);
      return projectResult(request, destination);
    } catch (error) { hold(error); return blocked; }
  }

  function projectResult(request: string, destination: string): CatalogOutcome {
    const row = find(request);
    return { id: destination, planId: request.slice('catalog:'.length),
      state: row?.state === 'applied' || row?.state === 'unchanged' ? 'applied' : row?.state === 'pending' ? 'pending' : 'blocked' };
  }

  const stop = new AbortController();
  bb.onDispose(async () => { closing = true; stop.abort(); await active; });
  if (!recovering) bb.background.schedule('sync-disposable-action-cohort', '* * * * *', () =>
    serialize(() => syncAll(AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]))).then(() => {}));

  const deliveryPending = () => persistence.pending() || pendingBios().length > 0 || hasPendingCreation();
  function cohortEvidenceHeld() {
    return deliveryPending() || persistence.hasUnassignedRequests() || [projectState(), areaOwner?.get()].some(state =>
      !!(state?.move || state?.attempt || state?.heldHash)) || liveCreations().some(row => {
      if (!hasCreatedOwner(row)) return persistence.hasCreatedWriterEvidence(row.id);
      const state = createdOwner(row).get();
      return !state.baseline || !!(state.move || state.attempt || state.heldHash);
    });
  }

  async function inspectRecovery(callerSignal: AbortSignal, mode: 'inspect' | 'resume'): Promise<RecoveryEvidence> {
    if (!recovering || !areaOwner || !isActive()) throw new CohortHold('scope');
    const signal = AbortSignal.any([callerSignal, stop.signal]);
    const check = async (surface: 'project' | 'area' | 'created_project' | 'vault', run: () => Promise<string>) => {
      try { return await run(); }
      catch (error) {
        const reason = error instanceof CohortHold ? error.reason : 'unavailable';
        bb.log.warn(`GTD cohort_recovery ${surface} ${reason}`);
        return reason;
      }
    };
    const project = await check('project', () => projectOwner.inspectRecovery(signal, mode));
    const area = await check('area', () => areaOwner.inspectRecovery(signal, mode));
    const creations = liveCreations();
    const createdProjects: NonNullable<RecoveryEvidence['createdProjects']> = [];
    for (const row of creations) {
      const state = await check('created_project', async () => {
        if (row.state === 'pending') return 'creation_pending';
        if (hasCreatedOwner(row)) return createdOwner(row).inspectRecovery(signal, mode);
        if (persistence.hasCreatedWriterEvidence(row.id) || persistence.hasUnassignedRequests()) return 'creation_evidence_held';
        verifyCreationTemplate(row);
        const checked = await observeCreatedProject(row, signal);
        return checked.hash === row.hash && isDeepStrictEqual(checked.values, catalog!.get('project', row.id))
          ? 'creation_revision_match' : 'newer_or_unconfirmed_revision';
      });
      createdProjects.push({ id: row.id, state });
    }
    const vaultState = await check('vault', async () => {
      const current = projectState();
      if (current.move || pendingBios().length || hasPendingCreation()) return 'catalog_evidence_held';
      for (const [index, row] of creations.entries()) {
        if (!hasCreatedOwner(row)) {
          const { state } = createdProjects[index];
          if (state !== 'creation_revision_match')
            return state === 'creation_evidence_held' ? 'catalog_evidence_held' : state;
          continue;
        }
        const owner = createdOwner(row);
        const checked = await owner.readObservation(signal);
        if (checked.hash !== owner.get().baseline?.hash) return 'newer_or_unconfirmed_revision';
        if (!isDeepStrictEqual(checked.references.revisions, current.references?.revisions)) return 'observation_changed';
      }
      const [projectNote, areaNote] = await Promise.all([
        inspect(current.path, signal), inspect(current.path, signal, 'area'),
      ]);
      if (projectNote.hash !== areaNote.projectHash || projectNote.areaHash !== areaNote.hash ||
          !isDeepStrictEqual(projectNote.references.revisions, areaNote.references.revisions))
        return 'observation_changed';
      if (projectNote.hash !== current.baseline?.hash || areaNote.hash !== areaOwner.get().baseline?.hash ||
          !isDeepStrictEqual(projectNote.references.revisions, current.references?.revisions))
        return 'newer_or_unconfirmed_revision';
      return 'checkpoint_revisions_match';
    });
    return { project, area, vault: vaultState, ...(createdProjects.length && { createdProjects }) };
  }

  return {
    manifest: parsed, guardedSdk: vault.guardedSdk, matchesSelection: vault.matchesSelection,
    route, scope,
    createProject: (area, title, operationId, signal) => serialize(async () => {
      if (!catalog || ![parsed.area.id, parsed.area.path].includes(area) || !isActive()) return { state: 'blocked' };
      const path = posix.join(projectFolder, title + '.md');
      let row = catalog.creation(operationId);
      if (row && row.path !== path) return { state: 'blocked' };
      try {
        if (row) {
          if (row.state === 'pending') await settleCreation(row, signal, true);
        } else {
          await vault.identity(signal);
          const reserved = [project.path, project.renameTo, projectState().path, ...(projectState().aliases ?? []),
            ...liveCreations().map(row => row.path)];
          if (reserved.some(value => pathKey(value) === pathKey(path))) return { state: 'exists' };
          if (await projectOwner.trySync(signal) !== 'ready') return { state: 'blocked' };
          const observed = await inspect(projectState().path, signal, 'project', path);
          if (observed.destinationOccupied) return { state: 'exists' };
          if (observed.paths.length >= cohortNoteLimit || !observed.folders.includes(projectFolder)) return { state: 'blocked' };
          if (await creationReferenceConflict(path, signal)) return { state: 'exists' };
          const id = 'project-' + randomUUID();
          const text = projectTemplate(id, parsed.area.id);
          row = { operation: operationId, id, path, hash: createHash('sha256').update(text).digest('hex'), text, state: 'pending' };
          const creation = row;
          signal.throwIfAborted();
          transaction(() => {
            catalog.put('project', id, 'create:' + operationId, 'gtd', { title, status: 'active', areaIds: [parsed.area.id], deferUntil: null });
            catalog.saveCreation(creation);
          }).immediate();
          await settleCreation(creation, signal, false);
        }
        const settled = catalog.creation(operationId)!;
        if (settled.state === 'applied' && !hasCreatedOwner(settled)) await initializeCreatedOwner(settled, signal);
        else if (settled.state === 'refused') holds.delete(settled.id);
      } catch (error) {
        hold(error, 'project', row?.id);
      }
      const state = catalog.creation(operationId)?.state;
      return state === 'applied' ? { state: 'created', id: path } : state === 'pending' ? { state: 'uncertain' } : { state: 'blocked' };
    }),
    updateProject: (id, edit, signal, standaloneOnly) => serialize(() => updateProject(id, edit, signal, undefined, standaloneOnly)),
    prepareProject: (id, command, expectedHash, signal) => serialize(async () => {
      const blocked = { state: 'blocked' as const, id };
      if (projectOwner.ledger.pending() || !catalog || !isActive()) return blocked;
      try {
        const plan = await proposeProject(id, command, signal);
        if (plan?.hash !== expectedHash) return blocked;
        const { before, after, destination } = plan.effect;
        if (isDeepStrictEqual(before, after)) return { state: 'already_complete', id };
        const planId = randomUUID();
        signal.throwIfAborted();
        catalog.saveReview.immediate(planId, plan, Date.now());
        return { state: 'prepared', id, destination, planId, next: { tool: 'gtd_apply_project_change', input: { planId } } };
      } catch (error) { hold(error); return blocked; }
    }),
    applyProject: (planId, signal) => serialize(async () => {
      const plan = catalog?.review(planId);
      if (plan) {
        await vault.identity(signal);
        return updateProject(plan.id, plan.command, signal, planId);
      }
    }),
    checkProject: (planId, signal, resume) => serialize(async () => {
      const request = 'catalog:' + planId;
      const row = find(request);
      if (!row) {
        const plan = catalog?.review(planId);
        if (plan) {
          await vault.identity(signal);
          return { state: plan.expires > Date.now() ? 'prepared' : 'blocked', id: plan.id, planId };
        }
        return;
      }
      const effect = JSON.parse(row.effect) as ProjectDelivery;
      try { await vault.identity(signal); }
      catch (error) {
        const state = projectState();
        if (row.state !== 'pending' || !state.move?.paired || projectOwner.ledger.pending()?.id !== request) throw error;
        signal.throwIfAborted();
        return { ...projectResult(request, effect.destination),
          moveProgress: await pairedProgress(state, state.move, effect, signal, error instanceof CohortHold ? error.reason : 'unavailable') };
      }
      if (resume && row.state === 'pending') await projectOwner.trySync(signal);
      const result = projectResult(request, effect.destination);
      const state = projectState();
      if (result.state === 'pending' && state.move?.paired && projectOwner.ledger.pending()?.id === request)
        result.moveProgress = await pairedProgress(state, state.move, effect, signal);
      return result;
    }),
    async projectThreadReferences(signal) {
      const state = projectState();
      const checked = await inspect(state.path, signal);
      const occupied = new Set(checked.paths.map(pathKey));
      const aliases = [...new Set([project.path, ...(state.aliases ?? [])])].filter(path => !occupied.has(pathKey(path)));
      return [project.id, state.path, ...aliases];
    },
    reactivate: (day, signal) => serialize(async () => {
      if (!(await selected()).automaticReactivation) return;
      const current = currentProject();
      if (current?.status === 'deferred' && current.deferUntil && current.deferUntil <= day)
        await updateProject(projectState().path, { kind: 'reactivate' }, signal, undefined, true);
    }),
    async personData(path, signal) {
      await vault.identity(signal);
      const id = vault.peopleByPath.get(path);
      const state = projectState();
      const values = id && catalog?.get('person', id);
      const revision = state.references?.revisions.find(row => row.path === path);
      if (!isActive() || referenceHeld() || !values || !revision) throw new CohortHold('binding');
      return { values, hash: revision.hash };
    },
    async inspectBio(path, draftId, operationId, bio, signal) {
      const row = catalog?.bioDelivery(operationId);
      if (!row) return;
      await vault.identity(signal);
      const prior = row.attempt;
      if (vault.peopleByPath.get(path) !== row.person || prior.draftId !== draftId || prior.patch.type !== 'bio' || prior.patch.bio !== bio)
        return { operationId, outcome: 'not_saved' };
      return { operationId, outcome: row.state === 'applied' ? 'saved_locally_pending_sync' : row.state === 'refused' ? 'not_saved' : 'uncertain' };
    },
    saveBio: (path, draftId, expectedHash, operationId, bio, signal) => serialize(async () => {
      const notSaved = { operationId, outcome: 'not_saved' as const };
      if (!catalog || !vault.peopleByPath.has(path)) return notSaved;
      const person = vault.peopleByPath.get(path)!;
      let row = catalog.bioDelivery(operationId);
      let recover = true;
      try {
        await vault.identity(signal);
        if (row) {
          const prior = row.attempt;
          if (row.person !== person || prior.draftId !== draftId || prior.expectedHash !== expectedHash || prior.patch.type !== 'bio' || prior.patch.bio !== bio)
            return notSaved;
        } else {
          if (!isActive() || pendingBios().some(row => row.person === person) || await projectOwner.trySync(signal) !== 'ready')
            return notSaved;
          const checked = projectState().references?.revisions.find(row => row.id === person);
          const current = catalog.get('person', person);
          if (!current || checked?.hash !== expectedHash) return notSaved;
          const patch = { type: 'bio' as const, bio };
          const savedHash = await vault.fieldPreview(path, expectedHash, operationId, patch, signal);
          await vault.identity(signal);
          signal.throwIfAborted();
          const state = savedHash === expectedHash ? 'applied' : 'pending';
          const attempt = { operationId, expectedHash, savedHash, patch, draftId };
          row = { operation: operationId, person, state, attempt };
          transaction(() => {
            catalog.put('person', person, 'bio:' + operationId, 'gtd', { ...current, bio });
            catalog.insertBio({ operation: operationId, person, state, attempt });
          }).immediate();
          recover = false;
        }
        if (row.state === 'pending') await settleBio(row, signal, recover);
        const state = catalog.bioDelivery(operationId)?.state;
        return { operationId, outcome: state === 'applied' ? 'saved_locally_pending_sync' : state === 'refused' ? 'not_saved' : 'uncertain' };
      } catch (error) {
        hold(error);
        return catalog.bioDelivery(operationId) ? { operationId, outcome: 'uncertain' } : notSaved;
      }
    }),
    async readInventory(signal) {
      await vault.identity(signal);
      const source = await vault.sourceStatus(signal);
      const state = projectState();
      const observedAt = state.observedAt ?? state.inventory?.observedAt;
      const values = currentProject();
      const area = catalog?.get('area', parsed.area.id);
      if (!isActive() || !observedAt || !values || !area) throw new CohortHold('binding');
      const createdProjects = liveCreations();
      const warnings = currentHold() || state.move || createdProjects.some(row => row.state === 'pending') ? ['source_partial' as const] : [];
      const coverage = { complete: !warnings.length, warnings };
      return {
        projects: { source: inventorySource(source, parsed.root, parsed.projectsFolder, observedAt), ...coverage, projects: [{
          id: state.path, title: values.title, status: values.status,
          ...(values.areaIds.includes(parsed.area.id) && { areaId: parsed.area.path }),
        }, ...createdProjects.map(row => {
          const created = catalog!.get('project', row.id)!;
          return { id: row.path, title: created.title, status: created.status,
            ...(created.areaIds.includes(parsed.area.id) && { areaId: parsed.area.path }) };
        })] },
        areas: { source: inventorySource(source, parsed.root, parsed.areasFolder, observedAt), ...coverage, areas: [{ id: parsed.area.path, title: area.title }] },
      };
    },
    async verifyCorrespondenceNote(target, path, hash, signal) {
      const ref = { source: parsed.vaultId, kind: 'project' as const, id: target };
      const created = searchCreatedProject(ref);
      const owner = ownerFor(ref);
      const before = owner.get();
      if (before.path !== path || before.move) throw new CohortHold('binding');
      if (created) await checkCreatedBinding(created, signal);
      else if (target === project.path && path !== target && (await inspect(path, signal)).sourceOccupied)
        throw new CohortHold('binding');
      await vault.verifyProjectRevision(path, owner.id, hash, signal);
      const after = owner.get();
      if (after.path !== path || after.move) throw new CohortHold('binding');
    },
    async readCorrespondence(target, signal, settled) {
      if (settled) return serialize(async () => {
        const owner = ownerFor(target);
        if (await activate(signal) !== 'ready' || await owner.trySync(signal) !== 'ready')
          throw new CohortHold('receipt');
        return owner.correspondenceSnapshot();
      });
      await vault.identity(signal);
      return ownerFor(target).correspondenceSnapshot();
    },
    inspectCorrespondence(input) {
      if (!find('correspondence:' + input.operationId)) return undefined;
      const target = { kind: 'project' as const, source: input.source, id: input.id };
      if (route(target, 'correspondence') !== 'owned')
        return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
      return ownerFor(target).inspectCorrespondence(input);
    },
    changeCorrespondence: (input, request, signal) => serialize(async () => {
      if (await activate(signal) !== 'ready') return { operationId: input.operationId, outcome: 'not_saved' };
      return ownerFor({ ...input, kind: 'project' }).changeCorrespondence(input, request, signal);
    }),
    saveAreaStandard: (input, signal) => serialize(async () => {
      if (!areaOwner || await activate(signal) !== 'ready') return { operationId: input.operationId, outcome: 'not_saved' };
      return areaOwner.saveAreaStandard(input, signal);
    }),
    async referenceData(signal) {
      await vault.identity(signal);
      const data = projectState().references;
      if (!isActive() || !data || referenceHeld()) throw new CohortHold('binding');
      if (!catalog) return { ...data, complete: !currentHold() };
      const contexts = [parsed.context, ...(parsed.additionalContexts ?? [])]
        .map(row => catalog.get('context', row.id ?? row.name)!).filter(Boolean);
      return { ...data, complete: !currentHold(), names: contexts.map(row => row.name).sort((a, b) => a.localeCompare(b)),
        colors: Object.fromEntries(contexts.flatMap(row => row.color ? [[row.name, row.color]] : [])),
        directory: data.directory.map(row => ({ ...row, properties: catalog.get('person', row.id) ?? {} })) };
    },
    async readEnumeratedRelationships(target, signal) {
      if (route(target, 'roles') === 'fenced') throw new CohortHold('binding');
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
      if (route(target, 'actions') !== 'owned') return null;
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
    async resolve(target, signal, storedThreadLink) {
      const ownership = route(target, 'reference');
      if (ownership === 'legacy') return undefined;
      if (ownership === 'fenced') throw new CohortHold('binding');
      await vault.identity(signal);
      const state = projectState();
      const created = searchCreatedProject(target);
      if (created) {
        // New associations store the stable ID. A late path-only link
        // cannot establish continuity with a newly allocated identity.
        if (created.state !== 'applied' || storedThreadLink && target.id !== created.id) throw new CohortHold('binding');
        const proof = await vault.note(created.path, signal);
        if (proof.properties.id !== created.id) throw new CohortHold('binding');
        return { id: created.path, title: catalog!.get('project', created.id)!.title, stableId: created.id };
      }
      if (!state.baseline || state.move) throw new CohortHold('binding');
      if (target.kind === 'project' && target.id !== state.path && target.id !== project.id && catalog &&
          (await inspect(state.path, signal)).paths.some(path => pathKey(path) === pathKey(target.id))) throw new CohortHold('binding');
      const binding = target.kind === 'project' ? project : parsed.area;
      const path = target.kind === 'project' ? state.path : binding.path;
      return { id: path, title: (target.kind === 'project' ? currentProject()?.title : catalog?.get('area', binding.id)?.title) ??
        posix.basename(path, '.md'), stableId: binding.id };
    },
    request: find,
    ownerId: target => ownerFor(target).id,
    status: () => ({ generation, source: parsed.vaultId, projectId: project.id, path: projectState().path, areaId: parsed.area.id,
      observation: projectState().observation, active: isActive(), pending: deliveryPending(), hold: currentHold() ?? null }),
    sync: (signal: AbortSignal) => serialize(() => syncAll(signal)),
    inspectRecovery: signal => serialize(() => inspectRecovery(signal, 'inspect')),
    checkResumable: signal => serialize(async () => {
      const evidence = await inspectRecovery(signal, 'resume');
      if (evidence.project === 'settled' && evidence.area === 'settled' &&
          evidence.createdProjects?.every(({ state }) => state === 'settled' || state === 'creation_revision_match') !== false &&
          evidence.vault === 'checkpoint_revisions_match' && !cohortEvidenceHeld()) return { ready: true };
      return { ready: false, evidence };
    }),
    cohortEvidenceHeld,
    rename: signal => serialize(async () => {
      if (await activate(signal) !== 'ready') return false;
      if (areaOwner?.get().attempt) return false;
      if (catalog) return (await updateProject(projectState().path,
        { kind: 'rename', title: posix.basename(project.renameTo, '.md') }, signal)).state === 'applied';
      return projectOwner.rename(signal);
    }),
    next: (target, signal) => ownerFor(target).next(signal),
  };
}
