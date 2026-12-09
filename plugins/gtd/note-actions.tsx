import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { experimental_Icon as Icon, useRpc } from '@get-bb/plugin-sdk/app';
import { toast } from 'sonner';
import type { z } from 'zod';
import { actionText, actionTextLimit, projectName, rpcContract, type ActionStatus } from './contract.ts';
import { FoldableSection } from './foldable-section.tsx';
import { FilterControls, FilterOption } from './filter-controls.tsx';
import { RowActions } from './row-actions.tsx';
import { ContextPicker, useContexts } from './context-controls.tsx';
import { ActionText } from './action-text.tsx';
import { useActionPeople } from './action-people.ts';
import { actionContexts, splitActionContexts, withActionContexts } from './core/contexts.ts';
import { noteOperationId } from './core/operation-id.ts';

type Snapshot = z.output<typeof rpcContract.readNoteActions.output>;
type Change = z.input<typeof rpcContract.changeNoteAction.input>['change'];
type UndoCompletion = Extract<Change, { operation: 'undoCompletion' }>;
const undoToastDuration = 10_000;
const actionFilters = { open: 'Open', in_progress: 'In progress', done: 'Done', all: 'All' } as const;
const nextActionStatus: Record<ActionStatus, ActionStatus> = { todo: 'in_progress', in_progress: 'done', done: 'todo' };
const actionStatusLabel: Record<ActionStatus, string> = { todo: 'Move to todo', in_progress: 'Mark in progress', done: 'Mark done' };
type ActionFilter = keyof typeof actionFilters;

