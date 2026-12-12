// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, fireEvent, cleanup, within } from '@testing-library/react';
import { loadPluginApp, renderSlot } from '@get-bb/plugin-sdk/testing/app';
import { areasIndex, panelHref, readRoute, recordDestination, type Destination } from '../app-routes.ts';
const app = await loadPluginApp(() => import('../app.tsx'));
const ref = { source: 'one', id: 'Projects/Woodworking.md' };
const source = { backend: 'fake', id: 'one', name: 'Synthetic', scope: 'Projects', observedAt: 'now', lastSuccessfulSync: null, sync: null };
const project = { id: ref.id, title: 'Learn woodworking', status: 'active', areaId: 'Areas/Learning.md' };
const learning = recordDestination('areas', ref.source, project.areaId);
const woodwork = recordDestination('projects', ref.source, ref.id);
/** GTD's record of the Project's threads: two the sidebar has, and an archived one only GTD's copy shows. */
function linkedThreads(mode: string) {
  if (mode === 'threads-waiting') return { waiting: 'thread_links' };
  if (mode === 'threads-error') throw new Error('synthetic');
  return [{ threadId: 't1', title: 'Woodwork thread 0', archived: false, createdAt: Date.UTC(2026, 11, 3) },
    { threadId: 't2', title: 'Woodwork thread 1', archived: false, createdAt: Date.UTC(2026, 11, 2) },
    { threadId: 'old', title: 'Old bench plans', archived: true, createdAt: Date.UTC(2025, 4, 6, 12) }];
}
function setup(mode = 'normal', newThread = async () => ({ threadId: 'created' }), destination: Destination = learning) {
  const panel = app.navPanels.find(panel => panel.path === destination.panel)!;
  let reads = 0;
  const list = renderSlot(panel, { subPath: destination.subPath ?? '' }, {
    rpc: {
      inventoryRevision: async () => null,
      browseInventory: async (input: unknown) => {
        const { includeAreas } = input as { includeAreas: boolean };
        reads++;
        if (mode === 'error' || (mode === 'recover' && reads === 1)) throw new Error('synthetic');
        if (mode === 'loading') await new Promise(() => {});
        return {
          projects: { source, projects: mode === 'empty' ? [] : [
            { ...project, areaId: mode === 'nested' ? 'Areas/Learning/Committee/Meeting.md' : project.areaId,
              ...(mode === 'done-agent' && { status: 'done', done: { at: '2026-12-12T21:02:00.000Z', route: 'agent', threadId: 'thr_agent',
                words: 'Marked Done on 12 December 2026 at 2:02 pm by an agent in a thread. 1 linked thread was archived.' } }),
              ...(mode === 'done-unknown' && { status: 'done' }) },
            ...(mode === 'nested' ? [{ id: 'Projects/Deferred/Tools.md', title: 'Deferred tools', status: 'deferred', areaId: project.areaId }] : []),
            ...(mode === 'counts' ? [
              { ...project, areaId: 'Areas/Learning/Committee/Meeting.md', id: 'Projects/Nested.md' },
              ...['deferred', 'someday', 'done'].map(status => ({ ...project, id: `Projects/${status}.md`, status })),
              { id: 'Projects/Unassigned.md', title: 'Unassigned project', status: 'active' },
            ] : []),
          ], complete: mode !== 'malformed', warnings: mode === 'malformed' ? ['invalid_project'] : [],
            ...(mode === 'malformed' ? { malformedFrontmatter: ['Projects/Broken.md'] } : {}) },
          areas: includeAreas ? { source, areas: [{ id: 'Areas/Learning.md', title: 'Learning' }, ...Array.from({ length: 8 }, (_, i) => ({ id: `Areas/Empty${i}/`, title: `Empty Area ${i}` }))], complete: true, warnings: [] } : null,
        };
      },
      readAreaMailStatus: async () => [{ id: ref.id, state: 'clear' }],
      readAreaStandard: async () => ({ text: 'Practice weekly.', hash: 'a'.repeat(64) }),
      readNoteActions: async () => ({ version: 'a'.repeat(64), actions: [{ line: 1, text: 'Check the supplies', status: 'todo', complete: false }] }),
      readThreadLinks: async input => Object.fromEntries((input as { threadIds: string[] }).threadIds.map(id => [id, { project: ref }])),
      readLinkedThreads: async input => (input as { kind: string }).kind === 'area' ? [] : linkedThreads(mode),
      newThread,
    },
    sidebarThreads: { status: 'ready', threads: ['t1', 't2'].map((id, i) => ({ id, projectId: 'personal', href: '/threads/' + id, displayTitle: 'Woodwork thread ' + i, title: 'Woodwork thread ' + i, titleFallback: '', indicator: 'idle', indicatorLabel: 'Idle', environment: null, isHidden: false, isArchived: false, isUnread: false, activity: {}, status: 'idle' })) as any },
  }); return list;
}
beforeEach(() => {
  // jsdom has the element but does not implement the native modal methods.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value() { this.open = true; } },
    close: { configurable: true, value() { this.open = false; } },
  });
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
  vi.restoreAllMocks();
  sessionStorage.clear();
});
test('GTD registers a navigation panel and keeps area, project and thread actions', async () => {
  expect(app.threadLists).toHaveLength(0);
  expect(app.navPanels).toMatchObject([
    { id: 'projects', path: 'areas', title: 'GTD' },
    { path: 'projects', experimental_hideFromNavigation: true },
    { path: 'people', experimental_hideFromNavigation: true },
    { path: 'actions', experimental_hideFromNavigation: true },
    { path: 'history', experimental_hideFromNavigation: true },
    { path: 'obsidian', experimental_hideFromNavigation: true },
  ]);
  const slot = setup();
  const projectLink = await slot.findByRole('link', { name: 'Learn woodworking' });
  const actions = slot.getByRole('region', { name: 'Actions' });
  expect(await within(actions).findByText(/Check the supplies/)).toBeTruthy();
  expect(projectLink.getAttribute('href')).toBe(panelHref(woodwork));
  fireEvent.click(projectLink);
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({ method: 'toPluginPanel', path: 'projects', options: { subPath: woodwork.subPath } });
  const threads = slot.getByRole('region', { name: 'Threads' });
  expect(within(threads).getByRole('button', { name: 'New thread for Area Learning' })).toBeTruthy();
  expect(slot.queryByRole('navigation', { name: 'Switch Area' })).toBeNull();
  expect(slot.queryByRole('combobox', { name: 'Area' })).toBeNull();
  expect(slot.getByRole('link', { name: 'Areas' }).getAttribute('href')).toBe(panelHref(areasIndex));
  expect(slot.queryByLabelText('Actions for area Learning')).toBeNull();
  fireEvent.click(slot.getByLabelText(`Actions for project ${project.title}`));
  expect(slot.getByRole('button', { name: 'Edit Areas…' })).toBeTruthy();
  expect(slot.getByRole('button', { name: 'Mark as done' })).toBeTruthy();
  expect(slot.queryByRole('button', { name: 'Rename' })).toBeNull();
  slot.lifecycle.unmount();
});
test('double activation while pending creates once and navigates through BB', async () => {
  let release!: () => void; const start = vi.fn(async () => { await new Promise<void>(r => { release = r; }); return { threadId: 'created' }; });
  const slot = setup('normal', start); const plus = await slot.findByRole('button', { name: 'New thread for Learn woodworking' });
  fireEvent.click(plus); fireEvent.click(plus); expect(start).toHaveBeenCalledTimes(1); release();
  await vi.waitFor(() => expect(slot.inspection.navigateCalls.some(c => c.method === 'toThread')).toBe(true)); slot.lifecycle.unmount();
});
test('fast completion reuses its request during the double-click window', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1000);
  const slot = setup();
  fireEvent.click(await slot.findByRole('button', { name: 'New thread for Learn woodworking' }));
  await vi.waitFor(() => expect(slot.inspection.navigateCalls.some(c => c.method === 'toThread')).toBe(true));
  fireEvent.click(await slot.findByRole('button', { name: 'New thread for Learn woodworking' }));
  await vi.waitFor(() => expect(slot.inspection.rpcCalls.filter(c => c.method === 'newThread')).toHaveLength(2));
  const calls = slot.inspection.rpcCalls.filter(c => c.method === 'newThread'); expect(calls[0].input).toEqual(calls[1].input);
  slot.lifecycle.unmount();
});
function associationAction({
  inventoryLoading = false, inventoryError = '', linksLoading = false, linksError = false, threadRequested = true, stored,
}: { inventoryLoading?: boolean; inventoryError?: string; linksLoading?: boolean; linksError?: boolean; threadRequested?: boolean; stored?: unknown } = {}) {
  const call = vi.fn(async () => null);
  const action = app.threadActions[0].item({
    thread: { id: 't1' },
    data: {
      inventory: { loading: inventoryLoading, error: inventoryError, source: ref.source, projects: [project] },
      links: { t1: { project: stored } }, error: linksError, loading: linksLoading, threadIds: new Set(threadRequested ? ['t1'] : []), rpc: { call },
    },
  } as any)!;
  return { action, call, run: (value?: string) => action.run({ value, requestRename: vi.fn() }) };
}
test.each([
  { linksLoading: true, message: 'Loading thread association…' },
  { threadRequested: false, message: 'Loading thread association…' },
  { linksError: true, message: 'Thread association could not load' },
  { stored: { id: ref.id }, message: 'Thread association could not load' },
])('thread menu shows unknown metadata as $message and blocks association changes', async ({ message, ...state }) => {
  const { action, call, run } = associationAction(state);
  expect(action.choices?.hint).toContain(message);
  for (const choice of action.choices!.items) {
    if (choice.id === 'retry') {
      expect(state.linksError).toBe(true);
      expect(choice.disabled).toBe(false);
      await run(choice.id);
      continue;
    }
    expect(choice).toMatchObject({ disabled: true, selected: false });
    await expect(run(choice.id)).rejects.toThrow('choice is unavailable');
  }
  expect(call).not.toHaveBeenCalled();
});
test.each([
  { inventoryLoading: true, message: 'Loading GTD projects…' },
  { inventoryError: 'GTD could not load', message: 'GTD could not load' },
])('thread menu can unlink a known association while inventory shows $message', async ({ message, ...state }) => {
  const { action, call, run } = associationAction({ ...state, stored: ref });
  expect(action.choices?.hint).toContain(message);
  expect(action.choices?.items).toMatchObject([
    ...(state.inventoryError ? [{ id: 'retry', disabled: false }] : []),
    { id: 'unlink', selected: false, disabled: false },
  ]);
  await expect(run(`project:${project.id}`)).rejects.toThrow('choice is unavailable');
  await run('unlink');
  expect(call).toHaveBeenCalledExactlyOnceWith('associate', { threadId: 't1', project: null });
});
test('thread association choices reflect the exact source and only accept listed projects', async () => {
  const unlinked = associationAction();
  const [unlink, selectProject] = unlinked.action.choices!.items;
  expect(unlink).toMatchObject({ selected: true, disabled: true });
  expect(selectProject).toMatchObject({ selected: false, disabled: false });
  await expect(unlinked.run()).rejects.toThrow('choice is unavailable');
  await expect(unlinked.run('project:missing')).rejects.toThrow('choice is unavailable');
  await unlinked.run(selectProject.id);
  expect(unlinked.call).toHaveBeenCalledExactlyOnceWith('associate', { threadId: 't1', project: ref });
  expect(associationAction({ stored: ref }).action.choices?.items[1].selected).toBe(true);
  const missing = associationAction({ stored: { ...ref, source: 'other' } }).action;
  expect(missing.choices?.hint).toBe('The linked GTD project is unavailable.');
  expect(missing.choices?.items.every(choice => !choice.selected)).toBe(true);
});
test('the project menu dismisses outside and consumes Escape only while open', async () => {
  const slot = setup();
  await slot.findByRole('link', { name: 'Learn woodworking' });
  const outside = slot.getByRole('button', { name: 'New thread for Area Learning' });
  const escape = vi.fn();
  document.addEventListener('keydown', escape);
  try {
    const trigger = slot.getByLabelText('Actions for project Learn woodworking');
    const details = trigger.closest('details')!;
    const action = details.querySelector('button')!;
    trigger.focus();
    fireEvent.click(trigger);
    action.focus();
    expect(details.open).toBe(true);
    fireEvent.keyDown(action, { key: 'Escape' });
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(escape).not.toHaveBeenCalled();
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(escape).toHaveBeenCalledTimes(1);
    escape.mockClear();

    fireEvent.click(trigger);
    outside.focus();
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(outside);

    trigger.focus();
    fireEvent.click(trigger);
    fireEvent(details, new Event('toggle'));
    fireEvent.pointerDown(action);
    expect(details.open).toBe(true);
    fireEvent.pointerDown(outside);
    expect(details.open).toBe(false);
  } finally {
    document.removeEventListener('keydown', escape);
  }
  slot.lifecycle.unmount();
});
test('exact record routes round-trip Unicode, delimiters, and source identity', () => {
  const source = 'source/ü#?%';
  const id = 'Projects/Done/家具 #100% [shop]?.md';
  const bookmark = recordDestination('projects', source, id);
  expect(bookmark.subPath).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(readRoute('projects', bookmark.subPath!)).toEqual({ kind: 'project', record: { source, id } });
  expect(readRoute('projects', 'bad/%2F')).toEqual({ kind: 'invalid' });
});

