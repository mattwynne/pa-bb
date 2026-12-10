import { createHash, randomUUID } from 'node:crypto';
import { Installation } from './installation.ts';

/**
 * The owner's rule: everything GTD shows and every change it owns works with Obsidian refusing every call.
 *
 * - `shows` reads GTD only.
 * - `changes` changes GTD in one transaction and calls no source before it commits.
 * - `source` needs another source by design, named with the reason.
 *
 * Every RPC method, agent tool and mention provider GTD registers is in this table, and the offline scenarios read it.
 * Entries whose source is not Obsidian also run offline: they may call their own source, never the vault.
 */
type Source = 'obsidian' | 'mail' | 'msgvault' | 'bb' | 'model';
type Fixture = { source: string; project: string; area: string; person: string; line: number; version: string; areaVersion: string;
  url: string; standard: string; earlier: Record<string, any> };
type Entry = { group: 'shows' | 'changes'; input: (fx: Fixture) => unknown }
  | { group: 'source'; source: Source; reason: string; input: (fx: Fixture) => unknown };
const shows = (input: Entry['input']): Entry => ({ group: 'shows', input });
const changes = (input: Entry['input']): Entry => ({ group: 'changes', input });
const needs = (source: Source, reason: string, input: Entry['input']): Entry => ({ group: 'source', source, reason, input });

const project = (fx: Fixture) => ({ source: fx.source, id: fx.project });
const area = (fx: Fixture) => ({ source: fx.source, id: fx.area });
const person = (fx: Fixture) => ({ source: fx.source, id: fx.person });
const action = (fx: Fixture) => ({ kind: 'project', ...project(fx), line: fx.line, version: fx.version });
const thread = 'thread-offline';
const mail = (id: string) => `https://app.fastmail.com/mail/Inbox/T-${id}`;
const conversation = (fx: Fixture, id = 'quote') => ({ ...project(fx), conversationId: createHash('sha256').update(mail(id)).digest('hex'),
  operationId: randomUUID() });
const PROFILE = 'reads the People note for its links and email, which GTD does not copy, then searches public sources';
const SAVE_PROFILE = 'saves to the People note, which owns the profile; the copy follows once Obsidian confirms (ADR 0011)';
const THREAD = 'the link lives in BB thread metadata';

