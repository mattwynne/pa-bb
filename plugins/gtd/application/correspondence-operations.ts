import { GtdError } from '../domain/errors.ts';
import { correspondenceDate, mailProvider } from '../domain/mail-links.ts';
import type { Conversation, ConversationOutcome, ConversationState, ProjectConversations } from './correspondence.ts';

type Reference = { source: string; id: string };
type Link = { title: string; url: string };
/** What a mail provider says of one conversation; GTD looks it up live and never stores it. */
export type MailStatus = { status: 'ok'; unread: number; sender: string | null; latestAt: string | null; threadKey?: string }
  | { status: 'unsupported' | 'account_missing' | 'account_mismatch' | 'not_found' | 'incomplete' | 'unavailable' };
/** A Project's conversations as the panel and Inbox Zero read them, and why its note does not show them, if it waits. */
export type ProjectCorrespondence = { active: { links: Link[] }; archived: { links: Link[] };
  snoozed: { links: (Link & { returnDate: string })[] }; notUpdated?: { id: string; reason: string } };
type ArchiveMatches = { status: 'ok'; partial: boolean; hasMore: boolean;
  matches: { account: string; id: number; email: string; subject: string; from: string | null; sentAt: string | null }[] }
  | { status: 'unconfigured' | 'unavailable' };
type ArchiveVerification = { status: 'verified'; url: string; title: string } | { status: 'ambiguous' | 'unresolved' | 'unavailable' };
type Refused = Exclude<ConversationOutcome['state'], 'applied' | 'unchanged'>;
type ChangeResult = { state: 'snoozed' | 'unsnoozed' | 'unchanged' }
  | { state: 'blocked'; reason: 'not_listed' | 'archived' | 'unread' | 'mail_unavailable' | 'full' | 'date_due' | 'conflict' | 'import_waiting' };

type AreaMailRow = { id: string; state: 'unread' | 'incomplete' | 'clear' };
/** What the Area mail read needs: the configured source, GTD's inventory and Areas, and GTD's lifetime. */
export type AreaMailPorts<P extends { id: string; status: string }, A> = {
  /** The configured source, by a key that changes when its settings do. */
  selection(): Promise<{ key: string }>;
  /** GTD's Projects and Areas, as the inventory lists them. */
  inventory(signal: AbortSignal): Promise<{ projects: { source: { id: string }; complete: boolean; projects: P[] };
    areas: { complete: boolean; areas: A[] } | null }>;
  /** The ID GTD has for an Area reference, and the Areas a Project belongs to. */
  area(ref: Reference): string | undefined; areasOf(areas: A[], project: P): { id: string }[];
  /** Whether GTD is shutting down, and the signal that ends every scan when it stops. */
  closing(): boolean; lifetime: AbortSignal;
};
/** What the Mail operations need: GTD's saved conversations and catalog, the mail-status lookup and the clock. */
export type CorrespondencePorts<P extends { id: string; status: string } = { id: string; status: string }, A = unknown> = {
  /** The Area mail read's ports, built after these operations and bound once they are. */
  areas(): AreaMailPorts<P, A>;
  conversations: ProjectConversations;
  /** The Project's ID in GTD's catalog. */
  project(input: Reference): string | undefined;
  /** A conversation's mail status from its provider. */
  mail(url: string): Promise<MailStatus>;
  /** Which part of the one-time import GTD waits for. */
  waiting(): { stage: 'projects' | 'areas' | 'people' | 'profiles' | 'standards' | 'correspondence'; reason: string; categories: string[] };
  /** The mail archive: a search, and the conversation link of one of its results. Each throws when the archive cannot answer. */
  archive: { search(input: { query: string; limit: number }, signal: AbortSignal): Promise<ArchiveMatches>;
    resolve(input: { account: string; id: number }, signal: AbortSignal): Promise<ArchiveVerification> };
  /** Writes the line that says the archive was unavailable. */
  warn(stage: 'correspondence_archive_search' | 'correspondence_archive_verify'): void;
  /** The ID GTD gives a saved URL. */
  conversationId(url: string): string;
  clock(): number;
};

/** What to do next after each refusal, in the words every door answers. */
export const refusals: Record<Refused | 'unknown', string> = {
  not_listed: 'List the project correspondence again and select the saved conversation ID.',
  not_found: 'List the project correspondence again and select the saved conversation ID.',
  unknown: 'Check the project reference with gtd_list_projects.',
  snoozed: 'Unsnooze this conversation before archiving it.',
  archived: 'Archived conversations cannot be snoozed.',
  full: 'Nothing changed: Active is full. A project keeps at most 40 active and snoozed conversations together; archive one to make room.',
  conflict: 'Nothing changed: this operationId was used for a different change. Use a fresh operationId.',
  not_read: 'GTD has not finished importing the conversations from Obsidian. Try again shortly; bb gtd catalog status shows why.',
};

