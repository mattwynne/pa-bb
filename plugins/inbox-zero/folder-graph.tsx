import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { z } from 'zod';
import { folderNames, historyRpc } from './history-contract.ts';
import { exactVancouver } from './flow-range.ts';
import { brushBounds, chartValue, exactSample, nearestSample, plotHistory, previousFolderComparison, trashLowerBound, type Folder, type HistoryBounds } from './history-chart.ts';
import { addDays, type HistoryRange, vancouverDate, vancouverMidnight, vancouverRepeatedOffset, vancouverTime } from './vancouver.ts';

export type FolderSamples = z.infer<typeof historyRpc.historyRead.output>['samples'];
type Bounds = HistoryBounds;
const legendOrder = ['Inbox', 'Feed', 'Paperwork', 'Screener', 'Archive', 'Trash'] as const satisfies readonly Folder[];
const color = (folder: Folder) => 'var(--iz-series-' + folder.toLowerCase() + ')';
const count = new Intl.NumberFormat('en-CA');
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
    const lastDate = vancouverDate(to - 1);
    for (let date = vancouverDate(from); !date.startsWith('+') && date <= lastDate; date = addDays(date, step)) {
      const at = vancouverMidnight(date);
      if (at >= from) ticks.push({ at, label: monthDay.format(Date.parse(date + 'T00:00:00Z')) });
    }
  } else {
    const start = new Date(vancouverDate(from).slice(0, 7) + '-01T00:00:00Z');
    const step = [1, 2, 3, 4, 6, 12, 24, 48, 96].find(months => months * 30.44 * day >= target)
      ?? Math.ceil(target / (365 * day)) * 12;
    const lastMonth = vancouverDate(to - 1).slice(0, 7);
    for (let month = start.toISOString().slice(0, 7); /^\d{4}-\d{2}$/.test(month) && month <= lastMonth;
      start.setUTCMonth(start.getUTCMonth() + step), month = start.toISOString().slice(0, 7)) {
      const at = vancouverMidnight(month + '-01');
      if (at >= from) ticks.push({ at, label: monthYear.format(start) });
    }
  }
  return ticks;
}

function makePaths(stacks: ReturnType<typeof plotHistory>['stacks'], folders: readonly Folder[],
  x: (at: number) => number, y: (value: number) => number) {
  return folders.flatMap((folder, index) => {
    const segments: { folder: Folder; key: string; line: string; area: string; lowerLine: string; lowerBound: boolean }[] = [];
    let upper: string[] = [], lower: string[] = [];
    let lowerBound = false;
    function close() {
      if (!upper.length) return;
      const line = 'M' + upper.join('L') + (upper.length === 1 ? 'h1' : '');
      const bottomEdge = lower.reverse().join('L');
      segments.push({ folder, key: folder + '-' + segments.length, line, area: line + 'L' + bottomEdge + 'Z',
        lowerLine: 'M' + bottomEdge, lowerBound });
      upper = [];
      lower = [];
    }
    for (const { sample, bands } of stacks) {
      const band = bands[index];
      if (!band) { close(); continue; }
      const reconstructed = folder === 'Trash' && trashLowerBound(sample) !== undefined;
      if (reconstructed !== lowerBound) close();
      lowerBound = reconstructed;
      const at = x(sample.capturedAt).toFixed(2) + ',';
      upper.push(at + y(band.top).toFixed(2));
      lower.push(at + y(band.bottom).toFixed(2));
    }
    close();
    return segments;
  });
}

