import { GtdError, GtdStopping, safeError, TimeLimitReached } from '../domain/errors.ts';
import { bioAffiliation, bioRetryable } from '../domain/people.ts';
import { photoMime, type PeopleCommands, type PeopleProfiles, type PersonEntry, type PhotoMime, type Profile, type RoleChange } from './people.ts';

type Ref = { source: string; id: string };
/** Which part of the one-time import GTD waits for, as the People doors answer it. */
type Waiting = { stage: 'projects' | 'areas' | 'people' | 'profiles' | 'standards' | 'correspondence'; reason: string; categories: string[] };
/** A People note in a vault: the vault, its folder in the vault, and the note's path. */
export type NoteTarget = { vaultId: string; root: string; path: string };
/** The GTD settings a People command reads. */
export type PersonConfig = { vaultId?: string; gravatarEnabled?: boolean; braveImageKey?: string };

/** A People note as a command reads it: its profile and version, and the email and links it may search with. */
export type PersonNote = { profile: Profile & { version: string }; email?: string; references: string[] };
/** The person, note version and settings a photo candidate is offered for. */
type PhotoScope = { source: string; id: string; version: string; settings: string };
type PhotoCandidate = { id: string; provider: 'profile' | 'gravatar' | 'brave'; label: string;
  thumbnail: { url: string } | { mime: PhotoMime; base64: string }; source?: string };
/** Photo candidates for a person, and how each provider answered. */
export type PhotoResults = { version: string; candidates: PhotoCandidate[]; providers: { profiles?: 'no_links' | 'no_match' | 'ready' | 'unavailable';
  contacts: 'unsupported'; gravatar: 'disabled' | 'no_email' | 'no_match' | 'ready' | 'unavailable'; brave: 'unconfigured' | 'no_match' | 'ready' | 'unavailable' } };

/** Obsidian's receipt for a photo save. */
type PhotoSaved = { operationId: string; attachmentOperationId: string; attachmentPath?: string; outcome: 'saved_locally_pending_sync' | 'not_saved' | 'uncertain';
  reason?: 'changed' | 'invalid_section' | 'invalid_image' | 'attachment_conflict' | 'busy' | 'expired' | 'unavailable' };
/** A photo save: the image the owner chose, a candidate or one they supplied, for the note version they reviewed. */
type PhotoSave = Ref & { expectedHash: string; operationId: string; attachmentOperationId: string;
  selection: { kind: 'candidate'; candidateId: string } | { kind: 'image'; base64: string; source?: string } };

/** Obsidian's receipt for a bio save. */
type BioSaved = { operationId: string; outcome: 'saved_locally_pending_sync' | 'not_saved' | 'uncertain'; reason?: 'changed' | 'expired' | 'invalid_section' | 'busy' | 'unavailable' };
/** What bio research answers: a draft with its sources, or too little public evidence. */
type BioResearch = { outcome: 'draft'; text: string; sources: { title: string; url: string }[] } | { outcome: 'insufficient_evidence' };
/** A bio save: the reviewed text of a draft this GTD made. */
type BioSave = Ref & { draftId: string; text: string; operationId: string };

