import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { decisionDeck } from '../deck.ts';
import { deckRpc, proposal, submission } from '../deck-contract.ts';
import { reviewExecution } from '../review-execution.ts';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reference = (kind, title) => {
  const id = (kind === 'area' ? 'Life/Areas/' : 'Life/Projects/') + title + '.md';
  return { kind, source: 'vault', id, title, href: '/plugins/gtd/' + kind + 's/' + Buffer.from(JSON.stringify(['vault', id])).toString('base64url') };
};
const area = reference('area', 'Community events');
const project = reference('project', 'Organize the Repair Café');
const create = { title: 'Find a summer venue', expectedId: 'Life/Projects/Find a summer venue.md' };
const action = { title: 'Confirm arrival and loading entrance', destination: 'project', context: 'Email', due: '2026-12-12' };
const draft = { title: 'Confirm details with Nia', body: 'Hi Nia, volunteers will arrive at 9:30.' };
const scope = { accountId: 'u12345678', mailboxId: 'screener', order: 'oldest', lookAhead: 1 };
const target = { ...scope, conversationId: 'T1', emailIds: ['M1'], anchorId: 'M1' };
const card = (details = {}) => proposal.parse({
  context: 'The project note confirms the volunteers arrive at 9:30.', area, project, action,
  sender: { address: 'nia@library.example', name: 'Nia Patel' }, defaults: ['action'], ...details,
});

function fixture() {
  const operations = [];
  const diagnostics = [];
  const original = (id, thread = 'T1') => ({
    id, subject: id === 'M1' ? 'Loading entrance' : 'Re: Loading entrance',
    url: 'https://app.fastmail.com/mail/Archive/' + thread + '.' + id + '?u=12345678', receivedAt: '2026-12-01T17:00:00Z',
  });
  const messages = [{ ...original('M1'), text: 'Can you confirm the arrival time and loading entrance?' }];
  const notes = new Map([[area.id, []], [project.id, []]]);
  const projects = [{ id: project.id, title: project.title, areaId: area.id }];
  const outcomes = { failCapture: false, failDraft: false, failReadBack: false, addReplyAfterDraft: false, waitAtCapture: undefined };
  const mailboxIds = ['screener'];
  const mail = async (method, input, schema) => {
    const own = input.emailId === 'M1' ? messages : [{ ...original(input.emailId, 'T2'), text: 'Synthetic follow-up.' }];
    const source = { accountId: input.accountId, emailId: input.emailId, mailboxIds,
      identity: digest(input.emailId), version: digest(own) };
    let value;
    switch (method) {
      case 'inboxZeroEvidence':
        value = { ...source, messages: own, sender: 'nia@library.example', coverage: { total: own.length, incomplete: false } };
        break;
      case 'inboxZeroOriginal':
        value = { original: own[0], sender: 'nia@library.example' };
        break;
      case 'inboxZeroArchivePreview':
        value = source;
        break;
      case 'inboxZeroReplySource':
        value = { source: { ...own[0], identity: source.identity, correspondent: 'nia@library.example' } };
        break;
      case 'inboxZeroReplyTrace':
        value = { drafts: [], sent: [], incomplete: false };
        break;
      case 'inboxZeroReplyDraft':
        operations.push([method, input]);
        if (outcomes.failDraft) throw new Error('synthetic secret from mail body');
        own.push({ ...original('Mdraft'), text: input.body });
        if (outcomes.addReplyAfterDraft) own.push({ ...original('Mnew'), text: 'Change of plan.' });
        value = { confirmedDraftId: 'Mdraft', outcome: 'confirmed' };
        break;
      case 'inboxZeroArchive':
        operations.push([method, input]);
        assert.equal(input.version, source.version);
        assert.deepEqual(input.expectedMailboxIds, ['screener']);
        value = 'confirmed';
        break;
      default: assert.fail(method);
    }
    return schema.parse(value);
  };
  const gtd = async (method, input, schema) => {
    const rows = notes.get(input?.id);
    let result;
    switch (method) {
      case 'browseInventory':
        result = { projects: { source: { id: 'vault', scope: 'Projects', obsidian: { root: 'Life' } }, projects, complete: true },
          areas: { source: { id: 'vault' }, areas: [area] } };
        break;
      case 'listContexts':
        result = { source: 'vault', names: ['Email'] };
        break;
      case 'inboxZeroCreateProject':
        operations.push([method, input]);
        notes.set(input.expectedId, []);
        projects.push({ id: input.expectedId, title: input.name, areaId: input.id });
        result = { state: 'created', id: input.expectedId };
        break;
      case 'readNoteActions':
        if (!rows) throw new Error('Synthetic note is unavailable.');
        result = { version: digest(rows), actions: outcomes.failReadBack ? [] : rows };
        break;
      case 'changeNoteAction': {
        operations.push([method, input]);
        await outcomes.waitAtCapture;
        if (outcomes.failCapture) throw new Error('synthetic private note');
        assert.equal(input.change.version, digest(rows));
        const { change } = input;
        if (change.operation === 'edit') rows.find(row => row.line === change.line).status = change.status;
        else rows.push({ line: rows.length + 1, text: change.text + (change.contexts?.length ? ' [[Contexts/Email]]' : ''), status: 'todo' });
        result = { outcome: 'saved_locally_pending_sync' };
        break;
      }
      default: assert.fail(method);
    }
    return schema.parse(result);
  };
  return { operations, diagnostics, outcomes, messages, notes, original, review: reviewExecution(mail, gtd,
    (...fields) => diagnostics.push(fields)) };
}

