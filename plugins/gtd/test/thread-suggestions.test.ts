import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { earlyPrompts, type ProposeThreadLink } from '../core/thread-suggestions.ts';
import type { AreaSnapshot, ProjectSnapshot } from '../core/model.ts';

type Request = Extract<Parameters<typeof earlyPrompts>[0][number], { type: 'client/turn/requested' }>;
const source = { backend: 'fake', id: 'one', name: 'Synthetic vault', scope: 'Projects', observedAt: 'now', lastSuccessfulSync: null, sync: null };
const project = { id: 'Projects/Renew studio lease.md', title: 'Renew studio lease', status: 'active' as const };
const area = { id: 'Areas/Studio operations.md', title: 'Studio operations' };
const ref = { kind: 'project', source: 'one', id: project.id };
const areaRef = { kind: 'area', source: 'one', id: area.id };
const text = (text: string) => ({ type: 'text' as const, text, mentions: [] });
const request = (n: number, value: string, data?: Partial<Request['data']>): Request => ({
  id: `event-${n}`, seq: n, createdAt: n, type: 'client/turn/requested', threadId: 't1', scope: { kind: 'thread' },
  data: { direction: 'outbound', requestId: `req_${n}` as Request['data']['requestId'], initiator: 'user', senderThreadId: null,
    source: n === 1 ? 'spawn' : 'tell', input: [text(value)], target: { kind: 'new-turn' },
    request: { method: 'turn/start', params: {} }, execution: {} as Request['data']['execution'], ...data },
});

async function fixture(answer: ProposeThreadLink = async () => '1') {
  let thread = makeThreadResponse({ id: 't1', createdAt: Date.now() });
  let metadata: Record<string, unknown> = {};
  let historyFailure = false;
  let projectInventory: ProjectSnapshot = { source, projects: [project], complete: true, warnings: [] };
  const areaInventory: AreaSnapshot = { source, areas: [area], complete: true, warnings: [] };
  const requests = [request(1, 'I want to renew our studio lease.'), request(2, 'Help me plan the studio lease renewal.')];
  const classifications: Parameters<ProposeThreadLink>[] = [];
  const { harness, bb } = createFakePluginHost({ pluginId: 'gtd', sdk: {
    plugins: { callRpc: async () => ({ vaults: [], incomplete: false }) },
    threads: {
      get: async () => thread,
      getPluginMetadata: async () => metadata,
      events: { list: async () => {
        if (historyFailure) throw new Error('PRIVATE-HISTORY-FAILURE');
        return [...requests];
      } },
      updatePluginMetadata: async ({ set, remove }) => {
        metadata = { ...metadata, ...set };
        for (const key of remove ?? []) delete metadata[key];
        return metadata;
      },
    },
  } });
  const dependencies = {
    select: async () => ({ key: 'test', backend: { readProjects: async () => projectInventory, checkAccess: async () => {} } }),
    selectAreas: async () => ({ key: 'test', backend: { readAreas: async () => areaInventory, checkAccess: async () => {} } }),
    proposeThreadLink: (...args: Parameters<ProposeThreadLink>) => { classifications.push(args); return answer(...args); },
  };
  await plugin(bb, dependencies);
  return {
    harness, dependencies, requests, classifications,
    created: () => harness.behavior.emitThreadEvent('thread.created', { thread }),
    idle: () => harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'PRIVATE-ASSISTANT-OUTPUT' }),
    archive: () => {
      thread = { ...thread, archivedAt: Date.now() };
      return harness.behavior.emitThreadEvent('thread.archived', { thread });
    },
    setThread: (changes: Partial<typeof thread>) => { thread = { ...thread, ...changes }; },
    metadata: () => metadata,
    link: (value: Record<string, unknown>) => { metadata = value; },
    projects: (changes: Partial<ProjectSnapshot>) => { projectInventory = { ...projectInventory, ...changes }; },
    failHistory: () => { historyFailure = true; },
    read: () => harness.behavior.callRpc('readThreadSuggestion', { threadId: 't1' }),
    decide: (decision: 'accept' | 'dismiss', target = ref) =>
      harness.behavior.callRpc('decideThreadSuggestion', { threadId: 't1', target, decision }),
  };
}

