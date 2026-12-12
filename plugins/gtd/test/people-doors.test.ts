// Every answer the People front doors give, through the registered RPC method or tool, on synthetic people: success,
// each refusal, the exact words, the shape and the log lines. resolvePeople is also a contract: Inbox Zero calls it
// during a review. The role doors (readRelationships, gtd_list_relationships, gtd_update_relationships) are People's too.
//
// A person's details leave GTD through Obsidian, the bio research, Gravatar, the image search and the public pages a
// note links. Each is a stand-in here that records the fields it receives, so a test can say exactly what left GTD.
// Nothing here can reach the network: the photo fetch, the public page reader and the research are always replaced,
// and every Obsidian call answers from the synthetic vault.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import crypto, { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { answer as standIn, sha } from '../features/support/obsidian-stand-in.ts';
import { panelHref, recordDestination } from '../app-routes.ts';
import { aborted, doors, limitClock, source, type Doors } from './doors.ts';

type Schema = { safeParse(value: unknown): { success: boolean } };
type Call = { pluginId: string; method: string; input: any; outputSchema: Schema; signal?: AbortSignal };
const hash = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const held = { timeout: 30_000 };

// Synthetic images: each type as the Obsidian plugin recognises it (signature and ending), one GTD does not accept, and one over the 1 MiB limit.
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEtgAAAAASUVORK5CYII=';
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]).toString('base64');
const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1').toString('base64');
const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x0c, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(4)]).toString('base64');
const bmp = Buffer.from('BM\x1e\x00\x00\x00\x00\x00', 'latin1').toString('base64');
const tooLarge = 'A'.repeat(4 * Math.ceil(1024 * 1024 / 3) + 4);

// Synthetic people. Avery has an organisation, an email, a bio, a photo and links; Jo has an empty note; Sam has no roles.
const avery = 'People/Avery Example.md', jo = 'People/Jo Example.md', sam = 'People/Sam Example.md';
const averyBio = 'Avery Example chairs the Example Garden Society.';
/** Avery's photo, saved as the Obsidian plugin saves one: named by its bytes, in a block it manages. */
const averyPhoto = `People/avatar-${sha(Buffer.from(png, 'base64'))}.png`;
const averyNote = '---\norganisation: Example Guild\nemail: avery@example.test\n---\n\n<!-- GTD person avatar -->\n' +
  `![Avatar](<./${averyPhoto.slice('People/'.length)}>)\n[Photo source](<https://example.org/avery>)\n\n` +
  `## Bio\n\n${averyBio}\n`;
/** The links Avery's note gives a command: one public page with a token, two refused, and a second public page. */
const averyLinks = ['https://example.org/profile/avery?session=synthetic', 'https://127.0.0.1/avery', 'http://example.org/plain',
  'https://example.net/avery'];
const table = (rows: string[]) => `## Relationships\n\n| Person | Role |\n| --- | --- |\n${rows.map(row => row + '\n').join('')}`;

/** Every call GTD makes outside itself for People, as each service receives it. */
class Outside {
  vault!: Doors['installation'];
  /** Obsidian's People calls: readPerson, the saves and, while `listings` is set, the People listing. */
  calls: Call[] = [];
  /** Whether each call's signal was already aborted when GTD made it. */
  abortedAtCall: boolean[] = [];
  listings = false;
  /** Photo fetches: the URL, headers and redirect rule. */
  fetched: { url: string; headers: Record<string, string>; redirect?: string }[] = [];
  /** Public pages and images read. */
  pages: { url: string; kind: string }[] = [];
  /** What the bio research was given. */
  seeds: unknown[] = [];
  /** The bio research's answer. */
  research: (seed: any) => Promise<unknown> = async () => ({ outcome: 'insufficient_evidence' });
  /** Gravatar's and the image search's answers. */
  gravatar: 'match' | 'none' | 'fail' = 'match';
  brave: 'results' | 'none' | 'fail' = 'results';
  /** A held call answers even if its signal was aborted while it waited, as an answer already on its way does. */
  answerAfterAbort = false;
  /** Runs as each Obsidian call arrives; an answer other than undefined replaces the vault's. */
  obsidian?: (call: Call) => unknown;
  /** Runs before each photo fetch, to change something while GTD waits for it. */
  beforeFetch?: () => Promise<void>;
  /** A photo fetch whose signal was aborted while it waited rejects, as fetch does. */
  fetchHonoursAbort = false;
  private held?: { method: string; until: Promise<void> };
  private releaseHeld?: () => void;
  /** Keeps each call of this Obsidian method waiting until released. */
  hold(method: string) { this.held = { method, until: new Promise(resolve => { this.releaseHeld = resolve; }) }; }
  release() { const release = this.releaseHeld; this.held = undefined; release?.(); }
  /** The Obsidian calls made, as method and input. */
  made() { return this.calls.map(({ method, input }) => [method, input]); }
  clear() { this.calls = []; this.abortedAtCall = []; this.fetched = []; this.pages = []; this.seeds = []; }
  rpc = async (call: Call) => {
    const people = ['readPerson', 'savePersonBio', 'savePersonAvatar'].includes(call.method) ||
      this.listings && call.method === 'vaultInventory' && JSON.stringify(call.input.folders) === '["People"]';
    if (call.pluginId !== 'obsidian' || !people) return undefined;
    this.calls.push(call);
    this.abortedAtCall.push(!!call.signal?.aborted);
    if (this.held?.method === call.method) await this.held.until;
    // As BB's callRpc does, an aborted call rejects.
    if (call.signal?.aborted && !this.answerAfterAbort) throw new DOMException('This operation was aborted', 'AbortError');
    const replaced = this.obsidian?.(call);
    if (replaced !== undefined) { if (replaced instanceof Error) throw replaced; return replaced; }
    const value: any = await standIn(this.vault, call.method, call.input);
    if (call.method === 'readPerson') {
      if (call.input.references && call.input.path === avery) value.references = averyLinks;
    }
    return value;
  };
  avatarFetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input.toString());
    await this.beforeFetch?.();
    if (this.fetchHonoursAbort) init?.signal?.throwIfAborted();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    this.fetched.push({ url: url.href, headers, redirect: init?.redirect });
    if (url.hostname === 'www.gravatar.com') {
      if (this.gravatar === 'fail') return new Response(null, { status: 503 });
      if (this.gravatar === 'none') return new Response(null, { status: 404 });
      return new Response(Buffer.from(jpeg, 'base64'), { headers: { 'Content-Type': 'image/jpeg' } });
    }
    if (url.hostname === 'api.search.brave.com') {
      if (this.brave === 'fail') return new Response(null, { status: 429 });
      const result = (n: number) => ({ title: 'Synthetic result ' + n, url: `https://example.com/result/${n}`,
        thumbnail: { src: `https://imgs.search.brave.com/synthetic/${n}` } });
      return Response.json({ results: this.brave === 'none' ? [] : [result(1), result(2)] });
    }
    if (url.hostname === 'imgs.search.brave.com') {
      if (url.pathname.endsWith('/2')) return new Response(null, { status: 500 });
      return new Response(Buffer.from(gif, 'base64'), { headers: { 'Content-Type': 'image/gif' } });
    }
    throw new Error('Unexpected fetch');
  };
  /** Runs as each public page or image read is sent, before it answers, to change something while GTD waits for it. */
  beforePublicRead?: () => Promise<void>;
  publicRead = async (url: URL, kind: 'html' | 'image') => {
    this.pages.push({ url: url.href, kind });
    await this.beforePublicRead?.();
    if (kind === 'image') return { url, type: 'image/png', bytes: Buffer.from(png, 'base64') };
    // Only the first linked page names the person and shows a portrait.
    const html = url.href === 'https://example.org/profile/avery'
      ? `<title>Avery Example | Board</title><script type="application/ld+json">${JSON.stringify({ '@type': 'Person', name: 'Avery Example', image: '/avery.png' })}</script>`
      : '<title>Somebody else</title>';
    return { url, type: 'text/html', bytes: Buffer.from(html) };
  };
  researchBio = async (seed: unknown) => { this.seeds.push(seed); return this.research(seed); };
}

type World = { d: Doors; out: Outside; id: (path: string) => string; home: string; work: string; fence: string; gate: string };
/**
 * An installation with Avery, Jo and Sam, the Areas Home (Avery chairs it) and Work, the Project Fence in Home (Jo
 * builds it) and Gate in no Area (Avery advises it). An image search key is set.
 */
async function people(t: TestContext, { imported = true, setup = () => {} }: { imported?: boolean; setup?: (i: Doors['installation']) => void } = {}): Promise<World> {
  const out = new Outside();
  const d = await doors(i => {
    out.vault = i;
    i.folders.push('People');
    i.notes.set(avery, averyNote);
    i.attachments.set(averyPhoto, Buffer.from(png, 'base64'));
    i.notes.set(jo, '');
    i.notes.set(sam, '');
    i.notes.set('Areas/Home.md', table(['| [[People/Avery Example]] | Chair |']) + '\n## TODO\n\n');
    i.notes.set('Areas/Work.md', '## TODO\n\n');
    i.project('Projects/Fence.md', table(['| [[People/Jo Example]] | Builder |']) + '\n## TODO\n\n', { area: 'Areas/Home.md' });
    i.project('Projects/Gate.md', table(['| [[People/Avery Example]] | Advisor |']) + '\n## TODO\n\n');
    setup(i);
  }, { rpc: out.rpc as never, settings: { braveImageKey: 'synthetic-key' },
    dependencies: { avatarFetch: out.avatarFetch as typeof fetch, publicRead: out.publicRead, researchBio: out.researchBio as never } }, imported);
  t.after(() => d.dispose());
  if (!imported) return { d, out, id: path => path, home: 'Areas/Home.md', work: 'Areas/Work.md', fence: 'Projects/Fence.md', gate: 'Projects/Gate.md' };
  const listed: { id: string; notePath: string }[] = [];
  for (let offset: number | null = 0; offset !== null;) {
    const page = await d.rpc('listPeople', { offset });
    listed.push(...page.people);
    offset = page.nextOffset;
  }
  const projects = (await d.tool('gtd_list_projects', { status: 'all' })).projects as { id: string; title: string }[];
  const areas = (await d.tool('gtd_list_areas', {})).areas as { id: string; title: string }[];
  d.logs();
  out.clear();
  return { d, out, id: path => listed.find(row => row.notePath === path)!.id,
    home: areas.find(area => area.title === 'Home')!.id, work: areas.find(area => area.title === 'Work')!.id,
    fence: projects.find(project => project.title === 'Fence')!.id, gate: projects.find(project => project.title === 'Gate')!.id };
}

/** A log line with its generated correlation ID and its elapsed time named, after checking their form. */
const line = (text: string) => text.replace(/correlation_id=(\S+)/, (_, value) => { assert.match(value, uuid); return 'correlation_id=ID'; })
  .replace(/elapsed_ms=\d+/, 'elapsed_ms=N');
