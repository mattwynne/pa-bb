/** What a hold holds: a Project's or Area's note itself, one of its sections, or a person's People note. */
export type HoldPart = 'note' | 'todo' | 'relationships' | 'standard' | 'conversations' | 'person';
export type HoldOwner = 'project' | 'area' | 'person';

const notes: Record<HoldOwner, string> = { project: 'the project note', area: 'the Area note', person: 'the People note' };
const parts: Record<HoldPart, string> = { note: 'note', todo: 'actions', relationships: 'Relationships table', standard: 'standard',
  conversations: 'conversations', person: 'note' };
// The second half of each sentence: what clears a hold that waits for the owner, or that GTD tries again by itself.
const later = 'GTD tries again shortly.', ownShown = 'GTD shows its own actions and leaves the note alone', onChange = 'GTD tries again when the note changes.', stays = 'GTD leaves the note where it is until';
const edited = '{Note} in Obsidian has {a}different {what}. GTD shows its own and leaves the note alone until one of them is changed to match the other.';
const invalid = '{Note} in Obsidian has {a}{what} GTD cannot keep. GTD shows its own and leaves the note alone until the note is changed.';
const refused = (verb: string) => `Obsidian did not ${verb} {note}. ${later}`;
const words: Record<string, string> = {
  standard_edited: edited, conversations_edited: edited, relationships_edited: edited, standard_invalid: invalid, conversations_invalid: invalid,
  section_unreadable: `GTD cannot read the {what} in {note} exactly, for example because it has two headings. ${onChange}`,
  section_refused: `Obsidian could not save the {what} in {note}. ${onChange}`,
  section: `GTD cannot read the actions in {note} exactly, for example because a task is empty, repeated, nested, quoted, very long or has a hidden character such as a tab. ${ownShown} until the TODO section is changed in Obsidian so that GTD can read it.`,
  heading_missing: `{Note} in Obsidian has no TODO heading. ${ownShown} until the heading is put back.`,
  first_task: `Obsidian reads the first action in {note} differently from GTD. ${ownShown} until that task is edited in Obsidian to be one plain task line.`,
  duplicate_action: `A line in {note} has the same words as an action GTD has not yet written to the note. ${ownShown} until that line is changed or removed in Obsidian.`,
  gtd_fault: `GTD cannot read the actions in {note} because of a fault in GTD, which is GTD's to fix. ${ownShown}.`,
  different_id: '{Note} in Obsidian names another person\'s ID. GTD leaves it alone until that ID is removed from the note.',
  duplicate_note: 'Two People notes in Obsidian name this person. GTD follows neither until one of them is changed.',
  duplicate_id: 'Two notes in Obsidian have this ID. GTD leaves both alone until one of them is removed or its ID changed.',
  folder_missing: `The Area's folder is missing in Obsidian. GTD keeps the Area and makes its note beside the folder if the folder returns.`,
  folder_unsupported: `The Obsidian plugin cannot make the Area's folder yet. GTD keeps the Area and makes its folder beside the note once Obsidian can.`,
  folder_occupied: `Something else in Obsidian already has the name GTD would give the Area's folder. GTD makes nothing over it and looks again within the hour.`,
  folder_refused: `Obsidian did not make the Area's folder. GTD tries again within the hour.`,
  folder_uncertain: `GTD could not confirm Obsidian made the Area's folder. GTD looks again within the hour.`,
  destination_occupied: `Another note or folder in Obsidian already has the name GTD would give {note}. ${stays} that name is free.`,
  status_folder_missing: `The Projects folder in Obsidian has no folder for this status. ${stays} the folder is added.`,
  status_folder_ambiguous: `The Projects folder in Obsidian has more than one folder for this status. ${stays} only one remains.`,
  area_unresolved: 'An Area this project is filed in has no note or folder in Obsidian. GTD leaves the note\'s Areas as they are until that Area has a note or the project is filed elsewhere.',
  conflict: 'Obsidian has an unresolved sync conflict on {note}. GTD keeps its own copy and leaves the note alone until the conflict is resolved in Obsidian.',
  // A note Obsidian lists but cannot read the properties of: what GTD shows for it, whatever it recorded (Plan 071).
  properties_unreadable: 'Obsidian cannot read the properties at the top of {note}. Open the note in Obsidian and correct them; GTD leaves the note alone until they can be read, then takes it in again.',
  legacy_pending: 'Obsidian is still saving a change to {note}. GTD tries again once it is saved.',
  scope: 'GTD\'s access to this part of the vault has changed. GTD leaves the note alone until access is granted again.',
  unavailable: `Obsidian is not available. ${later}`, inventory: `Obsidian could not list the whole folder. ${later}`,
  uncertain: 'GTD could not confirm Obsidian saved the {what}. GTD checks again shortly.',
  todo_pending: `GTD is saving the actions in {note} first. ${later}`, move_pending: `GTD is moving {note}. ${later}`,
  changed: `{Note} changed while GTD was updating it. ${later}`,
  move_refused: refused('move'), create_refused: refused('create'), save_refused: refused('save'),
  // An Area or defer date typed into a project note that GTD did not take in (Plan 058).
  area_unmatched: 'The project note names an Area GTD does not have. GTD keeps the project filed where it is and leaves the note\'s Areas as they are until the Area is corrected in Obsidian or the project is filed in GTD.',
  area_refused: 'GTD cannot file the project under the Areas the project note names; a project can be filed under eight at most. GTD keeps the project filed where it is and leaves the note\'s Areas as they are until they are changed in Obsidian or the project is filed in GTD.',
  defer_unreadable: 'GTD cannot read the defer date in the project note as a date. GTD keeps its own and leaves the note\'s date as it is until the date is corrected in Obsidian or the project is deferred in GTD.',
  defer_passed: 'The defer date in the project note has already passed, so GTD leaves the project Active. GTD leaves the note\'s date as it is until the date is changed in Obsidian or the project is deferred in GTD.',
  defer_status: 'The project note has a defer date, but the project is Someday or Done in GTD, and a date does not change that. GTD leaves the note\'s date as it is until it is removed in Obsidian or the project\'s status is changed in GTD.',
  note_differs_area: 'The Areas in the project note differed from GTD\'s before GTD took in edits from Obsidian. GTD keeps its own and leaves the note\'s Areas as they are until they are changed in Obsidian or the project is filed in GTD.',
  note_differs_defer: 'The defer date in the project note differed from GTD\'s before GTD took in edits from Obsidian. GTD keeps its own and leaves the note\'s date as it is until it is changed in Obsidian or the project is deferred in GTD.',
  // A project note renamed in Obsidian whose name GTD did not take in (Plan 059).
  note_differs_name: 'The project note\'s name differed from the project\'s name in GTD before GTD took in renamed notes. GTD keeps its own name and leaves the note\'s name as it is until the note is renamed in Obsidian or the project is renamed in GTD.',
  // A project note moved in Obsidian whose folder GTD did not take in as its status (Plan 060).
  note_differs_status: 'The project note was in a different folder from the project\'s status before GTD took in notes moved in Obsidian. GTD keeps the project\'s status and leaves the note where it is until the note is moved again in Obsidian or the project\'s status is changed in GTD.',
  status_folder_renamed: 'The folder the project note is in was renamed in Obsidian, so GTD did not take it as a move and changed no status. GTD leaves the note where it is until the folder is renamed back, the note is moved to a status folder, or the project\'s status is changed in GTD.',
  name_unusable: 'The project note\'s name has a character GTD does not allow in a project name, such as # or [ ], or is too long once GTD adds a number. GTD keeps the project\'s name and leaves the note\'s name as it is until the note is renamed in Obsidian or the project is renamed in GTD.',
};
words.receipt = words.uncertain!;
words.observation = words.changed!;

