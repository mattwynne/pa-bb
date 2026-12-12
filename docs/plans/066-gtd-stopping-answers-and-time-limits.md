# 066 — GTD: every door answers in words while it stops, and every call to another plugin has its own time limit

**Status** · Live since 2026-12-11.

While GTD stops for a reload or a BB restart, some doors threw instead of answering, one answered that there was nothing to see, and some kept asking outside services or refreshing GTD's copy of a person. Some calls to other plugins had no time limit of their own: if MsgVault or Obsidian stopped answering, the page or the agent waited until it gave up. This slice closes the faults [048](048-gtd-actions-and-plugin-requests-one-operation.md#known-faults-pinned-and-left), [051](051-gtd-mail-one-operation.md#known-faults-pinned-and-left) and [052](052-gtd-people-one-operation.md#known-faults-pinned-and-left) recorded, and proves the changes [051](051-gtd-mail-one-operation.md#known-faults-pinned-and-left) and [053](053-gtd-cli-and-last-handlers-one-operation.md#known-faults-pinned-and-left) left GTD taking while it stops.

## One wording

Every door that refuses because GTD is stopping says `GTD is shutting down, so <what was not done>. <what to do next>`. This is the form `gtd_save_person_avatar` already used. A door says nothing was done only when GTD refused the call before doing anything. A call admitted before stopping began and cut short afterwards keeps today's answer, because something may have happened. A test for each kind of door (create, change, Action, rename by emoji) admits a call, begins stopping part-way, and shows the answer is unchanged. A refusal while stopping writes no log line.

## Faults closed

| Fault | Before | Now | What the owner or an agent notices |
|---|---|---|---|
| `gtd_create_project`, `gtd_create_project_in_area`, `gtd_create_project_note` while stopping | Threw "GTD cancelled." | `isError` "…so no Project was created [from the note]. Try again once GTD is running, with the same operation ID <id>." | The agent is told to repeat with the same operation ID instead of seeing a tool failure |
| `gtd_prefix_project_emoji` and CLI `prefix-project-emoji` while stopping | Threw; "bb gtd failed: GTD cancelled." | "…so the Project was not renamed. List the project again once GTD is running before any repeat." | Words instead of a failure |
| CLI `ownership sync` while stopping | "bb gtd failed: GTD cancelled." | "…so no owner was checked or delivered. Run it again once GTD is running." | The same |
| `gtd_change_project`, `gtd_defer_project`, `gtd_browse_area_targets` while stopping | "Evidence unavailable or changed…", with a `not_confirmed` warning | "…so the Project was not changed." / "…so nothing was browsed." No line | The words are true; no false warning in the log |
| `gtd_add_action`, `gtd_edit_action`, `gtd_delete_action` and CLI `actions add`, `actions edit`, `actions delete` while stopping | "Could not prepare the action change. Check the GTD reference and the TODO section in Obsidian." | "…so the action was not changed. Try again once GTD is running." | Not sent to look in Obsidian for a problem that is not there |
| `gtd_update_relationships` while stopping | "The relationships tool is shutting down…" | "…so the relationships were not changed. Repeat the request with the same request ID once GTD is running." | The one wording |
| `gtd_save_person_avatar` while stopping | "GTD is shutting down. Check the People note before trying again." | "…so the photo was not saved. Check the People note before trying again." | The one wording |
| `readThreadSuggestion` and `gtd_read_thread_suggestion` | Answered none when the check could not be made, including while stopping | A read of GTD's own record still answers the suggestion while stopping. A check that could not be made says it could not check: the tool's existing "Could not check…" words, and the RPC throws "GTD cancelled." | An agent is never told there is no suggestion when GTD did not look |
| `gtd_lookup_person_avatar` while stopping | Read the note and asked Gravatar, the image search and linked pages | Asks nothing once stopping begins; a search already running sends nothing more. `isError` "…so the photo search was stopped. Search again once GTD is running." | No request leaves GTD after stopping begins |
| `gtd_draft_person_bio` while stopping | `unavailable`, after reading the note | `isError` "…so no bio was drafted. Try again once GTD is running." Nothing asked. The RPC keeps `unavailable` | The same |
| The page's photo search, both drafts and MsgVault while stopping | Sent Obsidian or MsgVault a call that was already cancelled | Not sent | Nothing visible |
| A photo save admitted before stopping whose chosen image is still being fetched | Fetched the image | The fetch is cut; `not_saved`/`unavailable`, nothing sent to Obsidian | Nothing saved half-way |
| A lookup or bio draft while stopping | Could refresh GTD's copy of the person's name, organisation, bio or photo | Leaves the copy as it was | No change while every other change is refused |
| MsgVault, Obsidian's People reads and saves, the People listing, CLI `sources` | No time limit of their own | See [Time limits](#time-limits) | A stuck service is reported instead of waited on |