/** Calls a door and returns its answer with the log lines it wrote. */
const answer = async (d: Doors, call: Promise<any>): Promise<{ answer: any; logs: string[] }> => ({ answer: await call, logs: d.logs().map(line) });
const quiet = (value: unknown) => ({ answer: value, logs: [] });
const logged = (value: unknown, ...logs: string[]) => ({ answer: value, logs });
/** A tool's whole answer: each part, text parsed when it is JSON, and whether it refused. */
async function toolParts(d: Doors, name: string, input: unknown, signal?: AbortSignal) {
  try {
    const result = await d.installation.host.harness.behavior.callAgentTool(name, input, { threadId: 'thr_caller', ...(signal && { signal }) });
    if (typeof result === 'string') return { text: result };
    const parts = result.content.map(part => {
      if (part.type !== 'text') return part;
      try { return JSON.parse(part.text); } catch { return part.text; }
    });
    return { ...(result.isError && { isError: true }), parts };
  } catch (error) { return { thrown: (error as Error).message }; }
}
const href = (id: string) => panelHref(recordDestination('people', source, id));
const noteHref = (path: string) => `obsidian://open?vault=Synthetic&file=${encodeURIComponent(path)}`;
const waiting = { waiting: { stage: 'projects', reason: 'not_started', categories: [] } };
const relationshipsError = 'Could not load related Areas and projects. Check the Obsidian vault and try again.';
/** The timeouts GTD sets while `run` runs. */
async function timeouts<T>(t: TestContext, run: () => Promise<T>) {
  const seen: number[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const mock = t.mock.method(AbortSignal, 'timeout', (ms: number) => { seen.push(ms); return timeout(ms); });
  try { return { value: await run(), timeouts: seen }; } finally { mock.mock.restore(); }
}
/** Each Obsidian call accepts any answer: GTD checks it after the call. */
const anyAnswer = (call: Call) => [{ x: 1 }, 'text', null].every(value => call.outputSchema.safeParse(value).success);

test('before the import, each People door answers that GTD waits, except the commands, which read the note', async t => {
  const { d, out } = await people(t, { imported: false });
  out.research = async () => ({ outcome: 'insufficient_evidence' });
  const P = { source, id: avery };
  const unknown = { source, id: 'person-0f0e0d0c-0b0a-4908-8706-050403020100' };
  const role = { kind: 'project', source, id: 'Projects/Fence.md' };
  const results = {
    readPerson: await answer(d, d.rpc('readPerson', P)),
    readPersonById: await answer(d, d.rpc('readPerson', unknown)),
    gtd_read_person: await answer(d, toolParts(d, 'gtd_read_person', P)),
    readPersonPortrait: await answer(d, d.rpc('readPersonPortrait', P)),
    listPeople: await answer(d, d.rpc('listPeople', {})),
    gtd_list_people: await answer(d, d.tool('gtd_list_people', {})),
    resolvePeople: await answer(d, d.rpc('resolvePeople', { links: ['People/Avery Example'] })),
    resolvePeopleInboxZero: await answer(d, d.plugin('resolvePeople', { links: ['People/Avery Example'] })),
    listPersonRelationships: await answer(d, d.rpc('listPersonRelationships', P)),
    gtd_list_person_relationships: await answer(d, d.tool('gtd_list_person_relationships', P)),
    draftPersonBioById: await answer(d, d.rpc('draftPersonBio', unknown)),
    draftPersonBio: await answer(d, d.rpc('draftPersonBio', P)),
    savePersonBio: await answer(d, d.rpc('savePersonBio', { ...P, draftId: randomUUID(), text: 'A synthetic bio.', operationId: randomUUID() })),
    lookupPersonAvatarById: await answer(d, d.rpc('lookupPersonAvatar', unknown)),
    savePersonAvatarCandidate: await answer(d, d.rpc('savePersonAvatar', { ...P, expectedHash: 'a'.repeat(64), operationId: '00000000-0000-4000-8000-000000000001',
      attachmentOperationId: '00000000-0000-4000-8000-000000000002', selection: { kind: 'candidate', candidateId: randomUUID() } })),
    gtd_save_person_avatar: await answer(d, d.tool('gtd_save_person_avatar', { ...unknown, expectedHash: 'a'.repeat(64), operationId: '00000000-0000-4000-8000-000000000003',
      attachmentOperationId: '00000000-0000-4000-8000-000000000004', selection: { kind: 'image', base64: png } })),
    gtd_draft_person_bio: await answer(d, d.tool('gtd_draft_person_bio', unknown)),
    gtd_lookup_person_avatar: await answer(d, d.tool('gtd_lookup_person_avatar', unknown)),
    readRelationships: await answer(d, d.rpc('readRelationships', role)),
    gtd_list_relationships: await answer(d, d.tool('gtd_list_relationships', role)),
    gtd_update_relationships: await answer(d, d.tool('gtd_update_relationships', { ...role, requestId: randomUUID(), changes: [{ person: avery, operation: 'set', role: 'Lead' }] })),
  };
  const ids = (n: number) => ({ operationId: `00000000-0000-4000-8000-00000000000${n}`, attachmentOperationId: `00000000-0000-4000-8000-00000000000${n + 1}` });
  assert.deepEqual(results, {
    readPerson: quiet(waiting), readPersonById: quiet(waiting), gtd_read_person: quiet({ parts: [waiting] }),
    readPersonPortrait: quiet(null), listPeople: quiet(waiting), gtd_list_people: quiet(waiting),
    resolvePeople: quiet({ thrown: 'GTD import waiting (not started).' }), resolvePeopleInboxZero: quiet({ thrown: 'GTD import waiting (not started).' }),
    listPersonRelationships: logged({ thrown: relationshipsError }, 'warn GTD person_relationships import_waiting'),
    gtd_list_person_relationships: logged({ isError: true, answer: 'Could not load related Areas and projects.' }, 'warn GTD person_relationships import_waiting'),
    draftPersonBioById: logged({ outcome: 'unavailable' }, 'warn GTD person_bio_draft unavailable'),
    // By note path, a command reads the note and asks the research before GTD has any People.
    draftPersonBio: quiet({ outcome: 'insufficient_evidence' }),
    savePersonBio: quiet({ operationId: results.savePersonBio.answer.operationId, outcome: 'not_saved', reason: 'expired' }),
    lookupPersonAvatarById: logged({ thrown: 'Could not start a photo search for this People note.' }, 'warn GTD avatar_lookup unavailable'),
    savePersonAvatarCandidate: quiet({ ...ids(1), outcome: 'not_saved', reason: 'expired' }),
    gtd_save_person_avatar: logged({ ...ids(3), outcome: 'not_saved', reason: 'unavailable' }, 'warn GTD avatar_save unavailable'),
    gtd_draft_person_bio: logged({ outcome: 'unavailable' }, 'warn GTD person_bio_draft unavailable'),
    gtd_lookup_person_avatar: logged({ isError: true, answer: 'Could not start a photo search.' }, 'warn GTD avatar_lookup unavailable'),
    readRelationships: quiet({ state: 'waiting', waiting: waiting.waiting }),
    gtd_list_relationships: quiet({ state: 'waiting', waiting: waiting.waiting }),
    gtd_update_relationships: quiet({ outcome: 'not_saved', reason: 'import_waiting' }),
  });
  // Only the draft by note path reached Obsidian and the research: the note's profile, and its name, affiliation and public links.
  assert.deepEqual(out.made(), [['readPerson', { vaultId: source, root: '', path: avery, references: true }]]);
  assert.deepEqual(out.seeds, [{ name: 'Avery Example', affiliation: 'Example Garden Society',
    references: ['https://example.org/profile/avery', 'https://example.net/avery'] }]);
  assert.deepEqual([out.fetched, out.pages], [[], []]);
});

test('reading a person: by ID or note path, with and without a profile, and every refusal', async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) }, J = { source, id: id(jo) };
  const averyPage = { name: 'Avery Example', organization: 'Example Guild', bio: averyBio, photoContext: 'Example Garden Society',
    initials: 'AE', version: sha(averyNote), avatar: { path: averyPhoto, mime: 'image/png', base64: png, source: 'https://example.org/avery' },
    href: href(id(avery)), obsidianHref: noteHref(avery) };
  const joPage = { name: 'Jo Example', initials: 'JE', version: sha(''), avatar: null, href: href(id(jo)), obsidianHref: noteHref(jo) };
  assert.deepEqual(await answer(d, d.rpc('readPerson', A)), quiet(averyPage));
  assert.deepEqual(await answer(d, d.rpc('readPerson', { source, id: avery })), quiet(averyPage));
  assert.deepEqual(await answer(d, d.rpc('readPerson', J)), quiet(joPage));
  // A cancelled read still answers: it reads GTD only.
  assert.deepEqual(await answer(d, d.rpc('readPerson', A, aborted())), quiet(averyPage));
  // The tool gives the photo as an image, and its path and source page in the text.
  const { avatar, ...shown } = averyPage;
  assert.deepEqual(await answer(d, toolParts(d, 'gtd_read_person', A)),
    quiet({ parts: [{ ...shown, avatar: { path: avatar.path, source: avatar.source } }, { type: 'image', mimeType: 'image/png', data: png }] }));
  assert.deepEqual(await answer(d, toolParts(d, 'gtd_read_person', { source, id: jo })), quiet({ parts: [joPage] }));
  // A person GTD does not have, a note inside a person's folder, another folder, another source.
  for (const ref of [{ source, id: 'person-0f0e0d0c-0b0a-4908-8706-050403020100' }, { source, id: 'People/Avery Example/Notes.md' },
    { source, id: 'Areas/Home.md' }, { source: 'other', id: id(avery) }]) {
    assert.deepEqual(await answer(d, d.rpc('readPerson', ref)), logged({ thrown: 'Could not open this person.' }, 'warn GTD person_read unavailable'));
    assert.deepEqual(await answer(d, toolParts(d, 'gtd_read_person', ref)),
      logged({ isError: true, parts: ['Could not open this person.'] }, 'warn GTD person_read unavailable'));
    // A caller who has gone gets no line.
    assert.deepEqual(await answer(d, d.rpc('readPerson', ref, aborted())), quiet({ thrown: 'Could not open this person.' }));
  }
  // The portrait: the photo or none. A person GTD does not have, or another source, has none, as before the import.
  assert.deepEqual(await answer(d, d.rpc('readPersonPortrait', A)), quiet({ mime: 'image/png', base64: png }));
  assert.deepEqual(await answer(d, d.rpc('readPersonPortrait', { source, id: avery })), quiet({ mime: 'image/png', base64: png }));
  assert.deepEqual(await answer(d, d.rpc('readPersonPortrait', J)), quiet(null));
  assert.deepEqual(await answer(d, d.rpc('readPersonPortrait', { source: 'other', id: id(avery) })), quiet(null));
  assert.deepEqual(await answer(d, d.rpc('readPersonPortrait', { source, id: 'person-nobody' })), quiet(null));
  // Showing a person never reads Obsidian.
  assert.deepEqual(out.made(), []);
});

test('listing people: everyone, by Area with its Projects, by page, and an unknown Area', async t => {
  const { d, out, id, home, work } = await people(t);
  const row = (path: string, name: string, extra = {}) => ({ id: id(path), notePath: path, name, ...extra });
  const everyone = { source, people: [row(avery, 'Avery Example', { organization: 'Example Guild' }), row(jo, 'Jo Example'), row(sam, 'Sam Example')], nextOffset: null };
  for (const [door, call] of [['rpc', (input: object) => d.rpc('listPeople', input)], ['tool', (input: object) => d.tool('gtd_list_people', input)]] as const) {
    assert.deepEqual(await answer(d, call({})), quiet(everyone), door);
    assert.deepEqual(await answer(d, call({ offset: 1 })), quiet({ ...everyone, people: everyone.people.slice(1) }), door);
    assert.deepEqual(await answer(d, call({ offset: 3 })), quiet({ ...everyone, people: [] }), door);
    // An Area counts its own roles and those on its Projects, by ID or by the path its note had.
    assert.deepEqual(await answer(d, call({ area: { source, id: home } })), quiet({ ...everyone, people: everyone.people.slice(0, 2) }), door);
    assert.deepEqual(await answer(d, call({ area: { source, id: 'Areas/Home.md' } })), quiet({ ...everyone, people: everyone.people.slice(0, 2) }), door);
    assert.deepEqual(await answer(d, call({ area: { source, id: work } })), quiet({ ...everyone, people: [] }), door);
  }
  for (const area of [{ source, id: 'area-nope' }, { source: 'other', id: home }]) {
    assert.deepEqual(await answer(d, d.rpc('listPeople', { area })), quiet({ thrown: 'GTD invalid source.' }));
    assert.deepEqual(await answer(d, d.tool('gtd_list_people', { area })), quiet({ isError: true, answer: 'Could not load People.' }));
  }
  assert.deepEqual(out.made(), []);
});

test('listing people: pages of 50 by name, then note path', async t => {
  const names = Array.from({ length: 52 }, (_, n) => `People/Person ${String(51 - n).padStart(2, '0')}.md`);
  // A note whose name is another's: their note paths order them.
  const { d, id } = await people(t, { setup: i => { for (const path of names) i.notes.set(path, ''); i.notes.set('People/Zed Example.md', '---\nname: Jo Example\n---\n'); } });
  const first = await d.tool('gtd_list_people', {});
  assert.deepEqual(await d.rpc('listPeople', {}), first);
  assert.deepEqual([first.people.length, first.nextOffset], [50, 50]);
  assert.deepEqual(first.people.slice(0, 4).map((row: { notePath: string }) => row.notePath), [avery, jo, 'People/Zed Example.md', 'People/Person 00.md']);
  assert.deepEqual(first.people[2], { id: id('People/Zed Example.md'), notePath: 'People/Zed Example.md', name: 'Jo Example' });
  assert.equal(first.people[49].name, 'Person 46');
  const last = { source, nextOffset: null, people: [
    ...['Person 47', 'Person 48', 'Person 49', 'Person 50', 'Person 51'].map(name => ({ id: id(`People/${name}.md`), notePath: `People/${name}.md`, name })),
    { id: id(sam), notePath: sam, name: 'Sam Example' }] };
  assert.deepEqual(await d.rpc('listPeople', { offset: 50 }), last);
  assert.deepEqual(await d.tool('gtd_list_people', { offset: 50 }), last);
  assert.deepEqual(await d.rpc('listPeople', { offset: 56 }), { ...last, people: [] });
});

test('resolvePeople answers the panel and Inbox Zero alike: notes directly in the People folder, as they are now', async t => {
  const { d, out, id } = await people(t);
  const links = ['People/Avery Example', 'People/jo example', 'People/Jo Example', 'People/Jo Example', 'People/Avery Example/Notes',
    'People/Nobody', 'Areas/Home'];
  const resolved = { source, people: [
    { link: 'People/Avery Example', id: id(avery), name: 'Avery Example', href: href(id(avery)) },
    { link: 'People/Jo Example', id: id(jo), name: 'Jo Example', href: href(id(jo)) }] };
  assert.deepEqual(await answer(d, d.rpc('resolvePeople', { links })), quiet(resolved));
  assert.deepEqual(await answer(d, d.plugin('resolvePeople', { links })), quiet(resolved));
  assert.deepEqual(await answer(d, d.plugin('resolvePeople', { links: [] })), quiet({ source, people: [] }));
  assert.deepEqual(out.made(), []);
});

