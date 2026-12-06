import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { flowDataset, flowDay, flowRange, flowRpc, flowStatuses, type FlowDataset, type FlowResponse } from './flow-contract.ts';
import { GtdTabs } from './gtd-tabs.tsx';
import type { Area } from './core/model.ts';
import './flow.css';

const labels = {
  todo: 'To do', in_progress: 'In progress', active: 'Active', deferred: 'Deferred', someday: 'Someday', done: 'Done',
};
type Status = keyof typeof labels;
type Sample = FlowResponse['samples'][number];
const value = (counts: Partial<Record<Status, number>>, status: Status) => counts[status] ?? 0;
const total = ({ counts }: Sample) => Object.values(counts).reduce((sum, count) => sum + count, 0);
const number = new Intl.NumberFormat();
const dateOptions = { timeZone: 'Etc/GMT+7' } as const;
const shortDate = new Intl.DateTimeFormat(undefined, { ...dateOptions, month: 'short', day: 'numeric' });
const timestamp = new Intl.DateTimeFormat(undefined, { ...dateOptions, dateStyle: 'medium', timeStyle: 'short' });

function StackedFlow({ dataset, samples, asOf }: { dataset: FlowDataset; samples: Sample[]; asOf: number }) {
  const statuses = flowStatuses[dataset];
  const first = samples[0];
  const latest = samples[samples.length - 1];
  const maximum = Math.max(1, ...samples.map(total));
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, maximum / 4)));
  const step = magnitude * ([1, 2, 5, 10].find(n => n * magnitude * 4 >= maximum) ?? 10);
  const ceiling = step * Math.ceil(maximum / step);
  const start = flowDay(first.capturedAt);
  const end = Math.max(flowDay(latest.capturedAt), flowDay(asOf));
  const x = (sample: Sample) => end === start ? 500 : 12 + 976 * (flowDay(sample.capturedAt) - start) / (end - start);
  const y = (count: number) => 240 * (1 - count / ceiling);
  const segments: Sample[][] = [];
  for (const sample of samples) {
    const segment = segments.at(-1);
    if (segment && flowDay(sample.capturedAt) === flowDay(segment.at(-1)!.capturedAt) + 1) segment.push(sample);
    else segments.push([sample]);
  }
  const ticks = Array.from({ length: ceiling / step + 1 }, (_, i) => ceiling - i * step);
  return <>
    <p className="gtd-flow-caption">Latest verified observation · {timestamp.format(latest.capturedAt)} Vancouver time</p>
    <dl className="gtd-flow-legend">
      {statuses.map(status => <div key={status} data-flow-status={status}>
        <dt><span aria-hidden="true" />{labels[status]}</dt>
        <dd>{number.format(value(latest.counts, status))}</dd>
      </div>)}
    </dl>
    <figure className="gtd-flow-figure">
      <div className="gtd-flow-plot" role="img" aria-label={`Stacked ${dataset} history. Daily counts by status are available below.`}>
        <div className="gtd-flow-axis" aria-hidden="true">{ticks.map(tick => <span key={tick}>{number.format(tick)}</span>)}</div>
        <svg viewBox="0 0 1000 240" preserveAspectRatio="none" aria-hidden="true">
          {ticks.map(tick => <line key={tick} x1={0} x2={1000} y1={y(tick)} y2={y(tick)} className="gtd-flow-grid" />)}
          {segments.map(segment => statuses.map((status, index) => {
            if (segment.every(sample => value(sample.counts, status) === 0)) return null;
            const points = segment.map(sample => {
              const floor = statuses.slice(0, index).reduce((sum, previous) => sum + value(sample.counts, previous), 0);
              return { x: x(sample), top: y(floor + value(sample.counts, status)), bottom: y(floor) };
            });
            const key = `${segment[0].capturedAt}-${status}`;
            if (points.length === 1) {
              const [point] = points;
              return <rect key={key} data-flow-status={status} x={point.x - 7} y={point.top}
                width={14} height={point.bottom - point.top} className="gtd-flow-band" />;
            }
            const polygon = [...points.map(p => `${p.x},${p.top}`), ...points.reverse().map(p => `${p.x},${p.bottom}`)].join(' ');
            return <polygon key={key} data-flow-status={status} points={polygon} className="gtd-flow-band" />;
          }))}
          {samples.filter(sample => total(sample) === 0).map(sample =>
            <line key={sample.capturedAt} x1={x(sample) - 5} x2={x(sample) + 5} y1={239} y2={239} className="gtd-flow-zero" />)}
        </svg>
        <div className="gtd-flow-dates" data-single-day={end === start} aria-hidden="true">
          <span>{shortDate.format(first.capturedAt)}</span>
          {end > start && <span>{shortDate.format(asOf)}</span>}
        </div>
      </div>
      <figcaption className="gtd-flow-caption">Each band shows the population in one status. Gaps mark days without a verified count for this selection.</figcaption>
    </figure>
    <details className="gtd-flow-counts">
      <summary>Exact counts by observation</summary>
      <table>
        <caption>Vancouver time · newest first</caption>
        <thead><tr><th scope="col">Observation</th>{statuses.map(status => <th key={status} scope="col">{labels[status]}</th>)}</tr></thead>
        <tbody>{[...samples].reverse().map(sample => <tr key={sample.capturedAt}>
          <th scope="row"><time dateTime={new Date(sample.capturedAt).toISOString()}>{timestamp.format(sample.capturedAt)}</time></th>
          {statuses.map(status => <td key={status}>{number.format(value(sample.counts, status))}</td>)}
        </tr>)}</tbody>
      </table>
    </details>
  </>;
}

