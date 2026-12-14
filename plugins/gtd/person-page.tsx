import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import { noteOperationId } from './core/operation-id.ts';
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { peopleIndex, readRoute, recordDestination } from './app-routes.ts';
import { rpcContract } from './contract.ts';
import { PanelLink } from './panel-link.tsx';
import { BioForm, bioSaveWords } from './person-bio-form.tsx';
import { GtdTabs } from './gtd-tabs.tsx';
import { imageUrl, PersonAvatar, PersonLink } from './person-link.tsx';
import { obsidianNoteActions, RowActions } from './row-actions.tsx';
import { FilterControls, FilterOption } from './filter-controls.tsx';
import { importWaitingMessage } from './app.tsx';
import type { Area } from './core/model.ts';
import { imageBytes, pageUrl, type avatarResults, type avatarSave, type bioSaved, type personPage, type personReference } from './person-contract.ts';

type Page = z.infer<typeof personPage>;
type Results = z.infer<typeof avatarResults>;
type Selection = z.infer<typeof avatarSave>['selection'];
type BioSaved = z.infer<typeof bioSaved>;
type Draft = Extract<z.infer<typeof rpcContract.draftPersonBio.output>, { outcome: 'draft' }>;
const formats = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

export function PersonPanel({ subPath = '' }: { subPath?: string }) {
  const route = readRoute('people', subPath);
  if (route.kind === 'index') return <PeopleDirectory />;
  return <section className="gtd-nav gtd-person-page">
    <div className="gtd-content">
      <nav className="gtd-crumbs" aria-label="Breadcrumb"><PanelLink destination={peopleIndex}>People</PanelLink></nav>
      {route.kind === 'person' ? <Person key={subPath} record={route.record} />
        : <p role="status">This People link is invalid.</p>}
    </div>
  </section>;
}

function PeopleDirectory() {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const heading = useRef<HTMLHeadingElement>(null);
  const areaGroup = useId();
  const [area, setArea] = useState<{ source: string; id: string }>();
  const [areas, setAreas] = useState<{ source: string; items: Area[]; complete: boolean } | 'error'>();
  const [areaRevision, refreshAreas] = useState(0);
  const [offset, setOffset] = useState(0);
  const [revision, refresh] = useState(0);
  const [result, setResult] = useState<z.output<typeof rpcContract.listPeople.output> | 'error'>();
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    let current = true;
    void client.current.call('listPeople', { offset, ...(area ? { area } : {}) }).then(value => {
      if (current) setResult(value);
    }, () => { if (current) setResult('error'); });
    return () => { current = false; };
  }, [offset, revision, area]);
  useEffect(() => {
    let current = true;
    async function loadAreas() {
      const first = await client.current.call('listAreas', {});
      const items = [...first.areas];
      let cursor = first.nextCursor;
      while (current && cursor) {
        const next = await client.current.call('listAreas', { cursor });
        items.push(...next.areas);
        cursor = next.nextCursor;
      }
      if (current) setAreas({ source: first.source.id, items, complete: first.coverage === 'complete' });
    }
    void loadAreas().catch(() => { if (current) setAreas('error'); });
    return () => { current = false; };
  }, [areaRevision]);

  function showPage(next: number) {
    heading.current?.focus();
    setResult(undefined);
    setOffset(next);
  }
  function selectArea(next?: { source: string; id: string }) {
    setResult(undefined);
    setOffset(0);
    setArea(next);
  }

  return <section className="gtd-nav" aria-label="Personal GTD People">
    <div className="gtd-content">
      <header className="gtd-page-header">
        <GtdTabs active="people" />
        <div className="gtd-page-heading">
          <h1 ref={heading} tabIndex={-1}>People</h1>
          <FilterControls label="Area of Focus" active={!!area}>
            <FilterOption type="radio" name={areaGroup} label="All Areas" checked={!area} onChange={() => selectArea()} />
            {areas === 'error' ? <div>
              <p role="status">Could not load Areas.</p>
              <button type="button" onClick={() => { setAreas(undefined); refreshAreas(value => value + 1); }}>Retry Areas</button>
            </div> : !areas ? <p role="status">Loading Areas…</p> : <>
              {areas.items.map(item => <FilterOption key={item.id} type="radio" name={areaGroup} label={item.title}
                checked={area?.source === areas.source && area.id === item.id}
                onChange={() => selectArea({ source: areas.source, id: item.id })} />)}
              {!areas.complete && <p role="status">Some Areas could not be loaded.</p>}
            </>}
          </FilterControls>
        </div>
      </header>
      {result === 'error' ? <div>
        <Alert variant="destructive" role="status">Could not load People. Check the Obsidian vault in GTD settings.</Alert>
        <button type="button" onClick={() => { setResult(undefined); refresh(value => value + 1); }}>Retry</button>
      </div> : !result ? <p role="status">Loading People…</p> : 'waiting' in result ? <div>
        <p role="status">{importWaitingMessage(result.waiting)}</p>
        <button type="button" onClick={() => { setResult(undefined); refresh(value => value + 1); }}>Retry</button>
      </div> : <>
        {result.people.length ? <ul className="gtd-rows gtd-people-rows">
          {result.people.map(person => <li key={person.id}><PersonLink source={result.source} {...person} /></li>)}
        </ul> : <EmptyState role="status" className="gtd-empty" message={area ? 'No people linked to this Area.' : 'No People notes found.'} />}
        {(offset > 0 || result.nextOffset !== null) && <div className="gtd-people-pagination">
          <Button type="button" variant="outline" size="sm" disabled={offset === 0} onClick={() => showPage(Math.max(0, offset - 50))}>Previous</Button>
          <Button type="button" variant="outline" size="sm" disabled={result.nextOffset === null} onClick={() => {
            if (result.nextOffset !== null) showPage(result.nextOffset);
          }}>Next</Button>
        </div>}
      </>}
    </div>
  </section>;
}