test('a person\'s relationships: Areas and Projects by kind and title, none, a note GTD has not seen, and refusals', async t => {
  const { d, out, id, home, gate, fence } = await people(t, { setup: i => i.folders.push('Other') });
  const A = { source, id: id(avery) };
  const averyRoles = { relationships: [{ kind: 'area', id: home, title: 'Home', role: 'Chair' }, { kind: 'project', id: gate, title: 'Gate', role: 'Advisor' }] };
  for (const [door, call] of [['rpc', (input: object, signal?: AbortSignal) => d.rpc('listPersonRelationships', input, signal)],
    ['tool', (input: object, signal?: AbortSignal) => d.tool('gtd_list_person_relationships', input, 'thr_caller', signal)]] as const) {
    assert.deepEqual(await answer(d, call(A)), quiet(averyRoles), door);
    assert.deepEqual(await answer(d, call({ source, id: avery })), quiet(averyRoles), door);
    assert.deepEqual(await answer(d, call({ source, id: jo })), quiet({ relationships: [{ kind: 'project', id: fence, title: 'Fence', role: 'Builder' }] }), door);
    assert.deepEqual(await answer(d, call({ source, id: id(sam) })), quiet({ relationships: [] }), door);
    // A People note GTD has not seen has no roles; it need not exist.
    assert.deepEqual(await answer(d, call({ source, id: 'People/Nobody Yet.md' })), quiet({ relationships: [] }), door);
    // A cancelled call for a known person still answers.
    assert.deepEqual(await answer(d, call(A, aborted())), quiet(averyRoles), door);
  }
  const refused = { rpc: { thrown: relationshipsError }, tool: { isError: true, answer: 'Could not load related Areas and projects.' } };
  for (const ref of [{ source, id: 'Other/Avery Example.md' }, { source, id: 'People/Avery Example/Notes.md' }, { source, id: 'person-nobody' },
    { source: 'other', id: id(avery) }]) {
    assert.deepEqual(await answer(d, d.rpc('listPersonRelationships', ref)), logged(refused.rpc, 'warn GTD person_relationships invalid_source'));
    assert.deepEqual(await answer(d, d.tool('gtd_list_person_relationships', ref)), logged(refused.tool, 'warn GTD person_relationships invalid_source'));
    assert.deepEqual(await answer(d, d.rpc('listPersonRelationships', ref, aborted())), quiet(refused.rpc));
  }
  assert.deepEqual(out.made(), []);
});

test('a person whose note has gone: shown from the copy, kept roles, and no command reaches Obsidian', async t => {
  const { d, out, id, home, gate } = await people(t);
  const behavior = d.installation.host.harness.behavior;
  d.installation.notes.delete(avery);
  await behavior.runSchedule('production-action-delivery');
  await d.installation.projected();
  d.logs();
  out.clear();
  const A = { source, id: id(avery) };
  const page = await answer(d, d.rpc('readPerson', A));
  assert.deepEqual([page.answer.noteMissing, page.answer.obsidianHref, page.answer.name, page.logs], [true, undefined, 'Avery Example', []]);
  assert.equal((await d.tool('gtd_read_person', A)).noteMissing, true);
  assert.deepEqual((await d.rpc('listPeople', {})).people[0], { id: id(avery), notePath: avery, name: 'Avery Example', organization: 'Example Guild', noteMissing: true });
  assert.deepEqual(await answer(d, d.rpc('resolvePeople', { links: ['People/Avery Example'] })), quiet({ source, people: [] }));
  assert.deepEqual(await answer(d, d.rpc('readPersonPortrait', A)), quiet({ mime: 'image/png', base64: png }));
  assert.deepEqual(await answer(d, d.rpc('listPersonRelationships', A)),
    quiet({ relationships: [{ kind: 'area', id: home, title: 'Home', role: 'Chair' }, { kind: 'project', id: gate, title: 'Gate', role: 'Advisor' }] }));
  assert.deepEqual(await answer(d, d.rpc('draftPersonBio', A)), logged({ outcome: 'unavailable' }, 'warn GTD person_bio_draft unavailable'));
  assert.deepEqual(await answer(d, d.rpc('lookupPersonAvatar', A)),
    logged({ thrown: 'Could not start a photo search for this People note.' }, 'warn GTD avatar_lookup unavailable'));
  // No draft could be made, so a save cannot name one that saving again would use: expired (Plan 072).
  const save = { ...A, draftId: randomUUID(), text: 'A synthetic bio.', operationId: '00000000-0000-4000-8000-000000000005' };
  assert.deepEqual(await answer(d, d.rpc('savePersonBio', save)),
    logged({ operationId: save.operationId, outcome: 'not_saved', reason: 'expired' }, 'warn GTD person_bio_save unavailable'));
  const photo = { ...A, expectedHash: 'a'.repeat(64), operationId: '00000000-0000-4000-8000-000000000006',
    attachmentOperationId: '00000000-0000-4000-8000-000000000007', selection: { kind: 'image', base64: png } };
  assert.deepEqual(await answer(d, d.rpc('savePersonAvatar', photo)), logged({ operationId: photo.operationId,
    attachmentOperationId: photo.attachmentOperationId, outcome: 'not_saved', reason: 'unavailable' }, 'warn GTD avatar_save unavailable'));
  assert.deepEqual([out.made(), out.seeds, out.fetched, out.pages], [[], [], [], []]);
});

test('drafting a bio: what leaves GTD, the research unavailable, the call aborted, no evidence, a draft and a bad citation', async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const sources = [{ title: 'Board', url: 'https://example.org/profile/avery' }];
  // The note is read with its links, under the caller's signal, and 15 seconds of its own.
  const caller = new AbortController();
  out.research = async () => ({ outcome: 'draft', text: 'Avery Example chairs a synthetic society.', sources });
  const drafted = await timeouts(t, () => answer(d, d.rpc('draftPersonBio', A, caller.signal)));
  assert.match(drafted.value.answer.draftId, uuid);
  assert.deepEqual(drafted.value, quiet({ outcome: 'draft', text: 'Avery Example chairs a synthetic society.', sources, draftId: drafted.value.answer.draftId }));
  assert.deepEqual(drafted.timeouts, [15_000]);
  assert.deepEqual(out.made(), [['readPerson', { vaultId: source, root: '', path: avery, references: true }]]);
  assert.ok(anyAnswer(out.calls[0]!));
  assert.equal(out.calls[0]!.signal!.aborted, false);
  caller.abort();
  assert.equal(out.calls[0]!.signal!.aborted, true);
  // Only the name, the public affiliation the bio gives and the note's public links, without their query, go to the research.
  assert.deepEqual(out.seeds, [{ name: 'Avery Example', affiliation: 'Example Garden Society',
    references: ['https://example.org/profile/avery', 'https://example.net/avery'] }]);
  assert.deepEqual([out.fetched, out.pages], [[], []]);
  // By note path; and a person with no bio or organisation: no affiliation, no links.
  out.clear();
  out.research = async () => ({ outcome: 'insufficient_evidence' });
  assert.deepEqual(await answer(d, d.rpc('draftPersonBio', { source, id: jo })), quiet({ outcome: 'insufficient_evidence' }));
  assert.deepEqual(out.seeds, [{ name: 'Jo Example', affiliation: undefined, references: [] }]);
  // The research unavailable, or answering a draft GTD refuses: a link that is not public, or not a draft at all.
  for (const research of [async () => { throw new Error('PRIVATE_RESEARCH_SENTINEL'); },
    async () => ({ outcome: 'draft', text: 'A synthetic bio.', sources: [{ title: 'Board', url: 'https://example.org/profile?token=x' }] }),
    async () => ({ outcome: 'draft', text: 'A synthetic bio.', sources: [{ title: 'Local', url: 'https://localhost/a' }] }),
    async () => ({ outcome: 'maybe' })]) {
    out.research = research;
    assert.deepEqual(await answer(d, d.rpc('draftPersonBio', A)), logged({ outcome: 'unavailable' }, 'warn GTD person_bio_draft unavailable'));
  }
  // A caller who has gone: unavailable without a line, and nothing is asked.
  out.clear();
  assert.deepEqual(await answer(d, d.rpc('draftPersonBio', A, aborted())), quiet({ outcome: 'unavailable' }));
  assert.deepEqual(out.seeds, []);
  // The caller leaves while the research runs.
  const leaving = new AbortController();
  out.research = async () => { leaving.abort(); return { outcome: 'draft', text: 'A synthetic bio.', sources }; };
  assert.deepEqual(await answer(d, d.rpc('draftPersonBio', A, leaving.signal)), quiet({ outcome: 'unavailable' }));
  // Refusals: another source, a note outside the People folder.
  out.clear();
  for (const ref of [{ source: 'other', id: id(avery) }, { source, id: 'Areas/Home.md' }])
    assert.deepEqual(await answer(d, d.rpc('draftPersonBio', ref)), logged({ outcome: 'unavailable' }, 'warn GTD person_bio_draft unavailable'));
  assert.deepEqual(out.made(), []);
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE_RESEARCH_SENTINEL|Avery|example\.test/);
});

test('saving a bio: saved, changed underneath, expired, refused, busy, uncertain, and what leaves GTD', async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const sources = [{ title: 'Board', url: 'https://example.org/profile/avery' }];
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources });
  const draft = async (ref: object = A) => (await d.rpc('draftPersonBio', ref)).draftId as string;
  const op = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
  const save = (draftId: string, n: number, text = 'A synthetic bio.', signal?: AbortSignal) =>
    answer(d, d.rpc('savePersonBio', { ...A, draftId, text, operationId: op(n) }, signal));
  // Saved: the page shows it at once; Obsidian is given the note's version, the operation and the text only, then GTD copies the note.
  let draftId = await draft();
  const current = d.installation.notes.get(avery)!;
  out.clear();
  const caller = new AbortController();
  const saved = await timeouts(t, () => save(draftId, 1, 'A synthetic bio.', caller.signal));
  assert.deepEqual(saved.value, quiet({ operationId: op(1), outcome: 'saved_locally_pending_sync' }));
  assert.deepEqual(saved.timeouts, [45_000, 15_000]);
  assert.deepEqual(out.made(), [
    ['savePersonBio', { vaultId: source, root: '', path: avery, expectedHash: sha(current), operationId: op(1), bio: 'A synthetic bio.' }],
    ['readPerson', { vaultId: source, root: '', path: avery }]]);
  assert.ok(out.calls.every(anyAnswer));
  caller.abort();
  assert.deepEqual(out.calls.map(call => call.signal!.aborted), [true, false]);
  const page = await d.rpc('readPerson', A);
  assert.deepEqual([page.bio, page.version], ['A synthetic bio.', sha(d.installation.notes.get(avery)!)]);
  // Saved, but the note cannot be read straight after: the page shows the saved bio, with the version it had.
  draftId = await draft();
  out.obsidian = call => call.method === 'readPerson' && !call.input.references ? new Error('PRIVATE_READ_SENTINEL') : undefined;
  assert.deepEqual(await save(draftId, 2, 'Another synthetic bio.'), quiet({ operationId: op(2), outcome: 'saved_locally_pending_sync' }));
  out.obsidian = undefined;
  assert.deepEqual([(await d.rpc('readPerson', A)).bio, (await d.rpc('readPerson', A)).version], ['Another synthetic bio.', page.version]);
  // Changed underneath: not saved, and GTD copies the note as it is now.
  draftId = await draft();
  d.installation.notes.set(avery, d.installation.notes.get(avery)! + '\nEdited in Obsidian.\n');
  out.clear();
  assert.deepEqual(await save(draftId, 3), quiet({ operationId: op(3), outcome: 'not_saved', reason: 'changed' }));
  assert.deepEqual(out.made().map(([method]) => method), ['savePersonBio', 'readPerson']);
  assert.equal((await d.rpc('readPerson', A)).version, sha(d.installation.notes.get(avery)!));
  // A draft is used once; an unknown draft, or another person's, is expired, and Obsidian is not asked.
  out.clear();
  assert.deepEqual(await save(draftId, 4), quiet({ operationId: op(4), outcome: 'not_saved', reason: 'expired' }));
  assert.deepEqual(await save(randomUUID(), 5), quiet({ operationId: op(5), outcome: 'not_saved', reason: 'expired' }));
  const josDraft = await draft({ source, id: jo });
  assert.deepEqual(await save(josDraft, 6), quiet({ operationId: op(6), outcome: 'not_saved', reason: 'expired' }));
  assert.deepEqual(out.made(), [['readPerson', { vaultId: source, root: '', path: jo, references: true }]]);
  // Fifteen minutes later the draft has expired.
  draftId = await draft();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 15 * 60_000 });
  assert.deepEqual(await save(draftId, 7), quiet({ operationId: op(7), outcome: 'not_saved', reason: 'expired' }));
  t.mock.timers.reset();
  // A caller who has gone before Obsidian is asked: changed, and the draft is used up.
  draftId = await draft();
  out.clear();
  assert.deepEqual(await save(draftId, 8, 'A synthetic bio.', aborted()), quiet({ operationId: op(8), outcome: 'not_saved', reason: 'changed' }));
  assert.deepEqual(await save(draftId, 9), quiet({ operationId: op(9), outcome: 'not_saved', reason: 'expired' }));
  assert.deepEqual(out.made(), []);
  // Obsidian refuses the section; Obsidian fails or answers another operation: uncertain, with a line.
  draftId = await draft();
  out.obsidian = call => call.method === 'savePersonBio' ? { operationId: call.input.operationId, outcome: 'not_saved', reason: 'invalid_section' } : undefined;
  assert.deepEqual(await save(draftId, 10), quiet({ operationId: op(10), outcome: 'not_saved', reason: 'invalid_section' }));
  for (const [n, reply] of [[11, new Error('PRIVATE_SAVE_SENTINEL')], [12, { operationId: op(99), outcome: 'saved_locally_pending_sync' }],
    [13, { operationId: op(13), outcome: 'kept' }]] as const) {
    draftId = await draft();
    out.obsidian = call => call.method === 'savePersonBio' ? reply : undefined;
    assert.deepEqual(await save(draftId, n), logged({ operationId: op(n), outcome: 'uncertain' }, 'warn GTD person_bio_save uncertain'));
  }
  // Obsidian is busy: not saved, an answer like any other, sent once; GTD does not send it again (Plan 071). The same draft
  // saves when he saves it again, with a new operation and the version it was drafted from (Plan 072).
  draftId = await draft();
  out.clear();
  out.obsidian = call => call.method === 'savePersonBio' ? { operationId: call.input.operationId, outcome: 'not_saved', reason: 'busy' } : undefined;
  assert.deepEqual(await save(draftId, 15), quiet({ operationId: op(15), outcome: 'not_saved', reason: 'busy' }));
  assert.deepEqual(out.made().map(([method]) => method), ['savePersonBio']);
  out.obsidian = undefined;
  const drafted = sha(d.installation.notes.get(avery)!);
  assert.deepEqual(await save(draftId, 16, 'His synthetic bio, saved again.'), quiet({ operationId: op(16), outcome: 'saved_locally_pending_sync' }));
  assert.deepEqual(out.made().filter(([method]) => method === 'savePersonBio').map(([, input]) => [input.operationId, input.expectedHash, input.bio]),
    [[op(15), drafted, 'A synthetic bio.'], [op(16), drafted, 'His synthetic bio, saved again.']]);
  // The vault setting changed since the draft: the note is no longer the vault's, so unavailable, without asking Obsidian.
  draftId = await draft();
  await d.installation.host.harness.behavior.setSettings({ vaultId: '__none__' });
  out.clear();
  assert.deepEqual(await save(draftId, 14), logged({ operationId: op(14), outcome: 'not_saved', reason: 'unavailable' }, 'warn GTD person_bio_save unavailable'));
  assert.deepEqual(out.made(), []);
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE_|Avery|synthetic bio/);
});

