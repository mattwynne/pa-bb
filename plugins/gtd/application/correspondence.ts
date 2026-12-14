import { mailProvider } from '../domain/mail-links.ts';
import { shownInNote } from '../domain/conversation-note.ts';

/** A saved email conversation of a Project, in the order GTD keeps it. A snoozed one has the date it returns. */
export type ConversationState = 'active' | 'archived' | 'snoozed';
export type ThreadIdentity = { provider: string; accountId: string; threadId: string };
export type CorrespondenceThread = { url: string; identity?: ThreadIdentity };
export type Conversation = CorrespondenceThread & { title: string; state: ConversationState; returnDate?: string };
/** How the note's sections stand: as GTD last wrote or read them, at which note version, and why the note waits. */
export type ConversationSync = { revision: number; baseline: Conversation[]; version: string | null; pending: boolean; failure: string | null };
export type ConversationOutcome =
  | { state: 'applied' | 'unchanged'; conversation: Conversation }
  | { state: 'not_listed' | 'archived' | 'snoozed' | 'full' | 'not_found' | 'not_read' | 'conflict' };

/** GTD's saved conversations. Every call runs inside `transaction`. */
export interface ConversationStore {
  transaction<T>(run: () => T): T;
  imported(): boolean;
  project(id: string): boolean;
  list(projectId: string): Conversation[];
  sync(projectId: string): ConversationSync | undefined;
  save(projectId: string, conversations: Conversation[], sync: ConversationSync): void;
  request(id: string): { fingerprint: string; outcome: ConversationOutcome } | undefined;
  recordRequest(id: string, fingerprint: string, outcome: ConversationOutcome): void;
  journal(entry: { requestId: string; projectId: string; command: string; before: Conversation[]; after: Conversation[] }): void;
}

/** The note's three conversation sections. `read` is `null` without a note; `listNotes` is `null` unless complete. */
export interface ConversationSource {
  read(path: string, signal: AbortSignal, legacy?: boolean): Promise<{ conversations: Conversation[]; version: string } | null>;
  listNotes(signal: AbortSignal): Promise<ReadonlySet<string> | null>;
}
/** `section_unreadable`, `conversations_invalid`, `conflict` (an unresolved sync conflict) or, at the import, `legacy_section`. */
export class ConversationsUnreadable extends Error { constructor(readonly reason: string) { super(reason); } }

const READS = 8;
export function gmailIdentity(url: string): ThreadIdentity | undefined {
  if (mailProvider(url) !== 'gmail') return;
  const parsed = new URL(url);
  const accountId = parsed.searchParams.get('authuser')?.toLowerCase();
  const match = /^#all\/([0-9a-f]{1,64})$/.exec(parsed.hash);
  if (accountId && match) return { provider: 'gmail', accountId, threadId: match[1]! };
}
const empty: ConversationSync = { revision: 0, baseline: [], version: null, pending: false, failure: null };
const states: ConversationState[] = ['active', 'archived', 'snoozed'];
/** The conversations as the note's sections show them: each section's entries, in order. */
export const sections = (list: Conversation[]) => states.map(state => list.filter(row => row.state === state)
  .map(({ url, title, returnDate }) => [url, title, returnDate ?? null]));
/** Run `read` for each item, READS at a time. */
async function inTurn<T>(items: T[], read: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(READS, items.length) }, async () => { while (next < items.length) await read(items[next++]!); }));
}

