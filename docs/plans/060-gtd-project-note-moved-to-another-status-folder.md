# 060 — Moving a Project's note to another status folder changes its status

**Status** · Delivered and running on local-path BB.

The owner's direction: "When I move a Project's note into another status folder in Obsidian, the Project's status changes in GTD, so I can do a review by dragging notes around."

Before this slice, GTD found a moved Project note by its ID and moved it back to the folder its status said, with no notice: the owner's move was silently undone. Now the folder is the status. GTD takes a move in through the same commands and operation its pages use. A move into Done is the Done button, linked BB threads included, but only after two looks a minute apart. Where GTD cannot take a move in, it says so. Since [plan 076](076-gtd-a-note-moved-into-done-runs-the-done-button.md), a move into Done runs the page's Done exactly, running threads included, and a note back in Done after a reopen is taken in like any other.

Not in this slice: new Project notes, the Relationships table, new or renamed Area notes and notes moved out of the Projects folder are still not taken in. Tools, RPC, CLI and pages are unchanged. The out-of-step view has new words. `gtd_read_in_step`'s description names moves of the note into a status folder among the replaced edits it lists.

## Decisions

The rules from the owner's example map of 11 December, with his answers.

1. **The folder is the status.** A note dragged from Active to Someday makes the Project Someday, and its Actions leave Next Actions, exactly as if he had used the page. The note stays where he put it. A note directly in the Projects folder is Active. The status folder names are the ones GTD already recognised.
2. **Out of Deferred means Active now** ("Make it Active now"), and the defer date comes off the note. Dragged from Deferred to Someday or Done, it gets that status and the date comes off.
3. **Out of Done means reopened,** the same as the page's Reopen.
4. **Into Done is the Done button** ("Yes, same as the Done button"). The Project is marked Done by the operation the page's Done uses, which archives its linked BB threads. A thread no longer linked is left open.
   - ~~**One difference from the button:** a thread with a running turn is left open.~~ **Replaced on 12 December 2026 by [plan 076](076-gtd-a-note-moved-into-done-runs-the-done-button.md):** a move into Done runs the page's Done through the same call, so a thread with a running turn is archived too, as the button does.
   - Before anything is archived, the note must be seen in the Done folder on two looks at least a minute apart, and the Project must not already be Done. The first look is kept in memory only, so the first pass after any reload archives nothing.
5. **Into Deferred with no date defers until tomorrow** ("Default to tomorrow"). GTD writes the date into the note, and the Project wakes on that day. A future date in the note is kept. A date GTD cannot read, today's date or a date that has passed gives tomorrow. "Tomorrow" is by the clock and timezone GTD uses to wake deferred Projects.
6. **The folder of supplementary notes follows the note.** It is never merged into a folder already at the new place: that holds the Project with the existing `destination_occupied` words.
7. **A folder of his own is ignored** ("Ignore it"). A note directly inside a folder directly inside Projects, whose name is not a status name and which is not a Project's folder of supplementary notes, is in his own folder.
   - GTD follows the note by ID and includes it in the TODO audit. It still takes in a rename or an Area or defer edit to the note.
   - It leaves the status alone, shows nothing and does not move the note. The note's folder of supplementary notes is kept beside it.
   - Deeper notes, and notes inside another Project's folder of supplementary notes, keep today's behaviour.
   - Today such a note is shown as missing. This slice ends that for his own folders.
   - A status folder renamed to a name that is not a status becomes his own folder, and nothing changes.
   - **Open question with the owner:** the note sits in his own folder and the Project's status is later changed in GTD. The default is built: GTD moves the note to the status folder, as any status change does. The other answer ("leave the note in my folder") is one constant, `statusMovesOwnFolder` in `application/note-edits.ts`.