test('a bio save not saved where saving again may work keeps its draft for 15 minutes from that answer; any other answer forgets it (Plan 072)', async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources: [{ title: 'Board', url: 'https://example.org/profile/avery' }] });
  const draft = async () => (await d.rpc('draftPersonBio', A)).draftId as string;
  const save = async (draftId: string, text = 'A synthetic bio.') =>
    (await d.rpc('savePersonBio', { ...A, draftId, text, operationId: randomUUID() })) as { outcome: string; reason?: string };
  const refuse = (reply: object | Error) => { out.obsidian = call => call.method === 'savePersonBio' ? reply instanceof Error ? reply : { operationId: call.input.operationId, ...reply } : undefined; };
  const sent = () => out.made().filter(([method]) => method === 'savePersonBio').length;
  let now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const later = (minutes: number) => { now += minutes * 60_000; t.mock.timers.setTime(now); };
  // Each answer where saving again may work: the same draft is sent again, 14 minutes after the answer, though 28 after drafting.
  for (const reply of [{ outcome: 'not_saved', reason: 'busy' }, { outcome: 'not_saved', reason: 'invalid_section' }, { outcome: 'not_saved' }]) {
    const draftId = await draft();
    later(14);
    out.clear();
    refuse(reply);
    assert.deepEqual(await save(draftId), { operationId: (out.calls[0]!.input as any).operationId, ...reply });
    out.obsidian = undefined;
    later(14);
    assert.equal((await save(draftId, 'His synthetic bio.')).outcome, 'saved_locally_pending_sync', JSON.stringify(reply));
    assert.equal(sent(), 2);
    // Saved: the draft is forgotten.
    assert.equal((await save(draftId)).reason, 'expired');
    assert.equal(sent(), 2);
  }
  // Not sent by GTD (the vault setting changed): the draft is kept, and saves once the setting is back.
  let draftId = await draft();
  later(14);
  await d.installation.host.harness.behavior.setSettings({ vaultId: '__none__' });
  assert.equal((await save(draftId)).reason, 'unavailable');
  await d.installation.host.harness.behavior.setSettings({ vaultId: 'vault' });
  later(14);
  out.clear();
  assert.equal((await save(draftId)).outcome, 'saved_locally_pending_sync');
  // 15 minutes after the answer, it has expired, and is not sent.
  draftId = await draft();
  refuse({ outcome: 'not_saved', reason: 'busy' });
  await save(draftId);
  out.obsidian = undefined;
  later(15);
  out.clear();
  assert.equal((await save(draftId)).reason, 'expired');
  assert.equal(sent(), 0);
  // An expired draft is not brought back by a save that could not be sent, and that save does not say to save again.
  draftId = await draft();
  later(15);
  await d.installation.host.harness.behavior.setSettings({ vaultId: '__none__' });
  assert.equal((await save(draftId)).reason, 'expired');
  await d.installation.host.harness.behavior.setSettings({ vaultId: 'vault' });
  assert.equal((await save(draftId)).reason, 'expired');
  // Changed, uncertain, a throw after sending: forgotten, and the next save is not sent.
  for (const reply of [{ outcome: 'not_saved', reason: 'changed' }, { outcome: 'uncertain' }, new Error('Synthetic failure')]) {
    draftId = await draft();
    refuse(reply);
    await save(draftId);
    out.obsidian = undefined;
    out.clear();
    assert.equal((await save(draftId)).reason, 'expired', String(reply instanceof Error ? 'thrown' : JSON.stringify(reply)));
    assert.equal(sent(), 0);
  }
  d.logs();
});

test('a save after one that reached the note is refused as changed and writes nothing: every save carries the drafted version (Plan 072)', async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources: [{ title: 'Board', url: 'https://example.org/profile/avery' }] });
  const { draftId } = await d.rpc('draftPersonBio', A);
  // A form the Obsidian contract does not allow: the first save is written, yet answered busy.
  out.obsidian = call => {
    if (call.method !== 'savePersonBio') return undefined;
    out.obsidian = undefined;
    return standIn(out.vault, call.method, call.input).then(() => ({ operationId: call.input.operationId, outcome: 'not_saved', reason: 'busy' }));
  };
  d.installation.personWrites.length = 0;
  assert.equal((await d.rpc('savePersonBio', { ...A, draftId, text: 'A synthetic bio.', operationId: randomUUID() })).reason, 'busy');
  const written = d.installation.notes.get(avery);
  // He saves again: the same version goes with it, and the stand-in, as the Obsidian plugin does, refuses it.
  assert.equal((await d.rpc('savePersonBio', { ...A, draftId, text: 'A synthetic bio.', operationId: randomUUID() })).reason, 'changed');
  assert.equal(d.installation.notes.get(avery), written);
  assert.deepEqual(d.installation.personWrites.map(write => [write.method, write.outcome]),
    [['savePersonBio', 'saved_locally_pending_sync'], ['savePersonBio', 'not_saved']]);
  d.logs();
});

test('the bio tool drafts, asks the owner, saves, and forgets the draft on every path', held, async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const harness = d.installation.host.harness;
  const sources = [{ title: 'Board', url: 'https://example.org/profile/avery' }];
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources });
  // The draft ID GTD makes, so a test can try it afterwards.
  let draftId = '';
  const generate = crypto.randomUUID.bind(crypto);
  t.mock.method(crypto, 'randomUUID', () => (draftId = generate()));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const form = async (after?: string) => {
    for (let tries = 0; tries < 200; tries++) {
      const pending = harness.inspection.pendingInteractions[0];
      if (pending && pending.id !== after) return pending;
      await setImmediate();
    }
    assert.fail('Expected the review form');
  };
  /** Runs the tool, answers its form with `reply`, then tries its draft through the panel's save. */
  const run = async (ref: object, reply: (id: string) => void) => {
    const call = toolParts(d, 'gtd_draft_person_bio', ref);
    const pending = await form();
    const shown = { title: pending.title, rendererId: pending.rendererId, payload: pending.payload, threadId: pending.threadId };
    reply(pending.id);
    const result = await answer(d, call);
    const reused = (await d.rpc('savePersonBio', { ...A, draftId, text: 'A synthetic bio.', operationId: randomUUID() })).reason;
    return { shown, result, reused };
  };
  const reviewForm = (title: string) => ({ title, rendererId: 'person-bio', payload: { text: 'A synthetic draft.', sources }, threadId: 'thr_caller' });
  // Submitted: saved with an operation ID GTD makes; the draft cannot be saved again.
  out.clear();
  const submitted = await run(A, id => harness.behavior.submitInteraction(id, 'A reviewed synthetic bio.'));
  assert.equal(submitted.result.answer.parts[0].outcome, 'saved_locally_pending_sync');
  assert.match(submitted.result.answer.parts[0].operationId, uuid);
  assert.equal(submitted.result.answer.parts[0].operationId[14], '7');
  assert.deepEqual(submitted, { shown: reviewForm(`Bio for ${id(avery)}`), reused: 'expired',
    result: quiet({ parts: [{ operationId: submitted.result.answer.parts[0].operationId, outcome: 'saved_locally_pending_sync' }] }) });
  assert.deepEqual(out.made().map(([method, input]) => [method, input.bio ?? null]),
    [['readPerson', null], ['savePersonBio', 'A reviewed synthetic bio.'], ['readPerson', null]]);
  // By note path, the form's title names the note; cancelled and empty reviews save nothing.
  out.clear();
  assert.deepEqual(await run({ source, id: avery }, id => harness.behavior.cancelInteraction(id)),
    { shown: reviewForm('Bio for Avery Example'), reused: 'expired', result: quiet({ parts: [{ outcome: 'not_saved' }] }) });
  assert.deepEqual(await run(A, id => harness.behavior.submitInteraction(id, '   ')),
    { shown: reviewForm(`Bio for ${id(avery)}`), reused: 'expired', result: quiet({ parts: [{ outcome: 'not_saved' }] }) });
  assert.deepEqual(await run(A, id => harness.behavior.submitInteraction(id, { text: 'not words' })),
    { shown: reviewForm(`Bio for ${id(avery)}`), reused: 'expired', result: quiet({ parts: [{ outcome: 'not_saved' }] }) });
  assert.deepEqual(out.made().map(([method]) => method), ['readPerson', 'readPerson', 'readPerson']);
  // The save refused: its answer once he closes the form that shows him his text (Plan 072), and the draft is gone.
  out.obsidian = call => call.method === 'savePersonBio' ? { operationId: call.input.operationId, outcome: 'not_saved', reason: 'changed' } : undefined;
  const refused = await run(A, id => {
    harness.behavior.submitInteraction(id, 'A reviewed synthetic bio.');
    void form(id).then(shown => harness.behavior.cancelInteraction(shown.id));
  });
  out.obsidian = undefined;
  assert.deepEqual(refused, { shown: reviewForm(`Bio for ${id(avery)}`), reused: 'expired',
    result: quiet({ parts: [{ operationId: refused.result.answer.parts[0].operationId, outcome: 'not_saved', reason: 'changed' }] }) });
  // The form fails: refused with words and a line; the draft is gone.
  const requestInput = t.mock.method(d.installation.host.bb.ui, 'requestInput', async () => { throw new Error('PRIVATE_FORM_SENTINEL'); });
  const failed = await answer(d, toolParts(d, 'gtd_draft_person_bio', A));
  requestInput.mock.restore();
  assert.deepEqual(failed, logged({ isError: true, parts: ['The bio review did not complete. Open the People note before trying again.'] },
    'warn GTD person_bio_review unavailable'));
  assert.equal((await d.rpc('savePersonBio', { ...A, draftId, text: 'A synthetic bio.', operationId: randomUUID() })).reason, 'expired');
  // No draft made: the research's answer, without a form.
  out.research = async () => ({ outcome: 'insufficient_evidence' });
  assert.deepEqual(await answer(d, toolParts(d, 'gtd_draft_person_bio', A)), quiet({ parts: [{ outcome: 'insufficient_evidence' }] }));
  out.research = async () => { throw new Error('PRIVATE_RESEARCH_SENTINEL'); };
  assert.deepEqual(await answer(d, toolParts(d, 'gtd_draft_person_bio', A)),
    logged({ parts: [{ outcome: 'unavailable' }] }, 'warn GTD person_bio_draft unavailable'));
  assert.deepEqual(harness.inspection.pendingInteractions, []);
  assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /PRIVATE_|Avery|synthetic bio/);
});

