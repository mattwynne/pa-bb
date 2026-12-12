// Every answer GTD's CLI commands give through the registered CLI, and every answer of `inventoryRevision`, on synthetic
// data: stdout, stderr, the exit code and the log lines, for success in plain and --json form, each refusal, before the
// import, during shutdown, an unknown source, a stale cursor and a page boundary. The answers are pinned in
// cli-doors.pins.json. Only clock figures and generated IDs, with the versions and hashes derived from them, are masked:
// each becomes its first-seen number in its scenario, so the same ID reads the same everywhere it appears.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { doors, limitClock, source, type Doors } from './doors.ts';

type Pin = { exitCode: number; stdout: string; stderr: string; logs: string[] };
const pinsFile = new URL('./cli-doors.pins.json', import.meta.url);
// Set GTD_CLI_PINS_OUT to a path to write the answers there instead of comparing; the committed file is never rewritten.
const out = process.env.GTD_CLI_PINS_OUT;
const pinned: Record<string, Record<string, unknown>> = out ? {} : JSON.parse(readFileSync(pinsFile, 'utf8'));
const written: Record<string, Record<string, unknown>> = {};
process.on('exit', () => { if (out) writeFileSync(out, JSON.stringify(Object.fromEntries(Object.entries(written).sort()), null, 1) + '\n'); });

// A generated ID, or a version or hash derived from generated IDs.
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{64}\b/g;
/** One scenario's answers, masked. */
class Answers {
  private ids = new Map<string, string>();
  readonly answers: Record<string, unknown> = {};
  constructor(readonly d: Doors) {}
  mask(text: string) {
    return text.replace(uuid, id => {
      if (!this.ids.has(id)) this.ids.set(id, `<id${this.ids.size + 1}>`);
      return this.ids.get(id)!;
    }).replace(/"(checkedAt|startedAt|finishedAt|okAt|ms)":\d+/g, '"$1":"<clock>"').replace(/elapsed_ms=\d+/g, 'elapsed_ms=<clock>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<clock>');
  }
  /** Run one command through the registered CLI, as `bb gtd` does, and record its answer under `name`. */
  async cli(name: string, argv: string[], context: { signal?: AbortSignal; threadId?: string } = {}) {
    assert.ok(!(name in this.answers), name);
    const result = await this.d.installation.host.harness.behavior.runCli(argv, context);
    const pin: Pin = { exitCode: result.exitCode, stdout: this.mask(result.stdout ?? ''), stderr: this.mask(result.stderr ?? ''),
      logs: this.d.logs().map(line => this.mask(line)) };
    this.answers[name] = pin;
    return result;
  }
  /** Record the panel's `inventoryRevision` answer under `name`. */
  async revision(name: string) {
    assert.ok(!(name in this.answers), name);
    const answer = await this.d.rpc('inventoryRevision', null);
    this.answers[name] = { answer: typeof answer === 'string' ? this.mask(answer) : answer, logs: this.d.logs().map(line => this.mask(line)) };
    return answer;
  }
  /** Compare with the pinned answers, or keep them to write. */
  check(scenario: string) {
    if (out) { written[scenario] = this.answers; return; }
    assert.deepEqual(Object.keys(this.answers), Object.keys(pinned[scenario] ?? {}), `${scenario}: the answers pinned`);
    for (const [name, answer] of Object.entries(this.answers)) assert.deepEqual(answer, pinned[scenario]![name], `${scenario}: ${name}`);
  }
}

const json = (result: { stdout?: string }) => JSON.parse(result.stdout ?? 'null');
const emoji = { chooseEmoji: async () => '🌱' };
/** A vault with Areas, a nested Area note, two Contexts, a person and Projects in each status. */
function vault(i: Doors['installation']) {
  i.folders.push('Areas/Work', 'Contexts', 'People');
  i.notes.set('Areas/Home.md', '## TODO\n\n- [ ] Sweep the porch\n- [/] Wash the windows [[Contexts/Errands]]\n');
  i.notes.set('Areas/Work.md', '## Standard\n\nKeep it moving.\n\n## TODO\n\n');
  i.notes.set('Areas/Work/Child.md', '## TODO\n\n');
  i.notes.set('Contexts/Errands.md', '---\ncolor: "#336699"\n---\n');
  i.notes.set('Contexts/Deep Work.md', '');
  i.notes.set('People/Alex Example.md', '# Alex\n');
  i.project('Projects/Paint the fence.md', '## TODO\n\n- [ ] Buy paint [[Contexts/Errands]]\n- [/] Sand the boards\n- [ ] Call Alex\n  - [ ] Find the number\n',
    { area: 'Areas/Home.md' });
  i.project('Projects/Fix the gate.md', '## TODO\n\n');
  i.project('Projects/🎨 Sand the deck.md', '## TODO\n\n- [ ] Rent a sander [[Contexts/Deep Work]]\n');
  i.project('Projects/Someday/Learn the cello.md', '## TODO\n\n- [ ] Find a teacher\n');
  i.project('Projects/Done/Clean the gutters.md', '## TODO\n\n- [x] Clean them\n');
}

