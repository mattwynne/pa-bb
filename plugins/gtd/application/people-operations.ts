import { GtdError, safeError } from '../domain/errors.ts';
import { bioAffiliation } from '../domain/people.ts';
import type { PeopleCommands, PeopleProfiles } from './people.ts';

type Ref = { source: string; id: string };
/** Which part of the one-time import GTD waits for, as the People doors answer it. */
type Waiting = { stage: 'projects' | 'areas' | 'people' | 'profiles' | 'standards' | 'correspondence'; reason: string; categories: string[] };
/** A People note in a vault: the vault, its folder in the vault, and the note's path. */
export type NoteTarget = { vaultId: string; root: string; path: string };
/** The GTD settings a People command reads. */
export type PersonConfig = { vaultId?: string; gravatarEnabled?: boolean; braveImageKey?: string };

/** What the People operations need: GTD's People and their copies, the import, the settings and the page links. */
export type PeoplePorts = {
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
  settings(): Promise<PersonConfig>;
  /** The Person whose note is, or was, at this path. */
  noteOwner(path: string): string | undefined;
  /** The note a command reads or writes in the configured vault, or none for another source or any other path. */
  noteTarget(vaultSelection: string | undefined, source: string, note: string): NoteTarget | undefined;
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

// A copy GTD has not made yet has no version, so a save against it is refused as changed and copies the note.
const noVersion = '0'.repeat(64);

/** Each user operation on a person, for every front door that offers it. */
export function peopleOperations(ports: PeoplePorts) {
  const { ready, people, profiles } = ports;
  /** A Person by ID or by any path their note has had, or a People note GTD has not seen yet. */
  const findPerson = (id: string) => ready.people() ? people.find(id) : undefined;
  /** The note a command reads or writes. A person whose note has gone, or another person's note replaced, has none. */
  const target = (ref: Ref, config: PersonConfig) => {
    const found = findPerson(ref.id);
    const note = found?.path ?? ref.id;
    if (found && (ports.noteOwner(note) !== found.id || profiles.view(found.id, false)?.problem === 'note_missing'))
      throw new GtdError('invalid_source', 'note_missing');
    const located = ports.noteTarget(config.vaultId, ref.source, note);
    if (!located) throw new GtdError('invalid_source');
    return located;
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
  /** A person's photo for a pill or a row, or none. Before the profiles are copied, none. */
  const portrait = (ref: Ref) => {
    if (!ready.profiles()) return null;
    const photo = person(ref, true).profile?.photo;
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
  return { findPerson, target, read, portrait, list, resolve, involvement };
}
export type PeopleOperations = ReturnType<typeof peopleOperations>;