const lookupResult = (version: string, candidates: unknown[], providers: object) => ({ version, candidates, providers });
test('looking up a photo: candidates from linked profiles, Gravatar and the image search, and what each service receives', async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const caller = new AbortController();
  const found = await timeouts(t, () => answer(d, d.rpc('lookupPersonAvatar', A, caller.signal)));
  const version = sha(d.installation.notes.get(avery)!);
  const candidates = found.value.answer.candidates as { id: string }[];
  for (const candidate of candidates) assert.match(candidate.id, uuid);
  const [profile, gravatar, brave1, brave2] = candidates.map(candidate => candidate.id);
  assert.deepEqual(found.value, quiet(lookupResult(version, [
    { id: profile, provider: 'profile', label: 'Linked profile · example.org', thumbnail: { mime: 'image/png', base64: png }, source: 'https://example.org/profile/avery' },
    { id: gravatar, provider: 'gravatar', label: 'Gravatar', thumbnail: { mime: 'image/jpeg', base64: jpeg } },
    { id: brave1, provider: 'brave', label: 'Synthetic result 1', thumbnail: { url: 'https://imgs.search.brave.com/synthetic/1' }, source: 'https://example.com/result/1' },
    { id: brave2, provider: 'brave', label: 'Synthetic result 2', thumbnail: { url: 'https://imgs.search.brave.com/synthetic/2' }, source: 'https://example.com/result/2' },
  ], { contacts: 'unsupported', gravatar: 'ready', brave: 'ready', profiles: 'ready' })));
  // Obsidian: the note with its links, under the caller's signal. Each provider within its own time.
  assert.deepEqual(out.made(), [['readPerson', { vaultId: source, root: '', path: avery, references: true }]]);
  assert.ok(anyAnswer(out.calls[0]!));
  caller.abort();
  assert.equal(out.calls[0]!.signal!.aborted, true);
  assert.deepEqual(found.timeouts.sort((a, b) => b - a), [15_000, 9500, 6500, 6500]);
  // What leaves: the public links without their query, Gravatar a hash of the email, the image search the name and affiliation.
  assert.deepEqual(out.pages, [{ url: 'https://example.org/profile/avery', kind: 'html' }, { url: 'https://example.net/avery', kind: 'html' },
    { url: 'https://example.org/avery.png', kind: 'image' }]);
  assert.deepEqual(out.fetched, [
    { url: `https://www.gravatar.com/avatar/${sha('avery@example.test')}?s=256&d=404&r=g`, headers: {}, redirect: 'error' },
    { url: 'https://api.search.brave.com/res/v1/images/search?q=Example+Garden+Society&count=12&safesearch=strict'.replace('q=', 'q=Avery+Example+'),
      headers: { accept: 'application/json', 'x-subscription-token': 'synthetic-key' }, redirect: 'error' }]);
  // The tool gives base64 thumbnails as images and a URL thumbnail by its address.
  out.clear();
  const tool = await answer(d, toolParts(d, 'gtd_lookup_person_avatar', { ...A, organization: '' }));
  const ids = tool.answer.parts[0].candidates.map((candidate: { id: string }) => candidate.id);
  assert.deepEqual(tool, quiet({ parts: [{ version, providers: { contacts: 'unsupported', gravatar: 'ready', brave: 'ready', profiles: 'ready' }, candidates: [
    { id: ids[0], provider: 'profile', label: 'Linked profile · example.org', source: 'https://example.org/profile/avery' },
    { id: ids[1], provider: 'gravatar', label: 'Gravatar' },
    { id: ids[2], provider: 'brave', label: 'Synthetic result 1', thumbnail: 'https://imgs.search.brave.com/synthetic/1', source: 'https://example.com/result/1' },
    { id: ids[3], provider: 'brave', label: 'Synthetic result 2', thumbnail: 'https://imgs.search.brave.com/synthetic/2', source: 'https://example.com/result/2' }] },
  { type: 'image', mimeType: 'image/png', data: png }, { type: 'image', mimeType: 'image/jpeg', data: jpeg }] }));
  // An empty organisation searches by name only.
  assert.equal(out.fetched[1]!.url, 'https://api.search.brave.com/res/v1/images/search?q=Avery+Example&count=12&safesearch=strict');
  // No candidates: nothing matches, Jo has no email, no links and no affiliation.
  out.gravatar = 'none'; out.brave = 'none';
  out.clear();
  assert.deepEqual(await answer(d, d.rpc('lookupPersonAvatar', { source, id: jo })),
    quiet(lookupResult(sha(d.installation.notes.get(jo)!), [], { contacts: 'unsupported', gravatar: 'no_email', brave: 'no_match' })));
  assert.deepEqual([out.pages, out.fetched.map(f => f.url)], [[], ['https://api.search.brave.com/res/v1/images/search?q=Jo+Example&count=12&safesearch=strict']]);
  // The providers unavailable: each says so, with a line naming the provider and the category only.
  out.gravatar = 'fail'; out.brave = 'fail';
  const failing = await answer(d, d.rpc('lookupPersonAvatar', A));
  assert.deepEqual(failing.answer.providers, { contacts: 'unsupported', gravatar: 'unavailable', brave: 'unavailable', profiles: 'ready' });
  assert.deepEqual(failing.logs.sort(), ['warn GTD avatar_brave rate_limited', 'warn GTD avatar_gravatar provider_rejected']);
  // Without an image search key the search is not asked; Gravatar off in settings is not asked.
  await d.installation.host.harness.behavior.setSettings({ braveImageKey: '', gravatarEnabled: false });
  out.clear();
  const off = await answer(d, d.rpc('lookupPersonAvatar', A));
  assert.deepEqual([off.answer.providers, off.logs], [{ contacts: 'unsupported', gravatar: 'disabled', brave: 'unconfigured', profiles: 'ready' }, []]);
  assert.deepEqual(out.fetched, []);
  // Refusals, and a caller who has gone.
  for (const ref of [{ source: 'other', id: id(avery) }, { source, id: 'Areas/Home.md' }]) {
    assert.deepEqual(await answer(d, d.rpc('lookupPersonAvatar', ref)),
      logged({ thrown: 'Could not start a photo search for this People note.' }, 'warn GTD avatar_lookup unavailable'));
    assert.deepEqual(await answer(d, toolParts(d, 'gtd_lookup_person_avatar', ref)),
      logged({ isError: true, parts: ['Could not start a photo search.'] }, 'warn GTD avatar_lookup unavailable'));
  }
  assert.deepEqual(await answer(d, d.rpc('lookupPersonAvatar', A, aborted())), quiet({ thrown: 'Could not start a photo search for this People note.' }));
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /Avery|example\.test|synthetic-key/);
});

test('the first photo lookup right after the import answers the note\'s version now, and a save with it is accepted', async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  // The projection wrote the Person ID into the note after GTD copied it: the page shows the version GTD copied.
  const page = await d.rpc('readPerson', A);
  const now = sha(d.installation.notes.get(avery)!);
  assert.deepEqual([page.version, page.version === now], [sha(averyNote), false]);
  const found = await d.rpc('lookupPersonAvatar', A);
  assert.equal(found.version, now);
  // The lookup brought GTD's copy up to the note it read.
  assert.equal((await d.rpc('readPerson', A)).version, now);
  // A candidate is offered for the version the lookup answered, not the one the page showed.
  const ids = { operationId: randomUUID(), attachmentOperationId: randomUUID() };
  const gravatar = found.candidates.find((candidate: { provider: string }) => candidate.provider === 'gravatar').id;
  assert.deepEqual(await d.rpc('savePersonAvatar', { ...A, ...ids, expectedHash: page.version, selection: { kind: 'candidate', candidateId: gravatar } }),
    { ...ids, outcome: 'not_saved', reason: 'expired' });
  out.clear();
  assert.deepEqual(await d.rpc('savePersonAvatar', { ...A, ...ids, expectedHash: found.version, selection: { kind: 'candidate', candidateId: gravatar } }),
    { ...ids, attachmentPath: `People/avatar-${sha(Buffer.from(jpeg, 'base64'))}.jpg`, outcome: 'saved_locally_pending_sync' });
  assert.deepEqual(out.made().map(([method]) => method), ['savePersonAvatar', 'readPerson']);
});

test('a photo save that fails while GTD runs, after Obsidian was asked, is unconfirmed in the tool\'s words, never not saved', async t => {
  const { d, out, id } = await people(t);
  const ids = { operationId: '00000000-0000-4000-8000-000000000501', attachmentOperationId: '00000000-0000-4000-8000-000000000502' };
  // Obsidian fails after it is asked, and the save's own line then fails too, so the failure escapes the save.
  out.obsidian = call => call.method === 'savePersonAvatar' ? new Error('PRIVATE_SAVE_SENTINEL') : undefined;
  const { log } = d.installation.host.bb;
  const warn = log.warn;
  log.warn = ((message: string) => {
    if (message.startsWith('GTD avatar_save')) throw new Error('Log unavailable');
    return warn.call(log, message);
  }) as typeof log.warn;
  t.after(() => { log.warn = warn; });
  assert.deepEqual(await answer(d, d.tool('gtd_save_person_avatar', { source, id: id(avery), ...ids, expectedHash: sha(d.installation.notes.get(avery)!),
    selection: { kind: 'image', base64: png } })), quiet({ isError: true, answer: 'The photo save was not confirmed. Inspect both Obsidian receipts ' +
    '(operation 00000000-0000-4000-8000-000000000501, attachment 00000000-0000-4000-8000-000000000502) before repeating.' }));
  assert.deepEqual(out.made().map(([method]) => method), ['savePersonAvatar']);
});

test('saving a photo: each accepted type, a candidate, and every refusal, through the panel and the tool', async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  let n = 0;
  const ids = () => { n++; const pad = String(n).padStart(2, '0'); return { operationId: `00000000-0000-4000-8000-0000000002${pad}`, attachmentOperationId: `00000000-0000-4000-8000-0000000003${pad}` }; };
  const version = () => sha(d.installation.notes.get(avery)!);
  const doorsOf = { rpc: (input: object, signal?: AbortSignal) => d.rpc('savePersonAvatar', input, signal),
    tool: (input: object, signal?: AbortSignal) => d.tool('gtd_save_person_avatar', input, 'thr_caller', signal) };
  for (const [door, save] of Object.entries(doorsOf)) {
    // Each accepted type: saved, the page shows it at once with its type, and Obsidian is given the image and the source page only.
    for (const [base64, mime, file] of [[png, 'image/png', `avatar-${sha(Buffer.from(png, 'base64'))}.png`], [jpeg, 'image/jpeg', `avatar-${sha(Buffer.from(jpeg, 'base64'))}.jpg`],
      [gif, 'image/gif', `avatar-${sha(Buffer.from(gif, 'base64'))}.gif`], [webp, 'image/webp', `avatar-${sha(Buffer.from(webp, 'base64'))}.webp`]]) {
      const op = ids(), expectedHash = version();
      out.clear();
      const caller = new AbortController();
      const saved = await timeouts(t, () => answer(d, save({ ...A, ...op, expectedHash, selection: { kind: 'image', base64, source: 'https://example.org/chosen' } }, caller.signal)));
      assert.deepEqual(saved.value, quiet({ ...op, attachmentPath: 'People/' + file, outcome: 'saved_locally_pending_sync' }), `${door} ${mime}`);
      assert.deepEqual(saved.timeouts, [45_000, 15_000]);
      assert.deepEqual(out.made(), [
        ['savePersonAvatar', { vaultId: source, root: '', path: avery, ...op, expectedHash, base64, source: 'https://example.org/chosen' }],
        ['readPerson', { vaultId: source, root: '', path: avery }]]);
      caller.abort();
      assert.deepEqual(out.calls.map(call => call.signal!.aborted), [true, false]);
      const page = await d.rpc('readPerson', A);
      assert.deepEqual([page.avatar.mime, page.avatar.base64, page.version], [mime, base64, version()], `${door} ${mime}`);
    }
    // A candidate fetched from the image search: its image and source page are saved.
    out.gravatar = 'match'; out.brave = 'results';
    let found = await d.rpc('lookupPersonAvatar', A);
    const brave = (k: number) => found.candidates.filter((candidate: { provider: string }) => candidate.provider === 'brave')[k].id;
    let op = ids();
    out.clear();
    const fetched = await timeouts(t, () => answer(d, save({ ...A, ...op, expectedHash: found.version, selection: { kind: 'candidate', candidateId: brave(0) } })));
    assert.deepEqual(fetched.value, quiet({ ...op, attachmentPath: `People/avatar-${sha(Buffer.from(gif, 'base64'))}.gif`, outcome: 'saved_locally_pending_sync' }));
    assert.deepEqual(fetched.timeouts, [6500, 45_000, 15_000]);
    assert.deepEqual(out.fetched, [{ url: 'https://imgs.search.brave.com/synthetic/1', headers: {}, redirect: 'error' }]);
    assert.deepEqual(out.made()[0], ['savePersonAvatar', { vaultId: source, root: '', path: avery, ...op, expectedHash: found.version, base64: gif, source: 'https://example.com/result/1' }]);
    // The candidate's image cannot be fetched: unavailable, with the provider's line, and Obsidian is not asked.
    found = await d.rpc('lookupPersonAvatar', A);
    op = ids();
    out.clear();
    assert.deepEqual(await answer(d, save({ ...A, ...op, expectedHash: found.version, selection: { kind: 'candidate', candidateId: brave(1) } })),
      logged({ ...op, outcome: 'not_saved', reason: 'unavailable' }, 'warn GTD avatar_candidate provider_rejected'));
    // A candidate no longer offered, offered for another version, or for another person: expired.
    for (const selection of [{ candidateId: randomUUID(), expectedHash: found.version }, { candidateId: brave(0), expectedHash: 'a'.repeat(64) }]) {
      op = ids();
      assert.deepEqual(await answer(d, save({ ...A, ...op, expectedHash: selection.expectedHash, selection: { kind: 'candidate', candidateId: selection.candidateId } })),
        quiet({ ...op, outcome: 'not_saved', reason: 'expired' }));
    }
    op = ids();
    assert.deepEqual(await answer(d, save({ source, id: id(jo), ...op, expectedHash: found.version, selection: { kind: 'candidate', candidateId: brave(0) } })),
      quiet({ ...op, outcome: 'not_saved', reason: 'expired' }));
    // An image of a type GTD does not know: Obsidian refuses it.
    op = ids();
    assert.deepEqual(await answer(d, save({ ...A, ...op, expectedHash: version(), selection: { kind: 'image', base64: bmp } })),
      quiet({ ...op, outcome: 'not_saved', reason: 'invalid_image' }));
    assert.deepEqual(out.made().map(([method]) => method), ['savePersonAvatar']);
    // The note changed underneath: not saved, and GTD copies the note.
    op = ids();
    d.installation.notes.set(avery, d.installation.notes.get(avery)! + '\nEdited.\n');
    out.clear();
    assert.deepEqual(await answer(d, save({ ...A, ...op, expectedHash: found.version, selection: { kind: 'image', base64: png } })),
      quiet({ ...op, outcome: 'not_saved', reason: 'changed' }));
    assert.deepEqual(out.made().map(([method]) => method), ['savePersonAvatar', 'readPerson']);
    assert.equal((await d.rpc('readPerson', A)).version, version());
    // Obsidian fails or answers another operation: uncertain, with a line.
    for (const reply of [new Error('PRIVATE_SAVE_SENTINEL'), { operationId: randomUUID(), attachmentOperationId: randomUUID(), outcome: 'saved_locally_pending_sync' }]) {
      op = ids();
      out.obsidian = call => call.method === 'savePersonAvatar' ? reply : undefined;
      assert.deepEqual(await answer(d, save({ ...A, ...op, expectedHash: version(), selection: { kind: 'image', base64: png } })),
        logged({ ...op, outcome: 'uncertain' }, 'warn GTD avatar_save uncertain'));
      out.obsidian = undefined;
    }
    // A caller who has gone: changed, and Obsidian is not asked.
    op = ids();
    out.clear();
    assert.deepEqual(await answer(d, save({ ...A, ...op, expectedHash: version(), selection: { kind: 'image', base64: png } }, aborted())),
      quiet({ ...op, outcome: 'not_saved', reason: 'changed' }));
    assert.deepEqual(out.made(), []);
    // Refusals: another source, a note outside People.
    for (const ref of [{ source: 'other', id: id(avery) }, { source, id: 'Areas/Home.md' }]) {
      op = ids();
      assert.deepEqual(await answer(d, save({ ...ref, ...op, expectedHash: version(), selection: { kind: 'image', base64: png } })),
        logged({ ...op, outcome: 'not_saved', reason: 'unavailable' }, 'warn GTD avatar_save unavailable'));
    }
  }
  // Too large, or the same ID twice: refused before GTD is called.
  const large = { ...A, operationId: randomUUID(), attachmentOperationId: randomUUID(), expectedHash: version(), selection: { kind: 'image', base64: tooLarge } };
  assert.match((await d.rpc('savePersonAvatar', large)).thrown, /input/i);
  assert.match((await d.tool('gtd_save_person_avatar', large)).thrown, /arguments are invalid/);
  const same = randomUUID();
  const twice = { ...large, operationId: same, attachmentOperationId: same, selection: { kind: 'image', base64: png } };
  assert.match((await d.rpc('savePersonAvatar', twice)).thrown, /input/i);
  assert.match((await d.tool('gtd_save_person_avatar', twice)).thrown, /arguments are invalid/);
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE_|Avery|example\.test/);
});

