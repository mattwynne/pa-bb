# iCloud for BB

The iCloud plugin gives BB on Linux direct access to iCloud Drive. It provides protected Apple login and two-factor authentication, folder browsing, host-managed local mirrors, and two-way background sync on a one-minute scheduler. Setup, operation, and tests run on Linux without Apple's native client. Install it separately:

```sh
bb plugin install icloud@pa-for-bb
```

Follow the [setup and recovery guide](docs/setup.md). No folder syncs until **Enable sync** is confirmed. Use a disposable folder for the first live test. Use the [Photos plugin](../photos/README.md) to browse or download iCloud Photos with this Apple session. iCloud Drive selection is per folder.

## Per-folder sync controls

In an authenticated BB session, run `bb icloud folder list --json` to find
the configured mirror ID. Use `bb icloud folder status --folder-id <id> --json`
to inspect that mirror. The CLI supports `pause`, `resume`, `retry`, and
`continue-interrupted`, and `create-fresh-mirror`. Each requires the user's explicit request for the
exact folder and action. Agents use `icloud_folder_control` with the exact
`folderId` and the matching action (`continue_interrupted` for continuation).
Mirror IDs distinguish even folders with identical names.

Pause lets an active sync finish and stops future scheduling. Resume requires
an initialized folder that is paused or waiting for explicit Resume after
reconnection. Retry applies to an eligible initialized failed mirror. If an
ordinary automatic retry is already scheduled, use Pause first to take manual
control. Resolve capacity or configuration issues before requesting Retry.

`bb icloud folder continue-interrupted --folder-id <id> --json` uses the same
recovery operation as **Continue interrupted sync** in Settings. An initialized
failed mirror with a `rebuild` blocker can enter the checks. Continuation
requires verified saved checkpoints and conflict-copy evidence before launching
one ordinary sync. A native resync-required abort with no saved overlay heads
fails that evidence check and stays stopped. Scheduling retains its prior
setting. Use Settings to inspect initial setup blockers.

`bb icloud folder create-fresh-mirror --folder-id <id> --json` (agent action
`create_fresh_mirror`) is for an initialized mirror with a verified deletion
safety stop on the iCloud listing, after the user confirms the deletions were
intentional. It keeps the previous mirror and unsent edits separately and
downloads current iCloud files into a new mirror. Older generic failures can
use ordinary Retry to get a current classification. A previous exit code of 1
alone gives no evidence of a deletion safety stop.

Read status on the original mirror ID to check both identities. The old
`folder` should be `retained` and its `replacementId` should match the
`replacement.id`. Confirm the new mirror is initialized with a successful
sync time and clear failure and blocker fields. A failed or incomplete
download can also have a replacement ID. After an uncertain dispatch, use
this status read before taking further action.

`ok: true` (CLI exit 0) means the control returned a folder status. A retry or
continuation can return `phase: failed`, and Pause can return `phase: running`
while an admitted sync finishes. For successful continuation, look for `ready`
or `paused`, a clear failure and blocker, and a recorded `lastSuccess` for that
run. A refused control returns `ok: false` with a bounded error code. If dispatch
is uncertain, read status for the same mirror before taking further action.
Never repeat automatically. The `folder_control/<action>` diagnostic records a
bounded failure category. Sync failures use the existing stage and run diagnostics.

## Local-path maintenance

`bb icloud maintenance status --json` reports whether a maintenance hold
has closed admission and whether admitted work has drained. For an authorized
window, use `maintenance pause` and `maintenance restore` with the same
fresh `--run-id` UUID. The [maintenance skill](skills/icloud-maintenance/SKILL.md)
describes the run, drain checks and recovery.

For other PA plugins, put rollout controls on BB's existing authorized CLI
surface and reuse the plugin's own admission and recovery state. Persist a
single run identity with the prior enablement, serialize competing controls,
and report the admission fence separately from work already in flight. Keep
status read-only and bounded. On restore, recheck eligibility, write the
receipt with the state change, and use read-back to reconcile an uncertain
result. Exercise cancellation, concurrent requests and recovery using
generated fixtures before using a new control on live data.

## Local mirror file access

The host-verified Obsidian plugin can use the mirror file RPCs at the current
selection revision for an initialized, admitted mirror. The file contract
advertises `mirrorFileAccessVersion: 1`. It uses bounded relative paths, Base64
file bytes, SHA-256 versions, operation IDs and conflict evidence. The consumer
chooses which paths are notes, which directory marker to look for, and how to
interpret the returned bytes.

