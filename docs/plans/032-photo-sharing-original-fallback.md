# 032 — Share photos without large or medium previews

**Status: Planned.** This plan does not authorize implementation, deployment, live retries or sharing tests.

A photo can be browsable through its thumbnail yet fail to share because Apple’s indexed metadata contains no large or medium preview. Refresh missing metadata once, then offer a safe original-to-JPEG fallback. Identify unsupported photos before uploading, preserve the draft, and keep the existing audience and uncertain-share safeguards.

## Evidence and limits

- `plugins/photos/gallery-pipeline.ts` tries large and medium previews as image sources, but not originals. Current main’s original reads are for GPS extraction; they do not supply a missing sharing image.
- `plugins/icloud/adapters/photo-primitives.ts` refreshes absent assets, not indexed assets whose requested resource is missing. Such an asset can keep returning null preview tickets without a fresh metadata lookup.
- Two offline synthetic checks reproduced this: thumbnail-plus-original metadata yields null large/medium tickets with no provider lookup; the deployed sharing function then fails at `rendition_tickets` before any image fetch.
- This establishes a failure mechanism, not the identity of photos in historical failed selections. Existing diagnostics intentionally omit private photo IDs. Missing indexed resources do not prove Apple has no previews.
- Existing tests cover medium fallback, JPEG encoding, embedded EXIF orientation and signed-URL renewal, but not original-as-image fallback. The installed codec’s HEIF flag is not proof of HEVC-encoded HEIC support.

## 1. Add regression coverage

Use generated images and synthetic provider responses to reproduce a selected photo with only thumbnail and original resources. Assert the current failure boundary, then cover the intended refresh and fallback behavior. Repair or install development dependencies only in the authorized development environment; do not change production to run tests.

## 2. Refresh missing preview metadata once

In the iCloud photo adapter, refresh the selected asset and its master when preview resources are missing. Batch requests, respect cancellation and account/library authorization, and use a bounded cache for confirmed absence. Do not rebuild the library or repeatedly query the same missing rendition.

Use the refreshed result immediately and ensure stale indexed metadata cannot override it on the next request. Preserve index generation, deletion and invalidation rules. Distinguish confirmed missing resources from authentication, permission and transport failures; do not disguise those failures as missing previews.

## 3. Add controlled original fallback

Prefer a usable large or medium preview. When refreshed metadata still supplies neither, request the original through the existing authorized ticket/loopback path and prepare a JPEG locally.

- Start with verified JPEG, PNG and WebP decoding. Define GIF behavior explicitly; never silently promise animation in a JPEG gallery. Report HEIC as unsupported until a real HEVC-encoded fixture passes on the target runtime. Additional native codec prerequisites are a separate scope decision, with Docker/provisioning parity checks if introduced.
- Retain the 16,000,000-byte source and 32,000,000-pixel decode limits, bounded timeouts and cancellation. Do not raise limits merely to make fallback succeed.
- Retain JPEG output at no more than 2,000 pixels on its longest edge and 1,000,000 bytes. Never upload the original directly.
- Apply orientation exactly once. Cover embedded EXIF, CloudKit-only orientation and disagreement between them.
- Strip embedded EXIF/GPS, XMP, IPTC and comments from the output. Preserve the separately approved location-record behavior; this repair must not introduce new GPS sharing or import unrelated privacy changes.
- An original may precede edits or crops. Let the user review the actual prepared fallback image before sharing. If that review cannot be supplied, report the limitation rather than silently substitute different content.

Keep original downloads out of ordinary thumbnail browsing.

## 4. Prepare before uploading; explain failures

Prepare every selected image before the first upload, with bounded memory and concurrency. Preserve selection order; never silently omit an unsupported photo. Keep the selection, title and description when preparation fails, and identify the affected photo by its position in the draft.

Expose the same preparation/review outcome through supported UI and agent paths. Keep `checkOnly` as uncertain-share reconciliation, not a new preparation operation. Retain audience rechecks, dispatch receipts and the rule against automatically retrying an uncertain publication.

Extend bounded diagnostics with rendition choice and fixed reasons such as missing preview, unsupported codec, source limit or decode failure. Keep operation IDs and photo positions; exclude asset IDs, filenames, signed URLs, image metadata and raw exceptions. Update receipt capacity for the additional stages and test that history remains complete and bounded.

## 5. Verification gates

- Missing previews recovered by refresh; previews genuinely absent; repeated absence; deleted assets; account changes; provider/auth failures and cancellation.
- Original conversion for supported formats; explicit GIF handling; real HEVC-encoded HEIC support or an honest unsupported result.
- Rotation, edited/cropped-image review, metadata removal, byte/pixel/output limits, malformed files and interrupted streams.
- A later photo failing preparation: no uploads or gallery publication, no omitted photos, and the draft remains intact.
- Existing preview sharing, audience changes, receipts and uncertain-share reconciliation remain correct through both UI and agent entry points.
- Run affected iCloud and Photos tests, typechecks and builds. Review preparing, fallback review, failure and recovery in disposable BB at desktop/narrow widths with keyboard navigation. Use generated data and no live provider writes.

## 6. Delivery after approval

Implement in an isolated Toolsmith worktree, verify preflight and claim both affected plugins before editing. Follow the repository’s local-path build/reload and observability gates. Obtain deployment authorization separately, preserve installation state, and verify applied code with a harmless read and bounded logs. No live sharing test is required or authorized by this plan.

Cancellation-log cleanup, broader plugin upgrades, new GPS behavior and blanket library reindexing are out of scope.
