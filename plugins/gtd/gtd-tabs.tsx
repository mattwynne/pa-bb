import React, { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { actionsIndex, areasIndex, historyIndex, inStepIndex, peopleIndex } from './app-routes.ts';
import type { z } from 'zod';
import type { inStepView, rpcContract } from './contract.ts';
import { PanelLink } from './panel-link.tsx';

const views = [[areasIndex, 'Areas'], [actionsIndex, 'Actions'], [peopleIndex, 'People'], [historyIndex, 'History'],
  [inStepIndex, 'Obsidian']] as const;

/** The Obsidian view, read every minute while the page is visible and again when `revision` changes. */
export function useInStep(enabled = true, revision = 0) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [view, setView] = useState<z.output<typeof inStepView> | 'error'>();
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const load = () => {
      if (!document.hidden) void Promise.resolve().then(() => client.current.call('readInStep', {}))
        .then(value => { if (current) setView(value); }, () => { if (current) setView('error'); });
    };
    load();
    const timer = window.setInterval(load, 60_000);
    document.addEventListener('visibilitychange', load);
    return () => { current = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', load); };
  }, [enabled, revision]);
  return view;
}

/** The view tabs. The Obsidian tab counts what needs a look, nothing when all agree, and `?` when the view cannot be read. */
export function GtdTabs({ active, inStep }: { active: 'areas' | 'actions' | 'people' | 'history' | 'obsidian';
  inStep?: z.output<typeof inStepView> | 'error' | null }) {
  const read = useInStep(inStep === undefined), view = inStep === undefined ? read : inStep;
  const marker = view === 'error' ? ['?', ', state unknown'] : view?.attention ? [view.attention, `, ${view.attention} to check`] : undefined;
  return <nav className="gtd-view-tabs" aria-label="GTD views">
    {views.map(([destination, label]) => <PanelLink key={label} destination={destination}
      aria-current={active === destination.panel ? 'page' : undefined}>{label}
      {destination === inStepIndex && marker && <span className="gtd-tab-count">
        <span aria-hidden="true">{marker[0]}</span><span className="gtd-visually-hidden">{marker[1]}</span>
      </span>}</PanelLink>)}
  </nav>;
}
