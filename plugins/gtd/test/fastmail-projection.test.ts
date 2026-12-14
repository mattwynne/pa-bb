import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { doors, source } from './doors.ts';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { sqliteConversationStore } from '../adapters/conversation-sqlite.ts';
import { sqliteProjectStore } from '../adapters/project-sqlite.ts';
import { projectConversations } from '../application/correspondence.ts';
import { fastmailPollMs, fastmailProjectionLoop, fastmailProjectionProjects, observeFastmail } from '../application/fastmail-projection.ts';
import { shownInNote } from '../domain/conversation-note.ts';

const accountId = 'u1234abcd';
const url = (name: string) => `https://app.fastmail.com/mail/Archive/T_fence.${name}?u=1234abcd`;
const identity = { provider: 'fastmail', accountId, threadId: 'T_fence' };
const old = { at: 100, ids: ['E_old'] };
const incoming = { at: 200, ids: ['E_read_reply'] };
const outgoing = { at: 300, ids: ['E_sent_reply'] };

test('historical mail baselines once, and separate incoming and outgoing arrivals reopen eligible links across restarts', async t => {
  const h = createFakePluginHost({ pluginId: 'gtd' });
  t.after(() => h.harness.lifecycle.dispose());
  const db = h.bb.storage.database();
  const projects = sqliteProjectStore(db);
  const records = [
    { id: 'fence', title: 'Fence', status: 'active' as const },
    { id: 'tools', title: 'Tools', status: 'active' as const },
    { id: 'shed', title: 'Shed', status: 'done' as const },
  ];
  for (const project of records) projects.store.save({ ...project, areaIds: [], deferUntil: null });
  let catalog = sqliteConversationStore(db);
  catalog.importAll(() => {});
  let commands = projectConversations(catalog.store, value => value);
  const fenceUrl = url('E_old');
  const toolsUrl = url('E_link');
  for (const [projectId, address] of [['fence', fenceUrl], ['tools', toolsUrl], ['shed', fenceUrl]] as const)
    commands.add({ requestId: randomUUID(), projectId, url: address, title: 'Fence email', state: 'archived' });

  const sweep = (latest: typeof old, drafts: string[] = [], sent: string[] = []) => {
    const eligible = fastmailProjectionProjects(projects.store.list(), catalog.store.list, accountId);
    catalog.store.transaction(() => observeFastmail(eligible,
      [fenceUrl, toolsUrl].map(url => ({ url, identity, latest, drafts, sent })), catalog, commands, accountId, randomUUID));
  };
  const states = () => records.map(({ id }) => catalog.store.list(id)[0]?.state);
  sweep(old);
  assert.deepEqual(states(), ['archived', 'archived', 'archived']);
  assert.deepEqual(catalog.store.list('fence')[0]?.identity, identity);

  // Fresh application and adapter over the persisted database.
  catalog = sqliteConversationStore(db);
  commands = projectConversations(catalog.store, value => value);
  sweep(incoming);
  assert.deepEqual(states(), ['active', 'active', 'archived']);
  assert.deepEqual(catalog.baseline(identity), { latest: incoming, drafts: [] });
  commands.archive({ requestId: randomUUID(), projectId: 'fence', url: fenceUrl });
  sweep(old); // Deleting the latest message can expose an older last message.
  sweep(incoming); // Or the same reply may be observed again after a retry.
  assert.deepEqual(states(), ['archived', 'active', 'archived']);
  commands.snooze({ requestId: randomUUID(), projectId: 'tools', url: toolsUrl, returnDate: '2027-01-01' });
  sweep(outgoing);
  assert.deepEqual(states(), ['active', 'active', 'archived']);
  assert.equal(catalog.store.list('tools')[0]?.returnDate, undefined);
  projects.store.save({ ...records[2]!, status: 'active', areaIds: [], deferUntil: null });
  sweep(outgoing);
  assert.deepEqual(states(), ['active', 'active', 'archived']);
  assert.equal(fastmailProjectionProjects(projects.store.list(), catalog.store.list, accountId).length, 3);
  commands.archive({ requestId: randomUUID(), projectId: 'fence', url: fenceUrl });
  sweep(outgoing, ['E_older_draft']);
  assert.deepEqual(states(), ['archived', 'active', 'archived']);
  sweep(outgoing, [], ['E_older_draft']);
  assert.deepEqual(states(), ['active', 'active', 'active']);
});

