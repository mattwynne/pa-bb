import React, { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { folderNames, historyRpc, importLimit, samplePeriod, type Counts } from './history-contract.ts';
import { adjacentSamples, populationStack } from './history-chart.ts';
import { addDays, vancouverDate, vancouverMidnight, vancouverTime } from './vancouver.ts';

type Samples = z.infer<typeof historyRpc.historyRead.output>['samples'];
type Sources = z.infer<typeof historyRpc.historySources.output>;
const colors = ['#a663df', '#327ad4', '#00885f', '#c96610', '#b13864'];
const formatCount = (label: string, value: number | null) => label + ' ' + (value ?? 'missing');

function FolderGraph({ samples, from, to, imported }: { samples: Samples; from: number; to: number; imported: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [mode, setMode] = useState<'stacked' | 'trends'>('stacked');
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
        samples.reduce((max, row) => shown.reduce((count, name) => Math.max(count, row.counts[name] ?? 0), max), 1);
      const step = Math.max(1, Math.ceil(maximum / 4));
      const x = (time: number) => left + (right - left) * (time - from) / (to - from);
      const y = (value: number) => bottom - (bottom - top) * value / (step * 4);
      ctx.font = '11px sans-serif';
      ctx.strokeStyle = style.color; ctx.fillStyle = style.color;
      for (let grid = 0; grid <= 4; grid++) {
        const value = grid * step, py = y(value);
        ctx.globalAlpha = 0.19; ctx.beginPath(); ctx.moveTo(left, py); ctx.lineTo(right, py); ctx.stroke();
        ctx.globalAlpha = 1; ctx.fillText(String(value), 2, py + 3);
      }
      ctx.fillText(vancouverDate(from), left, height - 8);
      ctx.textAlign = 'right'; ctx.fillText(vancouverDate(to - 1), right, height - 8);
      if (chosen) {
        ctx.globalAlpha = 0.4; ctx.beginPath(); ctx.moveTo(x(chosen.capturedAt), top);
        ctx.lineTo(x(chosen.capturedAt), bottom); ctx.stroke(); ctx.globalAlpha = 1;
      }
      if (mode === 'stacked') {
        const widthAtTime = imported ? Math.min(14, Math.max(2, (right-left) / (stacks.length * 1.5))) :
          Math.max(1, Math.min(12, (right-left) * samplePeriod / (to-from) * 0.8));
        // Paint areas only between two fully observed consecutive scheduled samples.
        // Partial observations are separate columns showing their known subtotal.
        let prior: ReturnType<typeof populationStack> | undefined;
        for (const stack of stacks) {
          const px = x(stack.capturedAt);
          stack.bands.forEach((band, index) => {
            if (!band) return;
            const previousBand = prior?.bands[index];
            ctx.fillStyle = colors[index];
            if (!imported && prior?.complete && stack.complete && previousBand &&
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
              ctx.fillRect(px - widthAtTime / 2, y(band.top), widthAtTime, y(band.bottom) - y(band.top));
              ctx.globalAlpha = 1;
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
        for (const [index, name] of folderNames.entries()) {
          if (!shown.includes(name)) continue;
          ctx.strokeStyle = colors[index]; ctx.fillStyle = colors[index]; ctx.lineWidth = 1.5;
          let prior: { time: number; value: number } | undefined;
          for (const sample of samples) {
            const value = sample.counts[name];
            if (value === null) { prior = undefined; continue; }
            const time = sample.capturedAt;
            if (!imported && prior && adjacentSamples(prior.time, time)) {
              ctx.beginPath(); ctx.moveTo(x(prior.time), y(prior.value)); ctx.lineTo(x(time), y(value)); ctx.stroke();
            }
            ctx.beginPath(); ctx.arc(x(time), y(value), imported ? 2.4 : 1.7, 0, Math.PI * 2); ctx.fill();
            prior = { time, value };
          }
        }
      }
    };
    draw();
    const resize = new ResizeObserver(draw);
    resize.observe(node);
    return () => resize.disconnect();
  }, [samples, from, to, imported, chosen, mode, shown]);

  return <>
    <label className="iz-history-mode">View<select value={mode} onChange={event => setMode(event.target.value === 'trends' ? 'trends' : 'stacked')}>
      <option value="stacked">Stacked populations</option><option value="trends">Folder trends</option>
    </select></label>
    <p>{mode === 'stacked' ? (imported ? 'Each column is an imported observation. Faded columns show only the folders recorded for that observation.'
      : 'The five layers show folder populations. Gaps interrupt the stack. Faded columns show only the folders with observed counts.')
      : (imported ? 'Dots show the observations in the imported file.' : 'Lines join consecutive 15-minute samples for each folder.')}</p>
    <div className="iz-history-legend" aria-label="Folder legend">
      {folderNames.map((name, index) => <label className="iz-check" key={name}>
        {mode === 'trends' && <input type="checkbox" checked={shown.includes(name)} onChange={event => {
          setShown(event.currentTarget.checked ? [...shown, name] : shown.filter(value => value !== name));
        }} />}<span aria-hidden="true" style={{ background: colors[index] }} />{name}
      </label>)}
    </div>
    <canvas ref={canvas} className="iz-history-canvas" aria-label={mode === 'stacked'
      ? 'Stacked folder populations. Use the sample inspector for exact values.'
      : 'Individual folder trends. Use the sample inspector for exact values.'}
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
        return <p>{stack.complete ? 'All five folders ' : 'Observed folders only '}{stack.total}</p>;
      })()}
      <ul className="iz-history-values">{folderNames.map(name => <li key={name}>{formatCount(name, chosen.counts[name])}</li>)}</ul>
    </div>}
  </>;
}