export const classification: Record<string, Entry> = {
  'rpc:readFlow': shows(() => ({ dataset: 'actions', days: 30 })),
  'rpc:listFlowAreas': shows(() => ({ offset: 0 })),
  'rpc:readPerson': shows(person),
  'rpc:readPersonPortrait': shows(person),
  'rpc:listPeople': shows(() => ({ offset: 0 })),
  'rpc:resolvePeople': shows(() => ({ links: ['People/Alex Example'] })),
  'rpc:listPersonRelationships': shows(person),
  'rpc:draftPersonBio': needs('obsidian', PROFILE, person),
  'rpc:savePersonBio': needs('obsidian', SAVE_PROFILE, fx => ({ ...person(fx), draftId: randomUUID(), text: 'A bio.', operationId: randomUUID() })),
  'rpc:lookupPersonAvatar': needs('obsidian', PROFILE, person),
  'rpc:savePersonAvatar': needs('obsidian', SAVE_PROFILE, fx => ({ ...person(fx), expectedHash: '0'.repeat(64), operationId: randomUUID(),
    attachmentOperationId: randomUUID(), selection: { kind: 'candidate', candidateId: randomUUID() } })),
  'rpc:inventoryRevision': shows(() => null),
  'rpc:browseInventory': shows(() => ({ includeAreas: true })),
  'rpc:resolveProjectReference': shows(project),
  'rpc:resolveAreaReference': shows(area),
  'rpc:readAreaMailStatus': needs('mail', 'asks the mail plugins for unread counts', fx => ({ source: fx.source, areaId: fx.area, status: 'all' })),
  'rpc:findArchivedMail': needs('msgvault', 'searches the mail archive', () => ({ query: 'paint' })),
  'rpc:verifyArchivedMail': needs('msgvault', 'resolves a conversation in the mail archive', () => ({ account: 'a'.repeat(64), id: 1 })),
  'rpc:addCorrespondence': needs('mail', 'checks the conversation with the mail plugin before saving it', fx => ({ ...project(fx),
    url: 'https://app.fastmail.com/mail/Inbox/T-receipt', title: 'Receipt', operationId: randomUUID() })),
  'rpc:inspectReviewCorrespondence': shows(fx => ({ ...project(fx), url: fx.url })),
  'rpc:readCorrespondence': shows(project),
  'rpc:readCorrespondenceStatus': needs('mail', 'asks the mail plugins for unread counts', project),
  'rpc:refreshCorrespondence': needs('mail', 'asks the mail plugins for unread counts, then returns due conversations in GTD', project),
  'rpc:changeCorrespondenceSnooze': needs('mail', 'a snooze needs the mail plugin to confirm no unread messages', fx => ({ ...project(fx), url: mail('receipt'),
    operationId: randomUUID(), change: { kind: 'snooze', returnDate: '2027-01-15' } })),
  'rpc:listContexts': shows(() => null),
  'rpc:requestProjectCreation': changes(fx => ({ requestId: randomUUID(), area: area(fx), projectId: 'Projects/Offline request.md', name: 'Offline request' })),
  'rpc:addAction': changes(fx => ({ requestId: randomUUID(), target: { kind: 'project', ...project(fx) }, text: 'Queued action' })),
  'rpc:changeAction': changes(fx => ({ requestId: randomUUID(), action: { target: { kind: 'project', ...project(fx) }, text: 'Buy paint' }, status: 'in_progress' })),
  'rpc:mutationOutcome': shows(fx => ({ requestId: fx.earlier.request })),
  'rpc:mutationCommitState': shows(fx => ({ requestId: fx.earlier.request })),
  'rpc:listActions': shows(fx => ({ kind: 'project', ...project(fx) })),
  'rpc:browseActions': shows(() => null),
  'rpc:readNoteActions': shows(fx => ({ kind: 'project', ...project(fx) })),
  'rpc:readRelationships': shows(fx => ({ kind: 'area', ...area(fx) })),
  'rpc:changeNoteAction': changes(fx => ({ kind: 'project', ...project(fx), operationId: randomUUID(),
    change: { operation: 'edit', line: fx.line, version: fx.version, status: 'in_progress' } })),
  'rpc:suggestActionProjectName': needs('model', 'asks the naming helper for a name', action),
  'rpc:createProjectFromAction': changes(fx => ({ ...action(fx), name: 'Sand the fence', operationId: randomUUID() })),
  'rpc:undoActionProjectRemoval': changes(fx => ({ undoToken: fx.earlier['rpc:createProjectFromAction'].undoToken,
    operationId: randomUUID() })),
  'rpc:readAreaActions': shows(area),
  'rpc:changeAreaAction': changes(fx => ({ ...area(fx), operationId: randomUUID(), change: { operation: 'add', text: 'Wash windows' } })),
  'rpc:readAreaStandard': shows(area),
  'rpc:saveAreaStandard': changes(fx => ({ ...area(fx), text: 'Keep it tidy, weekly.', expectedHash: fx.standard, operationId: randomUUID() })),
  'rpc:listProjects': shows(() => ({})),
  'rpc:listAreas': shows(() => ({})),
  'rpc:createProject': changes(fx => ({ source: fx.source, name: 'Offline project', operationId: randomUUID() })),
  'rpc:associate': needs('bb', THREAD, fx => ({ threadId: thread, project: project(fx) })),
  'rpc:readThreadLinks': needs('bb', THREAD, () => ({ threadIds: [thread] })),
  'rpc:readThreadSuggestion': needs('bb', 'reads the thread to suggest a Project', () => ({ threadId: thread })),
  'rpc:decideThreadSuggestion': needs('bb', THREAD, fx => ({ threadId: thread, target: { kind: 'project', ...project(fx) }, decision: 'dismiss' })),
  'rpc:changeProject': changes(fx => ({ ...project(fx), change: { kind: 'rename', name: 'Paint the gate' } })),
  'rpc:newAreaThread': needs('bb', 'starts a BB thread', fx => ({ ...area(fx), requestId: randomUUID() })),
  'rpc:startAreaRelationshipReview': needs('bb', 'starts a BB thread', fx => ({ ...area(fx), requestId: randomUUID() })),
  'rpc:newThread': needs('bb', 'starts a BB thread', fx => ({ ...project(fx), requestId: randomUUID() })),
  'rpc:startActionThread': needs('bb', 'starts a BB thread, then marks the Action in progress in GTD', fx => ({ ...action(fx), requestId: randomUUID() })),

  'tool:gtd_read_flow': shows(() => ({})),
  'tool:gtd_list_flow_areas': shows(() => ({})),
  'tool:gtd_draft_person_bio': needs('obsidian', PROFILE, person),
  'tool:gtd_read_person': shows(person),
  'tool:gtd_list_people': shows(() => ({})),
  'tool:gtd_list_person_relationships': shows(person),
  'tool:gtd_lookup_person_avatar': needs('obsidian', PROFILE, person),
  'tool:gtd_save_person_avatar': needs('obsidian', SAVE_PROFILE, fx => ({ ...person(fx), expectedHash: '0'.repeat(64), operationId: randomUUID(),
    attachmentOperationId: randomUUID(), selection: { kind: 'candidate', candidateId: randomUUID() } })),
  'tool:gtd_read_area_standard': shows(area),
  'tool:gtd_save_area_standard': changes(fx => ({ ...area(fx), text: 'Keep it tidy, daily.', expectedHash: fx.standard, operationId: randomUUID() })),
  'tool:gtd_list_relationships': shows(fx => ({ kind: 'project', ...project(fx) })),
  // A People note GTD has not listed yet needs Obsidian to confirm it exists; a known person does not.
  'tool:gtd_update_relationships': changes(fx => ({ kind: 'project', ...project(fx), requestId: randomUUID(),
    changes: [{ person: fx.person, operation: 'set', role: 'Painter' }] })),
  'tool:gtd_list_actions': shows(fx => ({ kind: 'area', ...area(fx) })),
  'tool:gtd_add_action': changes(fx => ({ kind: 'area', ...area(fx), text: 'Clean gutters' })),
  'tool:gtd_edit_action': changes(fx => ({ kind: 'area', ...area(fx), line: 1, version: fx.areaVersion, status: 'in_progress' })),
  'tool:gtd_delete_action': changes(fx => ({ kind: 'project', ...project(fx), line: fx.line, version: fx.version })),
  'tool:gtd_list_correspondence': shows(project),
  'tool:gtd_open_correspondence': shows(fx => ({ ...project(fx), conversationId: conversation(fx).conversationId })),
  'tool:gtd_archive_correspondence': changes(conversation),
  'tool:gtd_add_correspondence': needs('mail', 'checks the conversation with the mail plugin before saving it', fx => ({ ...project(fx),
    url: 'https://app.fastmail.com/mail/Inbox/T-order', title: 'Order', operationId: randomUUID() })),
  'tool:gtd_snooze_correspondence': needs('mail', 'a snooze needs the mail plugin to confirm no unread messages', fx => ({ ...conversation(fx, 'order'), returnDate: '2027-02-01' })),
  'tool:gtd_unsnooze_correspondence': changes(fx => conversation(fx, 'receipt')),
  'tool:gtd_refresh_correspondence': needs('mail', 'asks the mail plugins for unread counts, then returns due conversations in GTD', project),
  'tool:gtd_browse_area_targets': shows(() => ({})),
  'tool:gtd_defer_project': changes(fx => ({ ...project(fx), deferUntil: '2027-03-01' })),
  'tool:gtd_change_project': changes(fx => ({ ...project(fx), status: 'active' })),
  'tool:gtd_rename_area': changes(fx => ({ ...area(fx), newFilename: 'House.md' })),
  'tool:gtd_list_contexts': shows(() => ({})),
  'tool:gtd_browse_actions': shows(() => ({ mode: 'all' })),
  'tool:gtd_resolve_detail_link': shows(fx => ({ kind: 'area', ...area(fx) })),
  'tool:gtd_start_area_relationship_review': needs('bb', 'starts a BB thread', fx => ({ ...area(fx), requestId: randomUUID() })),
  'tool:gtd_start_action_thread': needs('bb', 'starts a BB thread, then marks the Action in progress in GTD', fx => ({ ...action(fx), requestId: randomUUID() })),
  'tool:gtd_suggest_action_project_name': needs('model', 'asks the naming helper for a name', action),
  'tool:gtd_create_project_from_action': changes(fx => ({ ...action(fx), name: 'Sand the gate' })),
  'tool:gtd_restore_converted_action': changes(fx => ({ undoToken: fx.earlier['tool:gtd_create_project_from_action'].undoToken })),
  'tool:gtd_create_project_in_area': changes(fx => ({ ...area(fx), name: 'Fix the roof' })),
  'tool:gtd_create_project': changes(fx => ({ source: fx.source, name: 'Plant bulbs' })),
  'tool:gtd_create_project_note': changes(fx => ({ source: fx.source, id: 'Projects/Order logs.md', text: '## Notes\n\nTwo cords.', operationId: randomUUID() })),
  'tool:gtd_prefix_project_emoji': needs('model', 'asks the naming helper for an emoji, then renames the Project in GTD', project),
  'tool:gtd_list_projects': shows(() => ({})),
  'tool:gtd_list_areas': shows(() => ({})),
  'tool:gtd_create_project_thread': needs('bb', 'starts a BB thread', fx => ({ ...project(fx), requestId: randomUUID() })),
  'tool:gtd_create_area_thread': needs('bb', 'starts a BB thread', fx => ({ ...area(fx), requestId: randomUUID() })),
  'tool:gtd_link_thread': needs('bb', THREAD, fx => ({ threadId: thread, project: project(fx) })),
  'tool:gtd_read_thread_suggestion': needs('bb', 'reads the thread to suggest a Project', () => ({ threadId: thread })),
  'tool:gtd_decide_thread_suggestion': needs('bb', THREAD, fx => ({ threadId: thread, target: { kind: 'project', ...project(fx) }, decision: 'dismiss' })),

  'mention:project': shows(() => 'Paint'),
  'mention:area': shows(() => 'Home'),
  'rpc:readInStep': shows(() => ({})),
  'tool:gtd_read_in_step': shows(() => ({})),
};