`mirrorChildren` enumerates immediate directories and regular files without
reading their contents. `mirrorFindDirectories` finds directories containing
a caller-supplied marker directory and skips the supplied excluded names.
Both pin directory handles and use no-follow traversal. Scans are bounded by
time and entry count. Access failures, cancellation and limits report
incomplete coverage. Results use only mirror-relative names.

## Reading one file from iCloud

When a folder's local copy is missing a file, or its mirror is paused or
failed, an agent can still read the current iCloud copy of one configured
folder. `icloud_list_cloud_files` lists one level by exact mirror ID, with
an optional subfolder and case-insensitive name filter, newest first.
`icloud_fetch_cloud_file` copies one exact file of up to 64 MiB into the
current thread's storage. It returns the thread-relative path, size,
modification time and SHA-256, and writes a `.provenance.json` beside it.

Both tools are read-only. They use the owned rclone daemon's listing and
file-serving endpoints. They do not use a native sync turn, the mirror
files, baselines, listings, locks, receipts, retry or recovery state, and
they never change enablement. Each read first checks the existing account
binding and, where recorded, the folder identity; it never creates either
binding. Reads are refused during a maintenance hold, while exclusive
mirror file access is held, while another fetch is running, or for a
retained folder (use its replacement ID). A maintenance pause cancels an
in-flight fetch. Paths must be exact relative names. Empty, `.`, `..`,
hidden and control-character segments are refused. A name with several
matching entries is `ambiguous` and nothing is copied. Bytes stream to a
private partial file, which is verified on disk and then checked against a
fresh listing. Only then is the file published, without replacing any
existing file. Any failure removes what the attempt created.
The `cloud_file_list` and `cloud_file_fetch` diagnostics record only a
bounded failure category, never names or paths.

## Architecture

`core/ports.ts` defines `CloudProvider` and `StateRepository`. `core/service.ts` owns consent, connection/challenge state, selected folders, pause/resume, failure state, overlap prevention, restart handling and explicit fresh-mirror recovery. It knows no rclone flags, config fields, remote syntax or exit codes.

`adapters/rclone-cloud-provider.ts` delegates enumeration, comparison and two-way updates to stock rclone bisync. `rclone-process.ts` owns process lifecycle, encrypted configuration, separately protected keys and the private Unix socket. `server.ts` drives the core through authenticated HTTP forms, typed non-secret RPC and a durable BB schedule. Login credentials and 2FA codes are not agent tools or RPC inputs.

## Photo library RPCs

The host-verified Photos plugin can discover personal and shared libraries with
`photoLibraries` and start or refresh a library index with `photoIndexStatus`.
`photoAssets` returns up to 200 rows ordered by capture date, and `photoMonths`
gives offsets for months with known capture dates. Dates without a capture
timestamp sort before dated rows in oldest-first order and after them in
newest-first order. `photoAlbums` returns smart albums, user albums, and folders.
User and smart album pages can read Apple live. Album counts can be unknown
until an album is opened, and month offsets are available for All Photos.
The library lists visible assets. Previously hidden or deleted rows are
removed as Apple reports their changes.

The background scan writes the newest pages first to the plugin's scoped SQLite
database. Each page commits with its resume rank. The first page's CloudKit
token lets the reader catch up after the rank scan. Subsequent polls refresh
using the saved change token, at most once per minute after a successful refresh.
Rank overlap and a final count check detect changes that could leave gaps in a
full scan. Missing or expired tokens can require another full scan. Metadata
is bound to the Apple account, and the newest indexed pages are readable while
the scan runs. SQLite stores asset metadata and CloudKit cursors. Short-lived
signed resource links are kept in a bounded memory cache.

`photoVersionTickets` returns reusable opaque tickets for available thumb,
medium, large, and original resources. Tickets issued for a version last at
least ten minutes. The local `/photo-version` route streams up to six concurrent
downloads, refreshes rejected signed links once, and uses Apple's media type
or the resource's declared type when the CDN sends a generic type. Resource
sizes and available versions come from Apple. For selected sharing preparation,
callers can set `refreshMissingPreviews: true` on `photoVersionTickets`.
Missing selected previews or uncached assets trigger bounded asset and master
metadata lookups. The refreshed snapshot is cached for up to one minute and
invalidated by index changes. Deleted records suppress tickets; missing or
incomplete records fail preparation safely. Omitted resource fields preserve
known metadata; a refreshed pair with no usable rendition returns a null ticket.
Use the same opt-in on subsequent
medium or original requests to use the refreshed metadata. The optional
`originalOrientations` result maps each selected ID to an EXIF orientation (1–8)
or null. It prefers the master's original orientation, then the asset's. A
consumer preparing an original should use embedded EXIF when present, otherwise
this value, and apply orientation once. It must not rotate twice when they
disagree. Ordinary callers omit the option and retain the existing behavior.
The existing browse and `/photo-download` APIs remain available.

