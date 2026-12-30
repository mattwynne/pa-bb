// Every answer the Mail front doors give, through the registered RPC method or tool, on synthetic data: success, each
// refusal, the exact words, the shape and the log lines.
//
// The mail plugins (Fastmail, Google Workspace, MsgVault) are stand-ins that record each call GTD makes, with the output
// schema and signal it hands over. Nothing is masked but generated IDs and versions.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { aborted, doors, limitClock, source, type Doors } from './doors.ts';
import { sqliteConversationStore } from '../adapters/conversation-sqlite.ts';

type Schema = { safeParse(value: unknown): { success: boolean } };
type Call = { pluginId: string; method: string; input: any; outputSchema: Schema; signal: AbortSignal };
const hash = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Noon in Vancouver on 10 December 2026: today is 2026-12-10. */
const noon = Date.parse('2026-12-10T19:00:00Z');
/** The installations' clock: noon, unless a test moves it. */
let now = noon;
const fm = (slug: string) => `https://app.fastmail.com/mail/Inbox/T-${slug}?u=1234abcd`;
const gm = (slug: string) => `https://mail.google.com/mail/u/0/#inbox/${slug}`;
const web = 'https://example.com/thread/1';
/** The conversation ID GTD gives a saved URL: its SHA-256. */
const id = (url: string) => createHash('sha256').update(url).digest('hex');
const ok = (unread = 0, threadKey?: string) => ({ status: 'ok', unread, sender: null, latestAt: null, ...(threadKey && { threadKey }) });

/** The mail plugins: each answers from its map and records the call. `hold` keeps every call waiting until released. */
class MailHost {
  calls: Call[] = [];
  status = new Map<string, unknown>();
  archive: (call: Call) => unknown = () => ({ status: 'unconfigured' });
  private held?: Promise<void>;
  private releaseHeld?: () => void;
  hold() { this.held = new Promise(resolve => { this.releaseHeld = resolve; }); }
  release() { const release = this.releaseHeld; this.held = undefined; release?.(); }
  /** The mail calls GTD made, as plugin and method and the conversation or query. */
  made() { return this.calls.map(({ pluginId, method, input }) => [pluginId, method, input.url ?? input.query ?? input.id]); }
  rpc = async (call: Call) => {
    if (!['fastmail', 'google-workspace', 'msgvault'].includes(call.pluginId)) return undefined;
    this.calls.push(call);
    if (this.held) await this.held;
    // As BB's callRpc does, an aborted call rejects.
    if (call.signal?.aborted) throw new DOMException('This operation was aborted', 'AbortError');
    const answer = call.pluginId === 'msgvault' ? this.archive(call) : this.status.get(call.input.url) ?? { status: 'not_found' };
    if (answer instanceof Error) throw answer;
    return answer;
  };
}

const quote = fm('quote'), invoice = gm('invoice'), older = fm('older'), old = fm('old'), booking = fm('booking'), survey = fm('survey');
const fenceNote = '## TODO\n\n## Active conversations\n\n' + `- [Quote](<${quote}>)\n- [Invoice](<${invoice}>)\n- [Web](<${web}>)\n\n` +
  '## Archived conversations\n\n' + `- [Older order](<${older}>)\n- [Old order](<${old}>)\n\n` +
  '## Snoozed conversations\n\n' + `- [Booking](<${booking}> "2027-02-01")\n- [Survey](<${survey}> "2027-01-15")\n`;
/** 38 active and 2 snoozed, and 1 archived. */
const full = Array.from({ length: 38 }, (_, n) => fm('full-' + n));
const fullNote = '## TODO\n\n## Active conversations\n\n' + full.map((url, n) => `- [Full ${n}](<${url}>)\n`).join('') +
  '\n## Archived conversations\n\n' + `- [Full archived](<${fm('full-archived')}>)\n\n` +
  '## Snoozed conversations\n\n' + `- [Full snoozed 1](<${fm('full-s1')}> "2027-03-01")\n- [Full snoozed 2](<${fm('full-s2')}> "2027-03-02")\n`;

const due = fm('due'), later = gm('later');
/** Two snoozed: one due yesterday, one later whose mail no provider confirms. */
const shedNote = '## TODO\n\n## Snoozed conversations\n\n' + `- [Due](<${due}> "2026-12-09")\n- [Later](<${later}> "2027-06-01")\n`;
/** An installation with the Projects Fence and Full (in Home), Gate (no Area, no conversations) and Shed (no Area), and their mail. */
async function mailDoors(t: TestContext, imported = true) {
  const mail = new MailHost();
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    i.project('Projects/Fence.md', fenceNote, { area: 'Areas/Home.md' });
    i.project('Projects/Gate.md', '## TODO\n\n');
    i.project('Projects/Full.md', fullNote, { area: 'Areas/Home.md' });
    i.project('Projects/Shed.md', shedNote);
  }, { rpc: mail.rpc as never, clock: () => now }, imported);
  t.after(() => d.dispose());
  for (const [url, status] of [[quote, ok()], [invoice, ok(2)], [booking, ok(1)], [survey, ok()], [old, ok()]] as const) mail.status.set(url, status);
  if (!imported) return { d, mail, fence: 'project-fence', gate: 'project-gate', fullId: 'project-full', shed: 'project-shed', home: 'area-home' };
  const projects = (await d.tool('gtd_list_projects', { status: 'all' })).projects as { id: string; title: string }[];
  const byTitle = (title: string) => projects.find(project => project.title === title)!.id;
  const home = (await d.tool('gtd_list_areas', {})).areas.find((area: { title: string }) => area.title === 'Home').id as string;
  d.logs();
  mail.calls.length = 0;
  return { d, mail, fence: byTitle('Fence'), gate: byTitle('Gate'), fullId: byTitle('Full'), shed: byTitle('Shed'), home };
}

test('Topic evidence uses an indexed local snapshot across every filing state', async t => {
  const { d, mail, fence, gate, fullId } = await mailDoors(t);
  const db = d.installation.host.bb.storage.database();
  const prepare = db.prepare.bind(db);
  const add = prepare(`INSERT INTO gtd_project_conversations (project_id, url, title, state, position) VALUES (?, ?, ?, ?, 0)`);
  const keys = [quote, older, booking, fm('shared'), fm('shared') + '.alt#part.one', fm('shared') + '#part'];
  const messageUrl = keys[3]!.replace('?', '.M_later?');
  const alternateAccount = messageUrl.replace('1234abcd', '5678abcd');
  // Old-format writes use the existing columns, including after an upgrade
  // creates the expression index. Reopening the store also indexes existing rows.
  db.exec('DROP INDEX IF EXISTS gtd_fastmail_conversation_key');
  add.run(fullId, alternateAccount, 'Private title sentinel', 'active');
  add.run(gate, messageUrl, 'Fictional original', 'archived');
  sqliteConversationStore(db);
  add.run(gate, messageUrl.replace('M_later', 'M_other'), 'Another copy of the Conversation', 'active');
  add.run(fullId, messageUrl + '.alt#part.one', 'Another account and exact fragment', 'active');
  add.run('unlisted-project', messageUrl, 'Orphaned filing', 'active');
  let plan: string[] = [];
  let fail = false;
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('SELECT DISTINCT') && sql.includes('json_each')) {
      plan = prepare('EXPLAIN QUERY PLAN ' + sql).all(JSON.stringify(keys), 3201)
        .map(row => (row as { detail: string }).detail);
      if (fail) throw new Error('Private token sentinel');
    }
    return prepare(sql);
  });

  const response = await d.plugin('readTopicEvidence', { keys });
  assert.equal(response.source, source);
  assert.deepEqual(response.filings.map(([key, project]: number[]) => [key, response.projects[project!].id]).sort(),
    [[0, fence], [1, fence], [2, fence], [3, gate], [4, fullId]]);
  assert.ok(plan.some(line => /SEARCH.*USING INDEX gtd_fastmail_conversation_key/.test(line)), plan.join('\n'));
  assert.ok(!JSON.stringify(response).includes('sentinel'));
  assert.deepEqual(mail.made(), []);
  assert.match((await d.plugin('readTopicEvidence', { keys }, { pluginId: 'other-plugin' })).thrown, /Only Inbox Zero/);
  assert.match((await d.plugin('readTopicEvidence', { keys: Array(3201).fill(quote) })).thrown, /input/i);

  fail = true;
  assert.deepEqual(await d.plugin('readTopicEvidence', { keys }), { thrown: 'GTD source unavailable.' });
  assert.deepEqual(d.logs(), ['warn GTD read_topic_evidence outcome=failed reason=unknown']);
});

