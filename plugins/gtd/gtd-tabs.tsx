import React, { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { actionsIndex, areasIndex, historyIndex, inStepIndex, peopleIndex } from './app-routes.ts';
import type { rpcContract } from './contract.ts';
import { PanelLink } from './panel-link.tsx';

const views = [[areasIndex, 'Areas'], [actionsIndex, 'Actions'], [peopleIndex, 'People'], [historyIndex, 'History'],
  [inStepIndex, 'Obsidian']] as const;

/** How many things in the Obsidian view need a look, read every minute; nothing when all agree or it cannot be read. */
function useAttention(enabled: boolean) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [attention, setAttention] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const load = () => {
      if (document.hidden) return;
      void Promise.resolve().then(() => client.current.call('readInStep', {}))
        .then(view => { if (current) setAttention(view.attention); }).catch(() => undefined);
    };
    load();
    const timer = window.setInterval(load, 60_000);
    document.addEventListener('visibilitychange', load);
    return () => { current = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', load); };
  }, [enabled]);
  return attention;
}

export function GtdTabs({ active, attention }: { active: 'areas' | 'actions' | 'people' | 'history' | 'obsidian'; attention?: number }) {
  const read = useAttention(attention === undefined);
  const count = attention ?? read;
  return <nav className="gtd-view-tabs" aria-label="GTD views">
    {views.map(([destination, label]) => <PanelLink key={label} destination={destination}
      aria-current={active === destination.panel ? 'page' : undefined}>{label}
      {destination === inStepIndex && count > 0 && <span className="gtd-tab-count">
        <span aria-hidden="true">{count}</span><span className="gtd-visually-hidden">, {count} to check</span>
      </span>}</PanelLink>)}
  </nav>;
}
