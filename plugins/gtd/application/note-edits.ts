import type { ProjectOutcome, ProjectState, ProjectStatus } from './projects.ts';

/** The two Project fields the owner can change in the note: its Areas and its defer date. */
export type NoteField = 'area' | 'defer';
export const noteFields: NoteField[] = ['area', 'defer'];
export const noteKey: Record<NoteField, string> = { area: 'area', defer: 'defer-until' };
/**
 * Every field GTD keeps a baseline for: the two the owner types into the note, the note's name (Plan 059), and the
 * status folder it is in (Plan 060).
 */
export type BaselineField = NoteField | 'name' | 'status';
/**
 * A field as GTD last wrote it to the note or took it in: the note's text for it (`null` before GTD first looked) and
 * what it meant. `seen` is the last GTD change GTD knew of when it last found the note unedited. A hold names why an
 * edit was not taken in, and `held` the note's text it is about. `replaced` is the note's text GTD replaced when it last
 * wrote the field, until an edit is taken in: for the status, a Done folder GTD moved the note out of; for an Area or
 * defer date, only counted in the log when it comes back and is taken in (Plan 075).
 */
export type Baseline = { note: string | null; value: string; seen: number; hold: string | null; held: string | null; replaced: string | null };
export interface NoteFieldStore {
  /** The latest GTD change, as a number that only grows. */
  sequence(): number;
  get(id: string, field: BaselineField): Baseline;
  put(id: string, field: BaselineField, baseline: Baseline): void;
  /** The last GTD change to this field of the Project, other than a take-in. 0 for none. */
  changed(id: string, field: BaselineField): number;
  /** Whether GTD itself, not a note, ever gave the Project this title. */
  gave(id: string, title: string): boolean;
  holds(): { id: string; field: BaselineField; hold: string }[];
  /** Record what the note showed for a field when GTD's later change replaced it, forgetting entries from before `expired`. */
  dropped(id: string, field: string, typed: string, at: number, expired: number): void;
  undrop(id: string, field: string): void;
}
/** How long the out-of-step view lists an edit GTD's later change replaced. */
export const droppedMs = 7 * 86_400_000;
/** A field's name in the out-of-step view's list of replaced edits: an open list of words, for the fields to come too. */
const droppedField: Record<BaselineField, string> = { area: 'area', defer: 'defer_date', name: 'name', status: 'status' };
const decode = (text: string) => { try { return decodeURIComponent(text); } catch { return text; } };
/** What the note showed, as the owner reads it: each Area by its name, a date as written, within a short line. */
export function shown(field: NoteField, raw: unknown) {
  const text = field === 'defer' ? (typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '')
    : [raw ?? []].flat(Infinity).filter((ref): ref is string => typeof ref === 'string').map(ref => {
      const target = /^\[[^\]]*\]\(<?([^)>]*)>?\)$/.exec(ref.trim())?.[1] ?? ref.trim().replace(/^\[\[|\]\]$/g, '');
      return decode(target.split('|')[0]!.split('#')[0]!).replace(/\/+$/, '').split('/').pop()!.replace(/\.md$/, '').trim();
    }).filter(name => name).join(', ');
  const characters = Array.from(text);
  return characters.length > 200 ? `${characters.slice(0, 199).join('')}…` : text;
}
/** How a field's references name Areas: by the notes and folders Obsidian has now, and by paths Areas once had. */
export type AreaNames = {
  /** The live note or folder a reference names, if exactly one. */
  lookup(ref: unknown, from: string): string | undefined;
  /** Whether a reference's name or path matches any live note or folder, even ambiguously. */
  live(ref: unknown): boolean;
  /** The Area whose note or folder is at this path now. */
  areaAt(path: string): string | undefined;
  /** The Area ID a live note declares. Throws `ListingBehind` when the note is no longer there. */
  declared(path: string): Promise<string | undefined>;
  /** The Areas that once had a path or name the reference names. */
  former(ref: unknown): string[];
  isArea(id: string): boolean;
};

/** GTD's copy of the Areas folder lists a note Obsidian no longer has: the note is looked at again once the copy catches up. */
export class ListingBehind extends Error { constructor() { super('listing_behind'); } }

/** The note's text for a field, in one form: Areas as a list, a date as written. */
export const canonical = (field: NoteField, raw: unknown) => JSON.stringify(field === 'area' ? [raw ?? []].flat() : raw ?? null);
export const gtdMeaning = (field: NoteField, project: Pick<ProjectState, 'areaIds' | 'deferUntil'>) =>
  field === 'area' ? JSON.stringify([...new Set(project.areaIds)].sort()) : project.deferUntil ?? '';
