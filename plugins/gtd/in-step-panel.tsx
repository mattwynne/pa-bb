import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import React, { useLayoutEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { inStepView } from './contract.ts';
import { hrefDestination } from './app-routes.ts';
import { droppedLabel, jobWords, resultWords } from './domain/hold-words.ts';
import { GtdTabs, useInStep } from './gtd-tabs.tsx';
import { PanelLink } from './panel-link.tsx';

type View = z.output<typeof inStepView>;
type Row = { key: string; name: string; detail: string; href?: string; words?: string };
const time = new Intl.DateTimeFormat(undefined, { timeZone: 'Etc/GMT+7', dateStyle: 'medium', timeStyle: 'short' });
const sections = { note: 'Note', todo: 'Actions', relationships: 'Relationships', standard: 'Standard', conversations: 'Correspondence',
  person: 'People note' } as const;
const owners = { project: 'Project', area: 'Area', person: 'Person' } as const;
const folders = { projects: 'Projects', areas: 'Areas', people: 'People' } as const;
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const upper = (text: string) => text[0]!.toUpperCase() + text.slice(1);

/** Whether GTD and Obsidian agree, read every minute from GTD's own records. It has no controls besides Refresh. */
export function InStepPanel() {
  const heading = useRef<HTMLHeadingElement>(null);
  const [revision, setRevision] = useState(0);
  const view = useInStep(true, revision);
  const refresh = () => setRevision(value => value + 1);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return <section className="gtd-nav" aria-label="GTD and Obsidian">
    <div className="gtd-content">
      <header className="gtd-page-header">
        <GtdTabs active="obsidian" inStep={view ?? null} />
        <div className="gtd-page-heading">
          <h1 ref={heading} tabIndex={-1}>Obsidian</h1>
          <button type="button" onClick={refresh}>Refresh</button>
        </div>
      </header>
      {!view ? <p role="status" className="gtd-in-step-state">Loading…</p>
        : view === 'error' ? <Alert variant="destructive" className="gtd-in-step-state grid justify-items-start gap-2">
          <p>Could not read GTD's records, so whether GTD and Obsidian agree is unknown.</p>
          <Button type="button" variant="outline" size="sm" className="text-foreground" onClick={refresh}>Retry</Button>
        </Alert> : <InStep view={view} />}
    </div>
  </section>;
}

function Rows({ id, title, rows, note }: { id: string; title: string; rows: Row[]; note?: string }) {
  if (!rows.length) return null;
  return <section aria-labelledby={id}>
    <h2 id={id}>{title} ({rows.length})</h2>
    {note && <p className="gtd-in-step-words">{note}</p>}
    <ul className="gtd-rows gtd-in-step-rows">{rows.map(row => {
      const destination = row.href ? hrefDestination(row.href) : undefined;
      return <li key={row.key}>
        <p>{destination ? <PanelLink destination={destination}>{row.name}</PanelLink> : row.name} <span className="gtd-row-status">{row.detail}</span></p>
        {row.words && <p className="gtd-in-step-words">{row.words}</p>}
      </li>;
    })}</ul>
  </section>;
}

function InStep({ view }: { view: View }) {
  const checked = view.checkedAt === null ? 'GTD has not finished its first check since it started.' : `Checked ${time.format(view.checkedAt)}.`;
  const since = (at: number | null) => at === null ? 'since it started' : `since ${time.format(at)}`;
  const jobs = <details className="gtd-in-step-jobs"><summary>Scheduled checks</summary><ul>
    {view.jobs.map(job => <li key={job.job}>{upper(jobWords[job.job]!)}: {job.result === null ? 'has not run since GTD started'
      : `${resultWords[job.result] ?? job.result}, ${time.format(job.finishedAt ?? job.startedAt!)}`}</li>)}
  </ul></details>;
  // Information, not a difference: listed whether or not GTD and Obsidian agree.
  const replaced = <Rows id="gtd-in-step-dropped" title="Edits GTD replaced"
    note="GTD's own later change replaced what these notes showed. Each is listed for seven days."
    rows={view.dropped.map(item => ({ key: `${item.id}:${item.field}`, name: item.name, href: item.href,
      detail: `Project · ${droppedLabel(item.field)} · ${time.format(item.at)}`, words: item.words }))} />;
  const doneFromNotes = <Rows id="gtd-in-step-done" title="Projects marked Done from Obsidian"
    note="GTD marked these projects Done because their notes were moved into the Done folder in Obsidian. Each is listed for seven days."
    rows={view.doneFromNotes.map(item => ({ key: item.id, name: item.name, href: item.href,
      detail: `Project · Done · ${time.format(item.at)}`, words: item.words }))} />;
  if (view.agree) return <><p role="status" className="gtd-in-step-state">GTD and Obsidian agree. {checked}</p>{replaced}{doneFromNotes}{jobs}</>;
  return <>
    <div role="status" className="gtd-in-step-state">
      {view.overdue.map(({ job, okAt, words }) => <p key={job}>GTD has not finished {words} {since(okAt)}.</p>)}
      {view.writing.count > 0 && <p>GTD is writing {plural(view.writing.count, 'change', 'changes')} to Obsidian.
        {view.writing.waiting > 0 && ` ${plural(view.writing.waiting, 'has', 'have')} waited more than a few minutes.`}</p>}
      {view.notListed.map(folder => <p key={folder}>GTD has not listed the {folders[folder]} folder since it started, so its notes are not compared yet.</p>)}
      <p className="gtd-in-step-checked">{checked}</p>
    </div>
    <Rows id="gtd-in-step-holds" title="Not shown in Obsidian" rows={view.holds.map(hold => ({ key: `${hold.owner}:${hold.id}:${hold.part}`,
      name: hold.name, href: hold.href, detail: `${owners[hold.owner]} · ${sections[hold.part]}`, words: hold.words }))} />
    <Rows id="gtd-in-step-gone" title="Notes missing" rows={view.gone.map(item => ({ key: `${item.owner}:${item.id}`, name: item.name,
      href: item.href, detail: owners[item.owner], words: item.words }))} />
    <Rows id="gtd-in-step-unfollowed" title="Notes GTD does not follow" note="GTD has no project, Area or person for these notes and leaves them alone."
      rows={view.unfollowed.map(note => ({ key: `${note.folder}:${note.path}`, name: note.name, detail: `${folders[note.folder]} folder` }))} />
    {replaced}
    {doneFromNotes}
    {jobs}
  </>;
}
