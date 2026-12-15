import React, { useState } from 'react';
import { experimental_Icon as Icon } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { mailboxList } from './deck-contract.ts';
import { EmptyState } from './components/ui/empty-state.tsx';

export const stages = [
  ['up_next', 'Queued'], ['preparing', 'Preparing'], ['now', 'Ready to review'], ['applying', 'Applying'], ['done', 'Done'],
] as const;
type Mailboxes = z.output<typeof mailboxList>;
type Stage = typeof stages[number][0];
const emailCount = (count: number) => count === 1 ? '1 email' : `${count} emails`;

export function MailboxList({ list, busy, open }: { list: Mailboxes; busy: boolean; open: (id: string) => void }) {
  const [revealed, setRevealed] = useState<{ row: string; stage?: Stage }>();
  const scale = Math.max(1, ...list.mailboxes.map(row => row.total));
  if (!list.mailboxes.length) return <EmptyState message="Add a Fastmail mailbox to start reviewing email." />;
  return <ul className="deck-mailboxes">
    {list.mailboxes.map(row => {
      const remaining = `${emailCount(row.total - row.counts.done)} remaining`;
      const allCounts = revealed?.row === row.id && !revealed.stage;
      const description = 'deck-counts-' + row.id;
      const health = !row.enabled ? 'Earlier review' : row.discovery === 'retrying' ? 'Reconnecting' :
        row.discovery === 'loading' ? 'Checking for email…' : 'Running';
      return <li key={row.id} className="deck-mailbox-row" onKeyDown={event => {
        if (event.key === 'Escape' && revealed?.row === row.id) setRevealed(undefined);
      }}>
        <div className="deck-mailbox-head">
          <button className="deck-mailbox-name" type="button" aria-current={row.id === list.selected ? 'true' : undefined}
            aria-disabled={busy} onClick={() => { if (!busy) open(row.id); }}>
            <Icon name="Mail" aria-hidden="true" /><bdi>{row.folder}</bdi>
          </button>
          <button type="button" className="deck-meter-button"
            aria-label={`${row.folder}, ${remaining}. Show all stage counts`}
            aria-expanded={allCounts} aria-controls={description}
            onClick={() => setRevealed(allCounts ? undefined : { row: row.id })}>{remaining}</button>
          <small className="deck-mailbox-health" data-running={health === 'Running'}>{health}</small>
          <Icon name="ChevronRight" className="deck-mailbox-chevron" aria-hidden="true" />
        </div>
        {row.total > 0 && <div className="deck-meter" role="group" aria-label={row.folder + ' stage counts'}>
          {stages.map(([stage, label]) => {
            if (!row.counts[stage]) return null;
            const pressed = revealed?.row === row.id && revealed.stage === stage;
            return <button key={stage} type="button" className="deck-meter-segment" data-stage={stage}
              aria-label={`${label}, ${emailCount(row.counts[stage])}`} aria-pressed={pressed}
              onClick={() => setRevealed(pressed ? undefined : { row: row.id, stage })}
              style={{ width: `${100 * row.counts[stage] / scale}%` }}>
              <span className="deck-segment-number" aria-hidden="true">{row.counts[stage]}</span>
            </button>;
          })}
        </div>}
        <ul className="deck-legend" aria-label={row.folder + ' stages'}>
          {stages.map(([stage, label]) => <li key={stage}><span className="deck-stage-dot" data-stage={stage} />{label}</li>)}
        </ul>
        <ul id={description} className="deck-meter-counts" hidden={!allCounts}>
          {stages.map(([stage, label]) => <li key={stage}><span className="deck-stage-dot" data-stage={stage} />{label}
            <strong>{row.counts[stage]}</strong></li>)}
        </ul>
      </li>;
    })}
  </ul>;
}
