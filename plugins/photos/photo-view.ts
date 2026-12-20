import { randomUUID } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { allowPhotoView, photoViewPreview, photoViewRenderer, photoViewTool } from './photo-view-contract.ts';
import { rpcContract } from './contract.ts';
import type { photoLibrariesResult } from './contract.ts';
import type { appleRenditions } from './gallery-pipeline.ts';

const reviewWindow = 120_000;
const lookupWindow = 35_000;
const discoveryWindow = 15 * 60_000;
const recordId = rpcContract.photoAssets.input.shape.library;
const unavailable = 'This Journal photo preview is unavailable. Browse the library again and check the Apple connection in iCloud settings.';
const text = (message: string) => ({ content: [{ type: 'text' as const, text: message }] });
type Preview = Awaited<ReturnType<ReturnType<typeof appleRenditions>['prepareView']>>;

export function registerPhotoView(bb: BbPluginApi, {
  listLibraries, prepareView, lifetime,
}: {
  listLibraries(signal: AbortSignal): Promise<z.infer<typeof photoLibrariesResult>>;
  prepareView: ReturnType<typeof appleRenditions>['prepareView'];
  lifetime: AbortSignal;
}) {
  const discovered = new Map<string, { captured: string | null; expires: number }>();
  const active = new Set<string>();
  const previews = new Map<string, { bytes: Buffer; expires: number; signal: AbortSignal }>();
  const approvals = new Map<string, { selection: string; preview: Preview; expires: number; signal: AbortSignal }>();
  const key = (thread: string, library: string, asset: string) => JSON.stringify([thread, library, asset]);

  bb.rpc.register({ photoViewPreview }, {
    photoViewPreview({ review }, ctx) {
      const preview = previews.get(review);
      return { jpeg: ctx.experimental_caller.kind === 'client' && preview &&
        !preview.signal.aborted && Date.now() < preview.expires ? preview.bytes.toString('base64') : null };
    },
  });

  bb.agents.registerTool({
    name: photoViewTool,
    description: 'Ask the user in BB to let the assistant see one exact iCloud Journal photo found with photos_list_recent in this conversation. Use the actual source library ID and asset ID. Wait for the user to answer the card. After BB delivers the approval receipt, call again with its exact approval, library and asset to receive one bounded JPEG as visual content.',
    parameters: z.object({ library: recordId, asset: recordId, approval: z.uuid().optional() }).strict(),
    async execute({ library, asset, approval }, ctx) {
      const { threadId } = ctx;
      const selectionKey = key(threadId, library, asset);
      const signal = AbortSignal.any([ctx.signal, lifetime]);
      if (approval) {
        const grant = approvals.get(approval);
        if (!grant || grant.selection !== selectionKey || grant.signal.aborted || Date.now() >= grant.expires || signal.aborted)
          return text('This approval is unavailable for the requested photo in this conversation.');
        approvals.delete(approval);
        try {
          const verifying = AbortSignal.any([signal, grant.signal, AbortSignal.timeout(lookupWindow)]);
          if (!await grant.preview.stillAvailable(verifying)) {
            bb.log.warn('Photos photo_view verify selection_changed');
            return text(unavailable);
          }
          if (verifying.aborted || Date.now() >= grant.expires) return text('Journal photo approval expired.');
          return { content: [{ type: 'image', mimeType: 'image/jpeg', data: grant.preview.bytes.toString('base64') }] };
        } catch {
          if (!signal.aborted) bb.log.warn('Photos photo_view verify unavailable');
          return text(unavailable);
        } finally {
          active.delete(threadId);
        }
      }

      const selection = discovered.get(selectionKey);
      if (!selection || selection.expires <= Date.now())
        return text('Find the exact photo and its source library with photos_list_recent in this conversation, then request its view.');
      if (active.has(threadId)) return text('There is already a Journal photo view awaiting completion in this conversation.');
      if (active.size >= 8) return text('Photos is busy with other view requests. Try again when a request finishes.');

      const review = randomUUID();
      active.add(threadId);
      let stage = 'prepare';
      try {
        const preparing = AbortSignal.any([signal, AbortSignal.timeout(lookupWindow)]);
        preparing.throwIfAborted();
        const libraries = await listLibraries(preparing);
        const source = libraries.ok && libraries.libraries.find(item => item.id === library);
        if (!source) return text(unavailable);
        const preview = await prepareView(library, asset, preparing);
        preparing.throwIfAborted();

        const expires = Date.now() + reviewWindow;
        const reviewSignal = AbortSignal.any([signal, AbortSignal.timeout(reviewWindow)]);
        previews.set(review, { bytes: preview.bytes, expires, signal: reviewSignal });
        stage = 'approval';
        const reply = await bb.ui.requestInput({
          threadId, rendererId: photoViewRenderer, title: 'Allow the assistant to see this Journal photo?',
          payload: { review, library: source.kind, captured: selection.captured }, timeoutMs: reviewWindow,
          presentation: { label: { pending: 'Journal photo permission', completed: 'Journal photo view decision' } },
        }, { signal: reviewSignal });
        previews.delete(review);
        if (reviewSignal.aborted || Date.now() >= expires || reply.outcome !== 'submitted' || reply.value !== allowPhotoView)
          return text('Journal photo access was not approved.');

        // BB delivers the outcome of the detached approval as a message. Return
        // image content in a separate tool call so it stays on the visual tool channel.
        const receipt = randomUUID();
        approvals.set(receipt, { selection: selectionKey, preview, expires, signal: reviewSignal });
        reviewSignal.addEventListener('abort', () => {
          if (approvals.delete(receipt)) active.delete(threadId);
        }, { once: true });
        stage = 'approved';
        return text(JSON.stringify({ library, asset, approval: receipt, instruction: 'Call photos_view with this library, asset and approval to see the approved preview.' }));
      } catch {
        if (!signal.aborted) bb.log.warn(`Photos photo_view ${stage} unavailable`);
        return text(stage === 'approval' ? 'BB could not complete the Journal photo approval.' : unavailable);
      } finally {
        previews.delete(review);
        if (stage !== 'approved') active.delete(threadId);
      }
    },
  });

  return (thread: string, library: string, asset: string, captured: string | null) => {
    const selection = key(thread, library, asset);
    discovered.delete(selection);
    if (discovered.size >= 2_000) discovered.delete(discovered.keys().next().value!);
    discovered.set(selection, { captured, expires: Date.now() + discoveryWindow });
  };
}