test('Topic evidence waits for import and older catalogue reads retain their contract', async t => {
  const { d, mail } = await mailDoors(t, false);
  assert.equal((await d.plugin('readTopicEvidence', { keys: [quote] })).waiting.stage, 'projects');
  await d.installation.imported();
  const db = d.installation.host.bb.storage.database();
  db.prepare('DELETE FROM gtd_project_conversations_catalog').run();
  const checking = await d.plugin('readTopicEvidence', { keys: [quote] });
  assert.equal(checking.filings, null);
  assert.ok(checking.projects.length);
  const inventory = await d.rpc('browseInventory', { includeAreas: true });
  assert.deepEqual(Object.keys(inventory).sort(), ['areas', 'projects']);
  assert.deepEqual(mail.made(), []);
});
/** A log line with its generated correlation ID and its elapsed time named, after checking their form. */
const line = (text: string) => text.replace(/correlation_id=(\S+)/, (_, value) => { assert.match(value, uuid); return 'correlation_id=ID'; })
  .replace(/elapsed_ms=\d+/, 'elapsed_ms=N');
/** Calls a door and returns its answer with the log lines it wrote. */
/**
 * The log lines written since the last call, without a projection that completed with nothing failed. The projection
 * runs on its own turns, woken by whichever call comes next, so where that line lands depends on timing; no test here is
 * about it. A projection held or failed is still a line the test sees.
 */
const mailLogs = (d: Doors) => d.logs().filter(text => !/^info GTD projection outcome=complete .* failed=0$/.test(text));
const answer = async (d: Doors, call: Promise<any>) => ({ answer: await call, logs: mailLogs(d).map(line) });
const quiet = (value: unknown) => ({ answer: value, logs: [] });

const fenceLists = {
  active: { links: [{ title: 'Quote', url: quote }, { title: 'Invoice', url: invoice }, { title: 'Web', url: web }] },
  // Archived newest first; snoozed by the date each returns.
  archived: { links: [{ title: 'Old order', url: old }, { title: 'Older order', url: older }] },
  snoozed: { links: [{ title: 'Survey', url: survey, returnDate: '2027-01-15' }, { title: 'Booking', url: booking, returnDate: '2027-02-01' }] },
};
const waiting = { waiting: { stage: 'projects', reason: 'not_started', categories: [] } };
const invalidSource = { thrown: 'GTD invalid source.' };
const importWaiting = { thrown: 'GTD import waiting.' };
const refusals = {
  notListed: 'List the project correspondence again and select the saved conversation ID.',
  unknown: 'Check the project reference with gtd_list_projects.',
  snoozed: 'Unsnooze this conversation before archiving it.',
  conflict: 'Nothing changed: this operationId was used for a different change. Use a fresh operationId.',
  notRead: 'GTD has not finished importing the conversations from Obsidian. Try again shortly; bb gtd catalog status shows why.',
};

test('readCorrespondence answers the lists in GTD\'s order, the same to the panel and to Inbox Zero', async t => {
  const { d, fence, gate, mail } = await mailDoors(t);
  const P = { source, id: fence };
  assert.deepEqual(await answer(d, d.rpc('readCorrespondence', P)), quiet(fenceLists));
  assert.deepEqual(await answer(d, d.plugin('readCorrespondence', P)), quiet(fenceLists));
  // By the note's path, and a Project with none.
  assert.deepEqual(await answer(d, d.rpc('readCorrespondence', { source, id: 'Projects/Fence.md' })), quiet(fenceLists));
  assert.deepEqual(await answer(d, d.rpc('readCorrespondence', { source, id: gate })),
    quiet({ active: { links: [] }, archived: { links: [] }, snoozed: { links: [] } }));
  // A Project GTD does not have, and another source.
  assert.deepEqual(await answer(d, d.rpc('readCorrespondence', { source, id: 'project-nope' })), quiet(invalidSource));
  assert.deepEqual(await answer(d, d.plugin('readCorrespondence', { source: 'other', id: fence })), quiet(invalidSource));
  // A cancelled read still answers: it reads GTD only.
  assert.deepEqual(await answer(d, d.rpc('readCorrespondence', P, aborted())), quiet(fenceLists));
  assert.deepEqual(mail.calls, []);
});

test('readCorrespondence and the list tool say why Obsidian does not show the conversations', async t => {
  const { d, fence } = await mailDoors(t);
  const P = { source, id: fence };
  // Someone makes the Active section unreadable in Obsidian; the audit holds the list.
  d.installation.notes.set('Projects/Fence.md', d.installation.notes.get('Projects/Fence.md')!
    .replace('- [Quote]', '1. [Quote]'));
  await d.installation.host.harness.behavior.runSchedule('production-action-delivery');
  d.logs();
  assert.deepEqual(await answer(d, d.rpc('readCorrespondence', P)),
    quiet({ ...fenceLists, notUpdated: { id: fence, reason: 'conversations_invalid' } }));
  const listed = await answer(d, d.tool('gtd_list_correspondence', P));
  assert.equal(listed.answer.notUpdated, 'conversations_invalid');
  assert.deepEqual(listed.logs, []);
});

test('before the import, each door answers that GTD waits', async t => {
  const { d, mail } = await mailDoors(t, false);
  const P = { source, id: 'Projects/Fence.md' };
  const url = { ...P, url: quote };
  const results = {
    readCorrespondence: await answer(d, d.rpc('readCorrespondence', P)),
    readCorrespondenceInboxZero: await answer(d, d.plugin('readCorrespondence', P)),
    refreshCorrespondence: await answer(d, d.rpc('refreshCorrespondence', P)),
    changeCorrespondenceSnooze: await answer(d, d.rpc('changeCorrespondenceSnooze', { ...url, operationId: randomUUID(), change: { kind: 'unsnooze' } })),
    addCorrespondence: await answer(d, d.plugin('addCorrespondence', { ...url, title: 'Quote', operationId: '8b0c7a52-2f8f-4b8e-9d42-6f1e3a2b1c01' })),
    gtd_list_correspondence: await answer(d, d.tool('gtd_list_correspondence', P)),
    gtd_open_correspondence: await answer(d, d.tool('gtd_open_correspondence', { ...P, conversationId: id(quote) })),
    gtd_archive_correspondence: await answer(d, d.tool('gtd_archive_correspondence', { ...P, conversationId: id(quote), operationId: randomUUID() })),
    gtd_add_correspondence: await answer(d, d.tool('gtd_add_correspondence', { ...url, title: 'Quote', operationId: '8b0c7a52-2f8f-4b8e-9d42-6f1e3a2b1c02' })),
    gtd_snooze_correspondence: await answer(d, d.tool('gtd_snooze_correspondence', { ...P, conversationId: id(quote), operationId: randomUUID(), returnDate: '2027-01-20' })),
    gtd_unsnooze_correspondence: await answer(d, d.tool('gtd_unsnooze_correspondence', { ...P, conversationId: id(quote), operationId: randomUUID() })),
    gtd_refresh_correspondence: await answer(d, d.tool('gtd_refresh_correspondence', P)),
    readAreaMailStatus: await answer(d, d.rpc('readAreaMailStatus', { source, areaId: null, status: 'all' })),
  };
  const notRead = { isError: true, answer: { code: 'not_read', nextAction: refusals.notRead } };
  const waitingHint = 'GTD has not yet imported your Projects and Areas from Obsidian and changed nothing in the vault. It tries again shortly and at the next start. Run bb gtd catalog status for the details.';
  assert.deepEqual(results, {
    readCorrespondence: quiet(waiting), readCorrespondenceInboxZero: quiet(waiting),
    refreshCorrespondence: quiet(importWaiting),
    changeCorrespondenceSnooze: quiet({ state: 'blocked', reason: 'import_waiting' }),
    addCorrespondence: quiet({ state: 'not_saved', operationId: '8b0c7a52-2f8f-4b8e-9d42-6f1e3a2b1c01', nextAction: refusals.notRead,
      failure: { stage: 'project_read', code: 'source_unavailable' } }),
    gtd_list_correspondence: quiet(notRead), gtd_open_correspondence: quiet(notRead), gtd_archive_correspondence: quiet(notRead),
    gtd_add_correspondence: quiet({ isError: true, answer: { state: 'not_saved', operationId: '8b0c7a52-2f8f-4b8e-9d42-6f1e3a2b1c02',
      nextAction: refusals.notRead, failure: { stage: 'project_read', code: 'source_unavailable' } } }),
    gtd_snooze_correspondence: quiet({ isError: true, answer: { state: 'blocked', reason: 'import_waiting' } }),
    gtd_unsnooze_correspondence: quiet({ isError: true, answer: { state: 'blocked', reason: 'import_waiting' } }),
    gtd_refresh_correspondence: quiet({ isError: true, answer: { code: 'import_waiting', nextAction: waitingHint } }),
    readAreaMailStatus: { answer: { thrown: 'GTD import waiting (not started).' },
      logs: ['warn GTD browse_inventory outcome=failed scope=projects_and_areas elapsed_ms=N correlation_id=ID reason=import_waiting'] },
  });
  assert.deepEqual(mail.calls, []);
});