/** A defer date's meaning: the date, '' for none, or 'unreadable'. */
export function deferMeaning(raw: unknown, valid: (date: string) => boolean) {
  if (raw === undefined || raw === null || raw === '') return '';
  return typeof raw === 'string' && valid(raw.trim()) ? raw.trim() : 'unreadable';
}
/**
 * The Areas a field names: by the live note or folder it links to, an Area's own note under another name, or, for a
 * link nothing live has, a path an Area once had, when that Area is one the Project is already filed in. `plain` is
 * false when GTD would write the link differently to name the same Areas. Never guessed: anything else is 'unmatched'.
 */
export async function areaMeaning(raw: unknown, from: string, names: AreaNames, confirmed: readonly string[]) {
  const ids: string[] = [];
  let plain = true;
  for (const ref of [raw ?? []].flat()) {
    const path = names.lookup(ref, from);
    let id: string | undefined;
    if (path) {
      id = names.areaAt(path);
      if (!id && path.endsWith('.md')) {
        const declared = await names.declared(path);
        id = declared && names.isArea(declared) ? declared : undefined;
        plain = false;
      }
    } else if (!names.live(ref)) {
      const former = [...new Set(names.former(ref))];
      // An earlier name confirms an Area the Project is filed in; it never files the Project anywhere else.
      if (former.length === 1 && confirmed.includes(former[0]!)) id = former[0];
      plain = false;
    }
    if (!id) return { value: 'unmatched', plain: false };
    ids.push(id);
  }
  return { value: JSON.stringify([...new Set(ids)].sort()), plain };
}

type Decision = { kind: 'same' | 'clear' | 'adopt' | 'gtd' | 'standing' } | { kind: 'hold'; reason: string }
  | { kind: 'file'; areaIds: string[] } | { kind: 'defer'; date: string } | { kind: 'wake' };
const hold = (reason: string) => ({ kind: 'hold' as const, reason });
/** A field whose take-in GTD's command refused: more Areas than a Project can have, or a date it does not accept. */
export const refused = (field: NoteField) => field === 'area' ? hold('area_refused') : hold('defer_unreadable');
type Look = { field: NoteField; text: string; meaning: string; baseline: Baseline; gtd: string; changed: number; status: ProjectState['status']; today: string };

/** What to do with one field of a note GTD has just read under its lock. */
export function decide({ field, text, meaning, baseline, gtd, changed, status, today }: Look): Decision {
  if (baseline.note !== null && text === baseline.note) return baseline.hold ? { kind: 'clear' } : { kind: 'same' };
  // Another way of writing what GTD has, or already holds, is no edit.
  if (meaning === baseline.value || meaning === gtd) return { kind: 'adopt' };
  // Both changed it: the change that reached GTD later wins.
  if (changed > baseline.seen) return { kind: 'gtd' };
  if (baseline.hold && baseline.held === text) return { kind: 'standing' };
  // The text GTD last replaced, back in the note, is an edit like any other (Plan 075).
  if (baseline.note === null && baseline.held === null) return field === 'area' ? hold('note_differs_area') : hold('note_differs_defer');
  if (field === 'area') return meaning !== 'unmatched' ? { kind: 'file', areaIds: JSON.parse(meaning) as string[] } : hold('area_unmatched');
  if (meaning === 'unreadable') return hold('defer_unreadable');
  if (status === 'someday' || status === 'done') return !meaning ? { kind: 'adopt' } : hold('defer_status');
  if (status === 'active') return !meaning ? { kind: 'adopt' } : meaning > today ? { kind: 'defer', date: meaning } : hold('defer_passed');
  return !meaning || meaning <= today ? { kind: 'wake' } : { kind: 'defer', date: meaning };
}

/** A note's name as GTD compares names: the file name without `.md`, trimmed, in one Unicode form. */
export const noteName = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '').trim().normalize('NFC');
type NameDecision = { kind: 'same' | 'clear' | 'adopt' | 'standing' | 'take_in' } | { kind: 'hold'; reason: string }
  /** GTD's rename came later. `listed` when GTD knew the name it last wrote, so the replaced name is listed. */
  | { kind: 'gtd'; listed: boolean };
/**
 * What to do with a Project note's name (Plan 059), by slice 19's rules: the name GTD last wrote or took in is no rename,
 * nor is GTD's own title; when both sides renamed, the change that reached GTD later wins.
 */