export function HistoryPanel() {
  const rpc = useRpc<typeof historyRpc>();
  const today = vancouverDate(Date.now());
  const [from, setFrom] = useState(addDays(today, -6));
  const [to, setTo] = useState(today);
  const [source, setSource] = useState('');
  const [sources, setSources] = useState<Sources>([]);
  const [result, setResult] = useState<{ samples: Samples; truncated: boolean; from: number; to: number; id: string }>();
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [file, setFile] = useState<File>();

  async function loadSources(initial: boolean) {
    const catalog = await rpc.call('historySources', null);
    setSources(catalog);
    if (initial && catalog[0]) {
      const last = vancouverDate(catalog[0].last);
      const first = addDays(last, -6);
      setSource(catalog[0].id); setFrom(first); setTo(last);
      await load(catalog[0].id, first, last);
    }
  }
  async function load(id: string, start: string, end: string) {
    const after = vancouverMidnight(start), before = vancouverMidnight(addDays(end, 1));
    if (before <= after) throw new Error('Choose an end date on or after the start date.');
    const result = await rpc.call('historyRead', { source: id, from: after, to: before });
    setResult({ ...result, from: after, to: before, id });
  }
  useEffect(() => { void loadSources(true).catch(() => setError('Could not load folder history.')).finally(() => setBusy(false)); }, [rpc]);

  return <main className="iz-review" aria-busy={busy}>
    <nav aria-label="Inbox Zero"><a href="/plugins/inbox-zero/inbox-zero">Review</a> · <a href="/plugins/inbox-zero/subscriptions">Subscriptions</a></nav>
    {error && <p role="alert" className="iz-error">{error}</p>}
    {message && <p role="status">{message}</p>}
    {sources.length > 0 ? <form className="iz-scope" onSubmit={event => {
      event.preventDefault(); setError(''); setBusy(true);
      void load(source, from, to).catch(() => setError('Could not load that range. Check the dates and try again.')).finally(() => setBusy(false));
    }}>
      <label>Series<select value={source} onChange={event => {
        const series = sources.find(option => option.id === event.target.value);
        if (!series) return;
        const date = vancouverDate(series.last);
        setSource(series.id); setFrom(addDays(date, -6)); setTo(date); setResult(undefined);
      }}>
        {sources.map(series => <option key={series.id} value={series.id}>{series.id === 'imported' ? 'Imported history' : 'Fastmail account ' + series.id.slice(9)}</option>)}
      </select></label>
      <label>From<input required type="date" value={from} onChange={event => setFrom(event.target.value)} /></label>
      <label>Through<input required type="date" value={to} onChange={event => setTo(event.target.value)} /></label>
      <button className="iz-primary" disabled={busy || !source}>Show</button>
    </form> : !busy && <p>No samples yet. BB samples every 15 minutes when Fastmail folder access is available.</p>}
    {result && (result.samples.length ? <>
      <FolderGraph key={result.id + result.from + result.to} samples={result.samples} from={result.from} to={result.to} imported={result.id === 'imported'} />
      {result.truncated && <p role="status">Showing the earliest 10,000 observations. Choose a shorter date range for full coverage.</p>}
    </> : <p role="status">No observations in this range.</p>)}
    <details className="iz-card">
      <summary>Import folder history</summary>
      <form onSubmit={event => {
        event.preventDefault();
        if (!file) return;
        setBusy(true); setError(''); setMessage('');
        void (async () => {
          const added = await rpc.call('historyImport', { ndjson: await file.text() });
          setFile(undefined);
          setMessage('Imported ' + added.added + ' observations. ' + added.existing + ' were already saved.');
          if (!source) await loadSources(true); else await loadSources(false);
        })().catch((error: unknown) => setError(error instanceof Error ? error.message : 'Could not import this file.')).finally(() => setBusy(false));
      }}>
        <p>Use the newline-delimited export with date, totals and mailbox counts. Import preserves gaps and original timestamps.</p>
        <label>History file<input type="file" accept=".ndjson,.jsonl,application/x-ndjson" onChange={event => {
          const selected = event.target.files?.[0];
          if (selected && selected.size > importLimit) { setError('Select a history file no larger than 2 MiB.'); setFile(undefined); return; }
          setError(''); setFile(selected);
        }} /></label>
        <button type="submit" disabled={!file || busy}>Import</button>
      </form>
    </details>
  </main>;
}
