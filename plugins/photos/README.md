# Photos for BB

Browse iCloud Photos and download selected originals. Share Journal galleries to a Grain group or your public profile and use Grain photo tools in BB conversations.

## Install

In a PA for BB checkout, run `npm ci` in `plugins/photos`, then `bb plugin install .` from that directory. Open **Settings → Installed plugins → Photos**. BB 0.50.1 or later is required.

### iCloud Photos

1. Enable the [iCloud plugin](../icloud/README.md) version 0.3.3 or later.
2. If needed, connect your Apple account in **iCloud** settings. On a trusted Apple device, enable **Access iCloud Data on the Web** and follow any approval prompt.
3. Return to **Photos** and choose **Browse library** to open a personal or shared library and its albums.

Photos uses the Apple session managed by iCloud. The iCloud plugin provides read-only album listings and streams individual originals to the browser. JPEG, PNG, GIF and WebP files up to 20 MiB can be previewed. Other files are available as original downloads. Each Live Photo component that rclone returns is shown separately. If Apple expires the session or browsing stops working, open **iCloud** settings to reconnect.

### Journal

Open **Journal** from BB’s navigation to see the whole library, newest first. On your first visit, iCloud gathers the library in the background and Journal shows photos as they arrive. Scroll to browse, jump to a month using the date picker or timeline, or open **Albums**.

Open **…** next to **Albums** and choose **Personal Library**, **Shared Library**, or **Both Libraries**. Both Libraries shows one timeline in capture-date order. In this view, choose a library when browsing albums. A Grain gallery uses photos from one library.

To switch between accessible Personal and Shared libraries, open **Photos Settings**, choose a **Journal library** under **iCloud Photos**, and select **Save library**.

Journal requires the iCloud plugin’s indexed Photos library and image versions. It loads Apple’s previews and keeps a bounded cache in this browser. The original download and preview controls are available in Photos settings.

Select up to 20 photos in order and choose **Make a gallery**. Add a title and optional description. **Post to** shows the current destination and who can see the gallery. Open it to choose a Grain group or **My public profile**. The picker marks the current choice and explains why any unavailable destinations are disabled. When you’re ready, choose **Share** or **Share publicly** at the top of the draft. Journal keeps the selection until Grain confirms the share.

If previews are missing, Journal can prepare a still JPEG from a JPEG, PNG or WebP original. **Review photos** shows those exact prepared images and their positions in the gallery. Originals may differ from edits or crops. Review every image, then choose **Approve & share** or **Share publicly**. Approval stays disabled until every image loads. **Cancel** cancels the review and keeps the selection, title and description. Ordinary preview shares keep their existing flow.

An image that fails to load offers **Retry photo** without starting a new share. An expired review cannot be approved; after its status arrives, **Prepare again** creates a new preparation for explicit review. While a job is pending, the draft and destination stay locked. Connection failures keep the same job for status checks. If approval or cancellation cannot be confirmed, Journal says so and does not retry publication. Five explicit missing-job replies allow an explicitly requested, read-only saved receipt check using `checkOnly` and the original gallery details.

Photos checks membership, posting permission and gallery visibility before uploading to a group. It prepares every selected image on the BB server before uploading any, preserving selection order. JPEG output is at most 2,000 pixels on its longest side and 1,000,000 bytes, with embedded EXIF/GPS, XMP, IPTC and comments stripped. Sources are limited to 16,000,000 bytes and 32 megapixels. Photos writes the gallery and its photo records together. For a group it uses the group’s pool. For your public profile it uses your own atproto repository.

Journal shares automatically include GPS when available. The raw `social.grain.photo` record has a `location` extension of type `community.lexicon.location.geo`, with WGS84 latitude and longitude as decimal strings. The gallery’s `location.value` is the resolution-9 H3 cell of the first geotagged photo in share order. Exact coordinates are visible to the audience that can read the photo record, including anyone for public shares. BB checks the Apple preview first and attempts a bounded original read when the preview has no usable GPS.

The **Gallery location** row in the composer shows a rounded preview of the first geotagged photo’s coordinates. Expand the row to see individual results in share order.

If BB cannot confirm a share, choose **Check share status** or look for it at the destination in Grain. BB checks the corresponding group or profile feed and keeps the attempt pending until it can confirm a match. A clear validation refusal reports that nothing was posted.

**Recent shares** in Photos settings shows the date, destination, photo count, outcome, and operation ID for up to 20 recent operations. Use `photos_share_receipts` with an operation ID to read the matching stage timings, HTTP statuses, byte bands, and safe error details. The history is stored locally and includes status checks.

