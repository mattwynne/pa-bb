# Photos for BB

Browse iCloud Photos and download selected originals. Share Journal galleries privately to a Grain group and use Grain photo tools in BB conversations.

## Install

In a PA for BB checkout, run `npm ci` in `plugins/photos`, then `bb plugin install .` from that directory. Open **Settings → Installed plugins → Photos**. BB 0.50.1 or later is required.

### iCloud Photos

1. Enable the [iCloud plugin](../icloud/README.md) version 0.3.3 or later.
2. If needed, connect your Apple account in **iCloud** settings. On a trusted Apple device, enable **Access iCloud Data on the Web** and follow any approval prompt.
3. Return to **Photos** and choose **Browse library** to open a personal or shared library and its albums.

Photos uses the Apple session managed by iCloud. The iCloud plugin provides read-only album listings and streams individual originals to the browser. JPEG, PNG, GIF and WebP files up to 20 MiB can be previewed. Other files are available as original downloads. Each Live Photo component that rclone returns is shown separately. If Apple expires the session or browsing stops working, open **iCloud** settings to reconnect.

### Journal

Open **Journal** from BB’s navigation to see the whole library, newest first. On your first visit, iCloud gathers the library in the background and Journal shows photos as they arrive. Scroll to browse, jump to a month using the date picker or timeline, or open **Albums**.

Journal requires the iCloud plugin’s indexed Photos library and image versions. It loads Apple’s previews and keeps a bounded cache in this browser. The original download and preview controls are available in Photos settings.

Select up to 20 photos in order and choose **Make a gallery**. Add a title and optional description. The compose sheet names the private group from **Photos → Journal sharing**. When the audience and photos are right, choose **Share with [group]**. Journal keeps the selection until Grain confirms the share.

Photos checks membership and private posting support before uploading. It reads the large or medium Apple preview on the BB server and prepares a JPEG up to 2,000 pixels on its longest side and 1,000,000 bytes. Photos strips EXIF metadata when it re-encodes. All gallery and photo records go to the group's private pool in one write.

If BB cannot confirm a share, choose **Check share status** or look for it in the group in Grain. BB checks the private group feed and keeps the attempt pending until it can confirm a match. A clear validation refusal reports that nothing was posted.

**Recent shares** in Photos settings shows the date, photo count, outcome, and operation ID for up to 20 recent operations. Use `photos_share_receipts` with an operation ID to read the matching stage timings, HTTP statuses, byte bands, and safe error details. The history is stored locally and includes status checks.

### Grain MCP

1. In Photos settings, save the full HTTPS URL of your HUD server's Streamable HTTP MCP endpoint.
2. Choose **Sign in to Grain** in Photos settings. If the browser doesn’t open, select **Open Grain sign-in**. Complete sign-in in the Grain tab, then return to BB and check your account handle in Photos settings. Select **Cancel** in Photos settings to end a pending attempt. If BB asks for HTTPS, reopen Photos settings using your BB server’s HTTPS address.
3. Under **Journal sharing**, save the handle of a members-only Grain group you belong to. Add its DID if you have it.

**Sign out** removes the saved session and asks HUD to revoke it. **Manage Grain connection** offers a connection check and endpoint changes. BB requires standard TLS verification for the endpoint. The server discovers HUD's OAuth configuration and registers BB as a public client using the callback on the browser's BB origin. Only the BB server stores access and refresh credentials.

In a conversation, use `photos_list_recent` to find libraries and photo IDs, and `photos_grain_settings` to check the account and destination. `photos_share_gallery` uses the same private pipeline as Journal. It requires the user's explicit request for the exact ordered assets, title, words and destination. Use `checkOnly: true` with the same gallery details to check an uncertain outcome. `grain_list_tools` discovers the server's MCP tools and `grain_call_tool` calls one with the current Grain session.

## Verification

Run `npm run typecheck`, `npm run build` and `npm test`. The test suite uses generated files and synthetic Apple and MCP responses. The iCloud tests cover the shared session and stream generated files through its private rclone socket. Run the rendered review against disposable BB with `BB_REVIEW_BASE=http://127.0.0.1:PORT node test/rendered-review.mjs`. Use `BB_REVIEW_SIGN_IN_ONLY=1` for Grain sign-in, `BB_REVIEW_SHARING_ONLY=1` for private gallery sharing, or `BB_REVIEW_RECEIPTS_ONLY=1` for Recent shares. Each mode runs at phone and desktop widths. Live Apple sign-in and private Grain authentication must be verified with the respective account owner.

The Journal uses WebGL2, WebGL1 with instancing, or the HTML grid as browser capabilities permit. Its texture atlases default to a 64 MiB budget. The canvas uses a bounded backing resolution while the viewer can still load the full preview.

Set `BB_REVIEW_GPU_ONLY=1` for the canvas interaction and screenshot checks, or `BB_REVIEW_PINCH_ONLY=1` for the 10,000-item performance fixture at both viewport widths and CPU rates. Set `BB_REVIEW_PINCH_BASELINE=1` when running those measurements with an earlier HTML-grid build. The report includes the ANGLE backend, frame intervals, and traced main-thread tasks. Use `BB_REVIEW_ANGLE` to test another Chromium backend and `BB_REVIEW_WEBGL1=1` to exercise the WebGL1 path.

Set `BB_REVIEW_PINCH_ONLY=1` to benchmark two-touch pinch at 390×844 and Ctrl+wheel at 1280×900. The benchmark samples animation frames and long tasks at normal speed and 4× CPU throttling. Use `BB_REVIEW_PINCH_BASELINE=1` against the original build for the comparable adjacent-level sweeps. Set `BB_REVIEW_ARTIFACTS` to choose where the new build saves the mid-gesture and settled screenshots.
