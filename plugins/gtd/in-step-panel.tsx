import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { inStepView, rpcContract } from './contract.ts';
import { hrefDestination } from './app-routes.ts';
import { GtdTabs } from './gtd-tabs.tsx';
import { PanelLink } from './panel-link.tsx';

type View = z.output<typeof inStepView>;
const time = new Intl.DateTimeFormat(undefined, { timeZone: 'Etc/GMT+7', dateStyle: 'medium', timeStyle: 'short' });
const sections = { note: 'Note', todo: 'Actions', relationships: 'Relationships', standard: 'Standard', conversations: 'Correspondence',
  person: 'People note' } as const;
const owners = { project: 'Project', area: 'Area', person: 'Person' } as const;
const folders = { projects: 'Projects', areas: 'Areas', people: 'People' } as const;
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function PageLink({ href, children }: { href: string; children: React.ReactNode }) {
  const destination = hrefDestination(href);
  return destination ? <PanelLink destination={destination}>{children}</PanelLink> : <span>{children}</span>;
}

/** Whether GTD and Obsidian agree, read every minute from GTD's own records. It has no controls besides Refresh. */
export function InStepPanel() {
  const heading = useRef<HTMLHeadingElement>(null);
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [revision, setRevision] = useState(0);
  const [view, setView] = useState<View | 'error'>();
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    let current = true;
    const load = () => {
      if (document.hidden) return;
      client.current.call('readInStep', {}).then(value => { if (current) setView(value); }, () => { if (current) setView('error'); });
    };
    load();
    const timer = window.setInterval(load, 60_000);
    document.addEventListener('visibilitychange', load);
    return () => { current = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', load); };
  }, [revision]);

  const ready = view && view !== 'error' ? view : undefined;
  return <section className="gtd-nav" aria-label="GTD and Obsidian">
    <div className="gtd-content">
      <header className="gtd-page-header">
        <GtdTabs active="obsidian" attention={ready?.attention ?? 0} />
        <div className="gtd-page-heading">
          <h1 ref={heading} tabIndex={-1}>Obsidian</h1>
          <button type="button" onClick={() => setRevision(value => value + 1)}>Refresh</button>
        </div>
      </header>
      {!view && <p role="status" className="gtd-in-step-state">Loading…</p>}
      {view === 'error' && <p role="status" className="gtd-in-step-state">Could not read GTD's records. Refresh to try again.</p>}
      {ready && <InStep view={ready} />}
    </div>
  </section>;
}

function InStep({ view }: { view: View }) {
  const checked = view.checkedAt === null ? 'GTD has not finished its first check since it started.' : `Checked ${time.format(view.checkedAt)}.`;
  if (view.agree) return <p role="status" className="gtd-in-step-state">GTD and Obsidian agree. {checked}</p>;
  return <>
    <div role="status" className="gtd-in-step-state">
      {view.overdue.map(({ job, finishedAt, words }) => <p key={job}>
        {finishedAt === null ? `GTD has not finished ${words} since it started.` : `GTD has not finished ${words} since ${time.format(finishedAt)}.`}
      </p>)}
      {view.writing.count > 0 && <p>
        GTD is writing {plural(view.writing.count, 'change', 'changes')} to Obsidian.
        {view.writing.waiting > 0 && ` ${plural(view.writing.waiting, 'has', 'have')} waited more than a few minutes.`}
      </p>}
      {view.notListed.map(folder => <p key={folder}>GTD has not listed the {folders[folder]} folder since it started, so its notes are not compared yet.</p>)}
      <p className="gtd-in-step-checked">{checked}</p>
    </div>
    {view.holds.length > 0 && <section aria-labelledby="gtd-in-step-holds">
      <h2 id="gtd-in-step-holds">Not shown in Obsidian ({view.holds.length})</h2>
      <ul className="gtd-rows gtd-in-step-rows">
        {view.holds.map(hold => <li key={`${hold.owner}:${hold.id}:${hold.part}`}>
          <p><PageLink href={hold.href}>{hold.name}</PageLink> <span className="gtd-row-status">{owners[hold.owner]} · {sections[hold.part]}</span></p>
          <p className="gtd-in-step-words">{hold.words}</p>
        </li>)}
      </ul>
    </section>}
    {view.gone.length > 0 && <section aria-labelledby="gtd-in-step-gone">
      <h2 id="gtd-in-step-gone">Notes missing ({view.gone.length})</h2>
      <ul className="gtd-rows gtd-in-step-rows">
        {view.gone.map(item => <li key={`${item.owner}:${item.id}`}>
          <p><PageLink href={item.href}>{item.name}</PageLink> <span className="gtd-row-status">{owners[item.owner]}</span></p>
          <p className="gtd-in-step-words">{item.words}</p>
        </li>)}
      </ul>
    </section>}
    {view.unfollowed.length > 0 && <section aria-labelledby="gtd-in-step-unfollowed">
      <h2 id="gtd-in-step-unfollowed">Notes GTD does not follow ({view.unfollowed.length})</h2>
      <p className="gtd-in-step-words">GTD has no project, Area or person for these notes and leaves them alone.</p>
      <ul className="gtd-rows gtd-in-step-rows">
        {view.unfollowed.map(note => <li key={`${note.folder}:${note.path}`}>
          <p>{note.name} <span className="gtd-row-status">{folders[note.folder]} folder</span></p>
        </li>)}
      </ul>
    </section>}
  </>;
}
