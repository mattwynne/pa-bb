import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { areaStandardSource, conversationSource, obsidianProjection, obsidianVault, projectionPass, ProjectionHold } from '../adapters/project-obsidian.ts';
import type { sqliteProjectStore } from '../adapters/project-sqlite.ts';
import type { sqliteAreaStore } from '../adapters/area-sqlite.ts';
import type { sqlitePeopleStore } from '../adapters/people-sqlite.ts';
import type { sqliteConversationStore } from '../adapters/conversation-sqlite.ts';
import type { projectActionOwnership } from '../adapters/project-action-ownership.ts';
import { z } from 'zod';
import { ObsidianBackend, rpcDeclined } from '../adapters/obsidian.ts';
import { scopeFor, type SourceSelection } from '../adapters/settings.ts';
import type { AreaStandards, StandardSource } from '../application/areas.ts';
import type { Checks } from '../application/checks.ts';
import type { ProjectConversations } from '../application/correspondence.ts';
import type { inStep } from '../application/in-step.ts';
import type { ProjectionEdits } from '../application/note-edits.ts';
import { keepingPeople, type ListingCopies } from '../application/listings.ts';
import type { UnreadableNotes } from '../application/unreadable-notes.ts';
import { PROFILE_CHECK_MS, type PeopleProfiles } from '../application/people.ts';
import type { Readiness } from './imports.ts';
import type { Writes } from './writes.ts';

type Scope = { source: string; root: string };
export type SyncSources = {
  log: BbPluginApi['log']; projectionSdk: BbPluginApi['sdk']; run: Checks['run']; writes: Writes; sources: SourceSelection; ready: Readiness;
  catalog: ReturnType<typeof sqliteProjectStore>; areaCatalog: ReturnType<typeof sqliteAreaStore>; peopleCatalog: ReturnType<typeof sqlitePeopleStore>;
  conversationCatalog: ReturnType<typeof sqliteConversationStore>; production: ReturnType<typeof projectActionOwnership>;
  standards: AreaStandards; conversations: ProjectConversations; profiles: PeopleProfiles; listings: ListingCopies; unreadable: UnreadableNotes; inStepView: ReturnType<typeof inStep>;
  /** Keeps the projection from overwriting an Area or defer date typed into a note that GTD has not taken in. */
  edits?: ProjectionEdits;
};

/**
 * Keeping Obsidian in step with GTD: the projection that writes what GTD committed, and the refreshes that copy or take
 * in what Obsidian owns. Each records its run as its job through `run`. Obsidian being unavailable changes nothing.
 */
/** How often a held landing note, or a companion folder GTD could not make, is looked at again when the Areas listing has not changed. */
const LANDING_CHECK_MS = 60 * 60_000;
/** The most notes a listing lacks that one look asks Obsidian about. */
const UNLISTED_LIMIT = 32;

