import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useBbNavigate, useRpc, type PluginNavPanelProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { folderNames, historyRpc } from './history-contract.ts';
import { FolderGraph, type FolderSamples } from './folder-graph.tsx';
import { flowRpc, type Flow, type FlowBounds } from './flow-contract.ts';
import { customDates, defaultSelection, exactVancouver, parseSelection, selectionPath, type Selection } from './flow-range.ts';
import { historyBounds, historyRanges, vancouverDate } from './vancouver.ts';
import { previousPeriod, type Folder } from './history-chart.ts';

const rangeKey = 'inbox-zero/history/range';
const quantity = new Intl.NumberFormat('en-CA', { maximumFractionDigits: 1 });
const dayLength = new Intl.NumberFormat('en-CA', { maximumFractionDigits: 2 });
const day = 86_400_000;
const unavailable = 'Unavailable';

function readPreference() {
  try { return parseSelection(localStorage.getItem(rangeKey) ?? ''); }
  catch { return undefined; }
}

function duration(ms: number) {
  for (const [unit, size] of [['day', day], ['hour', day / 24], ['minute', 60_000], ['second', 1000]] as const) {
    if (ms >= size || unit === 'second') {
      return new Intl.NumberFormat('en-CA', { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 1 }).format(ms / size);
    }
  }
}

function coverage(covered: number, selected: number) {
  const days = covered > 0 && covered < 0.01 ? '<0.01' : dayLength.format(covered);
  const proportion = Math.min(1, covered / selected);
  return `${days} days covered (${proportion < 1 && proportion >= 0.995 ? '>99%' : new Intl.NumberFormat('en-CA', {
    style: 'percent', maximumFractionDigits: 1,
  }).format(proportion)})`;
}

function Metric({ title, value, pending, children }: {
  title: string; value?: string; pending: boolean; children?: React.ReactNode;
}) {
  return <div className="iz-flow-metric">
    <dt>{title}</dt>
    <dd className="iz-flow-metric-value">
      {value !== undefined ? <strong>{value}</strong> : pending && <span className="iz-flow-blank" aria-hidden="true" />}
    </dd>
    <dd className="iz-history-note iz-flow-metric-notes">
      {pending ? <span className="iz-flow-blank" aria-hidden="true" /> : children}
    </dd>
  </div>;
}

function Metrics({ flow, pending }: { flow?: Flow; pending: boolean }) {
  const { arrivals, completed, cycle } = flow ?? {};
  return <dl className="iz-flow-metrics" aria-label="Mail flow metrics" aria-busy={pending}>
    <Metric title="Estimated arrivals/day" pending={pending}
      value={flow && (arrivals ? quantity.format(arrivals.perDay) : unavailable)}>
      {flow && <p>{arrivals ? `${quantity.format(arrivals.count)} messages · ${coverage(arrivals.coveredDays, flow.selectedDays)}`
        : flow.arrivalStatus === 'outside' ? 'No elapsed time in this selection.' : 'Receipt counts could not be read.'}</p>}
      {flow?.arrivalStatus === 'partial' && <p role="status">Some receipt intervals could not be read.</p>}
    </Metric>
    <Metric title="Completed per day · lower bound" pending={pending}
      value={flow && (completed ? quantity.format(completed.perDay) : unavailable)}>
      {flow && <p>{completed
        ? `${quantity.format(completed.count)} messages · ${coverage(completed.coveredDays, flow.selectedDays)}`
        : 'No verified completion coverage in this selection.'}</p>}
      {completed && <>
        <p>
          {quantity.format(completed.archived)} Archive · {quantity.format(completed.trashed)} Trash
          {completed.unattributed > 0 && ` · ${quantity.format(completed.unattributed)} folder uncertain`}
        </p>
        <p>
          {completed.observedDays > 0 && `${quantity.format(completed.observed)} first observed between polls`}
          {completed.observedDays > 0 && completed.reconstructedDays > 0 && ' · '}
          {completed.reconstructedDays > 0 && `${quantity.format(completed.reconstructed)} from surviving saves`}
        </p>
      </>}
    </Metric>
    <Metric title="Mean cycle time · receipt to Archive" pending={pending}
      value={flow && (cycle
        ? cycle.exact === cycle.paired ? duration(cycle.lowerMs) : `${duration(cycle.lowerMs)}–${duration(cycle.upperMs)}`
        : unavailable)}>
      {flow && <p>{cycle
        ? `${quantity.format(cycle.paired)} entries paired with receipt times`
        : 'Needs a receipt time paired with an observed Archive entry.'}</p>}
      {cycle && <p>
        {cycle.exact > 0 && `${quantity.format(cycle.exact)} with verified Fastmail save dates`}
        {cycle.exact > 0 && cycle.exact < cycle.paired && ' · '}
        {cycle.exact < cycle.paired && `${quantity.format(cycle.paired - cycle.exact)} with entry times bounded by polls`}
      </p>}
      {!!cycle?.backfilled && <p>
        {quantity.format(cycle.backfilled)} reconstructed from surviving Archive mail
      </p>}
    </Metric>
  </dl>;
}

