import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { After, AfterStep, Given, Then, When } from '@cucumber/cucumber';
import type { Conversation, ConversationOutcome, ConversationSource, ConversationState } from '../../application/correspondence.ts';
import { correspondenceSections, renderSection } from '../../core/correspondence.ts';
import { conversationId } from '../../core/correspondence-tools.ts';
import { bullet } from '../../domain/conversation-note.ts';
import { Installation } from '../support/installation.ts';
import { bodySection, type GtdWorld } from '../support/world.ts';

type ConversationWorld = GtdWorld & {
  installation?: Installation; refused?: string; repeat?: () => unknown; returned?: string[];
  linked?: { url: string; operationId: string }; edited?: string; added?: { state: string; status?: string };
  /** Each Project's conversations and baseline after the last step, by URL. */
  seen?: Map<string, { list: Set<string>; baseline: Set<string> }>;
  /** A note that comes to have an unresolved sync conflict just after the TODO audit reads it. */
  conflictAfterAudit?: string;
  /** The note as GTD last read it, before the edit the conflict came with. */
  beforeConflict?: string;
};
type Note = { properties: Record<string, unknown>; body: string };
const states = Object.keys(correspondenceSections) as ConversationState[];
const url = (title: string) => `https://app.fastmail.com/mail/Inbox/T-${title.toLowerCase().replaceAll(' ', '-')}`;
/** `active: Quote, Invoice; snoozed: Booking until 2027-01-10` as conversations, in order. */
const parse = (spec: string): Conversation[] => spec.split(';').filter(part => part.trim()).flatMap(part => {
  const [state, entries] = part.split(':').map(text => text.trim()) as [ConversationState, string];
  // `Old 1..40` is Old 1, Old 2, … Old 40.
  return entries.split(',').flatMap(entry => {
    const range = /^(.*) (\d+)\.\.(\d+)$/.exec(entry.trim());
    return range ? Array.from({ length: +range[3]! - +range[2]! + 1 }, (_, n) => `${range[1]} ${+range[2]! + n}`) : [entry];
  }).map(entry => {
    const [title, returnDate] = entry.trim().split(' until ');
    return { url: url(title!), title: title!, state, ...(returnDate && { returnDate }) };
  });
});
const describe = (list: { title: string; state: string; returnDate?: string }[]) => states.flatMap(state => {
  const rows = list.filter(row => row.state === state);
  return rows.length ? [`${state}: ${rows.map(row => row.title + (row.returnDate ? ' until ' + row.returnDate : '')).join(', ')}`] : [];
}).join('; ');
const store = (world: GtdWorld) => (world.conversationCatalog?.store ?? world.memoryConversations!.store);
const id = (world: GtdWorld, title: string) => world.byTitle(title).id;
const ref = (world: GtdWorld, title: string) => ({ source: 'vault', id: id(world, title) });
/** Replace a Project's conversations as they stand, without a change. */
function put(world: GtdWorld, title: string, conversations: Conversation[]) {
  const projectId = id(world, title);
  store(world).transaction(() => store(world).save(projectId, conversations, store(world).sync(projectId)!));
}
function record(world: ConversationWorld, run: () => ConversationOutcome | { state: string; reason?: string }) {
  const once = () => {
    const outcome = run();
    world.refused = outcome.state === 'blocked' ? outcome.reason : outcome.state;
    return outcome;
  };
  world.repeat = once;
  return once();
}
const request = (world: GtdWorld, title: string, conversation: string, requestId: string = randomUUID()) =>
  ({ requestId, projectId: id(world, title), url: url(conversation) });