export function decideName({ name, baseline, title, changed }: { name: string; baseline: Baseline; title: string; changed: number }): NameDecision {
  const text = JSON.stringify(name);
  if (baseline.note !== null && text === baseline.note) return baseline.hold ? { kind: 'clear' } : { kind: 'same' };
  if (name === title.normalize('NFC')) return { kind: 'adopt' };
  if (changed > baseline.seen) return { kind: 'gtd', listed: baseline.note !== null };
  if (baseline.hold && baseline.held === text) return { kind: 'standing' };
  if (baseline.note === null && baseline.held === null) return hold('note_differs_name');
  return { kind: 'take_in' };
}
/** Where a Project note sits (Plan 060): the status its folder means, or a folder of the owner's own. */
export type Place = ProjectStatus | 'own';
/**
 * Rule 7's open question, in one place: after the owner puts a note in a folder of his own, a later status change in GTD
 * moves the note to that status's folder. `false` would leave the note in his folder.
 */
export const statusMovesOwnFolder = true;
type StatusDecision = { kind: 'same' | 'clear' | 'adopt' | 'own' | 'standing' } | { kind: 'hold'; reason: string }
  | { kind: 'gtd'; listed: boolean } | { kind: 'take_in'; status: ProjectStatus };
/**
 * What to do with the folder a Project note is in (Plan 060), by slice 19's rules: the folder GTD last put the note in or
 * took in is no move, nor is the folder for GTD's own status; when both sides changed the status, the change that
 * reached GTD later wins. A folder of the owner's own is no status. A move is taken in only when the folder GTD last knew
 * the note in is still there: otherwise that folder was renamed around the note.
 */
export function decideStatus({ place, baseline, status, changed, folderKept }: { place: Place; baseline: Baseline; status: ProjectStatus;
  changed: number; folderKept: boolean }): StatusDecision {
  if (place === 'own') return changed > baseline.seen && statusMovesOwnFolder ? { kind: 'gtd', listed: false } : { kind: 'own' };
  const text = JSON.stringify(place);
  if (baseline.note !== null && text === baseline.note) return baseline.hold ? { kind: 'clear' } : { kind: 'same' };
  if (place === status) return { kind: 'adopt' };
  if (changed > baseline.seen) return { kind: 'gtd', listed: baseline.note !== null };
  if (baseline.hold && baseline.held === text) return { kind: 'standing' };
  // A folder renamed is not a move, whenever it happened.
  if (!folderKept) return hold('status_folder_renamed');
  // Back in Done after the Project was reopened: it may be an old copy of the note, and Done archives threads, so it is
  // not taken as a move. Any other folder is: a wrong take-in there is a status change the owner can see and undo.
  if (place === 'done' && baseline.replaced === doneText) return hold('status_replaced');
  if (baseline.note === null && baseline.held === null) return hold('note_differs_status');
  return { kind: 'take_in', status: place };
}
/** The Done folder, as the status record keeps it: the folder a reopened Project's note was moved out of. */
const doneText = JSON.stringify('done');
/** The day after a local calendar date. */
export const dayAfter = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
/** A status as the owner reads it, for a move GTD replaced. */
const statusLabel: Record<ProjectStatus, string> = { active: 'Active', deferred: 'Deferred', someday: 'Someday', done: 'Done' };
/** How long a note must stay in the Done folder, seen on two looks, before GTD marks its Project Done. */
export const doneLookMs = 60_000;

/** The title a renamed note gives its Project: its name, or with the lowest number from 2 that is free. */
export function freeTitle(name: string, free: (title: string) => boolean) {
  for (let n = 1; n < 1000; n++) {
    const title = n === 1 ? name : `${name} ${n}`;
    if (free(title)) return title;
  }
}

export type NoteEditPorts = {
  fields: NoteFieldStore;
  project(id: string): ProjectState | undefined;
  transaction<T>(run: () => T): T;
  defer(input: { requestId: string; id: string; date: string }): ProjectOutcome;
  wake(input: { requestId: string; id: string; status: 'active' }): ProjectOutcome;
  /** GTD's status command, as the page's status change and Reopen use it. */
  setStatus(input: { requestId: string; id: string; status: 'active' | 'someday' }): ProjectOutcome;
  /**
   * The page's Done operation, archiving the Project's linked threads with it, except a thread with a running turn.
   * Resolves once the archive has run or failed.
   */
  done(input: { requestId: string; id: string }, signal: AbortSignal): Promise<{ state: string }>;
  file(input: { requestId: string; projectId: string; areaIds: string[] }): ProjectOutcome;
  reproject(generation: string): void;
  /** A Project's generation, to send it to be projected. */
  generation(id: string): string | undefined;
  /** Rename a Project through GTD's one rename operation. */
  rename(input: { requestId: string; id: string; title: string }): ProjectOutcome;
  /** Whether another Project already has this title, compared as GTD's rename compares titles. */
  taken(title: string, except: string): boolean;
  /** Where GTD writes links to an Area. */
  areaPath(id: string): string | undefined;
  today(): string;
  now(): number;
  date(date: string): boolean;
  newId(): string;
  log: { info(message: string): void; warn(message: string): void };
};
export type NoteOwner = { projectId: string; generation: string; path: string };