const diagnostic = (reason: string): CliEntry => ({ group: 'source', source: 'obsidian', reason: `operator diagnostic: ${reason}` });
const target = (fx: Fixture, kind: 'project' | 'area' = 'area') => ['--kind', kind, '--source', fx.source, '--id', kind === 'area' ? fx.area : fx.project];
type CliEntry = { group: 'shows'; argv: (fx: Fixture) => string[] } | { inherits: string; argv: (fx: Fixture) => string[] }
  | { group: 'source'; source: Source; reason: string };
/**
 * Every CLI command. One that reaches GTD through a classified RPC method or tool inherits its row; the operator
 * diagnostics read the vault by design and the offline scenarios do not run them.
 */
export const cliClassification: Record<string, CliEntry> = {
  'catalog-status': { group: 'shows', argv: () => ['catalog', 'status'] },
  'catalog-check': diagnostic('compares every note with what GTD would write'),
  'ownership-status': { group: 'shows', argv: () => ['ownership', 'status'] },
  'ownership-sync': diagnostic('checks owner identities in the vault and reconciles pending TODO delivery'),
  'mutations-needing-attention': { group: 'shows', argv: () => ['mutations', 'needing-attention'] },
  'sources': diagnostic('lists the vaults the Obsidian plugin connects'),
  'actions-list': { inherits: 'tool:gtd_list_actions', argv: fx => ['actions', 'list', ...target(fx), '--json'] },
  'actions-add': { inherits: 'tool:gtd_add_action', argv: fx => ['actions', 'add', ...target(fx), '--text', 'Sweep the porch', '--json'] },
  'actions-edit': { inherits: 'tool:gtd_edit_action', argv: fx => ['actions', 'edit', ...target(fx), '--line', '1', '--version', fx.areaVersion,
    '--status', 'in_progress', '--json'] },
  'actions-delete': { inherits: 'tool:gtd_delete_action', argv: fx => ['actions', 'delete', ...target(fx, 'project'), '--line', String(fx.line),
    '--version', fx.version, '--json'] },
  'contexts': { inherits: 'tool:gtd_list_contexts', argv: () => ['contexts', '--json'] },
  'actions-browse': { inherits: 'tool:gtd_browse_actions', argv: () => ['actions', 'browse', '--json'] },
  'prefix-project-emoji': { inherits: 'tool:gtd_prefix_project_emoji', argv: fx => ['prefix-project-emoji', '--source', fx.source, '--id', fx.project] },
  'prefix-active-projects': { group: 'source', source: 'model', reason: 'asks the naming helper for emoji, then renames Projects in GTD' },
  'area-targets': { inherits: 'tool:gtd_browse_area_targets', argv: () => ['area-targets', '--json'] },
  'areas': { inherits: 'tool:gtd_list_areas', argv: () => ['areas', '--json'] },
  'projects': { inherits: 'tool:gtd_list_projects', argv: () => ['projects', '--json'] },
};
/** The group a CLI command's row gives it, its own or the one it inherits. */
export function cliGroup(entry: CliEntry) {
  if ('inherits' in entry) {
    const row = classification[entry.inherits]!;
    return row.group === 'source' ? `source:${row.source}` : row.group;
  }
  return entry.group === 'source' ? `source:${entry.source}` : entry.group;
}

