import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { RecordReference } from './record-reference.tsx';
import { noteOperationId } from './core/operation-id.ts';
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { definePluginApp, useRpc, useBbNavigate, useRealtimeConnectionState, experimental_useRpcQuery as useRpcQuery, experimental_useSidebarThreads as useThreads, experimental_useSidebarThreadSplit as useSplit, experimental_ThreadActionsMenu as ThreadMenu, experimental_ThreadActionsContextMenu as ThreadContextMenu, experimental_Icon as Icon, experimental_ThreadStatusGlyph as StatusGlyph, experimental_ThreadTitleText as TitleText, experimental_THREAD_CONTEXT_SEGMENT_GROUPS, ThreadTitle, type ExperimentalThreadContextSegmentInput, type PluginNavPanelProps, type PluginSidebarThread } from '@get-bb/plugin-sdk/app';
import { rpcContract, reference, projectName, type linkedThreadList, type projectActionInput, type importWaiting } from './contract.ts';
import type { z } from 'zod';
import { projectAreaIds, type Area, type Project, type ProjectSnapshot } from './core/model.ts';
import { projectAreas } from './core/area-presentation.ts';
import { areasIndex, hrefDestination, obsidianNoteHref, panelHref, readRoute, recordDestination, unassignedArea, type PanelPath } from './app-routes.ts';
import { ContextPill, useContexts } from './context-controls.tsx';
import { ActionText } from './action-text.tsx';
import { useActionPeople } from './action-people.ts';
import { matchesActionContexts, splitActionContexts } from './core/contexts.ts';
import { ProjectCorrespondence } from './project-correspondence.tsx';
import { useAreaMailStatus } from './area-mail-status.ts';
import { AreaStandard } from './area-standard.tsx';
import { NoteActions } from './note-actions.tsx';
import { PanelLink } from './panel-link.tsx';
import { FlowPanel } from './flow-panel.tsx';
import { InStepPanel } from './in-step-panel.tsx';
import { GtdTabs } from './gtd-tabs.tsx';
import { PersonPanel } from './person-page.tsx';
import { BioInteraction } from './person-bio-form.tsx';
import { NoteRelationships } from './note-relationships.tsx';
import { FoldableSection } from './foldable-section.tsx';
import { FilterControls, FilterOption } from './filter-controls.tsx';
import { obsidianNoteActions, RowActions, type RowAction } from './row-actions.tsx';
import { celebrateProject, ProjectFireworks } from './project-fireworks.tsx';
import { doneThreadLink } from './domain/hold-words.ts';
import { ProjectionSettings } from './projection-settings.tsx';
import './app.css';
const key = (source: string, id: string) => JSON.stringify([source, id]);
let inventoryRevision = 0;
function refreshInventory(fresh = false) {
  ++inventoryRevision;
  window.dispatchEvent(new CustomEvent('gtd:inventory', { detail: fresh }));
}

type InventoryState = { projects: Project[]; areas: Area[]; source: string; standalone?: boolean; obsidian?: ProjectSnapshot['source']['obsidian']; revision: number; error: string; projectsPartial: boolean; areasPartial: boolean; malformedFrontmatter: string[] };
const emptyInventory: InventoryState = { projects: [], areas: [], source: '', revision: -1, error: '', projectsPartial: false, areasPartial: false, malformedFrontmatter: [] };
type InventoryRpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type InventoryResponse = Awaited<ReturnType<typeof browseInventory>>;
type Pending<T> = { promise: Promise<T>; users: number };
function subscribe<T>(pending: Map<string, Pending<T>>, key: string, load: () => Promise<T>) {
  let entry = pending.get(key);
  if (!entry) {
    entry = { promise: load(), users: 0 };
    pending.set(key, entry);
  }
  const current = entry;
  const clear = () => { if (pending.get(key) === current) pending.delete(key); };
  if (current.users++ === 0) void current.promise.then(clear, clear);
  return { promise: current.promise, release: () => { if (--current.users === 0) clear(); } };
}
const pendingInventory = new Map<string, Pending<InventoryResponse>>();
const categoryWords: Record<string, string> = {
  id_not_an_area_id: 'an id that is not an Area ID', duplicate_id: 'a duplicate ID', owner_mismatch: 'Actions held for another Area',
  todo_unreadable: 'a TODO section GTD cannot read exactly', note_layout: 'a note apart from its folder',
  area_outside_areas: 'a Project filed in a note outside Areas', duplicate_title: 'a duplicate title',
  pending_change: 'a change still being saved', owner_unmatched: 'Actions held for an Area GTD cannot find',
  table_unreadable: 'a Relationships table GTD cannot read exactly', person_missing: 'a Relationships row with no People note',
  note_missing: 'a missing note', note_unreadable: 'a People note GTD cannot read',
  standard_unreadable: 'a Standard section GTD cannot read exactly',
  section_unreadable: 'a conversation section GTD cannot read exactly', conversations_invalid: 'a conversation section with other content',
  legacy_section: 'an old Correspondence section', conflict: 'a note with an unresolved sync conflict',
};
/** Why the one-time import is waiting, in the owner's words. */
export function importWaitingMessage({ stage, reason, categories }: z.infer<typeof importWaiting>) {
  const what = stage === 'areas' ? 'Areas' : stage === 'people' ? 'People and their roles' : stage === 'profiles' ? 'People profiles'
    : stage === 'standards' ? 'Area standards' : stage === 'correspondence' ? 'saved email conversations' : 'Projects';
  const why = reason === 'vault_incomplete' ? 'Obsidian could not list the whole vault.'
    : reason === 'unavailable' ? 'Obsidian is not available.'
    : reason === 'not_read' ? 'GTD has not read this Area note yet.'
    : categories.length ? `Some ${stage === 'people' || stage === 'profiles' || stage === 'standards' || stage === 'correspondence' ? 'notes' : what} need attention: ${categories.map(category => categoryWords[category] ?? category.replaceAll('_', ' ')).join(', ')}.`
    : 'The import has not finished yet.';
  return `GTD is waiting to ${stage === 'profiles' ? 'copy' : 'import'} your ${what} from Obsidian. ${why} Nothing in the vault has changed. GTD tries again shortly; run bb gtd catalog ${stage === 'projects' || stage === 'areas' ? 'check' : 'status'} for the details.`;
}
class ImportWaiting extends Error {}
async function browseInventory(rpc: InventoryRpc, includeAreas: boolean, fresh: boolean) {
  const result = await rpc.call('browseInventory', { includeAreas, ...(fresh ? { fresh } : {}) });
  if ('waiting' in result) throw new ImportWaiting(importWaitingMessage(result.waiting));
  return result;
}

function useInventory(includeAreas: boolean, enabled = true) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [state, set] = useState(emptyInventory);
  const [{ revision, fresh }, revise] = useState(() => ({ revision: inventoryRevision, fresh: false }));
  useEffect(() => {
    const fn = (event: Event) => revise({ revision: inventoryRevision, fresh: (event as CustomEvent<boolean>).detail });
    window.addEventListener('gtd:inventory', fn);
    return () => window.removeEventListener('gtd:inventory', fn);
  }, []);
  useEffect(() => {
    if (!enabled) { set(emptyInventory); return; }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let release: (() => void) | undefined;
    const load = () => {
      const panelKey = `${revision}:panel`;
      const requestKey = includeAreas || pendingInventory.has(panelKey) ? panelKey : `${revision}:projects`;
      const { promise, release: unsubscribe } = subscribe(pendingInventory, requestKey, () => browseInventory(client.current, includeAreas, includeAreas && fresh));
      release = unsubscribe;
      void promise.then(({ projects, areas }) => {
        if (alive) set({
          projects: projects.projects, areas: includeAreas ? areas?.areas ?? [] : [], source: projects.source.id, revision, error: '',
          standalone: projects.source.backend === 'gtd', obsidian: projects.source.obsidian,
          projectsPartial: !projects.complete, areasPartial: includeAreas && !areas?.complete,
          malformedFrontmatter: [...new Set([...(projects.malformedFrontmatter ?? []), ...(includeAreas ? areas?.malformedFrontmatter ?? [] : [])])],
        });
      }, error => {
        if (alive) set(previous => ({
          ...previous, revision, error: error instanceof ImportWaiting ? error.message
            : previous.source ? 'GTD could not refresh. Showing the last loaded inventory.'
            : 'GTD could not load. Check its vault settings and try again.',
        }));
      });
    };
    if (includeAreas) load();
    // Give a sidebar mounting in the same render a chance to provide the
    // projects. Other thread surfaces only request projects.
    else timer = setTimeout(load, 0);
    return () => { alive = false; release?.(); if (timer !== undefined) clearTimeout(timer); };
  }, [enabled, includeAreas, revision, fresh]);
  const fetching = enabled && revision !== state.revision;
  return { ...(enabled ? state : emptyInventory), fetching, loading: !enabled || (fetching && !state.source && !state.error) };
}

