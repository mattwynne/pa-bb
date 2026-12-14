import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { obsidianVault } from '../adapters/project-obsidian.ts';
import type { sqliteProjectStore } from '../adapters/project-sqlite.ts';
import type { sqliteAreaStore } from '../adapters/area-sqlite.ts';
import type { sqlitePeopleStore } from '../adapters/people-sqlite.ts';
import type { sqliteConversationStore } from '../adapters/conversation-sqlite.ts';
import type { projectActionOwnership } from '../adapters/project-action-ownership.ts';
import { ObsidianBackend } from '../adapters/obsidian.ts';
import { scopeFor, type Settings, type SourceSelection } from '../adapters/settings.ts';
import type { AreaStandards } from '../application/areas.ts';
import type { ProjectConversations } from '../application/correspondence.ts';
import { PROFILE_CHECK_MS, preparePeopleImport, type ImportOwner, type PeopleProfiles } from '../application/people.ts';
import { GtdError, safeError } from '../core/model.ts';
import { parseRelationships, relationshipsHeading } from '../core/relationships.ts';
import type { ObsidianSync } from './sync.ts';
import type { Writes } from './writes.ts';
import type { ThreadLinkRecord, ThreadLinkStore } from '../application/thread-links.ts';

type Stores = { catalog: ReturnType<typeof sqliteProjectStore>; areaCatalog: ReturnType<typeof sqliteAreaStore>;
  peopleCatalog: ReturnType<typeof sqlitePeopleStore>; conversationCatalog: ReturnType<typeof sqliteConversationStore>;
  threadLinks: Pick<ThreadLinkStore, 'imported'> };

/** Which of GTD's own datasets it serves yet: each waits for its one-time import, and for those before it. */
export function readiness({ catalog, areaCatalog, peopleCatalog, conversationCatalog, threadLinks }: Stores) {
  const areas = () => !!catalog.scope() && areaCatalog.imported();
  const people = () => areas() && peopleCatalog.imported();
  return {
    areas, people,
    profiles: () => people() && peopleCatalog.filled(),
    standards: () => areas() && areaCatalog.standardsImported(),
    conversations: () => !!catalog.scope() && conversationCatalog.imported(),
    /** Which of GTD's seven first imports have finished. */
    imports: () => [!!catalog.scope(), conversationCatalog.imported(), areaCatalog.imported(), areaCatalog.standardsImported(),
      peopleCatalog.imported(), peopleCatalog.filled(), threadLinks.imported()].filter(Boolean).length,
  };
}
export type Readiness = ReturnType<typeof readiness>;

type ImportState<Done extends string = 'imported'> = { state: 'not_started' | 'running' | 'waiting' | Done; reason?: string;
  problems?: { title: string; reason: string }[] };
export type ImportSources = Omit<Stores, 'threadLinks'> & { threadRecord: ThreadLinkRecord; correspondenceImported: () => void;
  log: BbPluginApi['log']; db: ReturnType<BbPluginApi['storage']['database']>; projectionSdk: BbPluginApi['sdk']; settings: Settings;
  writes: Writes; sources: SourceSelection; ready: Readiness; sync: ObsidianSync; peopleFolder: () => string;
  production: ReturnType<typeof projectActionOwnership>; profiles: PeopleProfiles; standards: AreaStandards; conversations: ProjectConversations;
};

/**
 * GTD's seven one-time imports: from Obsidian, Projects, their conversations, Areas, their Standards, People and roles, and
 * People's profiles; from BB, the thread links its metadata held. Until each finishes, what depends on it waits, saying why.
 * None writes to the vault or to BB.
 */