test('before a vault is chosen', async t => {
  const d = await doors(vault, { settings: { vaultId: '__none__' } }, false);
  t.after(() => d.dispose());
  const a = new Answers(d);
  await a.cli('catalog status', ['catalog', 'status']);
  await a.cli('catalog check', ['catalog', 'check']);
  await a.cli('ownership status', ['ownership', 'status']);
  await a.cli('ownership sync', ['ownership', 'sync']);
  await a.cli('contexts', ['contexts']);
  await a.cli('actions browse', ['actions', 'browse']);
  await a.cli('actions list', ['actions', 'list', '--kind', 'project', '--source', source, '--id', 'Projects/Fix the gate.md']);
  await a.cli('actions add', ['actions', 'add', '--kind', 'project', '--source', source, '--id', 'Projects/Fix the gate.md', '--text', 'Oil it']);
  await a.cli('prefix-project-emoji', ['prefix-project-emoji', '--source', source, '--id', 'Projects/Fix the gate.md']);
  await a.cli('prefix-active-projects', ['prefix-active-projects', '--limit', '1']);
  await a.cli('area-targets', ['area-targets']);
  await a.cli('areas', ['areas']);
  await a.cli('areas --json', ['areas', '--json']);
  await a.cli('projects', ['projects']);
  await a.cli('projects --json', ['projects', '--json']);
  await a.cli('sources', ['sources']);
  await a.revision('inventoryRevision');
  a.check('no vault');
});

test('before the import', async t => {
  const d = await doors(vault, {}, false);
  t.after(() => d.dispose());
  const a = new Answers(d);
  await a.cli('catalog status', ['catalog', 'status']);
  // Before the import, the check is a dry run of it.
  await a.cli('catalog check', ['catalog', 'check']);
  await a.cli('ownership status', ['ownership', 'status']);
  await a.cli('ownership status --project', ['ownership', 'status', '--project', 'Projects/Fix the gate.md']);
  await a.cli('ownership sync', ['ownership', 'sync']);
  await a.cli('contexts', ['contexts']);
  await a.cli('actions browse', ['actions', 'browse']);
  await a.cli('actions browse --json', ['actions', 'browse', '--json']);
  await a.cli('actions list', ['actions', 'list', '--kind', 'project', '--source', source, '--id', 'Projects/Fix the gate.md']);
  await a.cli('actions add', ['actions', 'add', '--kind', 'project', '--source', source, '--id', 'Projects/Fix the gate.md', '--text', 'Oil it']);
  await a.cli('prefix-project-emoji', ['prefix-project-emoji', '--source', source, '--id', 'Projects/Fix the gate.md']);
  await a.cli('prefix-project-emoji --json', ['prefix-project-emoji', '--source', source, '--id', 'Projects/Fix the gate.md', '--json']);
  await a.cli('prefix-active-projects', ['prefix-active-projects', '--limit', '1']);
  await a.cli('area-targets', ['area-targets']);
  await a.cli('areas', ['areas']);
  await a.cli('projects', ['projects']);
  await a.cli('projects --json', ['projects', '--json']);
  await a.cli('sources', ['sources']);
  await a.cli('sources --json', ['sources', '--json']);
  await a.revision('inventoryRevision');
  a.check('before the import');
});

test('an import that waits', async t => {
  // A companion folder away from its note: the import waits for the owner.
  const d = await doors(i => {
    vault(i);
    i.folders.push('Projects/Done/Fix the gate');
    i.notes.set('Projects/Done/Fix the gate/Sketch.md', '# Sketch\n');
  }, {}, false);
  t.after(() => d.dispose());
  const a = new Answers(d);
  await d.installation.startImport();
  d.logs();
  await a.cli('catalog status', ['catalog', 'status']);
  await a.cli('catalog check', ['catalog', 'check']);
  await a.cli('projects', ['projects']);
  await a.cli('projects --json', ['projects', '--json']);
  await a.cli('prefix-active-projects', ['prefix-active-projects', '--limit', '1']);
  await a.revision('inventoryRevision');
  a.check('import waits');
});

