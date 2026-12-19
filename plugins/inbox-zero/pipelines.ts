import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import { DeckError, decisionDeck, deckVersion, coverageOf, pipelineSummary, type DeckPorts, type DeckState } from './deck.ts';
import type { mailbox } from './deck-contract.ts';
import { triageTransaction } from './triage-decisions.ts';

type Session = NonNullable<DeckState['session']>;
type Mailbox = z.output<typeof mailbox>;
type Deck = ReturnType<typeof decisionDeck>;

export const pipelineMigration = `
CREATE TABLE IF NOT EXISTS iz_pipelines (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, mailbox_id TEXT NOT NULL, body TEXT NOT NULL,
  UNIQUE (account_id, mailbox_id)
);
CREATE TABLE IF NOT EXISTS iz_pipeline_selection (key INTEGER PRIMARY KEY CHECK (key=1), id TEXT);
`;

export function mailboxPipelines(db: ReturnType<BbPluginApi['storage']['database']>, ports: DeckPorts, events: {
  record(before: DeckState['session'], after: Session): void;
  importLegacy(session: Session): void;
  retireLegacy(session: Session): void;
}, discoveryInterval?: number) {
  const all = db.prepare('SELECT id, body FROM iz_pipelines ORDER BY rowid');
  const read = db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
  const scope = db.prepare('SELECT id FROM iz_pipelines WHERE account_id=? AND mailbox_id=?');
  const put = db.prepare(`INSERT INTO iz_pipelines (id, account_id, mailbox_id, body) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body`);
  const selection = db.prepare('SELECT id FROM iz_pipeline_selection WHERE key=1');
  const saveSelection = db.prepare('INSERT INTO iz_pipeline_selection VALUES (1, ?) ON CONFLICT(key) DO UPDATE SET id=excluded.id');
  const legacy = db.prepare('SELECT body FROM decision_deck_v1 WHERE id=1');
  const decks = new Map<string, Deck>();
  const adding = new Map<string, Promise<ReturnType<Deck['view']>>>();
  let disposed = false;

  type StoredRow = Session['conversations'][number] & { topicStatus?: Session['conversations'][number]['status'] };
  type StoredSession = Session & { topicPipeline?: true; conversations: StoredRow[] };
  const fromRow = (row: unknown): DeckState => {
    if (!row) return { revision: 0, session: null };
    const state = JSON.parse((row as { body: string }).body) as { revision: number; session: StoredSession | null };
    const session = state.session;
    if (session?.topicPipeline) {
      session.permanent = true;
      delete session.topicPipeline;
    }
    for (const item of session?.conversations ?? []) {
      if (item.topicStatus && item.status === 'blocked') item.status = item.topicStatus;
      delete item.topicStatus;
    }
    return state;
  };
  const stored = (state: DeckState, session: Session) => {
    if (!session.topics && !session.conversations.some(item => item.later || item.approved?.archiveIds)) return state;
    // An earlier build cannot execute a scoped Approval or release a Plan put
    // aside for Later. Leave the saved state and receipts readable by that build
    // while pausing discovery and hiding its old Approve controls for these rows.
    const body: StoredSession = { ...session, conversations: session.conversations.map(item => {
      const owned = item.planId || item.later || item.approved?.archiveIds;
      return owned && ['ready', 'applying', 'preparing'].includes(item.status) ?
        { ...item, status: 'blocked', topicStatus: item.status } : item;
    }) };
    if (body.permanent) {
      delete body.permanent;
      body.topicPipeline = true;
    }
    return { ...state, session: body };
  };
  const selected = () => (selection.get() as { id: string } | undefined)?.id ?? null;
  const putState = (state: DeckState) => {
    const session = state.session!;
    put.run(session.id, session.mailbox.accountId, session.mailbox.mailboxId, JSON.stringify(stored(state, session)));
  };

  // Import the former singleton once. A one-off review grants no permission to
  // start scheduled discovery or screening. Keep its identity and checkpoints
  // so queued approvals, tool calls and uncertain operations can still settle.
  triageTransaction(db, () => {
    if (selection.get()) return;
    const saved = fromRow(legacy.get());
    const session = saved.session;
    if (session && session.version === deckVersion) {
      delete session.next;
      if (session.phase === 'switching') session.phase = 'active';
      events.importLegacy(session);
      putState(saved);
      saveSelection.run(session.id);
    } else {
      if (session) events.retireLegacy(session);
      saveSelection.run(null);
    }
  });

  const activeClaims = (session: Session) => session.conversations.filter(row =>
    !row.coveredBy && !['done', 'moved'].includes(row.status));
  const coveredIds = (row: Session['conversations'][number]) => coverageOf(row).flatMap(member => member.emailIds);
  const accountPeers = (session: Session) => all.all().flatMap(row => {
    const peer = fromRow(row).session;
    return peer && peer.id !== session.id && peer.mailbox.accountId === session.mailbox.accountId ? [peer] : [];
  });
  const otherPlans = (session: Session, emailId: string) => accountPeers(session).flatMap(peer =>
    activeClaims(peer).filter(row => coveredIds(row).includes(emailId)).map(row => row.conversationId));

  const dispatchIds = (row: Session['conversations'][number]) => row.archivePending ?
    [row.archivePending.source.emailId] : row.archiveStarted && !row.approved?.archiveIds ? coveredIds(row) : [];

  // Called inside the same SQLite write transaction as the dispatch checkpoint.
  // Recheck across all Mailboxes so an independent runtime cannot save overlapping
  // new work after the archive was reserved, or reserve it behind such work.
  function guardArchive(before: Session | null, after: Session) {
    const peers = accountPeers(after);
    if (!peers.length) return;
    const old = new Map(before?.conversations.map(row => [row.conversationId, row]));
    const active = activeClaims(after);
    for (const row of active) {
      const previous = old.get(row.conversationId);
      const pending = dispatchIds(row).filter(id => !previous || !dispatchIds(previous).includes(id));
      if (pending.length && peers.some(peer => activeClaims(peer).some(other => coveredIds(other).some(id => pending.includes(id)))))
        throw new DeckError('Another Mailbox still needs this email.');
      const previousIds = previous && !previous.coveredBy && !['done', 'moved'].includes(previous.status) ? coveredIds(previous) : [];
      const added = coveredIds(row).filter(id => !previousIds.includes(id));
      if (added.length && peers.some(peer => activeClaims(peer).some(other =>
        dispatchIds(other).some(id => added.includes(id)))))
        throw new DeckError('Fastmail is settling an earlier archive for this email.');
    }
  }

  function make(initialId?: string) {
    let id = initialId;
    return decisionDeck({
      read: () => fromRow(id ? read.get(id) : undefined),
      save(state) {
        const session = state.session!;
        triageTransaction(db, () => {
          const previous = fromRow(id ? read.get(id) : undefined);
          if (id && previous.revision !== state.revision - 1) throw new DeckError('The Mailbox changed. Read it again.');
          guardArchive(previous.session, session);
          events.record(previous.session, session);
          putState(state);
          if (!id) saveSelection.run(session.id);
        });
        id = session.id;
      },
    }, ports, { managed: true, discoveryInterval, otherPlans });
  }
  function get(id: string) {
    const deck = decks.get(id);
    if (!deck) throw new DeckError('This Mailbox is unavailable. Read the Mailboxes list again.');
    return deck;
  }
  for (const { id } of all.all() as { id: string }[]) decks.set(id, make(id));

  function list() {
    return { selected: selected(), mailboxes: all.all().map(row => pipelineSummary(fromRow(row).session!)) };
  }
  function view(id = selected()) {
    return id ? get(id).view() : { revision: 0, session: null };
  }
  function select(id: string) {
    const board = get(id).view();
    saveSelection.run(id);
    return board;
  }
  async function openOrAdd(input: Mailbox) {
    const match = scope.get(input.accountId, input.mailboxId) as { id: string } | undefined;
    if (match) {
      const deck = get(match.id);
      if (!fromRow(read.get(match.id)).session?.permanent) {
        await ports.folder(input); // Revalidate the exact provider target before enabling continuous processing.
        if (disposed) throw new DeckError('Inbox Zero is reloading. Read Mailboxes again.');
        deck.enable();
      }
      return select(match.id);
    }
    const deck = make();
    const board = await deck.start(input);
    if (disposed) {
      await deck.dispose();
      throw new DeckError('Inbox Zero is reloading. Read Mailboxes again.');
    }
    decks.set(board.session!.id, deck);
    return board;
  }
  function add(input: Mailbox) {
    const key = JSON.stringify([input.accountId, input.mailboxId]);
    const pending = adding.get(key);
    if (pending) return pending;
    const opened = openOrAdd(input).finally(() => adding.delete(key));
    adding.set(key, opened);
    return opened;
  }
  return {
    get, add, list, view, select,
    threadReview(sessionId: string, conversationId: string, threadId: string) {
      return decks.get(sessionId)?.threadReview(conversationId, threadId) ?? null;
    },
    owns(accountId: string, conversationId: string, emailId: string, mailboxIds?: string[], except?: string) {
      return [...decks].some(([id, deck]) => id !== except && deck.owns(accountId, conversationId, emailId, mailboxIds));
    },
    wake() { return Promise.all([...decks.values()].map(deck => deck.wake())); },
    async dispose() {
      disposed = true;
      await Promise.allSettled(adding.values());
      await Promise.all([...decks.values()].map(deck => deck.dispose()));
    },
  };
}
