import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import { DeckChanged, DeckError, absorbTopic, decisionDeck, coverageOf, outstanding, ownsTopic, pipelineSummary, type DeckPorts, type DeckState } from './deck.ts';
import { archiveReviews } from './archive-review.ts';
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
  finishedAt?(sessionId: string, conversationId: string): number | undefined;
}, discoveryInterval?: number) {
  const all = db.prepare('SELECT id, body FROM iz_pipelines ORDER BY rowid');
  const read = db.prepare('SELECT body FROM iz_pipelines WHERE id=?');
  const scope = db.prepare('SELECT id FROM iz_pipelines WHERE account_id=? AND mailbox_id=?');
  const put = db.prepare(`INSERT INTO iz_pipelines (id, account_id, mailbox_id, body) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET body=excluded.body`);
  const selection = db.prepare('SELECT id FROM iz_pipeline_selection WHERE key=1');
  const saveSelection = db.prepare('INSERT INTO iz_pipeline_selection VALUES (1, ?) ON CONFLICT(key) DO UPDATE SET id=excluded.id');
  const decks = new Map<string, Deck>();
  const adding = new Map<string, Promise<ReturnType<Deck['view']>>>();
  let disposed = false;

  const fromRow = (row: unknown): DeckState => row ? JSON.parse((row as { body: string }).body) : { revision: 0, session: null };
  const selected = () => (selection.get() as { id: string } | undefined)?.id ?? null;
  const putState = (state: DeckState) => {
    const session = state.session!;
    put.run(session.id, session.mailbox.accountId, session.mailbox.mailboxId, JSON.stringify(state));
  };

  const activeClaims = (session: Session) => session.conversations.filter(outstanding);
  const coveredIds = (row: Session['conversations'][number]) => [
    ...coverageOf(row).flatMap(member => member.emailIds), ...(row.pendingTopicMembers ?? []).flatMap(member => member.emailIds),
  ];
  const accountPeers = (session: Session) => all.all().flatMap(row => {
    const peer = fromRow(row).session;
    return peer && peer.id !== session.id && peer.mailbox.accountId === session.mailbox.accountId ? [peer] : [];
  });
  type Row = Session['conversations'][number];
  const unsettled = (row: Row) => Boolean(row.approved || row.archiveStarted || row.archivePending ||
    row.status === 'needs_you' || row.status === 'applying');
  const verified = (session: Session, row: Row) => [{ ...row, mailboxId: session.mailbox.mailboxId }, ...(row.related ?? [])].every(member =>
    member.emailIds.every(id => member.source?.sources.some(source => source.emailId === id &&
      source.accountId === session.mailbox.accountId && source.mailboxIds.includes(member.mailboxId ?? session.mailbox.mailboxId))));

  function settleCollision(ownerSession: Session, owner: Row, sourceSession: Session, source: Row, upgrade: boolean) {
    if (source.later && !unsettled(owner)) owner.later = true;
    if (!owner.topicDispute && (!upgrade || verified(ownerSession, owner) && verified(sourceSession, source)) && !unsettled(source)) {
      absorbTopic(ownerSession, owner, sourceSession, source);
      return;
    }
    // Leave original Plans and receipts inspectable until the owner settles the conflict.
    source.topicOwner = { sessionId: ownerSession.id, conversationId: owner.conversationId };
    for (const row of [owner, source]) {
      row.topicDispute = true;
      row.status = 'needs_you';
      row.attention = { reason: 'Two saved Plans claim this Topic.',
        nextStep: 'Check the earlier Plan and any receipts before settling the outstanding work.' };
    }
  }

  // A separate transactional cutover leaves the earlier migration marker and receipts intact.
  triageTransaction(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS iz_topic_ownership_upgrade (id INTEGER PRIMARY KEY CHECK (id=1))');
    if (db.prepare('SELECT 1 FROM iz_topic_ownership_upgrade WHERE id=1').get()) return;
    const records = all.all().map(fromRow).filter(state => state.session);
    const owners = new Map<string, { session: Session; row: Row }>();
    const changed = new Set<Session>();
    for (const { session } of records) for (const row of session!.conversations.filter(ownsTopic)) {
      const key = JSON.stringify([session!.mailbox.accountId, row.topicId]);
      const owner = owners.get(key);
      if (!owner) owners.set(key, { session: session!, row });
      else {
        settleCollision(owner.session, owner.row, session!, row, true);
        changed.add(owner.session);
        changed.add(session!);
      }
    }
    for (const state of records) if (changed.has(state.session!)) {
      state.revision++;
      putState(state);
    }
    db.prepare('INSERT INTO iz_topic_ownership_upgrade VALUES (1)').run();
  });

  function claimTopics(before: Session | null, after: Session) {
    const owned = new Map<string, { session: Session; row: Row; state?: DeckState }>();
    const changed = new Map<DeckState, Session>();
    const remember = (session: Session, row: Row, state?: DeckState) => {
      if (row.topicId && !owned.has(row.topicId)) owned.set(row.topicId, { session, row, state });
    };
    const peers = all.all().map(fromRow).filter(state => state.session?.mailbox.accountId === after.mailbox.accountId &&
      state.session?.id !== after.id);
    // A Plan can own mail in another monitored folder. Queue the check
    // there in the transaction that records the manual finish.
    const finished = after.conversations.filter(row => row.result?.markedDoneAt && row.related?.some(member => member.mailboxId) &&
      before?.conversations.some(old => old.conversationId === row.conversationId &&
        old.result?.archiveState === 'not_run' && !old.result.markedDoneAt));
    for (const state of peers) {
      const peer = state.session!;
      const checks = finished.flatMap(row => archiveReviews(peer, row, after));
      if (checks.length) {
        changed.set(state, structuredClone(peer));
        (peer.archiveReviews ??= []).push(...checks);
      }
      for (const row of peer.conversations.filter(ownsTopic)) remember(peer, row, state);
    }
    // A correction into an existing Topic keeps the incumbent regardless of queue order.
    for (const row of after.conversations.filter(ownsTopic)) {
      if (before?.conversations.some(prior => prior.conversationId === row.conversationId &&
          prior.topicId === row.topicId && ownsTopic(prior))) remember(after, row);
    }
    // An unresolved disputed Plan is still a lock if its original owner was settled.
    for (const state of peers) {
      const peer = state.session!;
      for (const row of peer.conversations.filter(row => outstanding(row) && row.topicDispute))
        remember(peer, row, state);
    }
    for (const row of after.conversations.filter(row => outstanding(row) && row.topicDispute)) remember(after, row);
    for (const row of after.conversations.filter(ownsTopic)) {
      if (row.coveredBy) continue;
      const owner = owned.get(row.topicId!);
      if (!owner) { remember(after, row); continue; }
      if (owner.row === row) continue;
      if (owner.state && !changed.has(owner.state)) changed.set(owner.state, structuredClone(owner.session));
      settleCollision(owner.session, owner.row, after, row, false);
    }
    for (const [state, original] of changed) {
      guardArchive(original, state.session!);
      events.record(original, state.session!);
      state.revision++;
      putState(state);
    }
    return changed.size > 0;
  }

  const dispatchIds = (row: Session['conversations'][number]) => row.archivePending ? [row.archivePending.source.emailId] : [];

  // Called inside the same SQLite write transaction as the dispatch checkpoint.
  // Recheck across all Mailboxes so an independent runtime cannot save overlapping
  // new work after the archive was reserved, or reserve it behind such work.
  function guardArchive(before: Session | null, after: Session) {
    const peers = accountPeers(after);
    const old = new Map(before?.conversations.map(row => [row.conversationId, row]));
    const active = activeClaims(after);
    for (const row of active) {
      const previous = old.get(row.conversationId);
      const pending = dispatchIds(row).filter(id => !previous || !dispatchIds(previous).includes(id));
      const others = [...active.filter(other => other !== row), ...peers.flatMap(activeClaims)]
        .filter(other => other.topicOwner?.sessionId !== after.id || other.topicOwner.conversationId !== row.conversationId);
      if (pending.length && others.some(other => coveredIds(other).some(id => pending.includes(id))))
        throw new DeckError('Another Mailbox still needs this email.');
      const previousIds = previous && !previous.coveredBy && !['done', 'moved'].includes(previous.status) ? coveredIds(previous) : [];
      const added = coveredIds(row).filter(id => !previousIds.includes(id));
      if (added.length && others.some(other => dispatchIds(other).some(id => added.includes(id))))
        throw new DeckError('Fastmail is settling an earlier archive for this email.');
    }
  }

  // A Topic ID represents the same work across this account. Copy association metadata
  // transactionally, without passing peer Plans through the ownership or approval machinery.
  function saveTopicAssociations(before: Session | null, after: Session) {
    const previous = new Map(before?.topics.topics.map(topic => [topic.id, topic]));
    const changed = new Map(after.topics.topics.filter(topic => {
      const prior = previous.get(topic.id);
      return !prior || prior.revision !== topic.revision || !isDeepStrictEqual(prior.finding, topic.finding) ||
        prior.independent !== topic.independent;
    }).map(topic => [topic.id, topic]));
    if (!changed.size) return;
    for (const row of all.all()) {
      const state = fromRow(row);
      const peer = state.session;
      if (!peer || peer.id === after.id || peer.mailbox.accountId !== after.mailbox.accountId) continue;
      let copied = false;
      for (const topic of peer.topics.topics) {
        const next = changed.get(topic.id);
        if (!next) continue;
        if ((topic.associationState === 'owner' || topic.associationState === 'removed') &&
            next.associationState !== 'owner' && next.associationState !== 'removed') continue;
        if (next.independent) topic.independent = true;
        topic.revision = next.revision;
        topic.associationState = next.associationState;
        if (next.association) topic.association = next.association;
        else delete topic.association;
        if (next.shortlist) topic.shortlist = next.shortlist;
        else delete topic.shortlist;
        topic.lookupEvidence = next.lookupEvidence;
        if (next.finding) topic.finding = next.finding;
        else delete topic.finding;
        copied = true;
      }
      if (copied) {
        state.revision++;
        putState(state);
      }
    }
  }

  function make(initialId?: string) {
    let id = initialId;
    return decisionDeck({
      read: () => fromRow(id ? read.get(id) : undefined),
      save(state, topicsOnly) {
        const session = state.session!;
        const attached = triageTransaction(db, () => {
          const previous = fromRow(id ? read.get(id) : undefined);
          if (id && previous.revision !== state.revision - 1) throw new DeckChanged('The Mailbox changed. Read it again.');
          saveTopicAssociations(previous.session, session);
          const attached = !topicsOnly && claimTopics(previous.session, session);
          if (!topicsOnly) {
            guardArchive(previous.session, session);
            events.record(previous.session, session);
          }
          putState(state);
          if (!id) saveSelection.run(session.id);
          return attached;
        });
        id = session.id;
        if (attached) for (const [peerId, peer] of decks) if (peerId !== id) void peer.wake();
      },
    }, ports, { discoveryInterval, accountPeers, finishedAt: events.finishedAt,
      async checkPeerPlans(sessionId, mailbox, present) {
        for (const [peerId, peer] of decks)
          if (peerId !== sessionId) await peer.checkDepartures(mailbox, present);
      },
    });
  }
  function get(id: string) {
    const deck = decks.get(id);
    if (!deck) throw new DeckError('This Mailbox is unavailable. Read the Mailboxes list again.');
    return deck;
  }
  for (const { id } of all.all() as { id: string }[]) decks.set(id, make(id));

  function list() {
    return { selected: selected(), mailboxes: all.all().map(row => {
      const session = fromRow(row).session!;
      return (decks.get(session.id)?.summary ?? pipelineSummary)(session);
    }) };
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
    if (match) return select(match.id);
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