function useAutomaticInventoryRefresh(busy: boolean, fetching: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const connection = useRealtimeConnectionState();
  const connectedBefore = useRef(false);
  const reconcileThreadLinks = useRef(false);
  const [queued, queue] = useState(false);
  const [watchError, setWatchError] = useState(false);
  const retryWatch = useRef<() => void>(undefined);

  useEffect(() => {
    if (!queued || busy || fetching) return;
    const timer = setTimeout(() => {
      queue(false);
      refreshInventory(true);
      if (reconcileThreadLinks.current) {
        reconcileThreadLinks.current = false;
        linksChanged();
      }
    }, 150);
    return () => clearTimeout(timer);
  }, [queued, busy, fetching]);

  useEffect(() => {
    if (connection !== 'connected') return;
    if (connectedBefore.current) {
      reconcileThreadLinks.current = true;
      queue(true);
    }
    connectedBefore.current = true;
  }, [connection]);

  useEffect(() => {
    let disposed = false, checking = false, failed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previous: string | undefined;
    const check = async () => {
      if (disposed || checking || document.visibilityState === 'hidden') return;
      checking = true;
      try {
        const revision = await client.current.call('inventoryRevision', null);
        if (!disposed && revision !== null) {
          if (failed || revision !== previous) queue(true);
          previous = revision;
          failed = false;
          setWatchError(false);
        }
      } catch {
        if (!disposed) {
          failed = true;
          setWatchError(true);
        }
      } finally {
        checking = false;
        if (!disposed) timer = setTimeout(check, failed ? 10000 : 2000);
      }
    };
    const reconcile = () => {
      if (document.visibilityState === 'hidden') return;
      reconcileThreadLinks.current = true;
      queue(true);
      probe();
    };
    const probe = () => {
      clearTimeout(timer);
      void check();
    };
    retryWatch.current = probe;
    window.addEventListener('focus', reconcile);
    document.addEventListener('visibilitychange', reconcile);
    void check();
    return () => {
      disposed = true;
      retryWatch.current = undefined;
      clearTimeout(timer);
      window.removeEventListener('focus', reconcile);
      document.removeEventListener('visibilitychange', reconcile);
    };
  }, []);
  return { watchError, retryWatch };
}