### Grain MCP

1. In Photos settings, save the full HTTPS URL of your HUD server's Streamable HTTP MCP endpoint.
2. Choose **Sign in to Grain** in Photos settings. If the browser doesn’t open, select **Open Grain sign-in**. Complete sign-in in the Grain tab, then return to BB and check your account handle in Photos settings. Select **Cancel** in Photos settings to end a pending attempt. If BB asks for HTTPS, reopen Photos settings using your BB server’s HTTPS address.
3. Optionally choose a **Default group** under **Journal sharing**. Journal prefers the last destination you chose when it’s still available. An existing saved group is matched by DID, with handle lookup for older settings that have only a handle.

Manage group membership and privacy on the group host. For a group just for you, use Grain’s group creation where available and verify that joining requires an invitation and that galleries are members-only. On Grain versions with `getGroupHost` and `createGroup`, operators configure `GROUP_HOST_URL` with an OpenSocial host that authorizes Grain to provision groups and advertises a handle domain.

**Sign out** removes the saved session and asks HUD to revoke it. **Manage Grain connection** offers a connection check and endpoint changes. BB requires standard TLS verification for the endpoint. The server discovers HUD's OAuth configuration and registers BB as a public client using the callback on the browser's BB origin. Only the BB server stores access and refresh credentials.

In a conversation, use `photos_list_recent` to find libraries and photo IDs, `photos_grain_settings` to check sign-in, and `photos_list_destinations` for the live audience and posting permissions. `photos_share_gallery` requires the user's explicit request for the ordered assets, title, words and audience. Pass the group DID or `profile` as `destination`, the returned account DID as `expectedAccount`, and the reviewed `expectedVisibility` for group shares. `profile` publishes publicly. Use `checkOnly: true` with the same gallery details to check an uncertain outcome. `grain_list_tools` discovers the server's MCP tools and `grain_call_tool` calls one with the current Grain session.

### View one photo in a conversation

Ask the assistant to look at a photo in Journal. The assistant finds it with `photos_list_recent` and sends a `photos_view` request with the exact library and asset IDs. When browsing Both Libraries, use the item's source library. Choices from the listing are available in that conversation for 15 minutes.

The request shows the photo preview and source library in the conversation. Choose **Allow view** to give the assistant that preview, or **Decline** to close the request. After approval, the assistant uses the receipt with the same library and asset IDs to retrieve the image. The card and receipt expire two minutes after the request opens. Each approval covers a single preview in that conversation. Sharing and uploading require their own authorization.

Photos uses the existing iCloud large or medium rendition, rechecks the ticket and image before delivery, and returns a JPEG up to 2,000 pixels on the longest side and 1 MB. The preview carries no embedded metadata. A changed or unavailable preview ends the request. Videos and photos with only an original are unavailable through this tool.

### Prepared original review contract

Sharing requests opt into iCloud's `refreshMissingPreviews: true`. A confirmed missing large and medium rendition can use a JPEG, PNG or WebP original. HEIC/HEIF, GIF (including still GIF) and other original formats are refused. Valid embedded EXIF orientation takes priority over CloudKit orientation; orientation is applied once. Originals never become gallery uploads directly. Ordinary thumbnail browsing does not request this fallback, and separately approved GPS record behavior is unchanged.

An original may precede edits or crops, so publication pauses for review of the actual prepared image. The server retains a single pending selection in volatile memory for five minutes, with at most 20 JPEGs totaling 20,000,000 bytes. Preparation and conversion run serially. Source requests/streams have a 30-second timeout, original GPS reads retain their five-second bound, and each native encoding attempt has a ten-second deadline. Disposal, cancellation or expiry releases the pending images and ends the share without uploading.

`galleryProgress({job})` can return `state: review`, a one-use `review` UUID, `expiresAt`, and fallback photo positions/dimensions. `galleryReviewImage({job, review, expectedAccount, library, ids, photo})` returns one held JPEG as base64 with its dimensions. `galleryReview({job, review, expectedAccount, library, ids, action: "approve" | "cancel"})` approves or cancels it. These RPCs accept authenticated BB clients only; interplugin callers are denied. There is no unauthenticated image URL. The ordered IDs and Grain account/endpoint must still match, and every fallback image must have been inspected before approval. Approval resumes the existing job using the exact bytes served for review; it does not download or encode again. Tokens cannot be replayed after approval, cancellation or expiry. Caption and destination remain bound to that immutable job; a changed draft needs a new preparation. `checkOnly` remains uncertain-publication reconciliation.