/** Snoozed by date, as pages showed it, and Archived newest first. */
export const inState = (list: Conversation[], state: ConversationState) => state === 'archived'
  ? list.filter(row => row.state === state).reverse()
  : list.filter(row => row.state === state).sort((a, b) => (a.returnDate ?? '').localeCompare(b.returnDate ?? ''));

/** The conversations as the panel and Inbox Zero read them: each list in GTD's order. */
export const correspondenceOf = ({ conversations, notUpdated }: { conversations: Conversation[]; notUpdated?: { id: string; reason: string } }):
  ProjectCorrespondence => ({
  active: { links: inState(conversations, 'active').map(({ title, url }) => ({ title, url })) },
  archived: { links: inState(conversations, 'archived').map(({ title, url }) => ({ title, url })) },
  snoozed: { links: inState(conversations, 'snoozed').map(({ title, url, returnDate }) => ({ title, url, returnDate: returnDate! })) },
  ...(notUpdated && { notUpdated }),
});

/** Each link's mail status, four lookups at a time; a link no provider serves is unsupported without a lookup. */
export async function lookupCorrespondence<T extends { url: string }>(links: T[], lookup: (url: string) => Promise<MailStatus>,
  signal: AbortSignal) {
  const rows: { url: string; mail: MailStatus }[] = new Array(links.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, links.length) }, async () => {
    while (next < links.length) {
      signal.throwIfAborted();
      const index = next++;
      const { url } = links[index]!;
      rows[index] = { url, mail: mailProvider(url) !== null ? await lookup(url) : { status: 'unsupported' } };
    }
  }));
  return rows;
}

export const areaNoteBudget = 12;
export const areaMailBudget = 16;
/** Each Project's mail state from its active conversations, within the budgets of Projects and lookups. */
export async function lookupAreaCorrespondence(projects: { id: string; links: Link[] | undefined }[],
  lookup: (url: string) => Promise<MailStatus>, signal: AbortSignal): Promise<AreaMailRow[]> {
  const notes = projects.slice(0, areaNoteBudget);
  const selected = new Map<string, Link>();
  for (const link of notes.flatMap(note => note.links ?? [])) {
    if (selected.size >= areaMailBudget) break;
    if (mailProvider(link.url) !== null) selected.set(link.url, link);
  }
  const status = new Map((await lookupCorrespondence([...selected.values()], lookup, signal))
    .map(row => [row.url, row.mail]));
  return notes.map(({ id, links }) => {
    const results = links?.map(link => status.get(link.url));
    if (results?.some(mail => mail?.status === 'ok' && mail.unread > 0)) return { id, state: 'unread' };
    if (!results || results.some(mail => mail?.status !== 'ok')) return { id, state: 'incomplete' };
    return { id, state: 'clear' };
  });
}