/**
 * Why Obsidian does not show what GTD holds, in the owner's words, for every category the projector, the take-ins and
 * the TODO audit record. A hold that waits for the owner says what clears it; any other is tried again each pass.
 */
export function holdWords(owner: HoldOwner, part: HoldPart, reason: string): string {
  // A project note can hold for its note and for one or both of its fields at once: each says what clears it.
  if (reason.includes(',')) return reason.split(',').map(one => holdWords(owner, part, one)).join(' ');
  const note = notes[owner];
  // A missing note keeps what GTD holds; the TODO audit's binding hold waits for the note's ID and place, or for a move.
  const sentence = reason === 'note_missing' ? `{Note} is missing in Obsidian. ${owner === 'person' ? 'GTD keeps this person and their roles until the note returns.'
    : part === 'note' ? `GTD keeps the ${owner === 'area' ? 'Area' : 'project'} and updates the note if it returns.` : 'GTD keeps the {what} and adds them to the note if the note returns.'}`
    : reason === 'binding' ? part === 'todo' ? '{Note}\'s ID or place in Obsidian does not match what GTD expects. GTD leaves the actions alone until they match again.'
      : `GTD is moving {note} first. ${later}`
    : words[reason] ?? `Obsidian does not show this yet. ${later}`;
  return sentence.replaceAll('{Note}', note[0]!.toUpperCase() + note.slice(1)).replaceAll('{note}', note).replaceAll('{what}', parts[part])
    .replaceAll('{a}', part === 'conversations' || part === 'todo' ? '' : 'a ');
}