export function oneTimeImports({ log, db, projectionSdk, settings, writes, sources, ready, sync, peopleFolder, catalog, areaCatalog,
  peopleCatalog, conversationCatalog, production, profiles, standards, conversations, threadRecord, correspondenceImported }: ImportSources) {
  const { configured, invalidate } = sources;
  // GTD's own Project catalog. Until the first start imports it, GTD serves no Projects and changes nothing in the vault.
  let catalogImport: ImportState & { areasNotRead?: number; historyAliases?: { aliased: number; skipped: number } } = { state: 'not_started' };
  let areaImport: ImportState & { aliases?: { aliased: number; skipped: number } } = { state: 'not_started' };
  let peopleImport: ImportState = { state: 'not_started' };
  // After the People import, GTD copies every person's profile once. Until then People pages say the copy is waiting.
  let profileFill: ImportState<'filled'> = { state: 'not_started' };
  // After the Areas import, GTD imports every Area's Standard once. Until then the Standard says it is waiting.
  let standardImport: ImportState = { state: 'not_started' };
  // After the Projects import, GTD imports every Project's saved conversations once. Until then they say it is waiting.
  let conversationImport: ImportState = { state: 'not_started' };
  let conversationsCheckedAt = 0;
  // Projects import first, then Areas, then People. The reason names whichever is still waiting.
  /** Which part of the one-time import waits, and why: the categories of what holds it, or the reason. */
  const waitingFor = (state: { state: string; reason?: string; problems?: { reason: string }[] }) => [...new Set(state.problems?.map(problem => problem.reason) ?? [])].join(', ')
    || (state.reason ?? state.state);
  const importWaiting = () => !catalog.scope() ? new GtdError('import_waiting', waitingFor(catalogImport))
    : !areaCatalog.imported() ? new GtdError('import_waiting', 'areas ' + waitingFor(areaImport))
    : !peopleCatalog.imported() ? new GtdError('import_waiting', 'people ' + waitingFor(peopleImport))
    : new GtdError('import_waiting', 'profiles ' + waitingFor(profileFill));
  /** The part of the one-time import that waits, with the categories of what holds it, for the panel and tools. */
  const waitingAt = <S extends string>(stage: S, state: { state: string; reason?: string; problems?: { reason: string }[] }) => ({ stage,
    reason: (state.reason ?? state.state).slice(0, 64),
    categories: [...new Set((state.problems ?? []).map(problem => problem.reason.slice(0, 64)))].slice(0, 12) });
  const waitingState = () => !catalog.scope() ? waitingAt('projects', catalogImport) : !areaCatalog.imported() ? waitingAt('areas', areaImport)
    : !peopleCatalog.imported() ? waitingAt('people', peopleImport) : waitingAt('profiles', profileFill);
  /** Log an import that waits, with how many notes and which categories hold it, and return its state. */
  const waited = (stage: string, noun: string, result: { reason?: string; problems?: { title: string; reason: string }[] }) => {
    const { reason } = result, problems = 'problems' in result ? result.problems : undefined;
    log.warn(`GTD catalog stage=${stage} outcome=waiting reason=${reason}` + (problems
      ? ` ${noun}=${problems.length} categories=${[...new Set(problems.map(problem => problem.reason))].sort().join(',')}` : ''));
    return { state: 'waiting' as const, reason, ...(problems && { problems }) };
  };
  // The first start of this version imports the Project catalog once.
  const checkCatalog = (signal: AbortSignal, dryRun = false) => production.importCatalog(async readSignal => {
    const { config } = await configured('projectsFolder', true);
    return new ObsidianBackend(projectionSdk, scopeFor(config)).readBoth(readSignal);
  }, (scope, records, readSignal) => sync.projector(scope).check(records, readSignal), moveHistory, signal, dryRun);
  /** Moves the legacy Obsidian workflow recorded, newest first, as old and new note paths. */
  function moveHistory(source: string) {
    // The legacy workflow created this table; an installation that never ran it has no history.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_change_plans'").get()) return [];
    return (db.prepare(`SELECT json_extract(plan, '$.id') AS "from", json_extract(plan, '$.destination') AS "to" FROM project_change_plans
      WHERE json_extract(plan, '$.source') = ? AND json_extract(plan, '$.destination') IS NOT NULL ORDER BY created DESC`)
      .all(source) as { from: unknown; to: unknown }[]).filter((row): row is { from: string; to: string } =>
      typeof row.from === 'string' && typeof row.to === 'string' && row.from !== row.to);
  }
  async function importCatalog(signal: AbortSignal) {
    if (catalog.scope()) return;
    const config = await settings.get();
    if (!config.vaultId || config.vaultId === '__none__') return void (catalogImport = { state: 'waiting', reason: 'unconfigured' });
    catalogImport = { state: 'running' };
    const result = await writes.withOwnershipTransition(() => checkCatalog(signal), invalidate);
    if (result.state === 'imported') {
      const { areasNotRead = 0, aliased = 0, skipped = 0 } = result as { areasNotRead?: number; aliased?: number; skipped?: number };
      catalogImport = { state: 'imported', areasNotRead, historyAliases: { aliased, skipped } };
      log.info(`GTD catalog stage=import outcome=imported projects=${catalog.store.list().length} areas_not_read=${areasNotRead} ` +
        `history_aliases=${aliased} history_skipped=${skipped}`);
      invalidate();
      sync.wakeProjection();
      return;
    }
    catalogImport = waited('import', 'projects', result);
  }
  /** The first start after the Projects are imported imports the Areas once. It writes nothing to the vault. */
  async function importAreaCatalog(signal: AbortSignal) {
    if (!catalog.scope() || areaCatalog.imported()) return;
    areaImport = { state: 'running' };
    const result = await writes.withOwnershipTransition(() => production.importAreas(async readSignal => {
      const { config } = await configured('areasFolder');
      return new ObsidianBackend(projectionSdk, scopeFor(config)).readAreas(readSignal);
    }, signal), invalidate);
    if (result.state === 'imported') {
      const { aliased = 0, skipped = 0 } = result as { aliased?: number; skipped?: number };
      areaImport = { state: 'imported', aliases: { aliased, skipped } };
      log.info(`GTD catalog stage=area_import outcome=imported areas=${areaCatalog.listed().length} aliased=${aliased} skipped=${skipped}`);
      invalidate();
      sync.wakeProjection();
      return;
    }
    areaImport = waited('area_import', 'areas', result);
  }
  /** Every Project and Area with the Relationships section of its note: `null` with no note, `missing` when it has gone. */
  async function readRoleTables(signal: AbortSignal): Promise<ImportOwner[]> {
    const scope = catalog.scope()!;
    const vault = obsidianVault(projectionSdk, scope.source, scope.root);
    const owners = [
      ...catalog.store.list().map(project => ({ id: project.id, title: project.title, path: catalog.resolve({ source: scope.source, id: project.id })!.path })),
      ...areaCatalog.listed().map(area => ({ id: area.id, title: area.title, path: area.notePath?.endsWith('.md') ? area.notePath : null })),
    ];
    const read: ImportOwner[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < owners.length) {
        const { id, title, path } = owners[next++];
        signal.throwIfAborted();
        const section = path ? await vault.section(path, relationshipsHeading, signal) : null;
        read.push({ id, title, section: section?.text ?? null, ...(path && !section && { missing: true }) });
      }
    }));
    return read;
  }
  /** The first start after the Areas are imported imports every Person and role once. It writes nothing to the vault. */
  async function importPeopleCatalog(signal: AbortSignal) {
    if (!ready.areas() || peopleCatalog.imported()) return;
    peopleImport = { state: 'running' };
    const result = await writes.withOwnershipTransition(async () => {
      try {
        const { config } = await configured('projectsFolder');
        const directory = await new ObsidianBackend(projectionSdk, scopeFor(config)).readPeople(signal);
        if (!directory.complete || directory.source !== catalog.scope()!.source) return { state: 'waiting' as const, reason: 'vault_incomplete' };
        const read = preparePeopleImport(directory.notes, await readRoleTables(signal),
          section => parseRelationships(section, peopleFolder()),
          () => 'person-' + randomUUID());
        if (!('prepared' in read)) return { state: 'waiting' as const, reason: 'people', problems: read.problems };
        peopleCatalog.importPeople(() => read.prepared);
        return { state: 'imported' as const };
      } catch (error) {
        return { state: 'waiting' as const, reason: signal.aborted ? 'cancelled' : safeError(error, signal).code === 'unconfigured' ? 'unconfigured' : 'unavailable' };
      }
    }, invalidate);
    if (result.state === 'imported') {
      peopleImport = { state: 'imported' };
      const { people: count, contacts, roles } = peopleCatalog.counts();
      log.info(`GTD catalog stage=people_import outcome=imported people=${count} contacts=${contacts} roles=${roles}`);
      invalidate();
      sync.wakeProjection();
      return;
    }
    peopleImport = waited('people_import', 'notes', result);
  }
  /** The first start after the People import copies every person's profile once. It writes nothing to the vault. */
  async function fillProfiles(signal: AbortSignal) {
    if (!ready.people() || peopleCatalog.filled()) return;
    profileFill = { state: 'running' };
    let result: Awaited<ReturnType<typeof profiles.fill>>;
    try {
      const { config } = await configured('projectsFolder');
      result = await profiles.fill(new ObsidianBackend(projectionSdk, scopeFor(config)), signal, peopleCatalog.fill);
    } catch (error) {
      result = { state: 'waiting', reason: signal.aborted ? 'cancelled' : safeError(error, signal).code === 'unconfigured' ? 'unconfigured' : 'unavailable' };
    }
    if (result.state === 'filled') {
      profileFill = { state: 'filled' };
      sync.checked.profiles = Date.now();
      const { profiles: count, bios, photos, photoBytes, photosUnavailable } = peopleCatalog.profileCounts();
      log.info(`GTD catalog stage=profile_fill outcome=filled profiles=${count} bios=${bios} photos=${photos} photo_bytes=${photoBytes} ` +
        `photos_unavailable=${photosUnavailable}`);
      invalidate();
      return;
    }
    profileFill = waited('profile_fill', 'notes', result);
  }
  /** The first start after the Areas are imported imports every Area's Standard once. It writes nothing to the vault. */
  async function importStandards(signal: AbortSignal) {
    if (!ready.areas() || areaCatalog.standardsImported()) return;
    standardImport = { state: 'running' };
    let result: Awaited<ReturnType<typeof standards.importAll>>;
    try {
      result = await standards.importAll(sync.standardNotes(), sync.standardSource(catalog.scope()!), signal, write => areaCatalog.importStandards(write));
    } catch {
      result = { state: 'waiting', reason: signal.aborted ? 'cancelled' : 'unavailable' };
    }
    if (result.state === 'imported') {
      standardImport = { state: 'imported' };
      sync.checked.standards = Date.now();
      log.info(`GTD catalog stage=standard_import outcome=imported notes=${sync.standardNotes().length} standards=${result.standards}`);
      return;
    }
    standardImport = waited('standard_import', 'notes', result);
    sync.checked.standards = Date.now();
  }
  /** The first start after the Projects are imported imports every Project's conversations once. It writes nothing to the vault. */
  async function importConversations(signal: AbortSignal) {
    const scope = catalog.scope();
    if (!scope || conversationCatalog.imported()) return;
    conversationImport = { state: 'running' };
    const projects = catalog.store.list().map(({ id, title }) => ({ id, title, path: catalog.resolve({ source: scope.source, id })?.path ?? null }));
    let result: Awaited<ReturnType<typeof conversations.importAll>>;
    try {
      result = await conversations.importAll(projects, sync.conversationReader(scope), signal, write => conversationCatalog.importAll(write));
    } catch {
      result = { state: 'waiting', reason: signal.aborted ? 'cancelled' : 'unavailable' };
    }
    conversationsCheckedAt = Date.now();
    if (result.state === 'imported') {
      conversationImport = { state: 'imported' };
      log.info(`GTD catalog stage=conversation_import outcome=imported projects=${projects.length} conversations=${result.conversations}`);
      correspondenceImported();
      return;
    }
    conversationImport = waited('conversation_import', 'notes', result);
  }
  /**
   * Once the Projects and Areas are imported, GTD imports the thread links BB held, once, alone: link changes wait for it.
   * It writes nothing to BB.
   */
  async function importThreadLinks(signal: AbortSignal) {
    if (!ready.areas() || ready.imports() === 7 || threadRecord.importState().state === 'running') return;
    await writes.withOwnershipTransition(() => threadRecord.importLinks(signal), () => undefined);
  }
  const importBoth = async (signal: AbortSignal) => {
    await importCatalog(signal);
    await importConversations(signal);
    await importAreaCatalog(signal);
    await importStandards(signal);
    await sync.refreshListings(signal);
    await importPeopleCatalog(signal);
    await fillProfiles(signal);
    await importThreadLinks(signal);
  };
  const retrySignal = () => AbortSignal.any([writes.lifetime, AbortSignal.timeout(180_000)]);
  return {
    importWaiting, waitingState, checkCatalog,
    /** What the Standards, or the conversations, wait for: an earlier import, or their own. */
    standardWaiting: () => !ready.areas() ? waitingState() : waitingAt('standards', standardImport),
    conversationWaiting: () => !catalog.scope() ? waitingState() : waitingAt('correspondence', conversationImport),
    blockedUntilImport: () => {
      const waiting = importWaiting();
      return { state: 'blocked' as const, message: `${waiting.message} ${waiting.hint}` };
    },
    /** Each import's state, for `catalog status`. */
    states: () => ({ catalogImport, areaImport, peopleImport, profileFill, standardImport, conversationImport, threadLinkImport: threadRecord.importState() }),
    /** The first start: every import in order. One that fails leaves its stage waiting as unavailable. */
    start: (signal: AbortSignal) => importBoth(signal)
      .catch(() => {
        const stage = !catalog.scope() ? 'import' : !conversationCatalog.imported() ? 'conversation_import' : !areaCatalog.imported() ? 'area_import' : !areaCatalog.standardsImported() ? 'standard_import'
          : !peopleCatalog.imported() ? 'people_import' : !peopleCatalog.filled() ? 'profile_fill' : 'thread_link_import';
        if (stage === 'thread_link_import') return void log.warn('GTD catalog stage=thread_link_import outcome=waiting reason=unavailable');
        if (stage === 'import') catalogImport = { state: 'waiting', reason: 'unavailable' };
        else if (stage === 'conversation_import') conversationImport = { state: 'waiting', reason: 'unavailable' };
        else if (stage === 'area_import') areaImport = { state: 'waiting', reason: 'unavailable' };
        else if (stage === 'standard_import') standardImport = { state: 'waiting', reason: 'unavailable' };
        else if (stage === 'people_import') peopleImport = { state: 'waiting', reason: 'unavailable' };
        else profileFill = { state: 'waiting', reason: 'unavailable' };
        log.warn(`GTD catalog stage=${stage} outcome=waiting reason=unavailable`);
      })
      .finally(() => { if (catalog.scope()) sync.wakeProjection(); }),
    /** Each minute until all seven have finished: try again each import that waits for something other than the owner. */
    async retry() {
      // Obsidian can start after GTD. Until the import succeeds, try again, except while Projects need attention.
      if (!catalog.scope() && catalogImport.state === 'waiting' && catalogImport.reason !== 'projects')
        await importCatalog(retrySignal()).catch(() => undefined);
      // A conversation import that waits for Obsidian is tried again each pass; one that waits for notes the owner must fix
      // is tried again every PROFILE_CHECK_MS.
      if (catalog.scope() && !conversationCatalog.imported() && conversationImport.state !== 'running' &&
          (conversationImport.reason !== 'correspondence' || Date.now() - conversationsCheckedAt >= PROFILE_CHECK_MS))
        await importConversations(retrySignal());
      // Areas that need attention wait for the next start; any other reason is tried again.
      if (catalog.scope() && !areaCatalog.imported() && areaImport.state !== 'running' && areaImport.reason !== 'areas')
        await importAreaCatalog(retrySignal()).catch(() => {
          areaImport = { state: 'waiting', reason: 'unavailable' };
        });
      // A Standard import that waits for Obsidian is tried again each pass; one that waits for notes the owner must fix is
      // tried again every PROFILE_CHECK_MS.
      if (ready.areas() && !areaCatalog.standardsImported() && standardImport.state !== 'running' &&
          (standardImport.reason !== 'standards' || Date.now() - sync.checked.standards >= PROFILE_CHECK_MS))
        await importStandards(retrySignal());
      // People that need attention wait for the next start too.
      if (ready.areas() && !peopleCatalog.imported() && peopleImport.state !== 'running' && peopleImport.reason !== 'people')
        await importPeopleCatalog(retrySignal());
      // A profile copy that waits is tried again each pass: a note that could not be read may read now.
      if (ready.people() && !peopleCatalog.filled() && profileFill.state !== 'running')
        await fillProfiles(retrySignal());
      // The thread links wait only for BB's listing: tried again each pass.
      await importThreadLinks(retrySignal()).catch(() => undefined);
      return { covered: ready.imports(), result: ready.imports() < 7 ? 'waiting' : 'complete' };
    },
  };
}
export type Imports = ReturnType<typeof oneTimeImports>;