test('the catalog, ownership and request reads after the import', async t => {
  const d = await doors(vault);
  t.after(() => d.dispose());
  const a = new Answers(d);
  await a.cli('catalog status', ['catalog', 'status']);
  await a.cli('catalog check', ['catalog', 'check']);
  await a.cli('ownership status', ['ownership', 'status']);
  await a.cli('ownership status --project', ['ownership', 'status', '--project', 'Projects/Fix the gate.md']);
  await a.cli('ownership status --area', ['ownership', 'status', '--area', 'Areas/Home.md']);
  await a.cli('ownership status --project --source', ['ownership', 'status', '--project', 'Projects/Fix the gate.md', '--source', source]);
  await a.cli('ownership status unknown path', ['ownership', 'status', '--project', 'Projects/Nope.md']);
  await a.cli('ownership status unknown source', ['ownership', 'status', '--project', 'Projects/Fix the gate.md', '--source', 'other']);
  await a.cli('ownership status area path as project', ['ownership', 'status', '--project', 'Areas/Home.md']);
  await a.cli('ownership status --offset', ['ownership', 'status', '--offset', '2']);
  await a.cli('ownership status --offset past the end', ['ownership', 'status', '--offset', '50']);
  await a.cli('ownership status --project --area', ['ownership', 'status', '--project', 'Projects/Fix the gate.md', '--area', 'Areas/Home.md']);
  await a.cli('ownership status --source alone', ['ownership', 'status', '--source', source]);
  await a.cli('ownership status --project --offset', ['ownership', 'status', '--project', 'Projects/Fix the gate.md', '--offset', '1']);
  await a.cli('ownership status --json', ['ownership', 'status', '--project', 'Projects/Fix the gate.md', '--area', 'Areas/Home.md', '--json']);
  await a.cli('ownership sync', ['ownership', 'sync']);
  await a.cli('ownership sync --project', ['ownership', 'sync', '--project', 'Projects/Fix the gate.md']);
  await a.cli('ownership sync --area', ['ownership', 'sync', '--area', 'Areas/Home.md']);
  await a.cli('ownership sync unknown path', ['ownership', 'sync', '--project', 'Projects/Nope.md']);
  await a.cli('ownership sync unknown source', ['ownership', 'sync', '--area', 'Areas/Home.md', '--source', 'other']);
  await a.cli('ownership sync --offset', ['ownership', 'sync', '--offset', '3']);
  await a.cli('ownership sync --project --area', ['ownership', 'sync', '--project', 'Projects/Fix the gate.md', '--area', 'Areas/Home.md']);
  await a.cli('ownership sync --source alone', ['ownership', 'sync', '--source', source]);
  await a.cli('ownership sync --area --offset', ['ownership', 'sync', '--area', 'Areas/Home.md', '--offset', '1']);
  await a.cli('ownership sync aborted', ['ownership', 'sync', '--project', 'Projects/Fix the gate.md'], { signal: AbortSignal.abort() });
  a.check('imported: catalog and ownership');
});

test('a held owner, a page of owners and catalog check findings', async t => {
  const d = await doors(i => {
    vault(i);
    for (let n = 1; n <= 17; n++) i.project(`Projects/Errand ${String(n).padStart(2, '0')}.md`, '## TODO\n\n');
    // An Area GTD cannot read at the import: information for the check.
    i.project('Projects/Plant the bulbs.md', '## TODO\n\n', { area: 'Areas/Garden.md' });
  });
  t.after(() => d.dispose());
  const a = new Answers(d);
  await a.cli('catalog check, information', ['catalog', 'check']);
  await a.cli('ownership status, first page', ['ownership', 'status']);
  await a.cli('ownership status, next page', ['ownership', 'status', '--offset', '16']);
  await a.cli('ownership sync, first page', ['ownership', 'sync']);
  await a.cli('ownership sync, next page', ['ownership', 'sync', '--offset', '16']);
  // A Project note deleted, then one whose title another note takes: problems for the check. Problems are listed in
  // the order of the Projects' generated IDs, so each is pinned alone.
  const note = d.installation.notes.get('Projects/Errand 01.md')!;
  d.installation.notes.delete('Projects/Errand 01.md');
  await a.cli('catalog check, a note missing', ['catalog', 'check']);
  d.installation.notes.set('Projects/Errand 01.md', note);
  d.installation.notes.set('Projects/Someday/Errand 02.md', '## TODO\n\n');
  await a.cli('catalog check, a title taken', ['catalog', 'check']);
  await a.cli('catalog status, an Area not read', ['catalog', 'status']);
  // A rename Obsidian cannot take yet waits for it.
  const gate = json(await d.installation.host.harness.behavior.runCli(['projects', '--json'])).projects
    .find((project: { title: string }) => project.title === 'Fix the gate').id;
  d.installation.offline = true;
  await d.tool('gtd_change_project', { source, id: gate, name: 'Fix the back gate' });
  await d.installation.host.harness.behavior.runSchedule('production-action-delivery');
  d.logs();
  await a.cli('catalog status, awaiting Obsidian', ['catalog', 'status']);
  a.check('imported: pages and findings');
});

