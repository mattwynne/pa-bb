import { useEffect, useId, useRef, useState } from 'react';
import { destinationAudienceLabel, destinationDetail, destinationInitials } from './destination.ts';
import type { Destination, DestinationPerson } from './destination.ts';
import { unwrap } from './journal-images.ts';
import type { Rpc } from './journal-images.ts';

export function DestinationName({ destination }: { destination?: Destination }) {
  return <span className="pa-journal__destination-name">
    {destination?.visibility === 'members' && <svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13">
      <rect x="3" y="7" width="10" height="7" rx="2" fill="currentColor" />
      <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>}
    <span title={destination?.name}>{destination?.name ?? 'Choose a destination'}</span>
  </span>;
}

function Avatar({ person }: { person: DestinationPerson }) {
  const [failed, setFailed] = useState(false);
  return <span className="pa-journal__avatar">
    {person.avatar && !failed
      ? <img src={person.avatar} alt="" referrerPolicy="no-referrer" decoding="async" onError={() => setFailed(true)} />
      : destinationInitials(person)}
  </span>;
}

export function DestinationAvatars({ rpc, account, destination, descriptionId }: {
  rpc: Rpc; account: string; destination: Destination; descriptionId: string;
}) {
  const slot = useRef<HTMLSpanElement>(null);
  const [people, setPeople] = useState<DestinationPerson[] | null>();
  const { id, kind } = destination;
  useEffect(() => {
    let active = true;
    setPeople(undefined);
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void rpc.call('destinationAudience', { destination: id, expectedAccount: account }).then(reply => {
        if (active) setPeople(unwrap(reply).people);
      }).catch(() => { if (active) setPeople(null); });
    });
    if (slot.current) observer.observe(slot.current);
    return () => { active = false; observer.disconnect(); };
  }, [rpc, account, id]);
  const shown = people?.slice(0, 5) ?? [];
  const extra = (people?.length ?? 0) - shown.length;
  const label = people === undefined ? undefined : destinationAudienceLabel(kind, people);

  return <span ref={slot} className="pa-journal__avatars">
    <span hidden id={descriptionId}>{label}</span>
    <span className="pa-journal__avatar-stack" aria-hidden="true" title={label}>
      {shown.map(person => <Avatar key={person.did} person={person} />)}
      {extra > 0 && <span className="pa-journal__avatar pa-journal__avatar-more">+{extra}</span>}
      {people === null && <svg viewBox="0 0 16 16" width="16" height="16">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" />
        <path d="M8 4.5v4m0 2v1" stroke="currentColor" strokeLinecap="round" />
      </svg>}
    </span>
  </span>;
}

export function DestinationOption({ rpc, account, item, selected, onChoose }: {
  rpc: Rpc; account: string; item: Destination; selected: boolean; onChoose(item: Destination): void;
}) {
  const descriptionId = useId();
  return <button type="button" className="pa-journal__destination-option" disabled={Boolean(item.unavailable)}
    data-selected={selected || undefined} aria-describedby={descriptionId} onClick={() => onChoose(item)}>
    <span className="pa-journal__destination-summary">
      <DestinationName destination={item} />
      <span className="pa-journal__destination-detail">{destinationDetail(item)}</span>
    </span>
    <DestinationAvatars rpc={rpc} account={account} destination={item} descriptionId={descriptionId} />
    {selected && <>
      <span className="pa-journal__sr">Selected</span>
      <svg className="pa-journal__destination-check" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <path d="m4 9 3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </>}
  </button>;
}
