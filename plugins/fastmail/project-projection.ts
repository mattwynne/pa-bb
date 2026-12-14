import { z } from 'zod';
import { conversationTarget } from './correspondence.ts';
import { EmailUrlError, openPrimaryMail } from './email-url.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const account = z.string().regex(/^u[0-9a-f]{8}$/);
const state = z.string().min(1).max(256);
const threadIdentity = z.object({ provider: z.literal('fastmail'), accountId: account, threadId: id }).strict();
const link = z.object({
  url: z.string().max(2048), identity: threadIdentity.optional(), active: z.boolean(),
}).strict();
export const projectProjectionContract = {
  projectProjectionAccount: {
    input: z.null(),
    output: z.discriminatedUnion('status', [
      z.object({ status: z.literal('verified'), accountId: account, username: z.email().max(320).optional(),
        labels: z.enum(['ready', 'projects_missing', 'unavailable']) }),
      z.object({ status: z.enum(['token_missing', 'unavailable']) }),
    ]),
  },
  projectCorrespondenceProjection: {
    input: z.object({ accountId: account,
      projects: z.array(z.object({ title: z.string().min(1).max(240), links: z.array(link).min(1) }).strict()) }).strict(),
    output: z.object({
      status: z.enum(['off', 'applied', 'incomplete', 'unavailable']),
      observations: z.array(z.object({
        url: link.shape.url, identity: threadIdentity,
        latest: z.object({ at: z.number().int().nonnegative(), ids: z.array(id).min(1) }).nullable(),
        drafts: z.array(id), sent: z.array(id),
      }).strict()),
    }).strict(),
  },
};
type Input = z.infer<typeof projectProjectionContract.projectCorrespondenceProjection.input>;
type Result = z.infer<typeof projectProjectionContract.projectCorrespondenceProjection.output>;
type Client = Awaited<ReturnType<typeof openPrimaryMail>>;
const anchor = z.object({ id, threadId: id });
const thread = z.object({ id, emailIds: z.array(id).min(1) });
const email = anchor.extend({
  mailboxIds: z.record(id, z.literal(true)), keywords: z.record(z.string(), z.literal(true)), receivedAt: z.iso.datetime(),
});
const mailbox = z.object({
  id, name: z.string(), parentId: id.nullable(), role: z.string().nullable(),
  myRights: z.record(z.string(), z.boolean()),
});
type Mailbox = z.infer<typeof mailbox>;
type Email = z.infer<typeof email>;
const collection = <T extends z.ZodType>(schema: T) =>
  z.object({ list: z.array(schema), notFound: z.array(id), state });
const query = z.object({ ids: z.array(id), queryState: state, position: z.number().int().nonnegative(), total: z.number().int().nonnegative() });
const updated = z.record(id, z.union([z.null(), z.record(z.string(), z.unknown())])).nullable();
const setResult = z.object({
  updated: updated.optional(), created: z.record(z.string(), z.object({ id })).nullable().optional(),
  destroyed: z.array(id).nullable().optional(),
  notUpdated: z.record(id, z.unknown()).nullable().optional(),
  notCreated: z.record(z.string(), z.unknown()).nullable().optional(),
  notDestroyed: z.record(id, z.unknown()).nullable().optional(),
});
const fail = (stage: string, category = 'incomplete_metadata'): never => { throw new EmailUrlError(stage, category); };
const unique = <T>(values: T[]) => [...new Set(values)];
function sameIds(a: string[], b: string[]) {
  const expected = new Set(a);
  return a.length === b.length && expected.size === a.length && b.every(id => expected.delete(id));
}
const emailProperties = ['id', 'threadId', 'mailboxIds', 'keywords', 'receivedAt'];

