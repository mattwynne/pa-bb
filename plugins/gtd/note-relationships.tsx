import React, { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { rpcContract } from './contract.ts';
import { PersonLink } from './person-link.tsx';
import { FoldableSection } from './foldable-section.tsx';

type Snapshot = z.output<typeof rpcContract.readRelationships.output>;

export function NoteRelationships({ kind, source, id, revision }: z.output<typeof rpcContract.readRelationships.input> & {
  revision: number;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const [result, setResult] = useState<Snapshot | 'error'>();
  // A Project always has a note. A folder-only Area has none.
  const hasNote = kind === 'project' || id.endsWith('.md');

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
  else if (result === 'error') message = 'Could not load relationships. Check the note in Obsidian.';
  else if (result.state === 'invalid_section') message = 'Check the Person and Role table in Obsidian.';
  else message = 'No relationships recorded.';

  return <FoldableSection title="Relationships">
    {result && result !== 'error' && result.state === 'ready' && result.relationships.length ?
      <ul className="gtd-rows gtd-relationship-rows">
        {result.relationships.map(({ person, name, role }) => <li key={person}>
          <PersonLink source={source} id={person} name={name} revision={revision} />
          <span className="gtd-relationship-role">{role}</span>
        </li>)}
      </ul> : <p className="gtd-empty" role="status">{message}</p>}
  </FoldableSection>;
}
