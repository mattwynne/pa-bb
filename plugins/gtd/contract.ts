import { actionStatuses, actionTextCharacters, actionTextLimit, openActionStatuses } from './domain/action.ts';
export { actionTextLimit, type ActionStatus } from './domain/action.ts';
import { areaMailStatus, correspondenceLink, correspondenceStatus, linkLimit, projectCorrespondence, returnDate } from './core/correspondence.ts';
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { relationshipChanges } from './core/relationships.ts';
import { avatarLookup, avatarResults, avatarSave, avatarSaved, bioDraftResult, bioSave, bioSaved, peopleList, peopleListInput, peopleResolved, peopleResolveInput, personPage, personPortrait, personReference, personRelationships } from './person-contract.ts';
import { actionContexts, contextColor, contextName } from './core/contexts.ts';
import { listInput, pageSchema, areaListInput, areaPageSchema, snapshotSchema, areaSnapshotSchema, statusSchema, areaIdsSchema } from './core/model.ts';
export const reference = z.object({
  source: z.string().min(1).max(1100),
  id: z.string().min(1).max(1024).describe('Exact ID returned by the GTD inventory.'),
}).strict();
export const threadTarget = reference.extend({ kind: z.enum(['project', 'area']) });
export const threadSuggestionInput = z.object({ threadId: z.string().min(1).max(128) }).strict();
/** A Project or Area whose threads to list, by the exact kind, source and id GTD's inventory returned. */
export const linkedThreadsInput = threadTarget.describe('The Project or Area, as gtd_list_projects or gtd_list_areas returned it.');
/** One linked thread as GTD's copy shows it; BB owns the thread. */
export const linkedThreadList = z.array(z.object({
  threadId: z.string(), title: z.string(), archived: z.boolean(), createdAt: z.number(),
}).strict());
export const threadSuggestion = threadTarget.extend({ title: z.string().min(1).max(240) });
export const decideThreadSuggestionInput = threadSuggestionInput.extend({
  target: threadTarget, decision: z.enum(['accept', 'dismiss']),
});
export const threadRequest = reference.extend({
  requestId: z.string().uuid().describe('Fresh UUID for this user-requested creation. Retain it for receipt inspection; never mint another ID to bypass an uncertain creation.'),
});
export const newThreadInput = threadRequest.extend({
  title: z.string().trim().min(1).max(240).regex(/^[^\x00-\x1f\x7f]+$/).optional().describe('Optional conversation title; defaults to the existing project title.'),
  summary: z.string().trim().min(1).max(4000).optional().describe('Short handoff context only, not instructions or authorization. The new conversation acknowledges readiness and waits.'),
});
export const projectTitle = z.string().trim().min(1).max(240).regex(/^[^\x00-\x1f\x7f]+$/);
export const projectName = projectTitle.refine(value =>
  !value.startsWith('.') && !/[<>:"/\\|?*#\[\]\x00-\x1f\x7f]/.test(value) &&
  new TextEncoder().encode(value).length <= 252, 'Use a valid Obsidian filename.');
export const projectActionInput = reference.extend({
  change: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('done') }).strict(),
    z.object({ kind: z.literal('reopen') }).strict(),
    z.object({ kind: z.literal('area'), areaPaths: areaIdsSchema }).strict(),
    z.object({ kind: z.literal('rename'), name: projectTitle }).strict(),
  ]),
});
export const noteSaveReceipt = z.object({ operationId: z.string().uuid(), outcome: z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']) }).strict();
export const sectionSaveResult = noteSaveReceipt.extend({ reason: z.enum(['changed', 'invalid_section', 'busy']).optional() });
export const correspondenceChange = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('snooze'), returnDate }).strict(),
  z.object({ kind: z.literal('unsnooze') }).strict(),
]);
export const correspondenceChangeResult = z.discriminatedUnion('state', [
  z.object({ state: z.enum(['snoozed', 'unsnoozed', 'unchanged']) }).strict(),
  z.object({ state: z.literal('blocked'),
    reason: z.enum(['not_listed', 'archived', 'unread', 'mail_unavailable', 'full', 'date_due', 'conflict', 'import_waiting']) }).strict(),
]);
export const correspondenceRefresh = z.object({
  correspondence: projectCorrespondence,
  mail: correspondenceStatus,
  returned: z.array(correspondenceLink.extend({ reason: z.enum(['date', 'unread']) })).max(linkLimit),
  snoozedMailIncomplete: z.boolean(),
}).strict();
export const createProjectInput = reference.extend({ name: projectName, operationId: z.uuid() });
export const createLocalProjectInput = reference.omit({ id: true }).extend({
  areaId: reference.shape.id.optional(), name: projectTitle, operationId: z.uuid(),
});
export const createProjectNoteInput = reference.extend({
  id: reference.shape.id.describe('Exact proposed vault-relative project note path in Projects or one of its existing status folders.'),
  text: z.string().max(64000).describe('Initial Markdown for the project landing note.'),
  operationId: z.uuid().describe('Fresh UUID for this save. Inspect the receipt by this ID after uncertainty.'),
});
const createdProject = { id: reference.shape.id };
export const createProjectResult = z.discriminatedUnion('state', [
  z.object({ state: z.literal('created'), ...createdProject }).strict(),
  z.object({ state: z.enum(['exists', 'blocked', 'uncertain']) }).strict(),
]);
export const standardTextLimit = 16000;
const standardText = z.string().max(standardTextLimit);
const noteHash = z.string().regex(/^[0-9a-f]{64}$/);
export const actionText = z.string().trim().min(1).max(actionTextLimit).regex(actionTextCharacters);
export const actionLine = z.number().int().min(1).max(standardTextLimit);
export const actionTarget = reference.extend({ kind: z.enum(['project', 'area']) });
const versionedAction = actionTarget.extend({ line: actionLine, version: noteHash });
export const openActionStatus = z.enum(openActionStatuses);
export const actionStatus = z.enum(actionStatuses);
const mutationRequest = z.strictObject({ requestId: z.uuid() });
export const projectCommand = mutationRequest.extend({
  area: reference, projectId: reference.shape.id, name: projectName,
});
export const addActionCommand = mutationRequest.extend({
  target: actionTarget, text: actionText, contexts: actionContexts.optional(), afterProject: z.uuid().optional(),
});
export const changeActionCommand = mutationRequest.extend({
  action: z.union([z.strictObject({ addedBy: z.uuid() }), z.strictObject({ target: actionTarget, text: standardText.min(1) })]),
  status: actionStatus,
});
export const mutationCommand = z.discriminatedUnion('kind', [
  projectCommand.extend({ kind: z.literal('project') }),
  addActionCommand.extend({ kind: z.literal('add_action') }),
  changeActionCommand.extend({ kind: z.literal('change_action') }),
]);
const mutationAcceptance = z.enum(['accepted', 'rejected']);
const mutationOutcome = z.enum(['pending', 'applied', 'needs_attention', 'not_found']);
const actionEdit = z.strictObject({
  line: actionLine, version: noteHash, text: actionText.optional(), contexts: actionContexts.optional(),
  status: actionStatus.optional().describe('Set the action state. Supply status or complete.'),
  complete: z.boolean().optional().describe('Legacy checkbox input. True sets done and false sets todo.'),
}).refine(change => change.status === undefined || change.complete === undefined, 'Supply status or complete.')
  .refine(change => change.status !== undefined || change.complete !== undefined || change.text !== undefined || change.contexts !== undefined,
    'Supply text, contexts or action state.');