test('counts genuine groups only and bounds user-visible text', () => {
  const first = request(1, '', { input: [text('renew studio lease'), { ...text('PRIVATE CONTEXT'), visibility: 'agent-only' },
    { type: 'localFile', path: 'PRIVATE ATTACHMENT' }] });
  const entries = [
    first, first,
    request(2, 'PRIVATE AGENT', { initiator: 'agent' }),
    request(3, 'PRIVATE SYSTEM', { initiator: 'system' }),
    request(4, 'PRIVATE RETRY', { retryAttempt: 2, retryOfRequestId: first.data.requestId }),
    request(5, 'ignored flat input', { inputGroups: [[text('studio terms')], [text('x'.repeat(1500))]] }),
  ];
  assert.deepEqual(earlyPrompts(entries), ['renew studio lease', 'studio terms', 'x'.repeat(1200)]);
  assert.deepEqual(earlyPrompts([request(1, 'agent seed', { initiator: 'agent' }), ...entries.slice(1)]), []);
});

test('new thread evaluates at two, deduplicates, and links only after explicit acceptance through agent parity', async () => {
  const f = await fixture();
  try {
    await f.idle(); assert.equal(f.classifications.length, 0);
    await f.created();
    const second = f.requests.pop()!;
    await f.idle(); assert.equal(f.classifications.length, 0);
    f.requests.push(second);
    await Promise.all([f.idle(), f.idle(), f.idle()]);
    assert.equal(f.classifications.length, 1);
    assert.deepEqual(f.classifications[0]![1], [{ number: 1, title: project.title, kind: 'project' }, { number: 2, title: area.title, kind: 'area' }]);
    assert.deepEqual(await f.read(), { ...ref, title: project.title });
    assert.deepEqual(f.metadata(), {});
    assert.doesNotMatch(JSON.stringify(f.classifications), /PRIVATE/);
    const get = await f.harness.behavior.callAgentTool('gtd_read_thread_suggestion', {}, { threadId: 't1' });
    assert.ok(typeof get !== 'string' && get.content[0]?.type === 'text');
    assert.deepEqual(JSON.parse(get.content[0].text), { ...ref, title: project.title });
    const decision = await f.harness.behavior.callAgentTool('gtd_decide_thread_suggestion', { decision: 'accept', target: ref }, { threadId: 't1' });
    assert.ok(typeof decision !== 'string' && !decision.isError);
    assert.deepEqual(f.metadata(), { project: { source: 'one', id: project.id } });
    assert.equal(await f.read(), null);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('plugin-originated dispatches never count and GTD does not intervene in delivery', async () => {
  for (const queued of [false, true]) {
    const f = await fixture();
    try {
      await f.created();
      if (queued) {
        await f.harness.behavior.emitThreadEvent('message.dispatched', {
          entry: makeQueueEntry({ threadId: 't1', originPluginId: 'automation' }),
        });
      } else {
        const hook = f.harness.inspection.registrations.hooks['message.dispatch']!;
        assert.deepEqual(await hook(makeMessageDispatchHookContext({
          thread: { id: 't1' }, originPluginId: 'automation',
        })), { action: 'proceed' });
      }
      await f.idle();
      assert.equal(await f.read(), null);
      assert.equal(f.classifications.length, 0);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('Area suggestion after abstention at two and dismissal survives duplicate lifecycle events', async () => {
  const f = await fixture(async prompts => prompts.length === 2 ? '0' : '2');
  try {
    await f.created(); await f.idle(); await f.idle(); assert.equal(await f.read(), null);
    f.requests.push(request(3, 'The topic is studio operations and managing this space.'));
    await f.idle();
    assert.deepEqual(f.classifications.map(([prompts]) => prompts.length), [2, 3]);
    assert.deepEqual(await f.read(), { ...areaRef, title: area.title });
    await f.decide('dismiss', areaRef);
    await f.created(); await f.idle();
    assert.equal(await f.read(), null); assert.equal(f.classifications.length, 2);
    assert.deepEqual(f.metadata(), {});
  } finally { await f.harness.lifecycle.dispose(); }
});

test('explicit association precedence and lifecycle races discard an in-flight match', async () => {
  for (const race of ['existing', 'manual', 'remove', 'archive', 'reparent'] as const) {
    let began!: () => void;
    let finish!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const f = await fixture(async () => { began(); await wait; return '1'; });
    try {
      if (race === 'existing') f.link({ area: areaRef });
      await f.created();
      const evaluating = f.idle();
      if (race !== 'existing') {
        await started;
        if (race === 'archive') await f.archive();
        else if (race === 'reparent') f.setThread({ parentThreadId: 'parent' });
        else await f.harness.behavior.callRpc('associate', {
          threadId: 't1', project: race === 'manual' ? { source: 'one', id: project.id } : null,
        });
      }
      finish(); await evaluating;
      assert.equal(await f.read(), null, race);
      assert.equal(f.classifications.length, race === 'existing' ? 0 : 1, race);
    } finally { finish(); await f.harness.lifecycle.dispose(); }
  }
});

test('an explicit unlink also invalidates an in-flight third-prompt evaluation', async () => {
  let started!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const release = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture(async prompts => {
    if (prompts.length === 2) return '0';
    started(); await release; return '1';
  });
  try {
    await f.created(); await f.idle();
    f.requests.push(request(3, 'Let’s schedule the studio lease renewal.'));
    const inFlight = f.idle();
    await entered;
    await f.harness.behavior.callRpc('associate', { threadId: 't1', project: null });
    finish(); await inFlight;
    assert.equal(await f.read(), null);
  } finally { finish(); await f.harness.lifecycle.dispose(); }
});

test('rejects ineligible threads, ambiguous catalog matches and invalid model output and redacts failures', async () => {
  for (const changes of [{ visibility: 'hidden' as const }, { parentThreadId: 't2' }, { originPluginId: 'automation' }]) {
    const f = await fixture();
    try { f.setThread(changes); await f.created(); await f.idle(); assert.equal(f.classifications.length, 0); }
    finally { await f.harness.lifecycle.dispose(); }
  }
  const f = await fixture(async prompts => prompts.length === 2 ? '1' : '99 PRIVATE MODEL OUTPUT');
  try {
    f.projects({ projects: [project, { ...project, id: 'Projects/Other.md' }] });
    await f.created(); await f.idle(); assert.equal(await f.read(), null);
    f.requests.push(request(3, 'Continue the lease discussion.'));
    await f.idle(); await f.idle(); assert.equal(await f.read(), null);
    const logs = JSON.stringify(f.harness.inspection.logEntries);
    assert.match(logs, /classification_unavailable/); assert.doesNotMatch(logs, /PRIVATE/);
    assert.deepEqual(f.classifications.map(([prompts]) => prompts.length), [2, 3]);
  } finally { await f.harness.lifecycle.dispose(); }
  const failed = await fixture();
  try {
    failed.failHistory(); await failed.created(); await failed.idle();
    assert.equal(await failed.read(), null);
    const logs = JSON.stringify(failed.harness.inspection.logEntries);
    assert.match(logs, /history_unavailable/); assert.doesNotMatch(logs, /PRIVATE/);
  } finally { await failed.harness.lifecycle.dispose(); }
});

test('reload retains a reserved attempt and a changed or vanished candidate cannot be accepted', async () => {
  const f = await fixture(async () => '0');
  let active = f.harness;
  try {
    await f.created(); await f.idle();
    active = (await f.harness.lifecycle.reload(bb => plugin(bb, f.dependencies))).harness;
    const event = { thread: makeThreadResponse({ id: 't1', createdAt: Date.now() }), lastAssistantText: null };
    await active.behavior.emitThreadEvent('thread.idle', event);
    assert.equal(f.classifications.length, 1);
    f.requests.push(request(3, 'Studio lease next steps.'));
    await active.behavior.emitThreadEvent('thread.idle', event);
    assert.equal(f.classifications.length, 2);
  } finally { await active.lifecycle.dispose(); }
  const stale = await fixture();
  try {
    await stale.created(); await stale.idle(); assert.ok(await stale.read());
    stale.projects({ projects: [{ ...project, status: 'done' }] });
    await assert.rejects(stale.decide('accept'));
    assert.deepEqual(stale.metadata(), {});
    assert.equal(await stale.read(), null);
  } finally { await stale.harness.lifecycle.dispose(); }
});
