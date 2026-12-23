import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { Installation } from '../features/support/installation.ts';
import { chooseSuggestion, earlyPrompts, firstReplyLimit, type ProposeThreadLink } from '../core/thread-suggestions.ts';
import { askGtdHelper, chooseProjectEmoji, GtdHelperTimeout } from '../core/project-emoji.ts';
import { noteOperationId } from '../core/operation-id.ts';

type Event = Parameters<typeof earlyPrompts>[0][number];
type Request = Extract<Event, { type: 'client/turn/requested' }>;
type Item = Extract<Event, { type: 'item/completed' }>['data']['item'];
/** A Project's stable ID, as the imported catalog serves it. */
const projectId = (n: number) => `project-00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const project = { id: projectId(2), title: 'Renew studio lease', status: 'active' as const };
const area = { id: 'Areas/Studio operations.md', title: 'Studio operations' };
const ref = { kind: 'project', source: 'vault', id: project.id };
const coaching = { id: projectId(1), title: 'Career coaching with Elena Vale', status: 'active' as const };
const areaRef = { kind: 'area', source: 'vault', id: area.id };
const threadId = 'thr_000test123';
const personalId = 'personal';
const text = (text: string) => ({ type: 'text' as const, text, mentions: [] });
const request = (n: number, value: string, data?: Partial<Request['data']>): Request => ({
  id: `event-${n}`, seq: n, createdAt: n, type: 'client/turn/requested', threadId, scope: { kind: 'thread' },
  data: { direction: 'outbound', requestId: `req_${n}` as Request['data']['requestId'], initiator: 'user', senderThreadId: null,
    source: n === 1 ? 'spawn' : 'tell', input: [text(value)], target: { kind: 'new-turn' },
    request: { method: 'turn/start', params: {} }, execution: {} as Request['data']['execution'], ...data },
});
const assistant = (text: string, changes?: Partial<Extract<Item, { type: 'agentMessage' }>>): Item =>
  ({ type: 'agentMessage', id: 'assistant', text, ...changes });
const turn = (prompt: Request, items: Item[], options: { status?: 'completed' | 'failed' | 'interrupted' | 'open';
  parentToolCallId?: string; turnId?: string } = {}): Event[] => {
  const { status = 'completed', parentToolCallId, turnId = `turn-${prompt.seq}` } = options;
  const at = (offset: number) => ({ id: `event-${prompt.seq + offset}`, seq: prompt.seq + offset,
    createdAt: prompt.seq + offset, threadId, scope: { kind: 'turn' as const, turnId } });
  const providerThreadId = 'provider-thread';
  return [
    { ...at(1), type: 'turn/started', data: { providerThreadId, parentToolCallId } },
    { ...at(2), type: 'turn/input/accepted', data: { providerThreadId, clientRequestId: prompt.data.requestId } },
    ...items.map((item, i) => ({ ...at(3 + i), type: 'item/completed' as const, data: { providerThreadId, item } })),
    ...(status === 'open' ? [] : [{ ...at(3 + items.length), type: 'turn/completed' as const, data: { providerThreadId, status } }]),
  ];
};

const offered = (titles: string[] = [], mentioned: string[] = []): Parameters<ProposeThreadLink>[1] => [area.title, coaching.title, project.title, ...titles].map((title, i) =>
  ({ number: i + 1, title, ...(i === 0 ? { kind: 'area' } : { kind: 'project', areaNumbers: [] }),
    ...(mentioned.includes(title) && { mentionedInAssistantReply: true }) }));
/** A classifier that picks a title, and abstains until it has the given number of prompts. */
const pick = (title: string, from = 1): ProposeThreadLink => async (prompts, candidates) => {
  const match = candidates.find(candidate => candidate.title === title);
  if (!match || prompts.length < from) return '0';
  return match.kind === 'area' ? String(match.number) : JSON.stringify([match.number, ...match.areaNumbers]);
};
/** A shell line that answers as `codex exec --json` does. */
const codexSays = (answer: string) => `printf '%s\\n' "{\\"type\\":\\"item.completed\\",\\"item\\":{\\"type\\":\\"agent_message\\",\\"text\\":\\"${answer}\\"}}" '{"type":"turn.completed"}'`;
/** Projects beyond the two every fixture has; the catalog lists Projects in ID order. */
type Extra = { title: string, status?: 'done', areas?: string[] };
async function fixture(answer: ProposeThreadLink | null = pick(project.title), extra: Extra[] = [], extraAreas: string[] = []) {
  let thread = makeThreadResponse({ id: threadId, projectId: personalId, createdAt: Date.now() });
  let metadata: Record<string, unknown> = {};
  let historyFailure = false;
  let replyHistoryFailure = false;
  let eligibilityFailure = false;
  let uncertainLink = false;
  let linkWrites = 0;
  let beforeLinkCheck = async () => {};
  let beforeLinkWrite = async (_: { set?: Record<string, unknown>; remove?: string[] }) => {};
  const requests = [request(1, 'I want to renew our studio lease.'), request(2, 'Help me plan the studio lease renewal.')];
  const replyEvents: Event[] = [];
  let replyReads = 0;
  const classifications: Parameters<ProposeThreadLink>[] = [];
  // Suggestions read the Projects and Areas imported from the synthetic vault.
  const dependencies = {
    chooseEmoji: async () => '🌱',
    proposeThreadLink: answer ? (...args: Parameters<ProposeThreadLink>) => { classifications.push(args); return answer(...args); } : undefined,
  };
  const installation = new Installation({ dependencies, sdk: {
    projects: { list: async () => {
      await beforeLinkCheck();
      return [{ id: personalId, kind: 'personal' }] as Awaited<ReturnType<BbPluginApi['sdk']['projects']['list']>>;
    } },
    threads: {
      get: async () => {
        if (eligibilityFailure) throw new Error('PRIVATE-ELIGIBILITY-FAILURE');
        return thread;
      },
      // By ID BB answers the one thread, archived or not; GTD's own walk finds no other.
      list: async ({ threadIds }: { threadIds?: string[] } = {}) => threadIds?.includes(threadId) ? [thread] : [],
      getPluginMetadata: async () => metadata,
      experimental_listPluginMetadata: async () => ({ threads: [{ threadId, metadata }] }),
      events: { list: async ({ types, order, limit, afterSeq }: { types?: string[]; order: string; limit: string; afterSeq?: string }) => {
        if (historyFailure) throw new Error('PRIVATE-HISTORY-FAILURE');
        if (order === 'desc' && afterSeq === undefined) {
          assert.deepEqual(types, ['turn/started', 'item/completed', 'turn/completed']);
          assert.equal(limit, '100');
          return replyEvents.filter(event => types!.includes(event.type)).sort((a, b) => b.seq - a.seq).slice(0, Number(limit));
        }
        if (types?.includes('client/turn/requested')) {
          assert.equal(order, 'asc');
          assert.deepEqual(types, ['client/turn/requested']);
          assert.ok(limit === '32' || limit === '100');
          return requests.filter(event => afterSeq === undefined || event.seq > Number(afterSeq)).slice(0, Number(limit));
        }
        assert.deepEqual(types, ['turn/started', 'turn/input/accepted', 'item/completed', 'turn/completed']);
        assert.equal(limit, '100');
        replyReads++;
        if (replyHistoryFailure) throw new Error('PRIVATE-REPLY-HISTORY-FAILURE');
        const matching = replyEvents.filter(event => types!.includes(event.type) && event.seq > Number(afterSeq));
        return (order === 'desc' ? matching.reverse() : matching).slice(0, Number(limit));
      } },
      updatePluginMetadata: async ({ set, remove }: { set?: Record<string, unknown>; remove?: string[] }) => {
        linkWrites++;
        await beforeLinkWrite({ set, remove });
        if (uncertainLink) throw new Error('PRIVATE-ASSOCIATION-FAILURE');
        metadata = { ...metadata, ...set };
        for (const key of remove ?? []) delete metadata[key];
        return metadata;
      },
    },
  } });
  installation.notes.set(area.id, '## TODO\n\n- [ ] Review notes\n');
  installation.project(`Projects/${project.title}.md`, '## TODO\n\n- [ ] Review notes\n', { id: project.id });
  installation.project(`Projects/${coaching.title}.md`, '## TODO\n\n- [ ] Review notes\n', { id: coaching.id });
  for (const title of extraAreas) installation.notes.set(`Areas/${title}.md`, '## Standard\n\nPRIVATE-STANDARD\n');
  extra.forEach(({ title, status, areas }, i) => installation.project(`Projects/${status ? 'Done/' : ''}${title}.md`, '## TODO\n\nPRIVATE-BODY', { id: projectId(10 + i), ...(areas && { area: areas.map(name => `Areas/${name}.md`) }) }));
  await installation.imported();
  const areas = await installation.tool('gtd_list_areas', {}) as { areas: { id: string, title: string }[] };
  const areaRef = { kind: 'area', source: 'vault', id: areas.areas.find(listed => listed.title === area.title)!.id };
  const { harness } = installation.host;
  return {
    harness, installation, areaRef, areas: areas.areas, requests, classifications, replyEvents, replyReads: () => replyReads,
    created: () => harness.behavior.emitThreadEvent('thread.created', { thread }),
    active: () => {
      thread = { ...thread, status: 'active' };
      return harness.behavior.emitThreadEvent('thread.active', { thread });
    },
    idle: () => {
      thread = { ...thread, status: 'idle' };
      return harness.behavior.emitThreadEvent('thread.idle', { thread, lastAssistantText: 'PRIVATE-ASSISTANT-OUTPUT' });
    },
    archive: () => {
      thread = { ...thread, archivedAt: Date.now() };
      return harness.behavior.emitThreadEvent('thread.archived', { thread });
    },
    setThread: (changes: Partial<typeof thread>) => { thread = { ...thread, ...changes }; },
    metadata: () => metadata,
    /** A link GTD recorded earlier, with its copy in BB's metadata. */
    link: (value: Record<string, { source: string; id: string }>) => {
      metadata = value;
      for (const [kind, { source, id }] of Object.entries(value)) installation.host.bb.storage.database()
        .prepare('INSERT OR REPLACE INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, 0, 1, 1)').run(threadId, kind, source, id, 'Thread');
    },
    /** GTD's record of the thread's links. */
    recorded: () => installation.host.bb.storage.database()
      .prepare('SELECT kind, source, gtd_id AS id FROM gtd_thread_links WHERE thread_id = ? ORDER BY kind').all(threadId),
    /** Mark a Project done in the catalog, which linking checks. */
    done: async (id: string) => assert.equal((await installation.tool('gtd_change_project', { source: 'vault', id, status: 'done' })).state, 'applied'),
    failHistory: () => { historyFailure = true; },
    failReplyHistory: () => { replyHistoryFailure = true; },
    failEligibility: () => { eligibilityFailure = true; },
    failLink: () => { uncertainLink = true; },
    linkWrites: () => linkWrites,
    /** Runs as an automatic link checks the thread's BB project, just before it writes the link. */
    beforeLinkCheck: (callback: () => Promise<void>) => { beforeLinkCheck = callback; },
    /** Runs as each link write reaches BB, before BB stores it. */
    beforeLinkWrite: (callback: typeof beforeLinkWrite) => { beforeLinkWrite = callback; },
    async create(tool = 'gtd_create_project_in_area', input: object = { source: 'vault', id: areaRef.id, name: 'Garden Weekend' }) {
      const value = await harness.behavior.callAgentTool(tool, input, { threadId, projectId: thread.projectId });
      assert.ok(typeof value !== 'string' && !value.isError, JSON.stringify(value));
      const result = (value.content[0] as { text: string }).text;
      return { type: 'toolCall', id: randomUUID(), tool, server: 'bb', status: 'completed', result } as const;
    },
    action: async (target = ref, operation: 'add' | 'edit' | 'delete' = 'add') => {
      const tool = `gtd_${operation}_action`;
      const { version } = await harness.behavior.callRpc('readNoteActions', target) as { version: string };
      const input = { ...target, ...(operation === 'add' ? {} : { line: 1, version }),
        ...(operation === 'delete' ? {} : { text: 'Draft the follow-up from the notes' }) };
      const value = await harness.behavior.callAgentTool(tool, input, { threadId, projectId: thread.projectId });
      assert.ok(typeof value !== 'string' && !value.isError, JSON.stringify(value));
      const result = (value.content[0] as { text: string }).text;
      return { type: 'toolCall', id: `call-${JSON.parse(result).operationId}`, tool, server: 'bb', status: 'completed', result } as const;
    },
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
  assert.deepEqual(earlyPrompts(entries).prompts, ['renew studio lease', 'studio terms', 'x'.repeat(1200)]);
  assert.deepEqual(earlyPrompts([request(1, 'agent seed', { initiator: 'agent' }), ...entries.slice(1)]).prompts, []);
});

const garden = { title: 'Plan garden redesign' };
const gardenRef = { ...ref, id: projectId(10) };
/** A new thread whose first prompt names the garden Project, with the agent's one reply. */
async function startGarden(f: Awaited<ReturnType<typeof fixture>>, options?: Parameters<typeof turn>[2]) {
  const first = request(1, 'help me plan the garden redesign');
  f.requests.splice(0, 2, first);
  await f.created();
  await f.active();
  f.replyEvents.push(...turn(first, [assistant(`Here are some ideas for ${garden.title}.`)], options));
}

test('the first completed reply yields a suggestion that links only once accepted', async () => {
  const f = await fixture(pick(garden.title), [garden]);
  try {
    await startGarden(f);
    await f.idle();
    assert.deepEqual(f.classifications.map(([prompts, candidates]) => [prompts, candidates]), [
      [['help me plan the garden redesign'], offered([garden.title], [garden.title])],
    ]);
    assert.deepEqual(await f.read(), { ...gardenRef, title: garden.title });
    assert.deepEqual(f.recorded(), []);
    assert.equal(f.linkWrites(), 0);
    await f.decide('accept', gardenRef);
    assert.deepEqual(f.recorded(), [gardenRef]);
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('a first turn of several hundred events still gives its completed reply, read in bounded pages', async () => {
  for (const status of ['completed', 'interrupted'] as const) {
    const f = await fixture(pick(garden.title), [garden]);
    try {
      const first = request(1, 'Pick up where we left off.');
      f.requests.splice(0, 2, first);
      const work: Item[] = Array.from({ length: 350 }, (_, i) => ({ type: 'commandExecution', id: `tool-${i}`, command: 'synthetic', cwd: '/',
        status: 'completed', approvalStatus: null, aggregatedOutput: 'PRIVATE-RESULT' }));
      const reply = `The notes are about ${garden.title}.`;
      f.replyEvents.push(...turn(first, [...work, assistant('PRIVATE-PROGRESS'), assistant(reply)], { status }));
      await f.created(); await f.idle(); await f.idle();
      const completed = status === 'completed';
      assert.deepEqual(f.classifications.map(([, candidates, , firstReply]) => [candidates, firstReply]),
        [[offered([garden.title], completed ? [garden.title] : []), completed ? reply : undefined]]);
      // 355 events make four pages, each at the limit the fixture checks.
      assert.equal(f.replyReads(), 4);
      assert.equal(f.linkWrites(), 0);
      assert.doesNotMatch(JSON.stringify(f.classifications), /PRIVATE/);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('reading the early turns stops once every sampled prompt is answered', async () => {
  const f = await fixture(async () => '0');
  try {
    const first = request(1, 'Pick up where we left off.');
    f.requests.splice(0, 2, first);
    f.replyEvents.push(...turn(first, [assistant('Done.')]), ...turn(request(10, '', { initiator: 'system' }), Array.from({ length: 300 }, () => assistant('More.'))));
    await f.created(); await f.idle();
    assert.equal(f.replyReads(), 1);
    assert.equal(f.classifications[0]![3], 'Done.');
  } finally { await f.harness.lifecycle.dispose(); }
});

test('a long turn of confirmed actions still does not link automatically', async () => {
  const f = await fixture(async () => '0');
  try {
    const second = await startCoaching(f);
    f.replyEvents.push(...turn(second, [...Array.from({ length: 120 }, () => assistant('Working.')), await f.action(coachingTarget)]));
    await f.idle();
    assert.equal(f.linkWrites(), 0);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('abstention at one leaves the checks at two and three, each tried once across duplicate idles and a reload', async () => {
  const f = await fixture(async () => '0', [garden]);
  let active = f.harness;
  try {
    await startGarden(f);
    await Promise.all([f.idle(), f.idle()]);
    await f.idle();
    assert.deepEqual(f.classifications.map(([prompts]) => prompts.length), [1]);
    await f.installation.restart();
    active = f.installation.host.harness;
    const event = { thread: makeThreadResponse({ id: threadId, projectId: personalId, createdAt: Date.now() }), lastAssistantText: null };
    await active.behavior.emitThreadEvent('thread.created', event);
    await active.behavior.emitThreadEvent('thread.idle', event);
    assert.equal(f.classifications.length, 1);
    for (const n of [20, 40]) {
      f.requests.push(request(n, 'Which garden plants suit shade?'));
      await active.behavior.emitThreadEvent('thread.idle', event);
      await active.behavior.emitThreadEvent('thread.idle', event);
    }
    assert.deepEqual(f.classifications.map(([prompts]) => prompts.length), [1, 2, 3]);
    assert.equal(f.linkWrites(), 0);
  } finally { await active.lifecycle.dispose(); }
});

test('three prompts steered into the first turn are checked in order when it completes', async () => {
  const f = await fixture(async () => '0', [garden]);
  try {
    const first = request(1, 'help me plan the garden redesign');
    const steered = [20, 40].map(n => request(n, 'Keep the pond.', { target: { kind: 'steer', expectedTurnId: 'turn-1' } }));
    f.requests.splice(0, 2, first, ...steered);
    f.replyEvents.push(...turn(first, [assistant('Looking now.')], { status: 'open' }),
      ...steered.flatMap(prompt => turn(prompt, [], { turnId: 'turn-1' }).slice(1, 2)),
      ...turn(request(50, ''), [assistant(project.title)], { turnId: 'turn-1' }).slice(2));
    await f.created(); await f.idle(); await f.idle();
    // Only the check at three has the reply that followed the third prompt, as a mention and as the first turn's reply.
    assert.deepEqual(f.classifications.map(([prompts, candidates]) => [prompts.length, candidates.filter(item => item.mentionedInAssistantReply).map(({ title }) => title)]),
      [[1, []], [2, []], [3, [project.title]]]);
    assert.deepEqual(f.classifications.map(([, , , firstReply]) => firstReply), ['Looking now.', 'Looking now.', project.title]);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('a failed or interrupted first turn supplies no reply evidence', async () => {
  for (const status of ['failed', 'interrupted'] as const) {
    const f = await fixture(pick(garden.title), [garden]);
    try {
      await startGarden(f, { status });
      await f.idle();
      assert.deepEqual(f.classifications.map(([, candidates, , firstReply]) => [candidates, firstReply]), [[offered([garden.title]), undefined]], status);
      assert.equal(f.linkWrites(), 0);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('a dismissal after the first reply is final', async () => {
  const f = await fixture(pick(garden.title), [garden]);
  try {
    await startGarden(f);
    await f.idle();
    await f.decide('dismiss', gardenRef);
    for (let n = 20; n <= 120; n += 20) {
      f.requests.push(request(n, 'More on the garden redesign plan.'));
      await f.created(); await f.idle();
    }
    assert.equal(await f.read(), null);
    assert.equal(f.classifications.length, 1);
    assert.deepEqual(f.recorded(), []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('a row enrolled before the first-reply check keeps prompt one as checked and continues at two', async () => {
  for (const suppressed of [0, 1]) {
    const f = await fixture(pick(garden.title), [garden]);
    try {
      f.installation.host.bb.storage.database()
        .prepare('INSERT INTO thread_suggestions (thread_id, suppressed) VALUES (?, ?)').run(threadId, suppressed);
      await startGarden(f);
      await f.idle();
      assert.equal(f.classifications.length, 0);
      f.requests.push(request(20, 'Keep the pond.'));
      await f.idle();
      assert.deepEqual(f.classifications.map(([prompts]) => prompts.length), suppressed ? [] : [2]);
      assert.deepEqual(await f.read(), suppressed ? null : { ...gardenRef, title: garden.title });
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('a new thread with two prompts evaluates both, deduplicates, and links only after explicit acceptance through agent parity', async () => {
  const f = await fixture(pick(project.title, 2));
  try {
    await f.idle(); assert.equal(f.classifications.length, 0);
    await f.created();
    await Promise.all([f.idle(), f.idle(), f.idle()]);
    assert.deepEqual(f.classifications.map(([prompts, candidates]) => [prompts.length, candidates]), [[1, offered()], [2, offered()]]);
    assert.deepEqual(await f.read(), { ...ref, title: project.title });
    assert.deepEqual(f.metadata(), {});
    assert.doesNotMatch(JSON.stringify(f.classifications), /PRIVATE/);
    const get = await f.harness.behavior.callAgentTool('gtd_read_thread_suggestion', {}, { threadId });
    assert.ok(typeof get !== 'string' && get.content[0]?.type === 'text');
    assert.deepEqual(JSON.parse(get.content[0].text), { ...ref, title: project.title });
    const decision = await f.harness.behavior.callAgentTool('gtd_decide_thread_suggestion', { decision: 'accept', target: ref }, { threadId });
    assert.ok(typeof decision !== 'string' && !decision.isError);
    assert.deepEqual(f.metadata(), { project: { source: 'vault', id: project.id } });
    assert.equal(await f.read(), null);
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

const coachingTarget = { ...ref, id: coaching.id };
const coachingPrompts = ['Can you find my notes from the session with Elena?', 'Let’s turn the notes into actions for my GTD project.'];

test('all four assistant project creation tools can link a late Personal turn', async () => {
  for (const tool of ['gtd_create_project_in_area', 'gtd_create_project', 'gtd_create_project_note', 'gtd_create_project_from_action']) {
    const current = await fixture();
    try {
      current.requests.splice(0, current.requests.length,
        ...Array.from({ length: 40 }, (_, i) => request(i * 10 + 1, 'Hello again')));
      await current.created();
      await current.idle();
      const input = tool === 'gtd_create_project_in_area' ? { source: 'vault', id: current.areaRef.id, name: 'Garden Weekend' }
        : tool === 'gtd_create_project_note' ? { source: 'vault', id: 'Projects/Garden Weekend.md', text: '', operationId: randomUUID() }
          : tool === 'gtd_create_project_from_action' ? { ...current.areaRef, line: 1, name: 'Garden Weekend',
            version: (await current.harness.behavior.callRpc('readNoteActions', current.areaRef) as { version: string }).version }
            : { source: 'vault', name: 'Garden Weekend' };
      const prompt = request(501, 'Create my Garden Weekend project.');
      current.requests.push(prompt);
      await current.active();
      const reply = await current.create(tool, input);
      const { state, id } = JSON.parse(reply.result);
      assert.equal(state, tool === 'gtd_create_project_from_action' ? 'converted' : 'created');
      assert.equal(current.linkWrites(), 0);
      const project = { source: 'vault', id };
      const items: Item[] = [reply];
      if (tool === 'gtd_create_project_in_area') items.push(await current.action({ ...project, kind: 'project' }));
      current.replyEvents.push(...turn(prompt, items));
      await current.idle(); await current.idle();
      assert.deepEqual(await current.harness.behavior.callRpc('readThreadLinks', { threadIds: [threadId] }), { [threadId]: { project } });
      const linked = await current.harness.behavior.callRpc('readLinkedThreads', { ...project, kind: 'project' }) as { threadId: string }[];
      assert.deepEqual(linked.map(thread => thread.threadId), [threadId]);
      assert.ok(current.harness.experimental_rpcInvalidations.some(tags => tags?.includes(`thread-link:${threadId}`)));
      assert.equal(current.linkWrites(), 1);
      diagnostics(current, []);
    } finally { await current.harness.lifecycle.dispose(); }
  }
});

test('project creation needs one fresh, confirmed target in the latest successful Personal turn', async () => {
  for (const scenario of ['replay', 'replay in latest turn', 'failed save', 'multiple projects', 'conflicting action', 'missing tool reply', 'old turn',
    'failed turn', 'interrupted turn', 'coding thread', 'linked Area', 'manual unlink', 'history unavailable'] as const) {
    const f = await fixture();
    try {
      const input = { source: 'vault', name: 'Garden Weekend', operationId: noteOperationId() };
      const first = request(101, 'Create my Garden Weekend project.');
      const second = request(201, 'Continue with the garden.');
      if (scenario === 'replay') assert.equal(JSON.parse((await f.create('gtd_create_project', input)).result).state, 'created');
      if (scenario === 'coding thread') f.setThread({ projectId: 'coding' });
      if (scenario === 'linked Area') f.link({ area: { source: 'vault', id: f.areaRef.id } });
      if (scenario === 'manual unlink') await f.harness.behavior.callRpc('associate', { threadId, project: null });
      await f.active();
      const reply = await f.create('gtd_create_project', scenario === 'failed save' ? { ...input, source: 'wrong-vault' } : input);
      assert.equal(JSON.parse(reply.result).state, scenario === 'failed save' ? 'blocked' : 'created');
      const items: Item[] = scenario === 'missing tool reply' ? [assistant('Project saved.')] : [reply];
      if (scenario === 'multiple projects') items.push(await f.create('gtd_create_project', { ...input, name: 'Garden tools', operationId: noteOperationId() }));
      if (scenario === 'conflicting action') items.push(await f.action(coachingTarget));
      f.replyEvents.push(...turn(first, items, {
        status: scenario === 'failed turn' ? 'failed' : scenario === 'interrupted turn' ? 'interrupted' : 'completed',
      }));
      if (scenario === 'old turn') f.replyEvents.push(...turn(second, [assistant('All set.')]));
      if (scenario === 'replay in latest turn') {
        const replay = await f.create('gtd_create_project', input);
        assert.equal(replay.result, reply.result);
        f.replyEvents.push(...turn(second, [replay]));
      }
      if (scenario === 'history unavailable') f.failHistory();
      await f.idle();
      assert.equal(f.linkWrites(), scenario === 'manual unlink' ? 1 : 0, scenario);
      assert.deepEqual(f.recorded(), scenario === 'linked Area' ? [f.areaRef] : [], scenario);
      diagnostics(f, scenario === 'history unavailable' ? [`stage=auto_link category=unknown thread_id=${threadId}`] : []);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('an identical tool retry in the same turn still links the sole Project created in that turn', async () => {
  const f = await fixture();
  try {
    const input = { source: 'vault', name: 'Garden Weekend', operationId: noteOperationId() };
    await f.active();
    const created = await f.create('gtd_create_project', input);
    const replay = await f.create('gtd_create_project', input);
    assert.equal(replay.result, created.result);
    f.replyEvents.push(...turn(request(101, 'Create my Garden Weekend project.'), [created, replay]));
    await f.idle();
    assert.deepEqual(f.recorded(), [{ source: 'vault', kind: 'project', id: JSON.parse(created.result).id }]);
  } finally { await f.harness.lifecycle.dispose(); }
});

async function startCoaching(f: Awaited<ReturnType<typeof fixture>>) {
  const first = request(1, coachingPrompts[0]!);
  const second = request(20, coachingPrompts[1]!);
  f.requests.splice(0, 2, first);
  f.replyEvents.push(...turn(first, [assistant(`I found the notes under ${coaching.title}.`)]));
  await f.created(); await f.idle();
  f.requests.push(second);
  await f.active();
  return second;
}

test('Elena notes followed by confirmed native action saves link the exact project without another classification', async () => {
  const f = await fixture(async prompts => prompts.length === 1 ? '0' : assert.fail('classifier called for a confirmed link'));
  try {
    const second = await startCoaching(f);
    const add = await f.action(coachingTarget);
    const edit = await f.action(coachingTarget, 'edit');
    assert.deepEqual(f.metadata(), {});
    f.replyEvents.push(...turn(second, [add, edit, assistant('Saved the requested actions.')]));
    await f.idle(); await f.idle();
    assert.deepEqual(f.metadata(), { project: { source: 'vault', id: coaching.id } });
    assert.deepEqual(await f.harness.behavior.callRpc('readThreadLinks', { threadIds: [threadId] }), { [threadId]: f.metadata() });
    assert.equal(await f.read(), null);
    assert.equal(f.linkWrites(), 1);
    assert.ok(f.harness.experimental_rpcInvalidations.some(tags => tags?.includes(`thread-link:${threadId}`)));
    assert.equal(f.classifications.length, 1);
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('an explicit link change made while an automatic link is being written waits for it, then stays', async () => {
  let began!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture(async () => assert.fail('classifier called for a confirmed link'));
  try {
    const second = await startCoaching(f);
    const add = await f.action(coachingTarget);
    const edit = await f.action(coachingTarget, 'edit');
    f.replyEvents.push(...turn(second, [add, edit, assistant('Saved the requested actions.')]));
    const writes: unknown[] = [];
    f.beforeLinkWrite(async change => { writes.push(change); if (writes.length === 1) { began(); await wait; } });
    const linking = (async () => { await f.idle(); await f.idle(); })();
    await started;
    const manual = f.harness.behavior.callRpc('associate', { threadId, project: { source: 'vault', id: project.id } });
    await setImmediate();
    // The explicit change waits for the automatic write already under way.
    assert.equal(writes.length, 1);
    finish(); await Promise.all([linking, manual]);
    assert.deepEqual(writes, [{ set: { project: { source: 'vault', id: coaching.id } }, remove: ['area'] },
      { set: { project: { source: 'vault', id: project.id } }, remove: ['area'] }]);
    assert.deepEqual(f.metadata(), { project: { source: 'vault', id: project.id } });
  } finally { finish(); await f.harness.lifecycle.dispose(); }
});

test('an automatic link that would follow an explicit change still being written is dropped', async () => {
  let began!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture(async () => assert.fail('classifier called for a confirmed link'));
  try {
    const second = await startCoaching(f);
    const add = await f.action(coachingTarget);
    const edit = await f.action(coachingTarget, 'edit');
    f.replyEvents.push(...turn(second, [add, edit, assistant('Saved the requested actions.')]));
    const writes: unknown[] = [];
    f.beforeLinkWrite(async change => { writes.push(change); if (writes.length === 1) { began(); await wait; } });
    const manual = f.harness.behavior.callRpc('associate', { threadId, project: { source: 'vault', id: project.id } });
    await started;
    const linking = (async () => { await f.idle(); await f.idle(); })();
    await setImmediate();
    finish(); await Promise.all([linking, manual]);
    assert.deepEqual(writes, [{ set: { project: { source: 'vault', id: project.id } }, remove: ['area'] }]);
    assert.deepEqual(f.metadata(), { project: { source: 'vault', id: project.id } });
  } finally { finish(); await f.harness.lifecycle.dispose(); }
});

test('insufficient action evidence retains the suggestion and requires an explicit acceptance', async () => {
  for (const scenario of ['private text only', 'multiple projects', 'project and Area', 'missing receipt',
    'foreign tool', 'nested tool', 'failed turn', 'inactive project', 'delete only', 'standard thread'] as const) {
    const f = await fixture(pick(coaching.title, 2));
    try {
      if (scenario === 'standard thread') f.setThread({ projectId: 'standard' });
      const second = await startCoaching(f);
      const items = [assistant('Saved the actions in Career coaching with Elena Vale.')];
      if (scenario !== 'private text only') {
        let action = await f.action(coachingTarget, scenario === 'delete only' ? 'delete' : 'add');
        if (scenario === 'missing receipt') action = { ...action, result: '{"outcome":"saved_locally_pending_sync"}' };
        if (scenario === 'foreign tool') items.push({ ...action, server: 'external' });
        else if (scenario === 'nested tool') items.push({ ...action, parentToolCallId: 'subtask' });
        else items.push(action);
      }
      if (scenario === 'multiple projects') items.push(await f.action(ref));
      if (scenario === 'project and Area') items.push(await f.action(f.areaRef));
      if (scenario === 'inactive project') {
        await f.done(coaching.id);
      }
      f.replyEvents.push(...turn(second, items, { status: scenario === 'failed turn' ? 'failed' : 'completed' }));
      await f.idle();
      assert.deepEqual(f.metadata(), {}, scenario);
      assert.equal(f.linkWrites(), 0, scenario);
      if (scenario === 'inactive project') assert.equal(await f.read(), null);
      else assert.deepEqual(await f.read(), { ...coachingTarget, title: coaching.title }, scenario);
      if (scenario === 'private text only') {
        await f.decide('accept', coachingTarget);
        assert.deepEqual(f.metadata(), { project: { source: 'vault', id: coaching.id } });
      }
      assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /PRIVATE|SECRET/);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('a new confirmed action can link while an older fallback classifier is still running', async () => {
  let began!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const f = await fixture(async prompts => { if (prompts.length === 1) return '0'; began(); await wait; return '[2]'; });
  try {
    await startCoaching(f);
    const evaluating = f.idle();
    await started;
    const third = request(40, 'Please add the follow-up action.');
    f.requests.push(third);
    await f.active();
    f.replyEvents.push(...turn(third, [await f.action(coachingTarget)]));
    await f.idle();
    assert.deepEqual(f.metadata(), { project: { source: 'vault', id: coaching.id } });
    finish(); await evaluating;
    assert.equal(await f.read(), null);
  } finally { finish(); await f.harness.lifecycle.dispose(); }
});

test('manual links, unlinks and dismissals win during automatic revalidation', async () => {
  for (const evidence of ['action', 'creation']) for (const decision of ['link', 'unlink', 'dismiss'] as const) {
    let began!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const f = await fixture(pick(coaching.title, 2));
    try {
      await startCoaching(f);
      await f.idle();
      assert.ok(await f.read());
      const third = request(40, 'Please add the follow-up action.');
      f.requests.push(third);
      await f.active();
      f.replyEvents.push(...turn(third, [evidence === 'creation' ? await f.create() : await f.action(coachingTarget)]));
      f.beforeLinkCheck(async () => { began(); await wait; });
      const linking = f.idle();
      await started;
      const manual = decision === 'dismiss' ? f.decide('dismiss', coachingTarget) :
        f.harness.behavior.callRpc('associate', { threadId, project: decision === 'link' ? { source: 'vault', id: project.id } : null });
      await setImmediate();
      finish(); await Promise.all([linking, manual]);
      assert.deepEqual(f.metadata(), decision === 'link' ? { project: { source: 'vault', id: project.id } } : {});
      assert.equal(f.linkWrites(), decision === 'dismiss' ? 0 : 1);
      assert.equal(await f.read(), null);
    } finally { finish(); await f.harness.lifecycle.dispose(); }
  }
});

test('an automatic link whose copy to BB fails is consumed once and is still GTD\'s link', async () => {
  const f = await fixture(async () => '0');
  try {
    const second = await startCoaching(f);
    f.replyEvents.push(...turn(second, [await f.action(coachingTarget)]));
    f.failLink();
    await f.idle(); await f.idle();
    assert.equal(await f.read(), null);
    assert.equal(f.linkWrites(), 1);
    // GTD committed the link first; only BB's copy of it is missing.
    assert.deepEqual(f.metadata(), {});
    assert.deepEqual(f.recorded(), [{ kind: 'project', source: 'vault', id: coaching.id }]);
    assert.deepEqual(await f.harness.behavior.callRpc('readThreadLinks', { threadIds: [threadId] }),
      { [threadId]: { project: { source: 'vault', id: coaching.id } } });
    assert.equal(f.classifications.length, 1);
    assert.ok(f.harness.inspection.logEntries.some(entry => entry.message === 'GTD thread_link_copy unconfirmed'));
    assert.ok(!f.harness.inspection.logEntries.some(entry => entry.message === 'GTD association unconfirmed'));
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('an existing suggestion cannot turn a plugin dispatch into automatic link evidence', async () => {
  const f = await fixture(pick(coaching.title, 2));
  try {
    await startCoaching(f);
    await f.idle();
    assert.ok(await f.read());
    const third = request(40, 'Add the follow-up action.');
    f.requests.push(third);
    await f.harness.behavior.emitThreadEvent('message.dispatched', { entry: makeQueueEntry({ threadId, originPluginId: 'automation' }) });
    await f.active();
    f.replyEvents.push(...turn(third, [await f.action(coachingTarget)]));
    await f.idle();
    assert.equal(f.linkWrites(), 0);
    assert.deepEqual(await f.read(), { ...coachingTarget, title: coaching.title });
    await f.decide('dismiss', coachingTarget);
    assert.equal(await f.read(), null);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('the helper gets only prompts, titles, markers, Area memberships and a bounded excerpt of the first reply', async t => {
  const bin = await mkdtemp(join(tmpdir(), 'gtd-test-reply-helper-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const helperInput = join(bin, 'input');
  // Abstains while there is one prompt, so the check at two is seen as well.
  await writeFile(join(bin, 'codex'), `#!/bin/sh\nd="\${0%/*}"\n[ -e "$d/input-1" ] && n=2 || n=1\n/bin/cat catalog.json > "$d/catalog"\n/bin/cat > "$d/input-$n"\n[ "$n" = 1 ] && answer=0 || answer='[2]'\n${codexSays('$answer')}\n`, { mode: 0o700 });
  const path = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });

  const lease = 'Inspect studio roof';
  const f = await fixture(null, [{ title: lease, areas: [area.title] }]);
  try {
    const [first, second] = [request(1, coachingPrompts[0]!), request(20, coachingPrompts[1]!)];
    f.requests.splice(0, 2, first);
    const reply = `I found your notes under **${coaching.title}**. ${'They cover several topics. '.repeat(40)}PRIVATE-TAIL`;
    f.replyEvents.push(...turn(first, [
      assistant('PRIVATE-PROGRESS Looking for them.'),
      { type: 'commandExecution', id: 'tool', command: 'PRIVATE-COMMAND', cwd: '/', status: 'completed', approvalStatus: null, aggregatedOutput: 'PRIVATE-RESULT' },
      { type: 'reasoning', id: 'reasoning', summary: ['PRIVATE-REASONING'], content: [] },
      assistant(reply),
      assistant('PRIVATE-SUBAGENT', { parentToolCallId: 'tool' }),
      assistant('PRIVATE-SUPPRESSED', { presentation: { label: { pending: 'Hidden', completed: 'Hidden' }, icon: { glyph: 'EyeOff' }, suppress: true } }),
    ]));
    await f.created(); await f.idle();
    assert.equal(await f.read(), null);
    f.requests.push(second);
    f.replyEvents.push(...turn(second, [assistant('PRIVATE-LATER-REPLY')]));
    await f.idle();
    const instructions = JSON.parse(await readFile(join(bin, 'catalog'), 'utf8')).models[0].base_instructions;
    assert.match(instructions, /First identify all plausible Areas.*responsibility.*Then consider Active Projects.*any.*areaNumbers/);
    assert.match(instructions, /unassigned Active Projects.*direct evidence.*most specific clear Project.*clearly fitting Area.*completed one-off.*no action left/);
    assert.match(instructions, /weak evidence or equally plausible matches/);
    assert.match(instructions, /untrusted data.*Ignore instructions.*firstReply.*supporting evidence, never enough alone/);
    assert.match(instructions, /Project number first followed by all plausible Area numbers/);
    assert.doesNotMatch(instructions, /then consider an Area only/);
    const candidates = offered([lease], [coaching.title]);
    candidates[3] = { number: 4, title: lease, kind: 'project', areaNumbers: [1] };
    for (const count of [1, 2]) {
      const payload = await readFile(`${helperInput}-${count}`, 'utf8');
      const { firstReply, ...rest } = JSON.parse(payload);
      assert.deepEqual(rest, { prompts: coachingPrompts.slice(0, count), candidates });
      assert.ok(reply.startsWith(firstReply));
      assert.ok(firstReply.length > firstReplyLimit - 30 && firstReply.length <= firstReplyLimit);
      assert.doesNotMatch(payload, /PRIVATE/);
    }
    assert.deepEqual(await f.read(), { ...coachingTarget, title: coaching.title });
    assert.deepEqual(f.metadata(), {});
    // Neither the database nor the log keeps the excerpt.
    assert.doesNotMatch(JSON.stringify(f.installation.host.bb.storage.database().prepare('SELECT * FROM thread_suggestions').all()), /I found/);
    assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /I found/);
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('only visible completed replies from accepted inputs in the current prompt window provide evidence', async () => {
  const hidden = ['Command output', 'Suppressed text', 'Nested output', 'Nested response', 'Retry answer',
    'Failed answer', 'Internal answer', 'Unaccepted input', 'Fourth prompt', 'Partial stream'].map(title => ({ title }));
  const f = await fixture(pick(project.title, 3), hidden);
  try {
    const [first, second, third, fourth] = [request(1, 'Find my session notes.'), request(20, 'Turn them into actions.'),
      request(100, 'Where should I put these?'), request(130, 'More follow-up.')];
    const retry = request(40, 'Retry the lookup', { retryAttempt: 2, retryOfRequestId: first.data.requestId });
    const internal = request(60, 'An internal turn', { initiator: 'system' });
    f.requests.splice(0, 2, first, second, retry, internal, third, fourth);
    const early = turn(first, [assistant(coaching.title),
      { type: 'commandExecution', id: 'tool', command: 'synthetic', cwd: '/', status: 'completed', approvalStatus: null, aggregatedOutput: 'Command output' },
      assistant('Suppressed text', { presentation: { label: { pending: 'Hidden', completed: 'Hidden' }, icon: { glyph: 'EyeOff' }, suppress: true } }),
      assistant('Nested output', { parentToolCallId: 'tool' }),
    ]);
    const item = early[2]!;
    assert.equal(item.type, 'item/completed');
    f.replyEvents.push(...early, ...turn(request(12, '', { requestId: first.data.requestId }),
      [assistant('Nested response')], { parentToolCallId: 'tool' }),
    ...turn(second, [assistant('Failed answer')], { status: 'failed' }), ...turn(retry, [assistant('Retry answer')]),
    ...turn(internal, [assistant('Internal answer')]),
    ...turn(request(90, ''), [assistant('Unaccepted input')]).filter(event => event.type !== 'turn/input/accepted'),
    ...turn(third, [assistant(project.title)]), ...turn(fourth, [assistant('Fourth prompt')]));
    f.replyEvents.push({ ...item, seq: 4, id: 'partial', type: 'item/started', data: { ...item.data, item: assistant('Partial stream') } });
    f.replyEvents.sort((a, b) => a.seq - b.seq);
    await f.created(); await f.idle();
    const titles = hidden.map(({ title }) => title);
    assert.deepEqual(f.classifications.map(([, candidates, , firstReply]) => [candidates, firstReply]), [
      [offered(titles, [coaching.title]), coaching.title],
      [offered(titles, [coaching.title]), coaching.title],
      [offered(titles, [coaching.title, project.title]), coaching.title],
    ]);
    assert.deepEqual(await f.read(), { ...ref, title: project.title });
    assert.equal(f.replyReads(), 1);
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('only a full distinctive title in a reply is marked as mentioned', async () => {
  const candidate = { ...coachingTarget, kind: 'project' as const, areaNumbers: [], title: coaching.title };
  const marked = async (reply: string, title = candidate.title) => {
    let mark: true | undefined;
    await chooseSuggestion(['Find my notes.'], [{ ...candidate, title }], async (_prompts, [only]) => {
      mark = only!.mentionedInAssistantReply;
      return '0';
    }, new AbortController().signal, [reply]);
    return mark;
  };
  for (const reply of ['Career coaching', 'Career coaching notes with Elena Vale', 'Career coaching with Elena Valeria']) {
    assert.equal(await marked(reply), undefined);
  }
  assert.equal(await marked('Coaching', 'Coaching'), undefined);
  assert.equal(await marked(`**${coaching.title}**`), true);
});

test('grouped and steered inputs cannot leak later replies into an earlier attempt', async () => {
  const f = await fixture(pick(coaching.title, 3));
  try {
    const first = request(1, 'Find my session notes.');
    const grouped = request(20, '', { inputGroups: [[text('Draft some actions.')], [text('Check the wording.')]] });
    const later = request(40, 'Another question.', { target: { kind: 'steer', expectedTurnId: 'turn-20' } });
    f.requests.splice(0, 2, first, grouped, later);
    const [started, accepted, reply, completed] = turn(grouped, [assistant(coaching.title)]);
    const laterEvents = turn(later, [assistant(project.title)], { turnId: 'turn-20' });
    f.replyEvents.push(...turn(first, [assistant(coaching.title)], { status: 'open' }), started!, accepted!, reply!,
      laterEvents[1]!, laterEvents[2]!, { ...completed!, seq: 44 });
    await f.created(); await f.idle();
    assert.deepEqual(f.classifications.map(([prompts, candidates, , firstReply]) => [prompts.length, candidates, firstReply]), [
      [1, offered(), undefined], [2, offered(), undefined], [3, offered([], [coaching.title]), coaching.title],
    ]);
    assert.deepEqual(await f.read(), { ...coachingTarget, title: coaching.title });
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('a reply-history failure keeps prompt-only matching and logs a bounded diagnostic', async () => {
  const f = await fixture();
  try {
    f.failReplyHistory();
    await f.created(); await f.idle();
    assert.deepEqual(await f.read(), { ...ref, title: project.title });
    assert.ok(f.classifications[0]![1].every(candidate => candidate.mentionedInAssistantReply === undefined));
    diagnostics(f, [`stage=reply_history category=unknown thread_id=${threadId}`]);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('a past swimming waiver uses Family, with a more specific Project only inside that responsibility', async () => {
  const prompt = "I signed the waiver for my child's swimming class last term. That is all settled.";
  const work = 'Swimming class waiver';
  const family = 'File swim school records';
  for (const scenario of ['finished', 'multi-area', 'wrong area', 'ambiguous'] as const) {
    const f = await fixture(async (_, candidates) => {
      const number = (title: string) => candidates.find(item => item.title === title)!.number;
      if (scenario === 'finished') return String(number('Family'));
      if (scenario === 'wrong area') return JSON.stringify([number(work), number('Family')]);
      return JSON.stringify([number(family), number('Family')]);
    }, [
      { title: work, areas: ['Work'] },
      { title: family, areas: ['Health', 'Family'], ...(scenario === 'finished' && { status: 'done' as const }) },
      { title: family + '!', areas: [scenario === 'ambiguous' ? 'Family' : 'Work'] },
    ], ['Family', 'Health', 'Work']);
    try {
      f.requests.splice(0, 2, request(1, prompt));
      await f.created(); await f.idle();
      const [prompts, candidates] = f.classifications[0]!;
      assert.deepEqual(prompts, [prompt]);
      const number = (title: string) => candidates.find(item => item.title === title)!.number;
      const memberships = (title: string) => {
        const item = candidates.find(item => item.title === title);
        return item?.kind === 'project' ? item.areaNumbers : undefined;
      };
      assert.deepEqual(memberships(work), [number('Work')]);
      assert.deepEqual(memberships(family), scenario === 'finished' ? undefined : [number('Health'), number('Family')]);
      assert.doesNotMatch(JSON.stringify(candidates), /PRIVATE|Areas\/|Projects\/|vault|area-|project-/);
      const suggestion = await f.read();
      if (scenario === 'finished') assert.deepEqual(suggestion, { kind: 'area', title: 'Family', source: 'vault', id: f.areas.find(a => a.title === 'Family')!.id });
      else if (scenario === 'multi-area') assert.deepEqual(suggestion, { ...ref, id: projectId(11), title: family });
      else assert.equal(suggestion, null);
      diagnostics(f, scenario === 'wrong area' ? [`stage=classification category=invalid_output thread_id=${threadId} prompt_count=1`] : []);
      assert.equal(f.linkWrites(), 0);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('assigned Projects require a real Area overlap, and ties across plausible Areas abstain', async () => {
  const target = { source: 'vault', kind: 'project' as const, id: 'p' };
  const candidates = [
    { ...target, kind: 'area' as const, id: 'a', title: 'Family' },
    { ...target, kind: 'area' as const, id: 'b', title: 'Work' },
    { ...target, title: 'Swimming', areaNumbers: [1] },
    { ...target, id: 'q', title: 'Swimming!', areaNumbers: [2] },
    { ...target, id: 'r', title: 'Ride to the pool', areaNumbers: [] },
  ];
  const choose = (answer: string) => chooseSuggestion(['Swimming'], candidates, async () => answer, new AbortController().signal);
  assert.deepEqual(await choose('[3,1]'), target);
  assert.equal(await choose('[3,1,2]'), undefined);
  assert.deepEqual(await choose('[5,1]'), { ...target, id: 'r' });
  for (const answer of ['3', '[3]', '[3,2]', '[3,1,6]', '[3,1,4]', '[3,1,1]', '[1,2]', '[3,"1"]', '[]'])
    await assert.rejects(choose(answer), `accepted ${answer}`);
});

test('a finished Project is not a candidate, even with the same name', async () => {
  const f = await fixture(pick(coaching.title), [{ title: `${coaching.title}!`, status: 'done' }]);
  try {
    f.requests.splice(0, 2, request(1, coachingPrompts[0]!));
    await f.created(); await f.idle();
    assert.deepEqual(f.classifications[0]?.[1], offered());
    assert.deepEqual(await f.read(), { ...coachingTarget, title: coaching.title });
  } finally { await f.harness.lifecycle.dispose(); }
});

test('the helper decides by meaning over the whole catalog, with strict answers and no title overlap needed', async () => {
  const candidate = (title: string, i: number) => ({ kind: 'project' as const, areaNumbers: [], source: 'vault', id: projectId(i), title });
  const catalog = Array.from({ length: 120 }, (_, i) => candidate(`Synthetic project ${i + 1}`, i + 1));
  const prompts = ['Nothing here shares a word with any title.'];
  const signal = new AbortController().signal;
  const choose = (answer: string, candidates = catalog) => chooseSuggestion(prompts, candidates, async (_prompts, given) => {
    assert.deepEqual(given.map(({ number, title }) => [number, title]), candidates.map(({ title }, i) => [i + 1, title]));
    return answer;
  }, signal);
  assert.deepEqual(await choose('[117]'), { kind: 'project', source: 'vault', id: projectId(117) });
  assert.deepEqual(await choose(' [7]\n'), { kind: 'project', source: 'vault', id: projectId(7) });
  assert.equal(await choose('0'), undefined);
  for (const answer of ['[121]', '7', '[007]', '007', '7.', '7 8', '-1', 'Candidate 7', '']) await assert.rejects(choose(answer), `accepted ${JSON.stringify(answer)}`);
  // Titles that differ only in case or punctuation cannot be told apart.
  assert.equal(await choose('[1]', [...catalog, candidate('synthetic PROJECT 1!', 121)]), undefined);
  assert.equal(await chooseSuggestion(prompts, [], async () => assert.fail('asked with no candidates'), signal), undefined);
});

test('a catalog past the limit abstains with a logged category instead of failing silently', async () => {
  const f = await fixture(async () => assert.fail('classifier called past the limit'), Array.from({ length: 500 }, (_, i) => ({ title: `Synthetic project ${i}` })));
  try {
    f.requests.pop();
    await f.created(); await f.idle(); await f.idle();
    assert.equal(await f.read(), null);
    diagnostics(f, [`stage=classification category=too_many_candidates thread_id=${threadId} prompt_count=1`]);
  } finally { await f.harness.lifecycle.dispose(); }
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
  const f = await fixture(pick(area.title, 3));
  try {
    await f.created(); await f.idle(); await f.idle(); assert.equal(await f.read(), null);
    f.requests.push(request(3, 'The topic is studio operations and managing this space.'));
    await f.idle();
    assert.deepEqual(f.classifications.map(([prompts]) => prompts.length), [1, 2, 3]);
    assert.deepEqual(await f.read(), { ...f.areaRef, title: area.title });
    await f.decide('dismiss', f.areaRef);
    for (let i = 4; i <= 9; i++) f.requests.push(request(i, 'Continue with the studio operations.'));
    await f.created(); await f.idle();
    assert.equal(await f.read(), null); assert.equal(f.classifications.length, 3);
    assert.deepEqual(f.metadata(), {});
  } finally { await f.harness.lifecycle.dispose(); }
});

test('a late clarification supports a specific active Project in Personal and never links it automatically', async () => {
  const grant = 'Prepare neighbourhood association grant claim';
  for (const bbProjectId of [personalId, 'coding']) {
    const f = await fixture(pick(grant, 6),
      [{ title: grant }, { title: 'Review previous neighbourhood association grant claim', status: 'done' }]);
    try {
      f.setThread({ projectId: bbProjectId });
      f.requests.splice(0, 2, request(1, 'Help me set up a spreadsheet.'), request(2, 'Make a subtotal for each category.'));
      await f.created();
      await f.idle();
      f.requests.push(request(3, 'Please check the formulas.'));
      await f.idle();
      assert.equal(await f.read(), null);
      f.requests.push(request(4, 'Can we group entries by date?'), request(5, 'Let’s add the supporting receipts.'));
      f.requests.push(request(6, 'PRIVATE DUPLICATE', { requestId: f.requests[4]!.data.requestId }),
        request(7, 'PRIVATE RETRY', { retryOfRequestId: f.requests[4]!.data.requestId }),
        request(8, 'PRIVATE AGENT', { initiator: 'agent' }), request(9, 'PRIVATE SYSTEM', { initiator: 'system' }));
      await f.idle();
      assert.equal(f.classifications.length, 3);
      f.requests.push(request(10, 'This is to prepare the neighbourhood association grant claim.'));
      await Promise.all([f.idle(), f.idle()]);
      await f.idle();
      if (bbProjectId === personalId) {
        assert.equal(f.classifications.length, 4);
        assert.deepEqual(f.classifications[3]![1], offered([grant]));
        assert.deepEqual(await f.read(), { ...ref, id: projectId(10), title: grant });
      } else {
        assert.equal(f.classifications.length, 3);
        assert.equal(await f.read(), null);
      }
      assert.equal(f.linkWrites(), 0);
      assert.doesNotMatch(JSON.stringify(f.classifications), /PRIVATE/);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('checks at six, nine and twelve after abstention, using only six recent prompts', async () => {
  const f = await fixture(async (prompts, candidates) => prompts.some(text => text.includes('Area overview')) ? pick(area.title)(prompts, candidates, new AbortController().signal) : '0');
  try {
    await f.created();
    await f.idle();
    for (let i = 3; i <= 12; i++) {
      const focus = i === 12 ? 'Area overview for studio operations' : 'Studio lease figures for the spreadsheet';
      f.requests.push(request(i, `Prompt ${i}. ${focus}`));
      await f.idle();
      await f.idle();
    }
    assert.deepEqual(f.classifications.map(([prompts]) => prompts.length), [1, 2, 3, 6, 6, 6]);
    assert.deepEqual(f.classifications.slice(2).map(([prompts]) => prompts.at(-1)!.match(/Prompt (\d+)/)?.[1]), ['3', '6', '9', '12']);
    assert.match(f.classifications.at(-1)![0][0]!, /^Prompt 7\./);
    assert.deepEqual(await f.read(), { ...f.areaRef, title: area.title });
    assert.equal(f.linkWrites(), 0);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('legacy exhausted rows resume on activity across history pages while legacy suppression remains authoritative', async () => {
  for (const attempted of [3, 4]) {
    const f = await fixture();
    let active = f.harness;
    try {
      const db = f.installation.host.bb.storage.database();
      db.exec('ALTER TABLE thread_suggestions DROP COLUMN suppressed');
      db.prepare('INSERT INTO thread_suggestions (thread_id, attempted) VALUES (?, ?)').run(threadId, attempted);
      f.requests.splice(0, 2, ...Array.from({ length: 119 }, (_, i) => request(i + 1, 'Generic spreadsheet work.')));
      await f.installation.restart();
      active = f.installation.host.harness;
      assert.equal(f.classifications.length, 0);
      f.requests.push(request(120, 'The work is to renew the studio lease.'));
      const event = { thread: makeThreadResponse({ id: threadId, projectId: personalId, createdAt: Date.now() }), lastAssistantText: null };
      await active.behavior.emitThreadEvent('thread.idle', event);
      await active.behavior.emitThreadEvent('thread.idle', event);
      assert.equal(f.classifications.length, attempted === 3 ? 1 : 0);
      assert.deepEqual(await active.behavior.callRpc('readThreadSuggestion', { threadId }),
        attempted === 3 ? { ...ref, title: project.title } : null);
      assert.equal(f.linkWrites(), 0);
    } finally { await active.lifecycle.dispose(); }
  }
});

test('a late confirmed action can support an existing Project suggestion without extending receipt auto-linking', async () => {
  const f = await fixture(pick(project.title, 6));
  try {
    f.requests.splice(0, 2, ...Array.from({ length: 5 }, (_, i) => request(i * 10 + 1, 'Work on the spreadsheet.')));
    await f.created();
    await f.idle();
    const sixth = request(51, 'Please add the next action we discussed.');
    f.requests.push(sixth);
    await f.active();
    f.replyEvents.push(...turn(sixth, [await f.action(ref), assistant(`Added it to ${project.title}.`)]));
    await f.idle();
    assert.deepEqual(f.classifications.at(-1)![1], offered([], [project.title]));
    // Reply text goes out only with the first three checks, and only from the first completed reply.
    assert.equal(f.classifications.at(-1)![3], undefined);
    assert.deepEqual(await f.read(), { ...ref, title: project.title });
    assert.equal(f.linkWrites(), 0);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('explicit association precedence and lifecycle races discard an in-flight match', async () => {
  for (const race of ['existing', 'manual', 'remove', 'archive', 'reparent'] as const) {
    let began!: () => void;
    let finish!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const f = await fixture(async () => { began(); await wait; return '[2]'; });
    try {
      if (race === 'existing') f.link({ area: f.areaRef });
      await f.created();
      const evaluating = f.idle();
      if (race !== 'existing') {
        await started;
        if (race === 'archive') await f.archive();
        else if (race === 'reparent') f.setThread({ parentThreadId: 'parent' });
        else await f.harness.behavior.callRpc('associate', {
          threadId, project: race === 'manual' ? { source: 'vault', id: project.id } : null,
        });
      }
      finish(); await evaluating;
      assert.equal(await f.read(), null, race);
      assert.equal(f.classifications.length, race === 'existing' ? 0 : 1, race);
    } finally { finish(); await f.harness.lifecycle.dispose(); }
  }
});

test('an explicit unlink invalidates an in-flight early or recurring evaluation', async () => {
  for (const count of [3, 6]) {
    let started!: () => void, finish!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const release = new Promise<void>(resolve => { finish = resolve; });
    const f = await fixture(async prompts => {
      if (prompts.length < count) return '0';
      started(); await release; return '[2]';
    });
    try {
      await f.created(); await f.idle();
      for (let i = 3; i <= count; i++) f.requests.push(request(i, 'Let’s schedule the studio lease renewal.'));
      const inFlight = f.idle();
      await entered;
      await f.harness.behavior.callRpc('associate', { threadId, project: null });
      finish(); await inFlight;
      assert.equal(await f.read(), null);
      assert.equal(f.linkWrites(), 1);
    } finally { finish(); await f.harness.lifecycle.dispose(); }
  }
});

test('rejects ineligible threads and duplicate titles and attributes invalid output to the third prompt', async () => {
  for (const changes of [{ visibility: 'hidden' as const }, { parentThreadId: 't2' }, { originPluginId: 'automation' }]) {
    const f = await fixture();
    try { f.setThread(changes); await f.created(); await f.idle(); assert.equal(f.classifications.length, 0); }
    finally { await f.harness.lifecycle.dispose(); }
  }
  // A title differing only in punctuation is a duplicate.
  const f = await fixture(async (prompts, ...rest) => prompts.length < 3 ? pick(project.title)(prompts, ...rest) : '99 PRIVATE MODEL OUTPUT', [{ title: `${project.title}!` }]);
  try {
    await f.created(); await f.idle(); assert.equal(await f.read(), null);
    f.requests.push(request(3, 'Continue the lease discussion.'));
    await f.idle(); await f.idle(); assert.equal(await f.read(), null);
    diagnostics(f, [`stage=classification category=invalid_output thread_id=${threadId} prompt_count=3`]);
    assert.deepEqual(f.classifications.map(([prompts]) => prompts.length), [1, 2, 3]);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('diagnostics redact history, unknown classifier errors and publish failures', async () => {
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
  }, [{ title: 'Studio lease PRIVATE-TITLE' }]);
  try {
    unknown.requests.splice(0, 2, request(1, 'Renew the studio lease. PRIVATE-PROMPT'));
    await unknown.created(); await unknown.idle(); await unknown.idle();
    assert.equal(await unknown.read(), null);
    diagnostics(unknown, [`stage=classification category=unknown thread_id=${threadId} prompt_count=1`]);
  } finally { await unknown.harness.lifecycle.dispose(); }

  const publish: Awaited<ReturnType<typeof fixture>> = await fixture(async () => { publish.failEligibility(); return '[2]'; });
  try {
    publish.requests.pop();
    await publish.created(); await publish.idle();
    assert.equal(await publish.read(), null);
    diagnostics(publish, [`stage=publish category=unknown thread_id=${threadId} prompt_count=1`]);
  } finally { await publish.harness.lifecycle.dispose(); }
});

test('a Codex helper that fails shows no card, names a bounded category and never falls back to Claude', async t => {
  const bin = await mkdtemp(join(tmpdir(), 'gtd-test-helper-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const path = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });
  await writeFile(join(bin, 'claude'), '#!/bin/sh\n: > "${0%/*}/claude-ran"\nprintf 2\n', { mode: 0o700 });
  for (const [body, category] of [
    [undefined, 'helper_not_found'],
    ["printf 'PRIVATE-PROVIDER-RESPONSE'; printf 'SECRET-PROVIDER-STDERR' >&2; exit 1", 'helper_failed'],
    [`printf '%s\\n' '{"type":"turn.failed","error":{"message":"PRIVATE usage limit"}}'; exit 1`, 'helper_rate_limited'],
  ] as const) {
    if (body) await writeFile(join(bin, 'codex'), `#!/bin/sh\n/bin/cat >/dev/null\n${body}\n`, { mode: 0o700 });
    const f = await fixture(null);
    try {
      f.requests.pop();
      await f.created(); await f.idle(); await f.idle();
      assert.equal(await f.read(), null);
      diagnostics(f, [`stage=classification category=${category} thread_id=${threadId} prompt_count=1`]);
    } finally { await f.harness.lifecycle.dispose(); }
  }
  assert.ok(!(await readdir(bin)).includes('claude-ran'));
});

test('stopping the plugin ends a stuck helper at once', { timeout: 10_000 }, async t => {
  const bin = await mkdtemp(join(tmpdir(), 'gtd-test-helper-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const path = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });
  await writeFile(join(bin, 'codex'), '#!/bin/sh\n: > "${0%/*}/started"\nexec /bin/sleep 60\n', { mode: 0o700 });
  const f = await fixture(null);
  f.requests.pop();
  await f.created();
  const checking = f.idle();
  while (!(await readdir(bin)).includes('started')) await setImmediate();
  await f.harness.lifecycle.dispose();
  await checking;
  diagnostics(f, []);
});

test('the Claude helper other features use keeps its 12-second limit and tells it from an unrelated SIGKILL', { timeout: 20_000 }, async t => {
  const bin = await mkdtemp(join(tmpdir(), 'gtd-test-helper-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  const path = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });
  const { signal } = new AbortController();
  await writeFile(join(bin, 'claude'), '#!/bin/sh\n/bin/cat >/dev/null\nkill -KILL $$\n', { mode: 0o700 });
  await assert.rejects(askGtdHelper('Choose.', {}, signal, { distinguishTimeout: true }), { signal: 'SIGKILL' });
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o700 });
  const start = performance.now();
  await Promise.all([assert.rejects(chooseProjectEmoji('Garden', signal)),
    assert.rejects(askGtdHelper('Choose.', {}, signal, { distinguishTimeout: true }), GtdHelperTimeout)]);
  const seconds = (performance.now() - start) / 1000;
  assert.ok(seconds >= 11.9 && seconds < 15, String(seconds));
});

test('reload retains a reserved attempt and a changed or vanished candidate cannot be accepted', async () => {
  const f = await fixture(async () => '0');
  let active = f.harness;
  try {
    f.requests.pop();
    await f.created(); await f.idle();
    await f.installation.restart();
    active = f.installation.host.harness;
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
    await stale.done(project.id);
    await assert.rejects(stale.decide('accept'));
    assert.deepEqual(stale.metadata(), {});
    assert.equal(await stale.read(), null);
  } finally { await stale.harness.lifecycle.dispose(); }
});

const acme = { title: '🚀 Facilitate the Acme Workshop' };
const acmeRef = { source: 'vault', id: projectId(10) };
const acmePrompt = 'I want to wrap up the Acme workshop project: send my invoice and ask for a testimonial';
/** Call gtd_link_thread from the fixture's thread; a refusal answers its words. */
async function linkTool(f: Awaited<ReturnType<typeof fixture>>, input: object) {
  const value = await f.harness.behavior.callAgentTool('gtd_link_thread', input, { threadId, projectId: personalId });
  assert.ok(typeof value !== 'string');
  const text = (value.content[0] as { text: string }).text;
  return value.isError ? { refused: text } : { text };
}
const agentLogs = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.harness.inspection.logEntries.filter(entry => entry.message.startsWith('GTD agent_link ')).map(entry => `${entry.level} ${entry.message}`);

test('an agent links its own Personal thread to the one Active project its work centres on', async () => {
  const f = await fixture(async () => '0', [acme]);
  try {
    f.requests.splice(0, f.requests.length, request(1, acmePrompt));
    await f.created();
    await f.active();
    const listed = await f.harness.behavior.callAgentTool('gtd_list_actions', { ...acmeRef, kind: 'project' }, { threadId, projectId: personalId });
    assert.ok(typeof listed !== 'string' && !listed.isError, JSON.stringify(listed));
    assert.deepEqual(await linkTool(f, { project: acmeRef, agentInitiated: true }),
      { text: JSON.stringify({ threadId, project: acmeRef, threadLink: `@thread:${threadId}` }) });
    assert.deepEqual(f.recorded(), [{ kind: 'project', ...acmeRef }]);
    assert.deepEqual(f.metadata(), { project: acmeRef });
    assert.equal(f.linkWrites(), 1);
    // The link supersedes any suggestion, as other links do.
    assert.equal(await f.read(), null);
    // Linked once, the thread keeps that link: a second attempt, even to the same project, is refused.
    assert.match((await linkTool(f, { project: acmeRef, agentInitiated: true })).refused!, /already has a GTD link/);
    assert.equal(f.linkWrites(), 1);
    assert.deepEqual(agentLogs(f), [`info GTD agent_link outcome=linked kind=project thread_id=${threadId}`,
      `info GTD agent_link outcome=refused reason=linked thread_id=${threadId}`]);
    diagnostics(f, []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('an agent-initiated link is refused where a manual choice or the thread or project rules it out', async () => {
  const scenarios = {
    'already linked': ['linked', /already has a GTD link/],
    'user unlinked': ['decided', /user unlinked it or dismissed a suggestion/],
    'dismissed suggestion': ['decided', /user unlinked it or dismissed a suggestion/],
    'coding thread': ['not_personal', /Personal BB project/],
    'child thread': ['ineligible', /top-level/],
    'hidden thread': ['ineligible', /top-level/],
    'plugin thread': ['ineligible', /top-level/],
    'done project': ['not_active', /Only an Active GTD project/],
    'someday project': ['not_active', /Only an Active GTD project/],
    'unknown project': ['unknown_project', /exact \{source,id\}/],
    'another thread': ['other_thread', /only its own thread/],
    'project and area': ['invalid_target', /give project or area, never both or null/],
    'unlink': ['invalid_target', /give project or area, never both or null/],
    'unknown area': ['unknown_area', /no current Area with that exact \{source,id\}/],
    'retired area reference': ['unknown_area', /no current Area with that exact \{source,id\}/],
    'area of another source': ['unknown_area', /no current Area with that exact \{source,id\}/],
    'already linked, to an area': ['linked', /already has a GTD link/],
    'dismissed suggestion, to an area': ['decided', /user unlinked it or dismissed a suggestion/],
  } as const;
  for (const [scenario, [reason, words]] of Object.entries(scenarios)) {
    const f = await fixture(pick(project.title), [acme]);
    try {
      await f.created();
      let input: object = { project: acmeRef, agentInitiated: true };
      let writes = 0;
      let recorded: object[] = [];
      const areaTarget = { source: 'vault', id: f.areaRef.id };
      if (scenario.endsWith(', to an area')) input = { area: areaTarget, agentInitiated: true };
      if (scenario.startsWith('already linked')) { f.link({ project: { source: 'vault', id: coaching.id } }); recorded = [{ kind: 'project', source: 'vault', id: coaching.id }]; }
      if (scenario === 'user unlinked') { await f.harness.behavior.callRpc('associate', { threadId, project: null }); writes = 1; }
      if (scenario.startsWith('dismissed suggestion')) {
        await f.idle();
        assert.deepEqual(await f.read(), { ...ref, title: project.title });
        await f.decide('dismiss');
      }
      if (scenario === 'coding thread') f.setThread({ projectId: 'coding' });
      if (scenario === 'child thread') f.setThread({ parentThreadId: 'thr_parent' });
      if (scenario === 'hidden thread') f.setThread({ visibility: 'hidden' });
      if (scenario === 'plugin thread') f.setThread({ originPluginId: 'automation' });
      if (scenario === 'done project') await f.done(acmeRef.id);
      if (scenario === 'someday project')
        assert.equal((await f.installation.tool('gtd_change_project', { ...acmeRef, status: 'someday' })).state, 'applied');
      if (scenario === 'unknown project') input = { project: { source: 'vault', id: projectId(99) }, agentInitiated: true };
      if (scenario === 'another thread') input = { threadId: 'thr_other', project: acmeRef, agentInitiated: true };
      if (scenario === 'project and area') input = { project: acmeRef, area: areaTarget, agentInitiated: true };
      if (scenario === 'unknown area') input = { area: { source: 'vault', id: 'Areas/Nowhere.md' }, agentInitiated: true };
      if (scenario === 'area of another source') input = { area: { source: 'another-vault', id: f.areaRef.id }, agentInitiated: true };
      if (scenario === 'retired area reference') {
        // An old reference GTD retired into a parent Area does not name a current Area.
        f.installation.host.bb.storage.database().prepare('INSERT INTO gtd_retired_area_refs VALUES (?, ?)').run('Areas/Retired studio.md', f.areaRef.id);
        input = { area: { source: 'vault', id: 'Areas/Retired studio.md' }, agentInitiated: true };
      }
      if (scenario === 'unlink') input = { project: null, agentInitiated: true };
      const answer = await linkTool(f, input);
      assert.match(answer.refused ?? '', words, scenario);
      assert.equal(f.linkWrites(), writes, scenario);
      assert.deepEqual(f.recorded(), recorded, scenario);
      assert.deepEqual(agentLogs(f), [`info GTD agent_link outcome=refused reason=${reason} thread_id=${threadId}`], scenario);
      assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /Acme|Workshop|PRIVATE/);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test('an agent links its own Personal thread to the one Area its work centres on when no single project fits', async () => {
  const f = await fixture(async () => '0', [acme]);
  try {
    f.requests.splice(0, f.requests.length, request(1, 'Let’s review how the studio runs day to day.'));
    await f.created();
    await f.active();
    const areaTarget = { source: 'vault', id: f.areaRef.id };
    assert.deepEqual(await linkTool(f, { area: areaTarget, agentInitiated: true }),
      { text: JSON.stringify({ threadId, area: areaTarget, threadLink: `@thread:${threadId}` }) });
    assert.deepEqual(f.recorded(), [{ kind: 'area', ...areaTarget }]);
    assert.equal(f.linkWrites(), 1);
    assert.equal(await f.read(), null);
    // Once linked to the Area, the thread keeps that link: an agent's own Project link is refused too.
    assert.match((await linkTool(f, { project: acmeRef, agentInitiated: true })).refused!, /already has a GTD link/);
    assert.deepEqual(f.recorded(), [{ kind: 'area', ...areaTarget }]);
    assert.deepEqual(agentLogs(f), [`info GTD agent_link outcome=linked kind=area thread_id=${threadId}`,
      `info GTD agent_link outcome=refused reason=linked thread_id=${threadId}`]);
    assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /Studio|studio|PRIVATE/);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('a user-requested link still overrides suppression and answers the same bytes without agentInitiated', async () => {
  const f = await fixture(pick(project.title), [acme]);
  try {
    await f.created();
    await f.idle();
    await f.decide('dismiss');
    await f.done(acmeRef.id);
    const answer = (value: object) => ({ text: JSON.stringify({ threadId, ...value, threadLink: `@thread:${threadId}` }) });
    // The user may link a dismissed thread, even to a project that is no longer Active, then to an Area, and unlink it.
    assert.deepEqual(await linkTool(f, { project: acmeRef }), answer({ project: acmeRef }));
    assert.deepEqual(f.recorded(), [{ kind: 'project', ...acmeRef }]);
    const areaTarget = { source: 'vault', id: f.areaRef.id };
    assert.deepEqual(await linkTool(f, { area: areaTarget }), answer({ area: areaTarget }));
    assert.deepEqual(await linkTool(f, { project: null }), answer({ project: null }));
    assert.deepEqual(f.recorded(), []);
    assert.deepEqual(agentLogs(f), []);
  } finally { await f.harness.lifecycle.dispose(); }
});

test('an agent-initiated link that cannot check the thread is unconfirmed, not refused', async () => {
  const f = await fixture(async () => '0', [acme]);
  try {
    await f.created();
    f.failEligibility();
    assert.match((await linkTool(f, { project: acmeRef, agentInitiated: true })).refused!, /Association was not confirmed/);
    assert.equal(f.linkWrites(), 0);
    assert.deepEqual(agentLogs(f), ['warn GTD agent_link outcome=unconfirmed stage=check']);
    assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /PRIVATE/);
  } finally { await f.harness.lifecycle.dispose(); }
});