The agent equivalent is `photos_review_gallery`: `inspect` returns a supported JPEG image output for one position; `approve` or `cancel` completes the same pending job. `photos_share_gallery` returns the review state promptly instead of waiting indefinitely. Agents must show every fallback image and obtain the user's approval of those images before approving. The composer uses the same RPC rules, converts held JPEG bytes to local Blob URLs, and requires successful image loading before enabling approval. It revokes those URLs on replacement or unmount and resumes the existing job after approval. Prepared bytes are volatile; restarting BB invalidates the review. A page reload does not restore its review controls, and an unapproved preparation expires without publication.

## Verification

Run `npm run typecheck`, `npm run build` and `npm test`. The test suite uses generated files and synthetic Apple and MCP responses. The iCloud tests cover the shared session and stream generated files through its private rclone socket. Run the rendered review against disposable BB with `BB_REVIEW_BASE=http://127.0.0.1:PORT node test/rendered-review.mjs`. Use `BB_REVIEW_SIGN_IN_ONLY=1` for Grain sign-in, `BB_REVIEW_SHARING_ONLY=1` for destination selection, consent and sharing, or `BB_REVIEW_RECEIPTS_ONLY=1` for Recent shares. Each mode runs at phone and desktop widths. Live Apple sign-in and private Grain authentication must be verified with the respective account owner.

After installing the pinned development dependencies in both Photos and iCloud, run `node --import ../icloud/node_modules/tsx/dist/loader.mjs --test test/original-contract.integration.ts` from `plugins/photos` for the generated omitted-preview regression through iCloud's actual index, ticket and download implementations and both RPC contracts. No provider account or network access is used.

Run `BB_REVIEW_BASE=http://127.0.0.1:PORT node test/rendered-original-review.mjs` against a disposable BB with this checkout's Photos plugin installed for desktop/narrow review, image loading/error/retry, cancellation, expiry, account/selection binding, public approval, lost replies, receipt reconciliation and keyboard checks. The script intercepts provider-facing RPCs, uses generated JPEGs and blocks external traffic. `BB_REVIEW_ARTIFACTS` selects an output directory outside the repository; `BB_REVIEW_CHROME` can select an installed browser when Playwright's browser is unavailable.

Run `BB_REVIEW_BASE=http://127.0.0.1:PORT node test/rendered-journal-states.mjs` for filter focus, album navigation, the native month picker, a thumbnail ticket retry, and Journal loading, empty, partial and failure states. It uses the same disposable host and generated data.

Journal uses the BB 0.50.1 registry's Button, Input, Alert and Empty State from the package-local connection UI. The package-local Textarea follows the same tag in `components.json`. Its utility import uses the NodeNext `.js` extension. The filter keeps its Tab transition from the last option into the grid. The release-pinned Popover and Radio Group trial stayed open after that Tab press.

The Journal uses WebGL2, WebGL1 with instancing, or the HTML grid as browser capabilities permit. Its texture atlases default to a 64 MiB budget. The canvas uses a bounded backing resolution while the viewer can still load the full preview.

Set `BB_REVIEW_GPU_ONLY=1` for the canvas interaction and screenshot checks, or `BB_REVIEW_PINCH_ONLY=1` for the 10,000-item performance fixture at both viewport widths and CPU rates. Set `BB_REVIEW_PINCH_BASELINE=1` when running those measurements with an earlier HTML-grid build. The report includes the ANGLE backend, frame intervals, and traced main-thread tasks. Use `BB_REVIEW_ANGLE` to test another Chromium backend and `BB_REVIEW_WEBGL1=1` to exercise the WebGL1 path.

Set `BB_REVIEW_PINCH_ONLY=1` to benchmark two-touch pinch at 390×844 and Ctrl+wheel at 1280×900. The benchmark samples animation frames and long tasks at normal speed and 4× CPU throttling. Use `BB_REVIEW_PINCH_BASELINE=1` against the original build for the comparable adjacent-level sweeps. Set `BB_REVIEW_ARTIFACTS` to choose where the new build saves the mid-gesture and settled screenshots.

With **Personal Library** selected, the **…** menu also offers **Saved from**. Choose an app to browse its items, including older saves, or choose **All apps** to clear the app filter. The count, viewer and month navigation follow the filter. While BB is finding apps, counts can grow. Items without a usable app identifier remain in All Photos.
