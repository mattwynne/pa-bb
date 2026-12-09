import { createHash } from 'node:crypto';
import type { PeopleSource, Profile } from '../../application/people.ts';
import { personName } from '../../application/people.ts';

/** A People note: the ID and contact it declares, its profile, and a photo's bytes (base64) or one that cannot be opened. */
type Note = { id?: string; contact?: string; organization?: string; bio?: string; photo?: string | 'unavailable'; unreadable?: boolean;
  /** The note's version cannot be checked on its own, as when its properties cannot be parsed exactly. */
  versionless?: boolean };
/** A note's version is its text: whether a photo opens, or which bytes it holds, does not change it. */
const version = (note: Note) => createHash('sha256').update(JSON.stringify({ ...note, photo: note.photo ? 'embedded' : undefined,
  unreadable: undefined, versionless: undefined })).digest('hex');
export const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEtgAAAAASUVORK5CYII=';

/** A synthetic People folder, as GTD's People source. It records every read; it has no way to write. */
export class FakePeopleSource implements PeopleSource {
  notes = new Map<string, Note>();
  reachable = true;
  /** Paths of the notes whose whole profile was read, and how many versions were checked. */
  profileReads: string[] = [];
  versionChecks = 0;
  /** When set, a profile read takes the note as it is, then waits for this before answering. */
  hold?: Promise<void>;
  private check() { if (!this.reachable) throw new Error('The People source cannot be reached'); }
  async readPeople() {
    this.check();
    return { complete: true, notes: [...this.notes].map(([path, note]) => ({ path, id: note.id ?? null, contact: note.contact ?? null })) };
  }
  async noteVersion(path: string) {
    this.check();
    this.versionChecks++;
    // Renaming keeps a note's text, and so its version.
    const note = this.notes.get(path);
    if (note?.versionless) throw new Error('The version cannot be checked');
    return note ? version(note) : null;
  }
  async readProfile(path: string): Promise<Profile & { version: string }> {
    this.check();
    const note = this.notes.get(path);
    if (!note || note.unreadable) throw new Error('The note cannot be read');
    this.profileReads.push(path);
    const read = { ...note };
    await this.hold;
    return this.profile(path, read);
  }
  private profile(path: string, note: Note): Profile & { version: string } {
    return { version: version(note), name: personName(path),
      organization: note.organization ?? null, bio: note.bio ?? null,
      photo: note.photo && note.photo !== 'unavailable' ? { mime: 'image/png', base64: note.photo, path: path.replace(/\.md$/, '.png'), source: null } : null,
      photoUnavailable: note.photo === 'unavailable' };
  }
}