// Changing conversations, through GTD's application and the actions the panel and the agent share.
Given('a GTD catalog with the Active Project {string}', function (this: GtdWorld, title: string) {
  this.open();
  this.create(title);
});
const importFrom = (world: GtdWorld, title: string, spec: string) => {
  const source: ConversationSource = { read: async () => ({ conversations: parse(spec), version: 'v1' }), listNotes: async () => null };
  return world.conversations.importAll([{ id: id(world, title), title, path: 'note.md' }], source, AbortSignal.timeout(5000), write => {
    if (world.conversationCatalog) world.conversationCatalog.importAll(write);
    else world.store.transaction(() => { write(); world.memoryConversations!.markImported(); });
  });
};
Given('GTD has imported its conversations {string}', async function (this: GtdWorld, spec: string) {
  assert.equal((await importFrom(this, this.store.transaction(() => this.store.list())[0]!.title, spec)).state, 'imported');
});
When('I add the conversation {string} to {string}', function (this: ConversationWorld, conversation: string, title: string) {
  this.added = record(this, () => this.conversations.add({ ...request(this, title, conversation, 'add'), title: conversation, state: 'active' })) as
    ConversationWorld['added'];
});
When('I repeat that request', function (this: ConversationWorld) { this.repeat?.(); });
When('I archive {string} in {string}', async function (this: ConversationWorld, conversation: string, title: string) {
  assert.equal(record(this, () => this.conversations.archive(request(this, title, conversation))).state, 'applied');
  if (this.vault) await this.catchUp();
});
When('I snooze {string} in {string} until {}', async function (this: ConversationWorld, conversation: string, title: string, date: string) {
  const outcome = await this.mail.change({ ...ref(this, title), conversationId: conversationId(url(conversation)), operationId: randomUUID() },
    { kind: 'snooze', returnDate: date }, AbortSignal.timeout(5000));
  this.refused = outcome.state === 'blocked' ? outcome.reason : outcome.state;
});
When('I unsnooze {string} in {string}', async function (this: ConversationWorld, conversation: string, title: string) {
  const outcome = await this.mail.change({ ...ref(this, title), conversationId: conversationId(url(conversation)), operationId: randomUUID() },
    { kind: 'unsnooze' }, AbortSignal.timeout(5000));
  assert.equal(outcome.state, 'unsnoozed');
});
Then('the conversations of {string} are {string}', function (this: GtdWorld, title: string, spec: string) {
  assert.equal(describe(this.conversations.view(id(this, title))!.conversations), describe(parse(spec)));
});
Then('the conversations of {string} wait for the import', function (this: GtdWorld, title: string) {
  assert.equal(this.conversations.view(id(this, title)), null);
});
Then('I am told it is already there, archived', function (this: ConversationWorld) {
  assert.deepEqual([this.added?.state, (this.added as { conversation?: Conversation }).conversation?.state], ['unchanged', 'archived']);
});
Then('the journal records the conversation changes {string}', function (this: GtdWorld, commands: string) {
  assert.deepEqual(this.conversationJournal().map(entry => entry.command).reverse(), commands.split(', '));
});
Then('the journal records no conversation change', function (this: GtdWorld) {
  assert.deepEqual(this.conversationJournal(), []);
});
When('I archive {string} in {string} twice with the same request', function (this: ConversationWorld, conversation: string, title: string) {
  const change = request(this, title, conversation);
  const first = this.conversations.archive(change);
  assert.equal(first.state, 'applied');
  assert.deepEqual(this.conversations.archive(change), first);
  this.ids.set('request', change.requestId);
});
When('I reuse that request to archive {string} in {string}', function (this: ConversationWorld, conversation: string, title: string) {
  record(this, () => this.conversations.archive(request(this, title, conversation, this.ids.get('request'))));
});
Then('the change is refused as {word}', function (this: ConversationWorld, reason: string) {
  assert.equal(this.refused, reason);
});
Given('{string} has {int} active, {int} snoozed and {int} archived conversations',
  function (this: GtdWorld, title: string, active: number, snoozed: number, archived: number) {
    const many = (count: number, state: ConversationState) => Array.from({ length: count }, (_, i) =>
      ({ url: url(`${state} ${i}`), title: `${state} ${i}`, state, ...(state === 'snoozed' && { returnDate: '2027-01-10' }) }));
    put(this, title, [...many(active, 'active'), ...many(snoozed, 'snoozed'), ...many(archived, 'archived')]);
  });
When('I add another conversation', function (this: ConversationWorld) {
  record(this, () => this.conversations.add({ ...request(this, 'Paint the fence', 'One more'), title: 'One more', state: 'active' }));
});
When('I archive the first active conversation', function (this: ConversationWorld) {
  record(this, () => this.conversations.archive(request(this, 'Paint the fence', 'active 0')));
});
When('I unsnooze the first archived conversation', function (this: ConversationWorld) {
  record(this, () => this.conversations.unsnooze(request(this, 'Paint the fence', 'archived 0')));
});
const mail = (report: string) => report === 'that it is unavailable' ? { status: 'unavailable' as const }
  : { status: 'ok' as const, unread: report.startsWith('no') ? 0 : Number.parseInt(report), sender: null, latestAt: null };
