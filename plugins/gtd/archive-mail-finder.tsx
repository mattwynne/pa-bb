import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import React, { useId, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { archiveMailMatches, archiveMailVerification, rpcContract } from './contract.ts';

type SearchResult = z.infer<typeof archiveMailMatches>;
type Verification = z.infer<typeof archiveMailVerification>;
type Match = Extract<SearchResult, { status: 'ok' }>['matches'][number];
type Verified = Extract<Verification, { status: 'verified' }>;

const verificationMessage = {
  ambiguous: 'More than one provider conversation could match. Choose another archived message.',
  unresolved: 'This archived message could not be matched to a provider conversation.',
  unavailable: 'The conversation could not be verified. Check the mailbox connection.',
};

const matchKey = ({ account, id }: Match) => account + ':' + id;

export function ArchiveMailFinder({ attach, busy }: {
  attach: (link: Verified) => Promise<boolean>;
  busy: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const inputId = useId();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult>();
  const [pending, setPending] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [verification, setVerification] = useState<Verification>();

  async function search(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || busy || !query.trim()) return;
    setPending(true);
    setResults(undefined);
    setSelected(undefined);
    setVerification(undefined);
    try { setResults(await rpc.call('findArchivedMail', { query })); }
    catch { setResults({ status: 'unavailable' }); }
    finally { setPending(false); }
  }

  async function verify(match: Match) {
    if (pending || busy) return;
    setPending(true);
    setSelected(matchKey(match));
    setVerification(undefined);
    try { setVerification(await rpc.call('verifyArchivedMail', { account: match.account, id: match.id })); }
    catch { setVerification({ status: 'unavailable' }); }
    finally { setPending(false); }
  }

  return <details className="gtd-archive-mail">
    <summary>Find and attach</summary>
    <form className="gtd-archive-mail-search" onSubmit={search}>
      <label htmlFor={inputId}>Search archived mail</label>
      <Input className="text-base" id={inputId} type="search" value={query} maxLength={1500} required onChange={event => {
        setQuery(event.target.value);
        setResults(undefined);
        setSelected(undefined);
        setVerification(undefined);
      }} disabled={pending || busy} />
      <Button type="submit" size="sm" disabled={pending || busy || !query.trim()}>Search</Button>
    </form>
    {pending && <p role="status">{selected ? 'Verifying conversation…' : 'Searching archived mail…'}</p>}
    {results?.status === 'unconfigured' && <p role="status">Choose an account to index in MsgVault settings.</p>}
    {results?.status === 'unavailable' && <Alert role="status">Archive search is unavailable. Check MsgVault settings.</Alert>}
    {results?.status === 'ok' && <>
      {!results.matches.length && <EmptyState role="status" message="No matching archived messages." />}
      {results.matches.length > 1 && <p role="status">Choose the matching message and account.</p>}
      {results.partial && <p role="status">Archive coverage is incomplete.</p>}
      {results.hasMore && <p role="status">More matches are available. Narrow your search to find them.</p>}
      {!!results.matches.length && <ul className="gtd-archive-mail-matches">
        {results.matches.map(match => {
          const key = matchKey(match);
          const current = selected === key ? verification : undefined;
          const date = match.sentAt ? new Date(match.sentAt) : null;
          return <li key={key}>
            <div>{match.subject || '(no subject)'}</div>
            <small>{match.email}{match.from && <> · From {match.from}</>}
              {date && Number.isFinite(date.valueOf()) && <> · {date.toLocaleDateString(undefined, { timeZone: 'America/Vancouver' })}</>}</small>
            <div className="gtd-archive-mail-actions">
              {current?.status === 'verified'
                ? <Button type="button" size="sm" disabled={pending || busy} onClick={async () => {
                  if (await attach(current)) setVerification(undefined);
                }}>Attach verified conversation</Button>
                : <Button type="button" variant="outline" size="sm" disabled={pending || busy} onClick={() => void verify(match)}
                    aria-label={'Verify ' + (match.subject || '(no subject)') + ' in ' + match.email}>Verify</Button>}
              {current && current.status !== 'verified' && <span role="status">{verificationMessage[current.status]}</span>}
            </div>
          </li>;
        })}
      </ul>}
    </>}
  </details>;
}
