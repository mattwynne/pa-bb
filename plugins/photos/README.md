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

Photos checks membership, posting permission and gallery visibility before uploading to a group. It reads the large or medium Apple preview on the BB server and prepares a JPEG up to 2,000 pixels on its longest side and 1,000,000 bytes. Photos strips EXIF metadata when it re-encodes. Photos writes the gallery and its photo records together. For a group it uses the group’s pool. For your public profile it uses your own atproto repository.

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

## Verification

Run `npm run typecheck`, `npm run build` and `npm test`. The test suite uses generated files and synthetic Apple and MCP responses. The iCloud tests cover the shared session and stream generated files through its private rclone socket. Run the rendered review against disposable BB with `BB_REVIEW_BASE=http://127.0.0.1:PORT node test/rendered-review.mjs`. Use `BB_REVIEW_SIGN_IN_ONLY=1` for Grain sign-in, `BB_REVIEW_SHARING_ONLY=1` for destination selection, consent and sharing, or `BB_REVIEW_RECEIPTS_ONLY=1` for Recent shares. Each mode runs at phone and desktop widths. Live Apple sign-in and private Grain authentication must be verified with the respective account owner.

The Journal uses WebGL2, WebGL1 with instancing, or the HTML grid as browser capabilities permit. Its texture atlases default to a 64 MiB budget. The canvas uses a bounded backing resolution while the viewer can still load the full preview.

Set `BB_REVIEW_GPU_ONLY=1` for the canvas interaction and screenshot checks, or `BB_REVIEW_PINCH_ONLY=1` for the 10,000-item performance fixture at both viewport widths and CPU rates. Set `BB_REVIEW_PINCH_BASELINE=1` when running those measurements with an earlier HTML-grid build. The report includes the ANGLE backend, frame intervals, and traced main-thread tasks. Use `BB_REVIEW_ANGLE` to test another Chromium backend and `BB_REVIEW_WEBGL1=1` to exercise the WebGL1 path.

Set `BB_REVIEW_PINCH_ONLY=1` to benchmark two-touch pinch at 390×844 and Ctrl+wheel at 1280×900. The benchmark samples animation frames and long tasks at normal speed and 4× CPU throttling. Use `BB_REVIEW_PINCH_BASELINE=1` against the original build for the comparable adjacent-level sweeps. Set `BB_REVIEW_ARTIFACTS` to choose where the new build saves the mid-gesture and settled screenshots.

With **Personal Library** selected, the **…** menu also offers **Saved from**. Choose an app to browse its items, including older saves, or choose **All apps** to clear the app filter. The count, viewer and month navigation follow the filter. While BB is finding apps, counts can grow. Items without a usable app identifier remain in All Photos.