Given('the mailbox reports {} for {string}', function (this: ConversationWorld, report: string, conversation: string) {
  this.mailbox.set(url(conversation), mail(report));
  this.installation?.mailbox.set(url(conversation), mail(report));
});
Given('{string} has the snoozed conversations {string}', function (this: GtdWorld, title: string, entries: string) {
  put(this, title, [...this.conversations.view(id(this, title))!.conversations, ...parse('snoozed: ' + entries)]);
});
When('I refresh email for {string}', async function (this: ConversationWorld, title: string) {
  this.returned = (await this.mail.refresh(ref(this, title), AbortSignal.timeout(5000))).returned.map(row => row.title);
});
Given('it is 6:30 pm on 2026-12-09 in Vancouver, already 2026-12-10 in UTC', function (this: GtdWorld) {
  this.now = Date.parse('2026-12-10T01:30:00Z');
});
When('it is noon on {word}', function (this: GtdWorld, date: string) { this.now = Date.parse(date + 'T19:00:00Z'); });
Given('while the mailbox is asked about {string}, {string} is snoozed in {string} until {word}',
  function (this: ConversationWorld, asked: string, conversation: string, title: string, date: string) {
    const get = this.mailbox.get.bind(this.mailbox);
    this.mailbox.get = key => {
      if (key === url(asked)) this.conversations.snooze({ ...request(this, title, conversation), returnDate: date });
      return get(key);
    };
  });
Then('{string} returned to Active', function (this: ConversationWorld, titles: string) {
  assert.deepEqual(this.returned, titles.split(', '));
});
Then('nothing returned to Active', function (this: ConversationWorld) {
  assert.deepEqual(this.returned, []);
});