function linksChanged() {
  window.dispatchEvent(new Event('gtd:changed'));
}
function useLinks(ids: Iterable<string>) {
  const threadIds = [...new Set(ids)].sort();
  const enabled = threadIds.length > 0;
  const { data: links, error, isLoading, refetch } = useRpcQuery({ contract: rpcContract, method: 'readThreadLinks', input: { threadIds }, enabled });
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => { void refetch(); };
    window.addEventListener('gtd:changed', refresh);
    return () => window.removeEventListener('gtd:changed', refresh);
  }, [enabled, refetch]);
  const hasCurrentRoster = !error && threadIds.every(id => Object.hasOwn(links ?? {}, id));
  return { links: links ?? {}, error: Boolean(error), loading: isLoading, hasCurrentRoster };
}
type ProjectChange = z.infer<typeof projectActionInput>['change'];
function CreateProjectDialog({ area, source, standalone, onClose }: {
  area?: Area; source: string; standalone?: boolean; onClose: (created: boolean) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const headingId = useId();
  const descriptionId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const saving = useRef(false);
  const retryId = useRef<string>(undefined);
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [unconfirmed, setUnconfirmed] = useState(false);
  const name = projectName.safeParse(draft);
  useLayoutEffect(() => { dialog.current?.showModal(); input.current?.focus(); }, []);
  useLayoutEffect(() => { if (unconfirmed) closeButton.current?.focus(); }, [unconfirmed]);
  const close = (refresh = false) => {
    if (saving.current) return;
    dialog.current?.close();
    onClose(refresh);
  };
  const submit = async () => {
    if (!name.success || saving.current || unconfirmed) return;
    const operationId = retryId.current ?? noteOperationId();
    saving.current = true;
    setPending(true);
    setError('');
    const areaRef = area ? (standalone ? { areaId: area.id } : { id: area.id }) : {};
    const result = await rpc.call('createProject', { source, ...areaRef, name: name.data, operationId })
      .catch(() => ({ state: 'uncertain' } as const));
    saving.current = false;
    setPending(false);
    if (result.state === 'created') {
      close(true);
    } else if (result.state === 'uncertain') {
      if (standalone) {
        retryId.current = operationId;
        setError('GTD could not confirm the save. Retry this same request.');
      } else {
        setUnconfirmed(true);
        setError(`Obsidian could not confirm the save. Check the project list and the Obsidian receipt before trying again. Operation ID ${operationId}.`);
      }
    } else {
      retryId.current = undefined;
      setError(result.state === 'exists' ? 'This name is already in use in Projects. Choose a different name.'
        : standalone ? 'GTD could not save the project. Refresh the project list and try again.'
        : 'The project could not be saved. Check the Area and vault status, then try again.');
      input.current?.focus();
    }
  };
  return <dialog ref={dialog} className="gtd-project-dialog" aria-labelledby={headingId} aria-describedby={descriptionId}
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}>
    <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <h2 id={headingId}>Add project</h2>
      <p id={descriptionId} className="gtd-create-description">{area ? `Create an active project in ${area.title}.` : 'Create an active unassigned project.'}</p>
      <label>Project name
        <input ref={input} value={draft} maxLength={240} readOnly={pending || unconfirmed || !!retryId.current}
          onChange={event => { setDraft(event.target.value); setError(''); }} enterKeyHint="done" />
      </label>
      {draft.trim() && !name.success && <p className="gtd-create-description">Use a valid Obsidian filename.</p>}
      {error && <p className="gtd-create-description" role="alert">{error}</p>}
      {pending && <p className="gtd-create-description" role="status">{standalone ? 'Saving in GTD…' : 'Saving in Obsidian…'}</p>}
      <div className="gtd-edit-actions">
        <button ref={closeButton} type="button" disabled={pending} onClick={() => close()}>{unconfirmed ? 'Close' : 'Cancel'}</button>
        {!unconfirmed && <button type="submit" disabled={!name.success || pending}>{retryId.current ? 'Retry save' : 'Create project'}</button>}
      </div>
    </form>
  </dialog>;
}
function ProjectActionDialog({ action, project, areas, onClose }: {
  action: ProjectChange['kind']; project: Project; areas: Area[]; onClose: (change?: ProjectChange) => void;
}) {
  const descriptionId = useId();
  const [open, setOpen] = useState(true);
  const submitted = useRef<ProjectChange>(undefined);
  const originalAreas = projectAreaIds(project);
  const [selected, selectAreas] = useState(originalAreas);
  const [name, setName] = useState(project.title);
  const validName = projectName.safeParse(name);
  const title = action === 'rename' ? 'Rename project' : action === 'area' ? 'Edit Areas' : action === 'reopen' ? 'Reopen project'
    : project.status === 'done' ? 'Archive linked threads' : 'Mark as done';
  const options = [...areas, ...originalAreas.filter(id => !areas.some(area => area.id === id)).map(id => ({ id, title: id }))];
  const areasChanged = selected.length !== originalAreas.length || selected.some(id => !originalAreas.includes(id));
  const change: ProjectChange | undefined = action === 'rename' ? (validName.success ? { kind: action, name: validName.data } : undefined)
    : action === 'area' ? (areasChanged ? { kind: action, areaPaths: [...selected] } : undefined) : { kind: action };
  const dirty = action === 'rename' ? name !== project.title : action === 'area' && areasChanged;
  const description = action === 'reopen' ? `Move “${project.title}” to Active in GTD.`
    : action !== 'done' ? undefined : project.status === 'done'
    ? `Archive all BB threads linked to “${project.title}”.`
    : `Move “${project.title}” to Done and archive all its linked BB threads.`;
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogContent hideCloseButton className="gtd-project-action-dialog max-w-[25rem] max-h-[calc(100dvh-2rem)] overflow-y-auto"
      aria-describedby={description ? descriptionId : undefined}
      compactContentClassName={dirty ? 'gtd-project-draft' : undefined}
      onPointerDownOutside={event => { if (dirty) event.preventDefault(); }}
      onAfterCloseAutoFocus={() => onClose(submitted.current)}>
      <form onSubmit={event => {
        event.preventDefault();
        if (!open || !change || submitted.current) return;
        submitted.current = change;
        setOpen(false);
      }}>
        <DialogTitle>{title}</DialogTitle>
        {action === 'area' ? <fieldset className="gtd-area-options" aria-label="Project Areas">
          {options.map(item => <label key={item.id}>
            <input type="checkbox" checked={selected.includes(item.id)} disabled={selected.length >= 8 && !selected.includes(item.id)}
              onChange={event => selectAreas(event.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} />
            <span>{item.title}</span>
          </label>)}
          {selected.length >= 8 && <p role="status">Up to eight Areas per project.</p>}
        </fieldset> : action === 'rename' ? <label>Project name
          <input value={name} onChange={event => setName(event.target.value)} maxLength={240} autoFocus />
        </label> : <DialogDescription id={descriptionId}>{description}</DialogDescription>}
        {action === 'rename' && name.trim() && !validName.success && <p>Use a valid Obsidian filename.</p>}
        <div className="gtd-edit-actions">
          <DialogClose type="button" autoFocus={action !== 'rename'}>Cancel</DialogClose>
          <button type="submit" disabled={!change}>{action === 'area' ? 'Save Areas' : action === 'rename' ? 'Rename' : title}</button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

type ActionsView = z.output<typeof rpcContract.browseActions.output>;

function ActionsPanel() {
  const modeGroup = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [mode, setMode] = useState<'next' | 'all' | 'in_progress'>('next');
  const [selected, setSelected] = useState<(string | null)[]>([]);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ data?: ActionsView; error?: boolean }>({});
  const { catalog, error: contextError } = useContexts(true, revision);

  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    let current = true;
    setState({});
    void client.current.call('browseActions', null).then(
      data => { if (current) setState({ data }); },
      () => { if (current) setState({ error: true }); },
    );
    return () => { current = false; };
  }, [revision]);

  const { data, error } = state;
  const catalogMatches = !!catalog && (!data || catalog.source === data.source);
  const colors = catalogMatches ? catalog.colors : undefined;
  const actions = (data?.actions ?? []).map(action => ({ ...action, ...splitActionContexts(action.text) }));
  const names = [...new Set([
    ...(catalogMatches ? catalog.names : []),
    ...actions.flatMap(action => action.names),
    ...selected.filter(name => name !== null),
  ])].sort((a, b) => a.localeCompare(b));
  const rows = actions.filter(action => (mode !== 'next' || action.next)
    && (mode !== 'in_progress' || action.status === 'in_progress')
    && matchesActionContexts(action.names, selected));
  const people = useActionPeople(data?.source, rows.map(action => action.text));
  const toggleContext = (name: string | null) => setSelected(current =>
    current.includes(name) ? current.filter(value => value !== name) : [...current, name]);
  const loading = !data && !error;
  return <section className="gtd-nav" aria-label="Personal GTD actions">
    <div className="gtd-content">
      <header className="gtd-page-header">
        <GtdTabs active="actions" />
        <div className="gtd-page-heading">
          <h1 ref={heading} tabIndex={-1}>Actions</h1>
          <FilterControls label="actions" active={mode !== 'next' || selected.length > 0} action={
            <button type="button" disabled={loading} onClick={() => setRevision(value => value + 1)}>Refresh</button>
          }>
            <fieldset className="gtd-action-filter-group">
              <legend>Show</legend>
              <FilterOption type="radio" name={modeGroup} label="Next Actions" checked={mode === 'next'} onChange={() => setMode('next')} />
              <FilterOption type="radio" name={modeGroup} label="All Actions" checked={mode === 'all'} onChange={() => setMode('all')} />
              <FilterOption type="radio" name={modeGroup} label="In progress" checked={mode === 'in_progress'} onChange={() => setMode('in_progress')} />
            </fieldset>
            <fieldset className="gtd-action-filter-group">
              <legend>Contexts</legend>
              <FilterOption type="checkbox" label="No context" checked={selected.includes(null)} onChange={() => toggleContext(null)} />
              {names.map(name => <FilterOption key={name} type="checkbox" checked={selected.includes(name)} onChange={() => toggleContext(name)}>
                <ContextPill name={name} colors={colors} />
              </FilterOption>)}
              <button type="button" aria-disabled={!selected.length} onClick={() => { if (selected.length) setSelected([]); }}>Clear contexts</button>
            </fieldset>
          </FilterControls>
        </div>
      </header>
      {!data?.projectsOnly && (contextError || (catalog && !catalogMatches)) &&
        <p role="status">Some contexts could not be loaded. Use Refresh to try again.</p>}
      {data?.projectsOnly ? <p role="status">Showing Project actions. Area actions require Obsidian.</p>
        : data && !(mode === 'next' ? data.nextComplete : data.complete) &&
          <p role="status">Some actions could not be loaded. Use Refresh to try again.</p>}
      {loading ? <p role="status">Loading actions…</p>
        : error ? <p role="alert">Could not load actions. Check your GTD vault settings and try again.</p>
          : !rows.length ? <p className="gtd-empty" role="status">No matching actions.</p>
            : <ul className="gtd-action-list gtd-action-browser-list">
              {rows.map(action => <li key={action.actionId ?? JSON.stringify([action.kind, action.id, action.line])}>
                <ActionText className="gtd-note-actions-text" text={action.text} people={people} contextColors={colors}>
                  {action.status === 'in_progress' && <span className="gtd-row-status">In progress</span>}
                  <div className="gtd-action-owner">
                    {action.areas.map((area, index) => <React.Fragment key={area.id}>
                      {index > 0 && ', '}
                      <PanelLink destination={recordDestination('areas', data!.source, area.id)}>{area.title}</PanelLink>
                    </React.Fragment>)}
                    {action.kind === 'project' && <>
                      {action.areas.length > 0 && <span aria-hidden="true"> / </span>}
                      <PanelLink destination={recordDestination('projects', data!.source, action.id)}>{action.title}</PanelLink>
                    </>}
                  </div>
                </ActionText>
              </li>)}
            </ul>}
    </div>
  </section>;
}

function useComposerRecord({ threadId }: ExperimentalThreadContextSegmentInput) {
  const { threads } = useThreads();
  const topLevel = threads.find(thread => thread.id === threadId)?.parentThreadId === null;
  const { links, hasCurrentRoster } = useLinks(topLevel ? [threadId] : []);
  if (!topLevel || !hasCurrentRoster) return;
  const project = reference.safeParse(links[threadId]?.project).data;
  if (project) return { ...project, kind: 'Project' as const, panel: 'projects' as const };
  const area = reference.safeParse(links[threadId]?.area).data;
  if (area) return { ...area, kind: 'Area' as const, panel: 'areas' as const };
}