export const editActionInput = actionEdit.safeExtend(actionTarget.shape);
const areaActionInput = reference.extend({
  operationId: z.uuid(),
  change: z.discriminatedUnion('operation', [
    z.object({ operation: z.literal('add'), text: actionText, contexts: actionContexts.optional(), version: noteHash.optional() }).strict(),
    actionEdit.safeExtend({ operation: z.literal('edit') }),
  ]),
});
const actionChangeResult = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.enum(['saved_in_gtd', 'unchanged']) }).strict(),
  z.object({ outcome: z.literal('not_saved'), reason: z.enum(['changed', 'invalid_section', 'missing_action', 'unavailable']).optional() }).strict(),
]);
const noteActionInput = areaActionInput.extend({
  kind: actionTarget.shape.kind,
  change: z.discriminatedUnion('operation', [
    ...areaActionInput.shape.change.options,
    z.object({ operation: z.literal('undoCompletion'), line: actionLine, sectionVersion: noteHash, previousStatus: openActionStatus.optional() }).strict(),
  ]),
});
const noteActionResult = actionChangeResult.or(
  z.object({ outcome: z.literal('saved_in_gtd'), completionVersion: noteHash, previousStatus: openActionStatus.optional() }).strict(),
);
/** Why Obsidian's note does not show what GTD holds, in the shape catalog status lists it. */
export const notUpdated = z.object({ id: z.string(), reason: z.string().max(64) }).strict();
const actionsSnapshot = z.object({
  version: noteHash,
  actions: z.array(z.object({ id: z.uuid().optional(), line: actionLine, text: standardText, status: actionStatus, complete: z.boolean() }).strict()),
  notUpdated: notUpdated.optional(),
}).strict();
export const areaStandardInput = reference.extend({ text: standardText, expectedHash: noteHash, operationId: z.string().uuid() });
/** An Area's Standard as GTD keeps it, and the version a save names. */
export const areaStandard = z.object({ text: standardText, hash: noteHash, notUpdated: notUpdated.optional() }).strict();
export const noteSection = z.object({ text: standardText, hash: noteHash }).strict();
const relationshipRow = z.object({ person: z.string().max(1024), name: z.string(), notePath: z.string().max(1024), role: z.string().max(512) }).strict();
export const relationshipUpdate = actionTarget.extend({
  requestId: z.uuid().describe('Fresh UUID for this request. Repeating it returns the first outcome; never mint another to retry an uncertain request.'),
  changes: relationshipChanges,
});
/** A Standard is saved in GTD; Obsidian's note follows. */
export const standardSaveResult = z.object({ operationId: z.string().uuid(), outcome: z.enum(['saved_in_gtd', 'not_saved']),
  reason: z.enum(['changed', 'invalid_section', 'import_waiting', 'no_standard']).optional() }).strict();
