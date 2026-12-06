# Email Export

Export one explicitly selected Gmail or Fastmail message to a searchable PDF in the invoking BB thread’s server storage. The PDF includes the original message headers available in MIME, the authenticated mailbox, the provider message ID, the retrieval time in UTC, the original MIME SHA-256, and the rendering method. Original attachments remain separate.

## Install from a PA checkout

Use BB 0.50.1 or later on a supported Linux BB server. Install Email Export and the provider plugin you use from a checkout containing the export RPCs. For an existing provider connection, use the supported update path for that installation. Email Export has no connection settings and needs no extra OAuth scopes, account credentials or Xero connection.

```sh
npm ci --prefix plugins/email-export
bb plugin install ./plugins/email-export
```

For Gmail, use a connected PA Google Workspace account. For Fastmail, use a connected PA Fastmail MCP account and its separately configured JMAP mail token for the primary personal mailbox. Before requesting export, select the exact email through a recent Fastmail search or read. The provider compares the cached MCP email ID, conversation, RFC Message-ID and receipt time with one live JMAP `Email/get` before it reads the returned blob. Evidence expires after ten minutes or a connection change.

HTML rendering uses the system Google Chrome package and bubblewrap at the standard PA Linux paths. The BB server process must be able to start them as a non-root user with unprivileged user, PID and network namespaces. Chrome must report an active namespace and seccomp sandbox before receiving message content. The plugin uses a fresh offline browser context in a separate filesystem and network namespace, disables page scripts, and strips external and local-file references from the email.

## Agent tool

Call `email_export_pdf` only for a user-requested export of one specified message. Gmail takes the exact connected mailbox address and Gmail message ID. Fastmail takes the exact authenticated JMAP login or primary account ID and the exact email ID seen through Fastmail MCP.

```json
{"provider":"gmail","account":"mailbox@example.test","messageId":"18abcdef"}
```

```json
{"provider":"fastmail","account":"u1234abcd","messageId":"Mexample"}
```

A successful receipt includes `path` relative to current thread storage, `absolutePath` on the BB server, the PDF byte length and SHA-256, `source`, `exportMethod`, image counts, page count and `verified`. The tool verifies the provenance and body text with an independent PDF reader before publishing, and reads back the stored bytes. It returns a categorized failure for missing access or evidence, identity mismatches, missing or malformed messages, limits, cancellation and rendering or storage failures.

The HTML method retains supported text, tables, inline formatting and eligible PNG/JPEG images from the selected MIME branch. Remote images, sender-supplied data URLs, active content, linked styles and original file attachments are excluded. The tool reports the number of omitted image elements. When HTML fails, it uses the original plaintext alternative when it can verify the rendering and reports why it used the fallback. The browser-independent plaintext path uses the built-in PDF font. Text outside that font’s character set requires sandboxed Chrome and suitable installed fonts. Image-only messages without usable original text cannot produce a verified searchable export.

The original is limited to 4 MiB, each decoded body to 768 KiB, and each inline raster to 512 KiB and 4 megapixels. The PDF is limited to 12 MiB and 60 pages. Only one export runs at a time per BB server. The provider RPCs are private, versioned and restricted to plugin ID `email-export`. They return bounded MIME only to that server-side caller. The tool does not send, file, archive or transfer the PDF or the email.

## Verify with synthetic data

From the repository root, install each affected package’s dependencies. Build Fastmail and Google Workspace before running the combined test suite.

```sh
npm --prefix plugins/fastmail run build
npm --prefix plugins/google-workspace run build
npm --prefix plugins/email-export run build
npm --prefix plugins/email-export run typecheck
EMAIL_EXPORT_REQUIRE_CHROME=1 npm --prefix plugins/email-export test
```

The suite exercises both provider adapters through built BB plugin handlers with synthetic messages and no Xero connection. It checks the Chromium sandbox, namespace isolation, blocked script and resource loads, PDF text and source metadata, and storage publication. Without `EMAIL_EXPORT_REQUIRE_CHROME=1`, an unavailable sandbox allows the tests to exercise and report verified plaintext fallback instead.

Initial verification ran the provider fixtures and Chrome tests on Linux. A disposable BB 0.50.1 instance loaded all three packages and refused direct client calls to both private RPCs. Docker and production service-manager confinement require separate verification.