test('the list tool pages GTD\'s conversations, filters them and refuses a page of an older version', async t => {
  const { d, fence, fullId, mail } = await mailDoors(t);
  const row = (title: string, url: string, status: string, provider: string | null, returnDate?: string) =>
    ({ title, ...(returnDate && { returnDate }), status, conversationId: id(url), provider });
  const fenceRows = [row('Quote', quote, 'active', 'fastmail'), row('Invoice', invoice, 'active', 'gmail'), row('Web', web, 'active', null),
    row('Old order', old, 'archived', 'fastmail'), row('Older order', older, 'archived', 'fastmail'),
    row('Survey', survey, 'snoozed', 'fastmail', '2027-01-15'), row('Booking', booking, 'snoozed', 'fastmail', '2027-02-01')];
  const list = async (input: object) => {
    const result = await answer(d, d.tool('gtd_list_correspondence', input));
    if (result.answer.version) { assert.match(result.answer.version, hash); result.answer.version = 'version'; }
    return result;
  };
  const P = { source, id: fence };
  assert.deepEqual(await list(P), quiet({ conversations: fenceRows, version: 'version', nextOffset: null }));
  assert.deepEqual(await list({ ...P, status: 'all' }), quiet({ conversations: fenceRows, version: 'version', nextOffset: null }));
  assert.deepEqual(await list({ ...P, status: 'archived' }), quiet({ conversations: fenceRows.slice(3, 5), version: 'version', nextOffset: null }));
  assert.deepEqual(await list({ ...P, status: 'snoozed' }), quiet({ conversations: fenceRows.slice(5), version: 'version', nextOffset: null }));
  // Ten at a time: follow nextOffset with the version.
  const F = { source, id: fullId };
  const first = await d.tool('gtd_list_correspondence', F);
  assert.deepEqual([first.conversations.length, first.nextOffset], [10, 10]);
  assert.deepEqual(first.conversations[0], row('Full 0', full[0]!, 'active', 'fastmail'));
  const last = await d.tool('gtd_list_correspondence', { ...F, offset: 40, version: first.version });
  assert.deepEqual(last, { conversations: [row('Full snoozed 2', fm('full-s2'), 'snoozed', 'fastmail', '2027-03-02')], version: first.version, nextOffset: null });
  const archived = await d.tool('gtd_list_correspondence', { ...F, status: 'archived', offset: 1, version: first.version });
  assert.deepEqual(archived, { conversations: [], version: first.version, nextOffset: null });
  // An offset without its version, and a page of a version that changed.
  const unpaired = await d.tool('gtd_list_correspondence', { ...F, offset: 10 });
  assert.deepEqual(unpaired, { thrown: 'tool "gtd_list_correspondence" arguments are invalid: (input): Pass offset and version together.' });
  assert.equal((await d.tool('gtd_archive_correspondence', { ...F, conversationId: id(full[0]!), operationId: randomUUID() })).state, 'archived');
  d.logs();
  assert.deepEqual(await answer(d, d.tool('gtd_list_correspondence', { ...F, offset: 10, version: first.version })),
    quiet({ isError: true, answer: { code: 'changed', nextAction: 'Start the list again. The correspondence changed.' } }));
  // A Project GTD does not have.
  const unknown = { isError: true, answer: { code: 'unknown', nextAction: refusals.unknown } };
  assert.deepEqual(await answer(d, d.tool('gtd_list_correspondence', { source, id: 'project-nope' })), quiet(unknown));
  assert.deepEqual(await answer(d, d.tool('gtd_list_correspondence', { source: 'other', id: fence })), quiet(unknown));
  assert.deepEqual(mail.calls, []);
});

test('the open tool answers a saved conversation\'s link, or why it cannot', async t => {
  const { d, fence, mail } = await mailDoors(t);
  const open = (input: object) => answer(d, d.tool('gtd_open_correspondence', { source, id: fence, ...input }));
  assert.deepEqual(await open({ conversationId: id(quote) }), quiet({ title: 'Quote', href: quote, provider: 'fastmail', status: 'active' }));
  assert.deepEqual(await open({ conversationId: id(invoice) }), quiet({ title: 'Invoice', href: invoice, provider: 'gmail', status: 'active' }));
  assert.deepEqual(await open({ conversationId: id(survey) }), quiet({ title: 'Survey', href: survey, provider: 'fastmail', status: 'snoozed' }));
  assert.deepEqual(await open({ conversationId: id(web) }),
    quiet({ isError: true, answer: { code: 'unsupported', nextAction: 'The saved link is not a Fastmail or Gmail conversation.' } }));
  const notListed = { isError: true, answer: { code: 'not_listed', nextAction: refusals.notListed } };
  assert.deepEqual(await open({ conversationId: id(fm('nope')) }), quiet(notListed));
  // A Project GTD does not have: not listed, where the list tool says unknown.
  assert.deepEqual(await open({ id: 'project-nope', conversationId: id(quote) }), quiet(notListed));
  assert.deepEqual(mail.calls, []);
});