// The projection and the take-in, over a synthetic vault.
const notePath = (world: GtdWorld, title: string) => world.pathOf(title)!;
const entry = (world: GtdWorld, title: string) => world.vault!.entries.get(notePath(world, title)) as Note;
/** The note's body with its conversation sections showing these conversations, as GTD's projection writes them. */
const withConversations = (body: string, list: Conversation[]) => states.reduce((text, state) => {
  const section = bodySection(text, correspondenceSections[state]);
  const wanted = list.filter(row => row.state === state).map(({ title, url, returnDate }) => ({ title, url, ...(returnDate && { returnDate }) }));
  const rendered = renderSection(section.text, wanted, state === 'snoozed');
  return rendered === section.text ? text : section.put(rendered);
}, body);
const edit = (world: ConversationWorld, title: string, change: (body: string) => string) => {
  const note = entry(world, title);
  world.vault!.entries.set(notePath(world, title), { ...note, body: change(note.body) });
  world.edited = JSON.stringify(entry(world, title));
};
Given('its note has the conversations {string} and GTD has imported them', async function (this: GtdWorld, spec: string) {
  const title = 'Paint the fence';
  this.vault!.entries.set(notePath(this, title), { ...entry(this, title), body: withConversations(entry(this, title).body, parse(spec)) });
  assert.equal((await this.importConversations([{ id: id(this, title), title, path: notePath(this, title) }])).state, 'imported');
  this.vaultBefore = this.vault!.snapshot();
  this.ids.set('writes before import', String(this.vault!.writes));
});
Then('the note for {string} has the conversations {string} and is otherwise unchanged', function (this: GtdWorld, title: string, spec: string) {
  const before = new Map(JSON.parse(this.vaultBefore!)[0] as [string, Note][]).get(notePath(this, title))!;
  assert.deepEqual(entry(this, title), { properties: before.properties, body: withConversations(before.body, parse(spec)) });
});
Then('the note for {string} has the conversations {string}', function (this: GtdWorld, title: string, spec: string) {
  const { body } = entry(this, title);
  assert.equal(withConversations(body, parse(spec)), body);
});
Then('GTD shows nothing waiting for conversations', function (this: GtdWorld) {
  assert.deepEqual([this.conversationCatalog!.counts().awaitingObsidian, this.conversationCatalog!.failures()], [0, []]);
});
When('someone changes the conversations in the note for {string} to {string} in Obsidian', function (this: ConversationWorld, title: string, spec: string) {
  edit(this, title, body => withConversations(body, parse(spec)));
});
When('someone rewrites the conversation links in the note for {string} without angle brackets in Obsidian', function (this: ConversationWorld, title: string) {
  edit(this, title, body => body.replace(/\]\(<([^>]+)>\)/g, ']($1)'));
});
Then('the note for {string} keeps the rewritten line for {string}', function (this: GtdWorld, title: string, conversation: string) {
  assert.ok(entry(this, title).body.includes(`- [${conversation}](${url(conversation)})\n`), entry(this, title).body);
});
When('someone adds the line {string} to Active in the note for {string} in Obsidian', function (this: ConversationWorld, line: string, title: string) {
  edit(this, title, body => body.replace(/(## Active conversations\n\n(?:- .*\n)*)/, `$1${line}\n`));
});
When('someone adds a second Active conversations section in the note for {string} in Obsidian', function (this: ConversationWorld, title: string) {
  edit(this, title, body => body + '\n## Active conversations\n\n');
});
When('someone adds the line {string} to the Notes section in the note for {string} in Obsidian', function (this: ConversationWorld, line: string, title: string) {
  edit(this, title, body => body.replace('Keep the gate closed.\n', `Keep the gate closed.\n${line}\n`));
});
Given('Obsidian goes away after the next section save', function (this: GtdWorld) { this.vault!.failAfter = 1; });
When('someone fills Active with 40 conversations and snoozes one more in the note for {string} in Obsidian', function (this: ConversationWorld, title: string) {
  const many = Array.from({ length: 40 }, (_, n) => `Mail ${n}`).join(', ');
  edit(this, title, body => withConversations(body, parse(`active: ${many}; snoozed: Later until 2027-01-10`)));
});
When('GTD checks the Project notes the TODO audit read', async function (this: GtdWorld) {
  const notes = await Promise.all(this.store.transaction(() => this.store.list()).map(async project => {
    const path = this.pathOf(project.title);
    const note = path && await this.vault!.note(path);
    return note ? [{ id: project.id, path: path!, version: note.hash }] : [];
  }));
  const conflicted = (this as ConversationWorld).conflictAfterAudit;
  if (conflicted) this.vault!.conflicted.add(conflicted);
  (this as ConversationWorld).conflictAfterAudit = undefined;
  await this.conversations.refresh(notes.flat(), this.conversationSource, AbortSignal.timeout(5000));
});
Then('GTD shows that Obsidian is not yet updated for the conversations of {string} because {word}', function (this: GtdWorld, title: string, reason: string) {
  const projectId = id(this, title);
  assert.deepEqual([this.conversationCatalog!.failures(), this.conversationCatalog!.counts().awaitingObsidian], [[{ id: projectId, reason }], 1]);
  assert.deepEqual(this.conversations.view(projectId)!.notUpdated, { id: projectId, reason });
});
When('Obsidian has an unresolved sync conflict on the note for {string} just after the TODO audit reads it', function (this: ConversationWorld, title: string) {
  this.conflictAfterAudit = this.pathOf(title)!;
  this.beforeConflict = JSON.stringify(entry(this, title));
});
When('the sync conflict on the note for {string} is resolved in Obsidian, keeping the note as GTD last read it', function (this: ConversationWorld, title: string) {
  const path = this.pathOf(title)!;
  this.vault!.conflicted.delete(path);
  this.vault!.entries.set(path, JSON.parse(this.beforeConflict!));
});
When('the sync conflict on the note for {string} is resolved in Obsidian', function (this: ConversationWorld, title: string) {
  this.vault!.conflicted.delete(this.pathOf(title)!);
});
Then('GTD shows that the conversations of {string} wait because {word}', function (this: GtdWorld, title: string, reason: string) {
  const projectId = id(this, title);
  assert.deepEqual([this.conversationCatalog!.failures(), this.conversationCatalog!.counts().awaitingObsidian], [[{ id: projectId, reason }], 0]);
  assert.deepEqual(this.conversations.view(projectId)!.notUpdated, { id: projectId, reason });
});
Then('the projection does not write the conversations of {string}', async function (this: GtdWorld, title: string) {
  const [refuse, writes, body] = [this.vault!.refuseSections, this.vault!.writes, entry(this, title).body];
  this.vault!.refuseSections = false;
  const pass = await this.project();
  this.vault!.refuseSections = refuse;
  assert.deepEqual([pass.conversations, this.vault!.writes, entry(this, title).body], [0, writes, body]);
});
Then('the note for {string} is as edited in Obsidian', function (this: ConversationWorld, title: string) {
  assert.equal(JSON.stringify(entry(this, title)), this.edited);
});

// The installed plugin over a synthetic vault.
After(async function (this: ConversationWorld) {
  await this.installation?.host.harness.lifecycle.dispose();
  this.installation = undefined;
});
const projectRef = (title: string) => ({ source: 'vault', id: `Projects/${title}.md` });
const noteText = (spec: string) => states.map(state => {
  const rows = parse(spec).filter(row => row.state === state);
  return rows.length ? `## ${correspondenceSections[state]}\n\n${renderSection('', rows, state === 'snoozed')}\n\n` : '';
}).join('');
async function installed(world: ConversationWorld, title: string, spec: string, area?: string, clock?: () => number) {
  const installation = world.installation = new Installation({ clock });
  installation.folders.push('People');
  installation.notes.set('People/Alex Example.md', '# Alex\n');
  if (area) installation.notes.set(`Areas/${area}.md`, '## TODO\n\n');
  installation.project(`Projects/${title}.md`, `## TODO\n\n- [ ] Buy paint\n\n${noteText(spec)}## Relationships\n\n| Person | Role |\n| --- | --- |\n`,
    area ? { area: `Areas/${area}.md` } : {});
  for (const conversation of parse(spec)) installation.mailbox.set(conversation.url, mail('no unread messages'));
  await installation.imported();
}
Given('an installation whose Project {string} has the conversations {string}', async function (this: ConversationWorld, title: string, spec: string) {
  await installed(this, title, spec);
});
Given('an installation whose Project {string} in the Area {string} has the conversations {string}',
  async function (this: ConversationWorld, title: string, area: string, spec: string) { await installed(this, title, spec, area); });
Given('an installation at 6:30 pm on 2026-12-09 in Vancouver whose Project {string} has the conversations {string}',
  async function (this: ConversationWorld, title: string, spec: string) {
    await installed(this, title, spec, undefined, () => Date.parse('2026-12-10T01:30:00Z'));
  });
When('the panel snoozes {string} in {string} until {word}', async function (this: ConversationWorld, conversation: string, title: string, date: string) {
  const outcome = await this.installation!.host.harness.behavior.callRpc('changeCorrespondenceSnooze', { ...projectRef(title), url: url(conversation),
    change: { kind: 'snooze', returnDate: date }, operationId: randomUUID() }) as { state: string; reason?: string };
  this.refused = outcome.state === 'blocked' ? outcome.reason : outcome.state;
});
Then('the panel is told it is snoozed', function (this: ConversationWorld) { assert.equal(this.refused, 'snoozed'); });
Then('the panel is told the date is due', function (this: ConversationWorld) { assert.equal(this.refused, 'date_due'); });
When('an agent archives {string} in {string}', async function (this: ConversationWorld, conversation: string, title: string) {
  const outcome = await this.installation!.tool('gtd_archive_correspondence', { ...projectRef(title),
    conversationId: conversationId(url(conversation)), operationId: randomUUID() });
  assert.deepEqual(outcome, { state: 'archived' });
});
When('Inbox Zero links {string} to {string}', async function (this: ConversationWorld, conversation: string, title: string) {
  this.linked = { url: url(conversation), operationId: randomUUID() };
  this.installation!.mailbox.set(this.linked.url, mail('no unread messages'));
  const added = await this.installation!.rpcCall('addCorrespondence', { ...projectRef(title), ...this.linked, title: conversation }) as { state: string };
  assert.equal(added.state, 'added', JSON.stringify(added));
});
Then('the panel, the agent and Inbox Zero show {string} for {string}', async function (this: ConversationWorld, spec: string, title: string) {
  const panel = await this.installation!.host.harness.behavior.callRpc('readCorrespondence', projectRef(title)) as Record<string, { links: Conversation[] }>;
  assert.deepEqual(await this.installation!.rpcCall('readCorrespondence', projectRef(title)), panel);
  // Pages and tools show Archived newest first; the spec names each list in GTD's order.
  const inOrder = <T extends { state: string }>(rows: T[]) => [...rows.filter(row => row.state !== 'archived'),
    ...rows.filter(row => row.state === 'archived').reverse()];
  assert.equal(describe(inOrder(states.flatMap(state => panel[state]!.links.map(link => ({ ...link, state }))))), describe(parse(spec)));
  const listed: { title: string; state: string }[] = [];
  for (let page: { conversations: { title: string; status: string }[]; version: string; nextOffset: number | null } | undefined;
    !page || page.nextOffset !== null;) {
    page = await this.installation!.tool('gtd_list_correspondence', { ...projectRef(title), ...(page && { offset: page.nextOffset, version: page.version }) });
    listed.push(...page!.conversations.map(row => ({ ...row, state: row.status })));
  }
  assert.equal(describe(inOrder(listed)), describe(parse(spec)));
});
Then('Inbox Zero\'s check of that link finds it linked', async function (this: ConversationWorld) {
  assert.equal(await this.installation!.rpcCall('inspectReviewCorrespondence', { ...projectRef('Paint the fence'), ...this.linked }), 'linked');
});
When('someone archives {string} in the note for {string} in Obsidian', function (this: ConversationWorld, conversation: string, title: string) {
  const notes = this.installation!.notes, path = `Projects/${title}.md`;
  const remaining = parse('active: Quote, Invoice').filter(row => row.title !== conversation).map(row => row.title).join(', ');
  notes.set(path, notes.get(path)!.replace(/## Active conversations[\s\S]*?(?=## Relationships)/,
    noteText(`active: ${remaining}; archived: ${conversation}`)));
  this.edited = notes.get(path);
});
When('the scheduled pass has read every Project note', async function (this: ConversationWorld) {
  (this as ConversationWorld & { before?: unknown }).before = { writes: this.installation!.writes.length };
  await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
});
Then('the log shows the conversation check with the time of the audit step', function (this: ConversationWorld) {
  const logs = this.installation!.host.harness.inspection.logEntries.map(entry => JSON.stringify(entry));
  assert.ok(logs.some(line => /GTD conversation_refresh notes=1 audit_ms=\d+ taken_in=1 /.test(line)), logs.join('\n'));
});
When('an agent adds the Action {string} to {string}', async function (this: ConversationWorld, action: string, title: string) {
  const added = await this.installation!.tool('gtd_add_action', { ...projectRef(title), kind: 'project', text: action });
  assert.ok(!added.isError, JSON.stringify(added));
});
When('an agent gives {string} the role {string} on {string}', async function (this: ConversationWorld, name: string, role: string, title: string) {
  const { people } = await this.installation!.tool('gtd_list_people', {}) as { people: { id: string; name: string }[] };
  const outcome = await this.installation!.tool('gtd_update_relationships', { ...projectRef(title), kind: 'project', requestId: randomUUID(),
    changes: [{ operation: 'set', person: people.find(row => row.name === name)!.id, role }] });
  assert.equal(outcome.outcome, 'applied', JSON.stringify(outcome));
});
Then('the note for {string} has the Action {string}, the role {string} and the conversations as edited',
  function (this: ConversationWorld, title: string, action: string, role: string) {
    const note = this.installation!.notes.get(`Projects/${title}.md`)!;
    assert.ok(note.includes(`- [ ] ${action}\n`), 'Action missing');
    assert.ok(note.includes(`| [[People/Alex Example]] | ${role} |`), 'Role missing');
    assert.ok(note.includes(noteText('active: Invoice; archived: Quote')), 'Conversations changed');
  });
Then('catalog status shows the conversations of one Project not updated because {word}', async function (this: ConversationWorld, reason: string) {
  const { conversations } = await this.installation!.cli('catalog', 'status');
  assert.deepEqual([conversations.awaitingObsidian, conversations.notUpdated.map((row: { reason: string }) => row.reason)], [1, [reason]]);
});
Then('the Area {string} marks {string} {word}', async function (this: ConversationWorld, area: string, _title: string, marker: string) {
  const rows = await this.installation!.host.harness.behavior.callRpc('readAreaMailStatus',
    { source: 'vault', areaId: `Areas/${area}.md`, status: 'all' }) as { state: string }[];
  assert.deepEqual(rows.map(row => row.state), [marker]);
});

// The first start after the conversations release.
const upgradeNotes: Record<string, string> = {
  'Paint the fence': 'active: Quote, Invoice; archived: Estimate; snoozed: Booking until 2027-01-10',
  'Fix the gate': 'archived: Hinges', 'Plant bulbs': '',
};
const served = async (world: ConversationWorld) => Object.fromEntries(await Promise.all(Object.keys(upgradeNotes).map(async title => {
  const read = await world.installation!.rpcCall('readCorrespondence', projectRef(title)) as Record<string, { links: Conversation[] }>;
  return [title, describe(states.flatMap(state => read[state]!.links.map(link => ({ ...link, state }))))];
})));
Given('an installation whose Project notes have saved conversations in every state', function (this: ConversationWorld) {
  const installation = this.installation = new Installation();
  for (const [title, spec] of Object.entries(upgradeNotes)) installation.project(`Projects/${title}.md`, `## TODO\n\n${noteText(spec)}`);
  (this as ConversationWorld & { before?: unknown }).before = { writes: 0 };
});
Then('every Project\'s conversations are served from GTD in their order, with their return dates', async function (this: ConversationWorld) {
  assert.deepEqual(await served(this), upgradeNotes);
});
Then('no conversation import runs and the conversations are the same', async function (this: ConversationWorld) {
  const imports = this.installation!.host.harness.inspection.logEntries.filter(entry => JSON.stringify(entry).includes('conversation_import'));
  assert.equal(imports.length, 0);
  assert.deepEqual(await served(this), upgradeNotes);
});
Given('the note of {string} {}', function (this: ConversationWorld, title: string, problem: string) {
  const notes = this.installation!.notes, path = `Projects/${title}.md`, note = notes.get(path)!;
  notes.set(path, problem.startsWith('has a line') ? note.replace('## Archived conversations', 'Call the painter\n\n## Archived conversations')
    : problem.startsWith('has two') ? note + '\n## Active conversations\n\n' : note + '\n## Correspondence\n\n- [Old](<https://app.fastmail.com/mail/Inbox/T-old>)\n');
});
Then('the conversation import waits with the category {word}, and the panel and the agent say so', async function (this: ConversationWorld, category: string) {
  const { conversations } = await this.installation!.cli('catalog', 'status');
  assert.deepEqual([conversations.state, conversations.reason, conversations.problems.map((row: { reason: string }) => row.reason)],
    ['waiting', 'correspondence', [category]]);
  assert.deepEqual(await this.installation!.rpcCall('readCorrespondence', projectRef('Fix the gate')),
    { waiting: { stage: 'correspondence', reason: 'correspondence', categories: [category] } });
  assert.equal((await this.installation!.tool('gtd_list_correspondence', projectRef('Fix the gate'))).code, 'not_read');
});
When('the Project page refreshes email for {string}', async function (this: ConversationWorld, title: string) {
  const result = await this.installation!.host.harness.behavior.callRpc('refreshCorrespondence', projectRef(title)) as { returned: { title: string }[] };
  this.returned = result.returned.map(row => row.title);
});

// The note shows the newest archived conversations; GTD keeps them all.
/** The conversation URLs in each of the note's three sections, however they are written. */
const noteUrls = (world: GtdWorld, path: string | undefined) => {
  const note = path && world.vault!.entries.get(path) as Note | undefined;
  return new Set(note ? states.flatMap(state => bodySection(note.body, correspondenceSections[state]).text
    .match(/https:\/\/app\.fastmail\.com\/mail\/Inbox\/T-[^\s)>]*/g) ?? []) : []);
};
/**
 * After every step over a vault: GTD lists each conversation once, and a conversation leaves GTD only because a line the
 * baseline showed is no longer in the note. GTD has no command that removes a conversation.
 */
AfterStep({ tags: '@vault' }, function (this: ConversationWorld) {
  if (!this.vault || !this.conversationCatalog?.imported()) return;
  const conversations = this.conversationCatalog.store, now = new Map<string, { list: Set<string>; baseline: Set<string> }>();
  for (const project of this.store.transaction(() => this.store.list())) {
    const [list, sync] = conversations.transaction(() => [conversations.list(project.id).map(row => row.url), conversations.sync(project.id)] as const);
    assert.equal(new Set(list).size, list.length, 'GTD lists a conversation twice');
    const before = this.seen?.get(project.id), note = noteUrls(this, this.pathOf(project.title));
    for (const gone of [...before?.list ?? []].filter(url => !list.includes(url)))
      assert.ok(before!.baseline.has(gone) && !note.has(gone), `A conversation left GTD that the note did not drop: ${gone}`);
    now.set(project.id, { list: new Set(list), baseline: new Set(sync?.baseline.map(row => row.url)) });
  }
  this.seen = now;
});
Given('{string} also has the archived conversations {string}, and the projection has written them',
  async function (this: GtdWorld, title: string, spec: string) {
    const projectId = id(this, title), conversations = store(this);
    conversations.transaction(() => {
      const sync = conversations.sync(projectId)!;
      conversations.save(projectId, [...conversations.list(projectId), ...parse('archived: ' + spec)],
        { ...sync, revision: sync.revision + 1, pending: true });
    });
    await this.settle();
    this.vaultBefore = this.vault!.snapshot();
  });
Given('{string} also has {int} archived conversations with titles of {int} characters, and the projection has written them',
  async function (this: GtdWorld, title: string, count: number, length: number) {
    const titles = Array.from({ length: count }, (_, n) => `Long ${n + 1} ${'x'.repeat(length)}`);
    const projectId = id(this, title), conversations = store(this);
    conversations.transaction(() => {
      const sync = conversations.sync(projectId)!;
      conversations.save(projectId, [...conversations.list(projectId), ...titles.map(title => ({ url: url(title), title, state: 'archived' as const }))],
        { ...sync, revision: sync.revision + 1, pending: true });
    });
    await this.settle();
  });
Then('the note for {string} shows only the newest archived conversations that fit in 15,000 characters, fewer than 40',
  function (this: GtdWorld, title: string) {
    const archived = this.conversations.view(id(this, title))!.conversations.filter(row => row.state === 'archived');
    const text = bodySection(entry(this, title).body, correspondenceSections.archived).text.trim();
    const shown = text.split('\n'), older = archived[archived.length - shown.length - 1]!;
    assert.ok(shown.length < 40 && text.length <= 15_000 && text.length + bullet(older).length + 1 > 15_000, `${shown.length} lines, ${text.length} characters`);
    assert.equal(text, archived.slice(-shown.length).map(row => bullet(row)).join('\n'));
  });
Then('GTD holds all {int} archived conversations of {string}', function (this: GtdWorld, count: number, title: string) {
  assert.equal(this.conversations.view(id(this, title))!.conversations.filter(row => row.state === 'archived').length, count);
});
When('I add the archived conversation {string} to {string}', function (this: ConversationWorld, conversation: string, title: string) {
  assert.equal(record(this, () => this.conversations.add({ ...request(this, title, conversation), title: conversation, state: 'archived' })).state, 'applied');
});
When('an agent adds {int} archived conversations to {string}', async function (this: ConversationWorld, count: number, title: string) {
  for (let n = 1; n <= count; n++) {
    const conversation = `Old ${n}`;
    this.installation!.mailbox.set(url(conversation), mail('no unread messages'));
    const added = await this.installation!.tool('gtd_add_correspondence', { ...projectRef(title), url: url(conversation), title: conversation,
      status: 'archived', operationId: randomUUID() });
    assert.equal(added.state, 'added', JSON.stringify(added));
  }
});
Then('the panel, Inbox Zero and the agent list all {int} archived conversations of {string}, newest first',
  async function (this: ConversationWorld, count: number, title: string) {
    const newest = Array.from({ length: count }, (_, n) => `Old ${count - n}`);
    const panel = await this.installation!.host.harness.behavior.callRpc('readCorrespondence', projectRef(title)) as Record<string, { links: Conversation[] }>;
    assert.deepEqual(panel.archived!.links.map(link => link.title), newest);
    assert.deepEqual(await this.installation!.rpcCall('readCorrespondence', projectRef(title)), panel);
    const listed: string[] = [];
    for (let page: { conversations: { title: string }[]; version: string; nextOffset: number | null } | undefined; !page || page.nextOffset !== null;) {
      page = await this.installation!.tool('gtd_list_correspondence', { ...projectRef(title), status: 'archived',
        ...(page && { offset: page.nextOffset, version: page.version }) });
      listed.push(...page!.conversations.map(row => row.title));
    }
    assert.deepEqual(listed, newest);
  });
Then('Inbox Zero\'s check of {string} in {string} finds it linked', async function (this: ConversationWorld, conversation: string, title: string) {
  assert.equal(await this.installation!.rpcCall('inspectReviewCorrespondence', { ...projectRef(title), url: url(conversation) }), 'linked');
});
Then('the note for {string} shows the archived conversations {string}', function (this: ConversationWorld, title: string, spec: string) {
  const text = this.installation!.notes.get(`Projects/${title}.md`)!;
  const section = /## Archived conversations\n\n([\s\S]*?)(?:\n\n|\n?$)/.exec(text)?.[1] ?? '';
  assert.equal(section, renderSection('', parse('archived: ' + spec), false));
});
When('an agent adds the conversation {string} to {string}', async function (this: ConversationWorld, conversation: string, title: string) {
  this.installation!.mailbox.set(url(conversation), mail('no unread messages'));
  this.added = await this.installation!.tool('gtd_add_correspondence', { ...projectRef(title), url: url(conversation), title: conversation,
    operationId: randomUUID() });
});
Then('the agent is told {string}', function (this: ConversationWorld, words: string) {
  assert.ok((this.added as unknown as { nextAction: string }).nextAction.startsWith(words), JSON.stringify(this.added));
});
Then('the note for {string} lists no conversation twice', function (this: GtdWorld, title: string) {
  const urls = states.flatMap(state => bodySection(entry(this, title).body, correspondenceSections[state]).text
    .match(/https:\/\/app\.fastmail\.com\/mail\/Inbox\/T-[^\s)>]*/g) ?? []);
  assert.equal(new Set(urls).size, urls.length);
});
