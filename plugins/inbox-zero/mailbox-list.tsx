import React, { useState } from 'react';
import type { z } from 'zod';
import type { mailboxList } from './deck-contract.ts';

export const stages = [
  ['up_next', 'Queued'], ['preparing', 'Preparing'], ['now', 'Ready to review'], ['applying', 'Applying'], ['done', 'Done'],
] as const;
type Mailboxes = z.output<typeof mailboxList>;

export function MailboxList({ list, busy, open }: { list: Mailboxes; busy: boolean; open: (id: string) => void }) {
  const [revealed, setRevealed] = useState<string>();
  const scale = Math.max(1, ...list.mailboxes.map(row => row.total));
  if (!list.mailboxes.length) return <p className="deck-muted">Add a Fastmail mailbox to start reviewing email.</p>;
  return <>
    <ul className="deck-mailboxes">
      {list.mailboxes.map(row => {
        const visible = revealed === row.id;
        const description = 'deck-counts-' + row.id;
        return <li key={row.id} className="deck-mailbox-row" onKeyDown={event => {
          if (event.key === 'Escape' && revealed?.startsWith(row.id)) setRevealed(undefined);
        }}>
          <button className="deck-mailbox-name" type="button" aria-current={row.id === list.selected ? 'true' : undefined}
            disabled={busy} onClick={() => open(row.id)}>
            <bdi>{row.folder}</bdi>
            {!row.enabled && <small>Earlier review</small>}
            {row.discovery === 'retrying' && <small>Reconnecting</small>}
          </button>
          <div className="deck-mailbox-meter" data-revealed={visible}>
            {row.total > 0 && <div className="deck-meter" role="group" aria-label={row.folder + ' stage counts'}>
              {stages.map(([id, label]) => {
                if (!row.counts[id]) return null;
                const key = row.id + id;
                return <button key={id} type="button" className="deck-meter-segment" data-stage={id}
                  aria-label={`${label}, ${row.counts[id]} emails`} aria-pressed={revealed === key}
                  onClick={() => setRevealed(revealed === key ? undefined : key)}
                  style={{ width: `${100 * row.counts[id] / scale}%` }}>
                  <span className="deck-segment-number" aria-hidden="true">{row.counts[id]}</span>
                </button>;
              })}
            </div>}
            <button type="button" className="deck-meter-button" aria-label={`${row.folder}, ${row.total} emails. Show all stage counts`}
              aria-expanded={visible} aria-controls={description} onClick={() => setRevealed(visible ? undefined : row.id)}>
              <span className="deck-meter-total" aria-hidden="true">{row.total}</span>
            </button>
            <ul id={description} className="deck-meter-counts">
              {stages.map(([id, label]) => <li key={id}><span className="deck-stage-dot" data-stage={id} />{label}<strong>{row.counts[id]}</strong></li>)}
            </ul>
          </div>
        </li>;
      })}
    </ul>
    <ul className="deck-legend" aria-label="Stages">
      {stages.map(([id, label]) => <li key={id}><span className="deck-stage-dot" data-stage={id} />{label}</li>)}
    </ul>
  </>;
}