8. **The later change wins,** measured as in plan 058. When GTD's change is later, the note is moved to GTD's folder. The dropped move is logged with counts only, and listed for seven days among the edits GTD replaced, with the new `status` field word.
9. **A copy is not a move.** Two notes declaring one Project ID change no status, and the existing `duplicate_id` hold stands.
10. **A folder renamed around the note is not a move.** GTD takes a move in only if the folder it last knew the note in still exists: where a held pass last found the note, or else where GTD last put it. Otherwise it holds the note with `status_folder_renamed`. The hold is logged once per pass, as a count.
11. **A difference from before waits.** A note that was already in another folder than its status when GTD started taking in moves is held with `note_differs_status`, and both sides are left alone. The hold ends when the note is moved again or the status is changed in GTD. The owner's data had no such note.
12. **Replaced on 12 December 2026 by [plan 076](076-gtd-a-note-moved-into-done-runs-the-done-button.md):** a note found in Done again after the Project was reopened is a move into Done like any other, marked Done after two looks a minute apart. The rule below, kept as the record, no longer holds; a `status_replaced` hold an earlier build stored is cleared when GTD starts.

    Before plan 076: **a note found in Done again after the Project was reopened is held** with `status_replaced`, because it may be an old copy come back, and a wrong Done archives threads. Nothing is marked Done and nothing is archived. This was added after the review (finding 1) and narrowed at checkpoint 2; see [Review](#review).
    - "Reopened" means the note left Done while GTD last had it there, by any route: GTD moved it out after a reopen in GTD, GTD took in a move out of Done, or he moved it out after a reopen in GTD before GTD did.
    - It applies to Done only. In every other folder, a note found again in the folder GTD moved it out of is a move and is taken in. Dragging a note back to where it was is the most ordinary move there is, and a wrong take-in there is a status change he can see and undo.
    - The memory ends at the Project's next status change, made on either side. A Project reopened in GTD, dragged to Someday, then dragged to Done is marked Done and its threads archived.
13. **Commands, not copies.** Set status, defer and reopen are each taken in through GTD's commands, in one transaction with the record of what the note showed. Done uses the full operation, archive included. Request IDs start `obsidian:`.

### Words

- `note_differs_status`: "The project note was in a different folder from the project's status before GTD took in notes moved in Obsidian. GTD keeps the project's status and leaves the note where it is until the note is moved again in Obsidian or the project's status is changed in GTD."
- `status_folder_renamed`: "The folder the project note is in was renamed in Obsidian, so GTD did not take it as a move and changed no status. GTD leaves the note where it is until the folder is renamed back, the note is moved to a status folder, or the project's status is changed in GTD."
- `status_replaced` (removed by plan 076): "The project note is back in the Done folder after the project was reopened, which may be an old copy of the note. GTD keeps the project open and leaves the note where it is until the project is marked Done in GTD, if that is what is meant, or the note is moved out of the Done folder."
- The `status` field of a replaced edit: "GTD moved the project note out of the *Someday* folder, because its own change to the project's status came later. To make the project *Someday*, change its status in GTD or move the note to the *Someday* folder again." (The last clause was added by plan 076.)

## How it works

- **Baseline.** Plan 058's per-field table gains a fourth field, `status`: the folder GTD last put the note in or took in from it. It is seeded at start, and the per-minute listing adopts each note already in its status's folder.
- **Spotting a move.** The per-minute listing compares each note's folder with its baseline. A note at a new place has its Project marked for projection in the same minute. The TODO audit's rotation remains the backstop.
- **Deciding.** The projector finds the note by ID under the owner's lock and decides before the name. A GTD status change made after GTD last found the note unmoved wins. Otherwise the move is taken in, held for one of the three reasons above, or, in his own folder, left alone.
- **Taking it in.** The projector re-reads the note and decides again with nothing awaited before the command. Done waits for a second look a minute after the first at the same path; it then runs the page's Done operation and records the move once it returns.
- **Where the note was found.** A held Project whose note the owner moved is shown where the projector found it, not as missing (a new nullable `found` column on GTD's Project table, cleared on the next successful pass).

## Scenarios

`features/note-moves.feature`, written first and failing, then passing, one `Rule:` per rule:

- **The folder is the status:** a drag to Someday, with Actions leaving Next Actions; made Someday in GTD, then dragged back to Active; every pair of status folders; into the Projects folder itself; a note GTD moved itself is not taken back; a rename and a move in one go; looking again changes nothing.
- **Out of Deferred:** to Active now and to Someday, each with the date off the note; deferred in GTD, then dragged back to Active.
- **Out of Done:** reopened, as the page's Reopen, including after the Project was marked Done in GTD.
- **Into Done:**
  - Linked threads are archived after two looks a minute apart.
  - The first look changes nothing and shows nothing.
  - Nothing is archived on the first look after GTD is reloaded.
  - A thread with a running turn stays open, and so does a thread no longer linked. (Since plan 076, a thread with a running turn is archived, as the button does.)
  - A Project already Done archives nothing more.
- **Into Deferred:** with no date, until tomorrow, written to the note and woken then. A future date is kept. Words GTD cannot read as a date ("next spring"), today's date or a passed date give tomorrow, with nothing shown.
- **The folder follows:** it moves beside the note. A folder of the owner's already there is never merged into, and the hold says why.
- **His own folder:**
  - A note dragged there stays Active and in place, with nothing shown and nothing in the catalog check.
  - Its folder follows it there.
  - A rename or an Area edit is still taken in.
  - A status change in GTD moves the note to the status folder.
  - A status folder renamed to a non-status name changes nothing.
  - His folder renamed to "Completed" marks nothing Done and says why, and renaming it back clears the hold.
  - The same rename marks nothing Done when the note was held there because its folder could not follow.
  - A note dragged into another Project's folder of supplementary notes is shown as missing, as before.
- **Later wins:** GTD's Done after the owner's drag stands and the move is listed; the owner's drag after GTD's Done stands.
- **A copy is not a move:** a copy in Done changes nothing and archives nothing.
- **Back in Done after a reopen** (since plan 076 these end Done with the thread archived, and the scenario that marked a held Project Done in GTD is gone):
  - Reopened in GTD, then found in Done again: held, nothing archived.
  - Dragged out of Done and back again: held, nothing archived.
  - Reopened in GTD, dragged to Someday, then dragged to Done: Done, with its thread archived.
  - Held, then marked Done in GTD: Done, with nothing held.
  - Reopened in GTD and dragged out of Done before GTD moved it, then found in Done again: held.
- **Before this build:** a Project already Done with an open thread is left alone and nothing is written. A note already in a folder other than its status's is held with words. Moving it again is taken in, and a GTD status change moves it.

The scenarios that check GTD's log lines also check that no line holds a name or a path. Unit tests pin the status decision table, the day after a date across months, years and clock changes, and the words.

### Expectations changed, and why

- `features/projection.feature`: "A change made in Obsidian is not read back" is retitled "The projection alone never reads a change back from Obsidian". The steps are unchanged; the old title is no longer true of GTD as a whole.
- `features/note-names.feature`: a note renamed and moved to Done in one go now keeps the new name and is Done, with its folder beside it. Before, it went back to Active. It now uses two looks a minute apart.
- The rendered review's out-of-step states gain the three move notices and a replaced move: counts go from 12 to 15 and from 4 to 5.
- None of the scenarios for Rules 1 to 3 changed meaning. Versions where GTD made the first move were added at checkpoint 2.

## What stayed the same

Compared with the live build, by capturing every registration in a fake host:

- `gtd_read_in_step`'s description now says "Area, defer date and name edits typed in a Project note, and moves of the note into a status folder, that GTD's own later change replaced, with what the note showed or the folder's status".
- Everything else is byte-identical: the other agent tools (48 in all), the RPC methods and contract (48), the CLI's 17 commands and every help text, schedules, services and the offline classification table (98 lines).

## Trial on copies

The final build ran in a fake host over fresh copies of the owner's GTD database and of the vault's Areas, Projects, People and Contexts folders. A fake BB held every open linked thread (21), so any archive would show as a call. The build before ran over the same copies for comparison.

- **156 Project notes, every one in its status's folder.** The first rotation adopted all 156:
  - nothing held and no status changed;
  - no archive call;
  - no vault file or folder changed;
  - nothing listed and no log line.
- **A second rotation** changes nothing.
- **A control** worked on the in-memory copy only.
  - It moved one Active note into Someday and another, with an open linked thread, into Done.
  - The first look made the first Project Someday and left the second Active with no archive call.
  - GTD was then reloaded. The first look after the reload left it Active with no archive call.
  - A minute later it was Done and its one thread archived, once.
  - No other Project changed, and the out-of-step view agrees.
- **The build before** changed nothing either. In both builds the view lists two checks as overdue, because the trial's clock moves on faster than the fake host runs every job.

## Speed

A move is taken in within about 2 minutes of reaching the server's copy of the vault and Obsidian's metadata cache. That is up to a minute for the next listing, then the projection it wakes. Done takes a minute longer, for its second look. The rotation of every note, about 12 minutes, is the backstop.

## Inbox Zero

Inbox Zero's own tests, run unedited against this build and the build before, passed in both: 6 scenarios and 37 steps, and 72 node tests.

## Size

Non-test GTD source is 17,440 lines, against 17,161 at the slice's base (+279), counted as in plan 058:

- **New behaviour: +249.** The status decision, the Done looks, the take-in and its re-check, the hold counts, the projector's handling of the folder, own folders and where a held note was found, the catalog check, the hold join in the out-of-step view, and the words.
- **Port declarations and wiring: +30.** The baseline store's status field and query, its seeding, the `found` column and its reading, the audit's own-folder notes, the Done operation's `leaveRunning` option, and their wiring in `server/compose.ts` and `server/projects.ts`.
- **Everything else: 0.** One sentence of a tool description changed.

## Known gaps

- **"Later" is the order in which changes reached GTD,** as in plan 058. A move from a device that syncs late wins over a GTD change made after it.
- ~~A note dragged back into Done after the Project was reopened is held, not taken in.~~ Since plan 076 it is taken in, and an old copy landing alone in Done after a reopen is too; see [plan 076](076-gtd-a-note-moved-into-done-runs-the-done-button.md#what-still-protects-him-from-an-old-copy).
- **The folder-rename guard reads only whether the old folder is still listed:**
  - A rename that syncs in pieces, with the old folder removed last, can be taken as a move. For Done, the second look a minute later decides again and holds it. For another status, it needs a folder renamed to a status name that has no folder yet.
  - A note dragged out of a folder that he then deletes before GTD looks is held with the "folder renamed" words, although it was a move.
- **An old copy restored into Done is taken in as a move.** For example, an offline device's copy comes back in Done and he deletes the newer copy, or he restores one from Obsidian's trash, iCloud's Recently Deleted or a backup. The Project is marked Done and its threads archived. Before plan 076 this was so only once the Project's status had changed again after a reopen.
- **His own folder renamed to a Done name before GTD looks.** If he drags a note into a new folder of his own and names it "Completed" before GTD's next look, about once a minute, GTD never saw the note there. It takes the rename as a move into Done.
- **A sync that stops part-way can leave the old folder listed** past both looks. The folder-rename guard then sees no rename. If the old folder goes before the second look, that look holds instead.
- **A note moved into Done by anything other than the owner** is taken in the same way, for example an agent using the Obsidian plugin's note move. GTD cannot tell who moved a note. A folder of his own named "Completed" or "done" is a Done folder.
- **The one-minute Done wait is measured in GTD's time, not sync time.** A note dragged into Done and straight back can sit in Done on the server for a whole sync interval and be taken in.
- **A note moved deeper, out of the Projects folder, or into another Project's folder of supplementary notes** keeps today's behaviour: it is shown as missing.
- **A folder already sitting at the new place** blocks the folder of supplementary notes from following. The note is held as before.
- **Outside this slice, reported and left:** a folder of his own named "Completed" beside "Done" makes every later Done by GTD hold with `status_folder_ambiguous`. This was true before this slice too.

## Review

One independent, read-only review of the slice's code before going live. It found no blocker, and the first pass on the live data changes no status, archives nothing and holds nothing.

1. **Should fix: an old copy of the note coming back into the folder GTD moved it out of was taken in as a move.** In Done, that could mark the Project Done and archive its threads, including threads opened since a reopen.
   - First fix: held in any folder GTD had moved the note out of. At checkpoint 2 that was found to break Rules 1 to 3, because GTD moves the note on every status change made in GTD: a Project deferred, made Someday or marked Done in GTD and dragged back would be held.
   - Narrowed to Done only (decision 12), with scenarios in which GTD makes the first move.
   - This reverses the brief's "no guard" for Done only. The cost is in [Known gaps](#known-gaps).
2. **Minor: the folder-rename guard is fooled both ways** by a rename that syncs in pieces, or by a folder deleted after a move. Recorded in Known gaps.
3. **Minor: a move the owner never made could be listed.** This happened after GTD moved the note but could not move its folder of supplementary notes. Fixed: the note's folder is recorded once the note is moved.
4. **Minor: a note of his own in his own folder, with an unrelated `id` property, would be listed as a note no Project follows.** Fixed: only notes with a GTD Project ID are followed there. The "Completed" folder side effect is recorded in Known gaps.
5. **Minor: a Done look still waiting kept the Project looked at every minute after the note left the Done folder for somewhere GTD does not follow.** Fixed: the wait ends when the listing no longer shows the note in Done. The sync-interval point is recorded in Known gaps.

A follow-up review of the narrowed guard answered one question: every way a linked BB thread is archived without the owner dragging the note into Done.
- **Intended:**
  - the page's Done, which archives running turns too;
  - an agent's Done;
  - a note moved into Done by anything else, such as an agent using the Obsidian plugin's move.
- **Fixed:** the reopen was not remembered when the note left Done by a route other than GTD's move or a take-in. Now it is remembered whenever GTD last had the note in Done. A scenario covers it.
- **Fixed:** a held Project's stale last path let a rename of his folder to "Completed" count as a move. The guard now uses where the held pass found the note. A scenario covers it.
- **Known gaps:** an old copy restored after the next status change; a folder renamed before GTD looks; a sync that leaves the old folder listed. See above.
- **Nothing found:** a reload, GTD's own moves, duplicates, archiving twice, field edits and reactivation archive nothing. Test and trial code cannot reach real BB.

The first review found nothing in the other categories:

- no move by GTD taken back;
- duplicates held;
- no case-only folder name taken as a move;
- no archive on the first pass after a reload, and none twice;
- no Deferred Project without a date, and no stray date;
- no ping-pong;
- no folder of supplementary notes left behind or merged;
- logs hold counts only.

## The way back

The previous build runs on a database this build has used:
- It ignores the `found` column on GTD's Project table. The column stays, unread, and the next run of this build clears it on each Project's next successful pass.
- It ignores the `status` rows in the per-field table, except in the catalog check. There, a held move would show as a problem under its reason code.
- A replaced move listed under `status` would show the generic replaced-edit sentence until it expires after seven days.
- It moves every note back to its status's folder, as before this slice.

## Go-live

Went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. The live build was byte-identical to the one compared, tried and rendered.

Before the reload:
- no Inbox Zero review was running;
- GTD had made no change for over five hours and logged nothing for over an hour and a half;
- the GTD database was backed up and checked, and the vault's Areas, Projects, People and Contexts folders were checksummed;
- the archived state of every BB thread was saved, by ID only;
- the catalog status, the catalog check and the out-of-step view were saved: in step, no holds, nothing waiting to be written, nothing listed.

Counts on fresh copies, just before:
- 156 notes, every one in its status's folder;
- no note in a folder of the owner's own or deeper;
- no duplicates, no missing note, nothing pending or failed;
- every Deferred note with a future date.

After the reload, by reads only, over one full rotation:
- all 156 notes' folders were adopted, with nothing held, taken in, dropped or listed;
- no Project's title, status or path changed, and GTD's journal has no new entry;
- no BB thread's archived state changed;
- no vault file or folder changed;
- the out-of-step view agrees, and the catalog check reports 156 Projects with no problems;
- every job that runs on its own ran, and none is overdue;
- GTD logged two information lines, once each, and no warnings;
- a fresh agent session was offered the same 48 GTD tools, with `gtd_read_in_step`'s new description sentence.