export function FolderGraph({ samples, range, bounds, prior, shown, setShown, select }: {
  samples: FolderSamples; range: HistoryRange | 'Custom'; bounds: Bounds; prior?: Bounds;
  shown: readonly Folder[]; setShown: (folders: readonly Folder[]) => void; select: (bounds: Bounds) => void;
}) {
  const node = useRef<SVGSVGElement>(null);
  const legendId = useId();
  const [width, setWidth] = useState(640);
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

  const { from, to } = bounds;
  const daily = range === '1Y' || range === '2Y' || range === 'All' || (range === 'Custom' && to - from >= 90 * day);
  const visible = useMemo(() => samples.filter(sample => sample.capturedAt >= from && sample.capturedAt < to), [samples, from, to]);
  const { axis, observations, points, stacks, folders, archiveAvailable, trashAvailable } = useMemo(() => plotHistory(visible, shown, daily), [visible, shown, daily]);
  const compare = useMemo(() => previousFolderComparison(samples, prior), [samples, prior]);
  const left = Math.max(42, count.format(axis.max).length * 7 + 12);
  const right = Math.max(left + 1, width - 14);
  const { paths, x, y, ticks } = useMemo(() => {
    const x = (at: number) => left + (right - left) * (at - from) / (to - from);
    const y = (value: number) => bottom - (bottom - top) * (Math.max(value, axis.min) - axis.min) / (axis.max - axis.min);
    return { x, y, paths: makePaths(stacks, folders, x, y), ticks: timeTicks({ from, to }, Math.max(2, Math.floor((right - left) / 92))) };
  }, [axis, stacks, folders, from, to, left, right]);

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
  const selectedStack = inspecting ? stacks[index] : undefined;
  const selection = brush ?? (keyboardStart !== undefined && isPinned ? { start: keyboardStart, end: chosen.capturedAt } : undefined);
  const local = chosen && vancouverTime(chosen.capturedAt);
  const offset = chosen && vancouverRepeatedOffset(chosen.capturedAt, local);
  const estimated = chosen?.counts.Archive === null && chosen.archiveEstimate !== undefined && folders.includes('Archive');
  const trash = chosen && trashLowerBound(chosen);
  const trashStatus = trash && folders.includes('Trash') ? ' · Trash lower bound · survivors verified ' + exactVancouver(trash.asOf) : '';
  const status = local ? (isPinned ? 'Pinned' : inspecting ? 'Showing' : 'Latest') + ' · ' + local + ' Vancouver'
    + (offset ? ' (' + offset + ')' : '') + (estimated ? ' · Archive estimated' : '') + trashStatus : '';
  const readings = legendOrder.map(folder => {
    const value = chosen ? chartValue(chosen, folder) : null;
    const comparison = chosen && compare(chosen, folder);
    const delta = comparison?.delta ?? 0;
    const amount = count.format(Math.abs(delta));
    const date = comparison && monthDay.format(Date.parse(vancouverDate(comparison.capturedAt) + 'T00:00:00Z'));
    const lowerBound = folder === 'Trash' && trash !== undefined;
    const priorReading = lowerBound ? 'lower bound' : comparison?.archiveEstimated ? 'estimate' : 'snapshot';
    const description = comparison ? (delta === 0 ? 'No change' : (delta > 0 ? 'Up ' : 'Down ') + amount)
      + ' vs ' + (priorReading === 'snapshot' ? '' : 'the ' + priorReading + ' on ') + date + ' in the previous period'
      : prior ? 'Prior-period comparison unavailable' : '';
    const tone = delta === 0 || folder === 'Trash' ? 'neutral' : (folder === 'Archive' ? delta > 0 : delta < 0) ? 'good' : 'bad';
    return { folder, value, comparison, delta, amount, date, description, tone, lowerBound, priorReading };
  });

  function toggle(folder: Folder) {
    setShown(folderNames.filter(name => {
      if (name === folder) return !folders.includes(name);
      if ((name === 'Archive' && !archiveAvailable) || (name === 'Trash' && !trashAvailable)) return shown.includes(name);
      return folders.includes(name);
    }));
  }

  function clearSelection() {
    setPinned(undefined);
    setHover(undefined);
    setKeyboardStart(undefined);
  }

  function zoomBetween(start: number, end: number) {
    const next = brushBounds(observations, bounds, start, end);
    if (!next) return;
    clearSelection();
    select(next);
  }

  function pointerPosition(event: React.PointerEvent<SVGSVGElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const pixel = (event.clientX - rect.left) * width / rect.width;
    const at = from + (to - from) * Math.max(0, Math.min(1, (pixel - left) / (right - left)));
    return { at, pixel, inside: pixel >= left && pixel <= right && event.clientY - rect.top >= top - 2 && event.clientY - rect.top <= bottom + 4 };
  }

  return <>
    <div className="iz-history-legend" role="group" aria-label="Folders">
      {readings.map(({ folder, value, comparison, delta, amount, date, description, tone, lowerBound, priorReading }) => {
        const enabled = folders.includes(folder);
        const unavailable = (folder === 'Archive' && !archiveAvailable) || (folder === 'Trash' && !trashAvailable);
        const locked = unavailable || (enabled && folders.length === 1);
        const valueId = legendId + '-' + folder;
        const detailId = valueId + '-prior';
        return <button className="iz-history-legend-entry" data-folder={folder} key={folder}
          type="button" aria-pressed={enabled} aria-disabled={locked || undefined} aria-label={folder}
          aria-describedby={comparison ? valueId + ' ' + detailId : valueId} onClick={() => { if (!locked) toggle(folder); }}>
          <span className="iz-history-folder"><span aria-hidden="true" style={{ backgroundColor: color(folder) }} />{folder}</span>
          <span id={valueId} className="iz-history-legend-value">
            <strong>{value === null ? <>
              <span aria-hidden="true">—</span><span className="iz-history-sr">Count unavailable</span>
            </> : count.format(value)}</strong>
            {lowerBound && <span className="iz-history-delta">Lower bound</span>}
            {prior && <span className="iz-history-delta" data-tone={tone}>
              <span aria-hidden="true">{comparison ? <>
                {delta > 0 ? '↑ ' : delta < 0 ? '↓ ' : ''}{amount} vs {priorReading === 'snapshot' ? '' : priorReading + ' '}
                <span className="iz-history-prior-date">{date}</span>
              </> : '— vs prior'}</span>
              <span className="iz-history-sr">{description}</span>
            </span>}
          </span>
          {comparison && <span id={detailId} className="iz-history-prior-detail">
            Prior {priorReading} · {exactVancouver(comparison.capturedAt)} · {count.format(comparison.count)} messages
          </span>}
        </button>;
      })}
    </div>
    <svg className="iz-history-chart" ref={node} viewBox={`0 0 ${width} ${chartHeight}`} tabIndex={0}
      data-no-sidebar-swipe data-no-secondary-panel-swipe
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
        if (event.key === 'Escape' && (isPinned || brush || keyboardStart !== undefined)) {
          event.preventDefault();
          event.stopPropagation();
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
        {paths.map(({ folder, key, area, lowerBound }) => <path className="iz-history-band" key={key} d={area}
          data-provenance={lowerBound ? 'lower-bound' : undefined} fill={color(folder)} fillOpacity={folder === 'Inbox' ? .28 : lowerBound ? .08 : .15} />)}
        {paths.map(({ folder, key, line, lowerLine, lowerBound }) => <g key={key} stroke={color(folder)} fill="none">
          <path d={line} strokeWidth={folder === 'Inbox' ? 1.8 : 1}
            strokeDasharray={lowerBound ? '3 2' : undefined} opacity={folder === 'Inbox' ? 1 : .7} />
          {folder === 'Inbox' && <path d={lowerLine} strokeWidth="1" opacity=".7" />}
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
          {selectedStack?.bands.map((band, i) => band && <circle key={folders[i]} cx={x(chosen.capturedAt)} cy={y(band.top)}
            r={folders[i] === 'Inbox' ? 3.5 : 2.7} fill={color(folders[i])} className="iz-history-point" />)}
        </g>}
      </g>
    </svg>
    {status && <div className="iz-history-status">
      <div className="iz-history-reading">
        <p className="iz-history-time">{status}</p>
        {isPinned && <button className="iz-history-reset" onClick={() => { clearSelection(); node.current?.focus(); }}>Unpin</button>}
      </div>
      {axis.min > 0 && <p className="iz-history-note">Axis starts at {count.format(axis.min)} messages</p>}
    </div>}
    <span className="iz-history-sr" role="status">
      {isPinned && status + readings.filter(({ folder }) => folders.includes(folder)).map(({ folder, value, description }) =>
        ', ' + folder + ' ' + (value === null ? 'unavailable' : count.format(value)) + (description ? ', ' + description : '')
      ).join('')}
    </span>
    {!points.length && <p role="status" className="iz-history-note">No plottable observations for the selected folders in this range.</p>}
  </>;
}
