import { GtdError } from '../domain/errors.ts';
import { bioAffiliation } from '../domain/people.ts';
import type { PeopleCommands, PeopleProfiles } from './people.ts';

type Ref = { source: string; id: string };
/** Which part of the one-time import GTD waits for, as the People doors answer it. */
type Waiting = { stage: 'projects' | 'areas' | 'people' | 'profiles' | 'standards' | 'correspondence'; reason: string; categories: string[] };
/** The GTD settings a People command reads. */
export type PersonConfig = { vaultId?: string; gravatarEnabled?: boolean; braveImageKey?: string };

/** What the People operations need: GTD's People and their copies, the import, the settings and the page links. */
export type PeoplePorts = {
  ready: { people(): boolean; profiles(): boolean };
  /** Which part of the one-time import waits, and why. */
  waiting(): Waiting;
  people: PeopleCommands; profiles: PeopleProfiles;
  /** The source GTD's catalog reads. */
  scope(): { source: string } | undefined;
  settings(): Promise<PersonConfig>;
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
  return { findPerson, read, portrait };
}
export type PeopleOperations = ReturnType<typeof peopleOperations>;