/**
 * Taking in an Area or defer date the owner typed into a Project note, and keeping the projector from overwriting one
 * GTD has not taken in (Plan 058). The note is read under the owner's lock; each decision and its command commit together.
 */
export function noteEdits(ports: NoteEditPorts) {
  const { fields } = ports;
  const counts = { taken_in: 0, held: 0, gtd_won: 0, stale: 0 };
  // Take-ins of the text GTD's last write of the field replaced, whether an old copy of the note come back or a deliberate put-back.
  const takenBack: Record<NoteField, number> = { area: 0, defer: 0 };
  // The listed text each Project was last looked at for, so a difference that stands is not read every minute.
  const examined = new Map<string, string>();
  const confirmed = (baseline: Baseline) => baseline.value.startsWith('[') ? JSON.parse(baseline.value) as string[] : [];
  const meanings = async (properties: Record<string, unknown>, path: string, names: AreaNames, area: Baseline) => ({
    area: await areaMeaning(properties.area, path, names, confirmed(area)),
    defer: { value: deferMeaning(properties['defer-until'], ports.date), plain: true },
  });

  /** Take in one note's fields, as the scheduled look read it. Returns whether GTD changed anything. */
  async function look(owner: NoteOwner, properties: Record<string, unknown>, names: AreaNames) {
    if (!ports.project(owner.projectId)) return;
    let meaning: Awaited<ReturnType<typeof meanings>>;
    try { meaning = await meanings(properties, owner.path, names, fields.get(owner.projectId, 'area')); }
    catch (error) {
      if (!(error instanceof ListingBehind)) throw error;
      examined.delete(owner.projectId);
      return;
    }
    let stale = false;
    ports.transaction(() => {
      // The note is where GTD last put it: a GTD rename after this is a later change than any rename of the note.
      const name = fields.get(owner.projectId, 'name');
      if (name.note === JSON.stringify(noteName(owner.path))) fields.put(owner.projectId, 'name', { ...name, seen: fields.sequence() });
      for (const field of noteFields) {
        const project = ports.project(owner.projectId)!;
        const baseline = fields.get(project.id, field), text = canonical(field, properties[noteKey[field]]);
        const decision = decide({ field, text, meaning: meaning[field].value, baseline, gtd: gtdMeaning(field, project),
          changed: fields.changed(project.id, field), status: project.status, today: ports.today() });
        // The field changed again in the note: an edit GTD replaced is no longer listed.
        if (baseline.note !== null && text !== baseline.note) fields.undrop(project.id, droppedField[field]);
        const settled = (replaced = baseline.replaced) =>
          fields.put(project.id, field, { note: text, value: meaning[field].value, seen: fields.sequence(), hold: null, held: null, replaced });
        const held = (reason: string) => {
          fields.put(project.id, field, { ...baseline, hold: reason, held: text });
          // A hold that stands is logged once.
          if (baseline.hold === reason) return;
          counts.held++;
          ports.log.warn(`GTD note_fields stage=take_in outcome=held field=${field} reason=${reason}`);
        };
        switch (decision.kind) {
          case 'same': fields.put(project.id, field, { ...baseline, seen: fields.sequence() }); break;
          case 'clear': case 'adopt': settled(); break;
          case 'standing': break;
          case 'gtd': ports.reproject(owner.generation); counts.gtd_won++; break;
          case 'hold': held(decision.reason); break;
          default: {
            const requestId = `obsidian:${ports.newId()}`;
            const outcome = decision.kind === 'file' ? ports.file({ requestId, projectId: project.id, areaIds: decision.areaIds })
              : decision.kind === 'defer' ? ports.defer({ requestId, id: project.id, date: decision.date })
                : ports.wake({ requestId, id: project.id, status: 'active' });
            if (outcome.state !== 'applied' && outcome.state !== 'unchanged') {
              ports.log.warn(`GTD note_fields stage=take_in outcome=refused field=${field} reason=${outcome.state}`);
              held(refused(field).reason);
              break;
            }
            settled(null);
            counts.taken_in++;
            if (text === baseline.replaced) takenBack[field]++;
          }
        }
        // A link GTD would write differently, to the same Areas, is rewritten once in GTD's form.
        if (field === 'area' && ['same', 'clear', 'adopt', 'file'].includes(decision.kind) && !meaning.area.plain) {
          const paths = ports.project(project.id)!.areaIds.map(ports.areaPath);
          stale = paths.every(path => path !== undefined) && text !== canonical('area', paths);
        }
      }
    });
    if (stale) {
      ports.reproject(owner.generation);
      counts.stale++;
    }
  }

  // The name, and the folder, each Project's note was last sent to be looked at under, so one that stands is not looked
  // at every minute.
  const named = new Map<string, string>(), placed = new Map<string, string>();
  // A note GTD has seen in the Done folder once, and when: it marks the Project Done only on a later look, a minute on
  // (Plan 060). Kept in memory, so the first look after GTD starts never marks a Project Done.
  const doneSeen = new Map<string, { path: string; at: number }>();
  /**
   * A note listed under a name, or in a folder, GTD did not write or take in is sent to the projector, which decides on
   * the note itself. A note listed under GTD's own name, or in its own status's folder, never looked at before, is
   * adopted. A note waiting for its second look in the Done folder is sent each minute. A copy sharing the ID is the
   * projector's to hold.
   */
  function renamed(notes: { path: string; properties: Record<string, unknown> }[], place: (path: string) => Place | null) {
    const listed = new Map<string, string[]>();
    for (const { path, properties } of notes) if (typeof properties.id === 'string')
      listed.set(properties.id, [...listed.get(properties.id) ?? [], path]);
    ports.transaction(() => {
      for (const [id, paths] of listed) {
        const project = ports.project(id);
        if (!project || paths.length !== 1) continue;
        let send = false;
        const name = noteName(paths[0]!), text = JSON.stringify(name), baseline = fields.get(id, 'name');
        if (text === baseline.note || text === baseline.held) named.delete(id);
        else if (baseline.note === null && baseline.held === null && name === project.title.normalize('NFC'))
          fields.put(id, 'name', { note: text, value: project.title, seen: fields.sequence(), hold: null, held: null, replaced: null });
        else if (named.get(id) !== text) {
          named.set(id, text);
          send = true;
        }
        const where = place(paths[0]!), status = fields.get(id, 'status'), at = JSON.stringify(where);
        // A note waiting for its second look in Done is looked at each minute while the listing still shows it there.
        if (doneSeen.has(id) && where === 'done') send = true;
        else if (doneSeen.delete(id)) send = true;
        else if (where === null || at === status.note || at === status.held) placed.delete(id);
        else if (status.note === null && status.held === null && where === project.status)
          fields.put(id, 'status', { note: at, value: project.status, seen: fields.sequence(), hold: null, held: null, replaced: null });
        else if (placed.get(id) !== at) {
          placed.set(id, at);
          send = true;
        }
        const generation = send ? ports.generation(id) : undefined;
        if (generation) ports.reproject(generation);
      }
    });
  }
  const statusCounts = { held: 0, note_differs_status: 0, status_folder_renamed: 0, status_replaced: 0 };
  /** Record a folder GTD did not take as a move, counting a hold once when it starts. */
  function holdStatus(project: ProjectState, place: Place, reason: string) {
    const baseline = fields.get(project.id, 'status');
    fields.put(project.id, 'status', { ...baseline, hold: reason, held: JSON.stringify(place) });
    if (baseline.hold === reason) return;
    statusCounts.held++;
    if (reason in statusCounts) statusCounts[reason as keyof typeof statusCounts]++;
  }
  /** Record the folder a moved note is in as taken in, and the note's defer date as GTD's starting point for that field. */
  function settleStatus(id: string, status: ProjectStatus, properties: Record<string, unknown>) {
    fields.undrop(id, droppedField.status);
    // A move out of Done reopens the Project: until its status changes again, the note back in Done is held.
    const reopened = fields.get(id, 'status').note === doneText && status !== 'done' ? doneText : null;
    fields.put(id, 'status', { note: JSON.stringify(status), value: status, seen: fields.sequence(), hold: null, held: null, replaced: reopened });
    // The status writes or removes the date: whatever the note shows for it now is GTD's to change.
    const raw = properties[noteKey.defer];
    fields.undrop(id, droppedField.defer);
    fields.put(id, 'defer', { note: canonical('defer', raw), value: deferMeaning(raw, ports.date), seen: fields.sequence(), hold: null,
      held: null, replaced: null });
    ports.log.info(`GTD note_fields stage=projection outcome=taken_in field=status to=${status}`);
  }
  /** Record a name GTD could not take in, logging a hold once when it starts. */
  function holdName(project: ProjectState, name: string, reason: string) {
    const baseline = fields.get(project.id, 'name');
    fields.put(project.id, 'name', { ...baseline, hold: reason, held: JSON.stringify(name) });
    if (baseline.hold !== reason) ports.log.warn(`GTD note_fields stage=projection outcome=held field=name reason=${reason}`);
  }

  return {
    look,
    /**
     * The Projects whose listed fields differ from what GTD last wrote, took in or held, and that GTD has not looked at
     * for these values yet, up to `limit`. The listing only says where to look: the decision is made on the note itself.
     */
    urgent(notes: { path: string; properties: Record<string, unknown> }[], limit: number, place: (path: string) => Place | null = () => null) {
      // Every note listed with a Project's ID counts, so a copy that shares the ID is looked at once, not every minute.
      const listed = new Map<string, string[][]>();
      for (const { properties } of notes) {
        const id = properties.id;
        if (typeof id === 'string' && ports.project(id))
          listed.set(id, [...listed.get(id) ?? [], noteFields.map(field => canonical(field, properties[noteKey[field]]))]);
      }
      renamed(notes, place);
      const found: string[] = [];
      for (const [id, copies] of listed) {
        if (found.length >= limit) break;
        const key = JSON.stringify(copies.map(texts => texts.join('|')).sort());
        const differs = copies.some(texts => noteFields.some((field, i) => {
          const baseline = fields.get(id, field);
          // A note GTD has never looked at is the rotation's.
          return (baseline.note !== null || baseline.held !== null) && texts[i] !== baseline.note && texts[i] !== baseline.held;
        }));
        if (!differs) { examined.delete(id); continue; }
        if (examined.get(id) === key) continue;
        examined.set(id, key);
        found.push(id);
      }
      return found;
    },
    /** One line for the pass, with counts only, when anything happened. */
    passed() {
      if (Object.values(counts).some(Boolean))
        ports.log.info(`GTD note_fields stage=take_in ${Object.entries(counts).map(([key, value]) => `${key}=${value}`).join(' ')}`);
      for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] = 0;
      for (const field of noteFields) if (takenBack[field]) {
        ports.log.info(`GTD note_fields stage=take_in outcome=taken_in_replaced field=${field} count=${takenBack[field]}`);
        takenBack[field] = 0;
      }
    },
    /** The projector's side: which fields it may write, and the baseline once it has. */
    projection: {
      mark: () => fields.sequence(),
      /**
       * Of the fields the projector would change, those it may: a field the note still means as GTD last wrote or took
       * in, one already meaning what GTD has, and one GTD changed after GTD last found the note unedited.
       */
      async allowed(project: ProjectState, path: string, properties: Record<string, unknown>, touched: NoteField[], names: AreaNames) {
        const area = fields.get(project.id, 'area');
        const meaning = await meanings(properties, path, names, area);
        const dropped: NoteField[] = [];
        const allowed = touched.filter(field => {
          const baseline = fields.get(project.id, field), text = canonical(field, properties[noteKey[field]]);
          const value = meaning[field].value;
          const edited = (baseline.note === null || text !== baseline.note) && value !== baseline.value && value !== gtdMeaning(field, project);
          if (!edited) return true;
          if (fields.changed(project.id, field) <= baseline.seen) return false;
          ports.log.info(`GTD note_fields stage=projection outcome=dropped field=${field}`);
          // Listed only when GTD knows what it last wrote and the note shows something else: not GTD's own unwritten value.
          if (baseline.note !== null && text !== baseline.note) dropped.push(field);
          return true;
        });
        return { allowed, dropped };
      },
      /**
       * Record what GTD wrote, and the note's text it replaced (`before`, for a note that was there), for the log's count
       * of replaced text taken back in. A date GTD added or removed moved the note to another status folder, so only a
       * date it changed counts.
       */
      written(project: ProjectState, written: Partial<Record<NoteField, unknown>>, mark: number, before?: Record<string, unknown>,
        dropped: NoteField[] = []) {
        for (const field of noteFields) if (field in written) {
          // GTD changed the field: an edit it replaced now is listed, and one it replaced before is not.
          if (before && dropped.includes(field)) {
            const at = ports.now();
            fields.dropped(project.id, droppedField[field], shown(field, before[noteKey[field]]), at, at - droppedMs);
          } else fields.undrop(project.id, droppedField[field]);
          const old = before?.[noteKey[field]];
          const replaced = before && (field === 'area' || (old !== undefined && old !== null && old !== '' && written[field] !== undefined))
            ? canonical(field, old) : null;
          fields.put(project.id, field, { note: canonical(field, written[field]), value: gtdMeaning(field, project), seen: mark, hold: null,
            held: null, replaced });
        }
      },
      /** A held field the note already shows as GTD has it is in step again, so its notice clears without a look. */
      inStep(project: ProjectState, properties: Record<string, unknown>, inStep: NoteField[]) {
        for (const field of inStep) {
          const baseline = fields.get(project.id, field);
          if (baseline.hold) fields.put(project.id, field, { ...baseline, note: canonical(field, properties[noteKey[field]]),
            value: gtdMeaning(field, project), seen: fields.sequence(), hold: null, held: null });
        }
      },
      /** What to do with the name of a Project's note, found by its ID under the owner's lock. */
      name(project: ProjectState, name: string) {
        const decision = decideName({ name, baseline: fields.get(project.id, 'name'), title: project.title, changed: fields.changed(project.id, 'name') });
        // A name GTD itself gave the Project, still on the note after a move that did happen, is not the owner's to list.
        return decision.kind === 'gtd' && decision.listed && fields.gave(project.id, name) ? { kind: 'gtd' as const, listed: false } : decision;
      },
      holdName,
      /** The note still shows the name GTD last wrote, as read when `mark` was the latest change: GTD's changes up to it are seen. */
      saw(project: ProjectState, mark: number | undefined) {
        const baseline = fields.get(project.id, 'name');
        if (mark !== undefined && mark > baseline.seen) fields.put(project.id, 'name', { ...baseline, seen: mark });
      },
      /**
       * Take a note's name in as the Project's, through GTD's rename, numbered when another Project has it or `free` says
       * its path is taken. Returns the renamed Project; undefined when GTD cannot give it that name, which is held; or
       * 'changed' when the Project changed since the decision, so nothing is taken in and the next pass decides again.
       */
      takeName(project: ProjectState, name: string, free: (title: string) => boolean): ProjectState | undefined | 'changed' {
        return ports.transaction(() => {
          const now = ports.project(project.id);
          if (!now || now.title !== project.title || decideName({ name, baseline: fields.get(now.id, 'name'), title: now.title, changed: fields.changed(now.id, 'name') }).kind !== 'take_in') return 'changed' as const;
          const title = freeTitle(name, candidate => !ports.taken(candidate, project.id) && free(candidate));
          const outcome = title === undefined ? { state: 'invalid' as const }
            : ports.rename({ requestId: `obsidian:${ports.newId()}`, id: project.id, title });
          if (outcome.state !== 'applied' && outcome.state !== 'unchanged') {
            holdName(project, name, hold('name_unusable').reason);
            return;
          }
          fields.undrop(project.id, droppedField.name);
          fields.put(project.id, 'name', { note: JSON.stringify(name), value: outcome.project.title, seen: fields.sequence(), hold: null,
            held: null, replaced: null });
          ports.log.info(`GTD note_fields stage=projection outcome=taken_in field=name numbered=${outcome.project.title === name ? 0 : 1}`);
          return outcome.project;
        });
      },
      /**
       * Record the name GTD gave the note or found it already has. `replaced` is a name of the owner's that GTD's later
       * rename replaced, listed for seven days.
       */
      named(project: ProjectState, name: string, mark: number, replaced?: string) {
        const at = ports.now();
        if (replaced !== undefined) {
          ports.log.info('GTD note_fields stage=projection outcome=dropped field=name');
          fields.dropped(project.id, droppedField.name, replaced, at, at - droppedMs);
        }
        const baseline = fields.get(project.id, 'name');
        const text = JSON.stringify(noteName(`${name}.md`));
        if (baseline.note === text && !baseline.hold && replaced === undefined) return;
        // GTD wrote another name since: a name it replaced before is no longer listed.
        if (replaced === undefined) fields.undrop(project.id, droppedField.name);
        fields.put(project.id, 'name', { note: text, value: project.title, seen: Math.max(mark, baseline.note === text ? baseline.seen : 0),
          hold: null, held: null, replaced: null });
      },
      /** What to do with the folder of a Project's note, found by its ID under the owner's lock. */
      status(project: ProjectState, place: Place, folderKept: boolean) {
        const decision = decideStatus({ place, baseline: fields.get(project.id, 'status'), status: project.status,
          changed: fields.changed(project.id, 'status'), folderKept });
        if (decision.kind !== 'take_in' || decision.status !== 'done') doneSeen.delete(project.id);
        // A note back in a folder of the owner's own after a held move: the folder it is in is no longer held.
        const baseline = fields.get(project.id, 'status');
        if (decision.kind === 'own' && baseline.hold) fields.put(project.id, 'status', { ...baseline, hold: null, held: null });
        return decision;
      },
      holdStatus,
      /** The note is still in the folder GTD last put it in, as read when `mark` was the latest change: GTD's changes up to it are seen. */
      sawStatus(project: ProjectState, mark: number | undefined) {
        const baseline = fields.get(project.id, 'status');
        if (mark !== undefined && mark > baseline.seen) fields.put(project.id, 'status', { ...baseline, seen: mark });
      },
      /**
       * Take a note's folder in as its Project's status, through the commands the page's status change, Defer and Reopen
       * use, or for Done through the page's Done operation, which archives the Project's linked threads. Into Deferred
       * the date is the note's own when it is a future date GTD can read, and otherwise tomorrow. Done is taken in only
       * on a look at least a minute after the first that found the note there. Returns the changed Project; 'waiting'
       * for that later look; or 'changed' when the Project or the decision changed since, so the next pass decides again.
       */
      async takeStatus(project: ProjectState, status: ProjectStatus, path: string, properties: Record<string, unknown>,
        signal: AbortSignal): Promise<ProjectState | 'waiting' | 'changed'> {
        const id = project.id;
        // Decided again just before the command, with nothing awaited in between.
        const still = () => {
          const now = ports.project(id);
          const decision = now && decideStatus({ place: status, baseline: fields.get(id, 'status'), status: now.status,
            changed: fields.changed(id, 'status'), folderKept: true });
          return now?.status === project.status && decision?.kind === 'take_in';
        };
        if (status === 'done') {
          const seen = doneSeen.get(id), now = ports.now();
          if (!seen || seen.path !== path) { doneSeen.set(id, { path, at: now }); return 'waiting'; }
          if (now - seen.at < doneLookMs) return 'waiting';
          if (!still()) return 'changed';
          doneSeen.delete(id);
          const outcome = await ports.done({ requestId: `obsidian:${ports.newId()}`, id }, signal);
          if (outcome.state !== 'applied' && outcome.state !== 'unchanged') return 'changed';
          ports.transaction(() => settleStatus(id, 'done', properties));
          return ports.project(id) ?? 'changed';
        }
        return ports.transaction(() => {
          if (!still()) return 'changed' as const;
          const requestId = `obsidian:${ports.newId()}`, today = ports.today();
          const raw = properties[noteKey.defer], typed = typeof raw === 'string' ? raw.trim() : '';
          const outcome = status === 'deferred'
            ? ports.defer({ requestId, id, date: ports.date(typed) && typed > today ? typed : dayAfter(today) })
            : ports.setStatus({ requestId, id, status });
          if (outcome.state !== 'applied' && outcome.state !== 'unchanged') return 'changed' as const;
          settleStatus(id, status, properties);
          return outcome.project;
        });
      },
      /**
       * Record the folder GTD put the note in or found it already in. `replaced` is a status folder the owner moved the
       * note to that GTD's later status change replaced, listed for seven days.
       */
      placed(project: ProjectState, place: Place | null, mark: number, replaced?: Place, from?: Place | null) {
        const at = ports.now();
        if (replaced !== undefined && replaced !== 'own') {
          ports.log.info('GTD note_fields stage=projection outcome=dropped field=status');
          fields.dropped(project.id, droppedField.status, statusLabel[replaced], at, at - droppedMs);
        }
        const baseline = fields.get(project.id, 'status'), text = JSON.stringify(place);
        if (baseline.note === text && !baseline.hold && replaced === undefined) return;
        if (replaced === undefined) fields.undrop(project.id, droppedField.status);
        // The note left Done, where GTD found it this pass or last recorded it, reopening the Project: a note found in Done
        // again may be an old copy come back. Any other change of folder ends that.
        const left = (from === 'done' || baseline.note === doneText) && text !== doneText ? doneText
          : baseline.note === text ? baseline.replaced : null;
        fields.put(project.id, 'status', { note: text, value: project.status, seen: Math.max(mark, baseline.note === text ? baseline.seen : 0),
          hold: null, held: null, replaced: left });
      },
      /** One line for the projector's pass, with counts only, when a folder began to be held. */
      flush() {
        if (statusCounts.held) ports.log.warn(`GTD note_fields stage=projection outcome=held field=status ${Object.entries(statusCounts)
          .map(([key, value]) => `${key}=${value}`).join(' ')}`);
        for (const key of Object.keys(statusCounts) as (keyof typeof statusCounts)[]) statusCounts[key] = 0;
      },
      /** Each held field's reason, by Project. */
      holds() {
        const held = new Map<string, Partial<Record<BaselineField, string>>>();
        for (const { id, field, hold } of fields.holds()) held.set(id, { ...held.get(id), [field]: hold });
        return held;
      },
    },
  };
}
export type NoteEdits = ReturnType<typeof noteEdits>;
export type ProjectionEdits = NoteEdits['projection'];