test('reopening the 41st open link leaves a bounded, editable Obsidian view and all hidden links in GTD', async t => {
  const h = createFakePluginHost({ pluginId: 'gtd' });
  t.after(() => h.harness.lifecycle.dispose());
  const db = h.bb.storage.database();
  const project = { id: 'fence', title: 'Fence', status: 'active' as const, areaIds: [], deferUntil: null };
  sqliteProjectStore(db).store.save(project);
  const catalog = sqliteConversationStore(db);
  catalog.importAll(() => {});
  const commands = projectConversations(catalog.store, value => value);
  const reference = url('E_hidden');
  for (let index = 0; index < 40; index++) {
    const address = `https://app.fastmail.com/mail/Archive/T_${index}.E_${index}?u=1234abcd`;
    commands.add({ requestId: randomUUID(), projectId: project.id, url: address, title: 'Note ' + index, state: 'active' });
  }
  commands.add({ requestId: randomUUID(), projectId: project.id, url: reference, title: 'Reference', state: 'archived' });
  const sweep = (latest: typeof old) => catalog.store.transaction(() => observeFastmail(
    fastmailProjectionProjects([project], catalog.store.list, accountId), [{ url: reference, identity, latest, drafts: [], sent: [] }],
    catalog, commands, accountId, randomUUID));
  sweep(old);
  sweep(incoming);
  const full = catalog.store.list(project.id);
  assert.equal(full.filter(row => row.state === 'active').length, 41);
  assert.equal(fastmailProjectionProjects([project], catalog.store.list, accountId)[0]?.links.length, 41);
  const written = shownInNote(full);
  assert.equal(written.length, 40);
  assert.ok(!written.some(row => row.url === reference));
  commands.delivered(project.id, catalog.store.sync(project.id)!.revision, written, 'written');
  const edited = written.map(({ identity: _identity, ...row }, index) => index === 0 ? { ...row, title: 'A new title' } : row);
  await commands.refresh([{ id: project.id, path: 'Projects/Fence.md', version: 'edited' }], {
    read: async () => ({ conversations: edited, version: 'edited' }), listNotes: async () => null,
  }, new AbortController().signal);
  const after = catalog.store.list(project.id);
  assert.equal(after.length, 41);
  assert.equal(after[0]?.title, 'A new title');
  assert.deepEqual(after.find(row => row.url === reference)?.identity, identity);
  assert.deepEqual(shownInNote(after).map(row => row.url), written.map(row => row.url));

  const slack = { provider: 'slack', accountId: 'workspace-example', threadId: 'channel-example/123' };
  commands.add({ requestId: randomUUID(), projectId: project.id, url: 'https://app.slack.com/archives/example/p123',
    identity: slack, title: 'Example discussion', state: 'archived' });
  assert.deepEqual(catalog.store.list(project.id).at(-1)?.identity, slack);
  assert.equal(fastmailProjectionProjects([project], catalog.store.list, accountId)[0]?.links.length, 41);
});

test('the loop schedules committed work immediately, queues across overlapping passes and uses the configured poll interval', async () => {
  let next: { run: () => void; delay: number } | undefined;
  let release: () => void = () => {};
  let passes = 0;
  const stop = new AbortController();
  const poll = fastmailPollMs('23');
  const schedule = ((run: () => void, delay: number) => {
    next = { run, delay };
    return { unref() {} };
  }) as unknown as typeof setTimeout;
  let interval: number | null = poll;
  const loop = fastmailProjectionLoop(() => {
    passes++;
    return new Promise<void>(resolve => { release = resolve; });
  }, () => interval, stop.signal, assert.fail, schedule, () => { next = undefined; });

  const start = async (delay: number) => {
    assert.equal(next?.delay, delay);
    const timer = next!;
    next = undefined;
    timer.run();
    await setImmediate();
  };
  loop.wake();
  await start(0);
  loop.wake();
  loop.wake();
  assert.equal(passes, 1);
  assert.equal(next, undefined);
  release();
  await setImmediate();
  await start(0);
  release();
  await setImmediate();
  const scheduledDelay = () => next?.delay;
  assert.equal(scheduledDelay(), 23_000);
  interval = 11_000;
  loop.reschedule();
  await start(11_000);
  release();
  await setImmediate();
  assert.equal(passes, 3);
  interval = null;
  loop.wake();
  assert.equal(next, undefined);
  stop.abort();
  assert.equal(next, undefined);
  assert.equal(fastmailPollMs('nonsense'), 60_000);
});