function ComposerRecordSummary({ input, kind }: { input: ExperimentalThreadContextSegmentInput; kind: 'Project' | 'Area' }) {
  const record = useComposerRecord(input);
  const inventory = useInventory(true, record?.kind === kind);
  if (record?.kind !== kind) return null;
  const sameSource = inventory.source === record.source;
  const project = kind === 'Project' && sameSource ? inventory.projects.find(item => item.id === record.id) : undefined;
  const area = kind === 'Area' && sameSource ? inventory.areas.find(item => item.id === record.id) : undefined;
  const areas = projectAreas(inventory.areas, project);
  const name = record.id.replace(/\/$/, '').split('/').at(-1);
  const fallback = kind === 'Area' && !record.id.includes('/') && !record.id.endsWith('.md')
    ? 'Area' : (record.id.endsWith('/') ? name : name?.replace(/\.md$/, '')) || record.id;
  const title = project?.title ?? area?.title ?? fallback;
  const references = areas.map(area => ({ title: area.title, href: panelHref(recordDestination('areas', record.source, area.id)) }));
  const main = { title, href: panelHref(recordDestination(record.panel, record.source, record.id)) };
  return <RecordReference areas={references} main={main} renderLink={({ title, href }) =>
    <PanelLink destination={hrefDestination(href)!} title={title}>{title}</PanelLink>} />;
}

function useThreadSuggestion(threadId: string) {
  return useRpcQuery({ contract: rpcContract, method: 'readThreadSuggestion', input: { threadId } });
}

function ThreadSuggestionSummary({ threadId }: ExperimentalThreadContextSegmentInput) {
  const { data, refetch } = useThreadSuggestion(threadId);
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState(false);
  if (!data) return null;
  const { title, ...target } = data;
  const decide = async (decision: 'accept' | 'dismiss') => {
    setPending(true);
    try {
      await rpc.call('decideThreadSuggestion', { threadId, target, decision });
      linksChanged();
    } catch {
      toast.error('Could not confirm the GTD suggestion decision. Check the thread link before trying again.');
    } finally {
      void refetch();
      setPending(false);
    }
  };
  return <div className="gtd-composer-record gtd-thread-suggestion">
    <Icon name="ListTodo" aria-hidden="true" />
    <span>Suggested {target.kind === 'area' ? 'Area' : 'project'}: <strong>{title}</strong></span>
    <div className="gtd-suggestion-actions">
      <button type="button" disabled={pending} onClick={() => void decide('accept')}>Accept link</button>
      <button type="button" disabled={pending} onClick={() => void decide('dismiss')}>Dismiss</button>
    </div>
  </div>;
}

function ThreadRow({ thread, showArchived }: { thread: PluginSidebarThread; showArchived?: boolean }) {
  const navigate = useBbNavigate(); const split = useSplit(thread.id);
  const target = { ...thread, environment: thread.environment?.id ? { id: thread.environment.id, path: thread.environment.path } : null };
  return <ThreadContextMenu thread={target}><div className="gtd-thread">
    <a href={thread.href} {...split.splitProps} onClick={event => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigate.toThread(thread.id); }}>
      <StatusGlyph indicator={thread.indicator} /><ThreadTitle threadId={thread.id} />
    </a>
    {showArchived && thread.isArchived && <span className="gtd-row-status">Archived</span>}
    <ThreadMenu thread={target} trigger={({ className, ...props }) => <button {...props} className={className ? `gtd-row-action ${className}` : 'gtd-row-action'} aria-label={`Actions for ${thread.displayTitle}`}><Icon name="MoreHorizontal" aria-hidden="true" /></button>} />
  </div></ThreadContextMenu>;
}

const projectStatuses = { active: 'Active', someday: 'Someday', done: 'Done', all: 'All' } as const;
const projectStatusLabel = (status: Project['status']) => status === 'deferred' ? 'Deferred' : projectStatuses[status];
type ProjectFilter = keyof typeof projectStatuses;
// Keep the filter when BB unmounts the Areas panel to show a project or thread.
let lastProjectFilter: ProjectFilter = 'active';
const threadStatuses = ['active', 'archived'] as const;
type ThreadFilter = typeof threadStatuses[number];
const linkedThreadFilters = new Map<string, ThreadFilter[]>();

function ThreadList({ threads, showArchived }: { threads: PluginSidebarThread[]; showArchived?: boolean }) {
  return <ul className="gtd-rows">{threads.map(thread => <li key={thread.id}><ThreadRow thread={thread} showArchived={showArchived} /></li>)}</ul>;
}

function useThreadRoster(filters?: ThreadFilter[]) {
  const sidebar = useThreads(filters && { experimental_lifecycles: filters });
  const threads = sidebar.threads.filter(thread => !thread.isHidden && (filters?.includes(thread.isArchived ? 'archived' : 'active') ?? !thread.isArchived));
  return { sidebar, threads, ...useLinks(threads.map(thread => thread.id)) };
}

function ThreadReadStatus({ loading, error, metadataError }: { loading: boolean; error: boolean; metadataError: boolean }) {
  return <>
    {loading && <p role="status">Loading linked threads…</p>}
    {error && <div className="mb-3 grid justify-items-start gap-2">
      <Alert variant="destructive"><p>{metadataError ? 'Linked threads could not load.' : 'Linked threads could not load. Reload BB to try again.'}</p></Alert>
      {metadataError && <Button type="button" variant="outline" size="sm" onClick={event => {
        event.currentTarget.closest('.gtd-nav')?.querySelector('h1')?.focus({ preventScroll: true });
        linksChanged();
      }}>Retry linked threads</Button>}
    </div>}
  </>;
}

type LinkedThread = z.infer<typeof linkedThreadList>[number];
/** When GTD's copy says a thread was created: the day, with the year when it is not this year. */
const createdOn = (at: number) => new Date(at).toLocaleDateString('en-US',
  { month: 'short', day: 'numeric', ...(new Date(at).getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });

/** A linked thread BB's sidebar has not loaded, as GTD's copy shows it; it opens the thread in BB. */
function CopyRow({ thread, showArchived }: { thread: LinkedThread; showArchived: boolean }) {
  const navigate = useBbNavigate();
  return <div className="gtd-thread">
    <a href={`/threads/${encodeURIComponent(thread.threadId)}`} onClick={event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigate.toThread(thread.threadId);
    }}>
      <StatusGlyph indicator="none" archived={thread.archived} /><TitleText title={thread.title} />
    </a>
    {showArchived && thread.archived && <span className="gtd-row-status">Archived</span>}
    <time className="gtd-row-status" dateTime={new Date(thread.createdAt).toISOString()}>{createdOn(thread.createdAt)}</time>
  </div>;
}

/**
 * A Project's or Area's threads, from GTD's record: open first, then archived, each newest first. A thread BB's sidebar has
 * is shown as BB shows it, with its status and menu; any other from GTD's copy.
 */