/** Each user operation on a Project's saved conversations, for every front door that offers it. */
export function correspondenceOperations<P extends { id: string; status: string }, A>(ports: CorrespondencePorts<P, A>) {
  const app = ports.conversations;
  /** The Project's conversations: `null` until the import, `undefined` for an unknown Project. */
  const view = (input: Reference) => app.view(ports.project(input) ?? '');
  /** The Project's conversations and the one with this ID, if it has it. */
  const find = (input: Reference & { conversationId: string }) => {
    const current = view(input);
    return current && { current, row: current.conversations.find(row => ports.conversationId(row.url) === input.conversationId) };
  };
  /** The Project's conversations, or why there are none to read: GTD waits for its import, or has no such Project. */
  const read = (input: Reference) => {
    const current = view(input);
    return current === null ? { state: 'waiting' as const, waiting: ports.waiting() }
      : !current ? { state: 'unknown' as const } : { state: 'ready' as const, ...current };
  };
  /** A saved conversation's link and its provider, or why it cannot be opened. */
  const open = (input: Reference & { conversationId: string }): { state: 'not_read' | 'not_listed' | 'unsupported' }
    | { state: 'found'; row: Conversation; provider: 'gmail' | 'fastmail' } => {
    const found = find(input), row = found?.row;
    if (!row) return { state: found === null ? 'not_read' : 'not_listed' };
    const provider = mailProvider(row.url);
    return provider ? { state: 'found', row, provider } : { state: 'unsupported' };
  };
  const request = (input: Reference & { operationId: string }, url: string) =>
    ({ requestId: 'conversation:' + input.operationId, projectId: ports.project(input)!, url });
  const today = () => correspondenceDate(ports.clock());
  const blocked = (state: Refused): ChangeResult => ({ state: 'blocked',
    reason: state === 'not_found' || state === 'snoozed' ? 'not_listed' : state === 'not_read' ? 'import_waiting' : state });
  const changed = (outcome: ConversationOutcome, state: 'snoozed' | 'unsnoozed'): ChangeResult =>
    outcome.state === 'applied' ? { state } : outcome.state === 'unchanged' ? { state: 'unchanged' } : blocked(outcome.state);
  /** Snooze a conversation, change its date, or return it to Active. A snooze needs its provider to confirm no unread mail. */
  const change = async (input: Reference & { conversationId: string; operationId: string },
    edit: { kind: 'snooze'; returnDate: string } | { kind: 'unsnooze' }, signal: AbortSignal): Promise<ChangeResult> => {
    const found = find(input);
    if (!found?.row) return blocked(found === null ? 'not_read' : 'not_listed');
    const { row } = found;
    if (edit.kind === 'unsnooze') return changed(app.unsnooze(request(input, row.url)), 'unsnoozed');
    if (row.state === 'archived') return blocked('archived');
    if (edit.returnDate <= today()) return { state: 'blocked', reason: 'date_due' };
    if (!mailProvider(row.url)) return { state: 'blocked', reason: 'mail_unavailable' };
    const mail = await ports.mail(row.url);
    signal.throwIfAborted();
    if (mail.status !== 'ok') return { state: 'blocked', reason: 'mail_unavailable' };
    if (mail.unread) return { state: 'blocked', reason: 'unread' };
    if (edit.returnDate <= today()) return { state: 'blocked', reason: 'date_due' };
    return changed(app.snooze({ ...request(input, row.url), returnDate: edit.returnDate }), 'snoozed');
  };
  /** Look up mail for the active and snoozed conversations, and return each due or unread snoozed one to Active in one change. */
  const refresh = async (input: Reference, signal: AbortSignal) => {
    const before = view(input);
    if (!before) throw new GtdError(before === null ? 'import_waiting' : 'invalid_source');
    const snoozed = inState(before.conversations, 'snoozed');
    const rows = await lookupCorrespondence([...inState(before.conversations, 'active'), ...snoozed], ports.mail, signal);
    const mail = new Map(rows.map(({ url, mail }) => [url, mail]));
    const date = today();
    const due = snoozed.flatMap(({ title, url, returnDate }) => {
      const status = mail.get(url);
      const reason = returnDate! <= date ? 'date' as const : status?.status === 'ok' && status.unread > 0 ? 'unread' as const : undefined;
      return reason ? [{ title, url, date: returnDate!, reason }] : [];
    });
    signal.throwIfAborted();
    const moved = new Set(app.returnDue(ports.project(input)!, due.map(({ url, date }) => ({ url, returnDate: date }))));
    const after = view(input)!;
    return {
      correspondence: correspondenceOf(after),
      mail: inState(after.conversations, 'active').map(({ url }) => ({ url, mail: mail.get(url) ?? { status: 'unavailable' } as MailStatus })),
      returned: due.filter(row => moved.has(row.url)).map(({ title, url, reason }) => ({ title, url, reason })),
      snoozedMailIncomplete: inState(after.conversations, 'snoozed').some(row => row.returnDate! > date && mail.get(row.url)?.status !== 'ok'),
    };
  };
  /** Move one conversation from Active to Archived: the store's outcome, or why GTD could not ask it. */
  function archive(input: Reference & { conversationId: string; operationId: string }): ConversationOutcome {
    const found = find(input);
    if (!found?.row) return { state: found === null ? 'not_read' : 'not_listed' };
    return app.archive(request(input, found.row.url));
  }
  /** What a review's request came to: the link saved, or GTD's record of the request, from GTD's conversations alone. */
  function inspectReview({ url, operationId, ...input }: Reference & { url: string; operationId?: string }) {
    const current = view(input);
    if (!current) return 'unavailable' as const;
    if (current.conversations.some(row => row.url === url)) return 'linked' as const;
    const outcome = operationId && app.outcome('conversation:' + operationId);
    return !outcome ? 'receipt_missing' as const
      : outcome.state === 'applied' || outcome.state === 'unchanged' ? 'saved_link_missing' as const : 'not_saved' as const;
  }
  /** Search the mail archive for conversations to add. A caller who cancelled is answered unavailable, with no line. */
  async function findArchived(query: string, signal: AbortSignal): Promise<ArchiveMatches> {
    try { return await ports.archive.search({ query, limit: 15 }, signal); }
    catch {
      if (!signal.aborted) ports.warn('correspondence_archive_search');
      return { status: 'unavailable' };
    }
  }
  /** Resolve an archive result to its conversation link: unresolved unless the link is a mail conversation GTD can save. */
  async function verifyArchived(selection: { account: string; id: number }, signal: AbortSignal): Promise<ArchiveVerification> {
    try {
      const result = await ports.archive.resolve(selection, signal);
      return result.status === 'verified' && !mailProvider(result.url) ? { status: 'unresolved' } : result;
    } catch {
      if (!signal.aborted) ports.warn('correspondence_archive_verify');
      return { status: 'unavailable' };
    }
  }
  // The Area mail scans running, by source, Area and status.
  const areaScans = new Map<string, Promise<AreaMailRow[]>>();
  /** The mail state of each Project in an Area, or with none, with this status, from its active conversations. */
  async function scanAreaMail(input: { source: string; areaId: string | null; status: string }, selection: { key: string },
    signal: AbortSignal) {
    const area = ports.areas();
    const { projects, areas } = await area.inventory(signal);
    // The Area is named by its ID or by a path it has had.
    const areaId = input.areaId === null ? null : area.area({ source: input.source, id: input.areaId });
    if (input.source !== projects.source.id || !areas || areaId === undefined) throw new GtdError('invalid_source');
    if (!projects.complete || !areas.complete) return [];
    const matches = projects.projects.filter(project => {
      if (input.status !== 'all' && project.status !== input.status) return false;
      const assigned = area.areasOf(areas.areas, project);
      return areaId === null ? assigned.length === 0 : assigned.some(({ id }) => id === areaId);
    });
    // Each Project's active conversations, from GTD.
    const result = await lookupAreaCorrespondence(matches.map(({ id }) => {
      const current = app.view(id);
      return { id, links: current ? correspondenceOf(current).active.links : undefined };
    }), ports.mail, signal);
    if (area.closing() || signal.aborted) throw new GtdError('cancelled');
    if ((await area.selection()).key !== selection.key) throw new GtdError('source_unavailable');
    return result;
  }
  /** An Area's mail state. The same read already running is shared; at most three run, each for at most 25 seconds. */
  async function areaMailStatus(input: { source: string; areaId: string | null; status: string }, callerSignal: AbortSignal) {
    callerSignal.throwIfAborted();
    const area = ports.areas();
    const selection = await area.selection();
    if (area.closing()) throw new GtdError('cancelled');
    callerSignal.throwIfAborted();
    const key = JSON.stringify([selection.key, input.source, input.areaId, input.status]);
    const running = areaScans.get(key);
    if (running) return running;
    if (areaScans.size >= 3) return [];
    const signal = AbortSignal.any([area.lifetime, AbortSignal.timeout(25_000)]);
    const scan = scanAreaMail(input, selection, signal).finally(() => areaScans.delete(key));
    areaScans.set(key, scan);
    return scan;
  }
  /** Save a conversation its provider confirms. A repeated operation ID answers its first outcome. */
  const add = async (input: Reference & { url: string; title: string; status?: 'active' | 'archived'; expectedHash?: string;
    operationId: string }, signal: AbortSignal) => {
    const { operationId } = input;
    const notSaved = (code: Refused | 'unknown') => ({ state: 'not_saved' as const, operationId, nextAction: refusals[code],
      ...(code === 'not_read' || code === 'unknown' ? { failure: { stage: 'project_read' as const, code: 'source_unavailable' as const } } : {}) });
    const result = (outcome: ConversationOutcome) => outcome.state === 'applied'
      ? { state: 'added' as const, operationId, status: outcome.conversation.state, conversationId: ports.conversationId(input.url) }
      : outcome.state === 'unchanged' ? { state: 'already_linked' as const, status: outcome.conversation.state, conversationId: ports.conversationId(input.url) }
        : outcome.state === 'full' ? { code: 'invalid_section' as const, nextAction: refusals.full } : notSaved(outcome.state);
    if (!mailProvider(input.url)) return { code: 'unsupported' as const, nextAction: 'Supply a verified Fastmail or Gmail conversation URL.' };
    const current = view(input);
    if (!current) return notSaved(current === null ? 'not_read' : 'unknown');
    // A repeated request returns its first outcome.
    const prior = app.outcome('conversation:' + operationId);
    if (prior) return result(prior);
    if (input.expectedHash && input.expectedHash !== current.version) return { state: 'not_saved' as const, operationId, reason: 'changed' as const,
      nextAction: 'Review the current correspondence before approving another write.' };
    const existing = current.conversations.find(row => row.url === input.url);
    if (existing) return { state: 'already_linked' as const, status: existing.state, conversationId: ports.conversationId(existing.url) };
    const verified = await ports.mail(input.url);
    signal.throwIfAborted();
    if (verified.status !== 'ok') return { code: 'mail_unverified' as const, mailStatus: verified.status,
      nextAction: 'Check the link and the connected mailbox before adding it.' };
    return result(app.add({ ...request(input, input.url), title: input.title, state: input.status ?? 'active' }));
  };
  return { view, read, open, archive, change, refresh, add, inspectReview, findArchived, verifyArchived, areaMailStatus };
}
export type CorrespondenceOperations = ReturnType<typeof correspondenceOperations>;