export function FlowPanel() {
  const heading = useRef<HTMLHeadingElement>(null);
  const filterId = useId();
  const rpc = useRpc<typeof flowRpc>();
  const client = useRef(rpc);
  client.current = rpc;
  const [dataset, setDataset] = useState<FlowDataset>('actions');
  const [areaId, setAreaId] = useState('');
  const [days, setDays] = useState<z.infer<typeof flowRange>>(30);
  const [revision, setRevision] = useState(0);
  const [catalog, setCatalog] = useState<{ areas: Area[]; scope: string | null; error?: boolean }>();
  const requestKey = JSON.stringify([dataset, areaId, days, revision]);
  const [result, setResult] = useState<{ key: string; data?: FlowResponse }>();
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    let current = true;
    let pending = false;
    const load = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const areas: Area[] = [];
        let offset: number | null = 0;
        let scope: string | null = null;
        do {
          const page: z.output<typeof flowRpc.listFlowAreas.output> = await client.current.call('listFlowAreas',
            { offset, ...(scope ? { scope } : {}) });
          if (!current) return;
          areas.push(...page.areas);
          offset = page.nextOffset;
          scope = page.scope;
        } while (offset !== null);
        if (current) setCatalog({ areas, scope });
      } catch {
        if (current) setCatalog({ areas: [], scope: null, error: true });
      } finally { pending = false; }
    };
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    document.addEventListener('visibilitychange', load);
    return () => { current = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', load); };
  }, [revision]);

  useEffect(() => {
    let current = true;
    let pending = false;
    const load = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const data = await client.current.call('readFlow', { dataset, days, ...(areaId ? { areaId } : {}) });
        if (current) setResult({ key: requestKey, data });
      } catch {
        if (current) setResult({ key: requestKey });
      } finally { pending = false; }
    };
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    document.addEventListener('visibilitychange', load);
    return () => { current = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', load); };
  }, [requestKey, dataset, days, areaId]);

  const reply = result?.key === requestKey ? result : undefined;
  const data = reply?.data;
  const loadedScope = result?.data?.scope;
  const scopeMismatch = !!loadedScope && !!catalog?.scope && catalog.scope !== loadedScope;
  const areas = scopeMismatch ? [] : catalog?.areas ?? [];
  useEffect(() => { if (scopeMismatch) setAreaId(''); }, [scopeMismatch]);
  const samples = data?.samples ?? [];
  const noun = dataset === 'actions' ? 'actions' : 'projects';
  const unavailable = reply && (!data || data.state === 'unavailable');
  return <section className="gtd-nav" aria-label="GTD history">
    <div className="gtd-content">
      <header className="gtd-page-header">
        <GtdTabs active="history" />
        <div className="gtd-page-heading">
          <h1 ref={heading} tabIndex={-1}>Cumulative flow</h1>
          <button type="button" onClick={() => setRevision(value => value + 1)}>Refresh</button>
        </div>
      </header>
      <div className="gtd-flow-filters">
        <div><label htmlFor={`${filterId}-dataset`}>Show</label><select id={`${filterId}-dataset`} value={dataset}
          onChange={event => setDataset(flowDataset.parse(event.target.value))}>
          <option value="actions">Actions</option><option value="projects">Projects</option>
        </select></div>
        <div><label htmlFor={`${filterId}-area`}>Area</label><select id={`${filterId}-area`} value={areaId}
          onChange={event => setAreaId(event.target.value)}>
          <option value="">All Areas</option>
          {areaId && !areas.some(area => area.id === areaId) && <option value={areaId}>Selected Area</option>}
          {areas.map(area => <option key={area.id} value={area.id}>{area.title}</option>)}
        </select></div>
        <div><label htmlFor={`${filterId}-days`}>Time range</label><select id={`${filterId}-days`} value={days}
          onChange={event => setDays(flowRange.parse(Number(event.target.value)))}>
          <option value={30}>Last 30 days</option><option value={90}>Last 90 days</option><option value={365}>Last 365 days</option>
        </select></div>
      </div>
      {catalog?.error && <p role="status" className="gtd-flow-state">Could not load Area filters. Refresh to try again.</p>}
      {!reply && <p role="status" className="gtd-flow-state">Loading history…</p>}
      {data?.state === 'unconfigured' && <p role="status" className="gtd-flow-state">Choose an Obsidian vault in GTD settings to start collecting history.</p>}
      {unavailable && <p role="status" className="gtd-flow-state">{data?.lastAttemptAt
        ? `The latest collection could not verify counts for ${noun}. Check the configured GTD folders and Obsidian access.`
        : 'History is unavailable. Refresh to try again.'}</p>}
      {data?.state === 'awaiting' && <p role="status" className="gtd-flow-state">Waiting for the first verified observation. GTD checks at startup and hourly.</p>}
      {data?.state === 'observed' && samples.length === 0 && <p role="status" className="gtd-flow-state">No verified observations for this Area and time range.</p>}
      {data && samples.length > 0 && <>
        {samples.length === 1 && <p role="status" className="gtd-flow-state">One verified observation in this range. A trend appears when more days are recorded.</p>}
        {samples.every(sample => total(sample) === 0) && <p role="status" className="gtd-flow-state">Zero {noun} in the verified observations for this selection.</p>}
        <StackedFlow dataset={dataset} samples={samples} asOf={data.asOf} />
      </>}
    </div>
  </section>;
}