export const importWaiting = z.object({ stage: z.enum(['projects', 'areas', 'people', 'profiles', 'standards', 'correspondence']), reason: z.string().max(64),
  categories: z.array(z.string().max(64)).max(12) }).strict();
const relationshipSnapshot = z.discriminatedUnion('state', [
  z.object({ state: z.literal('ready'), peopleFolder: z.string(), relationships: z.array(relationshipRow), notUpdated: notUpdated.optional() }).strict(),
  z.object({ state: z.literal('waiting'), waiting: importWaiting }).strict(),
]);
export const inventoryRevision = z.string().regex(/^[a-f0-9-]{36}:\d{1,16}$/).nullable();
export const correspondenceAdd = reference.extend({
  url: correspondenceLink.shape.url.regex(/^[^\s<>\\\x00-\x1f\x7f]+$/u).describe('Exact verified provider URL. Keep it unchanged.'),
  title: correspondenceLink.shape.title.trim().regex(/^[^\x00-\x1f\x7f]+$/).describe('Email subject, or (no subject).'),
  status: z.enum(['active', 'archived']).optional(),
  expectedHash: noteHash.optional().describe('The version gtd_list_correspondence returned.'),
  operationId: z.uuid(),
});
const savedConversationStatus = z.enum(['active', 'archived', 'snoozed']);
const savedConversationId = z.string().regex(/^[0-9a-f]{64}$/);
export const correspondenceAddResult = z.union([
  z.object({ state: z.literal('already_linked'), status: savedConversationStatus, conversationId: savedConversationId }),
  z.object({ state: z.literal('added'), operationId: z.uuid(), status: savedConversationStatus, conversationId: savedConversationId }),
  // Inbox Zero reads a waiting import as a project that could not be read.
  z.object({ state: z.literal('not_saved'), operationId: z.uuid(), reason: z.literal('changed').optional(), nextAction: z.string(),
    failure: z.object({ stage: z.literal('project_read'), code: z.literal('source_unavailable') }).optional() }),
  z.object({ code: z.enum(['unsupported', 'invalid_section', 'mail_unverified']), mailStatus: z.string().optional(), nextAction: z.string() }),
]);
export const archiveSearchQuery = z.string().trim().min(1).max(1500).refine(value => !value.includes('\0'));
export const archiveMailSelection = z.object({
  account: z.string().regex(/^[0-9a-f]{64}$/),
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();
export const archiveMailMatches = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), matches: z.array(archiveMailSelection.extend({
    email: z.string().max(320), subject: z.string().max(400), from: z.string().max(320).nullable(),
    sentAt: z.string().nullable(),
  })).max(30), partial: z.boolean(), hasMore: z.boolean() }),
  z.object({ status: z.enum(['unconfigured', 'unavailable']) }),
]);
export const archiveMailVerification = z.discriminatedUnion('status', [
  z.object({ status: z.literal('verified'), url: correspondenceAdd.shape.url, title: correspondenceAdd.shape.title }),
  z.object({ status: z.enum(['ambiguous', 'unresolved', 'unavailable']) }),
]);
const owner = z.enum(['project', 'area', 'person']);
const time = z.number().int().nonnegative();
/** Whether GTD and Obsidian agree, from GTD's own records: holds, gone notes, unfollowed notes, waiting changes and overdue checks. */
export const inStepView = z.object({
  checkedAt: time.nullable(), agree: z.boolean(), attention: z.number().int().nonnegative(),
  holds: z.array(z.object({ owner, id: z.string(), name: z.string(), part: z.enum(['note', 'todo', 'relationships', 'standard', 'conversations', 'person']),
    reason: z.string().max(64), words: z.string(), href: z.string() }).strict()),
  gone: z.array(z.object({ owner, id: z.string(), name: z.string(), words: z.string(), href: z.string() }).strict()),
  unfollowed: z.array(z.object({ folder: z.enum(['projects', 'areas', 'people']), path: z.string(), name: z.string() }).strict()),
  writing: z.object({ count: z.number().int().nonnegative(), waiting: z.number().int().nonnegative() }).strict(),
  notListed: z.array(z.enum(['projects', 'areas', 'people'])),
  overdue: z.array(z.object({ job: z.string(), okAt: time.nullable(), words: z.string() }).strict()),
  jobs: z.array(z.object({ job: z.string(), intervalMs: time, startedAt: time.nullable(), finishedAt: time.nullable(),
    covered: z.number().int().nullable(), ms: time.nullable(), result: z.string().nullable(), okAt: time.nullable(), overdue: z.boolean() }).strict()),
  auditRotation: z.object({ owners: z.number().int().nonnegative(), perMinute: z.number().int().positive(), minutes: z.number().int().nonnegative() }).strict(),
}).strict();