/** What GTD registers: every RPC method, agent tool and mention provider, by table key. */
export function registered(installation: Installation) {
  const { rpcMethods, agentTools, mentionProviders } = installation.host.harness.inspection.registrations;
  return [...rpcMethods.map(name => `rpc:${name}`), ...agentTools.map(tool => `tool:${tool.name}`),
    ...mentionProviders.map(provider => `mention:${provider.id}`)];
}
/** Every CLI command GTD registers, by name. */
export function registeredCli(installation: Installation) {
  return installation.host.harness.inspection.registrations.cli!.commands.map(command => (command as unknown as { name: string }).name);
}

/** The notes of an installation with one of everything a page shows. */
export function offlineNotes() {
  return new Map([
    ['Contexts/Errands.md', '---\ncolor: "#336699"\n---\n'],
    ['People/Alex Example.md', '# Alex\n'],
    ['Areas/Home.md', '## Standard\n\nKeep it tidy.\n\n## TODO\n\n- [ ] Sweep\n\n## Relationships\n\n| Person | Role |\n| --- | --- |\n| [[People/Alex Example]] | Owner |\n'],
    ['Projects/Paint the fence.md', `---\nid: project-${randomUUID()}\narea: Areas/Home.md\n---\n\n## TODO\n\n- [ ] Buy paint\n- [ ] Call [[People/Alex Example]]\n- [ ] Sand the boards\n\n` +
      '## Relationships\n\n| Person | Role |\n| --- | --- |\n\n## Active conversations\n\n- [Quote](<https://app.fastmail.com/mail/Inbox/T-quote>)\n\n' +
      '## Snoozed conversations\n\n- [Receipt](<https://app.fastmail.com/mail/Inbox/T-receipt> "2027-01-10")\n'],
  ]);
}
/** An installation over these notes, imported and settled, whose mailbox knows every conversation the table names. */
export async function offlineInstallation(notes: Map<string, string>, options?: ConstructorParameters<typeof Installation>[0]) {
  // A personal BB project receives threads GTD starts. The synthetic installation has no model to name them.
  const installation = new Installation({ sdk: { projects: { list: async () => [{ id: 'personal', kind: 'personal' }] } },
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } }, ...options });
  // Every folder a note is in, as the vault lists it.
  for (const path of notes.keys()) for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1))
    if (!installation.folders.includes(path.slice(0, at))) installation.folders.push(path.slice(0, at));
  installation.notes = new Map(notes);
  for (const id of ['quote', 'receipt', 'order'])
    installation.mailbox.set(`https://app.fastmail.com/mail/Inbox/T-${id}`, { status: 'ok', unread: 0, sender: null, latestAt: null });
  await installation.imported();
  return installation;
}