test('a photo save refused when the settings change while the candidate is fetched', async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const found = await d.rpc('lookupPersonAvatar', A);
  const brave = found.candidates.find((candidate: { provider: string }) => candidate.provider === 'brave').id;
  out.beforeFetch = () => d.installation.host.harness.behavior.setSettings({ braveImageKey: 'another-synthetic-key' });
  const op = { operationId: randomUUID(), attachmentOperationId: randomUUID() };
  out.clear();
  assert.deepEqual(await answer(d, d.rpc('savePersonAvatar', { ...A, ...op, expectedHash: found.version, selection: { kind: 'candidate', candidateId: brave } })),
    quiet({ ...op, outcome: 'not_saved', reason: 'changed' }));
  assert.deepEqual(out.made(), []);
});

test('roles: reading them on a Project or Area, and every outcome of a change', async t => {
  const { d, out, id, home, fence, work } = await people(t, { setup: i => { i.folders.push('Areas/Folder'); } });
  const row = (path: string, name: string, role: string) => ({ person: id(path), name, notePath: path, role });
  const P = { kind: 'project', source, id: fence }, H = { kind: 'area', source, id: home };
  const ready = (relationships: unknown[]) => ({ state: 'ready', peopleFolder: 'People', relationships });
  for (const [door, read] of [['rpc', (input: object) => d.rpc('readRelationships', input)], ['tool', (input: object) => d.tool('gtd_list_relationships', input)]] as const) {
    assert.deepEqual(await answer(d, read(P)), quiet(ready([row(jo, 'Jo Example', 'Builder')])), door);
    assert.deepEqual(await answer(d, read({ ...P, id: 'Projects/Fence.md' })), quiet(ready([row(jo, 'Jo Example', 'Builder')])), door);
    assert.deepEqual(await answer(d, read(H)), quiet(ready([row(avery, 'Avery Example', 'Chair')])), door);
    assert.deepEqual(await answer(d, read({ kind: 'area', source, id: work })), quiet(ready([])), door);
  }
  const unread = { rpc: { thrown: 'Could not load relationships. Try again shortly.' }, tool: { isError: true, answer: 'Could not load relationships. Try again shortly.' } };
  for (const target of [{ ...P, id: 'project-nope' }, { ...P, kind: 'area' }, { ...H, source: 'other' }]) {
    assert.deepEqual(await answer(d, d.rpc('readRelationships', target)), logged(unread.rpc, 'warn GTD relationships_read invalid_source'));
    assert.deepEqual(await answer(d, d.tool('gtd_list_relationships', target)), logged(unread.tool, 'warn GTD relationships_read invalid_source'));
  }
  out.listings = true;
  const change = (target: object, changes: object[], requestId = randomUUID()) => answer(d, d.tool('gtd_update_relationships', { ...target, requestId, changes }));
  // Applied by Person ID; repeating the request answers its first outcome; the same ID for another change conflicts.
  const requestId = randomUUID();
  const applied = await change(P, [{ person: id(sam), operation: 'set', role: 'Painter' }], requestId);
  assert.deepEqual(applied, quiet({ outcome: 'applied', relationships: [row(jo, 'Jo Example', 'Builder'), row(sam, 'Sam Example', 'Painter')] }));
  assert.deepEqual(await change(P, [{ person: id(sam), operation: 'set', role: 'Painter' }], requestId), applied);
  assert.deepEqual(await change(P, [{ person: id(sam), operation: 'remove' }], requestId), quiet({ outcome: 'not_saved', reason: 'conflict' }));
  assert.deepEqual(await change(P, [{ person: sam, operation: 'set', role: 'Painter' }]), quiet({ outcome: 'unchanged', relationships: [row(jo, 'Jo Example', 'Builder'), row(sam, 'Sam Example', 'Painter')] }));
  assert.deepEqual(await change(P, [{ person: id(sam), operation: 'remove' }, { person: jo, operation: 'set', role: 'Lead builder' }]),
    quiet({ outcome: 'applied', relationships: [row(jo, 'Jo Example', 'Lead builder')] }));
  // The same person twice, by ID and path: invalid. A note outside the People folder.
  assert.deepEqual(await change(P, [{ person: id(jo), operation: 'remove' }, { person: jo, operation: 'set', role: 'Builder' }]),
    quiet({ outcome: 'not_saved', reason: 'invalid' }));
  out.clear();
  assert.deepEqual(await change(P, [{ person: 'Other/Someone.md', operation: 'set', role: 'Helper' }]), quiet({ outcome: 'not_saved', reason: 'outside_people_folder' }));
  assert.deepEqual(out.made(), []);
  // A note GTD has not seen: GTD reads the People folder first. Missing from it; there now; the listing incomplete.
  const caller = new AbortController();
  const listed = await timeouts(t, () => answer(d, d.tool('gtd_update_relationships', { ...P, requestId: randomUUID(),
    changes: [{ person: 'People/Kit Example.md', operation: 'set', role: 'Helper' }] }, 'thr_caller', caller.signal)));
  assert.deepEqual(listed, { value: quiet({ outcome: 'not_saved', reason: 'person_missing' }), timeouts: [30_000] });
  // Obsidian is asked for the People folder's notes with their ID and contact reference only, under the caller's signal.
  assert.deepEqual(out.made(), [['vaultInventory', { vaultId: source, root: '', folders: ['People'], metadataFolders: ['People'], metadataDepth: 1,
    fields: ['id', 'contact_id'] }]]);
  caller.abort();
  assert.equal(out.calls[0]!.signal!.aborted, true);
  d.installation.notes.set('People/Kit Example.md', '');
  const kit = await change(P, [{ person: 'People/Kit Example.md', operation: 'set', role: 'Helper' }]);
  assert.equal(kit.answer.outcome, 'applied');
  const kitId = kit.answer.relationships.at(-1).person;
  assert.match(kitId, /^person-[0-9a-f-]{36}$/);
  assert.deepEqual(kit, quiet({ outcome: 'applied', relationships: [row(jo, 'Jo Example', 'Lead builder'), { person: kitId, name: 'Kit Example', notePath: 'People/Kit Example.md', role: 'Helper' }] }));
  d.installation.incomplete = true;
  assert.deepEqual(await change(P, [{ person: 'People/Lee Example.md', operation: 'set', role: 'Helper' }]), quiet({ outcome: 'not_saved', reason: 'unavailable' }));
  d.installation.incomplete = false;
  // Obsidian unreachable for that listing: unavailable, with a line.
  d.installation.offline = true;
  assert.deepEqual(await change(P, [{ person: 'People/Lee Example.md', operation: 'set', role: 'Helper' }]),
    logged({ outcome: 'not_saved', reason: 'unavailable' }, 'warn GTD relationships_write source_unavailable'));
  d.installation.offline = false;
  // An owner GTD does not have, or a folder Area: invalid, with a line.
  for (const target of [{ ...P, id: 'project-nope' }, { kind: 'area', source, id: 'Areas/Folder' }])
    assert.deepEqual(await change(target, [{ person: id(jo), operation: 'remove' }]),
      logged({ outcome: 'not_saved', reason: 'invalid' }, 'warn GTD relationships_write invalid_source'));
  // A cancelled call: the outcome of the change, which needs no listing.
  assert.deepEqual(await answer(d, d.tool('gtd_update_relationships', { ...H, requestId: randomUUID(), changes: [{ person: id(avery), operation: 'remove' }] }, 'thr_caller', aborted())),
    quiet({ outcome: 'applied', relationships: [] }));
  // Roles reach the note through the projection, as before.
  await d.installation.projected();
  assert.equal(d.installation.notes.get('Areas/Home.md'), table([]) + '\n## TODO\n\n');
  assert.match(d.installation.notes.get('Projects/Fence.md')!, /\n\n## Relationships\n\n\| Person \| Role \|\n\| --- \| --- \|\n\| \[\[People\/Jo Example\]\] \| Lead builder \|\n\| \[\[People\/Kit Example\]\] \| Helper \|\n\n## TODO\n\n$/);
});

test('every People door after GTD has begun to shut down', held, async t => {
  const { d, out, id, fence } = await people(t);
  const A = { source, id: id(avery) };
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources: [{ title: 'Board', url: 'https://example.org/profile/avery' }] });
  // Hold one bio save open in Obsidian, then begin shutdown.
  const draftId = (await d.rpc('draftPersonBio', A)).draftId;
  const page = await d.rpc('readPerson', A);
  out.hold('savePersonBio');
  const holding = d.rpc('savePersonBio', { ...A, draftId, text: 'A synthetic bio.', operationId: '00000000-0000-4000-8000-000000000401' });
  for (let tries = 0; tries < 100 && !out.calls.some(call => call.method === 'savePersonBio'); tries++) await setImmediate();
  const disposing = d.dispose();
  await setImmediate();
  d.logs();
  out.clear();
  const P = { kind: 'project', source, id: fence };
  const ids = (n: number) => ({ operationId: `00000000-0000-4000-8000-00000000041${n}`, attachmentOperationId: `00000000-0000-4000-8000-00000000042${n}` });
  const results = {
    readPerson: await answer(d, d.rpc('readPerson', A)),
    gtd_read_person: await answer(d, d.tool('gtd_read_person', A)),
    readPersonPortrait: await answer(d, d.rpc('readPersonPortrait', A)),
    listPeople: await answer(d, d.rpc('listPeople', { offset: 2 })),
    gtd_list_people: await answer(d, d.tool('gtd_list_people', { offset: 2 })),
    resolvePeople: await answer(d, d.plugin('resolvePeople', { links: ['People/Jo Example'] })),
    listPersonRelationships: await answer(d, d.rpc('listPersonRelationships', { source, id: id(sam) })),
    gtd_list_person_relationships: await answer(d, d.tool('gtd_list_person_relationships', { source, id: id(sam) })),
    draftPersonBio: await answer(d, d.rpc('draftPersonBio', A)),
    gtd_draft_person_bio: await answer(d, d.tool('gtd_draft_person_bio', A)),
    savePersonBio: await answer(d, d.rpc('savePersonBio', { ...A, draftId, text: 'A synthetic bio.', operationId: '00000000-0000-4000-8000-000000000402' })),
    lookupPersonAvatar: await answer(d, d.rpc('lookupPersonAvatar', A)),
    gtd_lookup_person_avatar: await answer(d, d.tool('gtd_lookup_person_avatar', { ...A, organization: '' })),
    savePersonAvatar: await answer(d, d.rpc('savePersonAvatar', { ...A, ...ids(1), expectedHash: 'a'.repeat(64), selection: { kind: 'image', base64: png } })),
    gtd_save_person_avatar: await answer(d, d.tool('gtd_save_person_avatar', { ...A, ...ids(2), expectedHash: 'a'.repeat(64), selection: { kind: 'image', base64: png } })),
    readRelationships: await answer(d, d.rpc('readRelationships', P)),
    gtd_list_relationships: await answer(d, d.tool('gtd_list_relationships', P)),
    gtd_update_relationships: await answer(d, d.tool('gtd_update_relationships', { ...P, requestId: randomUUID(), changes: [{ person: id(sam), operation: 'set', role: 'Painter' }] })),
  };
  const lookupCalls = { made: out.calls.map((call, n) => [call.method, call.input.references, out.abortedAtCall[n]]), fetched: out.fetched.map(f => new URL(f.url).hostname), pages: out.pages.length, seeds: out.seeds.length };
  out.release();
  await holding;
  await disposing;
  assert.deepEqual(results, {
    // Reads answer from GTD's copy.
    readPerson: quiet(page),
    gtd_read_person: quiet({ ...page, avatar: { path: page.avatar.path, source: page.avatar.source } }),
    readPersonPortrait: quiet({ mime: 'image/png', base64: png }),
    listPeople: quiet({ source, people: [{ id: id(sam), notePath: sam, name: 'Sam Example' }], nextOffset: null }),
    gtd_list_people: quiet({ source, people: [{ id: id(sam), notePath: sam, name: 'Sam Example' }], nextOffset: null }),
    resolvePeople: quiet({ source, people: [{ link: 'People/Jo Example', id: id(jo), name: 'Jo Example', href: href(id(jo)) }] }),
    listPersonRelationships: quiet({ relationships: [] }),
    gtd_list_person_relationships: quiet({ relationships: [] }),
    // The panel's draft keeps its answer; the tool says why there is no draft. Neither asks anything.
    draftPersonBio: quiet({ outcome: 'unavailable' }),
    gtd_draft_person_bio: quiet({ isError: true, answer: 'GTD is shutting down, so no bio was drafted. Try again once GTD is running.' }),
    savePersonBio: quiet({ thrown: 'GTD cancelled.' }),
    lookupPersonAvatar: quiet({ thrown: 'Could not start a photo search for this People note.' }),
    // The tool's lookup is refused before it asks anything, in words.
    gtd_lookup_person_avatar: quiet({ isError: true, answer: 'GTD is shutting down, so the photo search was stopped. Search again once GTD is running.' }),
    savePersonAvatar: quiet({ thrown: 'GTD cancelled.' }),
    gtd_save_person_avatar: quiet({ isError: true, answer: 'GTD is shutting down, so the photo was not saved. Check the People note before trying again.' }),
    readRelationships: quiet({ state: 'ready', peopleFolder: 'People', relationships: [{ person: id(jo), name: 'Jo Example', notePath: jo, role: 'Builder' }] }),
    gtd_list_relationships: quiet({ state: 'ready', peopleFolder: 'People', relationships: [{ person: id(jo), name: 'Jo Example', notePath: jo, role: 'Builder' }] }),
    gtd_update_relationships: quiet({ isError: true, answer: 'GTD is shutting down, so the relationships were not changed. Repeat the request with the same request ID once GTD is running.' }),
  });
  // No draft and no photo search asks Obsidian or any outside service.
  assert.deepEqual(lookupCalls, { made: [], fetched: [], pages: 0, seeds: 0 });
});