test('addCorrespondence and the add tool answer each outcome, to the panel, to Inbox Zero and to an agent', async t => {
  const { d, fence, fullId, mail } = await mailDoors(t);
  const P = { source, id: fence };
  const op = () => randomUUID();
  const receipt = fm('receipt'), memo = gm('memo'), lost = fm('lost'), late = fm('late');
  mail.status.set(receipt, ok()).set(memo, ok(1)).set(late, ok());
  // Added, as active by default and as archived on request; each verified with its provider first.
  const first = op();
  assert.deepEqual(await answer(d, d.rpc('addCorrespondence', { ...P, url: receipt, title: '  Receipt for  paint ', operationId: first })),
    quiet({ state: 'added', operationId: first, status: 'active', conversationId: id(receipt) }));
  const second = op();
  assert.deepEqual(await answer(d, d.plugin('addCorrespondence', { ...P, url: memo, title: 'Memo', status: 'archived', operationId: second })),
    quiet({ state: 'added', operationId: second, status: 'archived', conversationId: id(memo) }));
  assert.deepEqual(mail.made(), [['fastmail', 'fastmailConversationStatus', receipt], ['google-workspace', 'gmailConversationStatus', memo]]);
  mail.calls.length = 0;
  // GTD keeps the title as a note reads it back.
  assert.deepEqual((await d.rpc('readCorrespondence', P)).active.links.at(-1), { title: 'Receipt for paint', url: receipt });
  // The same request again, its title as GTD keeps it, answers its first outcome. The same operation ID for anything else
  // (another link, title, status or Project) is a conflict, as for archive and snooze: nothing is added and no provider asked.
  assert.deepEqual(await d.rpc('addCorrespondence', { ...P, url: receipt, title: 'Receipt  for paint', operationId: first }),
    { state: 'added', operationId: first, status: 'active', conversationId: id(receipt) });
  const conflict = quiet({ state: 'not_saved', operationId: first, nextAction: refusals.conflict });
  for (const other of [{ url: late, title: 'Late' }, { url: receipt, title: 'Receipt' }, { url: receipt, title: 'Receipt for paint', status: 'archived' },
    { id: fullId, url: receipt, title: 'Receipt for paint' }])
    assert.deepEqual(await answer(d, d.plugin('addCorrespondence', { ...P, ...other, operationId: first })), conflict);
  assert.equal((await d.rpc('readCorrespondence', P)).active.links.some((link: { url: string }) => link.url === late), false);
  // A link the Project has, with its state, under a new operation ID.
  assert.deepEqual(await d.rpc('addCorrespondence', { ...P, url: survey, title: 'Survey', operationId: op() }),
    { state: 'already_linked', status: 'snoozed', conversationId: id(survey) });
  assert.deepEqual(mail.calls, []);
  // A version that is not the current one.
  const changed = op();
  assert.deepEqual(await d.rpc('addCorrespondence', { ...P, url: late, title: 'Late', operationId: changed, expectedHash: 'a'.repeat(64) }),
    { state: 'not_saved', operationId: changed, reason: 'changed', nextAction: 'Review the current correspondence before approving another write.' });
  const { version } = await d.tool('gtd_list_correspondence', P);
  const current = op();
  assert.deepEqual(await d.rpc('addCorrespondence', { ...P, url: late, title: 'Late', operationId: current, expectedHash: version }),
    { state: 'added', operationId: current, status: 'active', conversationId: id(late) });
  mail.calls.length = 0;
  // Not a mail link; a link its provider does not confirm, by each status.
  assert.deepEqual(await d.rpc('addCorrespondence', { ...P, url: web + '2', title: 'Web', operationId: op() }),
    { code: 'unsupported', nextAction: 'Supply a verified Fastmail or Gmail conversation URL.' });
  for (const status of ['not_found', 'unsupported', 'account_missing', 'account_mismatch', 'incomplete', 'unavailable']) {
    if (status !== 'not_found') mail.status.set(lost, { status });
    assert.deepEqual(await answer(d, d.plugin('addCorrespondence', { ...P, url: lost, title: 'Lost', operationId: op() })),
      quiet({ code: 'mail_unverified', mailStatus: status, nextAction: 'Check the link and the connected mailbox before adding it.' }));
  }
  mail.status.set(lost, new Error('PRIVATE_MAIL_SENTINEL'));
  assert.deepEqual(await answer(d, d.plugin('addCorrespondence', { ...P, url: lost, title: 'Lost', operationId: op() })),
    { answer: { code: 'mail_unverified', mailStatus: 'unavailable', nextAction: 'Check the link and the connected mailbox before adding it.' },
      logs: ['warn GTD correspondence_mail source_unavailable'] });
  // The full model can add beyond the 40 rows projected into Obsidian.
  const fullOp = op();
  mail.status.set(lost, ok());
  assert.deepEqual(await d.rpc('addCorrespondence', { source, id: fullId, url: lost, title: 'Lost', operationId: fullOp }),
    { state: 'added', operationId: fullOp, status: 'active', conversationId: id(lost) });
  // The same request answers again; asking for Archived under its operation ID is a conflict.
  assert.deepEqual(await d.rpc('addCorrespondence', { source, id: fullId, url: lost, title: 'Lost', operationId: fullOp }),
    { state: 'added', operationId: fullOp, status: 'active', conversationId: id(lost) });
  assert.deepEqual(await d.rpc('addCorrespondence', { source, id: fullId, url: lost, title: 'Lost', status: 'archived', operationId: fullOp }),
    { state: 'not_saved', operationId: fullOp, nextAction: refusals.conflict });
  const archivedOp = op();
  assert.deepEqual(await d.rpc('addCorrespondence', { source, id: fullId, url: lost, title: 'Lost', status: 'archived', operationId: archivedOp }),
    { state: 'already_linked', status: 'active', conversationId: id(lost) });
  // A Project GTD does not have.
  const unknownOp = op();
  assert.deepEqual(await answer(d, d.plugin('addCorrespondence', { source, id: 'project-nope', url: late, title: 'Late', operationId: unknownOp })),
    quiet({ state: 'not_saved', operationId: unknownOp, nextAction: refusals.unknown, failure: { stage: 'project_read', code: 'source_unavailable' } }));
  // A cancelled call: the provider is still asked, then the caller is told it was cancelled and nothing is saved.
  mail.calls.length = 0;
  const cancelled = fm('cancelled');
  mail.status.set(cancelled, ok());
  assert.deepEqual(await answer(d, d.rpc('addCorrespondence', { ...P, url: cancelled, title: 'Cancelled', operationId: op() }, aborted())),
    quiet({ thrown: 'This operation was aborted' }));
  assert.deepEqual(mail.made(), [['fastmail', 'fastmailConversationStatus', cancelled]]);
  assert.equal((await d.rpc('readCorrespondence', P)).active.links.some((link: { url: string }) => link.url === cancelled), false);
  d.logs();

  // The tool: the same outcomes, an error flag on each refusal, and a cancelled call's words.
  const tool = (input: object, signal?: AbortSignal) => answer(d, d.tool('gtd_add_correspondence', { ...P, ...input }, 'thr_caller', signal));
  const third = op(), toolUrl = fm('tool');
  mail.status.set(toolUrl, ok());
  assert.deepEqual(await tool({ url: toolUrl, title: 'Tool', operationId: third }),
    quiet({ state: 'added', operationId: third, status: 'active', conversationId: id(toolUrl) }));
  assert.deepEqual(await tool({ url: toolUrl, title: 'Tool', operationId: op() }),
    quiet({ state: 'already_linked', status: 'active', conversationId: id(toolUrl) }));
  assert.deepEqual(await tool({ url: fm('tool-other'), title: 'Tool', operationId: third }),
    quiet({ isError: true, answer: { state: 'not_saved', operationId: third, nextAction: refusals.conflict } }));
  assert.deepEqual(await tool({ url: web + '3', title: 'Web', operationId: op() }),
    quiet({ isError: true, answer: { code: 'unsupported', nextAction: 'Supply a verified Fastmail or Gmail conversation URL.' } }));
  assert.deepEqual(await tool({ url: fm('unknown'), title: 'Unknown', operationId: op() }),
    quiet({ isError: true, answer: { code: 'mail_unverified', mailStatus: 'not_found', nextAction: 'Check the link and the connected mailbox before adding it.' } }));
  assert.deepEqual(await tool({ id: fullId, url: fm('one-more'), title: 'One more', operationId: op() }), { answer: { isError: true,
    answer: { code: 'mail_unverified', mailStatus: 'not_found', nextAction: 'Check the link and the connected mailbox before adding it.' } }, logs: [] });
  mail.status.set(fm('one-more'), ok());
  const overLimit = op();
  assert.deepEqual(await tool({ id: fullId, url: fm('one-more'), title: 'One more', operationId: overLimit }),
    quiet({ state: 'added', operationId: overLimit, status: 'active', conversationId: id(fm('one-more')) }));
  const changedTool = op();
  assert.deepEqual(await tool({ url: fm('one-more'), title: 'One more', operationId: changedTool, expectedHash: 'b'.repeat(64) }),
    quiet({ isError: true, answer: { state: 'not_saved', operationId: changedTool, reason: 'changed',
      nextAction: 'Review the current correspondence before approving another write.' } }));
  assert.deepEqual(await tool({ url: fm('one-more'), title: 'One more', operationId: op() }, aborted()),
    quiet({ isError: true, answer: { code: 'cancelled', nextAction: 'The listing was cancelled. Start a new listing when ready.' } }));
});

test('changeCorrespondenceSnooze answers each change and each reason it is blocked', async t => {
  const { d, fence, fullId, mail } = await mailDoors(t);
  const P = { source, id: fence };
  const change = (url: string, edit: object, input: object = {}, signal?: AbortSignal) =>
    answer(d, d.rpc('changeCorrespondenceSnooze', { ...P, url, operationId: randomUUID(), change: edit, ...input }, signal));
  const snooze = (returnDate: string) => ({ kind: 'snooze', returnDate });
  const unsnooze = { kind: 'unsnooze' };
  const blocked = (reason: string) => quiet({ state: 'blocked', reason });
  // Snooze an active conversation with no unread mail; its provider is asked first.
  assert.deepEqual(await change(quote, snooze('2027-01-20')), quiet({ state: 'snoozed' }));
  assert.deepEqual(mail.made(), [['fastmail', 'fastmailConversationStatus', quote]]);
  // The same date again; another date; back to Active, twice; an archived one back to Active.
  assert.deepEqual(await change(quote, snooze('2027-01-20')), quiet({ state: 'unchanged' }));
  assert.deepEqual(await change(quote, snooze('2027-01-21')), quiet({ state: 'snoozed' }));
  assert.deepEqual(await change(quote, unsnooze), quiet({ state: 'unsnoozed' }));
  assert.deepEqual(await change(quote, unsnooze), quiet({ state: 'unchanged' }));
  assert.deepEqual(await change(old, unsnooze), quiet({ state: 'unsnoozed' }));
  mail.calls.length = 0;
  // Unsnoozing asks no provider.
  assert.deepEqual(await change(survey, unsnooze), quiet({ state: 'unsnoozed' }));
  assert.deepEqual(mail.calls, []);
  // Blocked: not saved here, archived, due today or earlier, not a mail link, unread mail, mail not confirmed.
  assert.deepEqual(await change(fm('nope'), snooze('2027-01-20')), blocked('not_listed'));
  assert.deepEqual(await change(fm('nope'), unsnooze), blocked('not_listed'));
  assert.deepEqual(await change(quote, unsnooze, { id: 'project-nope' }), blocked('not_listed'));
  assert.deepEqual(await change(older, snooze('2027-01-20')), blocked('archived'));
  assert.deepEqual(await change(quote, snooze('2026-12-10')), blocked('date_due'));
  assert.deepEqual(await change(quote, snooze('2026-01-01')), blocked('date_due'));
  assert.deepEqual(await change(web, snooze('2027-01-20')), blocked('mail_unavailable'));
  assert.deepEqual(await change(invoice, snooze('2027-01-20')), blocked('unread'));
  mail.status.set(quote, { status: 'incomplete' });
  assert.deepEqual(await change(quote, snooze('2027-01-20')), blocked('mail_unavailable'));
  mail.status.set(quote, new Error('PRIVATE_MAIL_SENTINEL'));
  assert.deepEqual(await change(quote, snooze('2027-01-20')),
    { answer: { state: 'blocked', reason: 'mail_unavailable' }, logs: ['warn GTD correspondence_mail source_unavailable'] });
  mail.status.set(quote, ok());
  // An operation ID used for another change.
  const operationId = randomUUID();
  assert.deepEqual(await change(quote, snooze('2027-01-22'), { operationId }), quiet({ state: 'snoozed' }));
  assert.deepEqual(await change(quote, snooze('2027-01-23'), { operationId }), blocked('conflict'));
  assert.deepEqual(await change(quote, snooze('2027-01-22'), { operationId }), quiet({ state: 'snoozed' }));
  // An archived conversation can return beyond the open note limit.
  const F = { id: fullId };
  assert.deepEqual(await change(fm('full-archived'), unsnooze, F), quiet({ state: 'unsnoozed' }));
  mail.status.set(full[0]!, ok());
  assert.deepEqual(await change(full[0]!, snooze('2027-04-01'), F), quiet({ state: 'snoozed' }));
  // A cancelled call: the provider is asked, then the caller is told, and nothing changes.
  mail.calls.length = 0;
  assert.deepEqual(await change(survey, snooze('2027-05-01'), {}, aborted()), quiet({ thrown: 'This operation was aborted' }));
  assert.deepEqual(mail.made(), [['fastmail', 'fastmailConversationStatus', survey]]);
  assert.deepEqual(await change(survey, unsnooze, {}, aborted()), quiet({ state: 'unchanged' }));
});