function LinkedThreads({ kind, id, source, action }: {
  kind: 'area' | 'project'; id: string; source: string; action?: React.ReactNode;
}) {
  const identity = key(source, id);
  const [selected, setSelected] = useState<ThreadFilter[]>(() => linkedThreadFilters.get(identity) ?? [...threadStatuses]);
  const { data, error, isLoading, refetch } = useRpcQuery({ contract: rpcContract, method: 'readLinkedThreads', input: { kind, source, id } });
  useEffect(() => {
    const refresh = () => { void refetch(); };
    window.addEventListener('gtd:changed', refresh);
    return () => window.removeEventListener('gtd:changed', refresh);
  }, [refetch]);
  const { threads: sidebar } = useThreads();
  const live = new Map(sidebar.map(thread => [thread.id, thread]));
  const waiting = !!data && !Array.isArray(data);
  const shown = (Array.isArray(data) ? data : []).filter(thread => selected.includes(thread.archived ? 'archived' : 'active'));
  const showArchived = selected.length > 1;
  const toggle = (status: ThreadFilter) => {
    const next = selected.includes(status) ? selected.filter(value => value !== status) : [...selected, status];
    if (next.length) {
      linkedThreadFilters.set(identity, next);
      setSelected(next);
    }
  };
  const tools = <FilterControls label="Thread status" action={action} active={selected.length < threadStatuses.length}>
    {threadStatuses.map(status => <FilterOption key={status} type="checkbox" label={status === 'active' ? 'Active' : 'Archived'}
      checked={selected.includes(status)} disabled={selected.length === 1 && selected.includes(status)} onChange={() => toggle(status)} />)}
  </FilterControls>;
  return <FoldableSection title="Threads" tools={tools}>
    <ThreadReadStatus loading={isLoading} error={!!error} metadataError />
    {waiting && <p role="status">GTD is still recording which threads belong here.</p>}
    {!!shown.length && <ul className="gtd-rows">{shown.map(thread => {
      const row = live.get(thread.threadId);
      return <li key={thread.threadId}>{row && row.isArchived === thread.archived ? <ThreadRow thread={row} showArchived={showArchived} />
        : <CopyRow thread={thread} showArchived={showArchived} />}</li>;
    })}</ul>}
    {!shown.length && !isLoading && !error && !waiting && <p className="gtd-empty gtd-thread-empty" role="status">
      <Icon name="MessageSquare" aria-hidden="true" />No threads
    </p>}
  </FoldableSection>;
}

function ThreadAssociations({ inventory }: { inventory: InventoryState }) {
  const { sidebar, threads, links, loading, error, hasCurrentRoster } = useThreadRoster();
  const pending = loading || sidebar.status === 'loading';
  const failed = error || sidebar.status === 'error';
  const unassigned: PluginSidebarThread[] = [], projects: PluginSidebarThread[] = [], areas: PluginSidebarThread[] = [];
  const projectIds = new Set(inventory.projects.map(project => project.id));
  const areaIds = new Set(inventory.areas.map(area => area.id));
  const showAssociations = sidebar.status === 'ready' && hasCurrentRoster;
  if (showAssociations) for (const thread of threads) {
    const { project, area } = links[thread.id] ?? {};
    if (project !== undefined) {
      const ref = reference.safeParse(project).data;
      if (!ref || ref.source !== inventory.source || !projectIds.has(ref.id)) projects.push(thread);
    } else if (area !== undefined) {
      const ref = reference.safeParse(area).data;
      if (!ref || ref.source !== inventory.source || !areaIds.has(ref.id)) areas.push(thread);
    } else unassigned.push(thread);
  }
  return <>
    <ThreadReadStatus loading={pending} error={failed} metadataError={error} />
    {showAssociations && <>
      <details><summary>Unassigned threads ({unassigned.length})</summary><ThreadList threads={unassigned} /></details>
      {!!areas.length && <details open><summary>Unavailable Area ({areas.length})</summary><ThreadList threads={areas} /></details>}
      {!!projects.length && <details open><summary>Unavailable project ({projects.length})</summary>
        <p>Use the thread menu to reassign or unlink.</p><ThreadList threads={projects} />
      </details>}
    </>}
  </>;
}

/** How the Project was marked Done, as GTD recorded it; an agent's thread is linked, not named (Plan 077). */
function DoneReason({ done }: { done: NonNullable<Project['done']> }) {
  const navigate = useBbNavigate();
  const at = done.threadId ? done.words.indexOf(doneThreadLink) : -1;
  return <p className="gtd-create-description gtd-done-reason">{at < 0 ? done.words : <>
    {done.words.slice(0, at)}
    <a href={`/threads/${encodeURIComponent(done.threadId!)}`} onClick={event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault(); navigate.toThread(done.threadId!);
    }}>{doneThreadLink}</a>
    {done.words.slice(at + doneThreadLink.length)}
  </>}</p>;
}

