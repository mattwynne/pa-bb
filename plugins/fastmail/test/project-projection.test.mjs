import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../dist/server.js';
import { projectCorrespondence } from '../project-projection.ts';

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const accountId = 'u1234abcd';
const url = 'https://app.fastmail.com/mail/Archive/T_fence.E_original?u=1234abcd';
const alternate = 'https://app.fastmail.com/mail/Archive/E_original?u=1234abcd';
const rights = { mayAddItems: true, mayRemoveItems: true, mayDelete: true, mayCreateChild: true };
const box = (id, name, parentId = null, role = null) => ({ id, name, parentId, role, myRights: { ...rights } });
const makeEmail = (id, memberships, keywords, day, threadId = 'T_fence') =>
  ({ id, threadId, receivedAt: `2026-01-${day}T12:00:00Z`, keywords, mailboxIds: Object.fromEntries(memberships.map(id => [id, true])) });

function mailboxFixture() {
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
    if (!request.body) return Response.json({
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
      return projectCorrespondence({ projects }, { accountId, token: 'synthetic-token', fetch,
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
const project = (title, active, address = url, identity) => ({ title, links: [{ url: address, active, identity }] });

test('reference and snoozed are projected, Active uses OR, Done removes the child, and restore and rename rebuild it', async () => {
  const f = mailboxFixture();
  const before = await f.run([project('Fence', false), project('Tools', true, alternate)]);
  assert.equal(before.status, 'applied');
  assert.deepEqual(before.observations.map(row => row.identity.threadId), ['T_fence', 'T_fence']);
  assert.deepEqual(f.memberships('E_original'), ['Active', 'Inbox', 'Personal', 'Projects/Fence', 'Projects/Tools']);
  assert.deepEqual(f.emails.get('E_original').keywords, { $seen: true, $flagged: true });
  assert.deepEqual(f.memberships('E_legacy'), ['Archive']);
  assert.deepEqual(f.emails.get('E_legacy').keywords, { $seen: true });
  assert.deepEqual(f.memberships('E_shared'), ['Personal', 'Personal/Active']);
  assert.ok(!f.boxes.has('b_legacy'));

  // The second project is Done. The first link stays a reference.
  assert.equal((await f.run([project('Fence', false)])).status, 'applied');
  assert.deepEqual(f.memberships('E_original'), ['Inbox', 'Personal', 'Projects/Fence']);

  // A user removed the remaining managed child. Both read and sent messages join the restored projection.
  f.removeProjectLabel('Fence');
  f.add(makeEmail('E_seen_reply', ['b_inbox'], { $seen: true }, '04'));
  assert.equal((await f.run([project('Fence', false)])).status, 'applied');
  assert.deepEqual(f.memberships('E_seen_reply'), ['Inbox', 'Projects/Fence']);
  f.add(makeEmail('E_sent_reply', ['b_sent'], { $seen: true }, '05'));
  const restored = await f.run([project('Fence', false), project('Tools and paint', true, alternate)]);
  assert.equal(restored.status, 'applied');
  assert.deepEqual(restored.observations[0].latest.ids, ['E_sent_reply']);
  assert.deepEqual(f.memberships('E_sent_reply'), ['Active', 'Projects/Fence', 'Projects/Tools and paint', 'Sent']);
  assert.deepEqual(f.memberships('E_seen_reply'), ['Active', 'Inbox', 'Projects/Fence', 'Projects/Tools and paint']);
  assert.equal((await f.run([project('Fence', false), project('Painting tools', true, alternate)])).status, 'applied');
  assert.deepEqual(f.memberships('E_sent_reply'), ['Active', 'Projects/Fence', 'Projects/Painting tools', 'Sent']);
  assert.deepEqual(f.logs, []);
});

test('deficient thread metadata does not authorize any removals or observations', async () => {
  const f = mailboxFixture();
  f.hooks['Thread/get'] = args => args.ids.length ? { list: [], notFound: [], state: 'PRIVATE_SENTINEL' } : null;
  assert.deepEqual(await f.run([project('Fence', true)]), { status: 'unavailable', observations: [] });
  assert.ok(!f.calls.some(([method]) => method.endsWith('/set')));
  assert.deepEqual(f.memberships('E_legacy'), ['Projects/Old project']);
  assert.deepEqual(f.logs, [['projection_threads', 'incomplete_metadata']]);
});

test('mail arriving during cleanup survives a refused delete and a later pass safely archives it', async () => {
  const f = mailboxFixture();
  f.hooks['Mailbox/set'] = args => {
    if (args.destroy?.includes('b_legacy') && !f.emails.has('E_race'))
      f.add(makeEmail('E_race', ['b_legacy'], {}, '06', 'T_other'));
  };
  assert.equal((await f.run([project('Fence', false)])).status, 'incomplete');
  assert.deepEqual(f.memberships('E_race'), ['Projects/Old project']);
  assert.equal((await f.run([project('Fence', false)])).status, 'applied');
  assert.deepEqual(f.memberships('E_race'), ['Archive']);
  assert.deepEqual(f.logs, [['projection_cleanup', 'set_refused']]);
});

test('the installed capability is private, refuses other callers, and is off unless the account is opted in', async () => {
  const prior = process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT;
  delete process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT;
  const host = createFakePluginHost({ pluginId: 'fastmail' });
  try {
    let requested = false;
    await plugin(host.bb, undefined, async () => { requested = true; throw Error('Unexpected provider call'); });
    const method = 'projectCorrespondenceProjection';
    await assert.rejects(host.harness.behavior.callRpc(method, { projects: [] }, { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } }), /Only GTD/);
    assert.deepEqual(await host.harness.behavior.callRpc(method, { projects: [] }, { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } }),
      { status: 'off', observations: [] });
    assert.equal(requested, false);
  } finally {
    if (prior !== undefined) process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT = prior;
    await host.harness.lifecycle.dispose();
  }
});