/** What the People operations need: GTD's People and their copies, the import, the settings, the page links and the People notes. */
export type PeoplePorts<C extends PersonConfig = PersonConfig> = {
  ready: { people(): boolean; profiles(): boolean };
  /** Which part of the one-time import waits, and why, as an answer and as an error. */
  waiting(): Waiting; importWaiting(): Error;
  people: PeopleCommands; profiles: PeopleProfiles;
  /** The source GTD's catalog reads, and its People folder. */
  scope(): { source: string } | undefined; peopleFolder(): string;
  /** The Projects and Areas whose roles count as an Area's, or none for an Area GTD does not have. */
  areaOwners(area: Ref): string[] | undefined;
  /** The People with a role on any of these Projects or Areas. */
  involvedIn(ownerIds: string[]): Set<string>;
  settings(): Promise<C>;
  /** The key of the settings a photo candidate is offered under. */
  photoSettings(config: C): string;
  /** People notes in the configured vault. */
  notes: { read(config: C, path: string, signal: AbortSignal): Promise<PersonNote>;
    profile(config: C, path: string, signal: AbortSignal): Promise<Profile & { version: string }>;
    saveAvatar(input: NoteTarget & { operationId: string; attachmentOperationId: string; expectedHash: string; base64: string; source?: string },
      signal: AbortSignal): Promise<PhotoSaved>;
    saveBio(input: NoteTarget & { expectedHash: string; operationId: string; bio: string }, signal: AbortSignal): Promise<BioSaved> };
  /** Research a short public bio from the person's name, affiliation and public links. */
  research(seed: { name: string; affiliation?: string; references: string[] }, signal: AbortSignal): Promise<BioResearch>;
  /** The links in a note that may be sent to research: public pages only, without query strings, at most four. */
  publicLinks(references: string[]): string[];
  /** Whether a draft may cite this page. */
  citable(url: string): boolean;
  newId(): string; now(): number;
  /** Photo candidates from the person's linked profiles, Gravatar and the image search, each within its own time. */
  photos: { search(scope: PhotoScope, input: { name: string; organization?: string; email?: string; references?: string[] },
    config: { gravatarEnabled: boolean; braveImageKey?: string }, signal: AbortSignal): Promise<PhotoResults>;
    /** A candidate offered for this scope, with its image; none once it has expired or was offered for another scope. */
    selected(id: string, scope: PhotoScope, signal: AbortSignal): Promise<{ state: 'ready'; base64: string; source?: string } | { state: 'unavailable' } | null> };
  /** Write admission, whether GTD is shutting down, and GTD's lifetime: aborted once shutdown begins. */
  writes: { withWrite<T>(run: () => Promise<T>): Promise<T>; closing(): boolean; lifetime: AbortSignal };
  /** The Person whose note is, or was, at this path. */
  noteOwner(path: string): string | undefined;
  /** The note a command reads or writes in the configured vault, or none for another source or any other path. */
  noteTarget(vaultSelection: string | undefined, source: string, note: string): NoteTarget | undefined;
  /** The Project or Area a role listing or change names, and whether it is a folder Area; none when GTD has neither. */
  roleTarget(target: Ref & { kind: 'project' | 'area' }): { id: string; folder: boolean } | undefined;
  /** A Project's or Area's hold on its relationships, as the page's status line shows it. */
  hold(id: string): { id: string; reason: string } | undefined;
  /** The notes in the People folder now, with the key of the settings they were listed under, and that key now. */
  peopleNotes: { list(signal: AbortSignal): Promise<{ key: string; complete: boolean; notes: PersonEntry[] }>; key(): Promise<string> };
  /** Record a refused role listing or change by its category. */
  diagnose(stage: 'relationships_read' | 'relationships_write', code: string): void;
  /** The Project or Area a role is on, by kind and title. */
  roleOwner(source: string, ownerId: string): { kind: 'project' | 'area'; id: string; title: string } | undefined;
  links: {
    /** The person's page in the panel. */
    person(source: string, id: string): string;
    /** The note in Obsidian, when the configured vault is one Obsidian offers. */
    note(path: string, vaultSelection: string | undefined): string | undefined;
  };
  warn(line: string): void;
};

/** What every door answers when the roles on a Project or Area cannot be listed. */
export const roleReadError = 'Could not load relationships. Try again shortly.';

// A copy GTD has not made yet has no version, so a save against it is refused as changed and copies the note.
const noVersion = '0'.repeat(64);