test('a photo search running when GTD begins to shut down sends nothing more and answers in words', held, async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  // The first linked page is read and held; GTD begins to shut down meanwhile.
  let reached!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { reached = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  out.beforePublicRead = async () => { out.beforePublicRead = undefined; reached(); await held; };
  const search = answer(d, d.tool('gtd_lookup_person_avatar', { ...A, organization: '' }));
  await reading;
  // Gravatar and the image search were asked at the same moment; their requests are recorded once the stand-in takes them.
  await setImmediate();
  const sent = { pages: out.pages.length, fetched: out.fetched.length, obsidian: out.calls.length };
  assert.deepEqual(sent, { pages: 2, fetched: 2, obsidian: 1 });
  const disposing = d.dispose();
  await setImmediate();
  release();
  assert.deepEqual(await search, quiet({ isError: true, answer: 'GTD is shutting down, so the photo search was stopped. Search again once GTD is running.' }));
  await disposing;
  // Nothing was sent after that moment: no portrait from the page, no other request.
  assert.deepEqual({ pages: out.pages.length, fetched: out.fetched.length, obsidian: out.calls.length }, sent);
  assert.deepEqual(out.pages.map(page => page.kind), ['html', 'html']);
});

test('a bio draft or photo search while GTD shuts down leaves GTD\'s copy of the profile as it was', held, async t => {
  const { d, out, id, fence } = await people(t);
  const A = { source, id: id(avery) };
  const before = await d.rpc('readPerson', A);
  // The note changed in Obsidian since GTD copied it: a read of it now would bring the copy up to date.
  d.installation.notes.set(avery, averyNote.replace('Example Guild', 'Example Rowing Club'));
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources: [{ title: 'Board', url: 'https://example.org/profile/avery' }] });
  // Both read the note, and Obsidian's answers arrive just as GTD has begun to shut down.
  out.hold('readPerson');
  const search = answer(d, d.tool('gtd_lookup_person_avatar', { ...A, organization: '' }));
  const draft = answer(d, d.tool('gtd_draft_person_bio', A));
  for (let tries = 0; tries < 200 && out.calls.filter(call => call.method === 'readPerson').length < 2; tries++) await setImmediate();
  // A thread start holds GTD's drain open, so its copy can be read after.
  let releaseWrite!: () => void, reached!: () => void;
  const writing = new Promise<void>(resolve => { releaseWrite = resolve; });
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  d.threads.onSpawn = async () => { reached(); await writing; };
  const holding = d.rpc('newThread', { source, id: fence, requestId: randomUUID() });
  await arrived;
  const disposing = d.dispose();
  await setImmediate();
  out.release();
  const stopped = { search: await search, draft: await draft };
  const after = await d.rpc('readPerson', A);
  releaseWrite();
  await holding;
  await disposing;
  assert.deepEqual(stopped, {
    search: quiet({ isError: true, answer: 'GTD is shutting down, so the photo search was stopped. Search again once GTD is running.' }),
    draft: quiet({ isError: true, answer: 'GTD is shutting down, so no bio was drafted. Try again once GTD is running.' }) });
  // GTD's copy is the one it had: the same organisation and version.
  assert.deepEqual(after, before);
  assert.equal(before.organization, 'Example Guild');
});

test('a photo save whose candidate image is being fetched when GTD begins to shut down is not saved, and nothing reaches Obsidian', held, async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const found = await d.tool('gtd_lookup_person_avatar', { ...A, organization: '' });
  const brave = found.candidates.find((candidate: { provider: string }) => candidate.provider === 'brave');
  out.clear();
  out.fetchHonoursAbort = true;
  let reached!: () => void, release!: () => void;
  const fetching = new Promise<void>(resolve => { reached = resolve; });
  const fetched = new Promise<void>(resolve => { release = resolve; });
  out.beforeFetch = async () => { reached(); await fetched; };
  const ids = { operationId: '00000000-0000-4000-8000-000000000431', attachmentOperationId: '00000000-0000-4000-8000-000000000432' };
  const saving = answer(d, d.tool('gtd_save_person_avatar', { ...A, ...ids, expectedHash: found.version,
    selection: { kind: 'candidate', candidateId: brave.id } }));
  await fetching;
  // The save was admitted, so GTD's shutdown waits for it.
  const disposing = d.dispose();
  await setImmediate();
  release();
  assert.deepEqual(await saving, quiet({ ...ids, outcome: 'not_saved', reason: 'unavailable' }));
  await disposing;
  assert.deepEqual(out.made(), []);
});

test('the bio research GTD runs: what its hidden thread is given, and each call\'s time', async t => {
  const out = new Outside();
  const d = await doors(i => {
    out.vault = i;
    i.folders.push('People');
    i.notes.set(avery, averyNote);
    i.attachments.set(averyPhoto, Buffer.from(png, 'base64'));
  }, { rpc: out.rpc as never, dependencies: { avatarFetch: out.avatarFetch as typeof fetch, publicRead: out.publicRead } });
  t.after(() => d.dispose());
  const personId = (await d.rpc('listPeople', {})).people[0].id;
  out.clear();
  d.threads.helperOutput = JSON.stringify({ outcome: 'draft', text: 'A synthetic draft.', sources: [{ title: 'Board', url: 'https://example.org/profile/avery' }] });
  const drafted = await timeouts(t, () => answer(d, d.rpc('draftPersonBio', { source, id: personId })));
  assert.deepEqual({ ...drafted.value, answer: { ...drafted.value.answer, draftId: 'ID' } },
    quiet({ outcome: 'draft', text: 'A synthetic draft.', sources: [{ title: 'Board', url: 'https://example.org/profile/avery' }], draftId: 'ID' }));
  // The note read, the research's 75 seconds, then each call to BB's own limit (Plan 074): the personal project, the start
  // and the output, and the stop and the archive, each 5 seconds as before, within a limit of the same.
  assert.deepEqual(drafted.timeouts, [15_000, 75_000, 15_000, 30_000, 15_000, 5000, 5000, 5000, 5000]);
  // The hidden thread is given the name, the public affiliation, and each public link with what its page says of the person.
  assert.equal(d.threads.spawned.length, 1);
  const { title, pluginMetadata, prompt } = d.threads.spawned[0]!;
  assert.deepEqual([title, pluginMetadata], ['Research a People bio', { personBioResearch: true }]);
  const seed = JSON.parse(prompt.split('\n\n').at(-1)!);
  assert.deepEqual(seed, { name: 'Avery Example', affiliation: 'Example Garden Society', references: [
    { url: 'https://example.org/profile/avery', title: 'Avery Example | Board', description: '', excerpt: 'Avery Example | Board' },
    { url: 'https://example.net/avery', title: 'Somebody else', description: '', excerpt: 'Somebody else' }] });
  assert.deepEqual(out.pages, [{ url: 'https://example.org/profile/avery', kind: 'html' }, { url: 'https://example.net/avery', kind: 'html' }]);
  assert.doesNotMatch(prompt, /example\.test|session=synthetic|127\.0\.0\.1|Example Guild/);
  assert.deepEqual(d.threads.archived().length, 1);
});

// Answers the independent review found unpinned. Added after the move; each also passes on the code before it.

test('the bio tool shows him his text again after a save not saved: to save again where that may work, otherwise to copy (Plan 072)', held, async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const harness = d.installation.host.harness;
  const sources = [{ title: 'Board', url: 'https://example.org/profile/avery' }];
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources });
  /** Runs the tool, answering each form it opens in turn; returns each form's payload and the tool's answer. */
  const run = async (replies: ((id: string) => void)[]) => {
    const call = answer(d, toolParts(d, 'gtd_draft_person_bio', A));
    const shown: unknown[] = [];
    let last: string | undefined;
    for (const reply of replies) {
      let pending;
      for (let tries = 0; tries < 400 && !(pending = harness.inspection.pendingInteractions.find(p => p.id !== last)); tries++) await setImmediate();
      assert.ok(pending, 'Expected a review form');
      shown.push({ title: pending.title, rendererId: pending.rendererId, payload: pending.payload });
      last = pending.id;
      reply(pending.id);
    }
    const result = await call;
    assert.deepEqual(harness.inspection.pendingInteractions, [], 'no form is left open');
    return { shown, result };
  };
  const submit = (text: string) => (id: string) => harness.behavior.submitInteraction(id, text);
  const close = (id: string) => harness.behavior.cancelInteraction(id);
  const title = `Bio for ${id(avery)}`;
  const form = (text: string, notSaved?: object) => ({ title, rendererId: 'person-bio', payload: { text, sources, ...(notSaved && { notSaved }) } });
  const answers: object[] = [{ outcome: 'not_saved', reason: 'busy' }, { outcome: 'not_saved', reason: 'busy' }];
  out.obsidian = call => call.method === 'savePersonBio' && answers.length ? { operationId: call.input.operationId, ...answers.shift() } : undefined;
  // Busy twice: he is shown the text he submitted each time, with the answer; the third save is saved.
  out.clear();
  const busy = await run([submit('His first synthetic bio.'), submit('His second synthetic bio.'), submit('His third synthetic bio.')]);
  const ops = out.made().filter(([method]) => method === 'savePersonBio').map(([, input]) => input.operationId);
  assert.deepEqual(busy, { shown: [form('A synthetic draft.'),
    form('His first synthetic bio.', { operationId: ops[0], outcome: 'not_saved', reason: 'busy' }),
    form('His second synthetic bio.', { operationId: ops[1], outcome: 'not_saved', reason: 'busy' })],
  result: quiet({ parts: [{ operationId: ops[2], outcome: 'saved_locally_pending_sync' }] }) });
  assert.deepEqual(out.made().filter(([method]) => method === 'savePersonBio').map(([, input]) => input.bio),
    ['His first synthetic bio.', 'His second synthetic bio.', 'His third synthetic bio.']);
  assert.equal(new Set(ops).size, 3);
  // Busy, then he cancels the form that offers to save again: not saved, as any cancel.
  answers.push({ outcome: 'not_saved', reason: 'busy' });
  assert.deepEqual((await run([submit('His synthetic bio.'), close])).result, quiet({ parts: [{ outcome: 'not_saved' }] }));
  // Changed, then uncertain: a form shows his text to copy with the answer, and only once he closes it does the tool answer.
  for (const reply of [{ outcome: 'not_saved', reason: 'changed' }, { outcome: 'uncertain' }]) {
    answers.push(reply);
    out.clear();
    const shown = await run([submit('His synthetic bio.'), close]);
    const [op] = out.made().filter(([method]) => method === 'savePersonBio').map(([, input]) => input.operationId);
    assert.deepEqual(shown, { shown: [form('A synthetic draft.'), form('His synthetic bio.', { operationId: op, ...reply })],
      result: quiet({ parts: [{ operationId: op, ...reply }] }) });
  }
  // A form showing an answer that fails: the answer stands, with a line.
  answers.push({ outcome: 'not_saved', reason: 'changed' });
  const requestInput = d.installation.host.bb.ui.requestInput.bind(d.installation.host.bb.ui);
  let opened = 0;
  const mock = t.mock.method(d.installation.host.bb.ui, 'requestInput', async (...args: Parameters<typeof requestInput>) => {
    if (++opened === 2) throw new Error('PRIVATE_FORM_SENTINEL');
    return requestInput(...args);
  });
  const failed = await run([submit('His synthetic bio.')]);
  mock.mock.restore();
  assert.deepEqual(failed.result, logged({ parts: [{ operationId: failed.result.answer.parts[0].operationId, outcome: 'not_saved', reason: 'changed' }] },
    'warn GTD person_bio_review unavailable'));
  // His text is in no answer and no line.
  assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /PRIVATE_|Avery|synthetic bio/);
});