function projectionReader(client: Client) {
  const limit = Math.min(client.maxObjectsInGet, 100);
  async function read<T extends { id: string }>(method: 'Thread/get' | 'Email/get', ids: string[],
    schema: z.ZodType<T>, stage: string, properties?: string[]) {
    const rows = new Map<string, T>();
    let snapshot: string | undefined;
    for (let start = 0; start < Math.max(1, ids.length); start += limit) {
      const batch = ids.slice(start, start + limit);
      const result = collection(schema).parse(await client.get(method, { ids: batch, ...(properties && { properties }) }, stage));
      if (snapshot !== undefined && snapshot !== result.state) fail(stage, 'state_changed');
      snapshot = result.state;
      if (!sameIds(batch, [...result.list.map(row => row.id), ...result.notFound])) fail(stage);
      for (const row of result.list) rows.set(row.id, row);
    }
    return { rows, state: snapshot! };
  }

  async function readThreads(projects: Input['projects'], emailState: string) {
    const links = projects.flatMap(project => project.links);
    const targets = new Map(links.map(({ url, identity }) => {
      const target = conversationTarget(url);
      if (!target || target.userId !== client.userId || client.hasAccount(target.rawContext) ||
          (identity && identity.accountId !== client.accountId)) return fail('projection_identity', 'account_or_route_mismatch');
      return [url, { target, identity }] as const;
    }));
    const anchors = await read('Email/get', unique([...targets.values()].flatMap(({ target, identity }) => identity ? [] : [target.emailId])),
      anchor, 'projection_anchors', ['id', 'threadId']);
    if (anchors.state !== emailState) fail('projection_anchors', 'state_changed');
    const threadIds = new Map([...targets].map(([url, { target, identity }]) => {
      const found = anchors.rows.get(target.emailId);
      // A canonical URL carries a thread ID. It still needs a verified account and Thread/get result
      // when the original anchor has gone. Older email-only URLs need the anchor to identify the thread.
      const threadId = identity?.threadId ?? found?.threadId ?? target.threadId;
      if (!threadId || (target.threadId && target.threadId !== threadId) || (found && found.threadId !== threadId))
        return fail('projection_identity', 'thread_unverified');
      return [url, threadId] as const;
    }));
    const threads = await read('Thread/get', unique([...threadIds.values()]), thread, 'projection_threads');
    for (const row of threads.rows.values()) {
      if (new Set(row.emailIds).size !== row.emailIds.length) fail('projection_threads');
    }
    for (const { target, identity } of targets.values()) {
      const found = anchors.rows.get(target.emailId);
      if (!identity && found && !threads.rows.get(found.threadId)?.emailIds.includes(found.id)) fail('projection_threads');
    }
    const members = new Map<string, string>();
    for (const [threadId, group] of threads.rows) {
      for (const emailId of group.emailIds) {
        if (members.has(emailId)) fail('projection_threads');
        members.set(emailId, threadId);
      }
    }
    return { threadIds, threads: threads.rows, threadState: threads.state, members };
  }

  async function membersOf(mailboxId: string) {
    const ids: string[] = [];
    let snapshot: { state: string; total: number } | undefined;
    do {
      const page = query.parse(await client.call('Email/query', {
        filter: { inMailbox: mailboxId }, position: ids.length, limit: 500, calculateTotal: true,
      }, 'projection_query'));
      if (page.position !== ids.length || page.ids.length > 500 ||
          (snapshot && (page.queryState !== snapshot.state || page.total !== snapshot.total)) ||
          ids.length + page.ids.length > page.total || (!page.ids.length && ids.length < page.total))
        fail('projection_query', 'state_changed');
      snapshot = { state: page.queryState, total: page.total };
      ids.push(...page.ids);
    } while (ids.length < snapshot.total);
    if (new Set(ids).size !== ids.length) fail('projection_query');
    return ids;
  }
  return { read, readThreads, membersOf };
}

async function mailboxes(client: Client) {
  const result = collection(mailbox).parse(await client.get('Mailbox/get', {
    properties: ['id', 'name', 'parentId', 'role', 'myRights'],
  }, 'projection_mailboxes'));
  const rows = new Map(result.list.map(row => [row.id, row]));
  if (result.notFound.length || rows.size !== result.list.length) fail('projection_mailboxes');
  return { rows, state: result.state };
}

