import { photoMime } from '../application/people.ts';
import { createHash, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { noteOperationId } from '../core/operation-id.ts';
import { isPersonNotePath } from '../core/relationships.ts';
import { enclosingArea } from '../core/area-presentation.ts';
import { type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { ObsidianBackend, relativeFolder, vaultRpc } from '../adapters/obsidian.ts';
import { scopeFor, type Config } from '../adapters/settings.ts';
import { avatarLookup, avatarSave, avatarSaved, bioResearch, bioSave, bioSaved, bioText, peopleListInput, peopleResolveInput, personReference } from '../person-contract.ts';
import { PersonLookup } from '../core/person-lookup.ts';
import { researchPersonBio } from '../core/person-bio.ts';
import { bioAffiliation, publicReferences, safeCitation } from '../core/person-profile.ts';
import { reference } from '../contract.ts';
import { obsidianNoteHref, panelHref, recordDestination } from '../app-routes.ts';
import { GtdError, safeError } from '../core/model.ts';
import type { Gtd } from './compose.ts';
import { toolText, type Handlers } from './answers.ts';

export function personSurface(guarded: BbPluginApi, gtd: Gtd) {
  const { settings, choices, writes, catalog, areaCatalog, peopleCatalog, ready, localProject, localArea, peopleFolder, people, profiles, configured, backendFor, imports, dependencies } = gtd;
  const personToolNames = ['gtd_read_person', 'gtd_lookup_person_avatar', 'gtd_save_person_avatar', 'gtd_draft_person_bio',
    'gtd_list_people', 'gtd_list_person_relationships'] as const;
  const lookup = new PersonLookup(dependencies?.avatarFetch ?? fetch, (stage, category) => guarded.log.warn(`GTD avatar_${stage} ${category}`),
    Date.now, dependencies?.publicRead);
  /** A Person by ID or by any path their note has had, or a People note GTD has not seen yet. */
  const findPerson = (id: string) => ready.people() ? people.find(id) : undefined;
  /** The note a command reads or writes. A person whose note has gone, or another person's note replaced, has none. */
  const personTarget = ({ source, id }: z.infer<typeof personReference>, config: Config) => {
    const [vaultId, ...path] = (config.vaultId ?? '').split('/');
    const root = path.join('/');
    const person = findPerson(id);
    const note = person?.path ?? id;
    if (person && (peopleCatalog.store.byPath(note)?.id !== person.id || profiles.view(person.id, false)?.problem === 'note_missing'))
      throw new GtdError('invalid_source', 'note_missing');
    if (source !== vaultId || !relativeFolder.safeParse(note).success ||
        !isPersonNotePath(note, posix.join(root, 'People'))) throw new GtdError('invalid_source');
    return { vaultId, root, path: note };
  };
  const personSettings = (config: Config) => createHash('sha256').update(JSON.stringify([
    config.vaultId, config.gravatarEnabled, config.braveImageKey,
  ])).digest('hex');
  /** A command reads the person's note now; a version newer than GTD's copy brings the copy up to it. */
  const readPersonNote = async (ref: z.infer<typeof personReference>, config: Config, signal: AbortSignal) => {
    const target = personTarget(ref, config);
    const read = await new ObsidianBackend(guarded.sdk, scopeFor(config)).readPerson(target.path, signal, true);
    const personId = findPerson(ref.id)?.id;
    if (personId) profiles.seen(personId, target.path, read.profile);
    const photoContext = bioAffiliation(read.profile.bio ?? undefined) ?? read.profile.organization ?? undefined;
    return { ...read, photoContext };
  };
  /** After a save, or a save refused because the note changed, copy the note as it is now. */
  const recopy = (ref: z.infer<typeof personReference>, path: string, config: Config, change: Parameters<typeof profiles.saved>[2] = {}) => {
    const personId = findPerson(ref.id)?.id;
    return personId ? profiles.saved(personId, path, change,
      () => new ObsidianBackend(guarded.sdk, scopeFor(config)).readProfile(path, AbortSignal.timeout(15_000))) : Promise.resolve();
  };
  // A copy GTD has not made yet has no version, so a save against it is refused as changed and copies the note.
  const noVersion = '0'.repeat(64);
  const person = (ref: z.infer<typeof personReference>, photo: boolean) => {
    const found = ref.source === catalog.scope()?.source ? findPerson(ref.id) : undefined;
    const view = found && profiles.view(found.id, photo);
    if (!view) throw new GtdError('invalid_source');
    return view;
  };
  /** A person's page, from GTD's copy of their profile only. */
  const readPerson = async (ref: z.infer<typeof personReference>, signal: AbortSignal) => {
    try {
      if (!ready.profiles()) return { waiting: imports.waitingState() };
      const config = await settings.get();
      const { person: found, problem, profile } = person(ref, true);
      const name = profile?.name ?? found.name;
      const organization = profile?.organization ?? undefined;
      const bio = profile?.bio ?? undefined;
      const photoContext = bioAffiliation(bio) ?? organization;
      const initials = name.trim().split(/\s+/u).slice(0, 2).map(word => [...word][0]).join('').toLocaleUpperCase();
      const photo = profile?.photo;
      const location = problem !== 'note_missing' && choices.vaults.find(vault => vault.selection === config.vaultId);
      const obsidianHref = location && obsidianNoteHref(found.path, { vault: location.name, root: location.root });
      return { name, ...(organization ? { organization } : {}), ...(bio ? { bio } : {}), ...(photoContext ? { photoContext } : {}),
        initials, version: profile?.version ?? noVersion,
        avatar: photo ? { path: photo.path, mime: photo.mime, base64: photo.base64, ...(photo.source ? { source: photo.source } : {}) } : null,
        ...(profile?.photoUnavailable ? { avatarUnavailable: true as const } : {}),
        ...(problem === 'note_missing' ? { noteMissing: true as const } : {}),
        href: panelHref(recordDestination('people', ref.source, found.id)), ...(obsidianHref ? { obsidianHref } : {}) };
    } catch {
      if (!signal.aborted) guarded.log.warn('GTD person_read unavailable');
      throw new Error('Could not open this person.');
    }
  };
  const readPersonPortrait = (ref: z.infer<typeof personReference>) => {
    if (!ready.profiles()) return null;
    const photo = person(ref, true).profile?.photo;
    return photo ? { mime: photo.mime, base64: photo.base64 } : null;
  };
  /** The Projects and Areas whose roles count as an Area's: the Area and every Project filed in it or its child Areas. */
  const areaOwners = (ref: z.infer<typeof reference>) => {
    const area = localArea(ref);
    if (!ready.areas() || !area) throw new GtdError('invalid_source');
    const areas = areaCatalog.listed();
    return [area.area.id, ...catalog.store.list().filter(project => project.areaIds.some(id => enclosingArea(areas, id)?.id === area.area.id))
      .map(project => project.id)];
  };
  /** Every Person GTD has, from their copies, including a person whose note has gone. */
  const listPeople = ({ offset, area }: z.infer<typeof peopleListInput>) => {
    if (!ready.profiles()) return { waiting: imports.waitingState() };
    const filter = area && peopleCatalog.involvedIn(areaOwners(area));
    const listed = profiles.directory().filter(({ person }) => !filter || filter.has(person.id)).map(({ person, problem, profile }) =>
      ({ id: person.id, notePath: person.path, name: profile?.name ?? person.name,
        ...(profile?.organization ? { organization: profile.organization } : {}),
        ...(problem === 'note_missing' ? { noteMissing: true as const } : {}) }));
    listed.sort((a, b) => a.name.localeCompare(b.name) || a.notePath.localeCompare(b.notePath));
    return { source: catalog.scope()!.source, people: listed.slice(offset, offset + 50),
      nextOffset: offset + 50 < listed.length ? offset + 50 : null };
  };
  // Resolve People links from action text to People whose note is there now. Unmatched links stay unresolved.
  const resolvePeople = ({ links }: z.infer<typeof peopleResolveInput>) => {
    if (!ready.profiles()) throw imports.importWaiting();
    const prefix = peopleFolder().slice(0, peopleFolder().lastIndexOf('/') + 1);
    const source = catalog.scope()!.source;
    const resolved = [...new Set(links)].flatMap(link => {
      // As Obsidian lists it: the exact path of the person's note now.
      const found = people.find(prefix + link + '.md');
      const view = found?.path === prefix + link + '.md' && profiles.view(found.id, false);
      if (!view || view.problem === 'note_missing') return [];
      return [{ link, id: found.id, name: view.profile?.name ?? found.name, href: panelHref(recordDestination('people', source, found.id)) }];
    });
    return { source, people: resolved };
  };
  /** The People folder now, for a role change that names a note GTD has not seen. */
  const readDirectory = async (signal: AbortSignal) => {
    const selection = await configured('projectsFolder');
    const directory = await backendFor(selection).readPeople(signal);
    if ((await configured('projectsFolder')).key !== selection.key) throw new GtdError('source_unavailable');
    if (directory.complete) people.reconcile(directory.notes);
    return { complete: directory.complete, notes: new Set(directory.notes.map(note => note.path)) };
  };
  const listPersonRelationships = async (ref: z.infer<typeof personReference>, signal: AbortSignal) => {
    try {
      if (!ready.people()) throw imports.importWaiting();
      // A person whose note has gone keeps their roles; a People note GTD has not seen has none.
      const person = ref.source === catalog.scope()?.source ? findPerson(ref.id) : undefined;
      if (!person) personTarget(ref, await settings.get());
      const relationships = (person ? people.involvedIn(person.id) : []).flatMap(({ ownerId, role }) => {
        const project = localProject({ source: ref.source, id: ownerId })?.project;
        const area = project ? undefined : areaCatalog.resolve(ownerId)?.area;
        const owner = project ?? area;
        return owner ? [{ kind: project ? 'project' as const : 'area' as const, id: owner.id, title: owner.title, role }] : [];
      });
      relationships.sort((a, b) => a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
      return { relationships };
    } catch (error) {
      const { code } = safeError(error, signal);
      if (code !== 'cancelled') guarded.log.warn(`GTD person_relationships ${code}`);
      throw new Error('Could not load related Areas and projects. Check the Obsidian vault and try again.');
    }
  };
  const lookupPersonAvatar = async (input: z.infer<typeof avatarLookup>, signal: AbortSignal) => {
    try {
      const config = await settings.get();
      const { profile, photoContext, email, references } = await readPersonNote(input, config, signal);
      return await lookup.search({ source: input.source, id: input.id, version: profile.version, settings: personSettings(config) },
        { name: profile.name, organization: input.organization ?? photoContext, email, references },
        { gravatarEnabled: config.gravatarEnabled ?? true, braveImageKey: config.braveImageKey }, signal);
    } catch {
      if (!signal.aborted) guarded.log.warn('GTD avatar_lookup unavailable');
      throw new Error('Could not start a photo search for this People note.');
    }
  };
  const savePersonAvatar = (input: z.infer<typeof avatarSave>, signal: AbortSignal) => writes.withWrite(async () => {
    const { operationId, attachmentOperationId, expectedHash } = input;
    const ids = { operationId, attachmentOperationId };
    let dispatched = false;
    try {
      const config = await settings.get();
      const target = personTarget(input, config);
      const selection = input.selection.kind === 'image' ? input.selection : await lookup.selected(input.selection.candidateId,
        { source: input.source, id: input.id, version: expectedHash, settings: personSettings(config) }, signal);
      if (!selection) return { ...ids, outcome: 'not_saved' as const, reason: 'expired' as const };
      if ('state' in selection && selection.state === 'unavailable') return { ...ids, outcome: 'not_saved' as const, reason: 'unavailable' as const };
      if (signal.aborted || personSettings(await settings.get()) !== personSettings(config))
        return { ...ids, outcome: 'not_saved' as const, reason: 'changed' as const };
      dispatched = true;
      const result = avatarSaved.parse(await vaultRpc(guarded.sdk, 'savePersonAvatar', { ...target, ...ids, expectedHash,
        base64: selection.base64, ...(selection.source ? { source: selection.source } : {}) }, signal));
      if (result.operationId !== operationId || result.attachmentOperationId !== attachmentOperationId) throw new Error('receipt');
      // The page shows the saved photo at once; the copy then takes the note as the save left it.
      const mime = photoMime(Buffer.from(selection.base64, 'base64'));
      if (result.outcome === 'saved_locally_pending_sync') await recopy(input, target.path, config, mime && result.attachmentPath
        ? { photo: { mime, base64: selection.base64, path: result.attachmentPath, source: selection.source ?? null }, photoUnavailable: false } : {});
      else if (result.reason === 'changed') await recopy(input, target.path, config);
      return result;
    } catch {
      guarded.log.warn(`GTD avatar_save ${dispatched ? 'uncertain' : 'unavailable'}`);
      return dispatched ? { ...ids, outcome: 'uncertain' as const }
        : { ...ids, outcome: 'not_saved' as const, reason: 'unavailable' as const };
    }
  });
  const research = dependencies?.researchBio ?? researchPersonBio(guarded, dependencies?.publicRead);
  const bioDrafts = new Map<string, { source: string; id: string; version: string; vault: string; expires: number }>();
  const draftPersonBio = async (ref: z.infer<typeof personReference>, signal: AbortSignal) => {
    const request = AbortSignal.any([signal, writes.lifetime]);
    try {
      const config = await settings.get();
      const { profile, photoContext, references } = await readPersonNote(ref, config, request);
      const affiliation = photoContext?.match(/^[\p{L}\p{M} &'’.,()-]+$/u)?.[0];
      const result = bioResearch.parse(await research({ name: profile.name, affiliation, references: publicReferences(references) }, request));
      request.throwIfAborted();
      if (result.outcome === 'insufficient_evidence') return result;
      if (!result.sources.every(source => safeCitation(source.url))) throw new Error('invalid sources');
      const draftId = randomUUID();
      if (bioDrafts.size >= 64) bioDrafts.delete(bioDrafts.keys().next().value!);
      bioDrafts.set(draftId, { ...ref, version: profile.version, vault: config.vaultId, expires: Date.now() + 15 * 60_000 });
      return { ...result, draftId };
    } catch {
      if (!request.aborted) guarded.log.warn('GTD person_bio_draft unavailable');
      return { outcome: 'unavailable' as const };
    }
  };
  const savePersonBio = (input: z.infer<typeof bioSave>, signal: AbortSignal) => writes.withWrite(async () => {
    const { operationId } = input;
    const draft = bioDrafts.get(input.draftId);
    const notSaved = (reason: 'expired' | 'changed' | 'unavailable') => ({ operationId, outcome: 'not_saved' as const, reason });
    let dispatched = false;
    try {
      const config = await settings.get();
      const target = personTarget(input, config);
      if (!draft || draft.expires <= Date.now() || draft.source !== input.source || draft.id !== input.id) return notSaved('expired');
      bioDrafts.delete(input.draftId);
      if (config.vaultId !== draft.vault || signal.aborted) return notSaved('changed');
      dispatched = true;
      const result = bioSaved.parse(await vaultRpc(guarded.sdk, 'savePersonBio',
        { ...target, expectedHash: draft.version, operationId, bio: input.text }, signal));
      if (result.operationId !== operationId) throw new Error('receipt');
      if (result.outcome === 'saved_locally_pending_sync') await recopy(input, target.path, config, { bio: input.text });
      else if (result.reason === 'changed') await recopy(input, target.path, config);
      return result;
    } catch {
      guarded.log.warn(`GTD person_bio_save ${dispatched ? 'uncertain' : 'unavailable'}`);
      return dispatched ? { operationId, outcome: 'uncertain' as const } : notSaved('unavailable');
    }
  });
  guarded.agents.registerTool({
    name: personToolNames[3], parameters: personReference,
    description: 'On request, draft a short public bio for one exact GTD People note. Opens an editable review form with source links. Saves only after the user selects Save bio. Inspect the Obsidian receipt before retrying an unconfirmed save.',
    async execute(input, context) {
      const draft = await draftPersonBio(input, context.signal);
      if (draft.outcome !== 'draft') return { content: [toolText(draft)] };
      try {
        const review = await guarded.ui.requestInput({ threadId: context.threadId, rendererId: 'person-bio',
          title: `Bio for ${posix.basename(input.id, '.md').slice(0, 120)}`, payload: { text: draft.text, sources: draft.sources } },
        { signal: context.signal });
        const text = review.outcome === 'submitted' ? bioText.safeParse(review.value).data : undefined;
        if (!text) return { content: [toolText({ outcome: 'not_saved' })] };
        return { content: [toolText(await savePersonBio({ ...input, draftId: draft.draftId, text, operationId: noteOperationId() }, context.signal))] };
      } catch {
        guarded.log.warn('GTD person_bio_review unavailable');
        return { isError: true, content: [toolText('The bio review did not complete. Open the People note before trying again.')] };
      } finally { bioDrafts.delete(draft.draftId); }
    },
  });
  guarded.agents.registerTool({
    name: personToolNames[0], description: 'Open a person by exact source and Person ID (or People note path) from the People directory or GTD relationships. Shows GTD\'s copy of their profile, with Obsidian offline: the page link, the Obsidian link when their note is there, the photo if any, and the version of the note it was copied from. Until GTD has copied the profiles, says the copy is waiting and why.',
    parameters: personReference, async execute(input, context) {
      try {
        const page = await readPerson(input, context.signal);
        if ('waiting' in page) return { content: [toolText(page)] };
        const { avatar, ...shown } = page;
        return { content: [toolText({ ...shown, avatar: avatar && { path: avatar.path, source: avatar.source } }),
          ...(avatar ? [{ type: 'image' as const, mimeType: avatar.mime, data: avatar.base64 }] : [])] };
      } catch { return { isError: true, content: [toolText('Could not open this person.')] }; }
    },
  });
  guarded.agents.registerTool({
    name: personToolNames[4], parameters: peopleListInput,
    description: 'List every Person GTD has, from its copy of their profiles, each with its Person ID and note path. Complete with Obsidian offline; includes a person whose note has gone, marked noteMissing. To filter, supply an exact Area source and ID from gtd_list_areas. Matches include people with roles in the Area or its assigned projects. Pass nextOffset as offset with the same filter to continue. Until GTD has copied the profiles, says the copy is waiting and why.',
    async execute(input) {
      try { return { content: [toolText(listPeople(input))] }; }
      catch { return { isError: true, content: [toolText('Could not load People.')] }; }
    },
  });
  guarded.agents.registerTool({
    name: personToolNames[5], parameters: personReference,
    description: 'List every Area and project where a person has a role, by exact source and Person ID or People note path. Read-only and complete.',
    async execute(input, context) {
      try { return { content: [toolText(await listPersonRelationships(input, context.signal))] }; }
      catch { return { isError: true, content: [toolText('Could not load related Areas and projects.')] }; }
    },
  });
  guarded.agents.registerTool({
    name: personToolNames[1], description: 'On request, look up photos for an exact People note. Review source pages and thumbnails with the user and obtain their explicit choice before saving. Candidates expire.',
    parameters: avatarLookup, async execute(input, context) {
      try {
        const { candidates, providers, version } = await lookupPersonAvatar(input, context.signal);
        return { content: [toolText({ version, providers, candidates: candidates.map(({ thumbnail, ...candidate }) =>
          ({ ...candidate, ...('url' in thumbnail ? { thumbnail: thumbnail.url } : {}) })) }),
          ...candidates.flatMap(({ thumbnail }) => 'base64' in thumbnail ? [{ type: 'image' as const, mimeType: thumbnail.mime, data: thumbnail.base64 }] : [])] };
      } catch { return { isError: true, content: [toolText('Could not start a photo search.')] }; }
    },
  });
  guarded.agents.registerTool({
    name: personToolNames[2], description: 'Save only the explicitly chosen candidate or supplied PNG, JPEG, GIF or WebP image (base64, up to 1 MiB). Use the reviewed note version and two fresh UUIDs. If unconfirmed, inspect both Obsidian receipts before repeating.',
    parameters: avatarSave, async execute(input, context) {
      try { return { content: [toolText(await savePersonAvatar(input, context.signal))] }; }
      catch { return { isError: true, content: [toolText('GTD is shutting down. Check the People note before trying again.')] }; }
    },
  });
  return { readDirectory, rpc: {
      readPerson(input, context) { return readPerson(input, context.experimental_signal); },
      readPersonPortrait: async input => readPersonPortrait(input),
      listPeople: async input => listPeople(input),
      resolvePeople: async input => resolvePeople(input),
      listPersonRelationships: (input, context) => listPersonRelationships(input, context.experimental_signal),
      draftPersonBio(input, context) { return draftPersonBio(input, context.experimental_signal); },
      savePersonBio(input, context) { return savePersonBio(input, context.experimental_signal); },
      lookupPersonAvatar(input, context) { return lookupPersonAvatar(input, context.experimental_signal); },
      savePersonAvatar(input, context) { return savePersonAvatar(input, context.experimental_signal); },
  } satisfies Partial<Handlers> };
}
export type PeopleSurface = ReturnType<typeof personSurface>;
