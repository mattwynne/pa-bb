import type { z } from 'zod';
import type { DoneEntry, doneReopen, Todo } from './deck-contract.ts';
import { DeckError } from './deck-errors.ts';
import type { Conversation, DeckPorts, Session } from './deck.ts';
import { lookup, membersOf, outstanding, reviewThreadBinding } from './plan-rows.ts';
import { checklistPrompt } from './review-checklist.ts';

type FinishedReviewState = {
  live(sessionId: string): Session;
  edit<T>(sessionId: string, conversationId: string, change: (row: Conversation, session: Session) => T): T;
  editDone<T>(sessionId: string, doneId: string, change: (entry: DoneEntry, session: Session) => T): T;
};

export function finishedReviewThreads({ live, edit, editDone }: FinishedReviewState,
  ports: Pick<DeckPorts, 'archive' | 'diagnose' | 'matches' | 'reopen' | 'send' | 'state'>, disposal: AbortSignal) {
  let nextMovedReadBack = 0;
  const rowClosures = new Map<string, Promise<void>>();
  const threadTasks = new Map<string, Promise<unknown>>();
  const doneRetryAt = new Map<string, number>();
  let doneRun: Promise<void> | undefined;

  const matches = (threadId: string, sessionId: string, conversationId: string) =>
    ports.matches(threadId, sessionId, reviewThreadBinding(live(sessionId), threadId, conversationId));

  function closeRow(conversationId: string, work: () => Promise<void>) {
    const done = Promise.resolve().then(work).finally(() => { rowClosures.delete(conversationId); });
    rowClosures.set(conversationId, done);
    return done;
  }

  /** Another outstanding Plan uses this Thread or Conversation, so its Thread stays open. */
  const dependsOn = (session: Session, entry: DoneEntry) => session.conversations.some(row => outstanding(row) &&
    (row.threadId === entry.threadId || membersOf(row).some(member => member.conversationId === entry.conversationId)));
  /** Serialize archives and Reopen for the BB Thread, including when different rows share it. */
  const threadTask = <T>(threadId: string, work: () => Promise<T>) => {
    const prior = threadTasks.get(threadId);
    const task: Promise<T> = (prior ? prior.catch(() => {}).then(work) : work()).finally(() => {
      if (threadTasks.get(threadId) === task) threadTasks.delete(threadId);
    });
    threadTasks.set(threadId, task);
    return task;
  };
  const sharing = (session: Session, entry: DoneEntry) => (session.done ?? []).filter(row => row.threadId === entry.threadId);
  const retryDone = (entry: DoneEntry, wait: number) => { doneRetryAt.set(entry.id, Date.now() + wait); };

  function retryDoneRead(entry: DoneEntry) {
    retryDone(entry, 60_000);
    if (!disposal.aborted) ports.diagnose('done_thread_archive', 'unavailable');
  }

  /** Archive a Done entry's BB Thread once it is verifiably idle. An unconfirmed archive is read back, never repeated. */
  function archiveDone(sessionId: string, entry: DoneEntry & { threadId: string; conversationId: string }) {
    return threadTask(entry.threadId, async () => {
      const host = await ports.state(entry.threadId);
      if (host.archived) {
        if (!await matches(entry.threadId, sessionId, entry.conversationId)) return retryDone(entry, 300_000);
        return editDone(sessionId, entry.id, live => { if (live.thread === 'waiting') live.thread = 'archived'; });
      }
      if (!host.idle || host.busy || host.failed || host.interaction || host.pending.length) return retryDone(entry, 30_000);
      // Checklist has a read-only RPC. Its thread agent owns todo_write.
      // Consume this display request once, after every approved removal was verified.
      const item = lookup(live(sessionId), entry.conversationId);
      if (item?.finishChecklist && item.doneId === entry.id && item.approved?.archiveTodo) {
        if (!await matches(entry.threadId, sessionId, entry.conversationId)) return retryDone(entry, 300_000);
        const claimed = edit(sessionId, entry.conversationId, (row, session) => {
          if (disposal.aborted || !row.finishChecklist || row.doneId !== entry.id || dependsOn(session, entry) ||
              !session.done?.some(other => other.id === entry.id && other.thread === 'waiting')) return false;
          delete row.finishChecklist;
          return true;
        });
        if (claimed) {
          const todos: Todo[] = item.approved.steps.map(content => ({ content, status: 'completed' }));
          todos.push({ ...item.approved.archiveTodo, status: 'completed' });
          try { await ports.send(entry.threadId, checklistPrompt(todos, true)); }
          catch { ports.diagnose('checklist_finish', 'unconfirmed'); }
        }
        return retryDone(entry, 10_000);
      }
      // Checkpoint before dispatch. A lost reply or restart is settled by reading BB.
      const claimed = editDone(sessionId, entry.id, (live, session) => {
        // A Reopen of any entry for this Thread keeps it open.
        if (disposal.aborted || live.thread !== 'waiting' || dependsOn(session, live) ||
            sharing(session, live).some(row => row.thread === 'reopening')) return false;
        live.thread = 'checking';
        return true;
      });
      if (!claimed || disposal.aborted) return;
      const outcome = await ports.archive(entry.threadId, sessionId,
        lookup(live(sessionId), entry.conversationId)?.threadBinding ?? entry.conversationId).catch(() => 'unconfirmed' as const);
      if (outcome === 'busy' || outcome === 'dependent' || outcome === 'unavailable') {
        // Nothing was dispatched. Look again later.
        editDone(sessionId, entry.id, live => { if (live.thread === 'checking') live.thread = 'waiting'; });
        return retryDone(entry, outcome === 'busy' ? 30_000 : outcome === 'unavailable' ? 60_000 : 300_000);
      }
      editDone(sessionId, entry.id, live => { if (live.thread === 'checking') live.thread = outcome; });
      if (outcome === 'unconfirmed') ports.diagnose('done_thread_archive', 'unconfirmed');
    });
  }
  /** Settle an archive interrupted by a restart: read BB once, and never dispatch again. */
  function readBackDone(sessionId: string, entry: DoneEntry & { threadId: string; conversationId: string }) {
    return threadTask(entry.threadId, async () => {
      const bound = await matches(entry.threadId, sessionId, entry.conversationId);
      const archived = bound && (await ports.state(entry.threadId)).archived;
      editDone(sessionId, entry.id, live => { if (live.thread === 'checking') live.thread = archived ? 'archived' : 'unconfirmed'; });
      if (!archived) ports.diagnose('done_thread_archive', 'unconfirmed');
    });
  }
  function settleDone(sessionId: string) {
    if (doneRun || disposal.aborted) return;
    doneRun = (async () => {
      const now = Date.now();
      let attempts = 0;
      for (const entry of live(sessionId).done ?? []) {
        if (disposal.aborted || attempts >= 3) return;
        if (!entry.threadId || !entry.conversationId || threadTasks.has(entry.threadId)) continue;
        const bound = entry as DoneEntry & { threadId: string; conversationId: string };
        if (entry.thread === 'reopening') {
          // A Reopen was interrupted before BB confirmed it. Report it honestly; the owner can reopen again.
          editDone(sessionId, entry.id, live => { if (live.thread === 'reopening') live.thread = 'reopen_unconfirmed'; });
          continue;
        }
        if (entry.thread === 'checking' && (doneRetryAt.get(entry.id) ?? 0) <= now) {
          attempts++;
          await readBackDone(sessionId, bound).catch(() => retryDoneRead(entry));
          continue;
        }
        if (entry.thread !== 'waiting' || (doneRetryAt.get(entry.id) ?? 0) > now) continue;
        if (dependsOn(live(sessionId), entry)) {
          retryDone(entry, 30_000);
          continue;
        }
        attempts++;
        // A failed read leaves the entry waiting. Look again later rather than on every tick.
        await archiveDone(sessionId, bound).catch(() => retryDoneRead(entry));
      }
    })().catch(() => { if (!disposal.aborted) ports.diagnose('done_thread_archive', 'unavailable'); })
      .finally(() => { doneRun = undefined; });
  }

  /** Unarchive and return a Done entry's BB Thread. Earlier effects are never repeated or approved again. */
  async function reopenDone({ sessionId, doneId }: z.output<typeof doneReopen>) {
    if (disposal.aborted) throw new DeckError('Inbox Zero is reloading. Read Done again.');
    const entry = live(sessionId).done?.find(row => row.id === doneId);
    if (!entry) throw new DeckError('This Done entry is unavailable. Read Done again.');
    const { threadId, conversationId } = entry;
    if (!threadId || !conversationId) throw new DeckError('This Done entry has no BB Thread to reopen.');
    // Saved before any request, so no later tick or restart archives this Thread again, including for another
    // Done entry that shares it. An attempt interrupted by a restart is reported as unconfirmed.
    editDone(sessionId, doneId, (live, session) => {
      live.thread = 'reopening';
      for (const row of sharing(session, live)) if (row.thread === 'waiting') row.thread = 'reopening';
    });
    // Runs after any archive already in flight for this Thread.
    const opened = await threadTask(threadId, async () => {
      let confirmed = false;
      try { confirmed = await matches(threadId, sessionId, conversationId) && await ports.reopen(threadId); }
      catch { confirmed = false; }
      editDone(sessionId, doneId, (live, session) => {
        live.thread = confirmed ? 'reopened' : 'reopen_unconfirmed';
        if (confirmed) live.reopenedAt = Date.now();
        // Entries sharing the Thread show its state. An archive read back after a restart is still settled first.
        for (const row of sharing(session, live)) {
          if (row === live || row.thread === 'checking') continue;
          if (row.thread === 'reopening') row.thread = live.thread;
          else if (confirmed) row.thread = 'reopened';
        }
      });
      if (!confirmed) ports.diagnose('done_thread_reopen', 'unconfirmed');
      return confirmed;
    });
    const current = structuredClone(live(sessionId).done!.find(row => row.id === doneId)!);
    return { outcome: opened ? 'opened' as const : 'unconfirmed' as const, ...(opened && { threadId }), entry: current };
  }

  const keepThreadOpen = (session: Session, item: Conversation) => session.conversations.some(row =>
    row !== item && row.threadId === item.threadId && outstanding(row)) || session.done?.some(entry =>
    entry.threadId === item.threadId && ['reopening', 'reopened', 'reopen_unconfirmed'].includes(entry.thread ?? ''));
  const requestedThreadArchive = (row: Conversation) => row.archiveThread || row.status === 'moved' && row.threadId && !row.chatArchive;

  async function archiveMovedRow(session: Session, item: Conversation) {
    const { threadId, conversationId } = item;
    if (rowClosures.has(conversationId) || threadId && keepThreadOpen(session, item)) return;
    if (!threadId) {
      if (item.archiveThread) edit(session.id, conversationId, live => { delete live.archiveThread; });
      return;
    }
    await closeRow(conversationId, () => threadTask(threadId, async () => {
      const current = live(session.id);
      const row = lookup(current, conversationId);
      if (disposal.aborted || !row || row.threadId !== threadId || keepThreadOpen(current, row)) return;
      if (row.status !== 'moved' && !row.coveredBy || row.resultArchived) {
        if (row.archiveThread) edit(session.id, conversationId, live => { delete live.archiveThread; });
        return;
      }
      if (!requestedThreadArchive(row) && row.chatArchive !== 'busy') return;
      // Checkpoint before dispatch. A lost reply or restart is reconciled by reading BB.
      edit(session.id, conversationId, live => {
        live.chatArchive = 'checking';
        delete live.archiveThread;
      });
      const result = await ports.archive(threadId, session.id, row.threadBinding ?? conversationId).catch(() => 'unconfirmed' as const);
      // Nothing was dispatched when a read failed first. Look again like a busy Thread.
      const outcome = result === 'unavailable' ? 'busy' as const : result;
      edit(session.id, conversationId, live => { live.chatArchive = outcome; });
      if (outcome === 'dependent' || outcome === 'unconfirmed') ports.diagnose('review_thread_archive', outcome);
    }));
  }

  async function settleMoved(session: Session) {
    const now = Date.now();
    const checkReadBack = now >= nextMovedReadBack;
    if (checkReadBack) nextMovedReadBack = now + 30_000;
    await Promise.all(session.conversations.map(async item => {
      if (requestedThreadArchive(item)) return archiveMovedRow(session, item);
      if (item.status !== 'moved' && !item.coveredBy || !item.threadId || item.resultArchived || item.chatArchive === 'archived') return;
      if (item.chatArchive === 'busy') {
        if (keepThreadOpen(session, item)) return;
        const host = await ports.state(item.threadId);
        if (!host.archived && (!host.idle || host.pending.length || host.interaction)) return;
        return archiveMovedRow(session, item);
      }
      if (!checkReadBack) return;
      if (!await matches(item.threadId, session.id, item.conversationId)) return;
      const host = await ports.state(item.threadId);
      if (host.archived) edit(session.id, item.conversationId, live => { live.chatArchive = 'archived'; });
      else if (item.chatArchive === 'checking') edit(session.id, item.conversationId, live => { live.chatArchive = 'unconfirmed'; });
    }).map(task => task.catch(() => ports.diagnose('review_thread_archive', 'unavailable'))));
  }

  function reusableBinding(session: Session, topicId: string | undefined) {
    if (!topicId) return;
    const previous = session.conversations.filter(row => row.topicId === topicId && row.status === 'done' && row.threadId).at(-1);
    if (!previous?.threadId || session.conversations.some(row => row.threadId === previous.threadId && outstanding(row)) ||
        session.done?.some(entry => entry.threadId === previous.threadId &&
          ['checking', 'unconfirmed', 'reopening', 'reopen_unconfirmed'].includes(entry.thread ?? ''))) return;
    return { threadId: previous.threadId, threadBinding: previous.threadBinding ?? previous.conversationId };
  }

  return {
    settleDone, settleMoved, reopen: reopenDone, reusableBinding,
    closingRow: (conversationId: string) => rowClosures.has(conversationId),
    pendingRowClosures: () => rowClosures.size ? Promise.allSettled(rowClosures.values()) : undefined,
    async drain() {
      await Promise.allSettled(rowClosures.values());
      await Promise.allSettled([doneRun, ...threadTasks.values()]);
    },
  };
}