/** Each Project's conversations are GTD's. A change is one transaction; the projection writes the note's sections. */
export function projectConversations(store: ConversationStore, digest: (value: string) => string,
  committed: (projectId: string) => void = () => {}) {
  const current = (id: string) => store.sync(id) ?? empty;
  const versionOf = (id: string) => digest(JSON.stringify([id, current(id).revision]));
  /** Run one change once per request. `change` returns the new list, or the outcome when nothing changes. */
  function run(requestId: string, fingerprint: unknown[], projectId: string, url: string, command: string,
    change: (list: Conversation[], row: Conversation | undefined) => Conversation[] | ConversationOutcome) {
    const key = JSON.stringify(fingerprint);
    const outcome = store.transaction((): ConversationOutcome => {
      // Until the import, nothing is recorded: the same request can be made again.
      if (!store.imported()) return { state: 'not_read' };
      const prior = store.request(requestId);
      if (prior) return prior.fingerprint === key ? prior.outcome : { state: 'conflict' };
      const result = ((): ConversationOutcome => {
        if (!store.project(projectId)) return { state: 'not_found' };
        const before = store.list(projectId);
        const after = change(before, before.find(row => row.url === url));
        if (!Array.isArray(after)) return after;
        const sync = current(projectId);
        store.save(projectId, after, { ...sync, revision: sync.revision + 1, pending: true, failure: null });
        store.journal({ requestId, projectId, command, before, after });
        return { state: 'applied', conversation: after.find(row => row.url === url)! };
      })();
      store.recordRequest(requestId, key, result);
      return result;
    });
    if (outcome.state === 'applied') committed(projectId);
    return outcome;
  }
  /** Move a conversation to the end of another list, as Obsidian's link writers did. */
  const move = (list: Conversation[], row: Conversation) => [...list.filter(other => other.url !== row.url), row];
  const active = ({ returnDate: _returnDate, ...row }: Conversation): Conversation => ({ ...row, state: 'active' });
  function mergeNote(list: Conversation[], baseline: Conversation[], note: Conversation[]) {
    // Only links the note has shown can disappear through note edits. Put hidden open links after the ones
    // the note shows, and older archived links before them, matching the projection's selection order.
    const shown = new Set([...baseline, ...note].map(row => row.url));
    const hidden = list.filter(row => !shown.has(row.url));
    const identities = new Map(list.map(row => [row.url, row.identity]));
    return [...hidden.filter(row => row.state === 'archived'), ...note.map(row => {
      const identity = identities.get(row.url);
      return identity ? { ...row, identity } : row;
    }), ...hidden.filter(row => row.state !== 'archived')];
  }

  /**
   * The sections as read by a read that started from `seen`. A section showing GTD's last write or read, or its list, is
   * GTD's change on its way. Anything else is an Obsidian edit: taken in unless GTD has a change waiting to write.
   */
  function observe(id: string, read: { conversations: Conversation[]; version: string }, seen: string) {
    return store.transaction(() => {
      const before = current(id), list = store.list(id);
      // A read that started before a change or a delivery describes conversations GTD no longer has.
      if (!store.project(id) || JSON.stringify([before, list]) !== seen) return 'stale' as const;
      const was = before.failure;
      const put = (sync: Partial<ConversationSync>, conversations = list) =>
        store.save(id, conversations, { ...before, version: read.version, ...sync });
      const note = sections(read.conversations), base = sections(before.baseline), ours = sections(shownInNote(list));
      if (note.every((section, i) => JSON.stringify(section) === JSON.stringify(ours[i]))) {
        put({ baseline: read.conversations, pending: false, failure: null });
        return was ? 'cleared' as const : 'unchanged' as const;
      }
      if (note.every((section, i) => [base[i], ours[i]].some(other => JSON.stringify(other) === JSON.stringify(section)))) {
        put({ baseline: read.conversations, failure: null });
        return was ? 'cleared' as const : 'unchanged' as const;
      }
      // GTD's own change is one the note never showed. Showing an older archived one after a take-in is not.
      const own = JSON.stringify(sections(mergeNote(list, before.baseline, before.baseline))) !== JSON.stringify(sections(list));
      if (before.pending && own) {
        put({ failure: 'conversations_edited' });
        return was === 'conversations_edited' ? 'still_held' as const : 'held' as const;
      }
      const after = mergeNote(list, before.baseline, read.conversations);
      const same = JSON.stringify(sections(shownInNote(after))) === JSON.stringify(note);
      put({ baseline: read.conversations, revision: before.revision + 1, pending: !same, failure: null }, after);
      store.journal({ requestId: `observe:${id}:${read.version}`, projectId: id, command: 'conversations_observed', before: list, after });
      return 'taken_in' as const;
    });
  }
  const snapshot = (id: string) => store.transaction(() => JSON.stringify([current(id), store.list(id)]));

  return {
    /** The conversations, the version a page must name, and why the note does not show them. */
    view(id: string) {
      return store.transaction(() => {
        if (!store.imported()) return null;
        if (!store.project(id)) return undefined;
        const list = store.list(id), { failure } = current(id);
        return { conversations: list, version: versionOf(id), ...(failure && { notUpdated: { id, reason: failure } }) };
      });
    },
    outcome: (requestId: string) => store.transaction(() => store.request(requestId)?.outcome),
    add({ requestId, projectId, url, title: given, state, identity }: { requestId: string; projectId: string; url: string; title: string;
      state: 'active' | 'archived'; identity?: ThreadIdentity }) {
      const title = given.replace(/\s+/g, ' ').trim(); // As a note reads it back.
      const qualified = identity ?? gmailIdentity(url);
      return run(requestId, ['add', projectId, url, title, state], projectId, url, 'add', (list, row) => {
        const existing = row ?? (qualified && list.find(other => other.identity?.provider === qualified.provider &&
          other.identity.accountId === qualified.accountId && other.identity.threadId === qualified.threadId));
        return existing ? { state: 'unchanged', conversation: existing } : [...list, { url, title, state, ...(qualified && { identity: qualified }) }];
      });
    },
    archive({ requestId, projectId, url }: { requestId: string; projectId: string; url: string }) {
      return run(requestId, ['archive', projectId, url], projectId, url, 'archive', (list, row) =>
        !row ? { state: 'not_listed' } : row.state === 'archived' ? { state: 'unchanged', conversation: row }
          : row.state === 'snoozed' ? { state: 'snoozed' } : move(list, { ...row, state: 'archived' }));
    },
    /** Snooze an active conversation, or change the date a snoozed one returns. */
    snooze({ requestId, projectId, url, returnDate }: { requestId: string; projectId: string; url: string; returnDate: string }) {
      return run(requestId, ['snooze', projectId, url, returnDate], projectId, url, 'snooze', (list, row) =>
        !row ? { state: 'not_listed' } : row.returnDate === returnDate ? { state: 'unchanged', conversation: row }
              : move(list, { ...row, state: 'snoozed', returnDate }));
    },
    /** Return a snoozed or archived conversation to Active. */
    unsnooze: ({ requestId, projectId, url }: { requestId: string; projectId: string; url: string }) =>
      run(requestId, ['unsnooze', projectId, url], projectId, url, 'unsnooze', (list, row) => !row ? { state: 'not_listed' }
        : row.state === 'active' ? { state: 'unchanged', conversation: row }
          : move(list, active(row))),
    /** Return each conversation still snoozed until the date that was due to Active, in one transaction. */
    returnDue(projectId: string, rows: { url: string; returnDate: string }[]) {
      return store.transaction(() => rows.filter(({ url, returnDate }) =>
        run(`return:${projectId}:${url}:${current(projectId).revision}`, ['return', projectId, url, returnDate], projectId, url, 'unsnooze',
          (list, row) => row?.state === 'snoozed' && row.returnDate === returnDate ? move(list, active(row))
            : { state: 'not_listed' }).state === 'applied').map(row => row.url));
    },
    /** Take in the sections of each note whose version, as the audit read it, changed. A note that cannot be read keeps GTD's list. */
    async refresh(notes: { id: string; path: string; version: string }[], source: ConversationSource, signal: AbortSignal) {
      const counts = { takenIn: 0, unread: 0, held: 0, cleared: 0 };
      await inTurn(notes, async ({ id, path, version }) => {
        // A note held for a sync conflict is read once it is resolved, whatever it then holds.
        if (store.transaction(() => !store.imported() || current(id).version === version && current(id).failure !== 'conflict')) return;
        const seen = snapshot(id);
        try {
          const read = await source.read(path, signal);
          if (!read) return;
          const result = observe(id, read, seen);
          // A take-in can leave an older archived conversation to show: the projection writes it at once.
          if (result === 'taken_in') { counts.takenIn++; committed(id); }
          if (result === 'held') counts.held++;
          if (result === 'cleared') counts.cleared++;
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof ConversationsUnreadable)) { counts.unread++; return; }
          const held = store.transaction(() => {
            const sync = current(id);
            if (JSON.stringify([sync, store.list(id)]) !== seen) return false;
            // A sync conflict keeps the version GTD last read: the note is read again once it is resolved.
            store.save(id, store.list(id), { ...sync, version: error.reason === 'conflict' ? sync.version : version, failure: error.reason });
            return sync.failure !== error.reason;
          });
          if (held) counts.held++;
        }
      });
      return counts;
    },
    /** The first import: read every note's sections exactly, or name what it waits for. `write` stores every list at once. */
    async importAll(projects: { id: string; title: string; path: string | null }[], source: ConversationSource, signal: AbortSignal,
      write: (store: () => void) => void): Promise<{ state: 'imported'; conversations: number } | { state: 'waiting'; reason: string;
        problems?: { title: string; reason: string }[] }> {
      const read: { id: string; conversations: Conversation[]; version: string | null }[] = [], problems: { title: string; reason: string }[] = [];
      let listing: Promise<ReadonlySet<string> | null> | undefined;
      await inTurn(projects, async ({ id, title, path }) => {
        try {
          const found = path ? await source.read(path, signal, true) : null;
          if (found) return void read.push({ id, ...found });
          // A Project with no note, or whose note a complete listing shows has gone, has no conversations to import.
          const listed = path ? await (listing ??= source.listNotes(signal)) : new Set<string>();
          if (listed && !listed.has(path!)) read.push({ id, conversations: [], version: null });
          else problems.push({ title, reason: 'note_missing' });
        } catch (error) {
          signal.throwIfAborted();
          problems.push({ title, reason: error instanceof ConversationsUnreadable ? error.reason : 'unavailable' });
        }
      });
      if (problems.length) return { state: 'waiting', reason: 'correspondence', problems };
      write(() => { for (const { id, conversations, version } of read)
        store.save(id, conversations, { ...empty, baseline: conversations, version,
          pending: shownInNote(conversations).length !== conversations.length }); });
      return { state: 'imported', conversations: read.reduce((total, row) => total + row.conversations.length, 0) };
    },
    /** The note shows `written` for this revision. A later change stays pending. */
    delivered(id: string, revision: number, written: Conversation[], version: string | null) {
      store.transaction(() => {
        const before = current(id);
        store.save(id, store.list(id), { ...before, baseline: written, version, pending: before.revision !== revision, failure: null });
      });
    },
    held(id: string, reason: string) {
      store.transaction(() => { const before = current(id); store.save(id, store.list(id), { ...before, failure: reason }); });
    },
  };
}
export type ProjectConversations = ReturnType<typeof projectConversations>;
