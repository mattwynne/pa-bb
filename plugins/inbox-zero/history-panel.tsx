import React, { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { folderNames, historyRpc, samplePeriod, type Counts } from './history-contract.ts';
import { adjacentSamples, chartValue, populationStack } from './history-chart.ts';
import { addDays, historyRanges, rangeStart, type HistoryRange, vancouverDate, vancouverMidnight, vancouverTime } from './vancouver.ts';

type Samples = z.infer<typeof historyRpc.historyRead.output>['samples'];
type Series = z.infer<typeof historyRpc.historySources.output>[number];
const colors: Record<keyof Counts, string> = { Archive: '#b13864', Paperwork: '#c96610', Feed: '#00885f', Inbox: '#327ad4', Screener: '#a663df' };
const formatCount = (label: string, value: number | null) => label + ' ' + (value ?? 'missing');

type Mode = 'stacked' | 'trends';
type Provenance = z.infer<typeof historyRpc.historyRead.output>['archiveProvenance'];
function FolderGraph({ provenance, samples, from, to, mode, setMode }: {
  provenance?: Provenance; samples: Samples; from: number; to: number; mode: Mode; setMode: (mode: Mode) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [shown, setShown] = useState<readonly (keyof Counts)[]>(folderNames);
  const [selected, setSelected] = useState<number>();
  const chosen = samples[Math.min(selected ?? samples.length - 1, samples.length - 1)];
  useEffect(() => {
    const node = canvas.current;
    if (!node) return;
    const draw = () => {
      const width = node.clientWidth, height = node.clientHeight;
      if (width < 100 || height < 50) return;
      const pixel = window.devicePixelRatio || 1;
      node.width = width * pixel; node.height = height * pixel;
      const ctx = node.getContext('2d');
      if (!ctx) return;
      ctx.scale(pixel, pixel);
      const style = getComputedStyle(node);
      const left = 48, right = width - 14, top = 14, bottom = height - 28;
      const stacks = mode === 'stacked' ? samples.map(populationStack) : [];
      const maximum = mode === 'stacked' ? stacks.reduce((max, stack) => Math.max(max, stack.total), 1) :
        samples.reduce((max, row) => shown.reduce((count, name) => Math.max(count, chartValue(row, name) ?? 0), max), 1);
      const rootMax = Math.sqrt(maximum);
      const x = (time: number) => left + (right - left) * (time - from) / (to - from);
      const y = (value: number) => bottom - (bottom - top) * Math.sqrt(value) / rootMax;
      ctx.font = '11px sans-serif';
      ctx.strokeStyle = style.color; ctx.fillStyle = style.color;
      for (let grid = 0; grid <= 4; grid++) {
        const value = Math.round(maximum * (grid / 4) ** 2), py = y(value);
        ctx.globalAlpha = 0.19; ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(right, py); ctx.stroke();
        ctx.globalAlpha = 1; ctx.fillText(String(value), 2, py + 3);
      }
      const label = (at: number) => to - from <= 25 * 3600000 ? vancouverTime(at).slice(-5) : vancouverDate(at);
      ctx.fillText(label(from), left, height - 8);
      ctx.textAlign = 'right'; ctx.fillText(label(to - 1), right, height - 8);
      if (chosen) {
        ctx.globalAlpha = 0.4; ctx.beginPath(); ctx.moveTo(x(chosen.capturedAt), top);
        ctx.lineTo(x(chosen.capturedAt), bottom); ctx.stroke(); ctx.globalAlpha = 1;
      }
      if (mode === 'stacked') {
        const widthAtTime = Math.max(1, Math.min(12, (right-left) * samplePeriod / (to-from) * 0.8));
        // Paint areas only between two fully observed consecutive scheduled samples.
        // Partial observations are separate columns showing their known subtotal.
        let prior: ReturnType<typeof populationStack> | undefined;
        for (const [i, stack] of stacks.entries()) {
          const px = x(stack.capturedAt);
          stack.bands.forEach((band, index) => {
            if (!band) return;
            const previousBand = prior?.bands[index];
            ctx.fillStyle = colors[folderNames[index]];
            if (!samples[i].historical && !samples[i-1]?.historical && prior?.complete && stack.complete && previousBand &&
                adjacentSamples(prior.capturedAt, stack.capturedAt)) {
              const previousX = x(prior.capturedAt);
              ctx.beginPath();
              ctx.moveTo(previousX, y(previousBand.bottom));
              ctx.lineTo(previousX, y(previousBand.top));
              ctx.lineTo(px, y(band.top));
              ctx.lineTo(px, y(band.bottom));
              ctx.closePath(); ctx.fill();
            } else if (band.top > band.bottom) {
              ctx.globalAlpha = stack.complete ? 1 : 0.55;
              if (index === 0 && samples[i].archiveLowerBound !== undefined) ctx.globalAlpha = 0.25;
              ctx.fillRect(px - widthAtTime / 2, y(band.top), widthAtTime, y(band.bottom) - y(band.top));
              ctx.globalAlpha = 1;
              if (index === 0 && samples[i].archiveLowerBound !== undefined) {
                ctx.fillRect(px - widthAtTime / 2, y(band.top), widthAtTime, 2);
              }
            }
          });
          if (!stack.complete) {
            ctx.strokeStyle = style.color; ctx.lineWidth = 1;
            ctx.beginPath(); ctx.moveTo(px - widthAtTime / 2, y(stack.total));
            ctx.lineTo(px + widthAtTime / 2, y(stack.total)); ctx.stroke();
          }
          prior = stack;
        }
      } else {
        for (const name of folderNames) {
          if (!shown.includes(name)) continue;
          ctx.strokeStyle = colors[name]; ctx.fillStyle = colors[name]; ctx.lineWidth = 1.5;
          let prior: { time: number; value: number; historical?: true } | undefined;
          for (const sample of samples) {
            const value = chartValue(sample, name);
            if (value === null) { prior = undefined; continue; }
            const time = sample.capturedAt;
            if (name === 'Archive' && sample.archiveLowerBound !== undefined) {
              const px = x(time), py = y(value);
              ctx.beginPath(); ctx.moveTo(px, py - 2); ctx.lineTo(px - 2, py + 2);
              ctx.lineTo(px + 2, py + 2); ctx.closePath(); ctx.stroke();
              prior = undefined; continue;
            }
            if (!sample.historical && prior && !prior.historical && adjacentSamples(prior.time, time)) {
              ctx.beginPath(); ctx.moveTo(x(prior.time), y(prior.value)); ctx.lineTo(x(time), y(value)); ctx.stroke();
            }
            ctx.beginPath(); ctx.arc(x(time), y(value), 1.7, 0, Math.PI * 2); ctx.fill();
            prior = { time, value, historical: sample.historical };
          }
        }
      }
    };
    draw();
    const resize = new ResizeObserver(draw);
    resize.observe(node);
    return () => resize.disconnect();
  }, [samples, from, to, chosen, mode, shown]);

  return <>
    <label className="iz-history-mode">View<select value={mode} onChange={event => setMode(event.target.value === 'trends' ? 'trends' : 'stacked')}>
      <option value="stacked">Stacked populations</option><option value="trends">Folder trends</option>
    </select></label>
    <p>{mode === 'stacked' ? 'Faded columns show partial totals.' :
      'Dots mark observations. Lines join consecutive live samples.'} Counts use a square-root scale.</p>
    {provenance && samples.some(row => row.archiveLowerBound !== undefined) && <p>{mode === 'stacked'
      ? 'Pale Archive bands with capped tops show historical lower bounds.'
      : 'Open triangles show historical Archive lower bounds.'}</p>}
    <div className="iz-history-legend" aria-label="Folder legend">
      {folderNames.map(name => <label className="iz-check" key={name}>
        {mode === 'trends' && <input type="checkbox" checked={shown.includes(name)} onChange={event => {
          setShown(event.currentTarget.checked ? [...shown, name] : shown.filter(value => value !== name));
        }} />}<span aria-hidden="true" style={{ background: colors[name] }} />{name}
      </label>)}
    </div>
    <canvas ref={canvas} className="iz-history-canvas" aria-label={mode === 'stacked'
      ? 'Stacked folder populations. Use the sample inspector for counts and lower bounds.'
      : 'Individual folder trends. Use the sample inspector for counts and lower bounds.'}
      onClick={event => {
        if (!samples.length) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const at = from + (to - from) * (event.clientX - rect.left - 48) / Math.max(1, rect.width - 62);
        const index = samples.reduce((nearest, row, index) =>
          Math.abs(row.capturedAt - at) < Math.abs(samples[nearest].capturedAt - at) ? index : nearest, 0);
        setSelected(index);
      }} />
    {chosen && <div className="iz-card" aria-live="polite">
      {samples.length > 1 && <label>Inspect sample<input className="iz-history-slider" type="range" min={0} max={samples.length - 1}
        value={Math.min(selected ?? samples.length - 1, samples.length - 1)} aria-valuetext={vancouverTime(chosen.capturedAt)}
        onChange={event => setSelected(Number(event.target.value))} /></label>}
      <p>{vancouverTime(chosen.capturedAt)} Vancouver time</p>
      {mode === 'stacked' && (() => {
        const stack = populationStack(chosen);
        return <p>{chosen.archiveLowerBound !== undefined ? 'Total at least ' : stack.complete ? 'All five folders ' : 'Observed folders only '}{stack.total}</p>;
      })()}
      <ul className="iz-history-values">{folderNames.map(name => <li key={name}>{name === 'Archive' && chosen.archiveLowerBound !== undefined
        ? 'Archive at least ' + chosen.archiveLowerBound + ' (lower bound)' : formatCount(name, chosen.counts[name])}</li>)}</ul>
      {chosen.archiveLowerBound !== undefined && provenance && <p>Based on surviving Archive members as of {vancouverTime(Date.parse(provenance.asOf))} Vancouver time.
        Only IMAP SAVEDATE values later than INTERNALDATE qualify. Earlier departures are unknown.</p>}
    </div>}
  </>;
}

export function HistoryPanel() {
  const rpc = useRpc<typeof historyRpc>();
  const [mode, setMode] = useState<Mode>('stacked');
  const today = vancouverDate(Date.now());
  const [range, setRange] = useState<HistoryRange>('All time');
  const [custom, setCustom] = useState({ from: today, to: today });
  const [series, setSeries] = useState<Series>();
  const [ready, setReady] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  const [readError, setReadError] = useState(false);
  const [result, setResult] = useState<{ provenance?: Provenance; samples: Samples; from: number; to: number; key: string }>();
  const loaded = useRef<typeof result>(undefined);
  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const catalog = await rpc.call('historySources', null);
        if (active) { setSeries(catalog.find(row => row.id !== 'imported') ?? catalog[0]); setReady(true); setCatalogError(false); }
      } catch { if (active) setCatalogError(true); }
    }
    void refresh();
    const timer = window.setInterval(refresh, 60000);
    return () => { active = false; clearInterval(timer); };
  }, [rpc]);

  const from = range === 'Custom' ? custom.from : rangeStart(range, today, series ? vancouverDate(series.first) : today);
  const to = range === 'Custom' ? custom.to : today;
  const valid = from && to && from <= to;
  const source = series?.id, last = series?.last;
  const key = [source, series?.archiveAsOf, from, to].join('/');
  useEffect(() => {
    if (!source || !valid) return;
    let active = true;
    async function read(id: string) {
      const after = vancouverMidnight(from), before = vancouverMidnight(addDays(to, 1));
      const cache = loaded.current;
      const retained = cache?.key === key ? cache.samples : [];
      let cursor = retained.length ? retained[retained.length - 1].capturedAt + 1 : after;
      let provenance = cache?.key === key ? cache.provenance : undefined;
      const samples: Samples = [];
      while (active && cursor < before) {
        const page = await rpc.call('historyRead', { source: id, limit: 1000, from: cursor, to: before });
        if (!active) return;
        provenance = page.archiveProvenance;
        samples.push(...page.samples);
        if (!page.truncated) break;
        cursor = page.samples[page.samples.length - 1].capturedAt + 1;
      }
      if (active) {
        loaded.current = { provenance, samples: retained.concat(samples), from: after, to: before, key };
        setResult(loaded.current); setReadError(false);
      }
    }
    void read(source).catch(() => { if (active) setReadError(true); });
    return () => { active = false; };
  }, [rpc, source, last, from, to, valid, key]);

  return <main className="iz-review">
    <nav aria-label="Inbox Zero"><a href="/plugins/inbox-zero/inbox-zero">Review</a></nav>
    {(catalogError || readError) && <p role="alert" className="iz-error">Could not load folder history. Refresh to try again.</p>}
    {series && <div className="iz-scope">
      <label>Range<select value={range} onChange={event => setRange(event.target.value as HistoryRange)}>
        {historyRanges.map(value => <option key={value}>{value}</option>)}
      </select></label>
      {range === 'Custom' && <>
        <label>From<input required type="date" value={from} onChange={event => setCustom({ ...custom, from: event.target.value })} /></label>
        <label>Through<input required type="date" value={to} onChange={event => setCustom({ ...custom, to: event.target.value })} /></label>
      </>}
    </div>}
    {!valid && <p role="alert">Choose both dates with Through on or after From.</p>}
    {ready && !series && <p>No samples yet. BB samples every 15 minutes when Fastmail folder access is available.</p>}
    {series && valid && result?.key !== key && !readError && <p role="status">Loading observations…</p>}
    {valid && result?.key === key && (result.samples.length ? <>
      <p>{result.samples.length.toLocaleString()} observations · {from} through {to} · Vancouver time</p>
      <FolderGraph provenance={result.provenance} key={key} mode={mode} setMode={setMode} samples={result.samples} from={result.from} to={result.to} />
    </> : <p role="status">No observations in this range.</p>)}
  </main>;
}