function named(boxes: Iterable<Mailbox>, name: string, parentId: string | null) {
  const matches = [...boxes].filter(box => box.name === name && box.parentId === parentId);
  if (matches.length > 1 || (matches[0] && matches[0].role !== null)) fail('projection_mailboxes', 'ambiguous_scope');
  return matches[0];
}

/** Discover the authenticated mailbox and check the label prerequisite without reading any messages. */
export async function projectProjectionAccount(token: string | undefined, options: {
  fetch?: typeof fetch; signal: AbortSignal; diagnose: (stage: string, category: string) => void;
}): Promise<z.infer<typeof projectProjectionContract.projectProjectionAccount.output>> {
  if (!token) return { status: 'token_missing' };
  const diagnose = (error: unknown, stage: string) => {
    if (!options.signal.aborted) options.diagnose(stage, error instanceof EmailUrlError ? error.category :
      error instanceof z.ZodError ? 'invalid_response' : 'unknown');
  };
  try {
    const client = await openPrimaryMail(token, { ...options, ensureCurrent: () => options.signal.throwIfAborted() });
    const identity = { status: 'verified' as const, accountId: client.accountId, username: client.username };
    try {
      const { rows } = await mailboxes(client);
      const parent = named(rows.values(), 'Projects', null);
      named(rows.values(), 'Active', null);
      return { ...identity, labels: parent ? 'ready' : 'projects_missing' };
    } catch (error) {
      options.signal.throwIfAborted();
      diagnose(error, 'projection_label_check');
      return { ...identity, labels: 'unavailable' };
    }
  } catch (error) {
    diagnose(error, 'projection_account_check');
    return { status: 'unavailable' };
  }
}

function messageEvidence(ids: string[], emails: Map<string, Email>, sentMailbox: string | undefined) {
  let newest: NonNullable<Result['observations'][number]['latest']> | null = null;
  const drafts: string[] = [], sent: string[] = [];
  for (const emailId of ids) {
    const row = emails.get(emailId)!;
    if (row.keywords.$draft) {
      drafts.push(emailId);
      continue;
    }
    if (sentMailbox && row.mailboxIds[sentMailbox]) sent.push(emailId);
    const at = Date.parse(row.receivedAt);
    if (!Number.isSafeInteger(at) || at < 0) fail('projection_messages');
    if (!newest || at > newest.at) newest = { at, ids: [emailId] };
    else if (at === newest.at) newest.ids.push(emailId);
  }
  return { latest: newest, drafts, sent };
}

function right(box: Mailbox | undefined, permission: string) {
  if (box?.myRights[permission] !== true) fail('projection_rights', 'insufficient_rights');
}

