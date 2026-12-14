import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import React, { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { rpcContract } from './contract.ts';
import { importWaitingMessage } from './app.tsx';
import { PersonLink } from './person-link.tsx';
import { FoldableSection } from './foldable-section.tsx';
import { holdWords } from './domain/hold-words.ts';

type Snapshot = z.output<typeof rpcContract.readRelationships.output>;

export function NoteRelationships({ kind, source, id, revision, hasNote }: z.output<typeof rpcContract.readRelationships.input> & {
  revision: number; hasNote: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [result, setResult] = useState<Snapshot | 'error'>();

  useEffect(() => {
    if (!hasNote) return;
    let current = true;
    void client.current.call('readRelationships', { kind, source, id }).then(result => {
      if (current) setResult(result);
    }, () => {
      if (current) setResult('error');
    });
    return () => { current = false; };
  }, [kind, source, id, revision, hasNote]);

  const ready = result && result !== 'error' && result.state === 'ready' ? result : undefined;
  return <FoldableSection title="Relationships">
    {ready?.relationships.length ?
      <ul className="gtd-rows gtd-relationship-rows">
        {ready.relationships.map(({ person, name, role }) => <li key={person}>
          <PersonLink source={source} id={person} name={name} revision={revision} />
          <span className="gtd-relationship-role">{role}</span>
        </li>)}
      </ul> : !hasNote ? <p className="gtd-empty" role="status">This Area needs an Obsidian note to store relationships.</p>
      : !result ? <p className="gtd-empty" role="status">Loading relationships…</p>
      : result === 'error' ? <Alert variant="destructive" role="status">Could not load relationships. Try again shortly.</Alert>
      : result.state === 'waiting' ? <p className="gtd-empty" role="status">{importWaitingMessage(result.waiting)}</p>
      : <EmptyState className="gtd-empty" role="status" message="No relationships recorded." />}
    {ready?.notUpdated && <p role="status">{holdWords(kind, 'relationships', ready.notUpdated.reason)}</p>}
  </FoldableSection>;
}
