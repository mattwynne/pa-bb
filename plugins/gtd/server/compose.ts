import { fastmailProjectionResult } from '../core/fastmail-projection.ts';
import { fastmailProjectionLoop, fastmailProjectionProjects, observeFastmail } from '../application/fastmail-projection.ts';
import { projectionSettings } from './projection-settings.ts';
import { projectRules } from '../core/project-rules.ts';
import { sqliteConversationStore } from '../adapters/conversation-sqlite.ts';
import { projectConversations } from '../application/correspondence.ts';
import { sqliteProjectStore } from '../adapters/project-sqlite.ts';
import { sqliteNoteFields } from '../adapters/note-field-sqlite.ts';
import { ListingBehind, noteEdits, type NoteEditPorts, type NoteEdits } from '../application/note-edits.ts';
import { areaNames } from '../adapters/obsidian.ts';
import { obsidianVault } from '../adapters/project-obsidian.ts';
import { pacificCalendar } from '../core/project-changes.ts';
import { sqliteAreaStore } from '../adapters/area-sqlite.ts';
import { sqlitePeopleStore } from '../adapters/people-sqlite.ts';
import { peopleCommands, peopleProfiles } from '../application/people.ts';
import { pathKey } from '../core/path-key.ts';
import { areaCommands, areaStandards } from '../application/areas.ts';
import { listingCopies } from '../application/listings.ts';
import { showingReason, unreadableNotes } from '../application/unreadable-notes.ts';
import { sqliteListingStore } from '../adapters/listing-sqlite.ts';
import { standardRules } from '../core/standard-section.ts';
import { projectCommands, titleKey } from '../application/projects.ts';
import { writeAdmission } from '../server/writes.ts';
import { oneTimeImports, readiness } from '../server/imports.ts';
import { obsidianSync } from '../server/sync.ts';
import { jobSchedule } from '../server/schedule.ts';
import { projectActionOwnership } from '../adapters/project-action-ownership.ts';
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { registerFlow } from '../core/flow.ts';
import { type askGtdHelper } from '../core/project-emoji.ts';
import { type ActionTarget } from '../core/actions.ts';
import { isPersonNotePath } from '../core/relationships.ts';
import { type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { gtdSettings, sourceSelection, type Config } from '../adapters/settings.ts';
import { type ResearchBio } from '../core/person-bio.ts';
import { type PublicRead } from '../core/person-profile.ts';
import { Areas } from '../core/areas.ts';
import { reference } from '../contract.ts';
import { panelHref, recordDestination } from '../app-routes.ts';
import { type ProposeThreadLink } from '../core/thread-suggestions.ts';
import type { AreaBackendSelection } from '../core/model.ts';
import { Projects } from '../core/projects.ts';
import { checks } from '../application/checks.ts';
import { sqliteCheckStore } from '../adapters/check-sqlite.ts';
import { inStep } from '../application/in-step.ts';
import { sqliteInStepStore } from '../adapters/in-step-sqlite.ts';
import { GtdError } from '../core/model.ts';
import { linkedThreadList, linkedThreads, perThread, threadLinkRecord, type ThreadLinkTarget } from '../application/thread-links.ts';
import { bbThreads, copyOf } from '../core/thread-references.ts';
import { sqliteThreadLinkStore, sqliteThreadStarts } from '../adapters/thread-link-sqlite.ts';
import type { BackendSelection } from '../core/model.ts';

export type Dependencies = {
  chooseEmoji?: (title: string, signal: AbortSignal) => Promise<string>; avatarFetch?: typeof fetch;
  publicRead?: PublicRead; researchBio?: ResearchBio; proposeThreadLink?: ProposeThreadLink;
  askActionThreadTitle?: typeof askGtdHelper };
type AgentTool = Parameters<BbPluginApi['agents']['registerTool']>[0];
/** What GTD reads from the actions module, which is built after the parts that read it and called only once they run. */
export type Late = { readActions(target: ActionTarget, signal: AbortSignal): Promise<{ text: string; hash: string; ids?: string[] }> };

/** Builds GTD's stores, commands, adapters and schedule, in the order every module and the root rely on. */
export async function compose(bb: BbPluginApi, dependencies: Dependencies | undefined, reactivationClock: () => number, late: Late) {
  const db = bb.storage.database();
  const { settings, choices } = await gtdSettings(bb);
  // When each scheduled job last ran, for `catalog status` and the in-step view.
  const jobs = checks(sqliteCheckStore(db), reactivationClock);
  const writes = writeAdmission();
  const diagnose = (stage: 'list' | 'areas' | 'sources' | 'watch' | 'actions_read' | 'actions_write' | 'actions_browse_notes' | 'contexts_read' | 'correspondence_mail' | 'project_create' | 'action_project_create' | 'action_project_remove' | 'relationships_read' | 'relationships_write', code: string) => {
    const safe = ['unconfigured', 'source_unavailable', 'incompatible', 'invalid_configuration', 'invalid_source', 'cancelled', 'cursor_expired', 'capacity', 'partial',
      'changed', 'invalid_section', 'not_saved', 'uncertain'].includes(code) ? code : 'unknown';
    bb.log.warn(`GTD ${stage} ${safe}`);
  };
  // The notes Obsidian cannot read the properties of, from GTD's latest complete listings: every place that gives a
  // reason for one of them gives that, unless a sync conflict holds it (Plan 071).
  const unreadable = unreadableNotes(path => !!listings.notes('conflicts')?.items.includes(path));
  // GTD's own stores. Until its first start imports a dataset, GTD serves none of it and changes nothing in the vault.
  const catalog = sqliteProjectStore(db, unreadable, reactivationClock);
  // Each Project's Area and defer date as its note had them when GTD last wrote or took them in (Plan 058).
  const noteFieldStore = sqliteNoteFields(db);
  const areaCatalog = sqliteAreaStore(db, unreadable);
  const peopleCatalog = sqlitePeopleStore(db, unreadable);
  const localProject = (ref: z.infer<typeof reference>) => catalog.resolve(ref);
  /** The Area a reference names, by its ID or by a path it has had. */
  const localArea = (ref: z.infer<typeof reference>) => ref.source === catalog.scope()?.source ? areaCatalog.resolve(ref.id) : undefined;
  const peopleFolder = () => posix.join(catalog.scope()?.root ?? '', 'People');
  const peoplePaths = { isPerson: (path: string) => isPersonNotePath(path, peopleFolder()), key: pathKey };
  // Cycle: every command below wakes the projection, and the projection (sync) is built from these commands.
  const wakeProjection = () => sync.wakeProjection();
  const wakeCorrespondence = () => { wakeProjection(); fastmailProjection.wake(); };
  const people = peopleCommands(peopleCatalog.store, peoplePaths, () => 'person-' + randomUUID(), wakeProjection);
  // What GTD shows about each person is its copy of their profile; showing a person never reads Obsidian.
  const profiles = peopleProfiles(peopleCatalog.store, people, Date.now, path => unreadable.unreadable('person', path));
  // Cycle: the TODO audit's scheduled look takes in a note's Area and defer date through the Project commands built below.
  let edits: NoteEdits | undefined;
  // The page's Done operation, archive included, for a note moved into Done in Obsidian: the Project surface sets it.
  const doneFromNote: { run?: NoteEditPorts['done'] } = {};
  const production = projectActionOwnership(bb, () => settings.get(), writes.withWrite, catalog, areaCatalog,
    (kind, copy, unread) => { unreadable.listed(kind, unread); if (kind === 'project') listings.copyNotes('projects', copy); }, {
      async look(owner, properties, signal) {
        // The Area references are read against GTD's copy of the Areas folder, and an Area note's own ID when needed.
        const copy = listings.areas();
        if (!edits || !areaCatalog.imported() || copy?.source !== owner.source) return;
        const vault = obsidianVault(bb.sdk, owner.source, owner.root);
        const names = areaNames(owner.root, copy.folder, new Set(copy.items.filter(item => item.kind === 'note').map(item => item.path)),
          new Set(copy.items.filter(item => item.kind === 'folder').map(item => item.path)), areaCatalog, async path => {
            const note = await vault.note(path, signal);
            if (!note) throw new ListingBehind();
            return typeof note.properties.id === 'string' ? note.properties.id : undefined;
          });
        await edits.look(owner, properties, names);
      },
      urgent: (notes, limit, place) => edits && areaCatalog.imported() ? edits.urgent(notes, limit, place) : [],
      passed: () => edits?.passed(),
    }, reactivationClock);
  const projectActions = {
    create(id: string) {
      const scope = catalog.scope()!;
      production.initializeLocalActions(scope, id, catalog.generation(id)!);
    },
    take: (id: string, actionId: string, requestId: string, kind: 'project' | 'area' = 'project') =>
      production.takeAction((kind === 'area' ? areaCatalog.generation(id) : catalog.generation(id))!, actionId, requestId, kind),
  };
  const conversationCatalog = sqliteConversationStore(db, unreadable);
  // GTD's copies of the Contexts folder and of the notes under the Areas folder. Showing them never reads Obsidian.
  const listings = listingCopies(sqliteListingStore(db));
  const threadLinks = sqliteThreadLinkStore(db);
  const ready = readiness({ catalog, areaCatalog, peopleCatalog, conversationCatalog, threadLinks });
  const projects = projectCommands(catalog.store, projectActions, projectRules, () => 'project-' + randomUUID(), wakeCorrespondence);
  const areaCmds = areaCommands(areaCatalog.store, projects, projectRules, wakeProjection);
  edits = noteEdits({ fields: noteFieldStore, project: id => catalog.store.get(id), transaction: catalog.store.transaction,
    defer: projects.defer, wake: input => projects.setStatus({ ...input, route: { route: 'note' } }),
    setStatus: input => projects.setStatus({ ...input, route: { route: 'note' } }),
    done: (input, signal) => doneFromNote.run ? doneFromNote.run(input, signal) : Promise.resolve({ state: 'blocked' }), file: areaCmds.fileProject, reproject: generation => { catalog.reproject(generation); wakeProjection(); }, areaPath: areaCatalog.pathOf,
    generation: catalog.generation, rename: projects.rename,
    taken: (title, except) => catalog.store.list().some(other => other.id !== except && titleKey(other.title) === titleKey(title)),
    today: () => pacificCalendar.format(reactivationClock()), now: reactivationClock, date: projectRules.date, newId: randomUUID, log: bb.log });
  // Each Area's Standard and each Project's saved email conversations are GTD's. Obsidian's notes show them once the
  // projection has written them.
  const standards = showingReason(areaStandards(areaCatalog.store, standardRules, wakeProjection),
    (id, recorded) => unreadable.reason('area', areaCatalog.pathOf(id), recorded));
  const conversations = showingReason(projectConversations(conversationCatalog.store, value => createHash('sha256').update(value).digest('hex'),
    wakeCorrespondence), (id, recorded) => unreadable.reason('project', catalog.notePath(id), recorded));
  const mailSettings = projectionSettings(bb, db, writes);
  const activeMail = (accountId: string) => fastmailProjectionProjects(catalog.store.list(), conversationCatalog.store.list, accountId);
  const fastmailProjection = fastmailProjectionLoop(async () => {
    const projectionAccount = mailSettings.account();
    if (!projectionAccount || !ready.conversations() || writes.closing()) return;
    const binding = mailSettings.signal();
    const before = activeMail(projectionAccount);
    const projects = before.map(({ title, links }) => ({ title, links: links.map(({ url, identity, state }) =>
      ({ url, ...(identity && { identity }), active: state === 'active' })) }));
    const result = await bb.sdk.plugins.callRpc({
      pluginId: 'fastmail', method: 'projectCorrespondenceProjection', input: { accountId: projectionAccount, projects },
      outputSchema: fastmailProjectionResult,
      signal: AbortSignal.any([binding, writes.lifetime, AbortSignal.timeout(120_000)]),
    }).catch(error => { if (!binding.aborted) throw error; });
    if (!result || binding.aborted || writes.closing()) return;
    mailSettings.record(result.status === 'off' ? 'unavailable' : result.status);
    if (!result.observations.length) return;
    await writes.withWrite(async () => conversationCatalog.store.transaction(() => {
      // A response from a stale GTD snapshot must not consume the arrival.
      const current = activeMail(projectionAccount);
      if (binding.aborted || JSON.stringify(before) !== JSON.stringify(current)) return;
      observeFastmail(current, result.observations, conversationCatalog, conversations, projectionAccount, randomUUID);
    }));
  }, mailSettings.pollMs, writes.lifetime, () => {
    if (mailSettings.account()) mailSettings.record('unavailable');
    bb.log.warn('GTD fastmail_projection outcome=unavailable');
  });
  // Whether GTD and Obsidian agree, from GTD's own records and copies.
  const recordPanel = { project: 'projects', area: 'areas', person: 'people' } as const;
  const inStepView = inStep({ store: sqliteInStepStore(db), jobs, clock: reactivationClock, imported: () => ready.imports() === 7,
    copies: () => ({ projects: listings.notes('projects'), people: listings.notes('people'), areas: listings.areas(),
      conflicts: listings.notes('conflicts') }),
    undelivered: () => production.undelivered(), unreadable,
    href: (owner, id) => panelHref(recordDestination(recordPanel[owner], catalog.scope()?.source ?? '', id)) });
  // Two views of the SDK: the projection writes owned notes under the owner's lock with the plugin's own SDK; everything
  // else GTD registers goes through the ownership adapter's guarded SDK.
  const projectionSdk = bb.sdk;
  const guarded: BbPluginApi = Object.create(bb, { sdk: { value: production.guardedSdk } });
  const sources = sourceSelection(settings, guarded.sdk), { configured, backendFor, invalidate } = sources;
  // GTD's record of which BB thread belongs to which Project or Area, with a copy of each thread for display (ADR 0015).
  // BB owns the threads: GTD asks it to act, and follows it by events and a scheduled refresh; reads answer from the record.
  const threadStarts = sqliteThreadStarts(db);
  const threadLock = perThread();
  const threadBb = bbThreads(guarded.sdk, bb.pluginId, bb.log);
  // A change to a thread's link or copy changes that thread's link and the lists of threads on the pages.
  const changedLinks = (threadIds: string[]) => bb.rpc.experimental_invalidate([...threadIds.map(id => `thread-link:${id}`), 'thread-links']);
  const linkPorts = { record: threadLinks, references: (target: ThreadLinkTarget) => {
    const id = target.kind === 'project' ? localProject(target)?.project.id : localArea(target)?.area.id;
    return id ? [id, ...(target.kind === 'project' ? catalog.aliases(id) : areaCatalog.aliases(id))] : [];
  } };
  /** The threads linked to a Project or Area, from GTD's record; and the list a page and its read tool show. */
  const linked = linkedThreads(linkPorts);
  const linkedList = linkedThreadList(linkPorts);
  const threadRecord = threadLinkRecord({ record: threadLinks, bb: threadBb, clock: Date.now, starts: threadStarts, changed: changedLinks, lock: threadLock,
    log: bb.log, known: link => !!(link.kind === 'project' ? localProject(link) : ready.areas() && localArea(link)) });
  const listening = writes.lifetime;
  const observe = (event: 'thread.archived' | 'thread.unarchived' | 'thread.idle') => bb.events.on(event, ({ thread }) => {
    if (listening.aborted) return;
    try { threadRecord.observed(thread.id, copyOf(thread)); } catch { bb.log.warn('GTD thread_links event=copy outcome=failed'); }
  });
  observe('thread.archived'); observe('thread.unarchived'); observe('thread.idle');
  bb.events.on('thread.deleted', ({ thread }) => {
    if (listening.aborted) return;
    try { threadRecord.deleted(thread.id); } catch { bb.log.warn('GTD thread_links event=deleted outcome=failed'); }
  });
  bb.events.on('thread.created', async ({ thread }) => {
    if (listening.aborted || (thread as { originPluginId?: string | null }).originPluginId !== bb.pluginId) return;
    try { await threadRecord.created(thread.id, AbortSignal.any([listening, AbortSignal.timeout(30_000)])); }
    catch { if (!listening.aborted) bb.log.warn('GTD thread_links event=created outcome=failed'); }
  });
  // Modules register agent tools through this view; the composition root registers them in one order.
  const tools = new Map<string, AgentTool>();
  const view: BbPluginApi = Object.create(guarded, { agents: { value: Object.create(guarded.agents, {
    registerTool: { value: (tool: AgentTool) => tools.set(tool.name, tool) } }) } });
  const sync = obsidianSync({ log: bb.log, projectionSdk, run: jobs.run, writes, sources, ready, catalog, areaCatalog, peopleCatalog,
    conversationCatalog, production, standards, conversations, profiles, listings, unreadable, inStepView, edits: edits.projection });
  const imports = oneTimeImports({ log: bb.log, db, projectionSdk, settings, writes, sources, ready, sync, peopleFolder, catalog, areaCatalog,
    peopleCatalog, conversationCatalog, production, profiles, standards, conversations, threadRecord, correspondenceImported: () => fastmailProjection.wake() });
  const schedule = jobSchedule(view, jobs, { writes, imports, ready, sync, production, threadRecord });
  const flowScope = ({ backend, vaultId, projectsFolder, areasFolder }: Config) =>
    createHash('sha256').update(JSON.stringify([backend, vaultId, projectsFolder, areasFolder])).digest('hex');
  registerFlow(schedule.recorded, async () => {
    try {
      const selection = await configured('projectsFolder', true);
      return { scope: flowScope(selection.config), backend: {
        // Flow reads GTD's Projects and Areas. Its history keeps each Area by note path, as before GTD kept Areas.
        async readBoth(signal) {
          const projects = await catalog.backend.readProjects(signal);
          const areas = await readCatalogAreas(signal);
          const path = (id: string) => areaCatalog.pathOf(id) ?? id;
          return {
            projects: { ...projects, projects: projects.projects.map(project => ({ ...project, areaIds: project.areaIds?.map(path) })) },
            areas: { ...areas, areas: areas.areas.map(area => ({ id: area.notePath!, title: area.title })) },
          };
        },
        readActions: (target, signal) => late.readActions(target, signal),
      } };
    } catch (error) {
      if (error instanceof GtdError && error.code === 'unconfigured') return null;
      throw error;
    }
  });
  const select = async (): Promise<BackendSelection> => {
    if (!catalog.scope()) {
      const { vaultId } = await settings.get();
      throw !vaultId || vaultId === '__none__' ? new GtdError('unconfigured') : imports.importWaiting();
    }
    return { key: 'gtd-catalog', backend: catalog.backend };
  };
  const readCatalogAreas = async (signal: AbortSignal) => {
    if (!ready.areas()) throw imports.importWaiting();
    return { ...await catalog.areaBackend.readAreas(signal), areas: areaCatalog.listed(), complete: true, warnings: [] };
  };
  const selectAreas = async (): Promise<AreaBackendSelection> => {
    await select();
    return { key: 'gtd-catalog', backend: { checkAccess: catalog.areaBackend.checkAccess, readAreas: readCatalogAreas } };
  };
  const projectList = new Projects(select);
  const areas = new Areas(selectAreas);
  guarded.onDispose(async () => {
    writes.close();
    invalidate();
    await writes.drain();
    projectList.stop();
    areas.stop();
  });
  return { fastmailProjection, mailSettings, jobs, linked, linkedList, threadLinks, threadStarts, threadLock, threadBb, threadRecord, changedLinks, settings, choices, writes, diagnose, catalog, areaCatalog, peopleCatalog, conversationCatalog, listings, ready, localProject, localArea, peopleFolder, people, profiles, production, projects, areaCmds, standards, conversations, inStepView, guarded, tools, view, configured, backendFor, invalidate, schedule, sync, imports, select, readCatalogAreas, selectAreas, projectList, areas, dependencies, reactivationClock, doneFromNote, unreadable };
}
export type Gtd = Awaited<ReturnType<typeof compose>>;