/** The references each entry's input names, read from GTD. */
export async function fixture(installation: Installation, earlier: Record<string, any> = {}): Promise<Fixture> {
  const call = (method: string, input: unknown) => installation.host.harness.behavior.callRpc(method, input) as Promise<any>;
  const { projects, areas } = await call('browseInventory', { includeAreas: true });
  const source = projects.source.id;
  // The fixture's Project and Area keep their IDs while the table renames them and adds others.
  const project = earlier.project ??= projects.projects[0].id, area = earlier.area ??= areas.areas[0].id;
  const people = await call('listPeople', { offset: 0 });
  const actions = await call('readNoteActions', { kind: 'project', source, id: project });
  const areaActions = await call('readNoteActions', { kind: 'area', source, id: area });
  const standard = await call('readAreaStandard', { source, id: area });
  return { source, project, area, person: people.people[0].id, line: actions.actions[0].line, version: actions.version,
    areaVersion: areaActions.version, url: mail('quote'), standard: standard.hash, earlier };
}

/** How many Action changes GTD has committed: a commit is a request row in GTD's own Action store. */
export const actionCommits = (installation: Installation) => (installation.host.bb.storage.database()
  .prepare('SELECT count(*) AS n FROM gtd_production_action_requests').get() as { n: number }).n;
/** Wait until a projection that started at or after `since` has finished. */
export async function projectionAfter(installation: Installation, since: number) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const run = (await installation.cli('catalog', 'status')).checks.jobs.find((job: { job: string }) => job.job === 'projection');
    if (run.startedAt >= since && run.finishedAt >= run.startedAt) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('The projection did not run');
}

/** Run one entry: an RPC as the panel calls it, a tool as an agent does, a mention search and resolve as the composer does. */
export async function run(installation: Installation, key: string, input: unknown) {
  const [kind, name] = key.split(/:(.*)/s) as [string, string];
  const { behavior, inspection } = installation.host.harness;
  try {
    if (kind === 'rpc') return { ok: await behavior.callRpc(name, input, { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } }) };
    if (kind === 'tool') return { ok: await behavior.callAgentTool(name, input, { threadId: 'operator' }) };
    const provider = inspection.registrations.mentionProviders.find(row => row.id === name)!;
    const found = await provider.search({ query: input as string } as never);
    return { ok: { found, resolved: found[0] && await provider.resolve(found[0].id) } };
  } catch (error) {
    return { error: (error as Error).message };
  }
}