test('the listings: projects, areas, Area targets, contexts and actions', async t => {
  const d = await doors(vault);
  t.after(() => d.dispose());
  const a = new Answers(d);
  await a.cli('projects', ['projects']);
  await a.cli('projects --json', ['projects', '--json']);
  await a.cli('projects --status active', ['projects', '--status', 'active']);
  await a.cli('projects --status done --json', ['projects', '--status', 'done', '--json']);
  await a.cli('projects --status deferred', ['projects', '--status', 'deferred']);
  const first = await a.cli('projects --limit 2', ['projects', '--limit', '2']);
  const cursor = first.stdout!.match(/--cursor (\S+)/)![1]!;
  await a.cli('projects --cursor', ['projects', '--cursor', cursor, '--limit', '2']);
  const firstJson = json(await a.cli('projects --limit 2 --json', ['projects', '--limit', '2', '--json']));
  await a.cli('projects --cursor --json', ['projects', '--cursor', firstJson.nextCursor, '--limit', '2', '--json']);
  await a.cli('projects --cursor, another status', ['projects', '--cursor', firstJson.nextCursor, '--status', 'done']);
  await a.cli('projects --cursor, another thread', ['projects', '--cursor', firstJson.nextCursor], { threadId: 'thr_other' });
  await a.cli('projects stale cursor', ['projects', '--cursor', randomUUID()]);
  await a.cli('projects stale cursor --json', ['projects', '--cursor', randomUUID(), '--json']);
  await a.cli('projects invalid status', ['projects', '--status', 'bogus']);
  await a.cli('projects invalid limit', ['projects', '--limit', '0']);
  await a.cli('projects aborted', ['projects'], { signal: AbortSignal.abort() });
  await a.cli('areas', ['areas']);
  await a.cli('areas --json', ['areas', '--json']);
  const areaPage = await a.cli('areas --limit 1', ['areas', '--limit', '1']);
  await a.cli('areas --cursor', ['areas', '--cursor', areaPage.stdout!.match(/--cursor (\S+)/)![1]!, '--limit', '1']);
  await a.cli('areas stale cursor', ['areas', '--cursor', randomUUID()]);
  await a.cli('areas stale cursor --json', ['areas', '--cursor', randomUUID(), '--json']);
  await a.cli('areas aborted', ['areas'], { signal: AbortSignal.abort() });
  await a.cli('area-targets', ['area-targets']);
  await a.cli('area-targets --json', ['area-targets', '--json']);
  await a.cli('area-targets --folder', ['area-targets', '--folder', 'Areas/Work']);
  await a.cli('area-targets --folder --json', ['area-targets', '--folder', 'Areas/Work', '--json']);
  await a.cli('area-targets --offset', ['area-targets', '--offset', '1']);
  await a.cli('area-targets --offset past the end', ['area-targets', '--offset', '9']);
  await a.cli('area-targets outside the Areas folder', ['area-targets', '--folder', 'Projects']);
  await a.cli('area-targets a folder GTD has not listed', ['area-targets', '--folder', 'Areas/Nope']);
  await a.cli('area-targets invalid folder', ['area-targets', '--folder', '../Areas']);
  await a.cli('area-targets aborted', ['area-targets'], { signal: AbortSignal.abort() });
  await a.cli('contexts', ['contexts']);
  await a.cli('contexts --json', ['contexts', '--json']);
  await a.cli('contexts --limit 1', ['contexts', '--limit', '1']);
  await a.cli('contexts --offset 1 --json', ['contexts', '--offset', '1', '--json']);
  await a.cli('actions browse', ['actions', 'browse']);
  await a.cli('actions browse --json', ['actions', 'browse', '--json']);
  await a.cli('actions browse --mode all', ['actions', 'browse', '--mode', 'all']);
  await a.cli('actions browse --status in_progress', ['actions', 'browse', '--status', 'in_progress']);
  await a.cli('actions browse --context', ['actions', 'browse', '--mode', 'all', '--context', 'Errands']);
  await a.cli('actions browse --contexts', ['actions', 'browse', '--contexts', '["Deep Work",null]']);
  await a.cli('actions browse --no-context', ['actions', 'browse', '--no-context', '--json']);
  await a.cli('actions browse --limit 1', ['actions', 'browse', '--limit', '1']);
  await a.cli('actions browse --offset 1 --limit 1 --json', ['actions', 'browse', '--offset', '1', '--limit', '1', '--json']);
  await a.cli('actions browse --no-context --context', ['actions', 'browse', '--no-context', '--context', 'Errands']);
  await a.cli('actions browse --context --contexts', ['actions', 'browse', '--context', 'Errands', '--contexts', '["Errands"]']);
  await a.cli('actions browse --contexts not JSON', ['actions', 'browse', '--contexts', 'Errands']);
  await a.cli('actions browse --contexts not names', ['actions', 'browse', '--contexts', '[1]', '--json']);
  await a.cli('sources', ['sources']);
  await a.cli('sources --json', ['sources', '--json']);
  a.check('imported: listings');
});

