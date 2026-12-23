import React, { useState } from 'react';
import { experimental_Icon as Icon } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { mailboxList } from './deck-contract.ts';
import { shortVancouverDate, vancouverDate, vancouverTime } from './vancouver.ts';
import { EmptyState } from './components/ui/empty-state.tsx';

const stages = [
  ['up_next', 'Queued'], ['screening', 'Screening'], ['preparing', 'Preparing'], ['now', 'Ready to review'],
  ['applying', 'Applying'], ['attention', 'Needs you'], ['later', 'Later'],
] as const;
type Mailboxes = z.output<typeof mailboxList>;
type Stage = typeof stages[number][0];
const emailCount = (count: number) => count === 1 ? '1 email' : `${count} emails`;

type Status = Pick<Mailboxes['mailboxes'][number], 'folderCount' | 'reviewCounts' | 'stageEmails' | 'activity' | 'discovery'>;

export function FolderReading({ reading }: { reading: Status['folderCount'] }) {
  if (!reading) return <span className="deck-muted">Folder count unavailable</span>;
  const { at, total } = reading;
  const today = vancouverDate(Date.now());
  const date = vancouverDate(at);
  return <span className="deck-folder-reading">
    <span><strong>{total}</strong> {total === 1 ? 'email' : 'emails'} in folder</span>
    <time className="deck-muted" dateTime={new Date(at).toISOString()} title={vancouverTime(at) + ' Vancouver time'}>
      Checked {date !== today && shortVancouverDate(at, date.slice(0, 4) !== today.slice(0, 4)) + ' '}{vancouverTime(at).slice(-5)} PCT
    </time>
  </span>;
}

export function ReviewStatus({ status }: { status: Status }) {
  const { activity, discovery, reviewCounts: work } = status;
  const idle = discovery === 'verified' && !activity.length && !work.up_next && !work.now && !work.attention;
  return <div className="deck-work" role="status">
    {discovery === 'retrying' && <span className="deck-error">Folder check failed. Retrying…</span>}
    {discovery === 'loading' && <span>Checking folder…</span>}
    {activity.includes('rules') && <span>Checking rules…</span>}
    {idle && <span>{work.later ? 'Idle' : 'Idle · No Plans ready'}</span>}
    {stages.map(([key, label]) => {
      const n = work[key];
      if (!n) return null;
      const plans = n === 1 ? '1 Plan' : n + ' Plans';
      const emails = emailCount(status.stageEmails[key]);
      return <span key={key}><i className="deck-stage-dot" data-stage={key} />
        {key === 'applying' ? `Applying ${plans} to ${emails}` :
          key === 'now' ? plans + ' ready to review' :
          key === 'screening' || key === 'preparing' || key === 'up_next' ? label + ' · ' + emails : label + ' · ' + n}
      </span>;
    })}
  </div>;
}

export function MailboxList({ list, busy, open }: { list: Mailboxes; busy: boolean; open: (id: string) => void }) {
  const [revealed, setRevealed] = useState<{ row: string; stage?: Stage }>();
  const scale = Math.max(1, ...list.mailboxes.map(row => row.total));
  if (!list.mailboxes.length) return <EmptyState message="Add a Fastmail mailbox to start reviewing email." />;
  return <ul className="deck-mailboxes">
    {list.mailboxes.map(row => {
      const total = `${emailCount(row.total)} in review`;
      const allCounts = revealed?.row === row.id && !revealed.stage;
      const description = 'deck-counts-' + row.id;
      return <li key={row.id} className="deck-mailbox-row" onKeyDown={event => {
        if (event.key === 'Escape' && revealed?.row === row.id) setRevealed(undefined);
      }}>
        <div className="deck-mailbox-head">
          <button className="deck-mailbox-name" type="button" aria-current={row.id === list.selected ? 'true' : undefined}
            aria-disabled={busy} onClick={() => { if (!busy) open(row.id); }}>
            <Icon name="Mail" aria-hidden="true" /><bdi>{row.folder}</bdi>
          </button>
          <button type="button" className="deck-meter-button"
            aria-label={`${row.folder}, ${total}. Show all stage counts`}
            aria-expanded={allCounts} aria-controls={description}
            onClick={() => setRevealed(allCounts ? undefined : { row: row.id })}>{total}</button>
          <Icon name="ChevronRight" className="deck-mailbox-chevron" aria-hidden="true" />
        </div>
        <FolderReading reading={row.folderCount} />
        {row.total > 0 && <div className="deck-meter" role="group" aria-label={row.folder + ' stage counts'}>
          {stages.map(([stage, label]) => {
            if (!row.counts[stage]) return null;
            const pressed = revealed?.row === row.id && revealed.stage === stage;
            return <button key={stage} type="button" className="deck-meter-segment" data-stage={stage}
              aria-label={`${label}, ${emailCount(row.stageEmails[stage])}`} aria-pressed={pressed}
              onClick={() => setRevealed(pressed ? undefined : { row: row.id, stage })}
              style={{ width: `${100 * row.counts[stage] / scale}%` }}>
              <span className="deck-segment-number" aria-hidden="true">{row.stageEmails[stage]}</span>
            </button>;
          })}
        </div>}
        <ReviewStatus status={row} />
        <ul id={description} className="deck-meter-counts" hidden={!allCounts}>
          {stages.map(([stage, label]) => <li key={stage}><span className="deck-stage-dot" data-stage={stage} />{label}
            <strong>{row.stageEmails[stage]}</strong></li>)}
        </ul>
      </li>;
    })}
  </ul>;
}
