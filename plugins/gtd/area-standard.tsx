import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Alert } from '@/components/ui/alert';
import React, { useEffect, useId, useRef, useState } from 'react';
import { experimental_Icon as Icon, useRpc } from '@get-bb/plugin-sdk/app';
import { rpcContract, standardTextLimit } from './contract.ts';
import { importWaitingMessage } from './app.tsx';
import { holdWords } from './domain/hold-words.ts';

type Version = { text: string; hash: string; notUpdated?: { reason: string } };
export function AreaStandard({ source, id, hasNote }: { source: string; id: string; hasNote: boolean }) {
  const rpc = useRpc<typeof rpcContract>();
  const client = useRef(rpc);
  client.current = rpc;
  const label = useId();
  const editButton = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const restoreFocus = useRef(false);
  const pending = useRef(false);
  const [load, reload] = useState(0);
  const [version, setVersion] = useState<Version>();
  const [readError, setReadError] = useState(false);
  const [waiting, setWaiting] = useState<string>();
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState<'changed' | 'invalid_section' | 'not_saved' | 'uncertain'>();
  const [receipt, setReceipt] = useState('');

  useEffect(() => {
    if (!hasNote) return;
    let current = true;
    void client.current.call('readAreaStandard', { source, id }).then(value => {
      if (!current) return;
      if ('waiting' in value) setWaiting(importWaitingMessage(value.waiting));
      else setVersion(value);
    }, () => { if (current) setReadError(true); });
    return () => { current = false; };
  }, [source, id, hasNote, load]);

  const editing = draft !== undefined;
  useEffect(() => {
    if (editing) editor.current?.focus();
    if (!editing && version && restoreFocus.current) {
      restoreFocus.current = false;
      editButton.current?.focus();
    }
  }, [editing, version]);

  const readAgain = () => {
    setReadError(false);
    setWaiting(undefined);
    setVersion(undefined);
    reload(value => value + 1);
  };
  const closeEditor = () => {
    restoreFocus.current = true;
    setFailure(undefined);
    setDraft(undefined);
  };
  const openEditor = (text: string) => {
    setNotice('');
    setDraft(text);
  };
  const save = async () => {
    if (!version || draft === undefined || draft === version.text || pending.current || failure === 'changed' || failure === 'uncertain') return;
    const operationId = crypto.randomUUID();
    pending.current = true;
    setSaving(true);
    setFailure(undefined);
    try {
      const result = await client.current.call('saveAreaStandard', { source, id, text: draft, expectedHash: version.hash, operationId });
      if (result.outcome === 'saved_in_gtd') {
        closeEditor();
        setNotice('Standard saved.');
        readAgain();
      } else {
        setFailure(result.reason === 'changed' || result.reason === 'invalid_section' ? result.reason : 'not_saved');
      }
    } catch {
      setReceipt(operationId);
      setFailure('uncertain');
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  return <section className="gtd-standard" aria-labelledby={label}>
    <div className="gtd-list-bar">
      <h2 id={label}>Standard</h2>
      {version?.text && !editing && <button type="button" className="gtd-row-action" ref={editButton}
        aria-label="Edit standard" title="Edit standard" onClick={() => openEditor(version.text)}>
        <Icon name="Edit" aria-hidden="true" />
      </button>}
    </div>
    {!hasNote ? <p className="gtd-standard-hint">Add an Area note in Obsidian to set a standard.</p>
      : readError ? <div className="grid justify-items-start gap-2">
        <Alert variant="destructive">Could not load the standard.</Alert>
        <Button type="button" variant="outline" size="sm" onClick={readAgain}>Try again</Button>
      </div> : waiting ? <div>
        <p role="status">{waiting}</p>
        <Button type="button" variant="outline" size="sm" onClick={readAgain}>Retry</Button>
      </div> : !version ? <p role="status" className="gtd-standard-hint">Loading standard…</p>
        : editing ? <form onSubmit={event => { event.preventDefault(); void save(); }}>
          <Textarea className="min-h-24 resize-y text-base" aria-labelledby={label} ref={editor} value={draft} rows={5} maxLength={standardTextLimit} readOnly={saving}
            onChange={event => setDraft(event.target.value)} />
          {failure === 'changed' && <Alert variant="destructive">The standard changed since you opened it. Copy your draft if needed, then load the current standard.</Alert>}
          {failure === 'invalid_section' && <Alert variant="destructive">This standard cannot be saved. Use lower-level headings inside it, close any code blocks, HTML blocks and comments, and leave out Standard, TODO and Relationships headings.</Alert>}
          {failure === 'not_saved' && <Alert variant="destructive">The standard was not saved. Try again shortly.</Alert>}
          {failure === 'uncertain' && <Alert variant="destructive">The save is unconfirmed. Load the current standard to see whether it was saved. Operation ID <code>{receipt}</code></Alert>}
          <div className="gtd-edit-actions flex-wrap">
            {failure === 'changed' || failure === 'uncertain' ? <Button type="button" variant="outline" size="sm" onClick={() => { closeEditor(); readAgain(); }}>Load current standard</Button>
              : <Button type="button" variant="outline" size="sm" disabled={saving} onClick={closeEditor}>Cancel</Button>}
            <Button type="submit" size="sm" disabled={saving || draft === version.text || failure === 'changed' || failure === 'uncertain'}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </form> : version.text ? <p className="gtd-standard-text">{version.text}</p>
          : <Button type="button" variant="ghost" size="sm" ref={editButton} onClick={() => openEditor('')}>Add standard</Button>}
    {version?.notUpdated && !editing && <p role="status" className="gtd-standard-hint">
      {holdWords('area', 'standard', version.notUpdated.reason)}</p>}
    {notice && <p role="status" className="gtd-standard-hint">{notice}</p>}
  </section>;
}