export function NoteActions({ kind, source, id, standalone, revision, startingThread, startThread, refreshProjects }: z.input<typeof rpcContract.readNoteActions.input> & {
  standalone?: boolean;
  revision: number;
  startingThread: boolean;
  startThread: (action: { line: number; version: string; refresh: () => void }) => void;
  refreshProjects: () => void;
}) {
  const owner = kind === 'area' ? 'Area' : 'project';
  const heading = useId();
  const formId = useId();
  const filterGroup = useId();
  const projectHeading = useId();
  const projectDescription = useId();
  const projectDialog = useRef<HTMLDialogElement>(null);
  const projectInput = useRef<HTMLInputElement>(null);
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const hasNote = standalone || id.endsWith('.md');
  const contextState = useContexts(hasNote, revision);
  const contextCatalog = contextState.catalog;
  const addButton = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  const mounted = useRef(false);
  const undoToast = useRef<string | number>(undefined);
  const runUndo = useRef<(change: UndoCompletion, event: React.MouseEvent<HTMLButtonElement>) => void>(undefined);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [filter, setFilter] = useState<ActionFilter>('open');
  const [exiting, setExiting] = useState<{ snapshot: Snapshot; line: number; state: ActionStatus }>();
  const [readState, setReadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [reload, setReload] = useState(0);
  const [draft, setDraft] = useState<string>();
  const [contexts, setContexts] = useState<string[]>([]);
  const [editTarget, setEditTarget] = useState<{ line: number; version: string; trigger: HTMLElement }>();
  const [pending, setPending] = useState(false);
  const [namingProject, setNamingProject] = useState(false);
  const [projectTarget, setProjectTarget] = useState<{ line: number; version: string; trigger: HTMLElement; draft: string }>();
  const [projectError, setProjectError] = useState('');
  const runRestore = useRef<(undoToken: string, event: React.MouseEvent<HTMLButtonElement>) => void>(undefined);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [uncertainId, setUncertainId] = useState('');
  const [lastSaveId, setLastSaveId] = useState('');
  const editing = draft !== undefined;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (undoToast.current !== undefined) toast.dismiss(undoToast.current);
    };
  }, []);

  useEffect(() => {
    if (!hasNote) return;
    let current = true;
    setReadState('loading');
    void client.current.call('readNoteActions', { kind, source, id }).then(value => {
      if (!current) return;
      setSnapshot(value);
      setReadState('ready');
    }, () => {
      if (current) setReadState('error');
    });
    return () => { current = false; };
  }, [kind, source, id, revision, reload, hasNote]);

  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);

  useEffect(() => {
    if (!exiting) return;
    // Finish even if the browser skips the animation or never reports its end.
    const timer = window.setTimeout(() => setExiting(undefined), 250);
    return () => window.clearTimeout(timer);
  }, [exiting]);

  const refresh = () => {
    setReadState('loading');
    setReload(value => value + 1);
  };
  const closeForm = () => {
    setDraft(undefined);
    setContexts([]);
    setEditTarget(undefined);
    (editTarget?.trigger.isConnected ? editTarget.trigger : addButton.current)?.focus();
  };
  const canWrite = readState === 'ready' && !pending && !uncertainId && !exiting;
  const canChangeRows = canWrite && !editTarget;
  const matchesFilter = (state: ActionStatus) => filter === 'all' || (filter === 'open' ? state !== 'done' : state === filter);
  const save = async (change: Change, trigger?: HTMLElement) => {
    const undo = change.operation === 'undoCompletion';
    if ((!undo && !canWrite) || saving.current || uncertainId) return;
    saving.current = true;
    setPending(true);
    setError('');
    setNotice('');
    setLastSaveId('');
    const operationId = noteOperationId();
    try {
      const result = await client.current.call('changeNoteAction', { kind, source, id, change, operationId });
      if (result.outcome === 'saved_locally_pending_sync' || result.outcome === 'saved_in_gtd' || result.outcome === 'unchanged') {
        if (change.operation === 'add') {
          closeForm();
          setNotice('Action added.');
        } else if (!undo && change.text !== undefined) {
          const { line, text } = change;
          setSnapshot(current => current?.version === change.version
            ? { ...current, actions: current.actions.map(action => action.line === line
              ? { ...action, text: withActionContexts(text, action.text, change.contexts) } : action) }
            : current);
          closeForm();
          setNotice('Action updated.');
        } else if (!undo && snapshot && change.status !== undefined) {
          const state = change.status;
          if (!matchesFilter(state)) {
            const row = trigger?.closest('li');
            if (row?.matches(':focus-within')) {
              const target = row.nextElementSibling?.querySelector('input')
                ?? row.previousElementSibling?.querySelector('input') ?? input.current ?? addButton.current;
              target?.focus();
            }
            setExiting({ snapshot, line: change.line, state });
          }
          setSnapshot(current => current?.version === change.version
            ? { ...current, actions: current.actions.map(action =>
              action.line === change.line ? { ...action, status: state, complete: state === 'done' } : action) } : current);
        }
        refresh();
        if (mounted.current && change.operation === 'edit' && 'completionVersion' in result) {
          const reverse = { operation: 'undoCompletion', line: change.line,
            sectionVersion: result.completionVersion, previousStatus: result.previousStatus } as const;
          undoToast.current = toast.success('Action marked done', {
            id: undoToast.current,
            duration: undoToastDuration,
            action: { label: 'Undo', onClick: event => runUndo.current?.(reverse, event) },
          });
        }
      } else if (result.outcome === 'uncertain') {
        if (undo) toast.error('Could not confirm whether the action reopened.');
        else if (editTarget) closeForm();
        setUncertainId(operationId);
      } else if (result.outcome === 'not_saved') {
        setLastSaveId(operationId);
        if (result.reason === 'changed' || result.reason === 'missing_action') {
          if (!undo && editTarget) closeForm();
          if (undo) toast.error('Could not undo completion because the actions changed.');
          else setError(`The ${owner} note changed. Review the latest actions before trying again.`);
          refresh();
        } else {
          if (undo) toast.error('Could not undo completion. Check the TODO section in Obsidian.');
          else setError('Could not save the action. Check the TODO section in Obsidian.');
        }
      }
    } catch {
      if (undo) toast.error('Could not confirm whether the action reopened.');
      else if (editTarget) closeForm();
      setUncertainId(operationId);
    } finally {
      saving.current = false;
      setPending(false);
    }
  };
  runUndo.current = (change, event) => {
    if (saving.current || uncertainId) event.preventDefault();
    else if (mounted.current) void save(change);
  };

  useLayoutEffect(() => {
    if (projectDialog.current && !projectDialog.current.open) {
      projectDialog.current.showModal();
      projectInput.current?.focus();
      projectInput.current?.select();
    }
  }, [projectTarget]);

  const closeProject = (trigger?: HTMLElement) => {
    projectDialog.current?.close();
    setProjectTarget(undefined);
    (trigger?.isConnected ? trigger : addButton.current)?.focus();
  };
  const suggestProject = async (action: { line: number; text: string }, version: string, trigger: HTMLElement) => {
    if (!canWrite || editing || saving.current) return;
    saving.current = true;
    setPending(true);
    setNamingProject(true);
    setError('');
    setNotice('');
    setProjectError('');
    try {
      const suggestion = await client.current.call('suggestActionProjectName', { kind, source, id, line: action.line, version });
      if (suggestion.state === 'changed') {
        setError('The note changed. Review the refreshed action before creating a project.');
        refresh();
        return;
      }
      if (suggestion.state === 'has_details') {
        setError('This action has additional lines. Move those details out of the action before creating a project.');
        return;
      }
      if (suggestion.state === 'blocked') {
        setError('Could not read the action. Check the note in Obsidian.');
        return;
      }
      const fallback = projectName.safeParse(action.text);
      if (suggestion.state === 'name_unavailable') setProjectError('The naming agent could not suggest a title. Enter a project name.');
      setProjectTarget({ line: action.line, version, trigger,
        draft: suggestion.state === 'suggested' ? suggestion.name : fallback.success ? fallback.data : '' });
    } catch {
      setError('Could not prepare a project title. Try again.');
    } finally {
      saving.current = false;
      setPending(false);
      setNamingProject(false);
    }
  };

  runRestore.current = (undoToken, event) => {
    if (saving.current || uncertainId || projectTarget) { event.preventDefault(); return; }
    if (!mounted.current) return;
    saving.current = true;
    setPending(true);
    const operationId = noteOperationId();
    void client.current.call('undoActionProjectRemoval', { undoToken, operationId }).catch(() => ({ state: 'uncertain' } as const))
      .then(result => {
        if (result.state === 'restored') toast.success('Action restored');
        else if (result.state === 'changed') toast.error('Could not restore the action because the TODO section changed.');
        else if (result.state === 'unavailable') toast.error('Undo is no longer available.');
        else {
          setUncertainId(operationId);
          toast.error('Could not confirm whether the action was restored.');
        }
        refresh();
      }).finally(() => { saving.current = false; setPending(false); });
  };

  const validProjectName = projectName.safeParse(projectTarget?.draft);
  const createProject = async () => {
    if (!projectTarget || !validProjectName.success || saving.current) return;
    const { line, version, trigger } = projectTarget;
    const name = validProjectName.data;
    saving.current = true;
    setPending(true);
    setProjectError('');
    const operationId = noteOperationId();
    const result = await client.current.call('createProjectFromAction', { kind, source, id, line, version, name, operationId })
      .catch(() => ({ state: 'uncertain' } as const));
    saving.current = false;
    setPending(false);
    const recovery = 'emojiRecovery' in result ? result.emojiRecovery : undefined;
    const renameNotice = recovery ? ` Check GTD emoji rename plan ${recovery.planId} before retrying the rename.` : '';
    switch (result.state) {
      case 'converted':
        closeProject();
        setSnapshot(current => current?.version === version
          ? { ...current, actions: current.actions.filter(action => action.line !== line) } : current);
        refresh();
        refreshProjects();
        if (mounted.current) undoToast.current = toast.success(`Created “${result.id.split('/').at(-1)!.slice(0, -3)}”`, {
          description: `Action removed. Undo restores the action.${renameNotice}`,
          id: undoToast.current,
          duration: undoToastDuration,
          action: { label: 'Undo', onClick: event => runRestore.current?.(result.undoToken, event) },
        });
        break;
      case 'action_kept':
        closeProject(trigger);
        setError(`Project created. The action could not be removed. Review the refreshed actions.${renameNotice}`);
        refresh();
        refreshProjects();
        break;
      case 'removal_unconfirmed':
        closeProject(trigger);
        setError(`Project created. Check whether the action was removed.${renameNotice}`);
        setUncertainId(result.operationId);
        refreshProjects();
        break;
      case 'changed':
        closeProject(trigger);
        setError('The note changed. Review the refreshed action before creating a project.');
        refresh();
        break;
      case 'has_details':
        closeProject(trigger);
        setError('This action has additional lines. Move those details out of the action before creating a project.');
        break;
      case 'no_area':
        setProjectError('Assign the parent project to an Area before creating a project from this action.');
        break;
      case 'exists':
        setProjectError('A project with this name already exists. Choose a different name.');
        projectInput.current?.focus();
        break;
      case 'blocked':
        setProjectError('Could not create the project. Check the Area and project folder in Obsidian.');
        break;
      case 'uncertain':
        closeProject(trigger);
        setError('Could not confirm the conversion. Check the Projects and Actions lists before trying again.');
        setUncertainId(operationId);
        refreshProjects();
        break;
    }
  };

  const validDraft = actionText.safeParse(draft);
  const validContexts = actionContexts.safeParse(contexts);
  const actions = (exiting?.snapshot ?? snapshot)?.actions.filter(action => matchesFilter(action.status)) ?? [];
  const people = useActionPeople(source, actions.map(action => action.text));
  const empty = {
    open: snapshot?.actions.length ? 'No open actions.' : 'No actions recorded.',
    in_progress: 'No actions in progress.',
    done: 'No done actions.',
    all: 'No actions recorded.',
  }[filter];
  return <FoldableSection title="Actions" className="gtd-note-actions" tools={
    hasNote && <FilterControls label="Action status" action={
      <button type="button" ref={addButton} className="gtd-row-action" aria-label="Add action" title="Add action"
        aria-expanded={editing && !editTarget} aria-controls={editing && !editTarget ? formId : undefined}
        aria-disabled={!canWrite || editing} onClick={() => { if (canWrite && !editing) setDraft(''); }}>
        <Icon name="Plus" aria-hidden="true" />
      </button>
    }>
      {(Object.keys(actionFilters) as ActionFilter[]).map(value =>
        <FilterOption key={value} type="radio" name={filterGroup} label={actionFilters[value]}
          checked={filter === value} disabled={pending || !!exiting || !!editTarget} onChange={() => setFilter(value)} />)}
    </FilterControls>
  }>
    {editing && <form className="gtd-add-action" id={formId} onSubmit={event => {
      event.preventDefault();
      if (!validDraft.success || !validContexts.success) return;
      const fields = { text: validDraft.data,
        ...(contexts.length || (editTarget && snapshot?.actions.some(action =>
          action.line === editTarget.line && splitActionContexts(action.text).names.length)) ? { contexts } : {}) };
      void save(editTarget ? { operation: 'edit', line: editTarget.line, version: editTarget.version, ...fields }
        : { operation: 'add', ...fields });
    }} onKeyDown={event => {
      if (event.key === 'Escape' && !pending) { event.preventDefault(); closeForm(); }
    }}>
      <input ref={input} aria-label={editTarget ? 'Edit action' : 'Action'} value={draft} onChange={event => setDraft(event.target.value)}
        maxLength={actionTextLimit} readOnly={pending} />
      <ContextPicker source={source} selected={contexts} onChange={setContexts} disabled={pending} contexts={contextState} />
      <div className="gtd-edit-actions">
        <button type="button" disabled={pending} onClick={closeForm}>Cancel</button>
        <button type="submit" aria-disabled={!validDraft.success || !validContexts.success || !canWrite}>{pending ? 'Saving…' : editTarget ? 'Save' : 'Add'}</button>
      </div>
    </form>}
    {!hasNote ? <p>Add {kind === 'area' ? 'an Area' : 'a project'} note in Obsidian to record actions.</p>
      : readState === 'error' ? <div>
        <p role="status">Could not load actions. Check the {owner} note in Obsidian.</p>
        <button type="button" onClick={refresh}>Try again</button>
      </div>
        : !snapshot ? <p role="status">Loading actions…</p>
          : actions.length ? <ul className="gtd-action-list">
            {actions.map(action => {
              const leaving = exiting?.line === action.line;
              const state = leaving ? exiting.state : action.status;
              const complete = state === 'done';
              const inProgress = state === 'in_progress';
              const label = `${heading}-action-${action.line}`;
              const { body, names } = splitActionContexts(action.text);
              return <li key={action.id ?? action.line} className={leaving ? 'gtd-action-row gtd-action-exiting' : 'gtd-action-row'}
                inert={leaving} data-complete={complete || undefined} data-clickable={canChangeRows || undefined} onClick={event => {
                  if (!canChangeRows || event.defaultPrevented || !(event.target instanceof Element)
                    || event.target.closest('a, button, input, label, details, [role="button"], [role="link"]')) return;
                  const checkbox = event.currentTarget.querySelector<HTMLInputElement>('input[type="checkbox"]');
                  checkbox?.focus({ preventScroll: true });
                  checkbox?.click();
                }} onAnimationEnd={event => {
                  if (leaving && event.target === event.currentTarget) setExiting(undefined);
                }}>
                <div className="gtd-action-content">
                  <label className="gtd-action-checkbox">
                    <input type="checkbox" aria-labelledby={label} aria-describedby={inProgress ? `${label}-status` : undefined}
                      checked={complete} aria-disabled={!canChangeRows} title={actionStatusLabel[nextActionStatus[state]]}
                      ref={node => { if (node) node.indeterminate = inProgress; }}
                      onClick={event => { if (!canChangeRows) event.preventDefault(); }}
                      onChange={event => {
                        event.currentTarget.indeterminate = inProgress;
                        void save({ operation: 'edit', line: action.line, version: snapshot.version,
                          status: nextActionStatus[state] }, event.currentTarget);
                      }} />
                  </label>
                  <ActionText className="gtd-note-actions-text" bodyId={label} text={action.text} people={people}
                    contextColors={contextCatalog?.source === source ? contextCatalog.colors : undefined}>
                    {inProgress && <span className="gtd-row-status" id={`${label}-status`}>In progress</span>}
                  </ActionText>
                  <RowActions label={`Options for action ${body}`} actions={[{
                    label: 'Start a thread', icon: 'MessageSquarePlus', disabled: startingThread || pending || editing || !!exiting || readState !== 'ready',
                    run: () => startThread({ line: action.line, version: snapshot.version, refresh }),
                  }, ...(!standalone ? [{
                    label: 'Create project', icon: 'FolderPlus', disabled: !canWrite || editing,
                    run: (trigger: HTMLElement) => void suggestProject(action, snapshot.version, trigger),
                  }] : []), { label: 'Edit…', icon: 'Edit', disabled: !canWrite || editing, run: trigger => {
                    setEditTarget({ line: action.line, version: snapshot.version, trigger });
                    setDraft(body);
                    setContexts(names);
                    setError('');
                    setNotice('');
                  } }, {
                    label: inProgress ? 'Move to todo' : 'Mark in progress', icon: inProgress ? 'Circle' : 'Play', disabled: !canChangeRows,
                    run: trigger => void save({ operation: 'edit', line: action.line, version: snapshot.version,
                      status: inProgress ? 'todo' : 'in_progress' }, trigger),
                  }]} />
                </div>
              </li>;
            })}
          </ul> : <p role="status">{empty}</p>}
    {error && <p role="alert">{error}</p>}
    {namingProject && <p role="status">Preparing project title…</p>}
    {projectTarget && <dialog ref={projectDialog} className="gtd-project-dialog"
      aria-labelledby={projectHeading} aria-describedby={projectDescription}
      onCancel={event => { event.preventDefault(); if (!saving.current) closeProject(projectTarget.trigger); }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        if (!saving.current) closeProject(projectTarget.trigger);
      }}>
      <form onSubmit={event => { event.preventDefault(); void createProject(); }}>
        <h2 id={projectHeading}>Create project from action</h2>
        <p id={projectDescription} className="gtd-create-description">Create a project in the same Area and remove this action.</p>
        <label>Project name
          <input ref={projectInput} value={projectTarget.draft} maxLength={240} readOnly={pending} enterKeyHint="done"
            onChange={event => { setProjectTarget({ ...projectTarget, draft: event.target.value }); setProjectError(''); }} />
        </label>
        {projectTarget.draft.trim() && !validProjectName.success && <p className="gtd-create-description">Use a valid Obsidian filename.</p>}
        {projectError && <p className="gtd-create-description" role="alert">{projectError}</p>}
        {pending && <p className="gtd-create-description" role="status">Saving in Obsidian…</p>}
        <div className="gtd-edit-actions">
          <button type="button" disabled={pending} onClick={() => closeProject(projectTarget.trigger)}>Cancel</button>
          <button type="submit" disabled={!validProjectName.success || pending}>Create project</button>
        </div>
      </form>
    </dialog>}
    {uncertainId && <p role="alert">Save unconfirmed. Share the operation ID with your BB agent to check what happened.</p>}
    {(uncertainId || lastSaveId) && <label className="gtd-action-operation">
      Operation ID
      <input readOnly value={uncertainId || lastSaveId} onFocus={event => event.currentTarget.select()} />
    </label>}
    {uncertainId && <button type="button" onClick={() => { setLastSaveId(uncertainId); setUncertainId(''); refresh(); }}>Reload actions</button>}
    {notice && <p role="status">{notice}</p>}
  </FoldableSection>;
}