export function obsidianSync({ log, projectionSdk, run, writes, sources, ready, catalog, areaCatalog, peopleCatalog, conversationCatalog,
  production, standards, conversations, profiles, listings, unreadable, inStepView, edits }: SyncSources) {
  /** What the projection writes a Project's note with. Before the Area import, a Project's Area references are still paths. */
  const projector = (scope: NonNullable<ReturnType<typeof catalog.scope>>, areas?: typeof areaCatalog) =>
    obsidianProjection(obsidianVault(projectionSdk, scope.source, scope.root), scope,
      { hold: production.holdOwner, rebind: production.rebind, follow: production.follow, attach: production.attach }, catalog.aliasOwner, areas, edits);
  // Obsidian catches up with committed Project state. A failure leaves the Project marked for the next pass.
  let projecting: Promise<void> | undefined;
  let projectAgain = false;
  // A landing note held for something in Obsidian, and a companion folder GTD could not make, are looked at again after a
  // start, when the Areas listing changes, and
  // hourly for a change the listing does not show, such as a note's ID. A hold that stands is logged once.
  let listingChanges = 1, landingsLookedAt = 0, landingsCheckedAt = 0, standingHold = '';
  function wakeProjection() {
    if (writes.closing()) return;
    if (projecting) { projectAgain = true; return; }
    setTimeout(() => void runProjection().catch(() => log.warn('GTD projection outcome=held reason=unavailable')), 0).unref?.();
  }
  function runProjection(signal = AbortSignal.any([writes.lifetime, AbortSignal.timeout(45_000)])): Promise<void> {
    if (writes.closing()) return Promise.resolve();
    const scope = catalog.scope();
    if (!scope) return Promise.resolve();
    if (projecting) return projecting;
    projectAgain = false;
    let more = false;
    projecting = writes.withWrite(async () => void await run('projection', async () => {
      const changes = listingChanges, due = changes !== landingsLookedAt || Date.now() - landingsCheckedAt >= LANDING_CHECK_MS;
      const areas = areaCatalog.imported()
        ? { ...areaCatalog, pending: (limit: number) => areaCatalog.pending(limit, due),
          companions: (limit: number) => areaCatalog.companions(limit, due) } : undefined;
      const project = projector(scope, areas);
      // Roles are projected once People are imported, to the note each Project or Area now has.
      const roles = ready.people() ? {
        pending: (limit: number) => peopleCatalog.pending(limit).map(item => {
          const project = catalog.resolve({ source: scope.source, id: item.ownerId });
          const area = project ? undefined : areaCatalog.resolve(item.ownerId);
          const owner = project ?? area;
          return { ...item, generation: owner?.generation ?? '', path: area?.area.folder ? null : owner?.path ?? null };
        }),
        projected: peopleCatalog.projected, failed: peopleCatalog.failed,
        person: (path: string) => peopleCatalog.store.byPath(path)?.id,
        pendingPeople: peopleCatalog.pendingPeople, personProjected: peopleCatalog.personProjected, personFailed: peopleCatalog.personFailed,
        unreadable: (path: string) => unreadable.unreadable('person', path),
      } : undefined;
      // A People note renamed in Obsidian is followed by the ID it declares before anything is written.
      if (roles) await refreshPeople(scope, signal);
      // An Obsidian edit to a Standard section is taken in before any Standard is written.
      const standardMarks = ready.standards() ? (await refreshStandards(scope, signal), {
        pending: areaCatalog.pendingStandards, delivered: standards.delivered, held: standards.held }) : undefined;
      const pass = await projectionPass(catalog, project, signal, 32, areas, roles, standardMarks, ready.conversations()
        ? { pending: conversationCatalog.pending, delivered: conversations.delivered, held: conversations.held } : undefined);
      more = pass.more;
      if (!more && !signal.aborted) {
        landingsLookedAt = changes;
        if (due) landingsCheckedAt = Date.now();
      }
      inStepView.observe();
      const covered = pass.projects + pass.areas + pass.folders + pass.roles + pass.people + pass.standards + pass.conversations;
      if (!covered) return { covered, result: 'complete' };
      // Only the same Areas held for the same reasons as before: holds that stand, already logged.
      const areaEntries = pass.areas + pass.folders;
      const held = covered === areaEntries && pass.failed === areaEntries && !pass.changed ? pass.areaHolds.join(',') : '';
      if (held && held === standingHold) return { covered, result: 'held' };
      if (areaEntries) standingHold = held;
      log[pass.failed ? 'warn' : 'info'](`GTD projection outcome=${pass.failed ? 'held' : 'complete'} areas=${pass.areas} folders=${pass.folders} projects=${pass.projects} roles=${pass.roles} people=${pass.people} standards=${pass.standards} conversations=${pass.conversations} ` +
        `vault_changes=${pass.changed} failed=${pass.failed}${pass.reasons.length ? ' reasons=' + pass.reasons.join(',') : ''}`);
      return { covered, result: pass.failed ? 'held' : 'complete' };
    })).finally(() => {
      projecting = undefined;
      if (projectAgain || more) wakeProjection();
    });
    return projecting;
  }
  // When the profiles and the Standards were last checked in full; the imports set them when they finish.
  const checked = { profiles: 0, standards: 0 };
  let standardsLogged = false;
  /** Every Area with a note, where its Standard section is read and written. */
  const standardNotes = () => areaCatalog.listed().filter(area => area.notePath?.endsWith('.md'))
    .map(area => ({ id: area.id, title: area.title, path: area.notePath! }));
  /** Each Area note's Standard section, read exactly through the Obsidian plugin. */
  const standardSource = (scope: Scope): StandardSource =>
    areaStandardSource(obsidianVault(projectionSdk, scope.source, scope.root), async signal => {
      const { config } = await sources.configured('areasFolder');
      const { targets } = await new ObsidianBackend(projectionSdk, scopeFor(config)).readListings(signal);
      return targets ? new Set(targets.items.flatMap(item => item.kind === 'note' ? [item.path] : [])) : null;
    });
  /** Every PROFILE_CHECK_MS, take in each Standard section whose note changed. */
  async function refreshStandards(scope: Scope, signal: AbortSignal) {
    // Every pass reads the notes of Areas GTD has not read yet; every note's version is checked every PROFILE_CHECK_MS.
    const due = Date.now() - checked.standards >= PROFILE_CHECK_MS;
    const notes = due ? standardNotes() : standards.unread(standardNotes());
    // The version check every PROFILE_CHECK_MS is the job; a pass that only reads unread notes is not.
    if (!notes.length) return due ? run('standards', () => 0) : undefined;
    return due ? run('standards', readStandards) : readStandards();
    async function readStandards() {
      try {
        const started = performance.now();
        const { takenIn, unread, held, cleared } = await standards.refresh(notes, standardSource(scope), signal);
        if (due) checked.standards = Date.now();
        // A Standard that starts or stops waiting is logged once; a check that finds nothing new is logged only after a start.
        if (!standardsLogged || takenIn || unread || held || cleared) {
          standardsLogged = true;
          log[unread || held ? 'warn' : 'info'](`GTD standard_refresh notes=${notes.length} taken_in=${takenIn} held=${held} ` +
            `cleared=${cleared} unread=${unread} ms=${Math.round(performance.now() - started)}`);
        }
        return { covered: notes.length, result: unread ? 'unread' : held ? 'held' : 'complete' };
      } catch {
        if (!signal.aborted) log.warn('GTD standard_refresh unavailable');
        return { covered: 0, result: 'unavailable' };
      }
    }
  }
  /** Each Project note's three conversation sections, read exactly through the Obsidian plugin. */
  const conversationReader = (scope: Scope & { projectsFolder: string }) => {
    const vault = obsidianVault(projectionSdk, scope.source, scope.root);
    // A listing that is not complete shows no note has gone.
    return conversationSource(vault, signal => vault.inventory([posix.join(scope.root, scope.projectsFolder)], signal)
      .then(({ notes }) => new Set(notes.map(note => note.path)), () => null));
  };
  let conversationsLogged = false;
  /**
   * Take in the conversation sections of each Project note the TODO audit just read, where the note changed since GTD
   * last wrote or read them.
   */
  async function refreshConversations(seen: { generation: string; version: string }[], auditMs: number, signal: AbortSignal) {
    const scope = catalog.scope();
    if (!scope || !ready.conversations()) return;
    return run('conversations', async () => {
      const notes = seen.flatMap(({ generation, version }) => {
        const project = conversationCatalog.byGeneration(generation);
        return project?.path ? [{ id: project.id, path: project.path, version }] : [];
      });
      try {
        const started = performance.now();
        const { takenIn, unread, held, cleared } = await conversations.refresh(notes, conversationReader(scope), signal);
        // The first check after a start is logged with how long the audit step took; after that, only what changed.
        if (!conversationsLogged || takenIn || unread || held || cleared) {
          conversationsLogged = true;
          log[unread || held ? 'warn' : 'info'](`GTD conversation_refresh notes=${notes.length} audit_ms=${Math.round(auditMs)} ` +
            `taken_in=${takenIn} held=${held} cleared=${cleared} unread=${unread} ms=${Math.round(performance.now() - started)}`);
        }
        return { covered: notes.length, result: unread ? 'unread' : held ? 'held' : 'complete' };
      } catch {
        if (!signal.aborted) log.warn('GTD conversation_refresh unavailable');
        return { covered: 0, result: 'unavailable' };
      }
    });
  }
  // The notes a listing lacks are asked about when they change, and hourly, never every minute: Obsidian logs each
  // conflicted read. A note the latest complete listings mark unreadable is part of what changes, so one corrected, or
  // moved aside by a sync conflict, is asked about again at once. A note the check left out because Obsidian cannot read it
  // is asked about each minute, one call, as before Plan 073: a conflict copy beside it changes nothing a listing shows.
  let unlistedLookedAt = '', unlistedCheckedAt = 0, unlistedStopped = '', unlistedLeftOut: string[] = [];
  /** Whether an unresolved sync conflict holds each note a listing lacks, kept as GTD's copy for the in-step view. */
  async function lookAtUnlisted(signal: AbortSignal) {
    const scope = catalog.scope(), paths = inStepView.unlisted().slice(0, UNLISTED_LIMIT);
    const marked = paths.filter(path => (['project', 'area', 'person'] as const).some(owner => unreadable.unreadable(owner, path)));
    const key = JSON.stringify([scope?.source, paths, marked]);
    if (!scope) return;
    const vault = obsidianVault(projectionSdk, scope.source, scope.root), conflicted: string[] = [], refused: string[] = [];
    if (key === unlistedLookedAt && Date.now() - unlistedCheckedAt < LANDING_CHECK_MS) {
      // Each note left out still refused as before: nothing has changed. Any other answer is looked at in full now.
      for (const path of unlistedLeftOut) {
        const refusedAgain = await vault.note(path, signal).then(() => false, error => {
          signal.throwIfAborted();
          return !(error instanceof ProjectionHold) && rpcDeclined(error);
        });
        if (!refusedAgain) { unlistedLookedAt = ''; break; }
      }
      if (unlistedLookedAt) return;
    }
    // Obsidian refuses a note it cannot read with the words it gives when it cannot read any note (Plan 073): a refused note
    // is left out only when the latest complete listings mark its properties unreadable and a listing of its folder, taken
    // now, still does. Anything else Obsidian could not say stops the check at once, as before: the copy stays as it was,
    // and the next minute looks again.
    const stopped = (reason: string) => {
      if (reason !== unlistedStopped) log.warn(`GTD unlisted_notes outcome=stopped reason=${reason} looked_at=${paths.length} refused=${refused.length}`);
      unlistedStopped = reason;
    };
    for (const path of paths) {
      try { await vault.note(path, signal); } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ProjectionHold && error.reason === 'conflict') conflicted.push(path);
        else if (rpcDeclined(error) && marked.includes(path)) refused.push(path);
        else return stopped(error instanceof z.ZodError ? 'invalid_answer' : rpcDeclined(error) ? 'refused' : 'unavailable');
      }
    }
    if (refused.length) {
      const listed = await vault.inventory([...new Set(refused.map(path => posix.dirname(path)))], signal)
        .then(({ notes }) => new Set(notes.filter(note => note.malformed).map(note => note.path)), () => { signal.throwIfAborted(); return undefined; });
      if (!listed) return stopped('unavailable');
      if (refused.some(path => !listed.has(path))) return stopped('unconfirmed');
    }
    if (unlistedStopped) log.info(`GTD unlisted_notes outcome=checked after=${unlistedStopped}`);
    unlistedStopped = '';
    unlistedLookedAt = key; unlistedCheckedAt = Date.now(); unlistedLeftOut = refused;
    const before = listings.notes('conflicts')?.items ?? [];
    if (listings.copyNotes('conflicts', { source: scope.source, folder: '', items: conflicted })) {
      unreadable.conflicts(before, conflicted);
      log.info(`GTD unlisted_notes looked_at=${paths.length} conflicted=${conflicted.length}${refused.length ? ` unreadable=${refused.length}` : ''}`);
    }
  }
  /** One listing of the Contexts and Areas folders into GTD's copies. An incomplete listing changes nothing. */
  const refreshListings = (signal: AbortSignal) => run('listings', async () => {
    try {
      const { config } = await sources.configured('areasFolder');
      const changed = await listings.refresh(new ObsidianBackend(projectionSdk, scopeFor(config)), signal);
      if (changed.contexts || changed.targets) log.info(`GTD listing_refresh contexts=${changed.contexts} area_targets=${changed.targets}`);
      if (changed.targets) {
        listingChanges++;
        if (projecting) projectAgain = true;
      }
      await lookAtUnlisted(signal);
      const { contexts, areaTargets } = listings.counts();
      return { covered: (contexts ?? 0) + (areaTargets ?? 0), result: 'complete' };
    } catch {
      if (!signal.aborted) log.warn('GTD listing_refresh unavailable');
      return { covered: 0, result: 'unavailable' };
    }
  });
  /**
   * Bring GTD's People up to date with a complete People folder listing, copy anyone who has no copy yet, and every
   * PROFILE_CHECK_MS re-read each note whose version changed.
   */
  const refreshPeople = (scope: Scope, signal: AbortSignal) => run('people_follow', async () => {
    try {
      const { config } = await sources.configured('projectsFolder');
      // The setting names the vault and its folder together; the catalog's scope keeps them apart.
      const selected = scopeFor(config);
      if (selected.vaultId !== scope.source || selected.root !== scope.root) return { covered: 0, result: 'other_scope' };
      const source = keepingPeople(new ObsidianBackend(projectionSdk, selected), listings, paths => unreadable.listed('person', paths));
      const people = () => peopleCatalog.counts().people;
      if (!peopleCatalog.filled()) return { covered: people(), result: await profiles.follow(source, signal) ? 'complete' : 'incomplete' };
      const check = Date.now() - checked.profiles >= PROFILE_CHECK_MS;
      const refresh = async () => {
        const { complete, copied, unread } = await profiles.refresh(source, signal, check);
        if (check && complete && !unread) checked.profiles = Date.now();
        if (copied || unread) log[unread ? 'warn' : 'info'](`GTD people_refresh copied=${copied} unread=${unread}`);
        return { covered: people(), result: !complete ? 'incomplete' : unread ? 'unread' : 'complete' };
      };
      // The version check every PROFILE_CHECK_MS is recorded as its own job.
      return check ? await run('people_versions', refresh) : await refresh();
    } catch {
      if (!signal.aborted) log.warn('GTD people_follow unavailable');
      return { covered: 0, result: 'unavailable' };
    }
  });
  return { projector, wakeProjection, runProjection, checked, standardNotes, standardSource, conversationReader, refreshConversations,
    refreshListings };
}
export type ObsidianSync = ReturnType<typeof obsidianSync>;
