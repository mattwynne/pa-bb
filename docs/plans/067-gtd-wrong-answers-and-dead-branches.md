# 067 — GTD: the wrong answers and dead branches the plans recorded

**Status** · Live since 2026-12-11 (Vancouver time).

Plans 048, 051, 052, 053, 065 and 066 recorded GTD answers that were wrong and branches they said nothing could reach. This slice corrects six answers and removes four dead branches and two RPC methods nothing calls. One branch said to be dead is reachable and stays. Tool names, inputs and descriptions are byte-identical. Every other surface differs only by the removals below.

## Wrong answers corrected

Each has a test that failed before its fix.

| | Before | Now | What the owner or an agent notices |
|---|---|---|---|
| CLI `prefix-project-emoji` and `gtd_prefix_project_emoji` with a source other than the configured one ([053](053-gtd-cli-and-last-handlers-one-operation.md#known-faults-pinned-and-left)) | Renamed the Project with that ID anyway; exit 0, `renamed` | `blocked`, "Exact project not found. List GTD projects for its current ID."; exit 2. Nothing renamed, no helper asked | A command naming the wrong source changes nothing |
| `addCorrespondence` and `gtd_add_correspondence` with an operation ID already used ([051](051-gtd-mail-one-operation.md#known-faults-pinned-and-left)) | Answered the first outcome for any request, even another link: "added", under the new link's ID, though nothing was saved | The store's rule, as for archive and snooze. The same request (Project, link, title as GTD keeps it, status) answers its first outcome. Anything else answers `not_saved` with the conflict words, and asks no mail provider. The tool's conflict is an error | An agent that reuses an ID by mistake is told so instead of being told a link was added |
| `gtd_restore_converted_action` while GTD is stopping ([048](048-gtd-actions-and-plugin-requests-one-operation.md#known-faults-pinned-and-left)) | "Action workflow did not complete. Check the current state before retrying." | "GTD is shutting down, so the action was not restored. Its undo ends when GTD stops; add the action again if it is still wanted." | The words no longer invite a retry that cannot work |
| `gtd_save_person_avatar` failing for any reason other than stopping ([066](066-gtd-stopping-answers-and-time-limits.md#found-and-left)) | "GTD is shutting down, so the photo was not saved…" for any throw | Those words only for a stopping refusal. Otherwise "The photo save was not confirmed. Inspect both Obsidian receipts (operation …, attachment …) before repeating." | A failed save is no longer blamed on shutdown |
| `readPersonPortrait` for a person GTD does not have, or another source ([052](052-gtd-people-one-operation.md#known-faults-pinned-and-left)) | Threw "GTD invalid source." once People were imported; no photo before | No photo in every case, and no line | Nothing visible: the page already showed no photo |
| The `legacy_pending` hold words ([065](065-gtd-remove-the-unreachable-request-queue.md#found-and-left)) | "A change from before GTD kept its own projects is still being saved…" | "Obsidian is still saving a change to {note}. GTD tries again once it is saved." | See below |

**The undo.** A restore that saves nothing (the operation ID was used for another change, an Action with the same words was added meanwhile, or the list is no longer GTD's) still answers `unavailable` and spends its token. Its test is retitled to those three states, which a GTD-owned list can return. The old test named states that only a request replayed from when Obsidian owned the list could return. A restore refused because GTD is stopping is refused before it runs, so its token is not spent. But undo windows live only in memory, and every call is refused until GTD stops, so the token cannot be used again. The tool's new words say so. The page's RPC still answers "Could not confirm whether the action was restored." with its operation ID. That is cautious, but it does not ask for a retry. Changing it would change the RPC's contract, so it is left.

**The add.** The page never reuses an operation ID. A retry after a lost reply is a new request with the same Project, link and title, and it gets `already_linked` as before. A panel test shows this.

**The `legacy_pending` words.** Today's code no longer records this hold. The words can show only for a hold an older build stored, and the owner's database has none. A trial on copies of the owner's data gives no holds on either build, so the new words do not appear there. An older build may have stored this hold for an earlier reason, a change still in the request queue from before GTD kept its own projects. For such a row the new words name the wrong cause. Obsidian's pending flag also covers any GTD move under way in the vault, not only one touching this note.

## Dead branches removed

- **The import's hold for an open undo window** ([048](048-gtd-actions-and-plugin-requests-one-operation.md#known-faults-pinned-and-left), [065](065-gtd-remove-the-unreachable-request-queue.md#found-and-left)). An undo window is keyed by the Project's or Area's GTD ID, but the import asks about a note path, so the two match only if a folder is named exactly a GTD ID. A conversion needs only the Project import, so a window can be open while the Area import runs, but the Area import compares it with Area note paths, which never name a GTD ID in practice. Removed: `ownershipEvidence`, its `legacyEvidence` parameter through the import adapters and composition, and its test.
  - The Area import never asks Obsidian about pending saves: it reads notes by `noteEvidence` and never calls `gtdOwnershipEvidence`. The removed loop was its only source of `pending_change`, so no other source existed.
  - The Project import's own `legacy_pending` hold, from Obsidian's pending save, is untouched.
- **`savePersonBio`'s "vault changed" refusal** ([052](052-gtd-people-one-operation.md#known-gaps)). A draft records its source and person, and the save resolves the note under today's settings. If the vault ID changed, the request's source either fails the note check (`invalid_source`) or differs from the draft's (`expired`). If only the vault root changed, the note's path is no longer directly in the new People folder, so the note check refuses. Only the half that compared the vault setting is removed; a save cut short still answers `changed`.
- **The `listActions` and `listProjects` RPC methods.** No page and no other plugin calls them. Their tests and scenario steps now read through `gtd_list_projects` or `readNoteActions`. Only the assertions that pinned the methods themselves were dropped.
  - Before removing them, the tips of all 82 local and remote branches were searched. 26 unmerged branches contain calls from outside GTD, but every one was inherited from before main removed its callers. No branch's own commits add or change such a call, and the Inbox Zero work in progress names neither method.

## Found reachable, and kept

**A snooze refused as `full`** ([051](051-gtd-mail-one-operation.md#known-gaps)) can happen:

1. A Project's Active section is empty in the note.
2. GTD adds an active conversation that has not yet reached the note.
3. The note is edited to list 40 snoozed conversations.

The take-in keeps GTD's row and takes in the 40, leaving 41. A snooze then answers `full`.

For the owner, the Project page lists all 41 from GTD's copy. GTD writes the one Active line into the note, which then lists 41. From then on GTD reads the note as having conversations it cannot keep. That Project's conversation sections are held, with the hold's words in the in-step view, and are not written again until the note is changed. Nothing is lost: GTD keeps all 41. The branch stays, and the take-in limit is not fixed here.

## Found and left

- The page's words after a restore refused while stopping (above).
- A take-in can leave a Project with more than 40 active and snoozed conversations (above).
- The `legacy_pending` words can name the wrong cause for a hold an older build stored (above). The owner's database has none.

## Proof

- **The suite:** 357 unit tests, 39 panel tests and 455 + 72 scenarios pass, and the typecheck is clean, after every commit. The base build ran 355 unit and 38 panel tests.
- **Pins changed:**
  - `prefix-project-emoji` with an unknown source: was exit 0, `renamed`; now exit 2, `blocked` with the words above. The next `prefix-active-projects` pins shift by one Project (limit 1 renames `<id5>`, not `<id6>`; limit 5 renames three, not two).
  - `addCorrespondence`: another link, title, status or Project under a used operation ID was `added`; it is now a conflict. Archived under the full Project's refused ID is now a conflict.
  - The tool's conflict is an error.
  - The restore's stopping words.
  - `readPersonPortrait` for another source, an unknown person and a nested note: was a throw; now `null`.
  - The `legacy_pending` words, now pinned exactly.
- **Pins removed:**
  - the undo window's ownership evidence;
  - `listActions`' four answers;
  - `listProjects`' import-waiting answer;
  - both methods' stopping answers.
- **Surfaces:** tool names, inputs and descriptions, CLI help and schedules are byte-identical to the base capture. The RPC contract and the offline classification differ only by `listActions` and `listProjects`.
- **No caller left:** a search of every plugin, tests and stand-ins included, finds no `listActions` or `listProjects` RPC call, no `ownershipEvidence` and no `legacyEvidence`. What remains is GTD's own note-text parser `listActions`.
- **A trial on fresh copies** of the owner's database and the vault's Areas, Projects, People and Contexts folders ran on both builds, through start-up and two full rotations (173 owners, 12 minutes each). Lists, counts, holds, in-step, every table except job runs, the vault and the logs are identical. No write was attempted.
- **Each minute's work** on those copies, 24 quiet runs per build: median 215 ms (most 325) on the base build, 212 ms (most 358) on the final build.
- **Inbox Zero's own tests** give the same counts on both builds: 6 scenarios, 37 steps and 72 unit tests, all passing.

## Rendered review

One run of each build, in a disposable BB with synthetic data, at 1280 and 390 px. It covered every default mode and `person-avatar`, which uses GTD's real portrait read and bio save. The base build's first run failed on a click on GTD's sidebar entry in BB's own chrome; its one rerun passed. Both builds passed all 56 mode and width states, with identical check lines and identical accessibility and result files. No page changed: this slice touches no page code. The new restore and photo-save words are tool answers only. The `legacy_pending` words appear only for a hold an older build stored, so no page shows them.

## Review

An independent read-only review found no correctness fault. It confirmed the restore's stopping words: the restore is refused before it runs, undo windows live only in memory, and the stopping flag is never cleared before the reload. It also found no caller left for any removed name, and no removed branch still reachable.

- **Fixed in this plan:** this plan said a conversion needs the import to have finished. That holds only for the Project import; the Area import can still be running.
- **Recorded, not changed:** the `legacy_pending` words for a hold an older build stored. See [Found and left](#found-and-left).
- **No change needed:** the restore test no longer names `pending`, `needs_attention` or `unchanged`. A GTD-owned list returns these only to a replay recorded before the upgrade, and the one line that answers `unavailable` is still tested.

## Go-live

Live on 2026-12-11 (Vancouver time), with one reload.

Before it:
- No Inbox Zero review was in progress, and GTD had been quiet for over 15 minutes.
- Saved: a consistent backup of GTD's database, checksums of the vault's Areas, Projects, People and Contexts folders, `catalog status`, `catalog check` (156 Projects, no problems) and the in-step view (in step, no holds, no owner with unwritten Action changes).

Two harmless reads showed the new build running: a portrait read for an unknown source answered no photo, and `listProjects` was an unknown method.

Over the next 48 minutes, with reads only:

- No Project, Area or Action changed, and GTD's journal did not move. No vault file changed (660 entries, the same checksums), as expected with no unwritten changes. No BB thread's archived state changed.
- Every job ran and none is overdue, including the hourly history job. The import runs only when needed and ran neither before nor after.
- The in-step view and `catalog check` agree with before.
- The log shows the same three start-up lines as earlier starts, once each, and nothing else: no warning, nothing repeating.
- A fresh agent session was offered the same 48 GTD tools, in the same order.
- The minute's work, 15 runs before and 21 after: listings median 50 and 51 ms, projection 110 and 101 ms, TODO audit 1,307 and 1,314 ms.
- Each minute's start, 15 minutes before and 20 after: no minute skipped. The reactivation check in the first minute after the reload started 4.5 s after its usual second. The new instance also ran an extra listings pass at start-up, and that minute's own run was on time.

## Size

Non-test GTD source is 18,207 lines, against 18,223 at the slice's base (−16). This counts `.ts`, `.tsx`, `.css`, `.mjs` and `.js` files under `plugins/gtd`, outside `test/`, `features/`, `docs/` and `skills/`. Source lines: 43 added, 59 removed. Tests and scenarios: 129 added, 64 removed.
