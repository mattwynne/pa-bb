import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { chooseSuggestion, earlyPrompts, type ProposeThreadLink } from '../core/thread-suggestions.ts';
import { chooseProjectEmoji } from '../core/project-emoji.ts';
import type { AreaSnapshot, ProjectSnapshot } from '../core/model.ts';

type Request = Extract<Parameters<typeof earlyPrompts>[0][number], { type: 'client/turn/requested' }>;
const source = { backend: 'fake', id: 'one', name: 'Synthetic vault', scope: 'Projects', observedAt: 'now', lastSuccessfulSync: null, sync: null };
const project = { id: 'Projects/Renew studio lease.md', title: 'Renew studio lease', status: 'active' as const };
const area = { id: 'Areas/Studio operations.md', title: 'Studio operations' };
const ref = { kind: 'project', source: 'one', id: project.id };
const areaRef = { kind: 'area', source: 'one', id: area.id };
const threadId = 'thr_000test123';
const text = (text: string) => ({ type: 'text' as const, text, mentions: [] });
const request = (n: number, value: string, data?: Partial<Request['data']>): Request => ({
  id: `event-${n}`, seq: n, createdAt: n, type: 'client/turn/requested', threadId, scope: { kind: 'thread' },
  data: { direction: 'outbound', requestId: `req_${n}` as Request['data']['requestId'], initiator: 'user', senderThreadId: null,
    source: n === 1 ? 'spawn' : 'tell', input: [text(value)], target: { kind: 'new-turn' },
    request: { method: 'turn/start', params: {} }, execution: {} as Request['data']['execution'], ...data },
});

