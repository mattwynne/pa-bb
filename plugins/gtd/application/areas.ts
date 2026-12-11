import type { ProjectCommands, ProjectOutcome, ProjectStore } from './projects.ts';

/** An Area of focus. A child Area is a nested note a Project is filed in; `folder` marks an Area that is only a folder. */
export type AreaState = { id: string; title: string; parentId: string | null; folder: boolean };
export type AreaOutcome =
  | { state: 'applied' | 'unchanged'; area: AreaState }
  | { state: 'exists' | 'not_found' | 'invalid' | 'conflict' };
/** What a journal entry records: an Area, or its Standard. */
export type AreaJournalValue = AreaState | { standard: string };
export type AreaJournalEntry = { requestId: string; areaId: string; command: string; before: AreaJournalValue | null; after: AreaJournalValue };
/**
 * An Area's Standard. `baseline` is the note's Standard section as GTD last wrote or read it, and `version` the version of
 * the note it was read from (`null` until the next read). `pending` marks a Standard the note does not show yet;
 * `failure` says why the projection holds it.
 */
export type AreaStandard = { text: string; revision: number; baseline: string; version: string | null; pending: boolean; failure: string | null };
export type StandardOutcome =
  | { state: 'applied' | 'unchanged'; text: string; version: string }
  | { state: 'changed' | 'invalid_section' | 'not_found' | 'invalid' | 'not_read' | 'conflict' };
/** A nested note to record as a child Area when a Project is filed in it. */
export type ChildArea = { parentId: string; title: string; path: string };

/** GTD's Area catalog. Every call runs inside `transaction`. */
export interface AreaStore {
  transaction<T>(run: () => T): T;
  list(): AreaState[];
  get(id: string): AreaState | undefined;
  /** The Area a path refers to: its current note or an earlier one. */
  byPath(path: string): AreaState | undefined;
  /** Insert a new Area known by this path. It needs no projection: its note is already where it is. */
  add(area: AreaState, path: string): void;
  /** Update, and mark the Area as needing projection. */
  save(area: AreaState): void;
  request(id: string): { fingerprint: string; outcome: AreaOutcome } | undefined;
  recordRequest(id: string, fingerprint: string, outcome: AreaOutcome): void;
  journal(entry: AreaJournalEntry): void;
  standard(id: string): AreaStandard | undefined;
  putStandard(id: string, standard: AreaStandard): void;
}

/** The Area's Action list, kept by the existing Action store. */
export interface AreaActions { create(areaId: string, path: string): void }

const titleKey = (title: string) => title.normalize('NFC').toLocaleLowerCase('und');

export function areaCommands(store: AreaStore, projectStore: ProjectStore, projects: ProjectCommands, actions: AreaActions,
  rules: { title(title: string): boolean }, newId: () => string, committed: (areaId: string) => void = () => {}) {
  return {
    /** Rename a top-level Area that has a note. Its ID, Projects, Actions and links stay with it. */
    rename({ requestId, id, title }: { requestId: string; id: string; title: string }): AreaOutcome {
      const name = title.trim();
      const key = JSON.stringify(['rename', id, name]);
      const outcome = store.transaction(() => {
        const prior = store.request(requestId);
        if (prior) return prior.fingerprint === key ? prior.outcome : { state: 'conflict' } as const;
        const result = ((): AreaOutcome => {
          const before = store.get(id);
          if (!before) return { state: 'not_found' };
          if (before.parentId !== null || before.folder || !rules.title(name)) return { state: 'invalid' };
          if (before.title === name) return { state: 'unchanged', area: before };
          if (store.list().some(other => other.id !== id && other.parentId === null && titleKey(other.title) === titleKey(name)))
            return { state: 'exists' };
          const after = { ...before, title: name };
          store.save(after);
          store.journal({ requestId, areaId: id, command: 'rename', before, after });
          return { state: 'applied', area: after };
        })();
        store.recordRequest(requestId, key, result);
        return result;
      });
      if (outcome.state === 'applied') committed(outcome.area.id);
      return outcome;
    },
    /** File a Project in Areas. A nested note GTD does not yet know becomes a child Area in the same transaction. */
    fileProject({ requestId, projectId, areaIds, children = [] }: { requestId: string; projectId: string; areaIds: string[];
      children?: ChildArea[] }): ProjectOutcome {
      try {
        return projectStore.transaction(() => store.transaction(() => {
          const created: AreaState[] = [];
          const ids = children.map(child => {
            const known = store.byPath(child.path);
            if (known) return known.id;
            if (!store.get(child.parentId) || !rules.title(child.title)) throw new FilingRefused({ state: 'invalid' });
            const area: AreaState = { id: newId(), title: child.title, parentId: child.parentId, folder: false };
            store.add(area, child.path);
            actions.create(area.id, child.path);
            created.push(area);
            return area.id;
          });
          if ([...areaIds, ...ids].some(id => !store.get(id))) throw new FilingRefused({ state: 'invalid' });
          const outcome = projects.assign({ requestId, id: projectId, areaIds: [...areaIds, ...ids] });
          if (outcome.state !== 'applied') {
            if (created.length) throw new FilingRefused(outcome);
            return outcome;
          }
          for (const area of created) store.journal({ requestId, areaId: area.id, command: 'file_child', before: null, after: area });
          return outcome;
        }));
      } catch (error) {
        if (error instanceof FilingRefused) return error.outcome;
        throw error;
      }
    },
  };
}

