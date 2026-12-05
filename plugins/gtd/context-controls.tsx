import React, { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { rpcContract } from './contract.ts';
import { ContextPill } from './action-text.tsx';

type Catalog = z.output<typeof rpcContract.listContexts.output>;

export function useContexts(enabled = true, inventoryRevision = 0) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [state, setState] = useState<{ catalog?: Catalog; error?: boolean }>({});
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setState({});
    void client.current.call('listContexts', null).then(
      catalog => { if (current) setState({ catalog }); },
      () => { if (current) setState({ error: true }); },
    );
    return () => { current = false; };
  }, [enabled, inventoryRevision, revision]);
  return { ...state, retry: () => setRevision(value => value + 1) };
}

export function ContextPicker({ source, selected, onChange, disabled, contexts }: {
  source: string; selected: string[]; onChange: (names: string[]) => void; disabled: boolean; contexts: ReturnType<typeof useContexts>;
}) {
  const { catalog, error, retry } = contexts;
  const known = catalog?.source === source ? catalog.names : [];
  const names = [...new Set([...known, ...selected])];
  const unavailable = error || (catalog && catalog.source !== source);
  return <details className="gtd-context-picker">
    <summary>Contexts{selected.length ? ` · ${selected.join(', ')}` : ''}</summary>
    {unavailable ? <p role="status">Could not load contexts. <button type="button" onClick={retry}>Retry</button></p>
      : !catalog ? <p role="status">Loading contexts…</p>
        : !catalog.complete ? <p role="status">Some contexts could not be loaded. <button type="button" onClick={retry}>Retry</button></p>
          : !names.length ? <p>Create context notes in the Obsidian vault’s <code>Contexts</code> folder.</p> : null}
    {!!names.length && <div className="gtd-context-options" role="group" aria-label="Contexts">
      {names.map(name => <label key={name}>
        <input type="checkbox" disabled={disabled} checked={selected.includes(name)} onChange={event =>
          onChange(event.target.checked ? [...selected, name] : selected.filter(value => value !== name))} />
        <ContextPill name={name} colors={catalog?.source === source ? catalog.colors : undefined} />
      </label>)}
    </div>}
  </details>;
}

export { ContextPill };