test('the Area filter rolls up nested projects, includes Deferred in All, and persists across Area pages', async () => {
  const slot = setup('nested');
  await slot.findByRole('link', { name: 'Learn woodworking' });
  expect(slot.queryAllByRole('link', { name: /^Empty Area \d$/ })).toHaveLength(0);
  expect(slot.queryByRole('link', { name: 'Unassigned area' })).toBeNull();
  fireEvent.click(slot.getByLabelText('Filter by project status'));
  const projectFilters = within(slot.getByRole('group', { name: 'Project status' }));
  expect((projectFilters.getByRole('radio', { name: 'Active' }) as HTMLInputElement).checked).toBe(true);
  expect(projectFilters.getAllByRole('radio').map(radio => radio.parentElement!.textContent)).toEqual(['Active', 'Someday', 'Done', 'All']);
  fireEvent.click(projectFilters.getByRole('radio', { name: 'All' }));
  expect(slot.getByRole('link', { name: /Deferred tools/ })).toBeTruthy();
  slot.lifecycle.unmount();
  const empty = setup('nested', undefined, recordDestination('areas', ref.source, 'Areas/Empty0/'));
  await empty.findByText('No projects in this Area yet.');
  fireEvent.click(empty.getByLabelText('Filter by project status'));
  expect((empty.getByRole('radio', { name: 'All' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(empty.getByRole('radio', { name: 'Active' }));
});

test('the index and former browser path both list Areas even if there are no projects', async () => {
  for (const destination of [areasIndex, { panel: 'projects' } as const]) {
    const slot = setup('empty', undefined, destination);
    expect((await slot.findByRole('link', { name: 'Learning', description: '0 projects' })).getAttribute('href')).toBe(panelHref(learning));
    expect(slot.getAllByRole('link', { name: /^Empty Area \d$/, description: '0 projects' })).toHaveLength(8);
    expect(slot.queryByLabelText('Filter by project status')).toBeNull();
    slot.lifecycle.unmount();
  }
});

test('the Areas index counts only active projects, including nested and unassigned projects', async () => {
  const slot = setup('counts', undefined, areasIndex);
  expect((await slot.findByRole('link', { name: 'Learning', description: '2 projects' })).getAttribute('href')).toBe(panelHref(learning));
  expect(slot.getByRole('link', { name: 'Unassigned area', description: '1 project' })).toBeTruthy();
  slot.lifecycle.unmount();
});

test('the Areas index omits unconfirmed counts when the inventory is partial', async () => {
  const slot = setup('malformed', undefined, areasIndex);
  expect(await slot.findByRole('link', { name: 'Learning' })).toBeTruthy();
  expect(slot.queryByText(/^\d+ projects?$/)).toBeNull();
  slot.lifecycle.unmount();
});

test('a project lists every thread GTD records for it: the sidebar\'s own rows, then archived ones from GTD\'s copy', async () => {
  const slot = setup('normal', undefined, woodwork);
  await slot.findByRole('heading', { name: project.title });
  const threads = within(await slot.findByRole('region', { name: 'Threads' }));
  expect((await threads.findByRole('link', { name: 'Woodwork thread 0' })).getAttribute('href')).toBe('/threads/t1');
  // An archived thread the sidebar has not loaded: GTD's copy, with its created date, opening the thread in BB.
  const old = threads.getByRole('link', { name: /Old bench plans/ });
  expect(old.getAttribute('href')).toBe('/threads/old');
  const rows = threads.getAllByRole('listitem').filter(item => item.closest('ul.gtd-rows'));
  expect(rows[2]!.textContent).toBe('Old bench plansArchivedMay 6, 2025');
  expect(rows[0]!.textContent).not.toContain('Archived');
  expect(slot.queryByRole('button', { name: 'Show more archived threads' })).toBeNull();
  expect(slot.getByRole('link', { name: 'Learning' }).getAttribute('href')).toBe(panelHref(learning));
  // Both statuses are shown at first; the filter still hides archived ones.
  fireEvent.click(slot.getByLabelText('Filter by thread status'));
  expect((slot.getByRole('checkbox', { name: 'Archived' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(slot.getByRole('checkbox', { name: 'Archived' }));
  expect(threads.queryByRole('link', { name: /Old bench plans/ })).toBeNull();
  expect((slot.getByRole('checkbox', { name: 'Active' }) as HTMLInputElement).disabled).toBe(true);
  slot.lifecycle.unmount();
});

test('a project\'s threads say when GTD is still recording them, and offer Retry when they cannot load', async () => {
  const waiting = setup('threads-waiting', undefined, woodwork);
  expect(await waiting.findByText('GTD is still recording which threads belong here.')).toBeTruthy();
  waiting.lifecycle.unmount();
  const failed = setup('threads-error', undefined, woodwork);
  expect((await failed.findByRole('alert')).textContent).toBe('Linked threads could not load.');
  expect(failed.getByRole('button', { name: 'Retry linked threads' })).toBeTruthy();
  failed.lifecycle.unmount();
});

test.each([
  ['empty', 'one', 'This project is unavailable in the current inventory.'],
  ['malformed', 'one', 'This record could not be found in the partial inventory.'],
  ['normal', 'another', 'This link is for a different GTD source.'],
])('a %s project lookup from source %s gives the matching recovery state', async (mode, source, message) => {
  const slot = setup(mode, undefined, recordDestination('projects', source, 'Projects/Gone.md'));
  await slot.findByText(message);
  expect(slot.queryByRole('region', { name: 'Threads' })).toBeNull();
});

for (const mode of ['empty', 'loading', 'error']) test(`${mode} is distinct and recoverable`, async () => {
  const slot = setup(mode);
  if (mode === 'loading') expect(await slot.findByText('Loading GTD…')).toBeTruthy();
  if (mode === 'error') expect(await slot.findByRole('alert')).toBeTruthy();
  if (mode === 'empty') expect(await slot.findByText('No projects in this Area yet.')).toBeTruthy();
  slot.lifecycle.unmount();
});

test('Retry recovers an initial inventory failure and moves focus into the page', async () => {
  const slot = setup('recover');
  const retry = await slot.findByRole('button', { name: 'Retry GTD inventory' });
  retry.focus();
  fireEvent.click(retry);
  await slot.findByRole('heading', { name: 'Learning' });
  expect(document.activeElement).toBe(slot.getByRole('heading', { name: 'Learning' }));
  expect(slot.queryByRole('button', { name: /Retry GTD|Refresh GTD/ })).toBeNull();
  expect(slot.inspection.rpcCalls.filter(call => call.method === 'browseInventory').map(call => call.input)).toEqual([
    { includeAreas: true }, { includeAreas: true, fresh: true },
  ]);
  slot.lifecycle.unmount();
});

test('reconnect reconciles the inventory once while preserving rows', async () => {
  const slot = setup();
  await slot.findByRole('heading', { name: 'Learning' });
  await slot.behavior.setRealtimeConnectionState('reconnecting');
  await slot.behavior.setRealtimeConnectionState('connected');
  expect(slot.getByRole('link', { name: 'Learn woodworking' })).toBeTruthy();
  await vi.waitFor(() => expect(slot.inspection.rpcCalls.filter(call => call.method === 'browseInventory')).toHaveLength(2));
  expect(slot.inspection.rpcCalls.filter(call => call.method === 'browseInventory').map(call => [call.method, call.input])).toEqual([
    ['browseInventory', { includeAreas: true }],
    ['browseInventory', { includeAreas: true, fresh: true }],
  ]);
  slot.lifecycle.unmount();
});

test('partial Projects identifies the note with invalid frontmatter', async () => {
  const slot = setup('malformed');
  await slot.findByText('Some projects or Areas could not be loaded. Inventory totals are unconfirmed.');
  const summary = slot.getByText('Notes with invalid frontmatter');
  fireEvent.click(summary);
  expect(summary.parentElement?.hasAttribute('open')).toBe(true);
  expect(slot.getByText('Projects/Broken.md')).toBeTruthy();
  slot.lifecycle.unmount();
});
test('actions render Markdown, person pills for known People links and coloured context pills', async () => {
  const { NoteActions } = await import('../note-actions.tsx');
  const alex = { source: 'one', id: 'People/Alex Example.md' };
  const resolved: unknown[] = [];
  const slot = renderSlot({ component: NoteActions }, {
    kind: 'project', source: 'one', id: ref.id, revision: 0, startingThread: false, startThread: () => {}, refreshProjects: () => {},
  }, { rpc: {
    readNoteActions: async () => ({ version: 'a'.repeat(64), actions: [{ line: 1, status: 'todo',
      text: 'Sign [the form](https://example.com/form) for [[People/Alex Example|Alex]] and [[People/Sam Unknown]] [[Contexts/Errands]]' }] }),
    listContexts: async () => ({ source: 'one', names: ['Errands'], colors: { Errands: '#336699' } }),
    resolvePeople: async (input: unknown) => {
      resolved.push(input);
      return { source: 'one', people: [{ link: 'People/Alex Example', id: alex.id, name: 'Alex Example',
        href: panelHref(recordDestination('people', alex.source, alex.id)) }] };
    },
    readPersonPortrait: async () => null,
  } });
  const people = await slot.findByRole('list', { name: 'People' });
  const person = within(people).getByRole('link', { name: /Alex Example/ });
  expect(person.getAttribute('href')).toBe(panelHref(recordDestination('people', alex.source, alex.id)));
  expect(within(people).getAllByRole('listitem')).toHaveLength(1);
  expect(resolved).toEqual([{ links: ['People/Alex Example', 'People/Sam Unknown'] }]);
  const body = slot.getByRole('checkbox').getAttribute('aria-labelledby')!;
  const text = document.getElementById(body)!;
  expect(text.textContent).toContain('Sam Unknown');
  expect(text.textContent).not.toContain('[[');
  // The test runtime shows Markdown source; BB renders it.
  expect(within(text).getByTestId('bb-markdown').textContent).toBe('Sign [the form](https://example.com/form) for Alex and Sam Unknown');
  const context = within(slot.getByRole('list', { name: 'Contexts' })).getByText('Errands');
  expect(context.style.getPropertyValue('--gtd-context-color')).toBe('#336699');
});

test('a conversion or its undo whose reply is lost shows the save unconfirmed, with its operation ID', async () => {
  const { NoteActions } = await import('../note-actions.tsx');
  const { toast } = await import('sonner');
  const calls: Record<string, { operationId?: string }[]> = {};
  // A conversion whose reply arrives, then its undo whose reply is lost; or a conversion whose reply is lost.
  async function convert(lose: 'conversion' | 'undo') {
    const successes = vi.spyOn(toast, 'success'), errors = vi.spyOn(toast, 'error');
    const record = (method: string, input: unknown) => { (calls[method] ??= []).push(input as { operationId?: string }); };
    const slot = renderSlot({ component: NoteActions }, {
      kind: 'project', source: 'one', id: ref.id, revision: 0, startingThread: false, startThread: () => {}, refreshProjects: () => {},
    }, { rpc: {
      readNoteActions: async () => ({ version: 'a'.repeat(64), actions: [{ line: 1, text: 'Check the supplies', status: 'todo', complete: false }] }),
      listContexts: async () => ({ source: 'one', names: [], colors: {} }),
      resolvePeople: async () => ({ source: 'one', people: [] }),
      suggestActionProjectName: async () => ({ state: 'suggested', name: 'Stock the workshop' }),
      createProjectFromAction: async (input: unknown) => {
        record('createProjectFromAction', input);
        if (lose === 'conversion') throw new Error('Synthetic lost reply');
        return { state: 'converted', id: 'Projects/Stock the workshop.md', undoToken: '00000000-0000-4000-8000-000000000009' };
      },
      undoActionProjectRemoval: async (input: unknown) => { record('undoActionProjectRemoval', input); throw new Error('Synthetic lost reply'); },
    } });
    fireEvent.click(await slot.findByLabelText('Options for action Check the supplies'));
    fireEvent.click(slot.getByRole('button', { name: 'Create project' }));
    const dialog = await slot.findByRole('dialog', { name: 'Create project from action' });
    await vi.waitFor(() => expect((within(dialog).getByLabelText('Project name') as HTMLInputElement).value).toBe('Stock the workshop'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create project' }));
    return { slot, successes, errors };
  }
  const operationId = async (slot: ReturnType<typeof renderSlot>) =>
    ((await slot.findByLabelText('Operation ID')) as HTMLInputElement).value;

  const lost = await convert('conversion');
  await lost.slot.findByText('Could not confirm the conversion. Check the Projects and Actions lists before trying again.');
  await lost.slot.findByText('Save unconfirmed. Share the operation ID with your BB agent to check what happened.');
  expect(await operationId(lost.slot)).toBe(calls.createProjectFromAction![0]!.operationId);
  expect(lost.slot.queryByRole('dialog')).toBeNull();
  cleanup();
  vi.restoreAllMocks();

  const undone = await convert('undo');
  await vi.waitFor(() => expect(undone.successes).toHaveBeenCalled());
  const [, options] = undone.successes.mock.calls.at(-1)! as unknown as [string, { action: { onClick(event: unknown): void } }];
  options.action.onClick({ preventDefault() {} });
  await vi.waitFor(() => expect(undone.errors).toHaveBeenCalledWith('Could not confirm whether the action was restored.'));
  await undone.slot.findByText('Save unconfirmed. Share the operation ID with your BB agent to check what happened.');
  expect(await operationId(undone.slot)).toBe(calls.undoActionProjectRemoval![0]!.operationId);
});

/** The panel over GTD's catalog: Areas have IDs, a child Area names its parent, and Projects are filed by Area ID. */
function catalogSetup(destination: Destination, waiting?: object) {
  const panel = app.navPanels.find(panel => panel.path === destination.panel)!;
  const gtd = { ...source, backend: 'gtd' };
  return renderSlot(panel, { subPath: destination.subPath ?? '' }, { rpc: {
    inventoryRevision: async () => null,
    browseInventory: async () => waiting ? { waiting } : {
      projects: { source: gtd, complete: true, warnings: [], projects: [
        { id: 'project-1', title: 'Learn woodworking', status: 'active', areaIds: ['area-2'], notePath: 'Projects/Learn woodworking.md' }] },
      areas: { source: gtd, complete: true, warnings: [], areas: [
        { id: 'area-1', title: 'Learning', notePath: 'Areas/Learning.md' },
        { id: 'area-2', title: 'Committee', notePath: 'Areas/Learning/Committee.md', parentId: 'area-1' },
        { id: 'area-3', title: 'Workshop', notePath: 'Areas/Workshop/' }] },
    },
    resolveAreaReference: async (input: unknown) => (input as { id: string }).id === 'Areas/Learning.md' ? 'area-1' : null,
    readRelationships: async (input: unknown) => ({ state: 'ready', peopleFolder: 'People', relationships: (input as { id: string }).id === 'area-1'
      ? [{ person: 'person-00000000-0000-4000-8000-000000000001', name: 'Jo Example', notePath: 'People/Jo Example.md', role: 'Coordinator' }] : [] }),
    readPersonPortrait: async () => null,
    readAreaMailStatus: async () => [],
    readAreaStandard: async () => ({ text: 'Practice weekly.', hash: 'a'.repeat(64) }),
    readNoteActions: async () => ({ version: 'a'.repeat(64), actions: [{ line: 1, text: 'Check the supplies', status: 'todo', complete: false }] }),
    readThreadLinks: async () => ({}),
    readLinkedThreads: async () => [],
  }, sidebarThreads: { status: 'ready', threads: [] } as any });
}

test('the index lists top-level Areas, with a child Area’s Projects under its parent', async () => {
  const slot = catalogSetup(areasIndex);
  expect((await slot.findByRole('link', { name: 'Learning', description: '1 project' })).getAttribute('href'))
    .toBe(panelHref(recordDestination('areas', 'one', 'area-1')));
  expect(slot.queryByRole('link', { name: 'Committee' })).toBeNull();
  slot.lifecycle.unmount();
});

test('a link to a path an Area had opens that Area with its Actions', async () => {
  const slot = catalogSetup(recordDestination('areas', 'one', 'Areas/Learning.md'));
  expect(await slot.findByRole('heading', { name: 'Learning', level: 1 })).toBeTruthy();
  expect(await within(slot.getByRole('region', { name: 'Actions' })).findByText(/Check the supplies/)).toBeTruthy();
  expect(slot.getByRole('link', { name: 'Learn woodworking' })).toBeTruthy();
  slot.lifecycle.unmount();
  const unknown = catalogSetup(recordDestination('areas', 'one', 'Areas/Gone.md'));
  expect(await unknown.findByText(/This Area is unavailable/)).toBeTruthy();
  unknown.lifecycle.unmount();
});

test('an Area with a note shows its relationships; an Area that is only a folder needs a note for them', async () => {
  const slot = catalogSetup(recordDestination('areas', 'one', 'area-1'));
  const relationships = await slot.findByRole('region', { name: 'Relationships' });
  expect(await within(relationships).findByText('Coordinator')).toBeTruthy();
  expect(within(relationships).queryByText(/needs an Obsidian note/)).toBeNull();
  slot.lifecycle.unmount();
  const folder = catalogSetup(recordDestination('areas', 'one', 'area-3'));
  expect(await within(await folder.findByRole('region', { name: 'Relationships' })).findByText(/needs an Obsidian note/)).toBeTruthy();
  folder.lifecycle.unmount();
});

test('an Area that is only a folder offers to add a note for its standard and shows its Actions', async () => {
  const slot = catalogSetup(recordDestination('areas', 'one', 'area-3'));
  expect(await slot.findByRole('heading', { name: 'Workshop', level: 1 })).toBeTruthy();
  expect(await slot.findByText('Add an Area note in Obsidian to set a standard.')).toBeTruthy();
  expect(slot.queryByText(/Could not read the standard/)).toBeNull();
  expect(await within(slot.getByRole('region', { name: 'Actions' })).findByText(/Check the supplies/)).toBeTruthy();
  slot.lifecycle.unmount();
});

test('while the import waits, the panel says which part waits and why instead of a load error', async () => {
  const slot = catalogSetup(areasIndex, { stage: 'areas', reason: 'areas', categories: ['duplicate_id', 'todo_unreadable'] });
  const alert = await slot.findByRole('alert');
  expect(alert.textContent).toBe('GTD is waiting to import your Areas from Obsidian. Some Areas need attention: a duplicate ID, '
    + 'a TODO section GTD cannot read exactly. Nothing in the vault has changed. GTD tries again shortly; run bb gtd catalog check for the details.');
  expect(slot.queryByText(/could not load/)).toBeNull();
  slot.lifecycle.unmount();
});

test('an import waiting on a note with an unresolved sync conflict says so in words', async () => {
  const slot = catalogSetup(areasIndex, { stage: 'projects', reason: 'projects', categories: ['conflict'] });
  const alert = await slot.findByRole('alert');
  expect(alert.textContent).toBe('GTD is waiting to import your Projects from Obsidian. Some Projects need attention: a note with an '
    + 'unresolved sync conflict. Nothing in the vault has changed. GTD tries again shortly; run bb gtd catalog check for the details.');
  slot.lifecycle.unmount();
});

test('in the evening in Vancouver the return date field starts at tomorrow in Vancouver, not the day after', async () => {
  // 6:30 pm on 9 December in Vancouver is already 10 December in UTC.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-12-10T01:30:00Z'));
  try {
    const gmail = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQ';
    const links = { active: { links: [{ title: 'Quote', url: gmail + 'a' }] }, archived: { links: [] },
      snoozed: { links: [{ title: 'Invoice', url: gmail + 'b', returnDate: '2026-12-12' }] } };
    const ok = { status: 'ok', unread: 0, sender: null, latestAt: null };
    const panel = app.navPanels.find(panel => panel.path === woodwork.panel)!;
    const slot = renderSlot(panel, { subPath: woodwork.subPath ?? '' }, { rpc: {
      inventoryRevision: async () => null,
      browseInventory: async () => ({ projects: { source, projects: [project], complete: true, warnings: [] },
        areas: { source, areas: [{ id: 'Areas/Learning.md', title: 'Learning' }], complete: true, warnings: [] } }),
      readNoteActions: async () => ({ version: 'a'.repeat(64), actions: [] }),
      readRelationships: async () => ({ state: 'ready', peopleFolder: 'People', relationships: [] }),
      readThreadLinks: async () => ({}),
      readLinkedThreads: async () => [],
      readCorrespondence: async () => links,
      refreshCorrespondence: async () => ({ correspondence: links, returned: [], snoozedMailIncomplete: false,
        mail: [{ url: gmail + 'a', mail: ok }, { url: gmail + 'b', mail: ok }] }),
    }, sidebarThreads: { status: 'ready', threads: [] } } as never);
    fireEvent.click(await slot.findByRole('button', { name: 'Snooze Quote' }));
    expect((slot.getByLabelText('Return date') as HTMLInputElement).min).toBe('2026-12-10');
    fireEvent.click(slot.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(slot.getByRole('button', { name: 'Change return date for Invoice' }));
    expect((slot.getByLabelText('Return date') as HTMLInputElement).min).toBe('2026-12-10');
    slot.lifecycle.unmount();
  } finally { vi.useRealTimers(); }
});

test('while email refreshes in the background the conversation controls stay usable, and a save made then is read back after it', async () => {
  const gmail = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzR';
  let returnDate = '2027-01-12', reads = 0, release: (() => void) | undefined;
  const links = () => ({ active: { links: [] }, archived: { links: [] }, snoozed: { links: [{ title: 'Invoice', url: gmail, returnDate }] } });
  const ok = { status: 'ok', unread: 0, sender: null, latestAt: null };
  const panel = app.navPanels.find(panel => panel.path === woodwork.panel)!;
  const slot = renderSlot(panel, { subPath: woodwork.subPath ?? '' }, { rpc: {
    inventoryRevision: async () => null,
    browseInventory: async () => ({ projects: { source, projects: [project], complete: true, warnings: [] },
      areas: { source, areas: [{ id: 'Areas/Learning.md', title: 'Learning' }], complete: true, warnings: [] } }),
    readNoteActions: async () => ({ version: 'a'.repeat(64), actions: [] }),
    readRelationships: async () => ({ state: 'ready', peopleFolder: 'People', relationships: [] }),
    readThreadLinks: async () => ({}),
    readLinkedThreads: async () => [],
    readCorrespondence: async () => { reads++; return links(); },
    refreshCorrespondence: async () => {
      // Every refresh after the first waits until the test lets it finish.
      if (reads > 1) await new Promise<void>(resolve => { release = resolve; });
      return { correspondence: links(), returned: [], snoozedMailIncomplete: false, mail: [{ url: gmail, mail: ok }] };
    },
    changeCorrespondenceSnooze: async (input: unknown) => {
      returnDate = (input as { change: { returnDate: string } }).change.returnDate;
      return { state: 'snoozed' };
    },
  }, sidebarThreads: { status: 'ready', threads: [] } } as never);
  const change = await slot.findByRole('button', { name: 'Change return date for Invoice' });
  await vi.waitFor(() => expect(change.hasAttribute('disabled')).toBe(false));
  // Returning to the tab refreshes email; the controls stay enabled while it runs.
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  expect(slot.getByRole('button', { name: 'Change return date for Invoice' }).hasAttribute('disabled')).toBe(false);
  expect(slot.getByRole('button', { name: 'Unsnooze Invoice' }).hasAttribute('disabled')).toBe(false);
  fireEvent.click(slot.getByRole('button', { name: 'Change return date for Invoice' }));
  fireEvent.change(slot.getByLabelText('Return date'), { target: { value: '2027-02-01' } });
  fireEvent.submit(slot.getByRole('form', { name: 'Return date for Invoice' }));
  await slot.findByText('Snoozed until Feb 1, 2027.');
  const readsAtSave = reads;
  const first = release!;
  release = undefined;
  first();
  // The refresh asked for by the save runs after the one in flight, and shows the new date.
  await vi.waitFor(() => expect(reads).toBeGreaterThan(readsAtSave));
  await vi.waitFor(() => { release?.(); expect(slot.getByText('Feb 1, 2027')).toBeTruthy(); });
  slot.lifecycle.unmount();
});

test('attaching again after a lost reply sends the same Project, link and title under a new operation ID', async () => {
  const gmail = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzT';
  const adds: { source: string; id: string; url: string; title: string; operationId: string }[] = [];
  const panel = app.navPanels.find(panel => panel.path === woodwork.panel)!;
  const slot = renderSlot(panel, { subPath: woodwork.subPath ?? '' }, { rpc: {
    inventoryRevision: async () => null,
    browseInventory: async () => ({ projects: { source, projects: [project], complete: true, warnings: [] },
      areas: { source, areas: [{ id: 'Areas/Learning.md', title: 'Learning' }], complete: true, warnings: [] } }),
    readNoteActions: async () => ({ version: 'a'.repeat(64), actions: [] }),
    readRelationships: async () => ({ state: 'ready', peopleFolder: 'People', relationships: [] }),
    readThreadLinks: async () => ({}),
    readLinkedThreads: async () => [],
    readCorrespondence: async () => ({ active: { links: [] }, archived: { links: [] }, snoozed: { links: [] } }),
    refreshCorrespondence: async () => ({ correspondence: { active: { links: [] }, archived: { links: [] }, snoozed: { links: [] } },
      returned: [], snoozedMailIncomplete: false, mail: [] }),
    findArchivedMail: async () => ({ status: 'ok', partial: false, hasMore: false,
      matches: [{ account: 'a'.repeat(64), id: 7, email: 'person@example.com', subject: 'Plane blades', from: null, sentAt: null }] }),
    verifyArchivedMail: async () => ({ status: 'verified', url: gmail, title: 'Plane blades' }),
    addCorrespondence: async (input: never) => {
      adds.push(input);
      // The first reply is lost; GTD saved the link, so the second request finds it linked.
      if (adds.length === 1) throw new Error('Synthetic lost reply');
      return { state: 'already_linked', status: 'active', conversationId: 'c'.repeat(64) };
    },
  }, sidebarThreads: { status: 'ready', threads: [] } } as never);
  fireEvent.click(await slot.findByText('Find and attach'));
  fireEvent.change(slot.getByLabelText('Search archived mail'), { target: { value: 'plane' } });
  fireEvent.click(slot.getByRole('button', { name: 'Search' }));
  fireEvent.click(await slot.findByRole('button', { name: 'Verify Plane blades in person@example.com' }));
  fireEvent.click(await slot.findByRole('button', { name: 'Attach verified conversation' }));
  await slot.findByText('The conversation could not be attached. Refresh email and try again.');
  const again = await slot.findByRole('button', { name: 'Attach verified conversation' });
  await vi.waitFor(() => expect(again.hasAttribute('disabled')).toBe(false));
  fireEvent.click(again);
  await slot.findByText('Conversation is already linked in active.');
  // The page never repeats an operation ID: its second attempt is a new request, answered from what GTD has.
  expect(adds.map(({ operationId: _id, ...request }) => request)).toEqual([0, 1].map(() => ({ source: ref.source, id: ref.id, url: gmail, title: 'Plane blades' })));
  expect(adds[1]!.operationId).not.toBe(adds[0]!.operationId);
  slot.lifecycle.unmount();
});

test('a long Archived list shows its newest 40 first and reveals older ones 40 at a time, with no mail lookups', async () => {
  const gmail = 'https://mail.google.com/mail/u/0/#inbox/FMfcgzS';
  const archived = Array.from({ length: 90 }, (_, n) => ({ title: `Old ${90 - n}`, url: `${gmail}${90 - n}` }));
  const links = { active: { links: [] }, archived: { links: archived }, snoozed: { links: [] } };
  let lookups = 0;
  const panel = app.navPanels.find(panel => panel.path === woodwork.panel)!;
  const slot = renderSlot(panel, { subPath: woodwork.subPath ?? '' }, { rpc: {
    inventoryRevision: async () => null,
    browseInventory: async () => ({ projects: { source, projects: [project], complete: true, warnings: [] },
      areas: { source, areas: [{ id: 'Areas/Learning.md', title: 'Learning' }], complete: true, warnings: [] } }),
    readNoteActions: async () => ({ version: 'a'.repeat(64), actions: [] }),
    readRelationships: async () => ({ state: 'ready', peopleFolder: 'People', relationships: [] }),
    readThreadLinks: async () => ({}),
    readLinkedThreads: async () => [],
    readCorrespondence: async () => links,
    refreshCorrespondence: async () => { lookups++; return { correspondence: links, returned: [], snoozedMailIncomplete: false, mail: [] }; },
  }, sidebarThreads: { status: 'ready', threads: [] } } as never);
  fireEvent.click(await slot.findByRole('radio', { name: 'Archived' }));
  const rows = () => slot.getAllByRole('link').filter(link => link.textContent?.startsWith('Old ')).map(link => link.textContent);
  expect(rows()).toEqual(archived.slice(0, 40).map(row => row.title));
  fireEvent.click(slot.getByRole('button', { name: 'Show older conversations (50 more)' }));
  expect(rows()).toHaveLength(80);
  fireEvent.click(slot.getByRole('button', { name: 'Show older conversations (10 more)' }));
  expect(rows()).toEqual(archived.map(row => row.title));
  expect(slot.queryByRole('button', { name: /Show older/ })).toBeNull();
  expect(document.activeElement?.textContent).toBe('Old 10');
  expect(lookups).toBe(0);
  slot.lifecycle.unmount();
});

// ---- The bio form on the person page, and the tool's review form, after a save that was not saved (Plan 072) ----
const bioPerson = { source: 'one', id: 'person-1' };
const bioRecord = { name: 'Avery Example', initials: 'AE', version: 'a'.repeat(64), avatar: null, href: '/x', bio: 'Old bio.' };
const bioDraftId = '11111111-1111-4111-8111-111111111111';
const bioSources = [{ title: 'Board', url: 'https://example.org/a' }];
/** His edits, with a space at the end he typed: the form keeps them as typed and saves them trimmed. */
const typed = 'My edited synthetic bio. ';
type BioReply = (input: { operationId: string; text: string; draftId: string }) => unknown;
/** The person page with a draft open and his text typed in; `replies` answer each save in turn. */
async function bioPage(replies: BioReply[], readPerson: () => Promise<unknown> = async () => bioRecord) {
  const saves: { operationId: string; text: string; draftId: string }[] = [];
  const pending: (() => void)[] = [];
  const panel = app.navPanels.find(p => p.path === 'people')!;
  const slot = renderSlot(panel, { subPath: recordDestination('people', bioPerson.source, bioPerson.id).subPath ?? '' }, { rpc: {
    readPerson,
    readPersonPortrait: async () => null,
    listPersonRelationships: async () => ({ relationships: [] }),
    draftPersonBio: async () => ({ outcome: 'draft', draftId: bioDraftId, text: 'A synthetic draft.', sources: bioSources }),
    savePersonBio: async (input: any) => { saves.push(input); return replies[saves.length - 1]!(input); },
  } as any });
  fireEvent.click(await slot.findByRole('button', { name: 'Draft bio' }));
  const editor = await slot.findByRole('textbox', { name: 'Bio draft' }) as HTMLTextAreaElement;
  fireEvent.change(editor, { target: { value: typed } });
  return { slot, saves, editor, pending };
}
const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 5)); });
const bioAnswer = (outcome: string, reason?: string): BioReply => input => ({ operationId: input.operationId, outcome, ...(reason && { reason }) });
/** The words the focused control is described by, as a screen reader reads them on focus. */
const described = () => document.getElementById(document.activeElement?.getAttribute('aria-describedby') ?? '')?.textContent ?? null;
/** What the open form shows: his text, whether Save bio is offered, what Close or Cancel reads, the status words and the focus. */
function bioShown(slot: ReturnType<typeof renderSlot>) {
  const editor = slot.queryByRole('textbox', { name: 'Bio draft' }) as HTMLTextAreaElement | null;
  const save = slot.queryByRole('button', { name: 'Save bio' });
  return { text: editor?.value ?? null, readOnly: editor?.readOnly ?? null, save: !!save,
    dismiss: slot.queryByRole('button', { name: 'Close' }) ? 'Close' : slot.queryByRole('button', { name: 'Cancel' }) ? 'Cancel' : null,
    status: slot.queryAllByRole('status').map(s => s.textContent).filter(Boolean),
    focus: document.activeElement === editor ? 'text' : document.activeElement === save ? 'save' : document.activeElement?.textContent ?? 'none' };
}

for (const [reason, words] of [
  ['busy', 'Obsidian is busy, so the bio was not saved. Save it again in a moment.'],
  ['unavailable', 'Could not save the bio. Check the People note in Obsidian, then save again.'],
  [undefined, 'Could not save the bio. Check the People note in Obsidian, then save again.'],
  ['invalid_section', 'Could not fit the bio into the People note. Take any heading or code block out of the bio, then save again. If the note\'s own formatting is wrong, correct it in Obsidian and draft a new bio.'],
] as const) test(`a bio save not saved (${reason ?? 'no reason'}) keeps his text as typed, says to save again, and saving again sends the same draft and text`, async () => {
  const { slot, saves } = await bioPage([bioAnswer('not_saved', reason), bioAnswer('saved_locally_pending_sync')]);
  fireEvent.click(slot.getByRole('button', { name: 'Save bio' }));
  await settle();
  expect(bioShown(slot)).toEqual({ text: typed, readOnly: false, save: true, dismiss: 'Cancel', status: [words], focus: 'save' });
  expect(described()).toBe(words);
  fireEvent.click(slot.getByRole('button', { name: 'Save bio' }));
  await settle();
  expect(saves.map(({ draftId, text }) => [draftId, text])).toEqual([[bioDraftId, typed.trim()], [bioDraftId, typed.trim()]]);
  expect(saves[0]!.operationId).not.toBe(saves[1]!.operationId);
  expect(slot.queryByRole('textbox', { name: 'Bio draft' })).toBeNull();
  expect(slot.getByRole('status').textContent).toBe('Bio saved in Obsidian.');
});

for (const [reason, words] of [
  ['changed', 'The People note changed. Draft a new bio to review the current note. Your text is still here to copy.'],
  ['expired', 'This draft expired. Draft a new bio. Your text is still here to copy.'],
] as const) test(`a bio save answered ${reason} keeps his text read-only to copy, offers no save, and Close returns to Draft bio`, async () => {
  const { slot, saves } = await bioPage([bioAnswer('not_saved', reason)]);
  fireEvent.click(slot.getByRole('button', { name: 'Save bio' }));
  await settle();
  expect(bioShown(slot)).toEqual({ text: typed, readOnly: true, save: false, dismiss: 'Close', status: [words], focus: 'text' });
  // A submit from the keyboard in the read-only box sends nothing.
  fireEvent.submit(slot.getByRole('textbox', { name: 'Bio draft' }).closest('form')!);
  await settle();
  expect(saves).toHaveLength(1);
  fireEvent.click(slot.getByRole('button', { name: 'Close' }));
  await settle();
  expect(slot.queryByRole('textbox', { name: 'Bio draft' })).toBeNull();
  expect(document.activeElement).toBe(slot.getByRole('button', { name: 'Draft bio' }));
  expect(slot.queryAllByRole('status').map(s => s.textContent)).toEqual([]);
});

for (const [name, reply] of [['uncertain', bioAnswer('uncertain')], ['a thrown call', (() => { throw new Error('synthetic'); }) as BioReply]] as const)
  test(`an unconfirmed bio save (${name}) keeps his text read-only, offers no save, and holds Draft bio after Close`, async () => {
    const { slot, saves } = await bioPage([reply]);
    fireEvent.click(slot.getByRole('button', { name: 'Save bio' }));
    await settle();
    const receipt = `Save unconfirmed. Check Obsidian receipt ${saves[0]!.operationId}.`;
    expect(bioShown(slot)).toEqual({ text: typed, readOnly: true, save: false, dismiss: 'Close', status: [receipt + ' Your text is still here to copy.'], focus: 'text' });
    fireEvent.click(slot.getByRole('button', { name: 'Close' }));
    await settle();
    expect((slot.getByRole('button', { name: 'Draft bio' }) as HTMLButtonElement).disabled).toBe(true);
    expect(slot.getByRole('status').textContent).toBe(receipt);
    // Draft bio is held, so focus goes to the receipt rather than being lost.
    expect(document.activeElement).toBe(slot.getByRole('status'));
  });

test('a bio save not saved keeps his text even if the person page has to load again around the form', async () => {
  let reads = 0;
  const { slot, saves } = await bioPage([bioAnswer('not_saved', 'busy'), bioAnswer('saved_locally_pending_sync')],
    async () => { if (++reads === 2) throw new Error('synthetic'); return bioRecord; });
  fireEvent.click(slot.getByRole('button', { name: 'Save bio' }));
  await settle();
  // The reload after the answer failed: the bio section is gone until Retry.
  expect(slot.queryByRole('textbox', { name: 'Bio draft' })).toBeNull();
  fireEvent.click(await slot.findByRole('button', { name: 'Retry' }));
  await settle();
  expect(bioShown(slot)).toMatchObject({ text: typed.trim(), readOnly: false, save: true });
  fireEvent.click(slot.getByRole('button', { name: 'Save bio' }));
  await settle();
  expect(saves.map(({ draftId, text }) => [draftId, text])).toEqual([[bioDraftId, typed.trim()], [bioDraftId, typed.trim()]]);
});

test('a saved bio closes the form and says so, as before', async () => {
  const { slot, saves } = await bioPage([bioAnswer('saved_locally_pending_sync')]);
  fireEvent.click(slot.getByRole('button', { name: 'Save bio' }));
  await settle();
  expect(saves.map(save => save.text)).toEqual([typed.trim()]);
  expect(slot.queryByRole('textbox', { name: 'Bio draft' })).toBeNull();
  expect(slot.getByRole('status').textContent).toBe('Bio saved in Obsidian.');
});

test('Save bio pressed twice quickly while the first save is out sends one save', async () => {
  let answer!: () => void;
  const { slot, saves } = await bioPage([input => new Promise(resolve => { answer = () => resolve(bioAnswer('not_saved', 'busy')(input)); })]);
  const form = slot.getByRole('textbox', { name: 'Bio draft' }).closest('form')!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  fireEvent.click(slot.getByRole('button', { name: /Sav/ }));
  await settle();
  expect(saves).toHaveLength(1);
  answer();
  await settle();
  expect(bioShown(slot).save).toBe(true);
});

test('the tool\'s review form after a save not saved shows the text he submitted and the answer, to save again or only to close', async () => {
  const interaction = app.pendingInteractions.find(p => p.id === 'person-bio')!;
  const form = (notSaved?: object) => {
    const submitted: unknown[] = [];
    let cancelled = 0;
    const slot = renderSlot(interaction, { interaction: { id: 'i-' + Math.random(), rendererId: 'person-bio', title: 'Bio', payload: { text: typed.trim(), sources: bioSources, ...(notSaved && { notSaved }) } } as any,
      submit: async (value: unknown) => { submitted.push(value); }, cancel: async () => { cancelled++; } });
    return { slot, submitted, cancelled: () => cancelled };
  };
  const operationId = '01900000-0000-7000-8000-000000000001';
  const retry = form({ operationId, outcome: 'not_saved', reason: 'busy' });
  expect(bioShown(retry.slot)).toEqual({ text: typed.trim(), readOnly: false, save: true, dismiss: 'Cancel',
    status: ['Obsidian is busy, so the bio was not saved. Save it again in a moment.'], focus: 'save' });
  // The form opens with the answer already in it, so it is announced through the control that has focus.
  expect(described()).toBe('Obsidian is busy, so the bio was not saved. Save it again in a moment.');
  fireEvent.click(retry.slot.getByRole('button', { name: 'Save bio' }));
  await settle();
  expect(retry.submitted).toEqual([typed.trim()]);
  cleanup();
  for (const [notSaved, words] of [[{ operationId, outcome: 'not_saved', reason: 'changed' }, 'The People note changed. Draft a new bio to review the current note. Your text is still here to copy.'],
    [{ operationId, outcome: 'uncertain' }, `Save unconfirmed. Check Obsidian receipt ${operationId}. Your text is still here to copy.`]] as const) {
    const shown = form(notSaved);
    expect(bioShown(shown.slot)).toEqual({ text: typed.trim(), readOnly: true, save: false, dismiss: 'Close', status: [words], focus: 'text' });
    expect(described()).toBe(words);
    fireEvent.submit(shown.slot.getByRole('textbox', { name: 'Bio draft' }).closest('form')!);
    fireEvent.click(shown.slot.getByRole('button', { name: 'Close' }));
    await settle();
    expect([shown.submitted, shown.cancelled()]).toEqual([[], 1]);
    cleanup();
  }
});

test('a Done Project\'s page says how it was marked Done, linking the agent\'s thread; one with no record says nothing', async () => {
  const slot = setup('done-agent', undefined, woodwork);
  await slot.findByRole('heading', { name: project.title });
  const reason = slot.container.querySelector('.gtd-done-reason')!;
  expect(reason.textContent).toBe('Marked Done on 12 December 2026 at 2:02 pm by an agent in a thread. 1 linked thread was archived.');
  expect(within(reason as HTMLElement).getByRole('link', { name: 'a thread' }).getAttribute('href')).toBe('/threads/thr_agent');
  slot.lifecycle.unmount();
  const none = setup('done-unknown', undefined, woodwork);
  await none.findByRole('heading', { name: project.title });
  expect(none.container.querySelector('.gtd-done-reason')).toBeNull();
  none.lifecycle.unmount();
});