## Time limits

Each limit belongs to the call, not the caller, and sits above the other plugin's own worst case, so a slow but healthy call is not cut off. When it runs out, GTD stops waiting, writes one warning naming only the service and the operation (`GTD time_limit service=<service> operation=<operation>`) in place of the call's usual failure line, and never repeats the call. A caller who leaves first is answered as before. Tests drive each limit with a stand-in that never answers and a clock the test controls. No real seconds pass, and no outside service is called.

| Call | Limit | When it runs out |
|---|---|---|
| MsgVault `searchArchivedMail` (Find and attach) | 30 s, above MsgVault's own 25 s across accounts | `unavailable`: the page says the archive is unavailable |
| MsgVault `resolveArchivedConversation` (checking a found conversation) | 35 s, above MsgVault's own 30 s, which includes asking the mail provider | `unavailable`: the page says the conversation could not be verified |
| Obsidian `readPerson` for a photo search or a bio draft | 15 s, as the copy after a save; one local read | The search's refusal words; the draft `unavailable` |
| Obsidian `savePersonBio`, `savePersonAvatar` | 45 s, above Obsidian's worst case of two writes each waiting up to 16 s for the vault. The save is not cancelled: GTD stops waiting and the save goes on | `uncertain` with the operation ID (and the attachment's), never `not_saved` |
| Obsidian `vaultInventory` for a role change naming a People note GTD has not seen | 30 s; Obsidian's own listing stops at 10 s | `not_saved`/`unavailable`, as when Obsidian is unreachable; nothing changed in GTD |
| Obsidian `vaultLocations` for CLI `sources` | 30 s, with or without the caller's signal (before: only without); Obsidian's worst case, starting its desktop app, is about 28 s | "GTD source unavailable.", as when Obsidian is unreachable |

### A save whose limit runs out

GTD does not cancel a save when its limit runs out; it stops waiting and answers uncertain, and the save goes on. Had it cancelled, a healthy photo save on a busy vault could have been broken between its two writes. Even a cancelled save cannot leave a note half-written: the Obsidian plugin publishes each file atomically (it stages the text and then renames or links it into place), and an aborted signal stops a write only before publication. The photo save is one call. Inside it, Obsidian writes the attachment and then the note, under one 45-second limit. A test drives each of three cases and shows the save is sent once and not cancelled:

- **The limit runs out before the attachment is written, and the save then fails.** Nothing lands. The answer is unconfirmed with both receipts. After the next People check the page shows the old photo, and the vault is unchanged.
- **The attachment lands and the limit runs out at the note write, which never finishes.** The answer is unconfirmed with both receipts. After the next People check, the page still shows the old photo: the new file is not the person's photo, because no note links it. The file is left in the vault for the owner; GTD does not remove it.
- **Both land after the limit.** After the next People check (every 5 minutes), the page shows the new photo and the note's new version.

A bio save behaves the same way: it is sent once, and after the next People check the page shows the old bio if the save never landed, or the new one if it did. A new draft is not held back by an uncertain save. The page's own unconfirmed state ("Save unconfirmed. Check Obsidian receipt…") keeps Draft bio disabled until the page is reloaded; this slice records that and does not change it.

## Changes taken while stopping, proven

An unsnooze, an archive and an Area Standard save made while GTD stops do not need write admission, so GTD still takes them. For each, a test begins a restart with a write held open, shows a write door refusing in the same moment, and checks two things. The change is in GTD's database when it answers and the note is unchanged. After the next start and minute, the change is in the note. They stay as they are.

## Found and left

