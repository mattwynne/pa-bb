import { useEffect, useState } from 'react';
import type { DestinationList } from './destination.ts';
import { JournalError, unwrap } from './journal-images.ts';
import type { Rpc } from './journal-images.ts';

export function useDestinations(rpc: Rpc, account: string | null) {
  const [result, setResult] = useState<{ account: string; list: DestinationList | null; error: string }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!account) { setResult(undefined); return; }
    let active = true;
    setResult(undefined);
    void rpc.call('destinations', null).then(reply => {
      const list = unwrap(reply);
      if (active) setResult({ account, list, error: '' });
    }).catch(error => {
      if (active) setResult({ account, list: null, error: error instanceof JournalError ? error.message : 'Could not load Grain destinations.' });
    });
    return () => { active = false; };
  }, [rpc, account, revision]);
  return {
    list: result?.account === account ? result.list : null,
    error: result?.account === account ? result.error : '',
    refresh: () => setRevision(value => value + 1),
  };
}
