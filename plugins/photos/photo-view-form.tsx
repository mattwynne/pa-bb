import { useEffect, useState } from 'react';
import { useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { z } from 'zod';
import { Button } from './components/ui/button.js';
import { Alert } from './components/ui/alert.js';
import { allowPhotoView, photoViewPayload, photoViewPreview } from './photo-view-contract.ts';

export function PhotoViewForm(props: PluginPendingInteractionProps) {
  const selection = photoViewPayload.safeParse(props.interaction.payload).data;
  return <PhotoViewDecision key={selection?.review} selection={selection} submit={props.submit} cancel={props.cancel} />;
}

function PhotoViewDecision({ selection, submit, cancel }: Pick<PluginPendingInteractionProps, 'submit' | 'cancel'> & {
  selection: z.infer<typeof photoViewPayload> | undefined;
}) {
  const rpc = useRpc<{ photoViewPreview: typeof photoViewPreview }>();
  const [preview, setPreview] = useState<string | null>();
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const review = selection?.review;

  useEffect(() => {
    if (!review) return;
    let active = true;
    void rpc.call('photoViewPreview', { review }).then(
      ({ jpeg }) => { if (active) setPreview(jpeg ? `data:image/jpeg;base64,${jpeg}` : null); },
      () => { if (active) setPreview(null); },
    );
    return () => { active = false; };
  }, [review, rpc]);

  async function respond(allow: boolean) {
    if (busy || (allow && (!preview || !loaded))) return;
    setBusy(true);
    setError(false);
    try {
      if (allow) await submit(allowPhotoView);
      else await cancel();
    } catch {
      setError(true);
      setBusy(false);
    }
  }

  return <div className="space-y-3" data-journal-photo-view>
    <p>Allow the assistant in this conversation to see this preview once.</p>
    {selection && <p className="text-sm text-muted-foreground">
      {selection.library === 'shared' ? 'Shared Library' : 'Personal Library'}
      {selection.captured && <> · <time dateTime={selection.captured}>
        {new Date(selection.captured).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
      </time></>}
    </p>}
    {!selection || preview === null
      ? <Alert variant="destructive">This preview is unavailable. Close the request to continue.</Alert>
      : preview
        ? <img src={preview} alt="Journal photo requested by the assistant" className="block max-h-60 max-w-full rounded object-contain"
            onLoad={() => setLoaded(true)} onError={() => { setLoaded(false); setPreview(null); }} />
        : <p role="status">Loading photo preview…</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void respond(false)}>Decline</Button>
      <Button type="button" size="sm" disabled={!preview || !loaded || busy} onClick={() => void respond(true)}>Allow view</Button>
    </div>
    {error && <Alert variant="destructive">BB couldn’t submit your choice. Check whether this request is still open.</Alert>}
  </div>;
}