test('the snooze, unsnooze and archive tools answer the same outcomes, by conversation ID', async t => {
  const { d, fence, mail } = await mailDoors(t);
  const P = { source, id: fence };
  const snooze = (url: string, returnDate: string, input: object = {}, signal?: AbortSignal) => answer(d, d.tool('gtd_snooze_correspondence',
    { ...P, conversationId: id(url), operationId: randomUUID(), returnDate, ...input }, 'thr_caller', signal));
  const unsnooze = (url: string, input: object = {}) => answer(d, d.tool('gtd_unsnooze_correspondence',
    { ...P, conversationId: id(url), operationId: randomUUID(), ...input }));
  const archive = (url: string, input: object = {}) => answer(d, d.tool('gtd_archive_correspondence',
    { ...P, conversationId: id(url), operationId: randomUUID(), ...input }));
  const blocked = (reason: string) => quiet({ isError: true, answer: { state: 'blocked', reason } });
  const refused = (code: keyof typeof refusals, as: string = code) => quiet({ isError: true, answer: { code: as, nextAction: refusals[code] } });
  assert.deepEqual(await snooze(quote, '2027-01-20'), quiet({ state: 'snoozed' }));
  assert.deepEqual(await snooze(quote, '2027-01-20'), quiet({ state: 'unchanged' }));
  assert.deepEqual(await snooze(invoice, '2027-01-20'), blocked('unread'));
  assert.deepEqual(await snooze(old, '2027-01-20'), blocked('archived'));
  assert.deepEqual(await snooze(web, '2027-01-20'), blocked('mail_unavailable'));
  assert.deepEqual(await snooze(fm('nope'), '2027-01-20'), blocked('not_listed'));
  assert.deepEqual(await snooze(invoice, '2026-12-10'), blocked('date_due'));
  const operationId = randomUUID();
  assert.deepEqual(await unsnooze(quote, { operationId }), quiet({ state: 'unsnoozed' }));
  assert.deepEqual(await unsnooze(survey, { operationId }), blocked('conflict'));
  assert.deepEqual(await unsnooze(quote), quiet({ state: 'unchanged' }));
  assert.deepEqual(await unsnooze(fm('nope'), { id: 'project-nope' }), blocked('not_listed'));
  // A cancelled snooze: the read failure's words.
  assert.deepEqual(await snooze(quote, '2027-01-25', {}, aborted()),
    quiet({ isError: true, answer: { code: 'cancelled', nextAction: 'The listing was cancelled. Start a new listing when ready.' } }));
  mail.calls.length = 0;
  // Archive: from Active, again, a snoozed one, an archived one, one not saved, another Project, a reused operation ID.
  assert.deepEqual(await archive(quote), quiet({ state: 'archived' }));
  assert.deepEqual(await archive(quote), quiet({ state: 'already_archived' }));
  assert.deepEqual(await archive(older), quiet({ state: 'already_archived' }));
  assert.deepEqual(await archive(booking), refused('snoozed'));
  assert.deepEqual(await archive(fm('nope')), refused('notListed', 'not_listed'));
  assert.deepEqual(await archive(invoice, { id: 'project-nope' }), refused('notListed', 'not_listed'));
  const reused = randomUUID();
  assert.deepEqual(await archive(invoice, { operationId: reused }), quiet({ state: 'archived' }));
  assert.deepEqual(await archive(web, { operationId: reused }), refused('conflict'));
  assert.deepEqual(await archive(invoice, { operationId: reused }), quiet({ state: 'archived' }));
  // An archived one is shown newest first.
  assert.deepEqual((await d.rpc('readCorrespondence', P)).archived.links.map((link: { title: string }) => link.title),
    ['Invoice', 'Quote', 'Old order', 'Older order']);
  assert.deepEqual(mail.calls, []);
});

test('refreshCorrespondence and the refresh tool look up mail and return due and unread snoozed conversations', async t => {
  const { d, fence, shed, mail } = await mailDoors(t);
  const P = { source, id: fence }, S = { source, id: shed };
  mail.status.set(quote, ok(0, 'c'.repeat(64)));
  const made = () => mail.made().map(call => call.join(' ')).sort();
  // Unread mail returns Booking early; Survey stays. Web is not a mail link and is not looked up.
  assert.deepEqual(await answer(d, d.rpc('refreshCorrespondence', P)), quiet({
    correspondence: { ...fenceLists, active: { links: [...fenceLists.active.links, { title: 'Booking', url: booking }] },
      snoozed: { links: [fenceLists.snoozed.links[0]] } },
    mail: [{ url: quote, mail: ok(0, 'c'.repeat(64)) }, { url: invoice, mail: ok(2) }, { url: web, mail: { status: 'unsupported' } },
      { url: booking, mail: ok(1) }],
    returned: [{ title: 'Booking', url: booking, reason: 'unread' }],
    snoozedMailIncomplete: false,
  }));
  assert.deepEqual(made(), [`fastmail fastmailConversationStatus ${booking}`, `fastmail fastmailConversationStatus ${quote}`,
    `fastmail fastmailConversationStatus ${survey}`, `google-workspace gmailConversationStatus ${invoice}`]);
  mail.calls.length = 0;
  // Again: nothing more returns. A provider that fails is answered unavailable, with its diagnostic.
  mail.status.set(invoice, new Error('PRIVATE_MAIL_SENTINEL'));
  const again = await answer(d, d.rpc('refreshCorrespondence', P));
  assert.deepEqual([again.answer.returned, again.answer.mail[1], again.logs],
    [[], { url: invoice, mail: { status: 'unavailable' } }, ['warn GTD correspondence_mail source_unavailable']]);
  mail.status.set(invoice, ok(2));
  // Due by its date, whatever its mail says; a later one whose mail is not confirmed makes the snoozed mail incomplete.
  assert.deepEqual(await answer(d, d.rpc('refreshCorrespondence', S)), quiet({
    correspondence: { active: { links: [{ title: 'Due', url: due }] }, archived: { links: [] },
      snoozed: { links: [{ title: 'Later', url: later, returnDate: '2027-06-01' }] } },
    mail: [{ url: due, mail: { status: 'not_found' } }],
    returned: [{ title: 'Due', url: due, reason: 'date' }],
    snoozedMailIncomplete: true,
  }));
  // A Project GTD does not have; a cancelled call, before any lookup.
  assert.deepEqual(await answer(d, d.rpc('refreshCorrespondence', { source, id: 'project-nope' })), quiet(invalidSource));
  mail.calls.length = 0;
  assert.deepEqual(await answer(d, d.rpc('refreshCorrespondence', P, aborted())), quiet({ thrown: 'This operation was aborted' }));
  assert.deepEqual(mail.calls, []);

  // The tool: what returned, by conversation ID, and each active conversation's mail without its thread key.
  mail.status.set(survey, ok(3));
  assert.deepEqual(await answer(d, d.tool('gtd_refresh_correspondence', P)), quiet({
    returned: [{ title: 'Survey', reason: 'unread', conversationId: id(survey) }],
    snoozedMailIncomplete: false,
    active: [
      { conversationId: id(quote), status: 'ok', unread: 0, sender: null, latestAt: null },
      { conversationId: id(invoice), status: 'ok', unread: 2, sender: null, latestAt: null },
      { conversationId: id(web), status: 'unsupported' },
      { conversationId: id(booking), status: 'ok', unread: 1, sender: null, latestAt: null },
      { conversationId: id(survey), status: 'ok', unread: 3, sender: null, latestAt: null },
    ],
  }));
  assert.deepEqual(await answer(d, d.tool('gtd_refresh_correspondence', { source, id: 'project-nope' })), quiet({ isError: true, answer: {
    code: 'invalid_source', nextAction: 'The backend returned invalid inventory metadata. Check its integration and GTD plugin logs.' } }));
  assert.deepEqual(await answer(d, d.tool('gtd_refresh_correspondence', P, 'thr_caller', aborted())), quiet({ isError: true, answer: {
    code: 'cancelled', nextAction: 'The listing was cancelled. Start a new listing when ready.' } }));
});

