import assert from 'node:assert/strict';
import { projectCorrespondence } from '../project-projection.ts';

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
export const accountId = 'u1234abcd';
export const url = 'https://app.fastmail.com/mail/Archive/T_fence.E_original?u=1234abcd';
export const alternate = 'https://app.fastmail.com/mail/Archive/E_original?u=1234abcd';
const rights = { mayAddItems: true, mayRemoveItems: true, mayDelete: true, mayCreateChild: true };
const box = (id, name, parentId = null, role = null) => ({ id, name, parentId, role, myRights: { ...rights } });
export const makeEmail = (id, memberships, keywords, day, threadId = 'T_fence') =>
  ({ id, threadId, receivedAt: `2026-01-${day}T12:00:00Z`, keywords, mailboxIds: Object.fromEntries(memberships.map(id => [id, true])) });

export function mailboxFixture() {
  const boxes = new Map([
    box('b_projects', 'Projects'), box('b_inbox', 'Inbox', null, 'inbox'), box('b_archive', 'Archive', null, 'archive'),
    box('b_sent', 'Sent', null, 'sent'), box('b_personal', 'Personal'), box('b_other_active', 'Active', 'b_personal'),
    box('b_legacy', 'Old project', 'b_projects'),
  ].map(row => [row.id, row]));
  const emails = new Map([
    makeEmail('E_original', ['b_inbox', 'b_personal'], { $seen: true, $flagged: true }, '01'),
    makeEmail('E_legacy', ['b_legacy'], { $seen: true }, '02', 'T_other'),
    makeEmail('E_shared', ['b_legacy', 'b_personal', 'b_other_active'], {}, '03', 'T_other'),
  ].map(row => [row.id, row]));
  const calls = [], logs = [];
  let emailState = 1, mailboxState = 1, nextBox = 1;
  const hooks = {};
  const state = prefix => prefix === 'e' ? `e${emailState}` : `b${mailboxState}`;
  const fetch = async (_endpoint, request) => {
    if (!request.body) return hooks.session?.() ?? Response.json({
      username: 'verified@example.test',
      apiUrl: 'https://synthetic.api.fastmail.com/jmap/api/', primaryAccounts: { [MAIL]: accountId },
      accounts: { [accountId]: { isPersonal: true, accountCapabilities: { [MAIL]: {} } } },
      capabilities: { [CORE]: { maxObjectsInGet: 2, maxObjectsInSet: 2 } },
    });
    const [[method, args, tag]] = JSON.parse(request.body).methodCalls;
    assert.equal(args.accountId, accountId);
    calls.push([method, args]);
    const respond = data => Response.json({ methodResponses: [[method, { accountId, ...data }, tag]] });
    const onMethod = hooks[method]?.(args);
    if (onMethod) return respond(onMethod);
    switch (method) {
      case 'Mailbox/get':
        return respond({ list: [...boxes.values()], notFound: [], state: state('b') });
      case 'Thread/get': {
        const list = args.ids.flatMap(id => {
          const emailIds = [...emails.values()].filter(row => row.threadId === id).map(row => row.id);
          return emailIds.length ? [{ id, emailIds }] : [];
        });
        return respond({ list, notFound: args.ids.filter(id => !list.some(row => row.id === id)), state: state('e') });
      }
      case 'Email/get':
        assert.ok(args.ids.length <= 2);
        return respond({ list: args.ids.flatMap(id => emails.has(id) ? [emails.get(id)] : []),
          notFound: args.ids.filter(id => !emails.has(id)), state: state('e') });
      case 'Email/query': {
        const ids = [...emails.values()].filter(row => row.mailboxIds[args.filter.inMailbox]).map(row => row.id);
        return respond({ ids: ids.slice(args.position, args.position + args.limit), total: ids.length, position: args.position, queryState: state('e') });
      }
      case 'Mailbox/set': {
        assert.equal(args.ifInState, state('b'));
        mailboxState++;
        if (args.create) {
          const created = {};
          for (const [key, { name, parentId }] of Object.entries(args.create)) {
            const id = `b_new${nextBox++}`;
            boxes.set(id, box(id, name, parentId));
            created[key] = { id };
          }
          return respond({ created });
        }
        assert.equal(args.onDestroyRemoveEmails, false);
        const [id] = args.destroy;
        if ([...emails.values()].some(row => row.mailboxIds[id]))
          return respond({ notDestroyed: { [id]: { type: 'mailboxHasEmail' } } });
        assert.equal(boxes.get(id).parentId, 'b_projects');
        boxes.delete(id);
        return respond({ destroyed: [id] });
      }
      case 'Email/set': {
        assert.equal(args.ifInState, state('e'));
        assert.deepEqual(Object.keys(args).sort(), ['accountId', 'ifInState', 'update']);
        const updated = {};
        for (const [id, patch] of Object.entries(args.update)) {
          const row = emails.get(id);
          for (const [path, value] of Object.entries(patch)) {
            assert.match(path, /^mailboxIds\//);
            const mailboxId = path.slice('mailboxIds/'.length);
            if (value) row.mailboxIds[mailboxId] = true; else delete row.mailboxIds[mailboxId];
          }
          assert.ok(Object.keys(row.mailboxIds).length);
          updated[id] = null;
        }
        emailState++;
        return respond({ updated, newState: state('e') });
      }
      default: throw Error('Unexpected method');
    }
  };
  return {
    calls, logs, hooks, boxes, emails, fetch,
    run(projects) {
      return projectCorrespondence({ accountId, projects }, { token: 'synthetic-token', fetch,
        signal: new AbortController().signal, diagnose: (...entry) => logs.push(entry) });
    },
    add(row) { emails.set(row.id, row); emailState++; },
    memberships(id) {
      return Object.keys(emails.get(id).mailboxIds).map(id => {
        const label = boxes.get(id);
        return label.parentId ? boxes.get(label.parentId).name + '/' + label.name : label.name;
      }).sort();
    },
    removeProjectLabel(name) {
      const label = [...boxes.values()].find(row => row.parentId === 'b_projects' && row.name === name);
      boxes.delete(label.id);
      for (const row of emails.values()) delete row.mailboxIds[label.id];
      emailState++;
      mailboxState++;
    },
  };
}
