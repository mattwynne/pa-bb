import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useBbNavigate, useRpc, type PluginNavPanelProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { folderNames, historyRpc } from './history-contract.ts';
import { FolderGraph, type FolderSamples } from './folder-graph.tsx';
import { flowRpc, type Flow, type FlowBounds } from './flow-contract.ts';
import { customDates, defaultSelection, exactVancouver, parseSelection, rangeLabel, selectionPath, type Selection } from './flow-range.ts';
import { historyBounds, historyRanges, vancouverDate } from './vancouver.ts';
import { previousPeriod, type Folder } from './history-chart.ts';
import { Alert } from './components/ui/alert.tsx';
import { Button } from './components/ui/button.tsx';
import { DelayedLoading } from './components/ui/delayed-loading.tsx';

const rangeKey = 'inbox-zero/history/range';
const foldersKey = 'inbox-zero/history/folders';
const quantity = new Intl.NumberFormat('en-CA', { maximumFractionDigits: 1 });
const dayLength = new Intl.NumberFormat('en-CA', { maximumFractionDigits: 2 });
const day = 86_400_000;
const unavailable = 'Unavailable';

function readPreference() {
  try { return parseSelection(localStorage.getItem(rangeKey) ?? ''); }
  catch { return undefined; }
}

function readShownFolders(): readonly Folder[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(foldersKey) ?? 'null');
    if (Array.isArray(saved)) {
      const folders = folderNames.filter(folder => saved.includes(folder));
      if (folders.length) return folders;
    }
  } catch { /* The default selection is still available. */ }
  return folderNames;
}

const durationUnits = [['day', day], ['hour', day / 24], ['minute', 60_000], ['second', 1000]] as const;

function duration(ms: number, upperMs?: number): string {
  const [unit, size] = durationUnits.find(([, size]) => ms >= size) ?? durationUnits[3];
  const format = new Intl.NumberFormat('en-CA', { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 1 });
  const lower = format.format(ms / size);
  if (upperMs === undefined) return lower;
  const upperUnit = durationUnits.find(([, size]) => upperMs >= size) ?? durationUnits[3];
  if (upperUnit[0] !== unit) return `${lower} – ${duration(upperMs)}`;
  const upper = format.format(upperMs / size);
  return lower === upper ? `≈${lower}` : `${quantity.format(ms / size)}–${upper}`;
}

function coverage(covered: number, selected: number) {
  const days = covered > 0 && covered < 0.01 ? '<0.01' : dayLength.format(covered);
  const proportion = Math.min(1, covered / selected);
  return `${days} days covered (${proportion < 1 && proportion >= 0.995 ? '>99%' : new Intl.NumberFormat('en-CA', {
    style: 'percent', maximumFractionDigits: 1,
  }).format(proportion)})`;
}

function Metric({ title, value, pending, children }: {
  title: string; value?: string; pending: boolean; children: React.ReactNode;
}) {
  return <div className="iz-flow-metric">
    <dt>{title} <small>{children}</small></dt>
    <dd className="iz-flow-metric-value">
      {value !== undefined ? <strong>{value}</strong> : pending && <DelayedLoading>
        <span className="iz-flow-blank" aria-hidden="true" />
      </DelayedLoading>}
    </dd>
  </div>;
}

function Metrics({ flow, pending }: { flow?: Flow; pending: boolean }) {
  const { arrivals, completed, cycle } = flow ?? {};
  return <dl className="iz-flow-metrics" aria-label="Mail flow metrics" aria-busy={pending}>
    <Metric title="Arrivals/day" pending={pending}
      value={flow && (arrivals ? quantity.format(arrivals.perDay) : unavailable)}>
      {flow?.arrivalStatus === 'partial' ? 'Partial estimate' : 'Estimate'}
    </Metric>
    <Metric title="Completed/day" pending={pending}
      value={flow && (completed ? quantity.format(completed.perDay) : unavailable)}>
      Lower bound
    </Metric>
    <Metric title="Mean cycle time" pending={pending}
      value={flow && (cycle
        ? duration(cycle.lowerMs, cycle.exact === cycle.paired ? undefined : cycle.upperMs)
        : unavailable)}>
      Receipt to Archive
    </Metric>
  </dl>;
}