test('findArchivedMail and verifyArchivedMail ask MsgVault and answer unavailable when it cannot', async t => {
  const { d, mail } = await mailDoors(t);
  const match = { account: 'a'.repeat(64), id: 7, email: 'person@example.com', subject: 'Paint', from: null, sentAt: null };
  const found = { status: 'ok', matches: [match], partial: false, hasMore: true };
  mail.archive = call => call.method === 'searchArchivedMail' ? found : { status: 'verified', url: quote, title: 'Paint' };
  const find = (signal?: AbortSignal) => answer(d, d.rpc('findArchivedMail', { query: '  paint  ' }, signal));
  const verify = (signal?: AbortSignal) => answer(d, d.rpc('verifyArchivedMail', { account: 'a'.repeat(64), id: 7 }, signal));
  assert.deepEqual(await find(), quiet(found));
  assert.deepEqual(await verify(), quiet({ status: 'verified', url: quote, title: 'Paint' }));
  // What GTD asks: the trimmed query and at most 15 matches; the selection as given.
  assert.deepEqual(mail.calls.map(({ pluginId, method, input }) => ({ pluginId, method, input })), [
    { pluginId: 'msgvault', method: 'searchArchivedMail', input: { query: 'paint', limit: 15 } },
    { pluginId: 'msgvault', method: 'resolveArchivedConversation', input: { account: 'a'.repeat(64), id: 7 } },
  ]);
  // MsgVault's own refusals pass through; a verified link that is not a mail conversation is unresolved.
  mail.archive = call => call.method === 'searchArchivedMail' ? { status: 'unconfigured' } : { status: 'ambiguous' };
  assert.deepEqual(await find(), quiet({ status: 'unconfigured' }));
  assert.deepEqual(await verify(), quiet({ status: 'ambiguous' }));
  for (const url of [web, 'https://mail.google.com/calendar/x', 'https://user:pw@app.fastmail.com/mail/Inbox/T-x']) {
    mail.archive = () => ({ status: 'verified', url, title: 'Paint' });
    assert.deepEqual(await verify(), quiet({ status: 'unresolved' }));
  }
  // MsgVault fails: unavailable, with one line that names no conversation.
  mail.archive = () => new Error('PRIVATE_ARCHIVE_SENTINEL');
  assert.deepEqual(await find(), { answer: { status: 'unavailable' }, logs: ['warn GTD correspondence_archive_search unavailable'] });
  assert.deepEqual(await verify(), { answer: { status: 'unavailable' }, logs: ['warn GTD correspondence_archive_verify unavailable'] });
  // The caller cancelled: unavailable, and no line.
  mail.archive = () => found;
  assert.deepEqual(await find(aborted()), quiet({ status: 'unavailable' }));
  assert.deepEqual(await verify(aborted()), quiet({ status: 'unavailable' }));
});

// The mail-status lookup is one instance that the Project and the Area doors share.
const barn = [1, 2, 3, 4].map(n => fm('barn-' + n));
/** Porch (active, in Home) with Quote; Attic (someday, in Home) with Invoice; Barn (active, no Area) with four. */
async function lookupDoors(t: TestContext) {
  const mail = new MailHost();
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    i.notes.set('Areas/Work.md', '## TODO\n\n');
    i.project('Projects/Porch.md', `## TODO\n\n## Active conversations\n\n- [Quote](<${quote}>)\n`, { area: 'Areas/Home.md' });
    i.project('Projects/Someday/Attic.md', `## TODO\n\n## Active conversations\n\n- [Invoice](<${invoice}>)\n`, { area: 'Areas/Home.md' });
    i.project('Projects/Barn.md', '## TODO\n\n## Active conversations\n\n' + barn.map((url, n) => `- [Barn ${n}](<${url}>)\n`).join(''));
  }, { rpc: mail.rpc as never, clock: () => now });
  t.after(() => d.dispose());
  for (const url of [quote, ...barn]) mail.status.set(url, ok());
  mail.status.set(invoice, ok(2));
  const projects = (await d.tool('gtd_list_projects', { status: 'all' })).projects as { id: string; title: string }[];
  const areas = (await d.tool('gtd_list_areas', {})).areas as { id: string; title: string }[];
  const byTitle = (list: { id: string; title: string }[], title: string) => list.find(row => row.title === title)!.id;
  d.logs();
  mail.calls.length = 0;
  return { d, mail, porch: byTitle(projects, 'Porch'), attic: byTitle(projects, 'Attic'), barnId: byTitle(projects, 'Barn'),
    home: byTitle(areas, 'Home'), work: byTitle(areas, 'Work') };
}
/** A test that holds a call ends with a failure, not a wait, if what it holds never comes. */
const held = { timeout: 30_000 };
/** Wait until the mail host has received `count` calls. */
async function calls(mail: MailHost, count: number) {
  for (let turn = 0; turn < 200 && mail.calls.length < count; turn++) await setImmediate();
  // A held call is released before a failure, so the test ends instead of waiting.
  if (mail.calls.length !== count) mail.release();
  assert.equal(mail.calls.length, count);
}

test('one lookup serves both doors: one call per conversation in flight, and at most four in flight', held, async t => {
  const { d, mail, porch, attic, barnId, home } = await lookupDoors(t);
  // The Project's refresh and the Area's mail at once ask the provider once for the conversation they share.
  mail.hold();
  const refresh = d.rpc('refreshCorrespondence', { source, id: porch });
  const area = d.rpc('readAreaMailStatus', { source, areaId: home, status: 'all' });
  const tool = d.tool('gtd_refresh_correspondence', { source, id: porch });
  await calls(mail, 2);
  mail.release();
  assert.deepEqual((await refresh).mail, [{ url: quote, mail: ok() }]);
  assert.equal((await tool).active[0].status, 'ok');
  assert.deepEqual(await area, [{ id: porch, state: 'clear' }, { id: attic, state: 'unread' }]);
  assert.deepEqual(mail.made(), [['fastmail', 'fastmailConversationStatus', quote], ['google-workspace', 'gmailConversationStatus', invoice]]);
  assert.deepEqual(mailLogs(d), []);
  mail.calls.length = 0;
  // Four in flight from the Project door: a fifth conversation, from either door, is answered unavailable without a call.
  mail.hold();
  const four = d.rpc('refreshCorrespondence', { source, id: barnId });
  await calls(mail, 4);
  const fifth = await answer(d, d.rpc('refreshCorrespondence', { source, id: porch }));
  assert.deepEqual(fifth.answer.mail, [{ url: quote, mail: { status: 'unavailable' } }]);
  assert.deepEqual(fifth.logs, []);
  const areaFifth = await answer(d, d.rpc('readAreaMailStatus', { source, areaId: home, status: 'active' }));
  assert.deepEqual(areaFifth, quiet([{ id: porch, state: 'incomplete' }]));
  // A lookup of one already in flight joins it.
  const joined = d.rpc('changeCorrespondenceSnooze', { source, id: barnId, url: barn[0], operationId: randomUUID(),
    change: { kind: 'snooze', returnDate: '2027-01-20' } });
  await setImmediate();
  assert.equal(mail.calls.length, 4);
  mail.release();
  assert.deepEqual(await joined, { state: 'snoozed' });
  // The refresh answers the mail of the conversations still active once it has its answers.
  assert.deepEqual((await four).mail, barn.slice(1).map(url => ({ url, mail: ok() })));
  assert.equal(mail.calls.length, 4);
  // Once they have answered, a lookup asks again.
  assert.deepEqual((await d.rpc('refreshCorrespondence', { source, id: porch })).mail, [{ url: quote, mail: ok() }]);
  assert.equal(mail.calls.length, 5);
});