test('the bio tool when GTD begins to shut down while the owner reviews the draft', held, async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const harness = d.installation.host.harness;
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources: [{ title: 'Board', url: 'https://example.org/profile/avery' }] });
  out.clear();
  const call = answer(d, toolParts(d, 'gtd_draft_person_bio', A));
  let pending;
  for (let tries = 0; tries < 200 && !(pending = harness.inspection.pendingInteractions[0]); tries++) await setImmediate();
  assert.ok(pending, 'Expected the review form');
  // The host closes the open form as GTD stops: the review saves nothing, says so, and writes no line.
  const disposing = d.dispose();
  assert.deepEqual(await call, quiet({ parts: [{ outcome: 'not_saved' }] }));
  assert.deepEqual(harness.inspection.pendingInteractions, []);
  assert.deepEqual(out.made().map(([method]) => method), ['readPerson']);
  await disposing;
});

test('a role change whose People listing was made under settings that have since changed', async t => {
  const { d, out, fence } = await people(t);
  const P = { kind: 'project', source, id: fence };
  d.installation.notes.set('People/Lee Example.md', '');
  out.listings = true;
  out.hold('vaultInventory');
  const changing = answer(d, d.tool('gtd_update_relationships', { ...P, requestId: randomUUID(),
    changes: [{ person: 'People/Lee Example.md', operation: 'set', role: 'Helper' }] }));
  for (let tries = 0; tries < 200 && !out.calls.some(call => call.method === 'vaultInventory'); tries++) await setImmediate();
  await d.installation.host.harness.behavior.setSettings({ automaticReactivation: true });
  out.release();
  // Refused as unavailable, with a line; GTD does not take in the listing, so the new note has no Person.
  assert.deepEqual(await changing, logged({ outcome: 'not_saved', reason: 'unavailable' }, 'warn GTD relationships_write source_unavailable'));
  out.listings = false;
  const listed = (await d.rpc('listPeople', {})).people as { notePath: string }[];
  assert.equal(listed.some(row => row.notePath === 'People/Lee Example.md'), false);
});

test('GTD keeps the 64 newest bio drafts; an older one is refused as expired', held, async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources: [{ title: 'Board', url: 'https://example.org/profile/avery' }] });
  const drafts: string[] = [];
  for (let n = 0; n < 65; n++) drafts.push((await d.rpc('draftPersonBio', A)).draftId);
  const save = (draftId: string) => d.rpc('savePersonBio', { ...A, draftId, text: 'A synthetic bio.', operationId: randomUUID() });
  const oldest = await save(drafts[0]!);
  assert.deepEqual(oldest, { operationId: oldest.operationId, outcome: 'not_saved', reason: 'expired' });
  assert.equal((await save(drafts[1]!)).outcome, 'saved_locally_pending_sync');
});

test('both role doors say when the Relationships table is not updated in Obsidian', async t => {
  const { d, id, fence } = await people(t);
  const P = { kind: 'project', source, id: fence };
  d.installation.notes.set('Projects/Fence.md', d.installation.notes.get('Projects/Fence.md')!.replace('| Builder |', '| Builder (edited in Obsidian) |'));
  assert.equal((await d.tool('gtd_update_relationships', { ...P, requestId: randomUUID(), changes: [{ person: id(sam), operation: 'set', role: 'Painter' }] })).outcome, 'applied');
  // The projection holds the table it finds edited; wait for the hold.
  for (let tries = 0; tries < 400 && !(await d.rpc('readRelationships', P)).notUpdated; tries++) await new Promise(resolve => setTimeout(resolve, 10));
  d.logs();
  const rows = [{ person: id(jo), name: 'Jo Example', notePath: jo, role: 'Builder' }, { person: id(sam), name: 'Sam Example', notePath: sam, role: 'Painter' }];
  const expected = { state: 'ready', peopleFolder: 'People', relationships: rows, notUpdated: { id: fence, reason: 'relationships_edited' } };
  assert.deepEqual(await answer(d, d.rpc('readRelationships', P)), quiet(expected));
  assert.deepEqual(await answer(d, d.tool('gtd_list_relationships', P)), quiet(expected));
});

/** Waits until `ready` holds, as GTD's calls arrive at the stand-ins. */
async function until(ready: () => boolean) {
  for (let turn = 0; !ready(); turn++) { assert.ok(turn < 1000, 'the call did not arrive'); await setImmediate(); }
}
/** How far on the test's clock is, so each People check is five minutes after the last. */
let later = 0;
/** The minute's run five minutes on: its People check copies each People note whose version changed. */
async function peopleCheck(t: TestContext, d: Doors) {
  later += 6 * 60_000;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + later });
  try { await d.installation.host.harness.behavior.runSchedule('production-action-delivery'); await d.installation.projected(); }
  finally { t.mock.timers.reset(); }
}

test('a photo search or bio draft whose note read passes 15 seconds answers in words with one line, and asks nothing more', held, async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const clock = limitClock(t, [15_000]);
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources: [] });
  // Obsidian never answers the note read.
  out.hold('readPerson');
  t.after(() => out.release());
  const reached = 'warn GTD time_limit service=obsidian operation=readPerson';
  const search = answer(d, d.rpc('lookupPersonAvatar', A));
  await until(() => out.calls.length === 1);
  clock.run(15_000, 0);
  assert.deepEqual(await search, logged({ thrown: 'Could not start a photo search for this People note.' }, reached));
  const tool = toolParts(d, 'gtd_lookup_person_avatar', A);
  await until(() => out.calls.length === 2);
  clock.run(15_000, 1);
  assert.deepEqual(await tool, { isError: true, parts: ['Could not start a photo search.'] });
  assert.deepEqual(d.logs().map(line), [reached]);
  const draft = answer(d, d.rpc('draftPersonBio', A));
  await until(() => out.calls.length === 3);
  clock.run(15_000, 2);
  assert.deepEqual(await draft, logged({ outcome: 'unavailable' }, reached));
  // Each note was read once, with its own 15 seconds, and nothing went to a photo service, a public page or the research.
  assert.deepEqual(out.made().map(([method]) => method), ['readPerson', 'readPerson', 'readPerson']);
  assert.deepEqual(clock.set(), [15_000, 15_000, 15_000]);
  assert.deepEqual([out.fetched, out.pages, out.seeds], [[], [], []]);
});

test('a bio save whose 45 seconds pass is uncertain, not cancelled and sent once; the next People check shows whether it landed', held, async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const clock = limitClock(t, [45_000]);
  out.research = async () => ({ outcome: 'draft', text: 'A synthetic draft.', sources: [{ title: 'Board', url: 'https://example.org/profile/avery' }] });
  const reached = 'warn GTD time_limit service=obsidian operation=savePersonBio';
  const shown = (page: { bio?: string; version: string }) => [page.bio, page.version];
  // GTD's copy as the People check leaves it.
  await peopleCheck(t, d);
  const before = shown(await d.rpc('readPerson', A));
  for (const [n, lands] of [[0, false], [1, true]] as const) {
    const { draftId } = await d.rpc('draftPersonBio', A);
    d.logs();
    out.clear();
    // Obsidian does not answer within 45 seconds; the save lands afterwards, or fails.
    out.hold('savePersonBio');
    const operationId = `00000000-0000-4000-8000-00000000030${n}`;
    const save = answer(d, d.rpc('savePersonBio', { ...A, draftId, text: 'A synthetic bio.', operationId }));
    await until(() => out.calls.length === 1);
    clock.run(45_000, n);
    assert.deepEqual(await save, logged({ operationId, outcome: 'uncertain' }, reached));
    // GTD stops waiting; the save itself is not cancelled.
    assert.equal(out.calls[0]!.signal!.aborted, false);
    // Until the People check, the page shows GTD's copy as it was.
    assert.deepEqual(shown(await d.rpc('readPerson', A)), before);
    if (!lands) out.obsidian = call => call.method === 'savePersonBio' ? new Error('Synthetic failure') : undefined;
    out.release();
    if (lands) await until(() => d.installation.notes.get(avery)!.includes('A synthetic bio.'));
    else await setImmediate();
    out.obsidian = undefined;
    await peopleCheck(t, d);
    assert.deepEqual(shown(await d.rpc('readPerson', A)), lands ? ['A synthetic bio.', sha(d.installation.notes.get(avery)!)] : before);
    // Sent once; and a new draft is not held back by the uncertain save.
    assert.deepEqual(out.made().filter(([method]) => method === 'savePersonBio').length, 1);
    assert.equal((await d.rpc('draftPersonBio', A)).outcome, 'draft');
  }
});

test('a photo save whose 45 seconds pass is uncertain, not cancelled and sent once, before or after its attachment lands, or landing late', held, async t => {
  const { d, out, id } = await people(t);
  const A = { source, id: id(avery) };
  const clock = limitClock(t, [45_000]);
  const reached = 'warn GTD time_limit service=obsidian operation=savePersonAvatar';
  const shown = async () => { const page = await d.rpc('readPerson', A); return [page.avatar?.path, page.version]; };
  await peopleCheck(t, d);
  const before = await shown();
  const attachments = () => [...d.installation.attachments.keys()].sort();
  const kept = attachments();
  const landed = `People/avatar-${sha(Buffer.from(jpeg, 'base64'))}.jpg`;
  // A photo other than Avery's own, so the one it saves is a file of its own (the Obsidian plugin names a photo by its bytes).
  const other = Buffer.from(png, 'base64'); other[43]! ^= 1;
  const alone = `People/avatar-${sha(other)}.png`;
  // 1. Nothing is written: the limit runs out before the attachment, and the save then fails. 2. The attachment lands, and the limit runs out at the
  // note write, which never happens. 3. Both land after the limit has run out.
  for (const [n, order] of [[0, 'before_attachment'], [1, 'after_attachment'], [2, 'late']] as const) {
    d.logs();
    out.clear();
    if (order === 'after_attachment') out.obsidian = call => {
      if (call.method !== 'savePersonAvatar') return undefined;
      d.installation.attachments.set(alone, other);
      return new Promise(() => {});
    };
    else out.hold('savePersonAvatar');
    const ids = { operationId: `00000000-0000-4000-8000-00000000031${n}`, attachmentOperationId: `00000000-0000-4000-8000-00000000032${n}` };
    const save = answer(d, d.rpc('savePersonAvatar', { ...A, ...ids, expectedHash: before[1],
      selection: { kind: 'image', base64: order === 'late' ? jpeg : other.toString('base64') } }));
    await until(() => out.calls.length === 1);
    clock.run(45_000, n);
    // Unconfirmed, with both of Obsidian's receipts to inspect, and one line. GTD stops waiting; the save is not cancelled.
    assert.deepEqual(await save, logged({ ...ids, outcome: 'uncertain' }, reached));
    assert.equal(out.calls[0]!.signal!.aborted, false);
    assert.deepEqual(await shown(), before);
    if (order === 'before_attachment') out.obsidian = call => call.method === 'savePersonAvatar' ? new Error('Synthetic failure') : undefined;
    out.release();
    await setImmediate();
    out.obsidian = undefined;
    if (order === 'late') await until(() => d.installation.attachments.has(landed));
    await peopleCheck(t, d);
    assert.deepEqual(out.made().filter(([method]) => method === 'savePersonAvatar').length, 1);
    // An attachment whose note write never happened is not the person's photo; it is left in the vault for the owner.
    if (order === 'before_attachment') assert.deepEqual([await shown(), attachments()], [before, kept]);
    if (order === 'after_attachment') assert.deepEqual([await shown(), attachments()], [before, [...kept, alone].sort()]);
    if (order === 'late') assert.deepEqual(await shown(), [landed, sha(d.installation.notes.get(avery)!)]);
  }
});

test('a role change whose People listing passes 30 seconds is not saved, with one line, and the listing is not repeated', held, async t => {
  const { d, out, fence } = await people(t);
  const clock = limitClock(t, [30_000]);
  out.listings = true;
  // Obsidian never answers the People listing.
  out.hold('vaultInventory');
  t.after(() => out.release());
  const change = d.tool('gtd_update_relationships', { kind: 'project', source, id: fence, requestId: randomUUID(),
    changes: [{ person: 'People/Kit Example.md', operation: 'set', role: 'Helper' }] });
  await until(() => out.calls.length === 1);
  clock.run(30_000, 0);
  assert.deepEqual(await answer(d, change), logged({ outcome: 'not_saved', reason: 'unavailable' }, 'warn GTD time_limit service=obsidian operation=vaultInventory'));
  assert.deepEqual([out.made().map(([method]) => method), clock.set()], [['vaultInventory'], [30_000]]);
  // Nothing changed in GTD.
  assert.deepEqual((await d.tool('gtd_list_relationships', { kind: 'project', source, id: fence })).relationships.map((row: { notePath: string }) => row.notePath), [jo]);
});