type Series = z.infer<typeof historyRpc.historySources.output>[number];

export function HistoryPanel({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof historyRpc & typeof flowRpc>();
  const parsed = parseSelection(subPath);
  const selection = parsed ?? (!subPath ? readPreference() : undefined) ?? defaultSelection;
  const currentPath = selectionPath(selection);
  const invalidLink = Boolean(subPath && !parsed);
  const custom = selection.kind === 'custom';
  const customButton = useRef<HTMLButtonElement>(null);
  const [showDates, setShowDates] = useState(false);
  const [catalog, setCatalog] = useState<{ series?: Series; now: number }>();
  const [catalogError, setCatalogError] = useState(false);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [summaryAttempt, setSummaryAttempt] = useState(0);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [shown, setShown] = useState<readonly Folder[]>(folderNames);
  const [result, setResult] = useState<{ key: string; flow?: Flow; failed?: boolean }>();

  useEffect(() => {
    if (!subPath) navigate.toPluginPanel('history', { subPath: currentPath, replace: true });
    else if (!invalidLink) {
      try { localStorage.setItem(rangeKey, currentPath); } catch { /* The explicit route remains available. */ }
    }
  }, [navigate, subPath, invalidLink, currentPath]);

  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const sources = await rpc.call('historySources', null);
        if (active) {
          setCatalog({ series: sources.find(row => row.id !== 'imported') ?? sources[0], now: Date.now() });
          setCatalogError(false);
        }
      } catch { if (active) setCatalogError(true); }
    }
    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => { active = false; clearInterval(timer); };
  }, [rpc, catalogAttempt]);

  const series = catalog?.series;
  const now = catalog?.now ?? Date.now();
  const bounds = selection.kind === 'custom' ? selection.bounds : historyBounds(selection.range, now, series?.first ?? now);
  const { from, to } = bounds;
  const range = selection.kind === 'preset' ? selection.range : 'Custom';
  const prior = useMemo(() => previousPeriod(range, { from, to }), [range, from, to]);
  const source = series?.id;
  const key = [source, currentPath].join('/');
  const history = useFolderSamples(rpc, series, currentPath, bounds, prior?.from ?? from, historyAttempt);
  useEffect(() => {
    if (!source) return;
    let active = true;
    rpc.call('flowRead', { source, from, to }).then(
      flow => { if (active) setResult({ key, flow }); },
      () => { if (active) setResult(previous => ({ key, failed: true, flow: previous?.key === key ? previous.flow : undefined })); },
    );
    return () => { active = false; };
  }, [rpc, source, from, to, key, summaryAttempt, catalog?.now]);

  function choose(next: Selection) {
    setShowDates(false);
    if (selectionPath(next) !== subPath) navigate.toPluginPanel('history', { subPath: selectionPath(next) });
  }

  const summary = result?.key === key ? result : undefined;
  const flow = summary?.flow;
  const catalogPending = !catalog && !catalogError;
  const showBounds = Boolean(series || custom);
  const metricsPending = catalogPending || Boolean(series && !summary);
  const samples = history?.samples;
  return <main className="iz-review iz-history">
    <nav aria-label="Inbox Zero"><a href="/plugins/inbox-zero/inbox-zero">Review</a></nav>
    <div className="iz-history-toolbar">
      <div className="iz-history-range" role="group" aria-label="History range">
        {historyRanges.map(range => <button key={range} aria-pressed={selection.kind === 'preset' && selection.range === range}
          onClick={() => choose({ kind: 'preset', range })}>{range}</button>)}
        <button ref={customButton} aria-pressed={custom} aria-expanded={showDates} aria-controls="iz-flow-dates"
          onClick={() => setShowDates(open => !open)}>Custom</button>
      </div>
    </div>
    {invalidLink && <p role="status" className="iz-history-note">That history link has an invalid range. Showing All.</p>}
    {(showBounds || catalogPending) && <p className="iz-history-time iz-history-bounds" data-testid="flow-bounds" aria-hidden={!showBounds || undefined}>
      Vancouver time · From {exactVancouver(from)} · Until {exactVancouver(to)}
    </p>}
    {showDates && <DatePicker key={currentPath} bounds={bounds} choose={next => {
      choose({ kind: 'custom', bounds: next });
      customButton.current?.focus();
    }} />}
    {catalogError && <ReadError message="Could not load history sources." retry={() => setCatalogAttempt(value => value + 1)} />}
    {metricsPending && <span className="iz-history-sr" role="status">Loading summary metrics…</span>}
    {!catalogError && catalog && !series && <p role="status">No history yet. BB samples when Fastmail mail access is available.</p>}
    {(series || catalogPending) && <Metrics flow={flow} pending={metricsPending} />}
    {summary?.failed && <ReadError message="Could not load summary metrics." retry={() => setSummaryAttempt(value => value + 1)} />}
    {history && !samples && <ReadError message="Could not load folder history." retry={() => setHistoryAttempt(value => value + 1)} />}
    {series && !history && <p role="status">Loading folder observations…</p>}
    {samples && (samples.some(sample => sample.capturedAt >= from && sample.capturedAt < to)
      ? <FolderGraph key={source + '/' + currentPath} samples={samples} bounds={bounds} range={range} prior={prior}
      shown={shown} setShown={setShown} select={next => {
        choose({ kind: 'custom', bounds: next });
        customButton.current?.focus();
      }} /> : <p role="status">No folder observations in this range.</p>)}
    {flow && <details className="iz-history-note">
      <summary>How these figures are measured</summary>
      <p>Estimated arrivals use Fastmail receipt times for distinct messages still in the account, excluding current Sent and Drafts and messages marked as drafts. Deleted mail can be missing and imports can be included.</p>
      <p>Completed mail counts a message once across system Archive and Trash. BB uses its first observed entry, with a verified save date when available. A poll-bounded entry counts when its full time window fits the selected range.</p>
      <p>Before live collection, completions use the earliest verified save among surviving Archive and Trash copies. Earlier entries can be missing after a message is purged or moves. Between polls, mail can enter and leave both folders without being seen.</p>
      {flow.completed?.history.map(window => <p key={window.from}>
        The historical scan for {exactVancouver(window.from)} to {exactVancouver(window.to)} verified save dates for {' '}
        {quantity.format(window.usable)} of {quantity.format(window.distinct)} surviving messages across both folders.
      </p>)}
      <p>Cycle time includes verified save dates in the selected range. Historical pairs come from surviving Archive mail before live poll coverage. Entries timed by polls use the same observation windows as Archive throughput.</p>
      <p>Each rate uses the Vancouver calendar days its evidence covers. The stacked chart uses saved folder observations and calibrated historical Archive estimates. The dashed Trash band is a lower bound based on surviving messages with verified save dates. Purged, restored or moved messages can be missing. The end of the selected range is exclusive.</p>
    </details>}
  </main>;
}

