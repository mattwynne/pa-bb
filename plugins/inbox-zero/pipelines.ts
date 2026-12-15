import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import { DeckError, decisionDeck, deckVersion, pipelineSummary, type DeckPorts, type DeckState } from './deck.ts';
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

  const fromRow = (row: unknown): DeckState => row ? JSON.parse((row as { body: string }).body) : { revision: 0, session: null };
  const selected = () => (selection.get() as { id: string } | undefined)?.id ?? null;
  const putState = (state: DeckState) => {
    const session = state.session!;
    put.run(session.id, session.mailbox.accountId, session.mailbox.mailboxId, JSON.stringify(state));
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

  function make(initialId?: string) {
    let id = initialId;
    return decisionDeck({
      read: () => fromRow(id ? read.get(id) : undefined),
      save(state) {
        const session = state.session!;
        triageTransaction(db, () => {
          events.record(fromRow(id ? read.get(id) : undefined).session, session);
          putState(state);
          if (!id) saveSelection.run(session.id);
        });
        id = session.id;
      },
    }, ports, { managed: true, discoveryInterval });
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