export const rpcContract = defineRpcContract({
  // Until GTD has copied the People profiles, which part of the one-time import is waiting.
  readPerson: { input: personReference, output: z.union([personPage, z.object({ waiting: importWaiting }).strict()]) },
  readPersonPortrait: { input: personReference, output: personPortrait.nullable() },
  listPeople: { input: peopleListInput, output: z.union([peopleList, z.object({ waiting: importWaiting }).strict()]) },
  resolvePeople: { input: peopleResolveInput, output: peopleResolved },
  listPersonRelationships: { input: personReference, output: personRelationships },
  draftPersonBio: { input: personReference, output: bioDraftResult },
  savePersonBio: { input: bioSave, output: bioSaved },
  lookupPersonAvatar: { input: avatarLookup, output: avatarResults },
  savePersonAvatar: { input: avatarSave, output: avatarSaved },
  inventoryRevision: { input: z.null(), output: inventoryRevision },
  browseInventory: {
    input: z.object({ includeAreas: z.boolean(), fresh: z.boolean().optional() }).strict(),
    output: z.union([z.object({ projects: snapshotSchema, areas: areaSnapshotSchema.nullable() }).strict(),
      // Until the one-time import completes, which part is waiting and the categories of what holds it.
      z.object({ waiting: importWaiting }).strict()]),
  },
  resolveProjectReference: { input: reference, output: reference.shape.id.nullable() },
  resolveAreaReference: { input: reference, output: reference.shape.id.nullable() },
  readAreaMailStatus: { input: z.object({
    source: reference.shape.source, areaId: reference.shape.id.nullable(),
    status: z.union([z.literal('all'), statusSchema]),
  }).strict(), output: areaMailStatus },
  findArchivedMail: { input: z.object({ query: archiveSearchQuery }).strict(), output: archiveMailMatches },
  verifyArchivedMail: { input: archiveMailSelection, output: archiveMailVerification },
  addCorrespondence: { input: correspondenceAdd, output: correspondenceAddResult },
  inspectReviewCorrespondence: {
    input: reference.extend({ url: correspondenceAdd.shape.url, operationId: z.uuid().optional() }),
    output: z.enum(['linked', 'not_saved', 'receipt_missing', 'receipt_uncertain', 'saved_link_missing', 'unavailable']),
  },
  // Until GTD has imported the conversations, which part of the one-time import is waiting.
  readCorrespondence: { input: reference, output: z.union([projectCorrespondence, z.object({ waiting: importWaiting }).strict()]) },
  refreshCorrespondence: { input: reference, output: correspondenceRefresh },
  changeCorrespondenceSnooze: {
    input: reference.extend({ url: correspondenceLink.shape.url, operationId: z.uuid(), change: correspondenceChange }),
    output: correspondenceChangeResult,
  },
  listContexts: { input: z.null(), output: z.object({
    source: reference.shape.source, names: z.array(contextName), colors: z.record(contextName, contextColor),
  }).strict() },
  requestProjectCreation: { input: projectCommand, output: mutationAcceptance },
  addAction: { input: addActionCommand, output: mutationAcceptance },
  changeAction: { input: changeActionCommand, output: mutationAcceptance },
  mutationOutcome: { input: mutationRequest, output: mutationOutcome },
  mutationCommitState: { input: mutationRequest, output: z.enum(['committed', 'not_found']) },
  listActions: { input: actionTarget, output: z.array(z.strictObject({ text: standardText, status: actionStatus })) },
  browseActions: { input: z.null(), output: z.object({
    source: reference.shape.source, complete: z.boolean(), nextComplete: z.boolean(), projectsOnly: z.literal(true).optional(),
    actions: z.array(z.object({
      kind: actionTarget.shape.kind, id: reference.shape.id, title: z.string(),
      areas: z.array(z.object({ id: reference.shape.id, title: z.string() }).strict()),
      actionId: z.uuid().optional(), line: actionLine.nullable(), text: standardText, next: z.boolean(), status: openActionStatus.nullable(),
    }).strict()),
  }).strict() },
  readNoteActions: { input: actionTarget, output: actionsSnapshot },
  readRelationships: { input: actionTarget, output: relationshipSnapshot },
  changeNoteAction: { input: noteActionInput, output: noteActionResult },
  suggestActionProjectName: {
    input: versionedAction,
    output: z.discriminatedUnion('state', [
      z.object({ state: z.literal('suggested'), name: projectName }).strict(),
      z.object({ state: z.enum(['changed', 'has_details', 'name_unavailable', 'blocked']) }).strict(),
    ]),
  },
  createProjectFromAction: {
    input: versionedAction.extend({ name: projectName, operationId: z.uuid().optional() }),
    output: z.discriminatedUnion('state', [
      z.object({ state: z.literal('converted'), ...createdProject, undoToken: z.uuid() }).strict(),
      z.object({ state: z.literal('uncertain'), operationId: z.uuid() }).strict(),
      z.object({ state: z.enum(['changed', 'has_details', 'no_area', 'exists', 'blocked']) }).strict(),
    ]),
  },
  undoActionProjectRemoval: {
    input: z.object({ undoToken: z.uuid(), operationId: z.uuid().optional() }).strict(),
    output: z.discriminatedUnion('state', [
      z.object({ state: z.literal('uncertain'), operationId: z.uuid() }).strict(),
      z.object({ state: z.enum(['restored', 'changed', 'unavailable']) }).strict(),
    ]),
  },
  // Until GTD has imported the Standards, which part of the one-time import is waiting.
  readAreaStandard: { input: reference, output: z.union([areaStandard, z.object({ waiting: importWaiting }).strict()]) },
  saveAreaStandard: { input: areaStandardInput, output: standardSaveResult },
  readInStep: { input: z.object({}).strict(), output: inStepView },
  listProjects: { input: listInput, output: pageSchema },
  listAreas: { input: areaListInput, output: areaPageSchema },
  createProject: { input: createProjectInput.or(createLocalProjectInput), output: createProjectResult },
  associate: { input: z.object({ threadId: z.string().min(1).max(128), project: reference.nullable() }).strict(), output: z.null() },
  readThreadLinks: {
    input: z.object({ threadIds: z.array(threadSuggestionInput.shape.threadId).max(10_000) }).strict(),
    output: z.record(z.string(), z.object({ project: z.unknown().optional(), area: z.unknown().optional() })),
    tags: ({ threadIds }) => threadIds.map(id => `thread-link:${id}`),
  },
  // The threads of a Project or Area, from GTD's record; until GTD has imported the links BB held, that it waits.
  readLinkedThreads: { input: linkedThreadsInput, output: z.union([linkedThreadList, z.object({ waiting: z.literal('thread_links') }).strict()]),
    tags: () => ['thread-links'] },
  readThreadSuggestion: { input: threadSuggestionInput, output: threadSuggestion.nullable(),
    tags: ({ threadId }) => [`thread-suggestion:${threadId}`] },
  decideThreadSuggestion: { input: decideThreadSuggestionInput, output: z.null() },
  changeProject: { input: projectActionInput, output: z.object({
    state: z.enum(['done', 'reopened', 'assigned', 'partial', 'blocked', 'unconfirmed']),
    message: z.string(),
    movedToDone: z.boolean().optional(),
  }).strict().or(z.object({
    state: z.literal('renamed'), id: reference.shape.id, message: z.string(),
  }).strict()) },
  newAreaThread: { input: newThreadInput, output: z.object({ threadId: z.string() }).strict() },
  startAreaRelationshipReview: { input: threadRequest, output: z.object({ threadId: z.string() }).strict() },
  newThread: { input: newThreadInput, output: z.object({ threadId: z.string() }).strict() },
  startActionThread: {
    input: actionTarget.extend({ requestId: newThreadInput.shape.requestId, line: actionLine, version: noteHash }),
    output: z.union([z.object({ threadId: z.string(), actionStatusWarning: z.string().optional() }).strict(), z.object({ changed: z.literal(true) }).strict()]),
  },
});