test('the loaded GTD plugin queues correspondence and Project changes before the next mail poll', async t => {
  const original = process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT;
  process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT = accountId;
  t.after(() => {
    if (original === undefined) delete process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT;
    else process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT = original;
  });
  const address = url('E_old');
  const recorded: { projects: { title: string; links: { url: string; active: boolean }[] }[] }[] = [];
  const fixture = await doors(install => {
    install.project('Projects/Fence.md', `## Archived conversations\n\n- [Quote](<${address}>)\n`);
  }, {
    rpc(call) {
      if (call.pluginId !== 'fastmail' || call.method !== 'projectCorrespondenceProjection') return;
      recorded.push(call.input);
      return { status: 'applied', observations: [] };
    },
  });
  t.after(() => fixture.dispose());
  async function saw(matches: (last: typeof recorded[number]) => boolean) {
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      const last = recorded.at(-1);
      if (last && matches(last)) return;
      await delay(10);
    }
    assert.fail('No immediate Fastmail projection matched the committed change');
  }
  await saw(last => last.projects[0]?.links[0]?.active === false);
  const inventory = await fixture.tool('gtd_list_projects', {});
  const project = { source, id: inventory.projects[0].id };
  assert.deepEqual(await fixture.rpc('changeCorrespondenceSnooze', {
    ...project, url: address, operationId: randomUUID(), change: { kind: 'unsnooze' },
  }), { state: 'unsnoozed' });
  await saw(last => last.projects[0]?.links[0]?.active === true);
  await fixture.tool('gtd_change_project', { ...project, status: 'done' });
  await saw(last => last.projects.length === 0);
  await fixture.tool('gtd_change_project', { ...project, status: 'active' });
  await saw(last => last.projects[0]?.links[0]?.active === true);
});

test('projection settings use the same verified account and persisted interval through Settings and agent tools', async t => {
  const prior = process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT;
  t.after(() => {
    if (prior === undefined) delete process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT;
    else process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT = prior;
  });
  delete process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT;
  const account = { provider: 'fastmail', accountId };
  const enable = { action: 'enable', account };
  const disable = { action: 'disable', account };
  const ready = { status: 'verified', accountId, username: 'owner@example.test', labels: 'ready' };
  let verification: unknown = { status: 'token_missing' };
  let calls = 0;
  let passSignal: AbortSignal | undefined;
  const fixture = await doors(undefined, { rpc(call) {
    if (call.pluginId !== 'fastmail') return;
    if (call.method === 'projectProjectionAccount') {
      if (verification instanceof Error) throw verification;
      return verification;
    }
    if (call.method === 'projectCorrespondenceProjection') {
      assert.equal(call.input.accountId, accountId);
      calls++;
      passSignal = call.signal;
      return { status: 'applied', observations: [] };
    }
  } });
  t.after(() => fixture.dispose());
  const status = () => fixture.rpc('correspondenceProjectionStatus', null);
  const change = (input: unknown) => fixture.rpc('changeCorrespondenceProjection', input);
  assert.deepEqual(await status(), {
    enabledAccounts: [], legacyAccount: false, pollSeconds: fastmailPollMs(process.env.PA_GTD_FASTMAIL_POLL_SECONDS) / 1000,
    fastmail: verification, lastPass: null,
  });
  assert.equal((await change(enable)).outcome, 'account_unavailable');
  assert.equal(calls, 0);
  verification = new Error('private provider output');
  assert.equal((await status()).fastmail.status, 'unavailable');
  assert.match(fixture.logs().join('\n'), /GTD correspondence_projection_account outcome=unavailable/);
  verification = { ...ready, labels: 'projects_missing' };
  assert.equal((await change(enable)).outcome, 'labels_unavailable');
  verification = { ...ready, accountId: 'u87654321' };
  assert.equal((await change(enable)).outcome, 'account_changed');
  verification = ready;
  assert.deepEqual(await fixture.tool('gtd_read_correspondence_projection', {}), await status());
  for (const pollSeconds of [9, 3601, 15.5, '10'])
    assert.ok((await change({ action: 'set_interval', pollSeconds })).thrown);
  assert.deepEqual(await fixture.tool('gtd_change_correspondence_projection', { action: 'set_interval', pollSeconds: 17 }), { outcome: 'saved' });
  assert.deepEqual(await change(enable), { outcome: 'saved' });
  for (let count = 0; calls === 0 && count < 50; count++) await delay(10);
  assert.ok(calls, 'enable should queue a pass with no restart or environment opt-in');
  assert.deepEqual((await status()).enabledAccounts, [account]);
  await fixture.installation.restart();
  const resumed = await status();
  assert.equal(resumed.pollSeconds, 17);
  assert.deepEqual(resumed.enabledAccounts, [account]);
  for (let count = 0; (calls < 2 || passSignal?.aborted) && count < 50; count++) await delay(10);
  assert.equal(passSignal?.aborted, false);
  verification = { status: 'unavailable' };
  assert.deepEqual(await fixture.tool('gtd_change_correspondence_projection', disable), { outcome: 'saved' });
  assert.equal(passSignal?.aborted, true);
  assert.deepEqual((await status()).enabledAccounts, []);
  // The persisted Disable takes priority even when a legacy opt-in is present at next startup.
  process.env.PA_GTD_FASTMAIL_PROJECTION_ACCOUNT = accountId;
  await fixture.installation.restart();
  assert.equal((await status()).legacyAccount, false);
  assert.deepEqual((await status()).enabledAccounts, []);
});