async function execute(f, proposal, selected) {
  const [source] = await Promise.all([f.review.readMail(target), f.review.checkTargets(proposal)]);
  return f.review.execute(target, { proposal, source, selected }, new AbortController().signal);
}
const operationNames = f => f.operations.map(([method]) => method);

test('known project capture verifies text, context and inline due date before archive', async () => {
  const f = fixture();
  const result = await execute(f, card(), ['action']);
  assert.equal(result.report.status, 'done');
  assert.deepEqual(operationNames(f), ['changeNoteAction', 'inboxZeroArchive']);
  assert.deepEqual(f.notes.get(project.id), [{ line: 1, status: 'todo',
    text: action.title + ' 📅 2026-12-12 [[Contexts/Email]]' }]);
});

test('Area fallback, optional new project, combined destination and archive only', async () => {
  for (const selected of [[], ['action'], ['project'], ['project', 'action']]) {
    const f = fixture();
    const value = card({ project: undefined, create, action: { ...action, destination: 'area' } });
    assert.equal((await execute(f, value, selected)).report.status, 'done');
    assert.deepEqual(operationNames(f), [
      ...(selected.includes('project') ? ['inboxZeroCreateProject'] : []),
      ...(selected.includes('action') ? ['changeNoteAction'] : []),
      'inboxZeroArchive',
    ]);
    if (selected.includes('action')) assert.equal(f.notes.get(selected.includes('project') ? create.expectedId : area.id).length, 1);
  }
});

test('a verified reply draft moves the verified GTD action to In progress before archive', async () => {
  const f = fixture();
  assert.equal((await execute(f, card({ draft }), ['action', 'draft'])).report.status, 'done');
  assert.deepEqual(operationNames(f), ['changeNoteAction', 'inboxZeroReplyDraft', 'changeNoteAction', 'inboxZeroArchive']);
  assert.equal(f.notes.get(project.id)[0].status, 'in_progress');
  assert.equal(f.operations[1][1].body, draft.body);
  assert.equal(f.operations[1][1].emailId, target.anchorId);
});

test('uncertain capture, missing read-back, and draft or archive race use the existing follow-up result', async () => {
  for (const failure of ['failCapture', 'failReadBack', 'failDraft', 'addReplyAfterDraft']) {
    const f = fixture();
    f.outcomes[failure] = true;
    assert.equal((await execute(f, card({ draft }), ['action', 'draft'])).report.status, 'needs_you');
    assert.ok(!operationNames(f).includes('inboxZeroArchive'));
    assert.doesNotMatch(JSON.stringify(f.diagnostics), /private note|secret|Nia|café/i);
  }
});

test('a material new reply after preparation suspends the decision before any write', async () => {
  const f = fixture();
  const value = card();
  const source = await f.review.readMail(target);
  await f.review.checkTargets(value);
  f.messages.push({ ...f.original('Mnew'), text: 'Please use the side door.' });
  assert.deepEqual(await f.review.execute(target, { proposal: value, selected: ['action'], source },
    new AbortController().signal), { changed: true });
  assert.deepEqual(f.operations, []);
});

