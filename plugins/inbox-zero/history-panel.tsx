import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { folderNames, historyRpc } from './history-contract.ts';
import { brushBounds, chartValue, exactSample, nearestSample, plotHistory, stackSample, type Folder, type HistoryBounds, type Observation } from './history-chart.ts';
import { addDays, historyBounds, historyRanges, type HistoryRange, vancouverDate, vancouverMidnight, vancouverRepeatedOffset, vancouverTime } from './vancouver.ts';

type Samples = z.infer<typeof historyRpc.historyRead.output>['samples'];
type Series = z.infer<typeof historyRpc.historySources.output>[number];
type Bounds = HistoryBounds;
const colors: Record<Folder, string> = { Archive: '#ba426a', Paperwork: '#b96010', Feed: '#00885f', Inbox: '#327ad4', Screener: '#9a5bd3' };
const count = new Intl.NumberFormat('en-CA');
const signed = new Intl.NumberFormat('en-CA', { signDisplay: 'exceptZero' });
const monthDay = new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthYear = new Intl.DateTimeFormat('en-CA', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const hour = 3_600_000;
const day = 24 * hour;
const chartHeight = 284;
const top = 12;
const bottom = chartHeight - 30;

function timeTicks({ from, to }: Bounds, capacity: number): { at: number; label: string; offset?: string }[] {
  const span = to - from;
  const target = span / capacity;
  if (span <= 25 * hour) {
    const step = ([0.25, 0.5, 1, 2, 3, 4, 6, 12, 24].find(value => value * hour >= target) ?? 24) * hour;
    const ticks = [];
    const midnight = vancouverMidnight(vancouverDate(from));
    for (let at = midnight + Math.ceil((from - midnight) / step) * step; at < to; at += step) {
      const local = vancouverTime(at);
      ticks.push({ at, label: local.slice(-5), offset: vancouverRepeatedOffset(at, local) });
    }
    return ticks;
  }
  const ticks = [];
  if (span <= 100 * day) {
    const step = [1, 2, 3, 7, 14, 21, 28, 42, 56].find(days => days * day >= target) ?? 56;
    for (let date = vancouverDate(from); vancouverMidnight(date) < to; date = addDays(date, step)) {
      const at = vancouverMidnight(date);
      if (at >= from) ticks.push({ at, label: monthDay.format(Date.parse(date + 'T00:00:00Z')) });
    }
  } else {
    const start = new Date(vancouverDate(from).slice(0, 7) + '-01T00:00:00Z');
    const step = [1, 2, 3, 4, 6, 12, 24, 48, 96].find(months => months * 30.44 * day >= target)
      ?? Math.ceil(target / (365 * day)) * 12;
    for (let at = vancouverMidnight(start.toISOString().slice(0, 10)); at < to;
      start.setUTCMonth(start.getUTCMonth() + step), at = vancouverMidnight(start.toISOString().slice(0, 10))) {
      if (at >= from) ticks.push({ at, label: monthYear.format(start) });
    }
  }
  return ticks;
}

const estimatedArchive = (sample: Observation) => sample.counts.Archive === null && sample.archiveEstimate !== undefined;

function makePaths(series: ReturnType<typeof plotHistory>['series'], x: (at: number) => number, y: (value: number) => number) {
  return series.map(({ folder, segments }) => {
    let area = '';
    let solid = '';
    let estimated = '';
    let gap = '';
    const dots: { x: number; y: number; key: number }[] = [];
    type Point = typeof segments[number][number];
    let previous: Point | undefined;
    const coordinate = (point: Point, edge: 'top' | 'bottom') => {
      return x(point.sample.capturedAt).toFixed(2) + ',' + y(point.band[edge]).toFixed(2);
    };
    for (const segment of segments) {
      const first = segment[0];
      if (previous) gap += 'M' + coordinate(previous, 'top') + 'L' + coordinate(first, 'top');
      if (segment.length === 1) dots.push({ x: x(first.sample.capturedAt), y: y(first.band.top), key: first.sample.capturedAt });
      else {
        const upper = segment.map(point => coordinate(point, 'top'));
        const lower = segment.map(point => coordinate(point, 'bottom')).reverse();
        area += 'M' + upper.join('L') + 'L' + lower.join('L') + 'Z';
        let isEstimate: boolean | undefined;
        for (let i = 1; i < segment.length; i++) {
          const estimate = folder === 'Archive' && (estimatedArchive(segment[i - 1].sample) || estimatedArchive(segment[i].sample));
          const edge = (estimate === isEstimate ? '' : 'M' + upper[i - 1]) + 'L' + upper[i];
          if (estimate) estimated += edge;
          else solid += edge;
          isEstimate = estimate;
        }
      }
      previous = segment[segment.length - 1];
    }
    return { folder, area, solid, estimated, gap, dots };
  });
}

function FolderGraph({ samples, range, bounds, shown, setShown }: {
  samples: Samples; range: HistoryRange; bounds: Bounds; shown: readonly Folder[]; setShown: (folders: readonly Folder[]) => void;
}) {
  const node = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(640);
  const [zoom, setZoom] = useState<Bounds>();
  const [hover, setHover] = useState<number>();
  const [pinned, setPinned] = useState<number>();
  const [keyboardStart, setKeyboardStart] = useState<number>();
  const gesture = useRef<{ pointer: number; start: number; pixel: number; dragged: boolean }>(undefined);
  const [brush, setBrush] = useState<{ start: number; end: number }>();
  useEffect(() => {
    const svg = node.current;
    if (!svg) return;
    const measure = () => setWidth(Math.max(1, svg.clientWidth));
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(svg);
    return () => resize.disconnect();
  }, []);

  const activeZoom = zoom && { from: Math.max(zoom.from, bounds.from), to: Math.min(zoom.to, bounds.to) };
  const view = activeZoom && activeZoom.from < activeZoom.to ? activeZoom : bounds;
  const { from, to } = view;
  const daily = (range === '1Y' || range === 'All') && (view === bounds || to - from >= 90 * day);
  const visible = useMemo(() => samples.filter(sample => sample.capturedAt >= from && sample.capturedAt < to), [samples, from, to]);
  const { axis, points, series, folders, archiveAvailable, deltas } = useMemo(() => plotHistory(visible, shown, daily), [visible, shown, daily]);
  const left = Math.max(42, count.format(axis.max).length * 7 + 12);
  const right = Math.max(left + 1, width - 14);
  const { paths, x, y, ticks } = useMemo(() => {
    const x = (at: number) => left + (right - left) * (at - from) / (to - from);
    const y = (value: number) => bottom - (bottom - top) * (Math.max(value, axis.min) - axis.min) / (axis.max - axis.min);
    return { x, y, paths: makePaths(series, x, y), ticks: timeTicks({ from, to }, Math.max(2, Math.floor((right - left) / 92))) };
  }, [axis, series, from, to, left, right]);

  const pinnedIndex = pinned === undefined ? -1 : exactSample(points, pinned);
  const isPinned = pinnedIndex !== -1;
  useEffect(() => {
    if (pinned !== undefined && !isPinned) {
      setPinned(undefined);
      setKeyboardStart(undefined);
    }
  }, [pinned, isPinned]);

  const index = isPinned ? pinnedIndex : hover === undefined ? points.length - 1 : nearestSample(points, hover);
  const chosen = points[index];
  const inspecting = isPinned || hover !== undefined;
  const selectedStack = chosen && inspecting ? stackSample(chosen, folders) : null;
  const selection = brush ?? (keyboardStart !== undefined && isPinned ? { start: keyboardStart, end: chosen.capturedAt } : undefined);
  const local = chosen && vancouverTime(chosen.capturedAt);
  const offset = chosen && vancouverRepeatedOffset(chosen.capturedAt, local);
  const status = chosen ? (isPinned ? 'Pinned' : inspecting ? 'Inspecting' : 'Latest') +
    ' · ' + local + ' Vancouver' + (offset ? ' (' + offset + ')' : '') : '';

  function toggle(folder: Folder) {
    const keepArchive = !archiveAvailable && shown.includes('Archive');
    setShown(folderNames.filter(name =>
      name === folder ? !folders.includes(name) : folders.includes(name) || (name === 'Archive' && keepArchive)));
  }

  function clearSelection() {
    setPinned(undefined);
    setHover(undefined);
    setKeyboardStart(undefined);
  }

  function zoomBetween(start: number, end: number) {
    const next = brushBounds(visible, view, start, end);
    if (!next) return;
    setZoom(next);
    clearSelection();
  }

  function pointerPosition(event: React.PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const pixel = (event.clientX - rect.left) * width / rect.width;
    const at = from + (to - from) * Math.max(0, Math.min(1, (pixel - left) / (right - left)));
    return { at, pixel, inside: pixel >= left && pixel <= right && event.clientY - rect.top >= top - 2 && event.clientY - rect.top <= bottom + 4 };
  }

  return <>
    <div className="iz-history-status">
      <p className="iz-history-time">{status}</p>
      <span className="iz-history-sr" role="status">
        {isPinned && status + folders.map(folder => {
          const value = chartValue(chosen, folder);
          return ', ' + folder + ' ' + (value === null ? 'unavailable' : count.format(value)) +
            (folder === 'Archive' && estimatedArchive(chosen) ? ' estimated' : '');
        }).join('')}
      </span>
      {zoom && <button className="iz-history-reset" onClick={() => { setZoom(undefined); clearSelection(); node.current?.focus(); }}>Reset zoom</button>}
    </div>
    <div className="iz-history-tiles" role="group" aria-label="Folders">
      {folderNames.map((folder, i) => {
        const enabled = folders.includes(folder);
        const unavailable = folder === 'Archive' && !archiveAvailable;
        const locked = unavailable || (enabled && folders.length === 1);
        const value = chosen ? chartValue(chosen, folder) : null;
        const delta = deltas[i];
        return <button className="iz-history-tile" key={folder} aria-pressed={enabled} aria-disabled={locked || undefined}
          aria-label={folder} aria-describedby={'iz-history-value-' + folder} onClick={() => { if (!locked) toggle(folder); }}>
          <span className="iz-history-folder"><span aria-hidden="true" style={{ backgroundColor: colors[folder] }} />{folder}</span>
          <span id={'iz-history-value-' + folder} className="iz-history-tile-value">
            <strong>{unavailable ? <span className="iz-history-unavailable">Unavailable</span> : value === null ? <span aria-label="Unavailable">—</span> : count.format(value)}</strong>
            {folder === 'Archive' && chosen && estimatedArchive(chosen) && <abbr title="Estimate">est.</abbr>}
            {delta !== null && <span className="iz-history-delta">{signed.format(delta)} in range</span>}
          </span>
        </button>;
      })}
    </div>
    <svg className="iz-history-chart" ref={node} viewBox={`0 0 ${width} ${chartHeight}`} tabIndex={0}
      role="group" aria-label="Stacked folder history"
      aria-description="Tap or click to pin. Drag to zoom. Use Left and Right to inspect, Shift with an arrow to select a range, Enter to zoom to it, and Escape to clear selection."
      onPointerDown={event => {
        const { at, pixel, inside } = pointerPosition(event);
        if (!inside || !event.isPrimary || event.button !== 0 || !chosen) return;
        gesture.current = { pointer: event.pointerId, start: at, pixel, dragged: false };
        event.currentTarget.setPointerCapture(event.pointerId);
        setKeyboardStart(undefined);
      }}
      onPointerMove={event => {
        const { at, pixel, inside } = pointerPosition(event);
        const drag = gesture.current;
        if (drag?.pointer === event.pointerId) {
          drag.dragged ||= Math.abs(pixel - drag.pixel) >= 6;
          if (drag.dragged) setBrush({ start: drag.start, end: at });
          return;
        }
        if (!isPinned && event.pointerType === 'mouse') setHover(inside ? at : undefined);
      }}
      onPointerUp={event => {
        const drag = gesture.current;
        if (drag?.pointer !== event.pointerId) return;
        const { at, pixel } = pointerPosition(event);
        gesture.current = undefined;
        setBrush(undefined);
        if (drag.dragged || Math.abs(pixel - drag.pixel) >= 6) {
          zoomBetween(drag.start, at);
          return;
        }
        setHover(undefined);
        setPinned(points[nearestSample(points, at)]?.capturedAt);
      }}
      onLostPointerCapture={() => { gesture.current = undefined; setBrush(undefined); }}
      onPointerLeave={() => setHover(undefined)}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          clearSelection();
          setBrush(undefined);
          gesture.current = undefined;
        } else if (event.key === 'Enter' && keyboardStart !== undefined && chosen) {
          event.preventDefault();
          zoomBetween(Math.min(keyboardStart, chosen.capturedAt), Math.max(keyboardStart, chosen.capturedAt) + 1);
        } else if (chosen && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault();
          const next = Math.max(0, Math.min(points.length - 1, index + (event.key === 'ArrowLeft' ? -1 : 1)));
          setHover(undefined);
          setKeyboardStart(event.shiftKey ? keyboardStart ?? chosen.capturedAt : undefined);
          setPinned(points[next].capturedAt);
        }
      }}>
      <g aria-hidden="true">
        {axis.ticks.map(value => <g key={value}>
          <line className="iz-history-grid" x1={left} x2={right} y1={y(value)} y2={y(value)} />
          <text className="iz-history-axis" x={left - 8} y={y(value)} textAnchor="end" dy="0.35em">{count.format(value)}</text>
        </g>)}
        {paths.map(path => <path key={path.folder} d={path.area} fill={colors[path.folder]} fillOpacity=".28" />)}
        {paths.map(({ folder, solid, estimated, gap, dots }) => <g key={folder} stroke={colors[folder]} fill="none" strokeWidth="1.6">
          <path d={solid} />
          <path d={estimated} strokeDasharray="5 4" />
          <path d={gap} strokeDasharray="2 5" opacity=".45" />
          {dots.map(dot => <circle key={dot.key} cx={dot.x} cy={dot.y} r="2" fill={colors[folder]} stroke="none" />)}
        </g>)}
        {axis.min > 0 && <path className="iz-history-break" d={`M${left - 4} ${bottom + 3} l3 -6 l3 6 l3 -6`} />}
        {ticks.map(({ at, label, offset }) => {
          const px = x(at);
          const anchor = px < left + 33 ? 'start' : px > right - 33 ? 'end' : 'middle';
          return <text className="iz-history-axis" key={at} x={px} y={chartHeight - 15} textAnchor={anchor}>
            {label}{offset && <tspan x={px} dy="1em">{offset}</tspan>}
          </text>;
        })}
        {selection && <rect className="iz-history-brush" x={Math.min(x(selection.start), x(selection.end))}
          y={top} width={Math.abs(x(selection.end) - x(selection.start))} height={bottom - top} />}
        {chosen && inspecting && <g>
          <line className="iz-history-crosshair" x1={x(chosen.capturedAt)} x2={x(chosen.capturedAt)} y1={top} y2={bottom} />
          {selectedStack?.bands.map((band, i) => <circle key={folders[i]} cx={x(chosen.capturedAt)} cy={y(band.top)} r="3.5"
            fill={colors[folders[i]]} className="iz-history-point" />)}
        </g>}
      </g>
    </svg>
    {series.every(({ segments }) => !segments.length) && <p role="status" className="iz-history-note">No plottable observations for the selected folders in this range.</p>}
    {folders.includes('Archive') && visible.some(estimatedArchive) &&
      <p className="iz-history-note">The dashed Archive edge shows reconstructed estimates.</p>}
  </>;
}