/** Each scheduled check, in the owner's words. */
export const jobWords: Record<string, string> = {
  listings: 'listing the Contexts and Areas folders', projection: 'writing GTD\'s changes to Obsidian',
  people_follow: 'listing the People folder', people_versions: 'reading changed People notes',
  standards: 'reading changed Standards', todo_audit: 'reading the actions in Project and Area notes',
  conversations: 'reading changed conversations', thread_links: 'refreshing GTD\'s copy of its linked BB threads',
  imports: 'the first import from Obsidian',
  reactivation: 'reactivating deferred projects',
  history: 'recording the hourly flow history',
};
/** How a check's last run ended, in the owner's words. */
export const resultWords: Record<string, string> = {
  complete: 'finished', held: 'finished; some entries are held', unread: 'finished; some notes could not be read',
  incomplete: 'Obsidian\'s listing was incomplete', unavailable: 'Obsidian was not available', waiting: 'still waiting',
  other_scope: 'the vault setting changed', failed: 'failed', not_recorded: 'ran; GTD does not record how it ended',
};

/**
 * What the out-of-step view says of an edit typed in a note that GTD's own later change replaced, by field: an open list,
 * for the fields to come. `typed` is what the note showed, the owner's own words.
 */
const dropped: Record<string, { label: string; words: (typed: string) => string }> = {
  area: { label: 'Areas', words: typed => typed
    ? `GTD replaced the Areas in the project note, ${typed}, because its own change came later. To keep them, put them back in the note or file the project under them in GTD.`
    : 'GTD wrote its Areas back into the project note after they were removed there, because its own change came later. To keep the project with no Area, remove its Areas again in the note or in GTD.' },
  name: { label: 'Name', words: typed =>
    `GTD renamed the project note from ${typed} back to the project's name, because its own rename came later. To keep that name, rename the project to it in GTD.` },
  status: { label: 'Status', words: typed =>
    `GTD moved the project note out of the ${typed} folder, because its own change to the project's status came later. To make the project ${typed}, change its status in GTD or move the note to the ${typed} folder again.` },
  defer_date: { label: 'Defer date', words: typed => typed
    ? `GTD replaced the defer date in the project note, ${typed}, because its own change came later. To keep it, defer the project to it in GTD, or put it back in the note while the project is Active or Deferred and the date is still ahead.`
    : 'GTD wrote its defer date back into the project note after it was removed there, because its own change came later. To keep the project with no date, remove the date again in the note or change its status in GTD.' },
};
export const droppedWords = (field: string, typed: string) => dropped[field]?.words(typed)
  ?? 'GTD replaced what was typed in the project note, because its own change came later.';