class FilingRefused extends Error {
  constructor(readonly outcome: ProjectOutcome) { super('Project filing refused'); }
}
export type AreaCommands = ReturnType<typeof areaCommands>;

/** Where an Area's Standard is read from: the Standard section of its note. */
export interface StandardSource {
  /** The note's version now, or `null` when there is no note. */
  noteVersion(path: string, signal: AbortSignal): Promise<string | null>;
  /** The note's Standard section, read exactly, and the version it was read from; `null` when there is no note. */
  readStandard(path: string, signal: AbortSignal): Promise<{ text: string; version: string } | null>;
  /** Every note under the Areas folder, from a complete listing, or `null` when the listing was not complete. */
  listNotes(signal: AbortSignal): Promise<ReadonlySet<string> | null>;
}
const empty: AreaStandard = { text: '', revision: 0, baseline: '', version: null, pending: false, failure: null };
const READS = 8;

/**
 * Each Area's Standard is GTD's. A save is one transaction; the projection writes it to the Area note's Standard section.
 * An edit made to that section in Obsidian is taken in while GTD's Standard has not changed since GTD last wrote or read it.
 */
export function areaStandards(store: AreaStore, rules: { standard(text: string): 'invalid_section' | null; normalize(text: string): string;
  digest(value: string): string },
  committed: (areaId: string) => void = () => {}) {
  const current = (id: string) => store.standard(id) ?? empty;
  /** The version of each note GTD has not yet read whose Standard section it could not read exactly. */
  const unreadable = new Map<string, string>();
  /** The version a reader saw: a save that names an older one is refused as changed. */
  const versionOf = (id: string, standard: AreaStandard) =>
    rules.digest(JSON.stringify([id, standard.revision, standard.text]));
  /** An Area with a note has a Standard. An Area that is only a folder has none. */
  const area = (id: string) => { const found = store.get(id); return found && !found.folder ? found : undefined; };
  /**
   * The note's Standard section as read at `version`, by a read that started from `seen`. Taken in when GTD's Standard
   * has not changed since GTD last wrote or read the section; when both changed, GTD's stays and the note waits.
   */
  function observe(id: string, read: { text: string; version: string }, seen: AreaStandard) {
    const section = rules.normalize(read.text);
    return store.transaction(() => {
      const before = current(id);
      // A read that started before a save or a delivery describes a Standard GTD no longer has.
      if (!area(id) || JSON.stringify(before) !== JSON.stringify(seen)) return 'stale' as const;
      const hold = (failure: string) => {
        store.putStandard(id, { ...before, version: read.version, failure });
        return before.failure === failure ? 'still_held' as const : 'held' as const;
      };
      // What GTD last wrote or read is in the note: GTD's Standard is delivered by the next pass. A hold waits for the
      // note to change; the refusal of a section GTD's own rules accept is not tried again until then.
      if (section === before.baseline) {
        const failure = before.failure === 'section_refused' && before.version === read.version ? before.failure : null;
        store.putStandard(id, { ...before, version: read.version, failure });
        return before.failure && !failure ? 'cleared' as const : 'unchanged' as const;
      }
      if (section === before.text) {
        store.putStandard(id, { ...before, baseline: section, version: read.version, pending: false, failure: null });
        return before.failure ? 'cleared' as const : 'unchanged' as const;
      }
      // A section GTD could not deliver itself is never taken in: GTD's Standard stays and the note waits.
      if (rules.standard(section)) return hold('standard_invalid');
      if (before.pending) return hold('standard_edited');
      store.putStandard(id, { ...before, text: section, baseline: section, version: read.version, revision: before.revision + 1, failure: null });
      store.journal({ requestId: `observe:${id}:${read.version}`, areaId: id, command: 'standard_observed',
        before: { standard: before.text }, after: { standard: section } });
      return 'taken_in' as const;
    });
  }
  return {
    /**
     * The Standard as GTD shows it, with the version a save must name and why Obsidian's note does not show it, if it
     * waits. `null` until GTD has read the Area's note; `undefined` for an Area with no note.
     */
    view(id: string) {
      return store.transaction(() => {
        if (!area(id)) return undefined;
        const standard = store.standard(id);
        if (!standard) return null;
        return { text: standard.text, version: versionOf(id, standard),
          ...(standard.failure && { notUpdated: { id, reason: standard.failure } }) };
      });
    },
    /** The Areas whose note GTD has not yet read: an Area added after the import. */
    unread<T extends { id: string }>(notes: T[]) {
      // A note found in a sync conflict waits for the full check, so Obsidian is not asked about it every minute.
      return store.transaction(() => notes.filter(note => !store.standard(note.id) && unreadable.get(note.id) !== 'conflict'));
    },
    save({ requestId, id, text, expectedVersion }: { requestId: string; id: string; text: string; expectedVersion: string }): StandardOutcome {
      const draft = rules.normalize(text);
      const key = JSON.stringify(['standard', id, draft, expectedVersion]);
      const outcome = store.transaction(() => {
        const prior = store.request(requestId);
        if (prior) return prior.fingerprint === key ? prior.outcome as unknown as StandardOutcome : { state: 'conflict' } as const;
        const result = ((): StandardOutcome => {
          if (!store.get(id)) return { state: 'not_found' };
          if (!area(id)) return { state: 'invalid' };
          if (!store.standard(id)) return { state: 'not_read' };
          const before = current(id);
          if (versionOf(id, before) !== expectedVersion) return { state: 'changed' };
          if (rules.standard(draft)) return { state: 'invalid_section' };
          if (draft === before.text) return { state: 'unchanged', text: draft, version: expectedVersion };
          const after = { ...before, text: draft, revision: before.revision + 1, pending: true, failure: null };
          store.putStandard(id, after);
          store.journal({ requestId, areaId: id, command: 'standard', before: { standard: before.text }, after: { standard: draft } });
          return { state: 'applied', text: draft, version: versionOf(id, after) };
        })();
        store.recordRequest(requestId, key, result as never);
        return result;
      });
      if (outcome.state === 'applied') committed(id);
      return outcome;
    },
    /**
     * Check each Area note's version and take in each Standard section whose note changed. A note that cannot be read
     * keeps GTD's Standard. Counts what was taken in, could not be read, started to wait, or stopped waiting.
     */
    async refresh(notes: { id: string; path: string }[], source: StandardSource, signal: AbortSignal) {
      const counts = { takenIn: 0, unread: 0, held: 0, cleared: 0 };
      let next = 0;
      const check = async ({ id, path }: { id: string; path: string }) => {
        const row = store.transaction(() => store.standard(id)), seen = row ?? empty;
        let version: string | null = null;
        try {
          version = await source.noteVersion(path, signal);
          // Only a note that changed is read. A section GTD could not read waits for the note to change too; a note held
          // for a sync conflict is read once the conflict is resolved, whatever it then holds.
          // A conflict resolved by removing the note stops holding: the note is missing, not in conflict.
          if (version === null && row?.failure === 'conflict') {
            if (store.transaction(() => {
              const now = current(id);
              if (JSON.stringify(now) !== JSON.stringify(seen)) return false;
              store.putStandard(id, { ...now, failure: null });
              return true;
            })) counts.cleared++;
            return;
          }
          if (version === null || row?.failure !== 'conflict' && version === (row ? row.version : unreadable.get(id))) return;
          const read = await source.readStandard(path, signal);
          if (!read) return;
          unreadable.delete(id);
          const result = observe(id, read, seen);
          if (result === 'taken_in') counts.takenIn++;
          if (result === 'held') counts.held++;
          if (result === 'cleared') counts.cleared++;
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof StandardUnreadable) || version === null && error.reason !== 'conflict') { counts.unread++; return; }
          // A sync conflict keeps the version GTD last read: the note is read again once it is resolved.
          const { reason } = error;
          const held = row ? store.transaction(() => {
            const now = current(id);
            if (JSON.stringify(now) !== JSON.stringify(seen)) return false;
            store.putStandard(id, { ...now, version: reason === 'conflict' ? now.version : version, failure: reason });
            return now.failure !== reason;
          }) : !unreadable.has(id);
          unreadable.set(id, version ?? reason);
          if (held) counts.held++;
        }
      };
      await Promise.all(Array.from({ length: Math.min(READS, notes.length) }, async () => {
        while (next < notes.length) await check(notes[next++]!);
      }));
      return counts;
    },
    /**
     * The first import: read every Area note's Standard section exactly, or name what it waits for. Writes nothing to
     * the vault; `write` stores every Standard in one transaction.
     */
    async importAll(notes: { id: string; title: string; path: string }[], source: StandardSource, signal: AbortSignal,
      write: (store: () => void) => void): Promise<{ state: 'imported'; standards: number } | { state: 'waiting'; reason: string;
        problems?: { title: string; reason: string }[] }> {
      const read: { id: string; text: string; version: string | null }[] = [], problems: { title: string; reason: string }[] = [];
      let next = 0, listing: Promise<ReadonlySet<string> | null> | undefined;
      await Promise.all(Array.from({ length: Math.min(READS, notes.length) }, async () => {
        while (next < notes.length) {
          const { id, title, path } = notes[next++]!;
          try {
            const found = await source.readStandard(path, signal);
            if (found) {
              const text = rules.normalize(found.text);
              if (rules.standard(text)) problems.push({ title, reason: 'standard_invalid' });
              else read.push({ id, text, version: found.version });
              continue;
            }
            // An Area whose note a complete listing shows has gone has no Standard to import: it starts empty, and the
            // take-in reads the note if it returns. Without that listing, the import waits.
            const listed = await (listing ??= source.listNotes(signal));
            if (listed && !listed.has(path)) read.push({ id, text: '', version: null });
            else problems.push({ title, reason: 'note_missing' });
          } catch (error) {
            signal.throwIfAborted();
            problems.push({ title, reason: !(error instanceof StandardUnreadable) ? 'unavailable'
              : error.reason === 'conflict' ? 'conflict' : 'standard_unreadable' });
          }
        }
      }));
      if (problems.length) return { state: 'waiting', reason: 'standards', problems };
      write(() => { for (const { id, text, version } of read) store.putStandard(id, { ...empty, text, baseline: text, version }); });
      return { state: 'imported', standards: read.filter(row => row.text).length };
    },
    /** The projection wrote, or found, `written` in the note for this revision. A later save stays pending. */
    delivered(id: string, revision: number, written: string, version: string | null) {
      store.transaction(() => {
        const before = current(id);
        store.putStandard(id, { ...before, baseline: written, version, pending: before.revision !== revision, failure: null });
      });
    },
    held(id: string, reason: string) {
      store.transaction(() => { const before = store.standard(id); if (before) store.putStandard(id, { ...before, failure: reason }); });
    },
  };
}
/**
 * The note's Standard section cannot be read exactly: two Standard headings, one not at level two, or unreadable
 * frontmatter (`section_unreadable`), or the note has an unresolved sync conflict (`conflict`).
 */