function deckFixture(f) {
  let saved = { revision: 0, session: null };
  const store = { read: () => structuredClone(saved), save: next => { saved = structuredClone(next); } };
  const threads = new Map();
  const prompts = [];
  const rows = [
    { conversationId: 'T1', emailId: 'M1', subject: 'Loading entrance' },
    { conversationId: 'T2', emailId: 'M2', subject: 'Next email' },
  ];
  const ports = {
    review: f.review, diagnose: (...fields) => f.diagnostics.push(fields),
    folder: async () => ({ folder: 'Screener', projectId: 'personal' }),
    page: async () => ({ status: 'page', state: 'fixture', total: rows.length, rows }),
    skim: async () => ({ rows: [] }),
    membership: async (_scope, ids) => rows.filter(row => ids.includes(row.emailId)).map(row => ({ ...row, inFolder: true })),
    find: async (_project, _session, conversation) => threads.has(conversation) ? conversation : undefined,
    spawn: async (_project, _session, conversation) => { threads.set(conversation, false); return conversation; },
    matches: async (thread, _session, conversation) => thread === conversation && threads.has(thread),
    state: async thread => ({ busy: threads.get(thread), pending: [], owned: [] }),
    send: async (thread, prompt) => { prompts.push({ thread, prompt }); threads.set(thread, true); },
    cancel: async () => assert.fail('Unexpected cancellation'),
    stop: async thread => { threads.set(thread, false); },
  };
  const deck = decisionDeck(store, ports);
  const view = () => deckRpc.deckRead.output.parse(deck.view()).session;
  async function ready(values = [card(), card()]) {
    await deck.start(scope);
    await deck.wake();
    await deck.wake();
    for (const [index, value] of values.entries()) await deck.publish('T' + (index + 1), value);
    await deck.wake();
  }
  const input = (fields, overrides = {}) => {
    const session = view();
    const row = session.rows.find(row => row.conversationId === session.current);
    return submission.parse({ sessionId: session.id, conversationId: row.conversationId,
      approvalRevision: row.approvalRevision, requestId: randomUUID(), selected: ['action'], ...fields, ...overrides });
  };
  return { deck, ready, view, input, threads, prompts };
}

test('chat questions and revisions stay on the card and explicit approval advances exactly once', async () => {
  const f = fixture();
  const { deck, ready, input, view, threads, prompts } = deckFixture(f);
  const capture = Promise.withResolvers();
  f.outcomes.waitAtCapture = capture.promise;
  await ready();
  const sendChat = async text => {
    const request = input({ kind: 'chat', text });
    deck.submit(request);
    deck.submit(request);
    await deck.wake();
    assert.equal(prompts.at(-1).thread, 'T1');
    assert.ok(prompts.at(-1).prompt.endsWith(text));
    return request;
  };
  const ask = await sendChat('Who needs the reply?');
  await assert.rejects(deck.respond('T2', { kind: 'answer', requestId: ask.requestId, text: 'Wrong email' }), /does not match/);
  await deck.respond('T1', { kind: 'answer', requestId: ask.requestId, text: 'Nia asked to confirm.' });
  threads.set('T1', false);
  await deck.wake();
  assert.equal(view().current, 'T1');
  assert.equal(view().rows[0].chat.text, 'Nia asked to confirm.');
  assert.equal(view().reviewed, 0);
  const old = input({ kind: 'checklist' });
  const revise = await sendChat('Use the approved loading entrance in the draft.');
  const revised = card({ action: { ...action, title: 'Confirm the approved loading entrance' }, draft });
  await deck.respond('T1', { kind: 'revise', requestId: revise.requestId, text: 'Updated the action and draft.', proposal: revised });
  threads.set('T1', false);
  await deck.wake();
  assert.notEqual(view().rows[0].approvalRevision, old.approvalRevision);
  assert.throws(() => deck.submit(old), /This card changed/);
  assert.deepEqual(f.operations, []);
  const approved = await sendChat('Approve the checked action and archive.');
  await deck.respond('T1', { kind: 'approve', requestId: approved.requestId, text: 'Approved.' });
  await assert.rejects(deck.respond('T1', { kind: 'approve', requestId: approved.requestId, text: 'Again.' }), /does not match/);
  assert.equal(view().current, 'T2');
  assert.equal(view().reviewed, 1);
  assert.throws(() => deck.submit({ ...approved, conversationId: 'T2' }), /different submission/);
  threads.set('T1', false);
  await deck.wake();
  await setImmediate();
  assert.equal(view().current, 'T2');
  capture.resolve();
  await deck.dispose();
  assert.ok(operationNames(f).filter(name => name === 'changeNoteAction').length <= 1);
});

test('mail changes restore the same email for preparation without replaying the accepted plan', async () => {
  const f = fixture();
  const { deck, ready, input, view, threads } = deckFixture(f);
  await ready();
  const decision = input({ kind: 'checklist' });
  f.messages.push({ ...f.original('Mnew'), text: 'The time moved to 10:30.' });
  deck.submit(decision);
  for (let i = 0; i < 10 && !threads.get('T1'); i++) {
    await deck.wake();
    await setImmediate();
  }
  assert.ok(threads.get('T1'), 'the original email thread prepared again');
  assert.equal(view().rows[0].mail.total, 2);
  assert.equal(view().reviewed, 0);
  assert.equal(f.operations.length, 0);
  await deck.publish('T1', card({ context: 'The new Fastmail reply moves the time to 10:30.' }));
  threads.set('T1', false);
  await deck.wake();
  deck.submit(decision);
  assert.equal(view().reviewed, 0);
  assert.notEqual(view().rows[0].approvalRevision, decision.approvalRevision);
  await deck.dispose();
});