- **Cautious answers that are not untrue.** `gtd_rename_area` (with its `area_rename write_boundary refused` line), `gtd_link_thread`, `gtd_decide_thread_suggestion`, the thread-start tools and the Action workflow tools say a change was not confirmed while stopping, when nothing was done.
- **`gtd_suggest_action_project_name`** answers `blocked` while stopping.
- **The `listProjects` and `listAreas` RPCs and CLI `prefix-active-projects`** write a `GTD list cancelled` or `GTD areas cancelled` line while stopping.
  - **2026-12-11:** the `listProjects` RPC is removed in [067](067-gtd-wrong-answers-and-dead-branches.md#dead-branches-removed).
- **`gtd_save_person_avatar` gives its stopping words for any throw.** That is true while stopping. Today only a stopping refusal escapes the save, but the words are not tied to it. For the next slice.
  - **2026-12-11:** closed in [067](067-gtd-wrong-answers-and-dead-branches.md#wrong-answers-corrected).
- **CLI `sources` asks Obsidian for its vault list while stopping.** It is a harmless read.
- **The copy GTD takes after a save admitted before stopping** still runs during the drain, within its 15 seconds.
- **The page's unconfirmed bio or photo state** stays until the page is reloaded.
- **An Action add, edit or delete** has no wait after admission, so it cannot be cut part-way; no test of that kind exists for it. Its tool still reports a stopping refusal to the thread-suggestion observer as uncertain, as before the slice, though nothing was done.
- **A bio review interrupted by stopping** after its draft, when the owner then saves, answers "The bio review did not complete. Open the People note before trying again." and writes `person_bio_review unavailable`. It is true, since nothing was saved, but it is not the one wording. BB normally closes the open form first; that path is pinned and says `not_saved`.
- **BB host calls without a limit of their own:**
  - No signal: `threads.spawn` (thread starts, bio research, Action naming), `projects.list` for thread starts, `threads.updatePluginMetadata` for links.
  - Caller only: the Done archive's `threads.list`, `threads.archive` and `threads.get`; link and start lookups' `threads.list` and `listPluginMetadata`; the suggestion read's `threads.get`; and `ui.requestInput` for the bio review, which must never be timed out.
  - Their own 5 seconds, not ended by stopping: the hidden research thread's stop and archive, and `gtdOwnershipScope`.
  - **2026-12-12:** every one of these calls to BB, apart from `ui.requestInput` and the helpers' waits, now has a limit of its own in [074](074-gtd-time-limits-on-calls-to-bb.md).

## Calls without a limit

Every call GTD makes to another plugin was traced back to where its signal starts. Apart from the BB host calls above, none is left without a limit of its own. The doors for Projects, Areas, Actions, Contexts, Standards, relationships and linked threads answer from GTD's own database. The calls that do reach Obsidian run inside a job or command with its own limit:
- 45 s for the every-minute job and the projection a change wakes;
- 180 s for the start-up import, its retries and `catalog check`;
- 90 s for `ownership sync`;
- 10 s for the vault list at start-up.

Two things are worth knowing:
- **A job's limit is shared by its stages.** The minute's 45 s covers listings, the projection, the TODO audit and conversations, in that order, and the import's 180 s covers its eight stages. A late stage gets what is left.
- **`gtdOwnershipScope` has 5 s of its own** and does not end when its caller gives up.

## Proof

- **The suite:** 355 unit tests pass, against 342 at the base.
- **Pins:** every changed pin has a test that failed before its fix. The changed answers are listed under [Faults closed](#faults-closed). The other pins that moved are time-limit figures and one stand-in call list:
  - the People tests' recorded timeouts gain 15 s for the note read and 45 s for a save;
  - the mail test's MsgVault calls gain 30 s for a search and 35 s for a check;
  - the role change's listing gains 30 s;
  - the People and mail shutdown pins no longer show a cancelled call reaching Obsidian or MsgVault.
- **Surfaces:** tool names, inputs and descriptions, the RPC contract, CLI help, schedules and the offline classification table are byte-identical to the base build's capture. Only answers changed, as above.
- **Time limits:** each limit has a test in which the stand-in never answers and the test's clock runs the limit out. The test shows the answer in words, the one line, a single call, and, for a save, what the next People check shows.
- **Stopping:** each door in this slice has a stopping test showing the stand-ins received nothing after stopping began.
- **A trial on fresh copies**, repeated after the review's fixes, of the owner's database and the vault's Areas, Projects, People and Contexts folders, through start-up and two full rotations (173 owners, 12 minutes each), base and final twice each. Lists, counts, holds, in-step, every table, Obsidian calls and log lines are identical between builds. No write was attempted, and no vault file changed.
- **Each minute's work** on those copies, 24 quiet runs per build, alternating builds: median 215, 215, 224 and 242 ms on the base build, 227 and 221 ms before the review's fixes and 223 and 221 ms after them. The ranges overlap; the minute's path runs none of the changed code.
- **Inbox Zero's own tests** give the same counts on both builds: 6 scenarios, 37 steps and 72 unit tests, all passing.

## Size

Non-test GTD source is 18,223 lines, against 18,056 at the slice's base (+167), counted as `.ts`, `.tsx`, `.css`, `.mjs` and `.js` under `plugins/gtd` outside `test/`, `features/`, `docs/` and `skills/`:

- **New behaviour: +100.** The stopping refusals and their words, the suggestion read's check, the photo search's and drafts' stopping checks, the profile copy's check, the time-limit helper and its five uses.
- **Wiring: +12.** Imports, and passing `closing` and the log to adapters.
- **Everything else: +55.** Comments.

Tests: 516 lines added, 42 removed.

## Rendered review

One run of the build before the slice and one of the final build, in a disposable BB with synthetic data, every default mode plus the People photo and bio mode: both passed with the same 56 checked steps, the same check and accessibility text, and identical accessibility trees. The pages' code did not change. The page states a limit can reach show the same words before and after: the archive search's "Archive search is unavailable. Check MsgVault settings.", and the People page's bio and photo review, save and unconfirmed states. The final build's first run stopped after 68 seconds, waiting for a heading after a page reload in the first mode, while the test suite was loading the machine. Its one rerun passed.

## Review

An independent read-only review of the whole range, by a separate agent session, found nothing that can lose a save, send one twice, say "not saved" when it may have landed, or call out after stopping begins. It found no change in any door's answer while GTD runs and services answer in time, and no private detail in a log line. It found:
- **Fixed: a 30-second photo save limit could break a healthy save half-way.** The limit cancelled the call, and Obsidian lets each of the save's two writes wait up to 16 s for the vault. A save now has 45 s and is not cancelled: GTD stops waiting and the save goes on.
- **Fixed: MsgVault's 20 seconds was shorter than MsgVault's own budget** (25 s for a search across accounts, 30 s for a check). The limits are now 30 s and 35 s.
- **Recorded, not changed:** the bio review interrupted by stopping, and the Action tool's report to the thread-suggestion observer. Both are under [Found and left](#found-and-left).
- **Declined:** adding `outcome=uncertain` to the time-limit line for a save, because the line names only the service and the operation.

The same reviewer re-read the fix and ran the suite on it: 355 tests passing, nothing to change. It noted that a repeat with new IDs while a late save is still running is refused as changed once the first lands, and that with the same IDs Obsidian answers it without writing again. Nothing can be sent twice.

## Go-live

Live on 2026-12-11 (Vancouver time) with one reload. Before it: no Inbox Zero review in progress, GTD quiet for over 15 minutes, a consistent backup of GTD's database, checksums of the vault's Areas, Projects, People and Contexts folders, `catalog status`, `catalog check` (156 Projects, no problems) and the in-step view (in step, no holds, no owner with unwritten Action changes). Over the next 21 minutes, more than one full rotation (173 owners, 11 minutes), with reads only:

- No Project, Area or Action changed, and GTD's journal did not move. No vault file changed (660 entries, the same checksums), as expected with no unwritten changes. No BB thread's archived state changed.
- Every job ran and none is overdue, including the hourly history job. The import runs only when needed and ran neither before nor after.
- The in-step view and `catalog check` agree with before.
- The log shows the same three start-up lines as earlier starts, once each, and nothing else: no warning, no time-limit line, nothing repeating.
- A fresh agent session was offered the same 48 GTD tools, in the same order.
- The minute's work, 25 runs before and 22 after: listings median 74 and 49 ms, projection 133 and 97 ms, TODO audit 1,658 and 1,346 ms.
- Each minute's start, 15 minutes before and 20 after: one run skipped, the reactivation check in the minute of the reload, which stopped the old instance before that minute's run began; the new one ran the next minute. Runs started more than 3 seconds after their usual second three times: once before the reload (5.9 s) and twice after, in the minute after the reload (4.1 s) and once 18 minutes later, when both every-minute jobs started 10 s late together with no memory or processor pressure.
