import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Alert } from '@/components/ui/alert';
import React, { useEffect, useId, useRef, useState } from 'react';
import type { PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { bioRetryable } from './domain/people.ts';
import { bioReviewForm, bioText, type bioSaved } from './person-contract.ts';

type Draft = Pick<z.infer<typeof bioReviewForm>, 'text' | 'sources'>;
type Saved = z.infer<typeof bioSaved>;

const kept = ' Your text is still here to copy.';
/** What a bio save answered, in the owner's words; a save not saved keeps his text, to save again or to copy. */
export function bioSaveWords(saved: Saved) {
  if (saved.outcome === 'saved_locally_pending_sync') return 'Bio saved in Obsidian.';
  if (saved.outcome === 'uncertain') return `Save unconfirmed. Check Obsidian receipt ${saved.operationId}.` + kept;
  switch (saved.reason) {
    case 'changed': return 'The People note changed. Draft a new bio to review the current note.' + kept;
    case 'expired': return 'This draft expired. Draft a new bio.' + kept;
    case 'busy': return 'Obsidian is busy, so the bio was not saved. Save it again in a moment.';
    case 'invalid_section': return 'Could not fit the bio into the People note. Take any heading or code block out of the bio, then save again. ' +
      'If the note\'s own formatting is wrong, correct it in Obsidian and draft a new bio.';
    default: return 'Could not save the bio. Check the People note in Obsidian, then save again.';
  }
}

/**
 * The bio review: his text, the sources, and what the last save answered. Where saving again may work, Save bio is
 * offered again with his text as he left it; otherwise the text is read-only, to copy, and the form only closes.
 */
export function BioForm({ draft, notSaved, onSave, onCancel }: {
  draft: Draft; notSaved?: Saved; onSave: (text: string) => Promise<void>; onCancel: () => void;
}) {
  const [text, setText] = useState(draft.text);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const [answered, setAnswered] = useState(0);
  const editor = useRef<HTMLTextAreaElement>(null);
  const save = useRef<HTMLButtonElement>(null);
  const sending = useRef(false);
  const locked = !!notSaved && !bioRetryable(notSaved);
  const words = useId();
  // His text when the form opens; once a save was not saved, Save bio again where it is offered, otherwise his text, to copy.
  useEffect(() => { ((answered || notSaved) && !locked ? save : editor).current?.focus(); }, [answered]);
  // A form that opens with an answer already in it is announced through the control that takes focus.
  const described = !saving && notSaved ? words : undefined;
  const approved = bioText.safeParse(text).data;

  return <form className="gtd-person-form gtd-bio-form" onSubmit={async event => {
    event.preventDefault();
    if (!approved || locked || sending.current) return;
    sending.current = true;
    setSaving(true); setError(false);
    try { await onSave(approved); }
    catch { setError(true); }
    finally { sending.current = false; setSaving(false); setAnswered(value => value + 1); }
  }}>
    <label>Bio draft<Textarea className="min-w-0 resize-y text-base" ref={editor} value={text} maxLength={600} rows={4} disabled={saving} readOnly={locked}
      aria-describedby={described} onChange={event => setText(event.target.value)} /></label>
    <div>Sources<ul>{draft.sources.map((source, index) => <li key={index}>
      <a href={source.url} target="_blank" rel="noreferrer">{source.title} · {new URL(source.url).hostname}</a>
    </li>)}</ul></div>
    <div className="gtd-bio-actions">
      {!locked && <Button type="submit" size="sm" ref={save} aria-describedby={described} disabled={saving || !approved}>{saving ? 'Saving…' : 'Save bio'}</Button>}
      <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onCancel}>{locked ? 'Close' : 'Cancel'}</Button>
    </div>
    <p role="status" id={words}>{!saving && notSaved ? bioSaveWords(notSaved) : ''}</p>
    {error && <Alert variant="destructive">Could not confirm submission. Check the People note before trying again.</Alert>}
  </form>;
}

export function BioInteraction({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const form = bioReviewForm.safeParse(interaction.payload).data;
  if (!form) return <div><Alert variant="destructive">Could not open the bio draft.</Alert><Button type="button" variant="outline" size="sm" onClick={() => void cancel()}>Close</Button></div>;
  return <BioForm key={interaction.id} draft={form} notSaved={form.notSaved} onSave={submit} onCancel={() => void cancel()} />;
}