/** Each user operation on a person, for every front door that offers it. */
export function peopleOperations<C extends PersonConfig>(ports: PeoplePorts<C>) {
  const { ready, people, profiles } = ports;
  /** A Person by ID or by any path their note has had, or a People note GTD has not seen yet. */
  const findPerson = (id: string) => ready.people() ? people.find(id) : undefined;
  /** The note a command reads or writes. A person whose note has gone, or another person's note replaced, has none. */
  const target = (ref: Ref, config: C) => {
    const found = findPerson(ref.id);
    const note = found?.path ?? ref.id;
    if (found && (ports.noteOwner(note) !== found.id || profiles.view(found.id, false)?.problem === 'note_missing'))
      throw new GtdError('invalid_source', 'note_missing');
    const located = ports.noteTarget(config.vaultId, ref.source, note);
    if (!located) throw new GtdError('invalid_source');
    return located;
  };
  /**
   * A command reads the person's note now; a version newer than GTD's copy brings the copy up to it, unless GTD has begun to
   * shut down by the time the note arrives.
   */
  const readNote = async (ref: Ref, config: C, signal: AbortSignal) => {
    const located = target(ref, config);
    const read = await ports.notes.read(config, located.path, signal);
    const personId = findPerson(ref.id)?.id;
    if (personId && !ports.writes.closing()) profiles.seen(personId, located.path, read.profile);
    const photoContext = bioAffiliation(read.profile.bio ?? undefined) ?? read.profile.organization ?? undefined;
    return { ...read, photoContext };
  };
  /** After a save, or a save refused because the note changed, copy the note as it is now. */
  const recopy = (ref: Ref, path: string, config: C, change: Partial<Profile> = {}) => {
    const personId = findPerson(ref.id)?.id;
    return personId ? profiles.saved(personId, path, change,
      () => ports.notes.profile(config, path, AbortSignal.timeout(15_000))) : Promise.resolve();
  };
  /** A person GTD has, as GTD shows them. */
  const person = (ref: Ref, photo: boolean) => {
    const found = ref.source === ports.scope()?.source ? findPerson(ref.id) : undefined;
    const view = found && profiles.view(found.id, photo);
    if (!view) throw new GtdError('invalid_source');
    return view;
  };
  /** A person's page, from GTD's copy of their profile only. */
  const read = async (ref: Ref, signal: AbortSignal) => {
    try {
      if (!ready.profiles()) return { waiting: ports.waiting() };
      const config = await ports.settings();
      const { person: found, problem, profile } = person(ref, true);
      const name = profile?.name ?? found.name;
      const organization = profile?.organization ?? undefined;
      const bio = profile?.bio ?? undefined;
      const photoContext = bioAffiliation(bio) ?? organization;
      const initials = name.trim().split(/\s+/u).slice(0, 2).map(word => [...word][0]).join('').toLocaleUpperCase();
      const photo = profile?.photo;
      const obsidianHref = problem !== 'note_missing' ? ports.links.note(found.path, config.vaultId) : undefined;
      return { name, ...(organization ? { organization } : {}), ...(bio ? { bio } : {}), ...(photoContext ? { photoContext } : {}),
        initials, version: profile?.version ?? noVersion,
        avatar: photo ? { path: photo.path, mime: photo.mime, base64: photo.base64, ...(photo.source ? { source: photo.source } : {}) } : null,
        ...(profile?.photoUnavailable ? { avatarUnavailable: true as const } : {}),
        ...(problem === 'note_missing' ? { noteMissing: true as const } : {}),
        href: ports.links.person(ref.source, found.id), ...(obsidianHref ? { obsidianHref } : {}) };
    } catch {
      if (!signal.aborted) ports.warn('GTD person_read unavailable');
      throw new Error('Could not open this person.');
    }
  };
  /** A person's photo for a pill or a row, or none: before the profiles are copied, and for a person GTD does not have. */
  const portrait = (ref: Ref) => {
    const found = ready.profiles() && ref.source === ports.scope()?.source ? findPerson(ref.id) : undefined;
    const photo = found && profiles.view(found.id, true)?.profile?.photo;
    return photo ? { mime: photo.mime, base64: photo.base64 } : null;
  };
  /** Every Person GTD has, from their copies, including a person whose note has gone; 50 at a time. */
  const list = ({ offset, area }: { offset: number; area?: Ref }) => {
    if (!ready.profiles()) return { waiting: ports.waiting() };
    const owners = area && ports.areaOwners(area);
    if (area && !owners) throw new GtdError('invalid_source');
    const filter = owners && ports.involvedIn(owners);
    const listed = profiles.directory().filter(({ person }) => !filter || filter.has(person.id)).map(({ person, problem, profile }) =>
      ({ id: person.id, notePath: person.path, name: profile?.name ?? person.name,
        ...(profile?.organization ? { organization: profile.organization } : {}),
        ...(problem === 'note_missing' ? { noteMissing: true as const } : {}) }));
    listed.sort((a, b) => a.name.localeCompare(b.name) || a.notePath.localeCompare(b.notePath));
    return { source: ports.scope()!.source, people: listed.slice(offset, offset + 50),
      nextOffset: offset + 50 < listed.length ? offset + 50 : null };
  };
  /** People links from action text, resolved to People whose note is there now. Unmatched links stay unresolved. */
  const resolve = ({ links }: { links: string[] }) => {
    if (!ready.profiles()) throw ports.importWaiting();
    const prefix = ports.peopleFolder().slice(0, ports.peopleFolder().lastIndexOf('/') + 1);
    const source = ports.scope()!.source;
    const resolved = [...new Set(links)].flatMap(link => {
      // As Obsidian lists it: the exact path of the person's note now.
      const found = people.find(prefix + link + '.md');
      const view = found?.path === prefix + link + '.md' && profiles.view(found.id, false);
      if (!view || view.problem === 'note_missing') return [];
      return [{ link, id: found.id, name: view.profile?.name ?? found.name, href: ports.links.person(source, found.id) }];
    });
    return { source, people: resolved };
  };
  /** Every Area and Project a person has a role on. A person whose note has gone keeps their roles; a People note GTD has not seen has none. */
  const involvement = async (ref: Ref, signal: AbortSignal) => {
    try {
      if (!ready.people()) throw ports.importWaiting();
      const found = ref.source === ports.scope()?.source ? findPerson(ref.id) : undefined;
      if (!found) target(ref, await ports.settings());
      const relationships = (found ? people.involvedIn(found.id) : []).flatMap(({ ownerId, role }) => {
        const owner = ports.roleOwner(ref.source, ownerId);
        return owner ? [{ kind: owner.kind, id: owner.id, title: owner.title, role }] : [];
      });
      relationships.sort((a, b) => a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
      return { relationships };
    } catch (error) {
      const { code } = safeError(error, signal);
      if (code !== 'cancelled') ports.warn(`GTD person_relationships ${code}`);
      throw new Error('Could not load related Areas and projects. Check the Obsidian vault and try again.');
    }
  };
  /**
   * Photo candidates for a person, from their note as it is now. `organization` overrides the affiliation sent to the image
   * search. Once GTD is shutting down a search asks nothing more of Obsidian or any photo service, and says why it stopped.
   */
  const findPhotos = async (input: Ref & { organization?: string }, signal: AbortSignal) => {
    const request = AbortSignal.any([signal, ports.writes.lifetime]);
    const refusal = 'Could not start a photo search for this People note.';
    try {
      if (ports.writes.closing()) throw new GtdStopping();
      const config = await ports.settings();
      const { profile, photoContext, email, references } = await readNote(input, config, request);
      return await ports.photos.search({ source: input.source, id: input.id, version: profile.version, settings: ports.photoSettings(config) },
        { name: profile.name, organization: input.organization ?? photoContext, email, references },
        { gravatarEnabled: config.gravatarEnabled ?? true, braveImageKey: config.braveImageKey }, request);
    } catch (error) {
      if (ports.writes.closing() || ports.writes.lifetime.aborted) throw new GtdStopping(refusal);
      // A note read whose limit ran out has its own line.
      if (!signal.aborted && !(error instanceof TimeLimitReached)) ports.warn('GTD avatar_lookup unavailable');
      throw new Error(refusal);
    }
  };
  /** Save the photo the owner chose into their note, then copy the note. Uncertain once Obsidian was asked and did not confirm. */
  const savePhoto = (input: PhotoSave, signal: AbortSignal) => ports.writes.withWrite(async () => {
    const { operationId, attachmentOperationId, expectedHash } = input;
    const ids = { operationId, attachmentOperationId };
    let dispatched = false;
    try {
      const config = await ports.settings();
      const located = target(input, config);
      // A candidate's image is fetched from its photo service; once GTD is shutting down that request is not sent.
      const selection = input.selection.kind === 'image' ? input.selection : await ports.photos.selected(input.selection.candidateId,
        { source: input.source, id: input.id, version: expectedHash, settings: ports.photoSettings(config) },
        AbortSignal.any([signal, ports.writes.lifetime]));
      if (!selection) return { ...ids, outcome: 'not_saved' as const, reason: 'expired' as const };
      if ('state' in selection && selection.state === 'unavailable') return { ...ids, outcome: 'not_saved' as const, reason: 'unavailable' as const };
      if (signal.aborted || ports.photoSettings(await ports.settings()) !== ports.photoSettings(config))
        return { ...ids, outcome: 'not_saved' as const, reason: 'changed' as const };
      dispatched = true;
      const result = await ports.notes.saveAvatar({ ...located, ...ids, expectedHash,
        base64: selection.base64, ...(selection.source ? { source: selection.source } : {}) }, signal);
      if (result.operationId !== operationId || result.attachmentOperationId !== attachmentOperationId) throw new Error('receipt');
      // The page shows the saved photo at once; the copy then takes the note as the save left it.
      const mime = photoMime(Buffer.from(selection.base64, 'base64'));
      if (result.outcome === 'saved_locally_pending_sync') await recopy(input, located.path, config, mime && result.attachmentPath
        ? { photo: { mime, base64: selection.base64, path: result.attachmentPath, source: selection.source ?? null }, photoUnavailable: false } : {});
      else if (result.reason === 'changed') await recopy(input, located.path, config);
      return result;
    } catch (error) {
      // A save whose limit ran out has its own line, and is uncertain: it may still land.
      if (!(error instanceof TimeLimitReached)) ports.warn(`GTD avatar_save ${dispatched ? 'uncertain' : 'unavailable'}`);
      return dispatched ? { ...ids, outcome: 'uncertain' as const }
        : { ...ids, outcome: 'not_saved' as const, reason: 'unavailable' as const };
    }
  });
  /**
   * Drafts this GTD made, by ID, for the note version they were researched from; each is valid for 15 minutes. A save takes
   * its draft out while it is sent; an answer that the same draft may save again puts it back for another 15 minutes.
   */
  const bioDrafts = new Map<string, { source: string; id: string; version: string; expires: number }>();
  /** Keep a draft as the newest, for 15 minutes from now; GTD keeps at most 64. */
  const keepDraft = (draftId: string, draft: Ref & { version: string }) => {
    bioDrafts.delete(draftId);
    if (bioDrafts.size >= 64) bioDrafts.delete(bioDrafts.keys().next().value!);
    bioDrafts.set(draftId, { source: draft.source, id: draft.id, version: draft.version, expires: ports.now() + 15 * 60_000 });
  };
  /**
   * Research a bio from the note's public details. Only public links leave GTD, and a draft citing any other page is refused.
   * Once GTD is shutting down nothing is asked, and the answer says so.
   */
  const drafting = async (ref: Ref, signal: AbortSignal) => {
    const request = AbortSignal.any([signal, ports.writes.lifetime]);
    try {
      if (ports.writes.closing()) return { outcome: 'shutting_down' as const };
      const config = await ports.settings();
      const { profile, photoContext, references } = await readNote(ref, config, request);
      const affiliation = photoContext?.match(/^[\p{L}\p{M} &'’.,()-]+$/u)?.[0];
      const result = await ports.research({ name: profile.name, affiliation, references: ports.publicLinks(references) }, request);
      request.throwIfAborted();
      if (result.outcome === 'insufficient_evidence') return result;
      if (!result.sources.every(source => ports.citable(source.url))) throw new Error('invalid sources');
      const draftId = ports.newId();
      keepDraft(draftId, { ...ref, version: profile.version });
      return { ...result, draftId };
    } catch (error) {
      if (ports.writes.closing() || ports.writes.lifetime.aborted) return { outcome: 'shutting_down' as const };
      if (!request.aborted && !(error instanceof TimeLimitReached)) ports.warn('GTD person_bio_draft unavailable');
      return { outcome: 'unavailable' as const };
    }
  };
  /** The panel's draft: one stopped because GTD is shutting down is unavailable, as the contract has it. */
  const draftBio = async (ref: Ref, signal: AbortSignal) => {
    const draft = await drafting(ref, signal);
    return draft.outcome === 'shutting_down' ? { outcome: 'unavailable' as const } : draft;
  };
  /**
   * Save a reviewed draft into the note it was researched from, then copy the note. Uncertain once Obsidian was asked and did
   * not confirm. Every save sends the version the draft was researched from, so a save after one that reached the note is
   * refused as changed. A draft whose save was not saved, where saving it again may work, is kept for another 15 minutes.
   */
  const saveBio = (input: BioSave, signal: AbortSignal) => ports.writes.withWrite(async () => {
    const { operationId } = input;
    const notSaved = (reason: 'expired' | 'changed' | 'unavailable') => ({ operationId, outcome: 'not_saved' as const, reason });
    /** The draft, while it is valid for this person. */
    const valid = () => {
      const draft = bioDrafts.get(input.draftId);
      return draft && draft.expires > ports.now() && draft.source === input.source && draft.id === input.id ? draft : undefined;
    };
    let taken: ReturnType<typeof valid>, dispatched = false;
    const answer = <T extends { outcome: string; reason?: string }>(result: T) => {
      if (taken && bioRetryable(result)) keepDraft(input.draftId, taken);
      return result;
    };
    try {
      const config = await ports.settings();
      const located = target(input, config);
      // Taken out while this save is out, so a second save of the same draft at the same time is expired.
      taken = valid();
      if (!taken) return notSaved('expired');
      bioDrafts.delete(input.draftId);
      // The note resolved with today's settings, for the draft's source and reference, is the one it was drafted from.
      if (signal.aborted) return notSaved('changed');
      dispatched = true;
      const result = await ports.notes.saveBio({ ...located, expectedHash: taken.version, operationId, bio: input.text }, signal);
      if (result.operationId !== operationId) throw new Error('receipt');
      if (result.outcome === 'saved_locally_pending_sync') await recopy(input, located.path, config, { bio: input.text });
      else if (result.reason === 'changed') await recopy(input, located.path, config);
      return answer(result);
    } catch (error) {
      if (!(error instanceof TimeLimitReached)) ports.warn(`GTD person_bio_save ${dispatched ? 'uncertain' : 'unavailable'}`);
      if (dispatched) return { operationId, outcome: 'uncertain' as const };
      // Not sent: a draft still valid may be saved again; one that is not can never be.
      taken ??= valid();
      return taken ? answer(notSaved('unavailable')) : notSaved('expired');
    }
  });
  /**
   * Draft a bio, have the owner review it, and save what they submit. While a save is not saved and saving again may work,
   * the review shows them the text they submitted again, with the reason, and saves what they submit next. Any other answer
   * that is not saved shows them their text to copy, and the tool answers once they close it. The draft is forgotten however
   * the review ends. The review answers the submitted text, or none when cancelled, closed or empty; it throws when the form
   * fails. Throws, after its line, when the review or a save does not complete.
   */
  const reviewBio = async (ref: Ref, signal: AbortSignal,
    review: (form: { text: string; sources: { title: string; url: string }[]; notSaved?: BioSaved }) => Promise<string | undefined>,
    operationId: () => string) => {
    const draft = await drafting(ref, signal);
    if (draft.outcome !== 'draft') return draft;
    try {
      let form: Parameters<typeof review>[0] = { text: draft.text, sources: draft.sources };
      for (;;) {
        let text: string | undefined;
        try { text = await review(form); }
        catch (error) {
          // A form showing an answer already given only shows it; the answer stands.
          if (!form.notSaved) throw error;
          ports.warn('GTD person_bio_review unavailable');
          return form.notSaved;
        }
        if (form.notSaved && !bioRetryable(form.notSaved)) return form.notSaved;
        if (!text) return { outcome: 'not_saved' as const };
        const saved = await saveBio({ ...ref, draftId: draft.draftId, text, operationId: operationId() }, signal);
        if (saved.outcome === 'saved_locally_pending_sync') return saved;
        form = { text, sources: draft.sources, notSaved: saved };
      }
    } catch {
      ports.warn('GTD person_bio_review unavailable');
      throw new Error('review incomplete');
    } finally { bioDrafts.delete(draft.draftId); }
  };
  /** The Project or Area whose roles a request names. A folder Area has no roles. */
  const roleOwnerId = (input: Ref & { kind: 'project' | 'area' }) => {
    const owner = ports.roleTarget(input);
    if (!owner || owner.folder) throw new GtdError('invalid_source');
    return owner.id;
  };
  const roleRows = (ownerId: string) => people.involved(ownerId)
    .map(({ person, role }) => ({ person: person.id, name: person.name, notePath: person.path, role }));
  /** Who has which role on a Project or Area, from GTD. Every refusal is the same words, recorded by category. */
  const roles = async (input: Ref & { kind: 'project' | 'area' }, signal: AbortSignal) => {
    try {
      if (!ready.people()) return { state: 'waiting', waiting: ports.waiting() } as const;
      const ownerId = roleOwnerId(input), notUpdated = ports.hold(ownerId);
      return { state: 'ready', peopleFolder: ports.peopleFolder(), relationships: roleRows(ownerId), ...(notUpdated && { notUpdated }) } as const;
    } catch (error) {
      ports.diagnose('relationships_read', safeError(error, signal).code);
      throw new Error(roleReadError);
    }
  };
  /** The People folder now, for a role change that names a note GTD has not seen. */
  const readDirectory = async (signal: AbortSignal) => {
    const directory = await ports.peopleNotes.list(signal);
    if (await ports.peopleNotes.key() !== directory.key) throw new GtdError('source_unavailable');
    if (directory.complete) people.reconcile(directory.notes);
    return { complete: directory.complete, notes: new Set(directory.notes.map(note => note.path)) };
  };
  /** Apply role changes in GTD. A People note GTD has not seen must be in the People folder now, which needs Obsidian. */
  const changeRoles = (input: Ref & { kind: 'project' | 'area'; requestId: string; changes: RoleChange[] }, signal: AbortSignal) => ports.writes.withWrite(async () => {
    try {
      if (!ready.people()) return { outcome: 'not_saved', reason: 'import_waiting' } as const;
      const ownerId = roleOwnerId(input);
      const unseen = people.unseen(input.changes);
      let found: string[] = [];
      if (unseen.length) {
        // GTD catches up with the People folder first, so a new note at an earlier note's path is its own Person.
        const directory = await readDirectory(signal);
        found = unseen.filter(path => directory.notes.has(path));
        if (found.length < unseen.length && !directory.complete) return { outcome: 'not_saved', reason: 'unavailable' } as const;
      }
      const outcome = people.update({ requestId: input.requestId, ownerId, changes: input.changes, found });
      return outcome.state === 'applied' || outcome.state === 'unchanged'
        ? { outcome: outcome.state, relationships: roleRows(ownerId) }
        : { outcome: 'not_saved', reason: outcome.state } as const;
    } catch (error) {
      const { code } = safeError(error, signal);
      // A People listing whose limit ran out has its own line.
      if (!(error instanceof TimeLimitReached)) ports.diagnose('relationships_write', code);
      return { outcome: 'not_saved', reason: code === 'invalid_source' ? 'invalid' : 'unavailable' } as const;
    }
  });
  return { roles, changeRoles, read, portrait, list, resolve, involvement, findPhotos, savePhoto, draftBio, saveBio, reviewBio };
}
export type PeopleOperations = ReturnType<typeof peopleOperations>;
