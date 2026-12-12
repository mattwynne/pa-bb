# 051 — Mail: one operation, every front door

**Status** · Delivered and running on local-path BB. Follows [048](048-gtd-actions-and-plugin-requests-one-operation.md).

Every user operation on a Project's saved email conversations now has one operation function in `application/correspondence-operations.ts`. Its RPC method, its agent tool and the panel each parse, call that function and format the answer. `server/correspondence.ts` only builds the operations and registers their doors. Calls to Fastmail, Google Workspace and MsgVault go through ports whose adapters are in `adapters/`. Nothing a person, an agent or Inbox Zero sees changed, apart from the removal of one RPC method nothing called. The rule is set out in [ADR 0014](../adrs/0014-one-operation-every-front-door.md).

## Why

[048's table](048-gtd-actions-and-plugin-requests-one-operation.md#handlers-today) left 6 of 9 Mail RPC handlers holding logic. Three of the seven Mail tools did too, which the table did not count. The mail-status lookup, shared by the Project and Area doors, was a closure in the registration module.

The "9" counted the 8 methods `server/correspondence.ts` registered and `readAreaMailStatus`, which `server/areas.ts` registers. It is a Mail read and uses the same lookup, so it is counted under Mail here too, and the table now names both modules.

## The answer tests, first

Before any code moved, `test/mail-doors.test.ts` pinned every answer of the Mail doors through the doors BB registers, on synthetic data. Each covers success, every refusal, the exact words, the shape and the log lines. Fastmail, Google Workspace and MsgVault are stand-ins that record each call, with the output schema and signal GTD hands over, and can hold calls to test concurrency. Only generated IDs, versions and elapsed times are masked. The tests pin:

- `readCorrespondence`, from the panel and from Inbox Zero: the three lists in GTD's order, why Obsidian's note does not show them, by ID and by note path, an unknown Project.
- Before the import: every Mail RPC method and tool.
- `gtd_list_correspondence`: paging, the status filter and the refusal of a page of an older version. `gtd_open_correspondence`: the link and provider, or why not.
- `addCorrespondence` and `gtd_add_correspondence`, to the panel, Inbox Zero and an agent: every outcome, including the known fault below.
- `changeCorrespondenceSnooze`, `gtd_snooze_correspondence`, `gtd_unsnooze_correspondence` and `gtd_archive_correspondence`: every change and every blocked reason.
- `refreshCorrespondence` and `gtd_refresh_correspondence`: due and unread snoozed conversations returned, a failing provider and its diagnostic.
- `inspectReviewCorrespondence`: its five answers, and its refusal of any caller but Inbox Zero.
- `findArchivedMail` and `verifyArchivedMail`: the limit of 15, the trimmed query, a verified link that is not a mail conversation, unavailable with its warning line, and no line when the caller cancelled.
- The shared lookup: one provider call for a conversation looked up from the Project and Area doors at once; at most four in flight across both doors; a lookup joins one in flight; a later lookup asks again.
- The calls GTD makes: each provider call's output schema accepts a valid answer and rejects invalid ones, carries a 20-second timeout and not the caller's signal; MsgVault's calls carry the caller's signal and the contract's output schemas.
- `readAreaMailStatus`: each Project's state by Area (by ID or path) and status, the inventory's order, Projects with no Area, an unknown Area or source, a cancelled caller; scans shared by key, including with a caller who cancels; at most three scans; one 25-second lifetime each; the settings changing during a scan.
- Every Mail door after shutdown begins.

The tests were committed passing on the code before the move and were not edited afterwards, apart from a 30-second limit on the four tests that hold calls, so a regression fails instead of hanging. The review asked for five more pins, added in a separate commit, which pass on the code before the move too (see [Review](#review)). The existing suite passed throughout. One expectation changed, by decision: `test/vault-settings.test.ts` read the mail status through `readCorrespondenceStatus` and now reads the same statuses from `refreshCorrespondence`.

## Handlers before and after

| Front door | Before | After |
| --- | --- | --- |
| `readCorrespondence`, `gtd_list_correspondence` | Readiness, unknown Project and list order inline in each | `mail.read`; the RPC formats the lists, the tool pages them |
| `gtd_open_correspondence` | Conversation lookup and provider check inline | `mail.open` |
| `gtd_archive_correspondence` | `archive` returned the tool's reply | `mail.archive` returns the store's outcome; the tool words it |
| `addCorrespondence`, `gtd_add_correspondence` | One call | `mail.add`, unchanged |
| `changeCorrespondenceSnooze`, `gtd_snooze_correspondence`, `gtd_unsnooze_correspondence` | One call | `mail.change`, unchanged |
| `refreshCorrespondence`, `gtd_refresh_correspondence` | One call | `mail.refresh`, unchanged |
| `inspectReviewCorrespondence` | Five answers worked out inline | Caller check, then `mail.inspectReview` |
| `findArchivedMail`, `verifyArchivedMail` | MsgVault calls, the unresolved rule and warning lines inline | `mail.findArchived`, `mail.verifyArchived` |
| `readAreaMailStatus` | Scan sharing, cap, lifetime, Area matching and source re-check inline in `server/areas.ts` | `mail.areaMailStatus` |
| `readCorrespondenceStatus` | Readiness and lookups inline | Removed (below) |

The operations' ports are declared beside them: GTD's conversations, the Project catalog, the import's waiting answer, the mail-status lookup, the archive's search and resolve, the warning line, the conversation ID digest and the clock. The Area read's ports (the configured source, the inventory, Area resolution and GTD's lifetime) are bound after the Areas are built, through `application/late.ts`, before any door is registered.

The adapters:

- `adapters/mail-status.ts` is the lookup the Project and Area doors share, moved unchanged: one call per conversation in flight, at most four, none once GTD shuts down, 20 seconds each, the provider chosen from the link, and a failure answered unavailable with its diagnostic. One instance serves both doors.
- `adapters/mail-archive.ts` calls MsgVault's search and resolve with the contract's output schemas and the caller's signal, and throws on failure. The operations decide what a failure answers and when it is logged.

`mailProvider` and `correspondenceDate`, pure and without imports, moved to `domain/mail-links.ts`. `core/correspondence.ts` re-exports them, so the contract and the panel kept their imports. `inState`, `correspondenceOf`, the refusal words, `lookupCorrespondence` and `lookupAreaCorrespondence` moved from `core/` to the operations module. What stays in `core/` is the zod schemas, the section parser and renderer, and `registerCorrespondenceTools`, which now only parses, calls and formats.

Each handler in `server/correspondence.ts`, `server/areas.ts` (`readAreaMailStatus`) and `core/correspondence-tools.ts` was read against the rule, and the review read them again. What remains at the doors is formatting, plus the caller check below:

- the list tool's paging, status filter and refusal of a page of an older version, a pure step over `read`'s answer;
- the archive tool's words for each outcome;
- `readCorrespondence`'s throw for an unknown Project;
- `changeCorrespondenceSnooze`'s conversion of a URL to its conversation ID;
- `inspectReviewCorrespondence`'s refusal of any caller but Inbox Zero, as 048 kept the plugin-caller refusal at its doors.

## Differences between doors, decided

All four were decided at checkpoint 1 and are kept. Each is its door's format:

1. **Read** (`readCorrespondence`, `gtd_list_correspondence`).
   - Before the import, the RPC answers `{ waiting: { stage, reason, categories } }` and the tool refuses `{ code: 'not_read', nextAction }`.
   - For an unknown Project, the RPC throws "GTD invalid source." and the tool answers `{ code: 'unknown' }`.
   - When Obsidian's note does not show the lists, the RPC answers `notUpdated: { id, reason }` and the tool the reason only.
   - The tool pages 10 at a time, filters by status, refuses a page of an older version with `changed`, and adds each row's conversation ID and provider. The RPC returns all three lists.
2. **Add** (`addCorrespondence`, `gtd_add_correspondence`). A cancelled call throws to the RPC caller. The tool answers `{ code, nextAction }` with `isError`, and sets `isError` on any refusal.
3. **Snooze and unsnooze** (`changeCorrespondenceSnooze` by URL, the two tools by conversation ID). Errors differ as in 2; the tools set `isError` on `blocked`.
4. **Refresh** (`refreshCorrespondence`, `gtd_refresh_correspondence`). The RPC returns the lists and each active conversation's full mail status. The tool returns the conversations returned to Active, whether snoozed mail is incomplete, and each active conversation's status without its thread key or the lists. Errors differ as in 2.

Archive and open have only a tool, `inspectReview` only Inbox Zero's RPC, and the archive search and verification only the panel's RPC.

## `readCorrespondenceStatus` removed

Nothing called it. As [050](050-gtd-remove-obsidian-owned-list-code.md) did for two Area methods, the repository was searched: no plugin, panel, skill or CLI command names it, only its contract entry, its handler, its classification row, one GTD test and earlier plans. The panel stopped calling it when snoozing switched the page to `refreshCorrespondence`. The method, its contract entry, its handler and its classification row were removed in one commit, and the GTD test reads the same statuses from `refreshCorrespondence`. The surface comparison shows exactly that removal: 101 classified entry points, from 102.

## What stayed the same

Compared with the build before the slice, by capturing every registration in a fake host:

- The agent tools' names, parameter schemas, descriptions, presentation and order are identical.
- The RPC methods and contract, the CLI, schedules, services, mention providers, settings and the agent configuration are identical, apart from the removed method.
- The startup trace is identical, with handlers compared as a set.
- The offline classification table is identical apart from the removed row: 101 entries, plus 17 CLI rows.

The panel's source did not change. Its bundle, built unminified at both commits, has the same code lines except the removed contract entry, blank lines and the order of three moved constants (`mailProvider`, `correspondenceDate`, `areaNoteBudget`). No operation code entered the bundle, though `core/correspondence.ts` now re-exports from `application/`; the bundler drops what the panel does not use. The stylesheet is identical.

Inbox Zero's own tests and its iCloud sync rehearsal were run unedited against this build and the build before, with a short temporary folder for the rehearsal's sockets, removed afterwards. The counts are identical: typecheck clean, 6 scenarios and 47 steps, 158 node tests (152 passed and 6 skipped), and in the sync rehearsal 12 tests (9 passed and 3 skipped). The 145 named results are the same.

## Size

Non-test GTD source is 14,642 lines, against 14,537 at the slice's base (+105):

- **New behaviour: 0.**
- **Port declarations: about +37.** `CorrespondencePorts` and `AreaMailPorts` and the types they carry take 49 lines, less the 12 that declared the old ports and the types inferred from the contract. `application/` may not import the zod schemas in `core/`, so it declares the archive's answer types itself.
- **Wiring: about +28.** The adapters' imports, headers and doc comments (13), and the ports object, late binding and imports in `server/correspondence.ts` (13), plus the Area binding in `server/areas.ts` (2).
- **Everything else: about +40.** These are the named signatures and doc comments of operations that were inline in handlers (`read`, `open`, `find`, `inspectReview`, `findArchived`, `verifyArchived`, `scanAreaMail`, `areaMailStatus`), the domain module's header, and the re-exports that keep the panel's and contract's imports, less the removed method.

`server/correspondence.ts` went from 83 to 43 lines, `server/areas.ts` from 141 to 105 and `core/correspondence-tools.ts` from 227 to 116. The logic that left them is in `application/correspondence-operations.ts` (291 lines), where the layering test covers it.

## Handlers today

Handlers holding logic other than parse, call one operation, format. This updates [048's table](048-gtd-actions-and-plugin-requests-one-operation.md#handlers-today):

| Subject | RPC | Tools | Module |
| --- | --- | --- | --- |
| People | 11 of 11 | 2 of 8 | `people.ts` |
| Projects and Areas | `inventoryRevision`, which spans every subject | none | `projects.ts`, `inventory.ts` |
| Actions | none | none | `actions.ts`, `threads.ts` |
| Plugin requests | none | — | `actions.ts` |
| Mail | none of 8 | none of 7 | `correspondence.ts`, `areas.ts` (`readAreaMailStatus`) |
| Threads | none | none | `threads.ts` |
| CLI | 5 commands | | `cli.ts` |

Mail is finished as a subject. Before this slice the row read 6 of 9 RPC methods, and 3 of the 7 tools, uncounted.

## Known gaps

- **`receipt_uncertain` is in `inspectReviewCorrespondence`'s contract and never answered.** Inbox Zero reads that contract: it lists the value at `plugins/inbox-zero/review-items.ts` (the inspection enum) and words it at `plugins/inbox-zero/deck.ts`. It was left.
  - 2026-12-11. [Plan 057](057-gtd-retire-inbox-zero-rpcs.md) retires the inspection RPC and its response values after Inbox Zero 006 removed its caller.
- **A snooze refused as `full` cannot happen.** The import waits when a Project has more than 40 active and snoozed conversations together, and snoozing does not change that total. The branch is kept.
  - **2026-12-11:** it can: [067](067-gtd-wrong-answers-and-dead-branches.md#found-reachable-and-kept) shows how and keeps the branch.
- **An agent has no read-only mail status.** `gtd_refresh_correspondence` looks up mail and also returns due and unread snoozed conversations to Active.
- **Two answers are not pinned through a door.** The Area read's empty answer when the inventory is incomplete is not reachable through the doors with the import done, and the Area binding's two shutdown signals are pinned together, not one at a time.

## Known faults, pinned and left

Each is today's behaviour, pinned by a test, and moved unchanged:

- **`add` answers a repeated operation ID with its first outcome, even for a different link.** It says the new link was added, under the new link's conversation ID, though nothing was saved. Archive and snooze answer `conflict` for the same mistake.
  - **2026-12-11:** closed in [067](067-gtd-wrong-answers-and-dead-branches.md#wrong-answers-corrected): anything but the same request is a conflict.
- **An unsnooze or archive is saved during shutdown.** Changes that ask no provider do not pass write admission, so GTD saves them while it drains. For the owner, this means that an unsnooze or archive made in the seconds while GTD is reloading or BB is stopping is still saved, where a snooze, add or refresh made then is refused and has to be repeated.
  - **2026-12-11:** kept as it is, and proven in [066](066-gtd-stopping-answers-and-time-limits.md#changes-taken-while-stopping-proven): the change is in GTD's database when it answers and reaches the note after the next start.
- **MsgVault is asked during shutdown, and has no timeout of its own.** Its calls carry the caller's signal only; during shutdown that signal is already aborted, so the call is refused at once and no line is written. For the owner, this means that if MsgVault stops answering, Find and attach on a Project's conversations keeps searching until MsgVault answers or the owner leaves the page, at any time, rather than saying after 20 seconds that the archive is unavailable. Fastmail and Google Workspace lookups have their 20-second limit and are not made during shutdown.
  - **2026-12-11:** closed in [066](066-gtd-stopping-answers-and-time-limits.md#time-limits): not asked once GTD is stopping, and a limit of its own (30 seconds for a search, 35 for a check).

## Review

An independent read-only review compared each operation with the code before the move, line by line. It found no change to an answer, refusal, log line or order of effects; no conversation that could be added twice, lost or reported saved before GTD committed it; no provider call made twice, after shutdown or without its timeout; and no difference between doors beyond the four listed. It ran the typecheck, the unit tests and both spec runs.

- **Pins added**, each passing on the code before the move and each shown to fail when its rule is broken:
  - an Area read answers cancelled when shutdown begins while it waits for mail, and when its 25 seconds pass;
  - a repeated add with a stale version answers its first outcome;
  - a snooze whose date passes while the provider answers is `date_due`;
  - a refresh that a change overtakes reports only what it moved.
- **Fixed:** the memory world's stand-in for the import's waiting answer threw. It now answers waiting, so a future scenario that lists conversations before the import gets `not_read`.
- **Checked and kept:** the panel imports `core/correspondence.ts`, which now re-exports from `application/`. The bundle comparison above shows no operation code entered it, and `core/` may import `application/`.
- **Recorded as a known fault:** MsgVault's lack of its own timeout and its calls during shutdown.
- **Kept by decision:** the caller check at `inspectReviewCorrespondence`'s door, and the refusal words in the operations module, which every door answers.
  - 2026-12-11. [Plan 057](057-gtd-retire-inbox-zero-rpcs.md) retires the caller check with the inspection RPC.

## Rendered review

The default run of the rendered review was run in a disposable BB with synthetic data, at 1280 and 390 px, on the build before the slice and the build after. It covers every mode that shows a Project's or an Area's conversations: `correspondence` (the Project's lists, filter, held and waiting states, snoozing, and Find and attach), `archived-window` (long Archived lists and a full Active) and `area-mail` (the Area's mail badges). Both builds passed all 54 checks, with the same check lines. The page text snapshots are identical. The 106 images that differ between builds differ in BB's own chrome (one icon in its bottom bar), text antialiasing, focus timing and animation. The Mail screens were inspected and show the same content.

The panel's code did not change; its bundle differs as described above. `flow-history` and `person-avatar` are not in the default run and show no conversations. `native-refresh` needs Obsidian Desktop and was not run.

## Go-live

The slice went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data.

**Before the reload:**
- No Inbox Zero review was in progress, no request was queued or in delivery, and GTD had written nothing for 16 minutes.
- A database backup and checksums of the Areas, Projects, People and Contexts folders were taken.
- The build before and the final build were tried on fresh copies of the live database and vault through one full audit rotation. All three runs kept the same owners, lists, counts, holds and conversations, changed no vault file, attempted no write and called no other plugin. They differed only in one timing figure and, in the run of the build before, one extra startup pass of the people check, which earlier slices also saw vary with timing.
- Every Project, Area and person page, 322 in all, was captured as counts and section states.
- The loaded build is byte for byte the build that was compared, tried and reviewed.

**After the reload, reads only:**
- All 322 pages were identical, and so were the in-step read, the job checks and the audit rotation.
- Every minute and five-minute job ran after the reload with the same coverage, and none was overdue. The one-time imports job does not run once the imports are done, as before.
- A session started after the reload received the same 47 GTD tools in the same order, each with the same description, byte for byte.
- No vault file changed, and no warning appeared.
- No conversation was saved, archived, snoozed or refreshed between the reload and the last check.