export class StandardUnreadable extends Error {
  constructor(readonly reason: 'section_unreadable' | 'conflict' = 'section_unreadable') { super('standard_unreadable'); }
}
export type AreaStandards = ReturnType<typeof areaStandards>;

/** What reading and saving a Standard needs: whether the Standards are imported, why not, the Area a reference names. */
export type StandardPorts<Waiting> = {
  standards: Pick<AreaStandards, 'view' | 'save'>; ready(): boolean; waiting(): Waiting;
  area(ref: { source: string; id: string }): { area: { id: string } } | undefined;
};

/** Reading and saving an Area's Standard, as the panel and the agent tools do. */
export function standardOperations<Waiting>({ standards, ready, waiting, area }: StandardPorts<Waiting>) {
  return {
    /** An Area's Standard, from GTD. Until the Standards are imported, why it waits. */
    read(input: { source: string; id: string }) {
      if (!ready()) return { waiting: waiting() };
      const view = standards.view(area(input)?.area.id ?? '');
      if (view === undefined) throw new Error('This Area has no Standard. Add an Area note in Obsidian to set one.');
      // An Area added after the import shows its Standard once GTD has read its note, on the next pass.
      if (view === null) return { waiting: { stage: 'standards' as const, reason: 'not_read', categories: [] } };
      return { text: view.text, hash: view.version, ...(view.notUpdated && { notUpdated: view.notUpdated }) };
    },
    /** Save a Standard in GTD. Repeating an operation ID returns its first outcome. */
    save(input: { source: string; id: string; text: string; expectedHash: string; operationId: string }) {
      const { operationId } = input;
      if (!ready()) return { operationId, outcome: 'not_saved' as const, reason: 'import_waiting' as const };
      const outcome = standards.save({ requestId: 'standard:' + operationId, id: area(input)?.area.id ?? '', text: input.text,
        expectedVersion: input.expectedHash });
      if (outcome.state === 'applied' || outcome.state === 'unchanged') return { operationId, outcome: 'saved_in_gtd' as const };
      if (outcome.state === 'changed' || outcome.state === 'invalid_section') return { operationId, outcome: 'not_saved' as const, reason: outcome.state };
      if (outcome.state === 'not_read') return { operationId, outcome: 'not_saved' as const, reason: 'import_waiting' as const };
      if (outcome.state === 'not_found' || outcome.state === 'invalid') return { operationId, outcome: 'not_saved' as const, reason: 'no_standard' as const };
      return { operationId, outcome: 'not_saved' as const };
    },
  };
}
