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

  let message: string;
  if (!hasNote) message = 'This Area needs an Obsidian note to store relationships.';
  else if (!result) message = 'Loading relationships…';
  else if (result === 'error') message = 'Could not load relationships. Try again shortly.';
  else if (result.state === 'waiting') message = importWaitingMessage(result.waiting);
  else message = 'No relationships recorded.';

  return <FoldableSection title="Relationships">
    {result && result !== 'error' && result.state === 'ready' && result.relationships.length ?
      <ul className="gtd-rows gtd-relationship-rows">
        {result.relationships.map(({ person, name, role }) => <li key={person}>
          <PersonLink source={source} id={person} name={name} revision={revision} />
          <span className="gtd-relationship-role">{role}</span>
        </li>)}
      </ul> : <p className="gtd-empty" role="status">{message}</p>}
    {result && result !== 'error' && result.state === 'ready' && result.notUpdated &&
      <p role="status">{holdWords(kind, 'relationships', result.notUpdated.reason)}</p>}
  </FoldableSection>;
}
