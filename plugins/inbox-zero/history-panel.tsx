import React, { useEffect, useRef, useState } from 'react';
import { useBbNavigate, useRpc, type PluginNavPanelProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { historyRpc } from './history-contract.ts';
import { flowRpc, type Flow, type FlowBounds } from './flow-contract.ts';
import { customDates, defaultSelection, exactVancouver, parseSelection, selectionPath, type Selection } from './flow-range.ts';
import { historyBounds, historyRanges, vancouverDate, vancouverTime } from './vancouver.ts';
import { countAxis } from './history-chart.ts';

const rangeKey = 'inbox-zero/history/range';
const quantity = new Intl.NumberFormat('en-CA', { maximumFractionDigits: 1 });
const dayLength = new Intl.NumberFormat('en-CA', { maximumFractionDigits: 2 });
const day = 86_400_000;
const chartHeight = 252;
const top = 12;
const bottom = chartHeight - 28;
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

function Metrics({ flow }: { flow: Flow }) {
  const { arrivals, archive, cycle, selectedDays } = flow;
  return <dl className="iz-history-tiles">
    <div className="iz-history-tile">
      <dt>Estimated arrivals/day</dt>
      <dd><strong>{arrivals ? quantity.format(arrivals.perDay) : unavailable}</strong></dd>
      <dd className="iz-history-note">{arrivals ? `${quantity.format(arrivals.count)} messages · ${coverage(arrivals.coveredDays, selectedDays)}`
        : flow.arrivalStatus === 'outside' ? 'No elapsed time in this selection.' : 'Receipt counts could not be read.'}</dd>
    </div>
    <div className="iz-history-tile">
      <dt>Archive throughput · lower bound</dt>
      <dd><strong>{archive ? `${quantity.format(archive.perDay)} entries/day` : unavailable}</strong></dd>
      <dd className="iz-history-note">{archive
        ? `${quantity.format(archive.count)} entries · ${coverage(archive.coveredDays, selectedDays)}`
        : 'No verified Archive intervals in this selection.'}</dd>
      {archive && <dd className="iz-history-note">
        {flow.observedDays > 0 && `${quantity.format(flow.observedEntries)} observed between polls`}
        {flow.observedDays > 0 && flow.survivingDays > 0 && ' · '}
        {flow.survivingDays > 0 && `${quantity.format(flow.survivingEntries)} from surviving historical memberships`}
      </dd>}
    </div>
    <div className="iz-history-tile">
      <dt>Mean cycle time · receipt to Archive</dt>
      <dd><strong>{cycle ? `${duration(cycle.lowerMs)}–${duration(cycle.upperMs)}` : unavailable}</strong></dd>
      <dd className="iz-history-note">{cycle
        ? `${quantity.format(cycle.paired)} of ${quantity.format(flow.observedEntries)} observed entries paired with receipt times · entry time bounded by polls`
        : 'Needs a receipt time paired with an observed Archive entry.'}</dd>
    </div>
  </dl>;
}

function FlowChart({ bounds, bins, select }: { bounds: FlowBounds; bins: Flow['bins']; select: (bounds: FlowBounds) => void }) {
  const node = useRef<SVGSVGElement>(null);
  const drag = useRef<{ id: number; start: number; pixel: number }>(undefined);
  const [width, setWidth] = useState(640);
  const [index, setIndex] = useState<number>();
  const [anchor, setAnchor] = useState<number>();
  const [brush, setBrush] = useState<FlowBounds>();
  const { from, to } = bounds;
  const axis = countAxis(Math.max(...bins.flatMap(bin => [bin.arrivals ?? 0, bin.archive ?? 0])));
  const left = Math.max(32, quantity.format(axis.max).length * 7 + 10);
  const right = Math.max(left + 1, width - 10);
  const x = (at: number) => left + (right - left) * (at - from) / (to - from);
  const y = (value: number) => bottom - (bottom - top) * value / axis.max;
  const selected = bins[index ?? -1];
  const selection = brush ?? (anchor !== undefined && index !== undefined
    ? { from: bins[Math.min(anchor, index)].from, to: bins[Math.max(anchor, index)].to } : undefined);
  const labels = Math.min(bins.length, Math.max(2, Math.floor((right - left) / 87)));
  const labelIndices = new Set(Array.from({ length: labels },
    (_, i) => labels === 1 ? 0 : Math.round(i * (bins.length - 1) / (labels - 1))));

  useEffect(() => {
    const svg = node.current;
    if (!svg) return;
    const measure = () => setWidth(svg.clientWidth);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  function pointer(event: React.PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const pixel = (event.clientX - rect.left) * width / rect.width;
    const fraction = Math.max(0, Math.min(1, (pixel - left) / (right - left)));
    const at = from + Math.round((to - from) * fraction);
    const bin = bins.findIndex(bin => at < bin.to);
    return { pixel, at, index: bin === -1 ? bins.length - 1 : bin };
  }

  return <figure className="iz-history-figure">
    <figcaption className="iz-history-caption">
      <strong>Messages per interval</strong>
      <span><i className="iz-flow-arrivals" />Estimated arrivals</span>
      <span><i className="iz-flow-archive" />Archive entries · lower bound</span>
    </figcaption>
    <svg ref={node} className="iz-history-chart" tabIndex={0}
      aria-label="Mail flow chart" aria-describedby="iz-flow-chart-help"
      viewBox={`0 0 ${width} ${chartHeight}`}
      onBlur={() => { setAnchor(undefined); setIndex(undefined); }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        const { at, pixel, index } = pointer(event);
        if (pixel < left || pixel > right) return;
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, start: at, pixel };
        setAnchor(undefined);
        setIndex(index);
      }}
      onPointerMove={event => {
        const current = pointer(event);
        setIndex(current.index);
        const start = drag.current;
        if (start?.id === event.pointerId && Math.abs(current.pixel - start.pixel) >= 5) {
          setBrush({ from: Math.min(start.start, current.at), to: Math.max(start.start, current.at) });
        } else if (start?.id === event.pointerId) setBrush(undefined);
      }}
      onPointerUp={event => {
        const start = drag.current;
        if (start?.id !== event.pointerId) return;
        const end = pointer(event);
        drag.current = undefined;
        setBrush(undefined);
        if (Math.abs(end.pixel - start.pixel) >= 5 && start.start !== end.at) {
          select({ from: Math.min(start.start, end.at), to: Math.max(start.start, end.at) });
        }
      }}
      onPointerCancel={() => { drag.current = undefined; setBrush(undefined); }}
      onPointerLeave={() => { if (!drag.current && document.activeElement !== node.current) setIndex(undefined); }}
      onKeyDown={event => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          const current = index ?? (event.key === 'ArrowRight' ? -1 : bins.length);
          setAnchor(event.shiftKey ? anchor ?? Math.max(0, Math.min(current, bins.length - 1)) : undefined);
          setIndex(Math.max(0, Math.min(current + (event.key === 'ArrowRight' ? 1 : -1), bins.length - 1)));
        } else if (event.key === 'Enter' && selection) {
          event.preventDefault();
          select(selection);
        } else if (event.key === 'Escape' && (anchor !== undefined || index !== undefined)) {
          event.preventDefault();
          event.stopPropagation();
          setAnchor(undefined);
          setIndex(undefined);
        }
      }}>
      <g aria-hidden="true">
        {axis.ticks.map(value => <g key={value}>
          <line className="iz-history-grid" x1={left} x2={right} y1={y(value)} y2={y(value)} />
          <text className="iz-history-axis" x={left - 6} y={y(value)} textAnchor="end" dy="0.35em">{quantity.format(value)}</text>
        </g>)}
        {selected && <rect className="iz-history-inspected" x={x(selected.from)} y={top}
          width={x(selected.to) - x(selected.from)} height={bottom - top} />}
        {bins.map((bin, i) => {
          const start = x(bin.from);
          const center = (start + x(bin.to)) / 2;
          const barWidth = Math.min(26, (center - start) * .78);
          const label = to - from <= 25 * 3_600_000 ? vancouverTime(bin.from).slice(-5) : vancouverDate(bin.from);
          return <g key={bin.from}>
            {bin.arrivals !== null && <rect className="iz-flow-arrivals" x={center - barWidth} y={Math.min(bottom - 2, y(bin.arrivals))}
              height={Math.max(2, bottom - y(bin.arrivals))} width={barWidth} />}
            {bin.archive !== null && <rect className="iz-flow-archive" x={center} y={Math.min(bottom - 2, y(bin.archive))}
              height={Math.max(2, bottom - y(bin.archive))} width={barWidth} />}
            {labelIndices.has(i) && <text className="iz-history-axis" x={Math.max(left + 28, Math.min(center, right - 29))}
              y={chartHeight - 9} textAnchor="middle">{label}</text>}
          </g>;
        })}
        {selection && <rect className="iz-history-brush" x={x(selection.from)} y={top}
          width={x(selection.to) - x(selection.from)} height={bottom - top} />}
      </g>
    </svg>
    <p className="iz-history-note" id="iz-flow-chart-help">Drag to zoom, or use the arrow keys to inspect intervals. Hold Shift to select and press Enter to zoom.</p>
    <p className="iz-history-time" role="status">{selected &&
      `${exactVancouver(selected.from)} to ${exactVancouver(selected.to)} · Arrivals ${selected.arrivals ?? unavailable} · Archive entries ${selected.archive ?? unavailable}`}</p>
  </figure>;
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
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; flow?: Flow }>();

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
  }, [rpc, attempt]);

  const series = catalog?.series;
  const now = catalog?.now ?? Date.now();
  const bounds = selection.kind === 'custom' ? selection.bounds : historyBounds(selection.range, now, series?.first ?? now);
  const { from, to } = bounds;
  const source = series?.id;
  const key = [source, currentPath, from, to].join('/');
  useEffect(() => {
    if (!source) return;
    let active = true;
    rpc.call('flowRead', { source, from, to }).then(
      flow => { if (active) setResult({ key, flow }); },
      () => { if (active) setResult({ key }); },
    );
    return () => { active = false; };
  }, [rpc, source, from, to, key, attempt, catalog?.now]);

  function choose(next: Selection) {
    setShowDates(false);
    if (selectionPath(next) !== subPath) navigate.toPluginPanel('history', { subPath: selectionPath(next) });
  }

  const flow = result?.key === key ? result.flow : undefined;
  const failed = catalogError || result?.key === key && !flow;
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
    {(series || custom) && <p className="iz-history-time" data-testid="flow-bounds">
      Vancouver time · From {exactVancouver(from)} · Until {exactVancouver(to)}
    </p>}
    {showDates && <DatePicker key={currentPath} bounds={bounds} choose={next => {
      choose({ kind: 'custom', bounds: next });
      customButton.current?.focus();
    }} />}
    {failed && <div className="iz-history-status"><p role="alert" className="iz-error">Could not load mail flow.</p>
      <button onClick={() => setAttempt(value => value + 1)}>Retry</button></div>}
    {!failed && !catalog && <p role="status">Loading mail history…</p>}
    {!failed && catalog && !series && <p role="status">No history yet. BB samples when Fastmail mail access is available.</p>}
    {!failed && series && result?.key !== key && <p role="status">Loading mail flow…</p>}
    {flow && <>
      <Metrics flow={flow} />
      {flow.arrivalStatus === 'partial' && <p role="status" className="iz-history-note">Some receipt intervals could not be read.</p>}
      {flow.arrivals || flow.archive ? <FlowChart key={key} bounds={bounds} bins={flow.bins} select={next => {
        choose({ kind: 'custom', bounds: next });
        customButton.current?.focus();
      }} /> : <p role="status">No mail flow observations in this range.</p>}
      <details className="iz-history-note">
        <summary>How these figures are measured</summary>
        <p>Estimated arrivals use Fastmail receipt times for distinct messages still in the account, excluding current Sent and Drafts and messages marked as drafts. Deleted mail can be missing and imports can be included.</p>
        <p>Archive counts include entries to the system Archive. BB compares membership every 15 minutes when available and can miss messages that enter and leave between checks. Historical counts cover surviving, deduplicated Archive memberships between saved cutoffs. The chart places entries at the end of their observation intervals.</p>
        <p>Each rate uses the Vancouver calendar days its evidence covers. The end of the selected range is exclusive.</p>
      </details>
    </>}
  </main>;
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