function GtdPanel({ panel, subPath }: PluginNavPanelProps & { panel: PanelPath }) {
  const inventory = useInventory(true);
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const statusGroup = useId();
  const areaCountPrefix = useId();
  const [status, setStatus] = useState(() => lastProjectFilter);
  const [showAssociations, setShowAssociations] = useState(false);
  const [busy, setBusy] = useState(''); const busyRef = useRef(false); const [notice, setNotice] = useState('');
  const { watchError, retryWatch } = useAutomaticInventoryRefresh(!!busy, inventory.fetching);
  const [projectAction, setProjectAction] = useState<{ kind: ProjectChange['kind']; project: Project; trigger: HTMLElement }>();
  const [createTarget, setCreateTarget] = useState<string>();
  const addProject = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLElement>(null);
  const currentPage = useRef(panelHref({ panel, subPath }));
  currentPage.current = panelHref({ panel, subPath });
  const heading = useRef<HTMLHeadingElement>(null);
  const focused = useRef<HTMLElement>(null);
  const restoreAfterChange = useRef<{ identity: string; trigger: HTMLElement }>(undefined);
  useLayoutEffect(() => {
    const previous = restoreAfterChange.current;
    const panel = nav.current;
    if (!previous || !panel || busy || inventory.fetching) return;
    restoreAfterChange.current = undefined;
    const document = panel.ownerDocument;
    const root = panel.getRootNode();
    const active = root instanceof ShadowRoot ? root.activeElement : document.activeElement;
    if (active && active !== document.body && active !== previous.trigger) return;
    if (!active && root instanceof ShadowRoot && document.activeElement !== document.body && document.activeElement !== root.host) return;
    // An action can move its row. Find it by source and ID after the inventory settles.
    const trigger = Array.from(panel.querySelectorAll<HTMLElement>('[data-gtd-project-action]'))
      .find(action => action.dataset.gtdProjectAction === previous.identity);
    (trigger ?? heading.current)?.focus({ preventScroll: true });
  }, [busy, inventory.fetching]);
  useLayoutEffect(() => {
    const panel = nav.current, previous = focused.current;
    if (!panel || !previous || previous.isConnected) return;
    focused.current = null;
    const document = panel.ownerDocument, root = panel.getRootNode();
    if (document.activeElement === document.body ||
        (root instanceof ShadowRoot && document.activeElement === root.host && !root.activeElement))
      heading.current?.focus({ preventScroll: true });
  }, [inventory.revision]);
  // Retain a request ID for the life of this action, including uncertain failures.
  const requests = useRef(new Map<string, string>());
  const run = async (id: string, task: () => Promise<void>) => { if (busyRef.current) return; busyRef.current = true; setBusy(id); setNotice(''); try { await task(); } catch { setNotice('Change not confirmed. Inspect threads or Obsidian receipts before trying again.'); } finally { busyRef.current = false; setBusy(''); } };
  const newThread = (item: Area | Project, kind: 'area' | 'project',
    workflow?: 'relationship-review' | { line: number; version: string; refresh: () => void }) => void run(item.id, async () => {
    const review = workflow === 'relationship-review';
    const action = review ? undefined : workflow;
    const k = review ? 'gtd-area-relationship-review:' + key(inventory.source, item.id)
      : action ? 'gtd-new-action:' + JSON.stringify([kind, inventory.source, item.id, action.version, action.line])
      : (kind === 'area' ? 'gtd-new-area:' : 'gtd-new:') + key(inventory.source, item.id);
    let requestId = requests.current.get(k) ?? sessionStorage.getItem(k);
    const completed = Number(sessionStorage.getItem(k + ':completed') ?? 0);
    // Reuse a fast completion during the double-click window, even across reload.
    if (completed && Date.now() - completed > 1000) { requests.current.delete(k); sessionStorage.removeItem(k); requestId = null; }
    if (!requestId) { requestId = crypto.randomUUID(); requests.current.set(k, requestId); sessionStorage.setItem(k, requestId); sessionStorage.removeItem(k + ':completed'); }
    sessionStorage.setItem(k, requestId);
    const input = { source: inventory.source, id: item.id, requestId };
    const result = action ? await rpc.call('startActionThread', { ...input, kind, line: action.line, version: action.version })
      : await rpc.call(review ? 'startAreaRelationshipReview' : kind === 'area' ? 'newAreaThread' : 'newThread', input);
    if ('changed' in result) {
      requests.current.delete(k);
      sessionStorage.removeItem(k);
      setNotice('The note changed. Review the refreshed action before starting a thread.');
      action?.refresh();
      return;
    }
    sessionStorage.setItem(k + ':completed', String(Date.now()));
    action?.refresh();
    navigate.toThread(result.threadId); linksChanged();
    if ('actionStatusWarning' in result && typeof result.actionStatusWarning === 'string') toast(result.actionStatusWarning);
  });
  const eligibleAreas = inventory.areas;
  const changeProject = (project: Project, change: ProjectChange, trigger: HTMLElement) => {
    restoreAfterChange.current = { identity: key(inventory.source, project.id), trigger };
    const originalPage = currentPage.current;
    void run(project.id, async () => {
      try {
        const result = await rpc.call('changeProject', { source: inventory.source, id: project.id, change });
        if ('movedToDone' in result && result.movedToDone) {
          const [parent] = projectAreas(inventory.areas, project);
          celebrateProject(project.title, project.areaId?.split('/').at(-1), parent?.title);
          if (nav.current && currentPage.current === originalPage && route.kind === 'project' && record?.id === project.id) {
            const destination = parent ? recordDestination('areas', inventory.source, parent.id)
              : inventory.areasPartial && projectAreaIds(project).length ? areasIndex : unassignedArea;
            navigate.toPluginPanel(destination.panel, { subPath: destination.subPath, replace: true });
            toast(result.message);
            return;
          }
        }
        setNotice(result.message);
        if (result.state === 'renamed' && result.id !== project.id) {
          restoreAfterChange.current = { identity: key(inventory.source, result.id), trigger };
          if (nav.current && currentPage.current === originalPage && route.kind === 'project' && record?.id === project.id) {
            const destination = recordDestination('projects', inventory.source, result.id);
            navigate.toPluginPanel(destination.panel, { subPath: destination.subPath });
          }
        }
      }
      finally { refreshInventory(true); linksChanged(); }
    });
  };

  const route = readRoute(panel, subPath);
  const ready = !!inventory.source;
  const record = 'record' in route ? route.record : undefined;
  const sameSource = record?.source === inventory.source;
  const exactProject = route.kind === 'project' && sameSource ? inventory.projects.find(item => item.id === record?.id) : undefined;
  const [resolved, setResolved] = useState<{ ref: string; id: string | null }>();
  const aliasRef = inventory.standalone && route.kind === 'project' && sameSource && !exactProject ? route.record : undefined;
  const aliasKey = aliasRef && key(aliasRef.source, aliasRef.id);
  const aliasClient = useRef(rpc);
  aliasClient.current = rpc;
  useEffect(() => {
    if (!aliasRef || !aliasKey) return;
    let current = true;
    void aliasClient.current.call('resolveProjectReference', aliasRef).then(
      id => { if (current) setResolved({ ref: aliasKey, id }); },
      () => { if (current) setResolved({ ref: aliasKey, id: null }); });
    return () => { current = false; };
  }, [aliasKey, inventory.revision]);
  const project = exactProject ?? (aliasKey && resolved?.ref === aliasKey
    ? inventory.projects.find(item => item.id === resolved.id) : undefined);
  const exactArea = route.kind === 'area' && sameSource ? inventory.areas.find(item => item.id === record?.id) : undefined;
  // A link to a path an Area had, from before Areas had IDs or from before a rename, opens that Area.
  const areaAliasRef = inventory.standalone && route.kind === 'area' && sameSource && !exactArea ? route.record : undefined;
  const areaAliasKey = areaAliasRef && key(areaAliasRef.source, areaAliasRef.id);
  const [resolvedArea, setResolvedArea] = useState<{ ref: string; id: string | null }>();
  useEffect(() => {
    if (!areaAliasRef || !areaAliasKey) return;
    let current = true;
    void aliasClient.current.call('resolveAreaReference', areaAliasRef).then(
      id => { if (current) setResolvedArea({ ref: areaAliasKey, id }); },
      () => { if (current) setResolvedArea({ ref: areaAliasKey, id: null }); });
    return () => { current = false; };
  }, [areaAliasKey, inventory.revision]);
  const area = exactArea ?? (areaAliasKey && resolvedArea?.ref === areaAliasKey
    ? inventory.areas.find(item => item.id === resolvedArea.id) : undefined);
  const assignedAreas = projectAreas(inventory.areas, project);
  const unassigned = route.kind === 'unassigned';
  const partial = inventory.projectsPartial || inventory.areasPartial && (!project || !inventory.standalone);
  const missing = ready && !inventory.error && !!record && !area && !project && (!aliasKey || resolved?.ref === aliasKey)
    && (!areaAliasKey || resolvedArea?.ref === areaAliasKey);
  const missingIncomplete = sameSource && (route.kind === 'area' ? inventory.areasPartial : inventory.projectsPartial);
  const title = project?.title ?? area?.title ?? (unassigned ? 'Unassigned area' :
    route.kind === 'index' ? 'Areas' : route.kind === 'project' ? 'Project' : route.kind === 'area' ? 'Area' : 'Page unavailable');
  const areaDestination = (item: Area) => recordDestination('areas', inventory.source, item.id);
  const entries = inventory.areas.map(area => ({ title: area.title, destination: areaDestination(area), area }));
  const projectsByArea = useMemo(() => {
    const groups = new Map<string | undefined, Project[]>();
    for (const item of inventory.projects) {
      const assigned = projectAreas(inventory.areas, item);
      for (const areaId of assigned.length ? assigned.map(area => area.id) : [undefined]) {
        const group = groups.get(areaId);
        if (group) group.push(item);
        else groups.set(areaId, [item]);
      }
    }
    return groups;
  }, [inventory.projects, inventory.areas]);
  const unassignedProjects = projectsByArea.get(undefined) ?? [];
  const hasUnassigned = unassigned || !!unassignedProjects.length;
  const creationTarget = area || unassigned ? key(inventory.source, area?.id ?? '') : undefined;
  const inArea = area ? projectsByArea.get(area.id) ?? [] : unassignedProjects;
  const visible = inArea.filter(p => status === 'all' || p.status === status);
  const mailRows = useAreaMailStatus(inventory.source, area?.id ?? (unassigned ? null : undefined), status,
    inventory.revision, visible.length > 0);
  const lastPage = useRef('');
  useLayoutEffect(() => {
    const region = nav.current;
    const page = panelHref({ panel, subPath });
    if (!ready || !region || page === lastPage.current) return;
    lastPage.current = page;
    heading.current?.focus({ preventScroll: true });
    region.scrollTop = 0;
  }, [panel, subPath, ready]);

  const newThreadAction = (item: Area | Project, kind: 'area' | 'project') =>
    <button className="gtd-row-action" aria-label={`New thread for ${kind === 'area' ? 'Area ' : ''}${item.title}`} title="New thread"
      disabled={!!busy} onClick={() => newThread(item, kind)}><Icon name="MessageSquarePlus" aria-hidden="true" /></button>;
  const obsidianActions = (id: string) => obsidianNoteActions(obsidianNoteHref(id, inventory.obsidian), url => navigate.openUrl(url), setNotice);
  const areaActions: RowAction[] = area ? [
    ...obsidianActions(area.notePath ?? area.id),
    { label: 'Update relationships', icon: 'UserRound', disabled: !!busy, run: () => newThread(area, 'area', 'relationship-review') },
  ] : [];
  const projectMenu = (project: Project) => {
    const disabled = !!busy || !inventory.standalone && !project.id.endsWith('.md');
    return <RowActions label={`Actions for project ${project.title}`} projectKey={key(inventory.source, project.id)} actions={[
      ...obsidianActions(project.notePath ?? project.id),
      { label: 'Rename…', icon: 'Edit', disabled, run: trigger => setProjectAction({ kind: 'rename', project, trigger }) },
      ...(eligibleAreas.length || projectAreaIds(project).length ? [{ label: 'Edit Areas…', icon: 'FolderEdit', disabled: disabled || partial, run: (trigger: HTMLElement) => setProjectAction({ kind: 'area', project, trigger }) }] : []),
      { label: project.status === 'done' ? 'Archive linked threads' : 'Mark as done',
        icon: project.status === 'done' ? 'Archive' : 'Check', disabled, run: trigger => setProjectAction({ kind: 'done', project, trigger }) },
      ...(inventory.standalone && project.status === 'done'
        ? [{ label: 'Reopen project', icon: 'RotateCcw', disabled, run: (trigger: HTMLElement) => setProjectAction({ kind: 'reopen', project, trigger }) }] : []),
    ]} />;
  };
  return <section className="gtd-nav" aria-label="Personal GTD projects" ref={nav}
    onFocusCapture={event => { focused.current = event.target as HTMLElement; }}
    onBlurCapture={event => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = null;
    }}>
    <div className="gtd-content">
      <header className="gtd-page-header">
        {route.kind === 'index' && <GtdTabs active="areas" />}
        {route.kind !== 'index' && <nav className="gtd-crumbs" aria-label="Breadcrumb">
          <PanelLink destination={areasIndex}>Areas</PanelLink>
          {project && (assignedAreas.length > 0 || !inventory.areasPartial || !projectAreaIds(project).length) && <>
            <span aria-hidden="true">/</span>
            {assignedAreas.length ? assignedAreas.map((item, index) => <React.Fragment key={item.id}>
              {index > 0 && <span aria-hidden="true">·</span>}
              <PanelLink destination={areaDestination(item)}>{item.title}</PanelLink>
            </React.Fragment>) : <PanelLink destination={unassignedArea}>Unassigned area</PanelLink>}
          </>}
        </nav>}
        <div className="gtd-page-heading">
          <div className="gtd-page-title">
            <h1 tabIndex={-1} ref={heading}>{title}</h1>
            {project && <>{' '}<span className="gtd-project-status" data-status={project.status}>
              {project.status === 'done' && <Icon name="Check" aria-hidden="true" />}
              {projectStatusLabel(project.status)}
            </span></>}
          </div>
          {project && projectMenu(project)}
          {area && <RowActions label={`Actions for Area ${area.title}`} actions={areaActions} />}
        </div>
      </header>
      {project?.status === 'done' && project.done && <DoneReason done={project.done} />}
      {inventory.standalone && project?.status === 'deferred' && <p className="gtd-create-description">
        {project.deferUntil ? <>Deferred until <time dateTime={project.deferUntil}>{project.deferUntil}</time></>
          : 'Deferral date unknown'}
      </p>}
      {inventory.loading && <p role="status">Loading GTD…</p>}
      {(inventory.error || watchError || partial) && <div className="mb-3 grid justify-items-start gap-2">
        {inventory.error && <Alert variant="destructive">{inventory.error}</Alert>}
        {watchError && !inventory.error && <p role="status">GTD could not check for vault changes.</p>}
        {partial && <p role="status">{inventory.standalone
          ? 'Some Areas could not be loaded.' : 'Some projects or Areas could not be loaded. Inventory totals are unconfirmed.'}</p>}
        <Button type="button" variant="outline" size="sm" className="aria-disabled:opacity-60" aria-label="Retry GTD inventory" aria-disabled={inventory.fetching} onClick={() => {
          if (inventory.fetching) return;
          heading.current?.focus({ preventScroll: true });
          if (watchError) retryWatch.current?.();
          refreshInventory(true);
        }}>Retry</Button>
      </div>}
      {inventory.malformedFrontmatter.length > 0 && <details className="gtd-frontmatter-errors">
        <summary>Notes with invalid frontmatter</summary>
        <ul>{inventory.malformedFrontmatter.map(path => <li key={path}>{path}</li>)}</ul>
      </details>}
      {route.kind === 'invalid' && <p className="gtd-empty">This GTD address is invalid. Open a page from Areas.</p>}
      {missing && <p className="gtd-empty" role="status">{!sameSource ? 'This link is for a different GTD source.' : missingIncomplete ?
        'This record could not be found in the partial inventory.' : `This ${route.kind === 'area' ? 'Area' : 'project'} is unavailable in the current inventory.`}</p>}
      {ready && route.kind === 'index' && <>
        {entries.length || hasUnassigned ? <ul className="gtd-rows">
          {(hasUnassigned ? [...entries, { title: 'Unassigned area', destination: unassignedArea, area: undefined }] : entries).map(({ title, destination, area }, index) => {
            const count = projectsByArea.get(area?.id)?.filter(project => project.status === 'active').length ?? 0;
            const countId = `${areaCountPrefix}-${index}`;
            return <li key={panelHref(destination)}>
              <PanelLink className="gtd-browser-link" destination={destination} aria-label={title} aria-describedby={partial ? undefined : countId}>
                <span>{title}</span>
                {!partial && <span id={countId} className="gtd-area-project-count">{count} {count === 1 ? 'project' : 'projects'}</span>}
                <Icon name="ChevronRight" aria-hidden="true" />
              </PanelLink>
            </li>;
          })}
        </ul> : <EmptyState className="gtd-empty" message={inventory.areasPartial ? 'No Areas in the loaded inventory.' : 'No Areas yet.'} />}
        <details className="gtd-associations" open={showAssociations} onToggle={event => setShowAssociations(event.currentTarget.open)}>
          <summary>Thread associations</summary>
          {showAssociations && <ThreadAssociations inventory={inventory} />}
        </details>
      </>}
      {ready && (area || unassigned) && <div className="gtd-detail-sections">
        {area && <AreaStandard key={`standard:${key(inventory.source, area.id)}`} source={inventory.source} id={area.id} hasNote={!!area.notePath?.endsWith('.md')} />}
        {area && <NoteActions key={`actions:${key(inventory.source, area.id)}`} standalone={inventory.standalone} kind="area" source={inventory.source} id={area.id} revision={inventory.revision}
          startingThread={!!busy} startThread={action => newThread(area, 'area', action)} refreshProjects={() => refreshInventory(true)} />}
        {area && <NoteRelationships key={key(inventory.source, area.id)} kind="area" source={inventory.source} id={area.id} revision={inventory.revision} hasNote={!!area.notePath?.endsWith('.md')} />}
        <FoldableSection key={`projects:${key(inventory.source, area?.id ?? '')}`} title="Projects" tools={
          <FilterControls label="Project status" action={(area || inventory.standalone && unassigned && !!unassignedProjects.length) && <button ref={addProject} type="button" className="gtd-row-action"
            aria-label="Add project" title="Add project" disabled={!!busy || !!inventory.error}
            onClick={() => setCreateTarget(creationTarget)}><Icon name="Plus" aria-hidden="true" /></button>}>
            {(Object.keys(projectStatuses) as ProjectFilter[]).map(value => <FilterOption key={value} type="radio" name={statusGroup}
              label={projectStatuses[value]} checked={status === value} onChange={() => { lastProjectFilter = value; setStatus(value); }} />)}
          </FilterControls>
        }>
          {visible.length ? <ul className="gtd-rows">{visible.map(item => {
            const mail = mailRows && (mailRows.get(item.id) ?? 'incomplete');
            return <li key={item.id} className="gtd-project-row">
              <PanelLink className="gtd-browser-link" destination={recordDestination('projects', inventory.source, item.id)}>
                {item.title}{status === 'all' && <span className="gtd-row-status">{projectStatusLabel(item.status)}</span>}
                <Icon name="ChevronRight" aria-hidden="true" />
              </PanelLink>
              {mail && mail !== 'clear' && <span className="gtd-project-mail" data-mail={mail}>
                {mail === 'unread' ? 'Unread email' : 'Mail status incomplete'}
              </span>}
              {newThreadAction(item, 'project')}
              {projectMenu(item)}
            </li>;
          })}</ul> : <EmptyState className="gtd-empty" role="status" message={partial ? 'No matching projects in the loaded inventory.' :
            !inArea.length ? (area ? 'No projects in this Area yet.' : 'No unassigned projects.') :
              `No ${status} projects ${area ? 'in this Area' : 'without an Area'}.`} />}
        </FoldableSection>
        {area && <LinkedThreads key={key(inventory.source, area.id)} kind="area" id={area.id} source={inventory.source}
          action={newThreadAction(area, 'area')} />}
      </div>}
      {project && <div className="gtd-detail-sections" key={key(inventory.source, project.id)}>
        <NoteActions standalone={inventory.standalone} kind="project" source={inventory.source} id={project.id} revision={inventory.revision}
          startingThread={!!busy} startThread={action => newThread(project, 'project', action)} refreshProjects={() => refreshInventory(true)} />
        <NoteRelationships kind="project" source={inventory.source} id={project.id} revision={inventory.revision} hasNote />
        <ProjectCorrespondence key={JSON.stringify([inventory.source, project.id])} source={inventory.source} id={project.id} revision={inventory.revision} />
        <LinkedThreads kind="project" id={project.id} source={inventory.source} action={newThreadAction(project, 'project')} />
      </div>}
      {notice && <p role="status">{notice}</p>}
    </div>
    {createTarget && createTarget === creationTarget && <CreateProjectDialog area={area} source={inventory.source} standalone={inventory.standalone} onClose={created => {
      setCreateTarget(undefined);
      addProject.current?.focus({ preventScroll: true });
      if (created) {
        if (status !== 'active' && status !== 'all') { lastProjectFilter = 'active'; setStatus('active'); }
        setNotice(inventory.standalone ? 'Project created in GTD.' : 'Project created in Obsidian.');
        refreshInventory(true);
      }
    }} />}
    {projectAction && <ProjectActionDialog action={projectAction.kind} project={projectAction.project} areas={eligibleAreas} onClose={change => {
      const { project, trigger } = projectAction;
      setProjectAction(undefined);
      (trigger.isConnected ? trigger : heading.current)?.focus({ preventScroll: true });
      if (change) changeProject(project, change, trigger);
    }} />}
  </section>;
}
export default definePluginApp(app => {
  app.slots.settingsSection({ id: 'correspondence-projection', title: 'Correspondence projection', component: ProjectionSettings });
  app.slots.pendingInteraction({ id: 'person-bio', component: BioInteraction });
  app.slots.experimental_appOverlay?.({ id: 'project-fireworks', component: ProjectFireworks });
  app.slots.navPanel({ id: 'projects', path: 'areas', title: 'GTD', icon: 'ListTodo',
    component: props => <GtdPanel {...props} panel="areas" /> });
  // The former project browser URL still opens the Areas index.
  app.slots.navPanel({ id: 'project-pages', path: 'projects', title: 'GTD', icon: 'ListTodo',
    experimental_hideFromNavigation: true, component: props => <GtdPanel {...props} panel="projects" /> });
  app.slots.navPanel({ id: 'person-pages', path: 'people', title: 'GTD', icon: 'ListTodo',
    experimental_hideFromNavigation: true, component: PersonPanel });
  app.slots.navPanel({ id: 'actions', path: 'actions', title: 'GTD', icon: 'ListTodo',
    experimental_hideFromNavigation: true, component: ActionsPanel });
  app.slots.navPanel({ id: 'history', path: 'history', title: 'GTD', icon: 'ListTodo',
    experimental_hideFromNavigation: true, component: FlowPanel });
  app.slots.navPanel({ id: 'obsidian', path: 'obsidian', title: 'GTD', icon: 'ListTodo',
    experimental_hideFromNavigation: true, component: InStepPanel });
  for (const kind of ['Project', 'Area'] as const) app.slots.experimental_threadContextSegment({
    id: `gtd-${kind.toLowerCase()}`, title: kind, group: experimental_THREAD_CONTEXT_SEGMENT_GROUPS.thread, order: 20,
    useVisible: input => useComposerRecord(input)?.kind === kind,
    summary: input => <ComposerRecordSummary input={input} kind={kind} />,
  });
  app.slots.experimental_threadContextSegment({
    id: 'gtd-suggestion', title: 'GTD suggestion', group: experimental_THREAD_CONTEXT_SEGMENT_GROUPS.thread, order: 21,
    useVisible: ({ threadId }) => Boolean(useThreadSuggestion(threadId).data),
    summary: ThreadSuggestionSummary,
  });
  app.slots.experimental_threadAction({ id: 'project', title: 'GTD project', icon: 'ListTodo', group: 'organize',
    useData: ({ threadIds }) => ({ inventory: useInventory(false, threadIds.length > 0), ...useLinks(threadIds), threadIds: new Set(threadIds), rpc: useRpc<typeof rpcContract>() }),
    item: ({ thread, data }) => {
      const { inventory } = data;
      const stored = data.links[thread.id]?.project;
      const storedArea = data.links[thread.id]?.area;
      const association = reference.safeParse(stored).data;
      const areaAssociation = reference.safeParse(storedArea).data;
      const linksLoading = data.loading || !data.threadIds.has(thread.id);
      const linkError = data.error || (stored !== undefined && !association) || (storedArea !== undefined && !areaAssociation);
      const linkKnown = !linksLoading && !linkError;
      const inventoryReady = !inventory.loading && !inventory.error;
      const projects = inventoryReady ? inventory.projects : [];
      const current = linkKnown && association?.source === inventory.source
        ? projects.find(project => project.id === association.id)
        : undefined;
      const linkStatus = linksLoading ? 'Loading thread association…'
        : linkError ? 'Thread association could not load.' : '';
      const projectStatus = inventory.loading ? 'Loading GTD projects…' : inventory.error;
      const status = [linkStatus, projectStatus].filter(Boolean).join(' ')
        || (association && !current ? 'The linked GTD project is unavailable.' : '');
      const items = [
        { id: 'unlink', label: areaAssociation ? 'Remove GTD link' : 'No GTD project', selected: linkKnown && !association && !areaAssociation,
          disabled: !linkKnown || (!association && !areaAssociation), project: null },
        ...projects.map(project => ({
          id: `project:${project.id}`, label: project.title, selected: project === current, disabled: !linkKnown,
          project: { source: inventory.source, id: project.id },
        })),
      ];
      return {
        label: 'GTD project',
        icon: 'ListTodo',
        detail: status || current?.title || (areaAssociation ? 'Linked to a GTD Area' : 'No GTD project'),
        choices: { items: data.error || inventory.error ? [{ id: 'retry', label: 'Retry GTD', selected: false, disabled: false }, ...items] : items,
          hint: status || 'Changes only the personal GTD association.' },
        run: async ({ value }) => {
          if (value === 'retry' && (data.error || inventory.error)) {
            if (data.error) linksChanged();
            if (inventory.error) refreshInventory(true);
            return;
          }
          const choice = items.find(item => item.id === value);
          if (!choice || choice.disabled) throw new Error('This GTD association choice is unavailable.');
          await data.rpc.call('associate', { threadId: thread.id, project: choice.project });
          linksChanged();
        },
      };
    },
  });
});