test('the actions commands', async t => {
  const d = await doors(vault);
  t.after(() => d.dispose());
  const a = new Answers(d);
  const projects = json(await d.installation.host.harness.behavior.runCli(['projects', '--json'])).projects as { id: string; title: string }[];
  const id = (title: string) => projects.find(project => project.title === title)!.id;
  const areas = json(await d.installation.host.harness.behavior.runCli(['areas', '--json'])).areas as { id: string; title: string }[];
  const fence = ['--kind', 'project', '--source', source, '--id', id('Paint the fence')];
  const gate = ['--kind', 'project', '--source', source, '--id', id('Fix the gate')];
  const home = ['--kind', 'area', '--source', source, '--id', areas.find(area => area.title === 'Home')!.id];
  await a.cli('list', ['actions', 'list', ...fence]);
  const listed = json(await a.cli('list --json', ['actions', 'list', ...fence, '--json']));
  await a.cli('list, none', ['actions', 'list', ...gate]);
  await a.cli('list, an Area', ['actions', 'list', ...home]);
  await a.cli('list, unknown source', ['actions', 'list', '--kind', 'project', '--source', 'other', '--id', id('Fix the gate')]);
  await a.cli('list, unknown Project', ['actions', 'list', '--kind', 'project', '--source', source, '--id', 'project-nope']);
  await a.cli('list, by note path', ['actions', 'list', '--kind', 'project', '--source', source, '--id', 'Projects/Fix the gate.md']);
  await a.cli('list, invalid kind', ['actions', 'list', '--kind', 'note', '--source', source, '--id', id('Fix the gate')]);
  await a.cli('list, aborted', ['actions', 'list', ...fence], { signal: AbortSignal.abort() });
  await a.cli('add', ['actions', 'add', ...gate, '--text', 'Oil the hinge', '--contexts', '["Errands"]']);
  await a.cli('add --json', ['actions', 'add', ...gate, '--text', 'Buy a latch', '--json']);
  await a.cli('add, contexts not JSON', ['actions', 'add', ...gate, '--text', 'Buy a latch', '--contexts', 'Errands']);
  await a.cli('add, two lines', ['actions', 'add', ...gate, '--text', 'One\nTwo']);
  await a.cli('add, no text', ['actions', 'add', ...gate]);
  await a.cli('add, unknown Project', ['actions', 'add', '--kind', 'project', '--source', source, '--id', 'project-nope', '--text', 'X']);
  const version = listed.version as string;
  await a.cli('edit, status open', ['actions', 'edit', ...fence, '--line', '2', '--version', version, '--status', 'open']);
  const current = json(await d.installation.host.harness.behavior.runCli(['actions', 'list', ...fence, '--json'])).version as string;
  await a.cli('edit, stale version', ['actions', 'edit', ...fence, '--line', '1', '--version', version, '--status', 'done']);
  await a.cli('edit, status complete --json', ['actions', 'edit', ...fence, '--line', '1', '--version', current, '--status', 'complete', '--json']);
  const next = json(await d.installation.host.harness.behavior.runCli(['actions', 'list', ...fence, '--json'])).version as string;
  await a.cli('edit, same text', ['actions', 'edit', ...fence, '--line', '3', '--version', next, '--text', 'Call Alex']);
  await a.cli('edit, text and contexts', ['actions', 'edit', ...fence, '--line', '3', '--version', next, '--text', 'Phone Alex', '--contexts', '[]']);
  const later = json(await d.installation.host.harness.behavior.runCli(['actions', 'list', ...fence, '--json'])).version as string;
  await a.cli('edit, not an action', ['actions', 'edit', ...fence, '--line', '40', '--version', later, '--status', 'done']);
  await a.cli('edit, unknown context', ['actions', 'edit', ...fence, '--line', '1', '--version', later, '--contexts', '["Nowhere"]']);
  await a.cli('edit, nothing to change', ['actions', 'edit', ...fence, '--line', '1', '--version', later]);
  const last = json(await d.installation.host.harness.behavior.runCli(['actions', 'list', ...fence, '--json'])).version as string;
  await a.cli('delete, nested actions', ['actions', 'delete', ...fence, '--line', '3', '--version', last]);
  await a.cli('delete', ['actions', 'delete', ...fence, '--line', '4', '--version', last]);
  await a.cli('delete, stale version --json', ['actions', 'delete', ...fence, '--line', '1', '--version', last, '--json']);
  await a.cli('list afterwards', ['actions', 'list', ...fence]);
  await a.cli('edit, an Area', ['actions', 'edit', ...home, '--line', '1', '--version',
    json(await d.installation.host.harness.behavior.runCli(['actions', 'list', ...home, '--json'])).version, '--status', 'in_progress']);
  a.check('imported: actions');
});