async function fixture(answer: ProposeThreadLink | null = async () => '1') {
  let thread = makeThreadResponse({ id: threadId, createdAt: Date.now() });
  let metadata: Record<string, unknown> = {};
  let historyFailure = false;
  let eligibilityFailure = false;
  let projectInventory: ProjectSnapshot = { source, projects: [project], complete: true, warnings: [] };
  const areaInventory: AreaSnapshot = { source, areas: [area], complete: true, warnings: [] };
  const requests = [request(1, 'I want to renew our studio lease.'), request(2, 'Help me plan the studio lease renewal.')];
  const classifications: Parameters<ProposeThreadLink>[] = [];
  const { harness, bb } = createFakePluginHost({ pluginId: 'gtd', sdk: {
    plugins: { callRpc: async () => ({ vaults: [], incomplete: false }) },
    threads: {
      get: async () => {
        if (eligibilityFailure) throw new Error('PRIVATE-ELIGIBILITY-FAILURE');
        return thread;
      },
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
    proposeThreadLink: answer ? (...args: Parameters<ProposeThreadLink>) => { classifications.push(args); return answer(...args); } : undefined,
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
    failEligibility: () => { eligibilityFailure = true; },
    read: () => harness.behavior.callRpc('readThreadSuggestion', { threadId }),
    decide: (decision: 'accept' | 'dismiss', target = ref) =>
      harness.behavior.callRpc('decideThreadSuggestion', { threadId, target, decision }),
  };
}

function diagnostics(f: Awaited<ReturnType<typeof fixture>>, expected: string[]) {
  const entries = f.harness.inspection.logEntries;
  assert.deepEqual(entries.filter(entry => entry.message.startsWith('GTD thread_suggestion ')),
    expected.map(details => ({ level: 'warn', message: `GTD thread_suggestion ${details}` })));
  assert.doesNotMatch(JSON.stringify(entries), /PRIVATE|SECRET/);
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
    const get = await f.harness.behavior.callAgentTool('gtd_read_thread_suggestion', {}, { threadId });
    assert.ok(typeof get !== 'string' && get.content[0]?.type === 'text');
    assert.deepEqual(JSON.parse(get.content[0].text), { ...ref, title: project.title });
    const decision = await f.harness.behavior.callAgentTool('gtd_decide_thread_suggestion', { decision: 'accept', target: ref }, { threadId });
    assert.ok(typeof decision !== 'string' && !decision.isError);
    assert.deepEqual(f.metadata(), { project: { source: 'one', id: project.id } });
    assert.equal(await f.read(), null);
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

const coaching = { id: 'Projects/Coaching.md', title: 'Career coaching with Elena Vale', status: 'active' as const };
const coachingTarget = { ...ref, id: coaching.id };
const coachingPrompts = ['Can you find my notes from the session with Elena?', 'Let’s turn the notes into actions for my GTD project.'];

test('a unique name supports the selected project at two prompts and requires acceptance', async () => {
  const f = await fixture();
  try {
    f.projects({ projects: [coaching, { ...coaching, id: 'Projects/Done.md', status: 'done' }] });
    f.requests.splice(0, 2, request(1, coachingPrompts[0]!), request(2, coachingPrompts[1]!));
    await f.created(); await f.idle();
    assert.deepEqual(f.classifications[0]?.[1], [{ number: 1, title: coaching.title, kind: 'project' }]);
    assert.deepEqual(await f.read(), { ...coachingTarget, title: coaching.title });
    assert.deepEqual(f.metadata(), {});
    await f.decide('accept', coachingTarget);
    assert.deepEqual(f.metadata(), { project: { source: 'one', id: coaching.id } });
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('the single-name rule rejects ambiguity, ordinary overlap, lowercase input and model abstention', async () => {
  const candidate = { ...coachingTarget, kind: 'project' as const, title: coaching.title };
  const signal = new AbortController().signal;
  const choose = (prompts: string[], catalog: Parameters<typeof chooseSuggestion>[1] = [candidate], answer = '1') =>
    chooseSuggestion(prompts, catalog, async () => answer, signal);
  const otherProject = { ...candidate, id: 'Projects/Other.md', title: 'Schedule a visit with Elena Chen' };
  const competingArea = { ...areaRef, kind: 'area' as const, title: 'elena accounts' };
  assert.equal(await choose(coachingPrompts, [candidate, otherProject]), undefined);
  assert.equal(await choose(coachingPrompts, [candidate, competingArea]), undefined);
  assert.equal(await choose(['Can you find my Coaching notes?', coachingPrompts[1]!]), undefined);
  assert.equal(await choose(['Can you find my notes from elena?', coachingPrompts[1]!]), undefined);
  assert.equal(await choose(coachingPrompts, [candidate], '0'), undefined);
  assert.deepEqual(await choose(['Notes on the studio', 'Follow up'], [{ ...candidate, title: 'Studio' }]), coachingTarget);
});

test('plugin-originated dispatches never count and GTD does not intervene in delivery', async () => {
  for (const queued of [false, true]) {
    const f = await fixture();
    try {
      await f.created();
      if (queued) {
        await f.harness.behavior.emitThreadEvent('message.dispatched', {
          entry: makeQueueEntry({ threadId, originPluginId: 'automation' }),
        });
      } else {
        const hook = f.harness.inspection.registrations.hooks['message.dispatch']!;
        assert.deepEqual(await hook(makeMessageDispatchHookContext({
          thread: { id: threadId }, originPluginId: 'automation',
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
          threadId, project: race === 'manual' ? { source: 'one', id: project.id } : null,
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
    await f.harness.behavior.callRpc('associate', { threadId, project: null });
    finish(); await inFlight;
    assert.equal(await f.read(), null);
  } finally { finish(); await f.harness.lifecycle.dispose(); }
});

test('rejects ineligible threads and duplicate titles and attributes invalid output to the third prompt', async () => {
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
    diagnostics(f, [`stage=classification category=invalid_output thread_id=${threadId} prompt_count=3`]);
    assert.deepEqual(f.classifications.map(([prompts]) => prompts.length), [2, 3]);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('diagnostics redact history, unknown classifier errors, partial inventories and publish failures', async () => {
  const failed = await fixture();
  try {
    failed.failHistory(); await failed.created(); await failed.idle();
    assert.equal(await failed.read(), null);
    diagnostics(failed, [`stage=history category=unknown thread_id=${threadId}`]);
  } finally { await failed.harness.lifecycle.dispose(); }

  const unknown = await fixture(async () => {
    throw Object.assign(new Error('SECRET-MESSAGE', { cause: new Error('SECRET-CAUSE') }), {
      code: 'SECRET-CODE', signal: 'SIGKILL', cmd: 'SECRET-ARGS', stdout: 'PRIVATE-RESPONSE', stderr: 'SECRET-STDERR',
    });
  });
  try {
    unknown.requests[0] = request(1, 'Renew the studio lease. PRIVATE-PROMPT');
    unknown.projects({ projects: [{ ...project, title: 'Studio lease PRIVATE-TITLE' }] });
    await unknown.created(); await unknown.idle(); await unknown.idle();
    assert.equal(await unknown.read(), null);
    diagnostics(unknown, [`stage=classification category=unknown thread_id=${threadId} prompt_count=2`]);
  } finally { await unknown.harness.lifecycle.dispose(); }

  const partial = await fixture();
  try {
    partial.projects({ complete: false, malformedFrontmatter: ['PRIVATE-NOTE'] });
    await partial.created(); await partial.idle();
    assert.equal(partial.classifications.length, 0);
    diagnostics(partial, [`stage=inventory category=partial thread_id=${threadId} prompt_count=2`]);
  } finally { await partial.harness.lifecycle.dispose(); }

  const publish: Awaited<ReturnType<typeof fixture>> = await fixture(async () => { publish.failEligibility(); return '1'; });
  try {
    await publish.created(); await publish.idle();
    assert.equal(await publish.read(), null);
    diagnostics(publish, [`stage=publish category=unknown thread_id=${threadId} prompt_count=2`]);
  } finally { await publish.harness.lifecycle.dispose(); }
});

test('the real helper invocation distinguishes its deadline from an unrelated SIGKILL', { timeout: 20_000 }, async t => {
  const bin = await mkdtemp(join(tmpdir(), 'gtd-test-helper-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const path = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });
  const command = join(bin, 'claude');
  for (const [body, category] of [
    ['kill -KILL $$', 'unknown'],
    ['exec /bin/sleep 60', 'helper_timeout'],
  ]) {
    await writeFile(command, `#!/bin/sh\n/bin/cat >/dev/null\nprintf 'PRIVATE-PROVIDER-RESPONSE'\nprintf 'SECRET-PROVIDER-STDERR' >&2\n${body}\n`, { mode: 0o700 });
    if (category === 'unknown') {
      await assert.rejects(chooseProjectEmoji('PRIVATE-TITLE', new AbortController().signal), { signal: 'SIGKILL' });
    }
    const f = await fixture(null);
    try {
      await f.created(); await f.idle(); await f.idle();
      assert.equal(await f.read(), null);
      diagnostics(f, [`stage=classification category=${category} thread_id=${threadId} prompt_count=2`]);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('reload retains a reserved attempt and a changed or vanished candidate cannot be accepted', async () => {
  const f = await fixture(async () => '0');
  let active = f.harness;
  try {
    await f.created(); await f.idle();
    active = (await f.harness.lifecycle.reload(bb => plugin(bb, f.dependencies))).harness;
    const event = { thread: makeThreadResponse({ id: threadId, createdAt: Date.now() }), lastAssistantText: null };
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
