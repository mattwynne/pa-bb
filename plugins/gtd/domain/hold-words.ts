/** What a hold holds: a Project's or Area's note itself, one of its sections, or a person's People note. */
export type HoldPart = 'note' | 'todo' | 'relationships' | 'standard' | 'conversations' | 'person';
export type HoldOwner = 'project' | 'area' | 'person';

const notes: Record<HoldOwner, string> = { project: 'the project note', area: 'the Area note', person: 'the People note' };
const parts: Record<HoldPart, string> = { note: 'note', todo: 'actions', relationships: 'Relationships table', standard: 'standard',
  conversations: 'conversations', person: 'note' };
const later = 'GTD tries again shortly.';
const upper = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/**
 * Why Obsidian does not show what GTD holds, in the owner's words, for every category the projector, the take-ins and
 * the TODO audit produce. A hold that waits for the owner says what clears it; any other is tried again each pass.
 */
export function holdWords(owner: HoldOwner, part: HoldPart, reason: string): string {
  const note = notes[owner], Note = upper(note), what = parts[part];
  const waiting: Record<string, string> = {
    standard_edited: `${Note} in Obsidian has a different ${what}. GTD shows its own and leaves the note alone until one of them is changed to match the other.`,
    standard_invalid: `${Note} in Obsidian has a ${what} GTD cannot keep. GTD shows its own and leaves the note alone until the note is changed.`,
    section_unreadable: `GTD cannot read the ${what} in ${note} exactly, for example because it has two headings. GTD tries again when the note changes.`,
    section_refused: `Obsidian could not save the ${what} in ${note}. GTD tries again when the note changes.`,
    note_missing: owner === 'person' ? `${Note} is missing in Obsidian. GTD keeps this person and their roles until the note returns.`
      : part === 'note' ? `${Note} is missing in Obsidian. GTD keeps the ${owner === 'area' ? 'Area' : 'project'} and updates the note if it returns.`
        : `${Note} is missing in Obsidian. GTD keeps the ${what} and adds them to the note if the note returns.`,
    different_id: `${Note} in Obsidian names another person's ID. GTD leaves it alone until that ID is removed from the note.`,
    duplicate_note: `Two People notes in Obsidian name this person. GTD follows neither until one of them is changed.`,
    duplicate_id: `Two notes in Obsidian have this ID. GTD leaves both alone until one of them is removed or its ID changed.`,
    destination_occupied: `Another note or folder in Obsidian already has the name GTD would give ${note}. GTD leaves the note where it is until that name is free.`,
    status_folder_missing: `The Projects folder in Obsidian has no folder for this status. GTD leaves the note where it is until the folder is added.`,
    status_folder_ambiguous: `The Projects folder in Obsidian has more than one folder for this status. GTD leaves the note where it is until only one remains.`,
    area_unresolved: `An Area this project is filed in has no note in Obsidian. GTD leaves the note's Areas as they are until that Area has a note or the project is filed elsewhere.`,
    section: `GTD cannot read the actions in ${note} exactly. GTD tries again when the note changes.`,
    conflict: `Obsidian has a sync conflict on ${note}. GTD leaves the actions alone until the conflict is resolved in Obsidian.`,
    legacy_pending: `A change from before GTD kept its own projects is still being saved. GTD tries again once it is saved.`,
    scope: `GTD's access to this part of the vault has changed. GTD leaves the note alone until access is granted again.`,
  };
  waiting.conversations_edited = waiting.relationships_edited = waiting.standard_edited!;
  waiting.conversations_invalid = waiting.standard_invalid!;
  // The TODO audit holds the actions until the note's ID and place match again; any other part waits for a move to finish.
  if (reason === 'binding') return part === 'todo'
    ? `${Note}'s ID or place in Obsidian does not match what GTD expects. GTD leaves the actions alone until they match again.`
    : `GTD is moving ${note} first. ${later}`;
  if (waiting[reason]) return waiting[reason]!;
  if (reason === 'unavailable') return `Obsidian is not available. ${later}`;
  if (reason === 'inventory') return `Obsidian could not list the whole folder. ${later}`;
  if (reason === 'uncertain' || reason === 'receipt') return `GTD could not confirm Obsidian saved the ${what}. GTD checks again shortly.`;
  if (reason === 'todo_pending') return `GTD is saving the actions in ${note} first. ${later}`;
  if (reason === 'move_pending') return `GTD is moving ${note}. ${later}`;
  if (reason === 'changed' || reason === 'observation') return `${Note} changed while GTD was updating it. ${later}`;
  const refused = { move_refused: 'move', create_refused: 'create', save_refused: 'save' }[reason];
  if (refused) return `Obsidian did not ${refused} ${note}. ${later}`;
  return `Obsidian does not show this yet. ${later}`;
}

/** Each scheduled check, in the owner's words, for when it is overdue. */
export const jobWords: Record<string, string> = {
  listings: 'listing the Contexts and Areas folders', projection: 'writing GTD\'s changes to Obsidian',
  people_follow: 'listing the People folder', people_versions: 'reading changed People notes',
  standards: 'reading changed Standards', todo_audit: 'reading the actions in Project and Area notes',
  conversations: 'reading changed conversations', imports: 'the first import from Obsidian',
  plugin_requests: 'saving requests from other plugins', reactivation: 'reactivating deferred projects',
  history: 'recording the hourly flow history',
};