test('prefixing Project titles with an emoji', async t => {
  const d = await doors(i => {
    vault(i);
    i.project('Projects/Wash the car.md', '## TODO\n\n');
    i.project('Projects/Wash the bus.md', '## TODO\n\n');
    i.project('Projects/Wash the van.md', '## TODO\n\n');
  }, { dependencies: emoji });
  t.after(() => d.dispose());
  const a = new Answers(d);
  const projects = json(await d.installation.host.harness.behavior.runCli(['projects', '--json'])).projects as { id: string; title: string }[];
  const id = (title: string) => projects.find(project => project.title === title)!.id;
  await a.cli('one, invalid ID', ['prefix-project-emoji', '--source', source, '--id', '']);
  await a.cli('one, renamed', ['prefix-project-emoji', '--source', source, '--id', id('Learn the cello')]);
  await a.cli('one, skipped --json', ['prefix-project-emoji', '--source', source, '--id', id('Learn the cello'), '--json']);
  await a.cli('one, already prefixed', ['prefix-project-emoji', '--source', source, '--id', id('🎨 Sand the deck')]);
  await a.cli('one, by note path --json', ['prefix-project-emoji', '--source', source, '--id', 'Projects/Done/Clean the gutters.md', '--json']);
  await a.cli('one, not found', ['prefix-project-emoji', '--source', source, '--id', 'project-nope']);
  await a.cli('one, aborted', ['prefix-project-emoji', '--source', source, '--id', id('Fix the gate')], { signal: AbortSignal.abort() });
  // An unknown source is refused as an unknown Project, and nothing is renamed.
  await a.cli('one, unknown source --json', ['prefix-project-emoji', '--source', 'other', '--id', id('Paint the fence'), '--json']);
  await a.cli('active, limit 1', ['prefix-active-projects', '--limit', '1']);
  await a.cli('active, limit 5 --json', ['prefix-active-projects', '--limit', '5', '--json']);
  await a.cli('active, none left', ['prefix-active-projects', '--limit', '5']);
  await a.cli('active, none left --json', ['prefix-active-projects', '--limit', '5', '--json']);
  await a.cli('active, limit 6', ['prefix-active-projects', '--limit', '6']);
  await a.cli('active, no limit', ['prefix-active-projects']);
  await a.cli('projects afterwards', ['projects']);
  a.check('prefix: with a model');
});

