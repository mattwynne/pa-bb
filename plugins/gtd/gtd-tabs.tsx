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

export function GtdTabs({ active, attention }: { active: 'areas' | 'actions' | 'people' | 'history' | 'obsidian'; attention?: number }) {
  const read = useInStep(attention === undefined);
  // Nothing when all agree or the view cannot be read.
  const count = attention ?? (typeof read === 'object' ? read.attention : 0);
  return <nav className="gtd-view-tabs" aria-label="GTD views">
    {views.map(([destination, label]) => <PanelLink key={label} destination={destination}
      aria-current={active === destination.panel ? 'page' : undefined}>{label}
      {destination === inStepIndex && count > 0 && <span className="gtd-tab-count">
        <span aria-hidden="true">{count}</span><span className="gtd-visually-hidden">, {count} to check</span>
      </span>}</PanelLink>)}
  </nav>;
}
