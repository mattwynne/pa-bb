import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from '../dist/server.js';
import { accountId, alternate, mailboxFixture, makeEmail, url } from './project-projection-fixture.mjs';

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

test('projection RPCs are private and account status verifies only JMAP session and mailbox metadata', async () => {
  const fixture = mailboxFixture();
  const host = createFakePluginHost({ pluginId: 'fastmail' });
  try {
    await plugin(host.bb, undefined, fixture.fetch);
    const caller = { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } };
    const other = { experimental_caller: { kind: 'plugin', pluginId: 'inbox-zero' } };
    const call = (method, input, context = caller) => host.harness.behavior.callRpc(method, input, context);
    const account = () => call('projectProjectionAccount', null);
    await assert.rejects(call('projectCorrespondenceProjection', { accountId, projects: [] }, other), /Only GTD/);
    await assert.rejects(call('projectProjectionAccount', null, other), /Only GTD/);
    assert.deepEqual(await account(), { status: 'token_missing' });
    assert.deepEqual(fixture.calls, []);
    await host.harness.behavior.setSettings({ jmapApiToken: 'synthetic-token' });
    assert.deepEqual(await account(), { status: 'verified', accountId, username: 'verified@example.test', labels: 'ready' });
    assert.deepEqual(fixture.calls.map(([method]) => method), ['Mailbox/get']);
    fixture.boxes.delete('b_projects');
    assert.equal((await account()).labels, 'projects_missing');
    fixture.hooks['Mailbox/get'] = () => { throw new Error('secret in provider exception'); };
    assert.equal((await account()).labels, 'unavailable');
    fixture.hooks.session = () => new Response('private provider text', { status: 401 });
    assert.deepEqual(await account(), { status: 'unavailable' });
    const log = host.harness.inspection.logEntries.map(entry => entry.message).join('\n');
    assert.match(log, /Fastmail projection_account_check http_status=401/);
    assert.doesNotMatch(log, /private provider text|secret in provider exception|synthetic-token|verified@example/);
    delete fixture.hooks.session;
    fixture.calls.length = 0;
    assert.deepEqual(await call('projectCorrespondenceProjection', { accountId: 'u00000000', projects: [] }),
      { status: 'unavailable', observations: [] });
    assert.deepEqual(fixture.calls, [], 'account mismatch must stop before mailbox requests');
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