test('prefixing when the naming helper fails for one title, and a prefixed title already in use', async t => {
  let failBus = true;
  const d = await doors(i => {
    vault(i);
    i.project('Projects/Wash the car.md', '## TODO\n\n');
    i.project('Projects/Wash the bus.md', '## TODO\n\n');
    i.project('Projects/🌱 Wash the car.md', '## TODO\n\n');
  }, { dependencies: { chooseEmoji: async title => { if (failBus && title.includes('bus')) throw new Error('No model'); return '🌱'; } } });
  t.after(() => d.dispose());
  const a = new Answers(d);
  // The first title that is not renamed stops the run.
  await a.cli('active, stops at the first failure', ['prefix-active-projects', '--limit', '5']);
  await a.cli('active, stops at the first failure --json', ['prefix-active-projects', '--limit', '5', '--json']);
  failBus = false;
  await a.cli('active, a title in use', ['prefix-active-projects', '--limit', '5']);
  await a.cli('active, a title in use --json', ['prefix-active-projects', '--limit', '5', '--json']);
  await a.cli('active, aborted', ['prefix-active-projects', '--limit', '2'], { signal: AbortSignal.abort() });
  a.check('prefix: failures');
});

test('prefixing without a model', async t => {
  const d = await doors(vault);
  t.after(() => d.dispose());
  const a = new Answers(d);
  const projects = json(await d.installation.host.harness.behavior.runCli(['projects', '--json'])).projects as { id: string; title: string }[];
  await a.cli('one, unavailable', ['prefix-project-emoji', '--source', source, '--id', projects.find(project => project.title === 'Fix the gate')!.id]);
  await a.cli('one, unavailable --json', ['prefix-project-emoji', '--source', source, '--id', projects.find(project => project.title === 'Fix the gate')!.id, '--json']);
  await a.cli('active, unavailable', ['prefix-active-projects', '--limit', '3']);
  await a.cli('active, unavailable --json', ['prefix-active-projects', '--limit', '3', '--json']);
  a.check('prefix: no model');
});

test('inventoryRevision follows every subject', async t => {
  const d = await doors(vault);
  t.after(() => d.dispose());
  const a = new Answers(d);
  await a.revision('imported');
  await a.revision('again');
  const projects = json(await d.installation.host.harness.behavior.runCli(['projects', '--json'])).projects as { id: string; title: string }[];
  const gate = projects.find(project => project.title === 'Fix the gate')!.id;
  await d.tool('gtd_change_project', { source, id: gate, name: 'Fix the back gate' });
  d.logs();
  await a.revision('a Project renamed');
  const home = (await d.tool('gtd_list_areas', {})).areas.find((area: { title: string }) => area.title === 'Home').id;
  await d.tool('gtd_change_project', { source, id: gate, areaPaths: [home] });
  d.logs();
  await a.revision('a Project filed');
  await d.tool('gtd_rename_area', { source, id: home, newFilename: 'House.md' });
  d.logs();
  await a.revision('an Area renamed');
  const alex = (await d.tool('gtd_list_people', {})).people[0].id;
  await d.tool('gtd_update_relationships', { kind: 'project', source, id: gate, requestId: randomUUID(), changes: [{ person: alex, operation: 'set', role: 'Helper' }] });
  d.logs();
  await a.revision('a role added');
  d.installation.mailbox.set('https://app.fastmail.com/mail/Inbox/T-quote', { status: 'ok', unread: 0, sender: null, latestAt: null });
  await d.tool('gtd_add_correspondence', { source, id: gate, url: 'https://app.fastmail.com/mail/Inbox/T-quote', title: 'Quote', operationId: randomUUID() });
  d.logs();
  await a.revision('a conversation added');
  await d.tool('gtd_add_action', { kind: 'project', source, id: gate, text: 'Oil the hinge' });
  d.logs();
  await a.revision('an Action added');
  await a.cli('catalog status afterwards', ['catalog', 'status']);
  a.check('inventoryRevision');
});

test('with Obsidian refusing every call', async t => {
  let vaults: unknown;
  const d = await doors(vault, { rpc: call => call.pluginId === 'obsidian' && call.method === 'vaultLocations' ? vaults : undefined });
  t.after(() => d.dispose());
  const a = new Answers(d);
  vaults = { vaults: [], incomplete: false };
  await a.cli('sources, none', ['sources']);
  await a.cli('sources, none --json', ['sources', '--json']);
  vaults = { vaults: [{ id: 'vault', root: '', name: 'Synthetic' }, { id: 'vault', root: 'Life', name: 'Synthetic' }], incomplete: true };
  await a.cli('sources, incomplete', ['sources']);
  vaults = undefined;
  d.installation.offline = true;
  await a.cli('sources, offline', ['sources']);
  await a.cli('sources, offline --json', ['sources', '--json']);
  await a.cli('catalog status', ['catalog', 'status']);
  await a.cli('catalog check', ['catalog', 'check']);
  await a.cli('ownership status', ['ownership', 'status', '--project', 'Projects/Fix the gate.md']);
  await a.cli('ownership sync', ['ownership', 'sync', '--project', 'Projects/Fix the gate.md']);
  await a.cli('ownership sync, all', ['ownership', 'sync']);
  await a.cli('projects', ['projects']);
  await a.cli('area-targets', ['area-targets']);
  await a.cli('contexts', ['contexts']);
  await a.cli('actions browse', ['actions', 'browse']);
  await a.revision('inventoryRevision');
  a.check('obsidian offline');
});