function PersonRelationships({ record }: { record: z.infer<typeof personReference> }) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [revision, refresh] = useState(0);
  const [result, setResult] = useState<z.output<typeof rpcContract.listPersonRelationships.output> | 'error'>();
  useEffect(() => {
    let current = true;
    void client.current.call('listPersonRelationships', { source: record.source, id: record.id }).then(value => {
      if (current) setResult(value);
    }, () => { if (current) setResult('error'); });
    return () => { current = false; };
  }, [record.source, record.id, revision]);

  return <section className="gtd-person-relationships" aria-label="Related Areas and projects">
    <h2>Related Areas and projects</h2>
    {!result ? <p role="status">Loading relationships…</p> : result === 'error' ? <div>
      <p role="status">Could not load relationships. Check the Obsidian vault and try again.</p>
      <button type="button" onClick={() => { setResult(undefined); refresh(value => value + 1); }}>Retry relationships</button>
    </div> : <>
      {result.relationships.length ? <ul className="gtd-rows gtd-relationship-rows">
        {result.relationships.map(({ kind, id, title, role }) => <li key={`${kind}:${id}`}>
          <div>
            <PanelLink destination={recordDestination(kind === 'area' ? 'areas' : 'projects', record.source, id)}>{title}</PanelLink>
            <span className="gtd-person-organization">{kind === 'area' ? 'Area' : 'Project'}</span>
          </div>
          <span className="gtd-relationship-role">{role}</span>
        </li>)}
      </ul> : <p className="gtd-empty">No Area or project relationships recorded.</p>}
    </>}
  </section>;
}