test('each provider call carries the output schema, a 20-second timeout and no caller signal; MsgVault calls carry the caller\'s and a limit of their own', held, async t => {
  const { d, mail, porch } = await lookupDoors(t);
  const timeouts: number[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { timeouts.push(ms); return timeout(ms); });
  const caller = new AbortController();
  mail.hold();
  const refresh = d.rpc('refreshCorrespondence', { source, id: porch }, caller.signal);
  await calls(mail, 1);
  caller.abort();
  const [lookup] = mail.calls;
  assert.deepEqual(timeouts, [20_000]);
  // Not the caller's signal: the lookup goes on for other doors that share it.
  assert.equal(lookup!.signal.aborted, false);
  mail.release();
  assert.deepEqual(await refresh, { thrown: 'This operation was aborted' });
  const schema = lookup!.outputSchema;
  assert.equal(schema.safeParse(ok(3, 'd'.repeat(64))).success, true);
  assert.equal(schema.safeParse({ status: 'not_found' }).success, true);
  for (const invalid of [{ status: 'ok', unread: -1, sender: null, latestAt: null }, { status: 'ok', unread: 501, sender: null, latestAt: null },
    { status: 'ok', unread: 0, sender: null, latestAt: null, threadKey: 'x' }, { status: 'gone' }, { status: 'not_found', extra: 1 }])
    assert.equal(schema.safeParse(invalid).success, false, JSON.stringify(invalid));
  // MsgVault: the caller's signal, and the contract's output schemas.
  mail.calls.length = 0;
  mail.archive = call => call.method === 'searchArchivedMail' ? { status: 'unconfigured' } : { status: 'ambiguous' };
  await d.rpc('findArchivedMail', { query: 'paint' });
  await d.rpc('verifyArchivedMail', { account: 'a'.repeat(64), id: 7 });
  await d.rpc('findArchivedMail', { query: 'paint' }, aborted());
  await d.rpc('verifyArchivedMail', { account: 'a'.repeat(64), id: 7 }, aborted());
  assert.deepEqual(mail.calls.map(call => call.signal.aborted), [false, false, true, true]);
  // Each MsgVault call also has a limit of its own, just above MsgVault's own: 30 seconds for a search, 35 for a check.
  assert.deepEqual(timeouts, [20_000, 30_000, 35_000, 30_000, 35_000]);
  const [search, resolve] = mail.calls;
  assert.equal(search!.outputSchema.safeParse({ status: 'ok', matches: [{ account: 'a'.repeat(64), id: 1, email: 'x', subject: 'y', from: null, sentAt: null }],
    partial: false, hasMore: false }).success, true);
  assert.equal(search!.outputSchema.safeParse({ status: 'ok', matches: [] }).success, false);
  assert.equal(search!.outputSchema.safeParse({ status: 'unavailable' }).success, true);
  assert.equal(resolve!.outputSchema.safeParse({ status: 'verified', url: quote, title: 'Paint' }).success, true);
  assert.equal(resolve!.outputSchema.safeParse({ status: 'verified', url: quote }).success, false);
  assert.equal(resolve!.outputSchema.safeParse({ status: 'ambiguous' }).success, true);
});

test('readAreaMailStatus answers each Project\'s mail state by Area and status', async t => {
  const { d, mail, porch, attic, barnId, home, work } = await lookupDoors(t);
  const read = (input: object, signal?: AbortSignal) => answer(d, d.rpc('readAreaMailStatus', { source, areaId: home, status: 'all', ...input }, signal));
  mail.status.set(barn[3]!, ok(1));
  // In the inventory's order.
  assert.deepEqual(await read({}), quiet([{ id: porch, state: 'clear' }, { id: attic, state: 'unread' }]));
  assert.deepEqual(await read({ areaId: 'Areas/Home.md' }), quiet([{ id: porch, state: 'clear' }, { id: attic, state: 'unread' }]));
  assert.deepEqual(await read({ status: 'someday' }), quiet([{ id: attic, state: 'unread' }]));
  assert.deepEqual(await read({ status: 'deferred' }), quiet([]));
  assert.deepEqual(await read({ areaId: work }), quiet([]));
  // Projects with no Area.
  assert.deepEqual(await read({ areaId: null }), quiet([{ id: barnId, state: 'unread' }]));
  mail.status.set(barn[3]!, { status: 'incomplete' });
  assert.deepEqual(await read({ areaId: null }), quiet([{ id: barnId, state: 'incomplete' }]));
  // An Area GTD does not have, another source, a cancelled call.
  assert.deepEqual(await read({ areaId: 'area-nope' }), quiet(invalidSource));
  assert.deepEqual(await read({ source: 'other' }), quiet(invalidSource));
  mail.calls.length = 0;
  assert.deepEqual(await read({}, aborted()), quiet({ thrown: 'This operation was aborted' }));
  assert.deepEqual(mail.calls, []);
});

test('readAreaMailStatus shares a scan by its key, runs at most three, and checks the source again before answering', held, async t => {
  const { d, mail, porch, attic, barnId, home } = await lookupDoors(t);
  const timeouts: number[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { timeouts.push(ms); return timeout(ms); });
  const read = (input: object, signal?: AbortSignal) => d.rpc('readAreaMailStatus', { source, areaId: home, status: 'all', ...input }, signal);
  mail.hold();
  // Three scans with different keys; the same key again joins its scan, even for a caller who then cancels.
  const caller = new AbortController();
  const scans = [read({}), read({ status: 'active' }), read({ areaId: null })];
  const joined = read({}, caller.signal);
  // Quote and Invoice for Home; Quote again joins; two of Barn's four, then the lookup is full.
  await calls(mail, 4);
  caller.abort();
  // A fourth key while three run answers nothing, at once.
  assert.deepEqual(await answer(d, read({ status: 'someday' })), quiet([]));
  // One 25-second lifetime per scan; each lookup its own 20 seconds.
  assert.deepEqual(timeouts.filter(ms => ms === 25_000).length, 3);
  mail.release();
  const all = [{ id: porch, state: 'clear' }, { id: attic, state: 'unread' }];
  assert.deepEqual(await Promise.all(scans), [all, [{ id: porch, state: 'clear' }], [{ id: barnId, state: 'incomplete' }]]);
  assert.deepEqual(await joined, all);
  assert.deepEqual(mailLogs(d), []);
  // The settings change while a scan runs: it answers that the source is unavailable.
  mail.calls.length = 0;
  mail.hold();
  const changed = read({});
  await calls(mail, 2);
  await d.installation.host.harness.behavior.setSettings({ automaticReactivation: true });
  mail.release();
  assert.deepEqual(await answer(d, changed), quiet({ thrown: 'GTD source unavailable.' }));
});

test('after shutdown begins, each Mail door answers as it does today, and no mail lookup is made', held, async t => {
  const { d, mail, fence, home } = await mailDoors(t);
  const P = { source, id: fence };
  mail.archive = call => call.method === 'searchArchivedMail' ? { status: 'unconfigured' } : { status: 'ambiguous' };
  const receipt = fm('receipt');
  mail.status.set(receipt, ok());
  // Hold one write open, as a thread start does, then begin shutdown.
  let release!: () => void, reached!: () => void;
  const writing = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  d.threads.onSpawn = async () => { reached(); await writing; };
  const holding = d.rpc('newThread', { source, id: fence, requestId: randomUUID() });
  await arrived;
  d.threads.onSpawn = undefined;
  const disposing = d.dispose();
  await setImmediate();
  d.logs();
  mail.calls.length = 0;
  const answers: Record<string, unknown> = {};
  const call = async (name: string, value: Promise<unknown>) => {
    const result = await answer(d, value);
    answers[name] = result.logs.length ? result : result.answer;
  };
  await call('readCorrespondence', d.rpc('readCorrespondence', P));
  await call('readCorrespondence (Inbox Zero)', d.plugin('readCorrespondence', P));
  await call('refreshCorrespondence', d.rpc('refreshCorrespondence', P));
  await call('changeCorrespondenceSnooze', d.rpc('changeCorrespondenceSnooze', { ...P, url: quote, operationId: randomUUID(),
    change: { kind: 'snooze', returnDate: '2027-01-20' } }));
  await call('changeCorrespondenceSnooze (unsnooze)', d.rpc('changeCorrespondenceSnooze', { ...P, url: survey, operationId: randomUUID(),
    change: { kind: 'unsnooze' } }));
  await call('addCorrespondence', d.plugin('addCorrespondence', { ...P, url: receipt, title: 'Receipt', operationId: '8b0c7a52-2f8f-4b8e-9d42-6f1e3a2b1c03' }));
  await call('findArchivedMail', d.rpc('findArchivedMail', { query: 'paint' }));
  await call('verifyArchivedMail', d.rpc('verifyArchivedMail', { account: 'a'.repeat(64), id: 7 }));
  await call('readAreaMailStatus', d.rpc('readAreaMailStatus', { source, areaId: home, status: 'all' }));
  const tool = (name: string, input: object) => call(name, d.tool(name, { ...P, ...input }));
  await tool('gtd_list_correspondence', {});
  await tool('gtd_open_correspondence', { conversationId: id(quote) });
  await tool('gtd_refresh_correspondence', {});
  await tool('gtd_snooze_correspondence', { conversationId: id(quote), operationId: randomUUID(), returnDate: '2027-01-20' });
  await tool('gtd_add_correspondence', { url: receipt, title: 'Receipt', operationId: '8b0c7a52-2f8f-4b8e-9d42-6f1e3a2b1c04' });
  await tool('gtd_unsnooze_correspondence', { conversationId: id(survey), operationId: randomUUID() });
  await tool('gtd_archive_correspondence', { conversationId: id(invoice), operationId: randomUUID() });
  const made = mail.made();
  release();
  await holding;
  await disposing;
  const aborted = { thrown: 'This operation was aborted' };
  const { gtd_list_correspondence: listed, ...rest } = answers as Record<string, any>;
  assert.match(listed.version, hash);
  // Survey is back in Active: the unsnooze made during shutdown was saved.
  assert.deepEqual(listed.conversations.map((row: { title: string; status: string }) => `${row.title} ${row.status}`),
    ['Quote active', 'Invoice active', 'Web active', 'Survey active', 'Old order archived', 'Older order archived', 'Booking snoozed']);
  assert.deepEqual(rest, {
    // An RPC call made now carries an aborted signal: reads of GTD still answer, lookups and adds are cancelled.
    readCorrespondence: fenceLists, 'readCorrespondence (Inbox Zero)': fenceLists,
    refreshCorrespondence: aborted, changeCorrespondenceSnooze: aborted,
    // Changes that ask no provider are not refused: GTD saves them while it drains.
    'changeCorrespondenceSnooze (unsnooze)': { state: 'unsnoozed' },
    addCorrespondence: aborted,
    // MsgVault is not asked once GTD is shutting down, and no line is written.
    findArchivedMail: { status: 'unavailable' }, verifyArchivedMail: { status: 'unavailable' },
    readAreaMailStatus: aborted,
    // A tool call carries its own signal: every mail lookup is answered unavailable without a call.
    gtd_open_correspondence: { title: 'Quote', href: quote, provider: 'fastmail', status: 'active' },
    gtd_refresh_correspondence: { returned: [], snoozedMailIncomplete: true, active: [
      { conversationId: id(quote), status: 'unavailable' }, { conversationId: id(invoice), status: 'unavailable' },
      { conversationId: id(web), status: 'unsupported' }, { conversationId: id(survey), status: 'unavailable' }] },
    gtd_snooze_correspondence: { isError: true, answer: { state: 'blocked', reason: 'mail_unavailable' } },
    gtd_add_correspondence: { isError: true, answer: { code: 'mail_unverified', mailStatus: 'unavailable',
      nextAction: 'Check the link and the connected mailbox before adding it.' } },
    gtd_unsnooze_correspondence: { state: 'unchanged' },
    gtd_archive_correspondence: { state: 'archived' },
  });
  assert.deepEqual(made, []);
});