/** Reconcile only the managed paths in one explicitly enabled primary personal account. */
export async function projectCorrespondence(input: Input, options: {
  token: string | undefined; fetch?: typeof fetch; signal: AbortSignal;
  diagnose: (stage: string, category: string) => void; onBackoff?: (header: string | null) => void;
}): Promise<Result> {
  const observations: Result['observations'] = [];
  let stage = 'projection_session';
  try {
    const client = await openPrimaryMail(options.token, { ...options, timeoutMs: 90_000, ensureCurrent: () => options.signal.throwIfAborted() });
    if (client.accountId !== input.accountId) fail(stage, 'account_mismatch');
    const reader = projectionReader(client);
    stage = 'projection_snapshot';
    const initial = await mailboxes(client);
    const parent = named(initial.rows.values(), 'Projects', null);
    if (!parent) return fail('projection_mailboxes', 'parent_missing');
    const active = named(initial.rows.values(), 'Active', null);
    const children = [...initial.rows.values()].filter(box => box.parentId === parent.id);
    if (children.some(box => box.role !== null) || new Set(children.map(box => box.name)).size !== children.length)
      return fail('projection_mailboxes', 'ambiguous_scope');
    const managed = active ? [...children, active] : children;
    const emailState = (await reader.read('Email/get', [], anchor, 'projection_email_state', ['id', 'threadId'])).state;
    const { threadIds, threads, threadState, members } = await reader.readThreads(input.projects, emailState);
    const current = new Map<string, Set<string>>();
    for (let start = 0; start < managed.length; start += 4) {
      await Promise.all(managed.slice(start, start + 4).map(async box =>
        current.set(box.id, new Set(await reader.membersOf(box.id)))));
    }
    const emailIds = unique([...members.keys(), ...[...current.values()].flatMap(ids => [...ids])]);
    const snapshot = await reader.read('Email/get', emailIds, email, 'projection_messages', emailProperties);
    if (snapshot.state !== emailState || snapshot.rows.size !== emailIds.length ||
        (await reader.read('Thread/get', [], thread, 'projection_thread_state')).state !== threadState ||
        (await mailboxes(client)).state !== initial.state) return fail(stage, 'state_changed');
    for (const [emailId, row] of snapshot.rows) {
      const memberships = Object.keys(row.mailboxIds);
      if (!memberships.length || memberships.some(id => !initial.rows.has(id)) ||
          (members.has(emailId) && members.get(emailId) !== row.threadId)) return fail(stage);
      for (const [id, actual] of current) {
        if (!!row.mailboxIds[id] !== actual.has(emailId)) return fail(stage);
      }
    }
    // Publish observations only after the complete, coherent membership read.
    const sentMailbox = [...initial.rows.values()].find(row => row.role === 'sent')?.id;
    const verifiedUrls = new Set(input.projects.flatMap(project => project.links.filter(link => link.identity).map(link => link.url)));
    for (const [url, threadId] of threadIds) {
      const group = threads.get(threadId);
      if (!group && !verifiedUrls.has(url)) continue;
      observations.push({ url, identity: { provider: 'fastmail', accountId: client.accountId, threadId },
        ...messageEvidence(group?.emailIds ?? [], snapshot.rows, sentMailbox) });
    }

    const desired = new Map<string, Set<string>>();
    const desiredActive = new Set<string>();
    for (const project of input.projects) {
      if (desired.has(project.title)) return fail('projection_mailboxes', 'ambiguous_scope');
      const ids = new Set<string>();
      for (const link of project.links) {
        for (const emailId of threads.get(threadIds.get(link.url)!)?.emailIds ?? []) {
          ids.add(emailId);
          if (link.active) desiredActive.add(emailId);
        }
      }
      // Keep the project view while it has a linked thread, even if its messages have since been deleted.
      desired.set(project.title, ids);
    }
    const obsolete = children.filter(box => !desired.has(box.name));
    for (const box of obsolete) {
      right(box, 'mayDelete');
      if ([...initial.rows.values()].some(other => other.parentId === box.id)) return fail('projection_mailboxes', 'nested_label');
    }

    stage = 'projection_create';
    const create: Record<string, { name: string; parentId: string | null }> = {};
    if (!active) create.active = { name: 'Active', parentId: null };
    let next = 0;
    for (const name of desired.keys()) {
      if (children.some(box => box.name === name)) continue;
      right(parent, 'mayCreateChild');
      create['project' + next++] = { name, parentId: parent.id };
    }
    // Single-label creation keeps the operation inside JMAP maxObjectsInSet, even with a large catalog.
    let mailboxSnapshot = initial;
    for (const [key, value] of Object.entries(create)) {
      const response = setResult.parse(await client.call('Mailbox/set', {
        ifInState: mailboxSnapshot.state, create: { [key]: value },
      }, stage));
      if (!response.created?.[key] || Object.keys(response.notCreated ?? {}).length) return fail(stage, 'set_refused');
      mailboxSnapshot = await mailboxes(client);
      if (named(mailboxSnapshot.rows.values(), value.name, value.parentId)?.id !== response.created[key].id)
        return fail(stage, 'readback_mismatch');
    }
    const boxes = mailboxSnapshot.rows;
    for (const box of managed) {
      const actual = boxes.get(box.id);
      if (!actual || actual.name !== box.name || actual.parentId !== box.parentId || actual.role !== box.role)
        return fail('projection_mailboxes', 'state_changed');
    }
    const projected = new Map<string, Set<string>>([
      [named(boxes.values(), 'Active', null)!.id, desiredActive],
      ...[...desired].map(([name, ids]) => [named(boxes.values(), name, parent.id)!.id, ids] as const),
      ...obsolete.map(box => [box.id, new Set<string>()] as const),
    ]);

    stage = 'projection_memberships';
    const archive = [...boxes.values()].filter(box => box.role === 'archive');
    const updates: { emailId: string; patch: Record<string, true | null>; expected: string[] }[] = [];
    for (const [emailId, row] of snapshot.rows) {
      const expected = new Set(Object.keys(row.mailboxIds));
      const patch: Record<string, true | null> = {};
      for (const [boxId, members] of projected) {
        const wanted = members.has(emailId);
        if (wanted === expected.has(boxId)) continue;
        right(boxes.get(boxId), wanted ? 'mayAddItems' : 'mayRemoveItems');
        patch['mailboxIds/' + boxId] = wanted ? true : null;
        if (wanted) expected.add(boxId); else expected.delete(boxId);
      }
      if (!expected.size) {
        if (archive.length !== 1) return fail(stage, 'archive_unverified');
        right(archive[0], 'mayAddItems');
        patch['mailboxIds/' + archive[0]!.id] = true;
        expected.add(archive[0]!.id);
      }
      if (Object.keys(patch).length) updates.push({ emailId, patch, expected: [...expected] });
    }

    let expectedEmailState = snapshot.state;
    const batchSize = Math.min(client.maxObjectsInSet, client.maxObjectsInGet, 50);
    for (let start = 0; start < updates.length; start += batchSize) {
      const batch = updates.slice(start, start + batchSize);
      const response = z.object({ newState: state }).and(setResult).parse(await client.call('Email/set', {
        ifInState: expectedEmailState, update: Object.fromEntries(batch.map(row => [row.emailId, row.patch])),
      }, stage));
      if (Object.keys(response.notUpdated ?? {}).length || !sameIds(Object.keys(response.updated ?? {}), batch.map(row => row.emailId)))
        return fail(stage, 'set_refused');
      const checked = await reader.read('Email/get', batch.map(row => row.emailId), email, 'projection_membership_readback', emailProperties);
      if (checked.state !== response.newState || batch.some(({ emailId, expected }) => {
        const before = snapshot.rows.get(emailId)!;
        const after = checked.rows.get(emailId);
        return !after || after.threadId !== before.threadId || after.receivedAt !== before.receivedAt ||
          !sameIds(Object.keys(before.keywords), Object.keys(after.keywords)) ||
          !sameIds(expected, Object.keys(after.mailboxIds));
      })) return fail(stage, 'readback_mismatch');
      expectedEmailState = checked.state;
    }

    stage = 'projection_cleanup';
    for (const box of obsolete) {
      const fresh = await mailboxes(client);
      const actual = fresh.rows.get(box.id);
      if (!actual || actual.name !== box.name || actual.parentId !== parent.id || actual.role !== null ||
          fresh.rows.get(parent.id)?.name !== 'Projects' || fresh.rows.get(parent.id)?.parentId !== null) return fail(stage, 'state_changed');
      if ((await reader.membersOf(box.id)).length) return fail(stage, 'mailbox_not_empty');
      // Even a message delivered after the empty read must survive: JMAP refuses destruction of a nonempty mailbox.
      const response = setResult.parse(await client.call('Mailbox/set', {
        ifInState: fresh.state, destroy: [box.id], onDestroyRemoveEmails: false,
      }, stage));
      if (!sameIds(response.destroyed ?? [], [box.id]) || Object.keys(response.notDestroyed ?? {}).length)
        return fail(stage, 'set_refused');
      if ((await mailboxes(client)).rows.has(box.id)) return fail(stage, 'readback_mismatch');
    }
    return { status: 'applied', observations };
  } catch (error) {
    options.diagnose(error instanceof EmailUrlError ? error.stage : stage,
      error instanceof EmailUrlError ? error.category : options.signal.aborted ? 'cancelled' :
        error instanceof z.ZodError ? 'invalid_response' : 'unknown');
    return { status: observations.length ? 'incomplete' : 'unavailable', observations };
  }
}