test('every command after shutdown begins', async t => {
  const d = await doors(vault, { dependencies: emoji });
  const a = new Answers(d);
  const projects = json(await d.installation.host.harness.behavior.runCli(['projects', '--json'])).projects as { id: string; title: string }[];
  const gate = projects.find(project => project.title === 'Fix the gate')!.id;
  const version = json(await d.installation.host.harness.behavior.runCli(['actions', 'list', '--kind', 'project', '--source', source, '--id', gate, '--json'])).version;
  // A thread start holds one write open, so GTD's shutdown waits in its drain while the commands run.
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  d.threads.onSpawn = async () => { reached(); await held; };
  const holding = d.rpc('newThread', { source, id: gate, requestId: randomUUID() });
  await arrived;
  d.threads.onSpawn = undefined;
  const disposing = d.dispose();
  await setImmediate();
  d.logs();
  const target = ['--kind', 'project', '--source', source, '--id', gate];
  await a.cli('catalog status', ['catalog', 'status']);
  await a.cli('catalog check', ['catalog', 'check']);
  await a.cli('ownership status', ['ownership', 'status', '--project', 'Projects/Fix the gate.md']);
  await a.cli('ownership sync', ['ownership', 'sync', '--project', 'Projects/Fix the gate.md']);
  await a.cli('ownership sync, all', ['ownership', 'sync']);
  await a.cli('actions list', ['actions', 'list', ...target]);
  await a.cli('actions add', ['actions', 'add', ...target, '--text', 'Oil it']);
  await a.cli('actions edit', ['actions', 'edit', ...target, '--line', '1', '--version', version, '--text', 'Oil it']);
  await a.cli('actions delete', ['actions', 'delete', ...target, '--line', '1', '--version', version]);
  await a.cli('contexts', ['contexts']);
  await a.cli('actions browse', ['actions', 'browse']);
  await a.cli('prefix-project-emoji', ['prefix-project-emoji', '--source', source, '--id', gate]);
  await a.cli('prefix-active-projects', ['prefix-active-projects', '--limit', '1']);
  await a.cli('area-targets', ['area-targets']);
  await a.cli('areas', ['areas']);
  await a.cli('sources', ['sources']);
  await a.cli('projects', ['projects']);
  await a.revision('inventoryRevision');
  release();
  await holding;
  await disposing;
  a.check('shutdown');
});

test('sources whose vault list passes 30 seconds answers that the source is unavailable, with one line, and is not repeated', async t => {
  let holding = false;
  const asked: string[] = [];
  const d = await doors(vault, { rpc: call => {
    if (!holding || call.pluginId !== 'obsidian' || call.method !== 'vaultLocations') return undefined;
    asked.push(call.method);
    // Obsidian never answers.
    return new Promise(() => {});
  } });
  t.after(() => d.dispose());
  const clock = limitClock(t, [30_000]);
  holding = true;
  for (const [n, argv] of [[0, ['sources']], [1, ['sources', '--json']]] as const) {
    // With the caller's signal and without: 30 seconds either way.
    const run = d.installation.host.harness.behavior.runCli([...argv], n ? { signal: new AbortController().signal } : {});
    for (let turn = 0; asked.length <= n; turn++) { assert.ok(turn < 1000); await setImmediate(); }
    clock.run(30_000, n);
    const result = await run;
    assert.deepEqual([result.exitCode, result.stderr, d.logs()], [1,
      'GTD source unavailable. (Check the selected source in Obsidian settings. Keep its configuration; no project data was changed.)\n',
      ['warn GTD time_limit service=obsidian operation=vaultLocations']]);
  }
  assert.deepEqual([asked, clock.set()], [['vaultLocations', 'vaultLocations'], [30_000, 30_000]]);
});