// Pins the review asked for. Each passes on the code before the move.
test('an add repeated with a stale version, a snooze whose date passes while its provider answers, and a refresh that a change overtakes', held, async t => {
  const { d, fence, mail } = await mailDoors(t);
  const P = { source, id: fence };
  // A repeated operation ID answers its first outcome before the version is checked.
  const receipt = fm('receipt');
  mail.status.set(receipt, ok());
  const operationId = randomUUID();
  const { version } = await d.tool('gtd_list_correspondence', P);
  const first = await d.rpc('addCorrespondence', { ...P, url: receipt, title: 'Receipt', expectedHash: version, operationId });
  assert.deepEqual(first, { state: 'added', operationId, status: 'active', conversationId: id(receipt) });
  assert.deepEqual(await d.plugin('addCorrespondence', { ...P, url: receipt, title: 'Receipt', expectedHash: version, operationId }), first);
  // The return date is checked again once the provider answers: midnight passed while it was asked.
  mail.calls.length = 0;
  mail.hold();
  const snooze = d.rpc('changeCorrespondenceSnooze', { ...P, url: quote, operationId: randomUUID(),
    change: { kind: 'snooze', returnDate: '2026-12-11' } });
  await calls(mail, 1);
  now = noon + 24 * 60 * 60_000;
  t.after(() => { now = noon; });
  mail.release();
  assert.deepEqual(await answer(d, snooze), quiet({ state: 'blocked', reason: 'date_due' }));
  now = noon;
  // Booking has unread mail, but is returned to Active by hand while the refresh waits: the refresh does not report it.
  mail.calls.length = 0;
  mail.hold();
  const refresh = d.rpc('refreshCorrespondence', P);
  await calls(mail, 4);
  assert.deepEqual(await d.tool('gtd_unsnooze_correspondence', { ...P, conversationId: id(booking), operationId: randomUUID() }), { state: 'unsnoozed' });
  mail.release();
  const refreshed = await answer(d, refresh);
  // The unsnooze's own projection line may land meanwhile; answer() sets it aside.
  assert.deepEqual([refreshed.answer.returned, refreshed.answer.correspondence.snoozed, refreshed.logs],
    [[], { links: [fenceLists.snoozed.links[0]] }, []]);
  assert.equal(refreshed.answer.correspondence.active.links.at(-1).title, 'Booking');
});

test('an Area mail read answers cancelled when shutdown begins or its 25 seconds pass while it waits for mail', held, async t => {
  const { d, mail, home } = await lookupDoors(t);
  const limits: AbortController[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 25_000) return timeout(ms);
    const limit = new AbortController();
    limits.push(limit);
    return limit.signal;
  });
  const read = (input: object = {}) => answer(d, d.rpc('readAreaMailStatus', { source, areaId: home, status: 'all', ...input }));
  // The 25 seconds pass while the provider is asked.
  mail.hold();
  const slow = read();
  await calls(mail, 2);
  limits[0]!.abort();
  mail.release();
  assert.deepEqual(await slow, quiet({ thrown: 'GTD cancelled.' }));
  // Shutdown begins while the provider is asked.
  mail.calls.length = 0;
  mail.hold();
  const closing = read({ status: 'active' });
  await calls(mail, 1);
  const disposing = d.dispose();
  await setImmediate();
  mail.release();
  assert.deepEqual((await closing).answer, { thrown: 'GTD cancelled.' });
  await disposing;
  assert.equal(limits.length, 2);
  assert.equal(limits[1]!.signal.aborted, false);
});

test('a MsgVault search whose 30 seconds pass, or a check whose 35 pass, answers that the archive is unavailable, with one line, and is not repeated', async t => {
  const { d, mail } = await mailDoors(t);
  const clock = limitClock(t, [30_000, 35_000]);
  mail.archive = () => ({ status: 'unconfigured' });
  // MsgVault never answers.
  mail.hold();
  t.after(() => mail.release());
  // The start-up copy may finish while MsgVault is awaited; only warnings are this call's.
  const warned = async (call: Promise<any>) => { const { answer: value, logs } = await answer(d, call); return { answer: value, logs: logs.filter(l => l.startsWith('warn')) }; };
  const search = warned(d.rpc('findArchivedMail', { query: 'paint' }));
  await calls(mail, 1);
  clock.run(30_000, 0);
  assert.deepEqual(await search, { answer: { status: 'unavailable' }, logs: ['warn GTD time_limit service=msgvault operation=searchArchivedMail'] });
  const verify = warned(d.rpc('verifyArchivedMail', { account: 'a'.repeat(64), id: 7 }));
  await calls(mail, 2);
  clock.run(35_000, 0);
  assert.deepEqual(await verify, { answer: { status: 'unavailable' }, logs: ['warn GTD time_limit service=msgvault operation=resolveArchivedConversation'] });
  // Each was asked once, within its own limit.
  assert.deepEqual(mail.made(), [['msgvault', 'searchArchivedMail', 'paint'], ['msgvault', 'resolveArchivedConversation', 7]]);
  assert.deepEqual(clock.set(), [30_000, 35_000]);
});

test('an unsnooze and an archive taken while GTD stops are in its database before they answer, and reach the note after the next start', async t => {
  const { d, fence } = await mailDoors(t);
  const P = { source, id: fence };
  const db = d.installation.host.bb.storage.database();
  const state = (url: string) => db.prepare('SELECT state FROM gtd_project_conversations WHERE project_id = ? AND url = ?').get(fence, url) as { state: string };
  const section = (heading: string) => d.installation.notes.get('Projects/Fence.md')!.split(`## ${heading}\n\n`)[1]!.split('\n## ')[0]!;
  // Hold one write open, as a thread start does, then begin to stop for a restart.
  let release!: () => void, reached!: () => void;
  const writing = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  d.threads.onSpawn = async () => { reached(); await writing; };
  const holding = d.rpc('newThread', { source, id: fence, requestId: randomUUID() });
  await arrived;
  d.threads.onSpawn = undefined;
  const restarting = d.installation.restart();
  await setImmediate();
  const before = d.installation.notes.get('Projects/Fence.md');
  // GTD is stopping: a write that needs admission is refused.
  assert.deepEqual(await d.tool('gtd_add_action', { kind: 'project', source, id: fence, text: 'Oil the hinge' }), { isError: true, answer: 'GTD is shutting down, so the action was not changed. Try again once GTD is running.' });
  assert.deepEqual(await d.tool('gtd_unsnooze_correspondence', { ...P, conversationId: id(survey), operationId: randomUUID() }), { state: 'unsnoozed' });
  assert.equal(state(survey).state, 'active');
  assert.deepEqual(await d.tool('gtd_archive_correspondence', { ...P, conversationId: id(invoice), operationId: randomUUID() }), { state: 'archived' });
  assert.equal(state(invoice).state, 'archived');
  // Each is in GTD's database when it answers; the note has neither yet.
  assert.equal(d.installation.notes.get('Projects/Fence.md'), before);
  release();
  await holding;
  await restarting;
  await d.installation.host.harness.behavior.runSchedule('production-action-delivery');
  await d.installation.projected();
  assert.ok(section('Active conversations').includes(`[Survey](<${survey}>)`));
  assert.ok(!section('Snoozed conversations').includes(survey));
  assert.ok(section('Archived conversations').includes(`[Invoice](<${invoice}>)`));
  assert.ok(!section('Active conversations').includes(invoice));
});