function MeasurementDetails({ flow }: { flow: Flow }) {
  const { arrivals, completed, cycle } = flow;
  return <>
    <h3>Arrivals</h3>
    <p>{arrivals ? `${quantity.format(arrivals.count)} messages · ${coverage(arrivals.coveredDays, flow.selectedDays)}`
      : flow.arrivalStatus === 'outside' ? 'No elapsed time in this range.' : 'Receipt counts could not be read.'}</p>
    {flow.arrivalStatus === 'partial' && <p>Some receipt intervals could not be read.</p>}
    <p>Estimates use receipt times for distinct messages still in Fastmail. They exclude current Sent, Drafts and messages marked as drafts. Deleted mail can be missing and imports can be included.</p>
    <h3>Completions</h3>
    <p>{completed ? `${quantity.format(completed.count)} messages · ${coverage(completed.coveredDays, flow.selectedDays)}`
      : 'No verified completion coverage in this range.'}</p>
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
    <p>BB counts each message once across system Archive and Trash, using its first observed entry. A verified save date gives the exact entry time. Otherwise the full window between polls must fit within the range.</p>
    <p>Before live collection, the lower bound uses the earliest verified save among surviving Archive and Trash copies. Earlier entries and mail that passes through between polls can be missed.</p>
    {completed?.history.map(window => <p key={window.from}>
      From {exactVancouver(window.from)} until {exactVancouver(window.to)}, the historical scan verified save dates for {' '}
      {quantity.format(window.usable)} of {quantity.format(window.distinct)} surviving messages across both folders.
    </p>)}
    <h3>Cycle time</h3>
    <p>{cycle
      ? `${quantity.format(cycle.paired)} entries paired with receipt times`
      : 'Needs a receipt time paired with an observed Archive entry.'}</p>
    {cycle && <p>
      {cycle.exact > 0 && `${quantity.format(cycle.exact)} with verified Fastmail save dates`}
      {cycle.exact > 0 && cycle.exact < cycle.paired && ' · '}
      {cycle.exact < cycle.paired && `${quantity.format(cycle.paired - cycle.exact)} with entry times bounded by polls`}
    </p>}
    {!!cycle?.backfilled && <p>
      {quantity.format(cycle.backfilled)} reconstructed from surviving Archive mail
    </p>}
    <p>BB uses verified save dates in the range where available. Other entries are timed using the same windows between polls as Archive throughput.</p>
    <p>Each rate uses the Vancouver calendar days covered by its evidence.</p>
  </>;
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
  const [shown, setShown] = useState(readShownFolders);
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

  function chooseFolders(folders: readonly Folder[]) {
    setShown(folders);
    try { localStorage.setItem(foldersKey, JSON.stringify(folders)); }
    catch { /* The selection still works for this visit. */ }
  }

  const summary = result?.key === key ? result : undefined;
  const flow = summary?.flow;
  const catalogPending = !catalog && !catalogError;
  const showBounds = Boolean(series || custom);
  const metricsPending = catalogPending || Boolean(series && !summary);
  const samples = history?.samples;
  const [returnPath] = useState(() => {
    try {
      const path = sessionStorage.getItem('inbox-zero:flow-return') ?? '';
      return /^[0-9a-f-]{36}\/[A-Za-z0-9_-]{1,256}$/.test(path) ? path : undefined;
    } catch { return undefined; }
  });
  return <main className="iz-review iz-history">
    <div className="iz-history-toolbar">
      <div className="iz-history-range" role="group" aria-label="Date range">
        {historyRanges.map(range => <button key={range} aria-pressed={selection.kind === 'preset' && selection.range === range}
          onClick={() => choose({ kind: 'preset', range })}>{range}</button>)}
        <button ref={customButton} aria-pressed={custom} aria-expanded={showDates} aria-controls={showDates ? 'iz-flow-dates' : undefined}
          onClick={() => setShowDates(open => !open)}>Custom</button>
      </div>
      {showBounds && <p className="iz-history-time iz-history-caption" data-testid="flow-bounds">
        {rangeLabel(bounds, range === '24h')} · Vancouver time
      </p>}
      <nav aria-label="Inbox Zero">{returnPath ? <button type="button" onClick={() => {
        try { sessionStorage.removeItem('inbox-zero:flow-return'); } catch { /* Optional browser state. */ }
        navigate.toPluginPanel('inbox-zero', { subPath: returnPath });
      }}>Back to Plan</button> : <a href="/plugins/inbox-zero/inbox-zero">Review</a>}</nav>
    </div>
    {invalidLink && <p role="status" className="iz-history-note">Invalid date range. Showing All.</p>}
    {showDates && <DatePicker key={currentPath} bounds={bounds} choose={next => {
      choose({ kind: 'custom', bounds: next });
      customButton.current?.focus();
    }} />}
    {catalogError && <ReadError message="Could not load history sources." retry={() => setCatalogAttempt(value => value + 1)} />}
    {!catalogError && catalog && !series && <p role="status">No history yet. BB samples when Fastmail mail access is available.</p>}
    {history && !samples && <ReadError message="Could not load folder history." retry={() => setHistoryAttempt(value => value + 1)} />}
    {(catalogPending || (series && !history)) && <p role="status" className="iz-history-note">
      <DelayedLoading>Loading chart…</DelayedLoading>
    </p>}
    {samples && (samples.some(sample => sample.capturedAt >= from && sample.capturedAt < to)
      ? <FolderGraph key={source + '/' + currentPath} samples={samples} bounds={bounds} range={range} prior={prior}
      shown={shown} setShown={chooseFolders} select={next => {
        choose({ kind: 'custom', bounds: next });
        customButton.current?.focus();
      }} /> : <p role="status">No folder observations in this range.</p>)}
    <span className="iz-history-sr" role="status">{metricsPending && <DelayedLoading>Loading summary metrics…</DelayedLoading>}</span>
    {(series || catalogPending) && <Metrics flow={flow} pending={metricsPending} />}
    {summary?.failed && <ReadError message="Could not load summary metrics." retry={() => setSummaryAttempt(value => value + 1)} />}
    {showBounds && <details className="iz-history-note">
      <summary>Range and measurement details</summary>
      <h3>Exact range in Vancouver time</h3>
      <p>From {exactVancouver(from)}</p>
      <p>Until {exactVancouver(to)} (exclusive)</p>
      {samples?.length ? <>
        <h3>Chart</h3>
        <p>The chart uses saved folder counts and calibrated historical Archive estimates. The dashed Trash band shows a lower bound from surviving messages with verified save dates.</p>
        {prior && <p>Arrows compare each count with the previous period.</p>}
      </> : null}
      {flow && <MeasurementDetails flow={flow} />}
    </details>}
  </main>;
}

function ReadError({ message, retry }: { message: string; retry: () => void }) {
  return <Alert variant="destructive" role="group" aria-label={message} className="iz-history-status">
    <p role="alert">{message}</p>
    <Button type="button" variant="outline" size="sm" onClick={retry}>Retry</Button>
  </Alert>;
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
    <label>Start date<input type="date" value={start} required onChange={event => {
      setStart(event.target.value); setInvalid(false);
    }} /></label>
    <label>End date<input type="date" value={end} required onChange={event => {
      setEnd(event.target.value); setInvalid(false);
    }} /></label>
    <button>Apply</button>
    {invalid && <p role="alert" className="iz-error">Choose valid dates with the end on or after the start.</p>}
  </form>;
}