The reader decrypts a read-only snapshot of the saved rclone config and uses
rclone's cached CloudKit endpoint. CloudKit database requests are serialized
and honor Apple's `Retry-After`. Download requests to Apple carry no session
cookies. Photos accesses its own scoped tables and never needs the Drive
worker's mirror lock or control socket. Account changes and maintenance pause
admission and cancel the affected photo work. On a rejected Apple session,
the reader checks the saved session once and asks for a reconnect if the
session still fails. Reconnect is handled by iCloud Settings. Logs contain
operation names and fixed failure categories.

The CloudKit wire format was cross-checked against [rclone's iCloud
backend](https://github.com/rclone/rclone/tree/v1.75.2/backend/iclouddrive) and
[icloud.js](https://github.com/foxt/icloud.js).

The read-only `diagnostics` RPC keeps successful sync summaries for seven days and failures/interrupted runs for 30 days, with independent capacity budgets so healthy traffic cannot evict errors. Responses default to a latest-20 page; older pages and errors-only queries remain available. Summaries include timings, safe counters and bounded failure evidence, never folder names, paths or provider messages. History storage failures are reported separately and never cause a provider retry. Legacy backup stages remain readable in old summaries. A separate private rotating rclone trace keeps projected native activity, counters and recognized error categories for future bisync attempts: **four files of at most 1 MiB each**, oldest replaced automatically. Read it without starting sync using `bb plugin rpc call icloud rcloneLogs --json`. Raw messages, filenames, credentials and provider payloads are not stored. Trace failures never fail or retry a provider operation. See [diagnostics](docs/setup.md#diagnostics).

Other integrations can call the read-only `inventory` RPC or use
`icloud_list_local_folders`. It returns names, stable mirror identifiers, local
file availability and the last successful host sync. `lastSuccess` records when
the host sync operation completed. Null means no successful sync is recorded.
Report the timestamp in the user's timezone alongside the actual state and any
errors. Edit access requires separate source admission. Retained previous mirrors remain listed
separately and never sync again.
[Obsidian](../obsidian/README.md) connects initialized mirrors separately for
whole-vault read and write access.

Version **0.3.2** introduced a narrow, host-verified PA updater Pause reservation.
The updater is now retired, but iCloud retains its durable `pa-update-pause-v1`
state and reservation RPC compatibility for existing installations. A saved hold
still blocks scheduling and ordinary Enable/Retry/Rebuild; deleting updater
source does not release it. Settle any outstanding updater operation and verify
`status.updatePause.jobId` is null before retiring an installed updater. Do not
clear the stored hold or auto-resume folders to bypass recovery. User Pause,
failed-folder state, account and local mirror authorization remain unchanged.

## Filesystem mirror cutover

The producer advertises `mirrorAccessVersion: 3` and a `filesystem` state for
each mirror in status. The mirror file RPCs use the existing durable selection
revision. Only host-verified Obsidian can call
`mirrorDirectory({ mirrorId, revision })` for a configured, initialized mirror.
The RPC verifies the local binding and returns the directory only to that
caller. Inventory and diagnostics omit the directory. Paused or disconnected
mirrors can still serve local data when their binding and recovery state are sound.

For index authorization, host-verified Obsidian calls
`mirrorDirectoryCapabilities(null)`. The reply is `{ mirrorDirectoryGrantVersion: 1 }`
when the runtime exists and `{}` otherwise. Older producers report `unknown_method`;
other errors are surfaced as capability-check failures.

Only host-verified Obsidian can call `mirrorDirectoryGrant({ mirrorId, revision })`,
with the same numeric revision and readiness and durable handoff checks as
`mirrorDirectory`. The grant returns exactly `{ directory, rootDev, rootIno }`.
The identity fields are canonical unsigned decimal strings from the existing
stored binding checked against exact filesystem IDs. The grant does not create,
repair or replace a binding. Root and baseline IDs outside JavaScript's safe
integer range are refused even on an exact match: legacy storage may have
rounded them at registration. The index consumer must verify the identity of
the same opened root handle it traverses. A missing capability or refused grant
must not authorize a path-only index. `mirrorAccessVersion: 3`, the old path-only
RPC, and the existing storage format are unchanged.

1. Apply the producer and consumer as a coordinated update. Pause and drain
   current work before reload and verify source selections with both versions.
2. Keep legacy access on mirrors marked `legacy_pending` or `legacy_conflict`.
   Let existing journaled application and native sync settle acknowledged saves.
   Inspect and resolve conflicts through the existing recovery workflow. A paused
   or disconnected mirror may remain on coordinated file access while an acknowledged save awaits sync.
3. The first successful directory lookup by the upgraded consumer retires legacy
   writes for that mirror. This durable switch waits for acknowledged heads,
   unresolved records and entered writers to clear. Historical receipts remain
   available through the file contract. The consumer writes through its authorized
   directory after cutover.

The handoff retains the original storage layout and retention rules for
pending saves, conflicts, interrupted operations and receipts. The paired
upgrade preserves receipt identities issued before the switch to file bytes.
Mixed producer and consumer versions fail the capability check. If a rollout
fails, keep the maintenance hold active while reviewing the reported state.

## Sending changes

Obsidian calls `pushChange` after a durable note save. iCloud checks for the
saved base on the cloud and the exact saved bytes locally. A private snapshot
supplies the native copy if the receipt still matches the source path. Once
captured, the snapshot remains usable if Obsidian renames the source. The native queue covers checks, transfer and readback together.
Renames and conflict resolutions go through the next ordinary scan. A failed
readback leaves the push unconfirmed and preserves the local receipt.

The one-minute stock `rclone bisync` scan pulls changes made elsewhere and repairs
anything a push missed. When both sides changed a file, bisync compares the bytes.
Identical copies, such as a file BB just pushed, settle without a conflict.
Different copies are kept as `.icloud-conflictN` and `.bb-conflictN`, and
Obsidian's conflict tools resolve them. Native bisync excludes the exact mirror UUID staging pattern on direct mirrors.
The previous staging pattern remains excluded for interrupted saves that left a file behind.

Known limits and open problems are written up in [docs/problems](docs/problems/README.md).

## Coordinated upgrades

Update iCloud and Obsidian together to builds that support the mirror file contract. Record which plugins and sources were enabled. Disable Obsidian, use iCloud's supported Pause controls, let active sync finish, then disable iCloud. Keep **both plugins disabled until both code updates/reloads have fully completed**, including stabilization. Enable iCloud first and check local readiness, then enable Obsidian if it was previously enabled. Resume only the sources that were enabled before maintenance. Keep previously disabled plugins disabled.

Existing vault selections, source identities, baselines, receipts and recovery copies are preserved. If an update or startup fails, keep both plugins stopped and preserve their files for inspection and a corrected update. Do not clear baselines or locks, force resync, or load an old binary after the new storage format has been admitted.

## Host requirements and security

- BB 0.49+, Node.js 22+, and stock rclone **v1.76.1** (v1.76.0 and v1.75.2 remain supported), provisioned by the operator according to [ADR 0001](../../docs/adrs/0001-provision-rclone-on-the-pa-host.md). Detect rclone on PATH or the ordinary Unix installation locations. The plugin never installs packages or invokes sudo. The [reusable Ansible manifest and role](../../provisioning/README.md) track host dependencies; infrastructure projects consume a pinned revision rather than copying the installer.
- A Linux host with `/usr/bin/flock` from util-linux, mounted procfs exposing child-process metadata to BB's service user, persistent writable plugin storage and private Unix socket support. Other operating systems are unsupported. The socket path must fit the platform limit; an excessively long allocated storage path is refused.
- Storage is derived from BB's scoped plugin database location, outside installed code. Configuration, keys, caches, baselines and mirrors occupy separate subdirectories. Legacy recovery copies remain separate and untouched. Credential configuration uses rclone's native authenticated encryption, not password obscuring alone. Keys and the key-reader helper have protected permissions and are separate from the encrypted configuration.
- The key-reader helper sends its value to rclone through a private pipe. Passwords, codes and tokens never become process arguments, environment values or BB log fields. Inherited rclone/BB/provider environment values are excluded. Raw subprocess stdout/stderr and provider error text are not logged or shown to the agent.
- The socket is in a service-user-owned 0700 directory and is chmodded 0600. No network rclone listener or proxy to its general API is exposed. BB plugins and agents with unrestricted host execution remain full-trust code; these permissions are not an isolation boundary against the same operating-system user or root.
- Baselines and credentials survive reloads. An operating-system lock prevents overlapping workers; command children inherit it, so a parent crash cannot release exclusivity while an old transfer is still alive. Procfs child inspection lets a replacement generation defer to a live predecessor without signalling it or replacing its lock/socket paths. A recorded interrupted initialized sync remains visible and takes the ordinary native recovery path on the next enabled run.

## File behaviour and limits

Both conflicting edits are kept with numbered `icloud-conflict`/`bb-conflict` suffixes. Renames propagate as creation plus deletion. Normal initialized runs retain rclone's 50% maximum-deletion check and final listing checks and use stock rclone's default retries with `bisync --resilient --recover --max-lock 2m`. They never use force, automatic forced resync, bypass deletion checks or `--inplace`. Initial preparation uses resync only for a new empty local mirror with no existing baseline. When one side edits a file and the other deletes it, stock bisync may recreate the deleted file without a conflict copy. This layer does not detect cloud deletions independently; accepting an inspected incoming absence is not a general cloud-delete operation.

Obsidian can request cleanup of a single numbered BB copy whose live bytes
match its canonical note. When the copy lives in iCloud, cleanup requires
matching cloud bytes and an unchanged entry on both sides of the native
baseline. `baseline_required` means the copy needs a successful ordinary scan
before a new cleanup attempt. `native_bisync_pending` means mirror removal was
verified and an ordinary scan still needs to propagate it. Verification reads
the selected cloud folder directly. If a later sync brings back a changed copy,
inspect the candidates again.

For recovery, the worker stores a private
`orphaned-conflict-recovery/<recoveryId>.json` file in its data directory,
outside the mirrors and baselines. It contains the original relative paths,
SHA-256 and exact removed bytes in the `bytes` field as base64. The worker keeps
up to 64 archives and refuses further cleanup at capacity. An operator can
recover the bytes to an external file and retire an archive deliberately.

**Sync is not a backup or an Undo feature.** From 0.1.10 onward, BB does not take whole-folder recovery copies, download file bodies for backups or run separate before/after cloud listings. Each attempt delegates directly to native bisync. Overwrites and deletions can propagate to both sides without a historical version being saved. There is no new automatic native backup-directory policy replacing the retired layer. Use a separate backup if recovery of arbitrary changes is required.

Previously saved `backups/` files are not deleted, pruned, validated or used as a sync precondition. Their old 30-day/1 GiB policy no longer runs. Capacity and unresolved recovery blockers stay visible until the corresponding checks pass. Coordinated file saves retain the affected file’s previous version. Private overlay bytes and previous versions live outside synced mirrors under the same inherited native-owner flock as bisync. A durable local save is visible to coordinated reads immediately, including while bisync runs; it does not prove delivery to iCloud. Pending bytes allow 64 MiB/256 paths globally and 16 MiB/128 paths per mirror. Separate previous-version recovery allows 64 MiB; definite compact receipts allow 32,768 rows/64 MiB and retain the 30-day UUID replay fence. Uncertain references cannot be silently pruned. Capacity refuses new writes before publication. See the [note save and restoration contract](../obsidian/README.md#source-and-save-guarantees).

Initial and ordinary bisync runs each have a 2 GiB transfer allowance. Checkpoint recovery’s final content check has its own 2 GiB allowance and reads the whole mirror on both sides. Sync uses two transfers/checkers, 4 MiB buffers, an 8 MiB/s bandwidth limit and a 256 MiB Go soft memory limit. Ordinary native bisync has no total command deadline; initial preparation retains its twenty-minute limit, and explicit interruption retains bounded graceful shutdown; the removed wrapper's five-minute listing limit is no longer part of the sync path. Large folders or burst edits may still exceed native limits or encounter provider failures. This change removes extra work, not all possible slow syncs.

Folder browsing and selection remain available during background sync. Enabling another folder during a run queues its preparation for the worker's next turn; it never starts a second concurrent sync. During background sync, **Pause** saves immediately, lets the current run finish, and prevents further runs without clearing failures or recovery state.

The read-only `status.maintenance` RPC reports whether all folder scheduling is paused by folder settings or a maintenance hold. Its `active` field covers native turns, queued and local note operations, searches and overlay maintenance. `ready` requires paused admission and idle work. Check the CLI status for a matching durable hold, and use existing controls for other note-writing clients. Native shutdown can interrupt work that is still draining.

Pause/resume preserve an established baseline. Disconnect removes stored password/session credentials and pauses syncing without removing local folders or legacy recovery copies; it does not revoke Apple device trust. The encrypted account binding remains so retained local files cannot accidentally be sent to a different Apple account. To use another account, an operator must separately archive/reset the installation rather than mixing mirrors.

Folder-specific failures keep the last successful timestamp and use a bounded retry budget. Shared transport or service failures use one persistent account backoff capped at 15 minutes, with harmless rechecks until service returns. A validated HTTP 421 is evidence of provider rejection and prompts a connection recheck. A verified same-account sign-in can restore scheduling for enabled folders with a recorded source identity. Explicit pauses, Disconnect and existing safety blockers keep their effect. Every cloud write requires the bound account and exact provider folder identity. Use **Retry sync** after correcting an eligible folder-specific failure. Retry runs ordinary native checks and preserves the baseline.

A disabled interrupted mirror with a pending file application stays fenced across plugin restarts. Its existing **Retry sync** control first checks the original source/baseline identity, every retained head's exact filesystem checkpoint, intact pending bytes and matching save receipt, and absence of staged files, journals, conflicts and uncertain legacy records. Only provably unapplied initial heads can be applied through the existing conditional journaled save path before ordinary sync resumes. Any changed or ambiguous evidence leaves recovery stopped; Retry never chooses a conflicting version, clears a journal, replaces a baseline or forces resync. A broad application warning alone is not evidence that publication failed. Application diagnostics include allowlisted `application_stage` and `outcome` fields at the handled boundary, without exception messages, paths or file bytes. Stages identify reconciliation, observation, conflict capture, stage writing, journaling, publication and checkpoint completion. Outcomes distinguish `unapplied`, `applied`, `conflict` and `uncertain`; an unapplied observation is not permission to replay (a stage or journal may still remain). Publication/checkpoint failures stay uncertain unless the durable checkpoint completed. These diagnostics cannot reconstruct an old exception's cause and never weaken the existing evidence-checked Retry gate.

Critical sync-record failures and ambiguous initial preparation never force a resync. Their confirmed **Create fresh mirror** path downloads current iCloud data into a different local folder and keeps the old folder and unsent edits separate; it does not merge or repair them. After an abrupt native transfer termination, rclone can preserve a non-empty bounded `<name>.<8-hex>.partial` file alongside the recovered full object. The plugin does not delete potentially unique evidence. See [recovery](docs/setup.md#recovery).

## Tests and verification

```sh
npm install
npm run typecheck
npm test
# Stock-rclone scenarios and process tests against generated local data:
RCLONE_TEST_BINARY=/path/to/rclone-v1.76.1 npm test
# After installing in an isolated running BB:
BB_REVIEW_BASE=http://127.0.0.1:PORT node test/rendered-review.mjs
```

Without `RCLONE_TEST_BINARY`, real-binary scenarios/process tests are explicitly skipped; a default pass is not provider proof. The Linux native suite uses stock rclone with an alias to generated local data. It tests native bidirectional edits, conflicts, deletion limits, interruption, locks and unchanged preservation of legacy recovery data. Adapter/host tests also prove that synchronization emits only bisync, missing baselines remain blocked, authorization expiry remains bounded and other blockers survive reload.

Native sync delivery evidence is recorded in [iteration 013](../../docs/plans/013-icloud-bisync-retry-classification.md); the original coordinated note boundary is recorded in [iteration 006](../../docs/plans/006-obsidian-vault-reading.md#release-evidence), and continuous local access, recovery and paired-update evidence in [iteration 015](../../docs/plans/015-icloud-continuous-note-access.md). Historical evidence and superseded whole-folder-backup behaviour remain in [008](../../docs/plans/008-incremental-icloud-recovery.md), [009](../../docs/plans/009-icloud-sync-diagnostics.md), [010](../../docs/plans/010-icloud-history-retention.md) and [011](../../docs/plans/011-rclone-first-icloud-recovery.md). Controlled rendering/generated filesystem tests do not prove real Apple expiry recovery or a phone-to-BB edit round trip.