export const droppedLabel = (field: string) => dropped[field]?.label ?? field;

/**
 * What one Done did to the Project's linked threads (Plan 077): `linked` threads GTD's record linked; of them, those it
 * `archived`, those BB showed `already` archived when Done read them, and those `leftOpen` for the agent that asked. A
 * linked thread BB no longer had, or that left BB's open threads while Done listed them, is in none of the counts.
 * `unconfirmed` when the archive ended without confirming. `archivedIds` are the linked threads it archived, at most 50,
 * with `idsOmitted` counting any more.
 */
export type DoneThreads = ({ linked: number; archived: number; already: number; leftOpen: number } | { unconfirmed: true })
  & { archivedIds: string[]; idsOmitted?: number };
/** How a Project became Done, as GTD recorded it. `threads` is null while GTD does not know what its archive did. */
export type DoneRecord = { at: number; route: 'gtd' | 'agent' | 'note'; threadId?: string; threads: DoneThreads | null };
/** The owner's time, as GTD's Obsidian tab shows it: UTC−7. */
const doneTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Etc/GMT+7', day: 'numeric', month: 'long', year: 'numeric',
  hour: 'numeric', minute: '2-digit', hour12: true });
/** The words an agent's Done links to the thread it was asked from, on the page. */
export const doneThreadLink = 'a thread';
const counted = (count: number, one: string, many: string) => count === 1 ? one : many;
/** What a Done did to the linked threads, in one sentence; nothing when GTD does not know or there is nothing true to say. */
function doneThreadWords(threads: DoneThreads | null) {
  if (!threads) return undefined;
  if ('unconfirmed' in threads) return 'GTD could not confirm that its linked threads were archived.';
  if (!threads.linked) return 'It had no linked threads.';
  const parts = ([[threads.archived, 'archived'], [threads.leftOpen, 'left open so the agent could finish its turn'], [threads.already, 'already archived']] as const)
    .filter(([count]) => count > 0);
  if (!parts.length) return undefined;
  const [[first, what], ...rest] = parts;
  return [`${first} ${counted(first, 'linked thread was', 'linked threads were')} ${what}`, ...rest.map(([count, what]) => `${count} ${counted(count, 'was', 'were')} ${what}`)].join('; ') + '.';
}
const archivedSome = (threads: DoneThreads | null) => !!threads && ('unconfirmed' in threads || threads.archived > 0);
/** How a Project was marked Done and what that did to its linked threads, as its page and gtd_list_projects say it. */
export function doneWords(record: DoneRecord) {
  const when = doneTime.format(record.at);
  const how = record.route === 'gtd' ? `Marked Done in GTD on ${when}.`
    : record.route === 'note' ? `Marked Done on ${when} because its note was moved into the Done folder in Obsidian.`
      : `Marked Done on ${when} by an agent${record.threadId ? ` in ${doneThreadLink}` : ''}.`;
  return [how, doneThreadWords(record.threads),
    archivedSome(record.threads) ? 'Reopening the project leaves its threads archived; unarchive any you want back in BB.' : undefined]
    .filter(Boolean).join(' ');
}
/** What the Obsidian tab says of a Project marked Done because its note moved into the Done folder, for seven days. */
export function doneFromNoteWords(threads: DoneThreads | null) {
  return [doneThreadWords(threads), archivedSome(threads)
    ? 'To undo, reopen the project in GTD, then unarchive its threads in BB; reopening leaves them archived.'
    : threads ? 'To undo, reopen the project in GTD.'
      : 'To undo, reopen the project in GTD; if any of its threads were archived, unarchive them in BB.'].filter(Boolean).join(' ');
}