function Person({ record }: { record: z.infer<typeof personReference> }) {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [page, setPage] = useState<Page>();
  const [waiting, setWaiting] = useState<string>();
  const [loadError, setLoadError] = useState(false);
  const [openNotice, setOpenNotice] = useState('');
  const [revision, refresh] = useState(0);
  const [organization, setOrganization] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [drafting, setDrafting] = useState(false);
  const [bioStatus, setBioStatus] = useState('');
  const [bioUnconfirmed, setBioUnconfirmed] = useState(false);
  const [bioAnswer, setBioAnswer] = useState<BioSaved>();
  const draftButton = useRef<HTMLButtonElement>(null);
  const bioStatusLine = useRef<HTMLParagraphElement>(null);
  const [results, setResults] = useState<Results>();
  const [choice, setChoice] = useState<string>();
  const [upload, setUpload] = useState<{ mime: string; base64: string }>();
  const [uploadSource, setUploadSource] = useState('');
  const [busy, setBusy] = useState<'lookup' | 'upload' | 'save'>();
  const [status, setStatus] = useState('');
  const [unconfirmed, setUnconfirmed] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    let current = true;
    void client.current.call('readPerson', record).then(person => {
      if (!current) return;
      if ('waiting' in person) { setWaiting(importWaitingMessage(person.waiting)); setPage(undefined); }
      else { setWaiting(undefined); setPage(person); }
      setLoadError(false);
    }, () => { if (current) { setLoadError(true); setPage(undefined); } });
    return () => { current = false; };
  }, [record.source, record.id, revision]);

  async function draftBio() {
    setDrafting(true); setBioStatus(''); setBioAnswer(undefined);
    try {
      const result = await rpc.call('draftPersonBio', record);
      if (!alive.current) return;
      if (result.outcome === 'draft') setDraft(result);
      else setBioStatus(result.outcome === 'insufficient_evidence'
        ? 'Public sources did not establish a bio. Add a public profile link in Obsidian and try again.'
        : 'Bio research is unavailable. Try again when your BB agent can search the public web.');
    } catch {
      if (alive.current) setBioStatus('Could not draft a bio. Try again.');
    } finally { if (alive.current) setDrafting(false); }
  }

  function closeDraft() {
    // Closing an unconfirmed save keeps its receipt in view, without his text, and focus on it: Draft bio is held.
    const unconfirmed = bioAnswer?.outcome === 'uncertain';
    if (unconfirmed) setBioStatus(`Save unconfirmed. Check Obsidian receipt ${bioAnswer.operationId}.`);
    setDraft(undefined); setBioAnswer(undefined);
    requestAnimationFrame(() => (unconfirmed ? bioStatusLine : draftButton).current?.focus());
  }

  /** Save his text from the open draft. A save not saved leaves the form open with his text, to save again or to copy. */
  async function saveBio(text: string) {
    if (!draft || bioUnconfirmed) return;
    const operationId = noteOperationId();
    setBioAnswer(undefined);
    let result: BioSaved;
    try { result = await rpc.call('savePersonBio', { ...record, draftId: draft.draftId, text, operationId }); }
    catch { result = { operationId, outcome: 'uncertain' }; }
    if (!alive.current) return;
    if (result.outcome === 'uncertain') setBioUnconfirmed(true);
    if (result.outcome === 'saved_locally_pending_sync') { setBioStatus(bioSaveWords(result)); closeDraft(); }
    else {
      // His text goes with the draft, so the form shows it again if the page has to reload around it.
      setDraft(current => current && { ...current, text });
      setBioAnswer(result);
    }
    refresh(value => value + 1);
  }

  async function search() {
    setChoice(undefined); setResults(undefined); setStatus(''); setBusy('lookup');
    try {
      const response = await rpc.call('lookupPersonAvatar', { ...record, ...(organization === undefined ? {} : { organization: organization.trim() }) });
      if (alive.current) {
        if (response.version !== page?.version) {
          setStatus('The People note changed. Search again after the page refreshes.');
          refresh(value => value + 1);
        } else setResults(response);
      }
    } catch { if (alive.current) setStatus('Could not search for photos. Try again or choose an image file.'); }
    finally { if (alive.current) setBusy(undefined); }
  }

  async function chooseFile(file: File | undefined) {
    setUpload(undefined); setChoice(undefined); setStatus('');
    if (!file) return;
    if (!formats.includes(file.type) || file.size > imageBytes || !file.size) {
      setStatus('Choose a PNG, JPEG, WebP or GIF image up to 1 MiB.');
      return;
    }
    setBusy('upload');
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 16_384) binary += String.fromCharCode(...bytes.subarray(offset, offset + 16_384));
      if (alive.current) setUpload({ mime: file.type, base64: btoa(binary) });
    } catch { if (alive.current) setStatus('Could not read the image file. Choose it again.'); }
    finally { if (alive.current) setBusy(undefined); }
  }

  async function save(selection: Selection) {
    if (!page || busy || unconfirmed) return;
    const operationId = crypto.randomUUID(), attachmentOperationId = crypto.randomUUID();
    setBusy('save'); setStatus('');
    try {
      const result = await rpc.call('savePersonAvatar', { ...record, expectedHash: page.version, operationId, attachmentOperationId, selection });
      if (!alive.current) return;
      if (result.outcome === 'saved_locally_pending_sync') {
        setChoice(undefined); setUpload(undefined); setUploadSource(''); setResults(undefined);
        setStatus('Photo saved in Obsidian.');
        refresh(value => value + 1);
      } else if (result.outcome === 'uncertain') {
        setUnconfirmed(true);
        setStatus(`Save unconfirmed. Check the People note and Obsidian receipts ${operationId} and ${attachmentOperationId}.`);
        refresh(value => value + 1);
      } else {
        setStatus(result.reason === 'changed' ? 'The People note changed. Search or choose the image again.'
          : result.reason === 'expired' ? 'This choice expired. Search again to refresh candidates.'
          : result.reason === 'invalid_section' ? 'Could not embed the photo. Check the formatting of the People note.'
          : result.reason === 'invalid_image' ? 'Choose a valid PNG, JPEG, WebP or GIF image up to 1 MiB.'
          : result.reason === 'attachment_conflict' ? 'The photo filename is occupied. Choose a different image or inspect the file in Obsidian.'
          : result.reason === 'busy' ? 'Obsidian is busy, so the photo was not saved. Save it again in a moment.'
          : 'Could not save the photo. Try a different candidate or an image file.');
        if (result.reason === 'changed') { setResults(undefined); setChoice(undefined); setUpload(undefined); refresh(value => value + 1); }
      }
    } catch {
      if (alive.current) {
        setUnconfirmed(true);
        setStatus(`Save unconfirmed. Check the People note and Obsidian receipts ${operationId} and ${attachmentOperationId}.`);
        refresh(value => value + 1);
      }
    } finally { if (alive.current) setBusy(undefined); }
  }

  if (!page) return <div><p role="status">{loadError ? 'Could not open this People note.' : waiting ?? 'Loading person…'}</p>
    {(loadError || waiting) && <button type="button" onClick={() => { setLoadError(false); setWaiting(undefined); refresh(value => value + 1); }}>Retry</button>}</div>;

  const parsedSource = uploadSource.trim() ? pageUrl.safeParse(uploadSource.trim()).data : undefined;
  const noteActions = obsidianNoteActions(page.obsidianHref, url => navigate.openUrl(url), setOpenNotice);
  return <>
    <header className="gtd-person-heading">
      <PersonAvatar name={page.name} image={page.avatar} />
      <div><h1>{page.name}</h1>{page.organization && <p>{page.organization}</p>}
      {page.avatar?.source && <Source href={page.avatar.source} />}</div>
      {!!noteActions.length && <RowActions label={`Actions for ${page.name}`} actions={noteActions} />}
    </header>
    {openNotice && <p role="status">{openNotice}</p>}
    <div className="gtd-person-bio">
      {page.bio && <p>{page.bio}</p>}
      {draft ? <BioForm key={draft.draftId} draft={draft} notSaved={bioAnswer} onSave={saveBio} onCancel={closeDraft} />
        : <Button type="button" variant="outline" size="sm" ref={draftButton} disabled={drafting || bioUnconfirmed} onClick={() => void draftBio()}>Draft bio</Button>}
      {(drafting || bioStatus) && <p role="status" ref={bioStatusLine} tabIndex={-1}>{drafting ? 'Researching public sources…' : bioStatus}</p>}
    </div>
    <PersonRelationships record={record} />
    {page.noteMissing && <p role="status">This person's People note is missing. GTD shows the last copy it made.</p>}
    {page.avatarUnavailable && <Alert role="status">The saved photo could not be opened. Check the attachment in Obsidian.</Alert>}
    <form className="gtd-person-form" onSubmit={event => { event.preventDefault(); void search(); }}>
      <label>Public organization or context<Input className="min-w-0 text-base" value={organization ?? page.photoContext ?? page.organization ?? ''} maxLength={160}
        onChange={event => setOrganization(event.target.value)} /></label>
      <Button type="submit" size="sm" disabled={!!busy}>{busy === 'lookup' ? 'Searching…' : 'Find photo'}</Button>
    </form>
    {results && <div>
      <p role="status">{results.candidates.length ? 'Choose the photo that shows this person.' : 'No photo candidates found.'}
        {results.providers.brave === 'unconfigured' && ' Configure Brave Image Search in GTD settings to search the web.'}
        {results.providers.gravatar === 'unavailable' && ' Gravatar is unavailable.'}
        {results.providers.profiles === 'unavailable' && ' Some linked profiles could not be checked.'}
        {results.providers.brave === 'unavailable' && ' Brave Image Search is unavailable.'}</p>
      {!!results.candidates.length && <fieldset className="gtd-person-candidates" disabled={!!busy || unconfirmed}>
        <legend>Photo candidates</legend>
        {results.candidates.map(item => <div className="gtd-person-candidate" key={item.id}>
          <label><input type="radio" name="person-photo" checked={item.id === choice} onChange={() => { setChoice(item.id); setUpload(undefined); }} />
            <img alt="" loading="lazy" referrerPolicy="no-referrer" src={'url' in item.thumbnail ? item.thumbnail.url : imageUrl(item.thumbnail)} />
            <span>{item.label}</span></label>
          {item.source && <Source href={item.source} candidate={item.label} />}
        </div>)}
        <Button type="button" size="sm" disabled={!choice} onClick={() => { if (choice) void save({ kind: 'candidate', candidateId: choice }); }}>Save selected photo</Button>
      </fieldset>}
    </div>}
    <div className="gtd-person-form">
      <label>Choose image file<input type="file" accept={formats.join(',')} disabled={!!busy || unconfirmed} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        void chooseFile(file);
      }} /></label>
      {upload && <>
        <img className="gtd-person-avatar" alt="Selected image preview" src={imageUrl(upload)} />
        <label>Photo source page (optional)<Input className="min-w-0 text-base" type="url" maxLength={2048} value={uploadSource} onChange={event => setUploadSource(event.target.value)} /></label>
        <Button type="button" size="sm" disabled={!!busy || unconfirmed || !!uploadSource.trim() && !parsedSource} onClick={() =>
          void save({ kind: 'image', base64: upload.base64, ...(parsedSource ? { source: parsedSource } : {}) })}>Save image</Button>
      </>}
    </div>
    {status && unconfirmed ? <Alert variant="destructive" role="status" className="gtd-person-status">{status}</Alert>
      : (status || busy === 'save') && <p className="gtd-person-status" role="status">{status || 'Saving photo…'}</p>}
  </>;
}

function Source({ href, candidate }: { href: string; candidate?: string }) {
  return <a className="gtd-person-source" href={href} aria-label={candidate ? `Photo source for ${candidate}` : undefined}
    target="_blank" rel="noreferrer">Photo source · {new URL(href).hostname}</a>;
}