export function HistoryPanel() {
  const rpc = useRpc<typeof historyRpc>();
  const [range, setRange] = useState<HistoryRange>('All');
  const [shown, setShown] = useState<readonly Folder[]>(folderNames);
  const [catalog, setCatalog] = useState<{ series?: Series; now: number }>();
  const [catalogError, setCatalogError] = useState(false);
  const [readError, setReadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ samples: Samples; key: string }>();
  const loaded = useRef<typeof result>(undefined);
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
  const { from, to } = historyBounds(range, now, series?.first ?? now);
  const source = series?.id, last = series?.last;
  const key = [source, series?.archiveAsOf, series?.archiveOffset, range, ...(range === '24h' ? [] : [from, to])].join('/');
  useEffect(() => {
    if (!source) return;
    let active = true;
    setReadError(undefined);
    async function read(id: string) {
      const cache = loaded.current;
      const retained = cache?.key === key ? cache.samples.filter(sample => sample.capturedAt >= from && sample.capturedAt < to) : [];
      let cursor = retained.length ? retained[retained.length - 1].capturedAt + 1 : from;
      const samples: Samples = [];
      while (active && cursor < to) {
        const page = await rpc.call('historyRead', { source: id, limit: 1000, from: cursor, to });
        if (!active) return;
        if (id === 'imported') samples.push(...page.samples.map(sample => ({ ...sample, historical: true as const })));
        else samples.push(...page.samples);
        if (!page.truncated) break;
        cursor = page.samples[page.samples.length - 1].capturedAt + 1;
      }
      if (active) {
        loaded.current = { samples: retained.concat(samples), key };
        setResult(loaded.current);
      }
    }
    void read(source).catch(() => { if (active) setReadError(key); });
    return () => { active = false; };
  }, [rpc, source, last, from, to, key, attempt]);

  const error = catalogError || readError === key;
  return <main className="iz-review iz-history">
    <nav aria-label="Inbox Zero"><a href="/plugins/inbox-zero/inbox-zero">Review</a></nav>
    {series && <div className="iz-history-toolbar">
      <div className="iz-history-range" role="group" aria-label="History range">
        {historyRanges.map(value => <button key={value} aria-pressed={range === value} onClick={() => setRange(value)}>{value}</button>)}
      </div>
    </div>}
    {error && <div className="iz-history-status"><p role="alert" className="iz-error">Could not load folder history.</p>
      <button onClick={() => setAttempt(value => value + 1)}>Retry</button></div>}
    {!error && !catalog && <p role="status">Loading folder history…</p>}
    {!error && catalog && !series && <p role="status">No samples yet. BB samples every 15 minutes when Fastmail folder access is available.</p>}
    {!error && series && result?.key !== key && <p role="status">Loading observations…</p>}
    {series && result?.key === key && (result.samples.length ? <FolderGraph key={source + '/' + range}
      samples={result.samples} bounds={{ from, to }} range={range} shown={shown}
      setShown={setShown} />
      : <p role="status">No observations in this range.</p>)}
  </main>;
}