function ReadError({ message, retry }: { message: string; retry: () => void }) {
  return <div className="iz-history-status">
    <p role="alert" className="iz-error">{message}</p>
    <button onClick={retry}>Retry</button>
  </div>;
}

function useFolderSamples(rpc: ReturnType<typeof useRpc<typeof historyRpc>>, series: Series | undefined,
  path: string, { from, to }: FlowBounds, firstNeeded: number, attempt: number) {
  const cache = useRef<{ identity: string; from: number; to: number; samples: FolderSamples }>(undefined);
  const [result, setResult] = useState<{ key: string; samples?: FolderSamples }>();
  const source = series?.id;
  const identity = [source, series?.first, series?.archiveAsOf, series?.archiveOffset, series?.trashAsOf].join('/');
  const start = Math.max(firstNeeded, series?.first ?? firstNeeded);
  const end = Math.min(to, (series?.last ?? to) + 1);
  const empty = from >= end || start >= end;
  const key = [identity, path].join('/');
  useEffect(() => {
    if (!source) return;
    let active = true;
    async function readRange(id: string, from: number, to: number) {
      const samples: FolderSamples = [];
      let cursor = from;
      while (active && cursor < to) {
        const page = await rpc.call('historyRead', { source: id, limit: 1000, from: cursor, to });
        for (const sample of page.samples) {
          samples.push(id === 'imported' ? { ...sample, historical: true } : sample);
        }
        if (!page.truncated) break;
        cursor = page.samples[page.samples.length - 1].capturedAt + 1;
      }
      return samples;
    }
    async function read(id: string) {
      if (empty) {
        setResult({ key, samples: [] });
        return;
      }
      let saved = cache.current;
      if (saved?.identity !== identity || saved.from > end || saved.to < start) {
        saved = { identity, from: start, to: end, samples: await readRange(id, start, end) };
      } else if (start < saved.from || end > saved.to) {
        const earlier = await readRange(id, start, saved.from);
        const later = await readRange(id, saved.to, end);
        saved = { identity, from: Math.min(start, saved.from), to: Math.max(end, saved.to),
          samples: [...earlier, ...saved.samples, ...later] };
      }
      if (!active) return;
      // Keep overlapping coverage for zooms and refreshes. Publish current and prior observations together.
      cache.current = saved;
      const samples = saved.from === start && saved.to === end ? saved.samples
        : saved.samples.filter(sample => sample.capturedAt >= start && sample.capturedAt < end);
      setResult({ key, samples });
    }
    void read(source).catch(() => { if (active) setResult({ key }); });
    return () => { active = false; };
  }, [rpc, source, identity, start, end, empty, key, attempt]);
  return result?.key === key ? result : undefined;
}

function DatePicker({ bounds, choose }: { bounds: FlowBounds; choose: (bounds: FlowBounds) => void }) {
  const [start, setStart] = useState(vancouverDate(bounds.from));
  const [end, setEnd] = useState(vancouverDate(bounds.to - 1));
  const [invalid, setInvalid] = useState(false);
  return <form className="iz-history-dates" id="iz-flow-dates" onSubmit={event => {
    event.preventDefault();
    const next = customDates(start, end);
    if (next) choose(next);
    else setInvalid(true);
  }}>
    <label>Start date (Vancouver)<input type="date" value={start} required onChange={event => {
      setStart(event.target.value); setInvalid(false);
    }} /></label>
    <label>End date (inclusive)<input type="date" value={end} required onChange={event => {
      setEnd(event.target.value); setInvalid(false);
    }} /></label>
    <button>Apply dates</button>
    {invalid && <p role="alert" className="iz-error">Choose valid dates with the end on or after the start.</p>}
  </form>;
}
