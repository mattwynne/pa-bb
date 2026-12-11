# 062 — An action changed in GTD shows in its note at the next look

**Status** · Delivered and running on local-path BB.

The owner's words, on 11 December, on hearing that an edit in a note takes up to 12 minutes to reach GTD: "12 minutes seems long".

Plan 061 made an action ticked, added or reworded in a note reach GTD in one to two minutes. The other direction was still slow. An Action added, ticked, reworded or deleted in GTD itself, on a page or through an agent's tool, was written to its Project's or Area's note only when GTD's rotation reached that note: 16 notes a minute, so up to about 12 minutes on his vault. It happened at plan 061's go-live: two Actions ticked in GTD five and seven minutes after the reload reached their Area note when the rotation came round. He works in GTD and in Obsidian in the same sitting, so for those minutes the note he was looking at was wrong.

Now GTD writes its own Action changes to the note at the next minute's look, usually within a minute.

Only *when* the delivery runs has changed. What it writes to a note, and what the take-in accepts, matches and writes, are unchanged. The settle step, the folder counter's check and the rotation are unchanged. Tools, RPC, CLI and pages are unchanged.

## How it works

GTD already knows, from its own records and without asking Obsidian, which Projects and Areas have Action changes not yet written to their note: the out-of-step view counts them. Each minute, after it checks the notes settling from an edit and before the folder counter's check:

1. **Find the owners waiting.** GTD lists the owners whose Actions differ from what their note last showed, or whose save is not yet confirmed, in the order it first found each one waiting. Only owners whose Action list GTD keeps, in the selected vault, not moving and not held are taken; a note that changed while GTD wrote it, or that Obsidian did not answer for, is taken again (see [Notes that cannot be written](#notes-that-cannot-be-written)).
2. **Check each note's version,** up to 8 owners that can be written. A note whose version is the one GTD last read or wrote, or whose TODO section still matches GTD's record, can be written now. A change elsewhere in the note, such as a conversation or a line under another heading, does not hold it up.
3. **Leave a note he is editing.** A note whose TODO section changed starts to settle, as plan 061's edits do, and is not written. Once a later look, at least 45 seconds on, finds the section the same, the note is read at the front of the minute's batch through the existing take-in, which takes his edit in and writes GTD's change in the same pass.
4. **Write ahead of the rotation.** The owners that can be written go to the front of the minute's batch after plan 058's edited notes and plan 061's settled notes, sharing those 16 places. The rotation's page of 16 follows as before. The existing delivery runs on each, under the owner's lock.
5. **Write only to the version the look found.** If the note's version at delivery is not the one the look just checked, because it changed in the seconds between, GTD neither takes it in nor writes, records no hold, and checks it again at the next look. A save GTD had started and not confirmed is settled from its receipt first, and the version GTD then looks for is the one it saved.

### What the delivery does when the note and GTD have both changed

Unchanged, and now seen within a minute instead of within twelve. GTD first takes in the note against the version it last wrote or read, then writes its own list back:

- A field the owner changed in the note wins over the same field in GTD. A field only GTD changed keeps GTD's value: he ticks a line and GTD gave it new words, and both stay.
- Lines he added become new Actions. A line with the words of an Action GTD added but has not yet written is that Action.
- A line he deleted deletes the Action. If he also added lines in the same edit and GTD had changed that Action, GTD keeps it and writes it back rather than guess.
- An Action GTD deleted stays deleted, unless he ticked it in the note meanwhile; then it comes back, done.
- His new order is kept. An Action GTD added goes where GTD put it: first.
- GTD writes the list only if the note still has the version it just read. If he typed in those seconds the write is refused, the page says GTD tries again shortly, and the next look tries again.

Every one of these rules has a scenario in `features/todo-edits.feature`. Seven were added by this slice, describing what the code already did, and passed on the build before.

### GTD's own write

A TODO write sets the version GTD last read to the saved version, as plan 061 says, so the next look does not read the note again. A scenario shows a note GTD has just written is not read at the next two looks and no Action changes.

GTD's write does move Obsidian's folder counter, so the next minute checks every note's version (about 4 to 4.5 s live; plan 061). GTD cannot safely tell that the counter moved only because of its own write. Obsidian moves the counter once for each file event and metadata-cache recompute, and how many steps one write causes is not fixed: recomputes can merge or split. Subtracting GTD's own steps could hide an edit of his made in the same seconds, and a missed edit is worse than a few seconds of work. So the full check stands after each minute that writes.

### Notes that cannot be written

- **A note that has gone, or that Obsidian declines to show,** is tried once at the look, then not again until GTD's record for that owner changes, such as another change made in GTD.
- **A note in a sync conflict** is held by the first delivery, as before, and left to the rotation.
- **A note held for any other reason,** such as a TODO section GTD cannot read exactly, is left to the rotation and to plan 061's look, which reads it again once its TODO section changes.
- **A write that met a note changing, or that Obsidian did not answer,** is tried once more at the next look. A second failure in a row waits for the rotation or for GTD's record to change. Typing under another heading while GTD writes is the common case: the next look writes it.
- **With Obsidian not answering at the look,** nothing is written, GTD's change stays recorded and the out-of-step view counts it as waiting, as before. The first look at which Obsidian answers writes it.

### Logs

Counts only, never a name, path or text: `GTD todo_changes stage=write outcome=written notes=… waiting=…`, once in a minute that writes one or more owners' changes this way. `waiting` is how many owners still have changes to write, as the out-of-step view counts them. Nothing is logged on a quiet minute.

## Speed

From a change made in GTD to the note on the server showing it:

- **Usually** at the next minute's look: under a minute, about half a minute on average, plus the job's own seconds before the TODO audit runs.
- **When he is editing that note's TODO section,** it waits until the section settles: two to three minutes after his last change, and then his edit and GTD's change go in one pass.
- **When more than 8 owners wait,** or his edits fill the 16 places at the front: one more minute for each 8 owners.
- **When the note changed in the seconds between the look and the write:** one more minute.
- **A held note, or one Obsidian will not show:** the rotation, as before, up to about 12 minutes.

From the server to his device, add however long iCloud takes.

## Cost each minute

- **A quiet minute** is unchanged: one counter call. GTD's own records are read to find owners waiting; no Obsidian call is made when there are none.
- **A minute with GTD changes** costs one version check per owner waiting, a section read where the version changed, and the existing delivery for each owner written, up to 8.
- **The minute after a write** checks every note's version, about 4 to 4.5 s live, inside plan 061's 10 s cap.
- **A day of many changes:** each minute in which GTD writes is followed by one full check. Before, several changes to one owner within 12 minutes went out as one rotation write; now each minute with a change writes the note again. An agent working through a Project's actions for ten minutes can cause about ten writes and nine full checks, where there was one of each. It stays inside the check's 10 s and the minute's 45 s.

In a fake host on copies of his vault's 173 owner notes, the whole minute job, median and worst of 11 runs: 212 ms and 236 ms on a quiet minute, 244 ms and 280 ms writing one note, 253 ms and 323 ms on the minute after (all 173 versions checked), and 305 ms and 375 ms writing 8 notes. The build before gave 223 ms on a quiet minute. The fake host answers far faster than live BB, so these show the job's own work. The live times are in [Go-live](#go-live).

## Scenarios

`features/gtd-writes-arrival.feature`, written first. On the build before, 12 of its first 17 failed; 5 passed there by design, because that build never writes early and never starves the rotation: the settle, starvation, gone, conflict and held scenarios guard the new path. The two added after the review failed on the change before its fixes.

- **A change made in GTD shows in the note at the next look, ahead of the rotation:** an action added to a Project; ticked in an Area; reworded, as the same line; deleted; a change elsewhere in the note does not make GTD's change wait; one log line with counts only, and nothing on a quiet minute.
- **A note the owner is editing is not written onto:** a change made in GTD while his TODO edit settles waits, then both are kept in one pass; a TODO section that changes between the look and the write is neither written nor taken in at that look; GTD's change waits while he writes under another heading and is in the note at the next look, with nothing he wrote lost.
- **GTD's own write is not read back:** not read at the next two looks, no Action changed.
- **Order and bounds:** his settled edit is read before GTD's change, and GTD's change before the rotation; changes to 20 notes are written 8 a minute, oldest first, none dropped; with GTD changing 16 notes every minute the rotation still reaches every note.
- **A note that cannot be written is not retried every minute:** a gone note; a note in a sync conflict; a note whose write keeps failing is tried twice, then left, and the 8 other notes are written; a held note is not written by this path and is written once the hold clears.
- **With Obsidian not answering:** the change is counted as waiting and is in the note at the first look after Obsidian answers; a write Obsidian does not answer is tried again at the next look.

`features/todo-edits.feature` gained the seven merge scenarios above and one for a write refused while he types elsewhere. The Obsidian stand-in now replays a section save, as Obsidian does.

### Expectations changed

None in the existing suite.

## What stayed the same

Compared with the build before, by capturing every registration in a fake host: the agent tools, the RPC methods and contract (48), the CLI's 17 commands and every help text, schedules and the offline classification table (98 lines) are byte-identical. The rendered review of every page, at both widths, gives the same files, checks log, accessibility text and result; see [Rendered review](#rendered-review).

## Trial on copies

The final build ran in a fake host over fresh copies of the owner's GTD database and of the vault's Areas, Projects, People and Contexts folders: 156 Projects and 173 Project and Area notes. The build before ran over the same copies.

- **Two rotations** (13 looks each) checked every version once at the first look and changed nothing: no Action, Project or Area, no vault write, no write log line.
- **Controls,** on the in-memory copy only, through GTD's own tools: one Action added to a Project and one ticked in an Area, on notes the rotation would not reach for two looks. Both were in the copy's notes after the next look: two vault writes, the two notes the only ones changed, one log line `notes=2 waiting=0`, and neither note read back at the following look. On the build before neither was in its note after that look, and the out-of-step view counted two waiting.
- **The settle control:** the owner's tick on one Action in a Project note, and GTD's rewording of another Action in it while that TODO section settled. After the first look GTD's change was not in the note and the tick not yet taken in; after the second both were, with 28 Actions before and after and the same IDs.
- As in plan 061's trial, the out-of-step view lists two to four checks as overdue in both builds, because the trial's clock moves faster than the fake host runs every job.

## Inbox Zero

Inbox Zero's own tests, unedited, against this build and the build before: 6 scenarios, 37 steps and 72 node tests, passing, in both.

## Rendered review

One default rendered run of the build before and one of the final build, every page at 1280 and 390 pixels wide. The first run of the build before failed after 42 seconds on a click in BB's sidebar, before any GTD page, and was run again once. Both runs passed every check, with the same 221 files, an identical checks log, identical accessibility text and an identical result. This slice changes no page, so pixels were not compared: plan 061 measured that two runs of the same build differ on about half the screenshots by timing alone.

## Size

Non-test GTD source is 17,713 lines, against 17,612 at the slice's base (+101), counted as in plan 058:

- **New behaviour: +98.** The owners waiting and their order, the version check before writing, the guard at delivery, the retry and the memory that stops one, the matched-version record, the place in the batch and the log line.
- **Port declarations and wiring: 0.** The version the look found is passed through four existing signatures.
- **Everything else: +3.** The TODO-section comparison, shared with plan 061's check.

## Known gaps

- **More writes on a busy day.** Each minute with a GTD change writes the note again, where the rotation used to gather several changes into one write. That means more iCloud uploads of a note he may have open on another device, so a little more chance of an iCloud sync conflict on that note, and one full version check after each writing minute. A remedy was not taken: GTD could wait until its own changes to an owner have been quiet for one look before writing, so a run of changes goes out as one write, at the cost of up to a minute more for every change.
- **An edit not yet on the server is invisible.** GTD waits for a TODO edit it can see. An edit still on his device, not yet brought by iCloud, cannot be seen; GTD's write then lands first and his device's copy meets it as any concurrent change does. This was true of the rotation's writes too; they are now more frequent.
- **A minute whose front of the batch runs out of time.** The rotation keeps its 16 places, but it runs after the notes at the front. In a minute whose edited, settled and written notes use up the 45 seconds, the rotation stops where it was and continues the next minute.
- **Oldest first is by the minute GTD noticed.** Owners changed in the same minute are taken in GTD's own order, not the order of the changes.
- **A held note waits as before.** A note held for a reason other than a changed note or no answer gets GTD's change through the rotation, or through plan 061's look once its TODO section changes.
- **A note that failed once and then waits to settle** keeps its one retry spent, so its next failure leaves it to the rotation.
- **The memory is in memory.** After a reload, every owner waiting is checked again at the first look and written if it can be.
- **The cheaper signal** that would remove most of the full checks needs an Obsidian change, as plan 061 says. It is for the owner to decide.

## Review

One independent, read-only review of the slice before going live, then two reads of the fixes. No blocker.

1. **Should fix: a brief failure during the write sent GTD's change back to the rotation.** Fixed: a write that met a changing note or no answer is tried once more at the next look, then left. A scenario covers it.
2. **Should fix: an owner GTD does not keep the Actions of, held for good, could take every place every minute.** Fixed: only owners whose Action list GTD keeps are written this way. A scenario shows a note whose write keeps failing does not hold back the others.
3. **Minor: a version recorded without a TODO comparison could skip the settle wait.** Fixed: only a version whose TODO section matched GTD's record, tied to that record, skips the section read.
4. **Minor: more writes and full checks on a busy day.** Recorded in Known gaps.
5. **Minor: a save GTD had not confirmed looked like the owner's edit.** Fixed: it goes straight to the delivery, which settles the receipt first, and the guard then looks for the version GTD saved.

The second read found that a successful write did not clear the retry, and that a matched version outlived GTD's record. Both fixed. The third read found nothing.

## The way back

The previous build runs unchanged on a database this build has used: this slice adds no table, column or setting. Its memory is in memory and goes with the reload.

## Go-live

Went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. iCloud sync kept running and the Obsidian plugin was not touched. The live build was byte-identical to the one compared and tried. The build took under a second.

Before the reload:
- no Inbox Zero review was running, and GTD had been quiet for over 15 minutes;
- the GTD database was backed up and checked, and the vault's Areas, Projects, People and Contexts folders were checksummed;
- the catalog status, the catalog check and the out-of-step view were saved: in step, no holds, no owner waiting to be written, nothing overdue; the catalog check reported 156 Projects with no problems;
- Obsidian reported no note in a sync conflict in the Projects and Areas folders.

The first look found the folder counter available and, as the first look after a start always does, checked every note's version: that minute's TODO audit took 6.1 s, against 1.0 to 1.8 s on the minutes after. No owner was waiting, so nothing was written.

The every-minute jobs, 13 minutes before and 20 after:

| Job | Before | After |
| --- | --- | --- |
| Listings | 48–77 ms | 47–87 ms, and 132–208 ms on three minutes |
| Projection | 102–175 ms, and 2.9 s once, its inventory refresh | 93–267 ms, and 2.7–3.0 s four times, its inventory refresh |
| TODO audit | 0.95–1.8 s | 0.98–1.8 s, and 6.1 s on the first look |

The start of every minute's run was recorded for 15 minutes before the reload and 20 after. Every run seen started 3.83 s past the minute, within 10 ms of each other, from 15 minutes before to 18 minutes after; none was skipped and none was late. The reload's own start-up run came between two minutes, and the next minute's run started on time. One run, 19 minutes after, was not seen: the recorder stopped at its time limit and GTD keeps only each job's latest run. The run after it started on time. Memory pressure stayed at or under 0.14 throughout. CPU pressure rose to about 10 % for a few seconds every five minutes, away from the minute's start, before and after the reload alike.

After the reload, by reads only, over 20 minutes, more than one full rotation (11 minutes):
- no Action, Project or Area changed, GTD's Project journal has no new entry, and no Action changed in GTD during the watch, so there was no change to time;
- no vault file changed;
- no BB thread's archived state changed;
- the out-of-step view agrees, with nothing held, gone or waiting, and the catalog check reports 156 Projects with no problems;
- every job that runs on its own ran, and none is overdue;
- GTD logged three information lines, once each, at start, and no warnings; no minute wrote, so no write line;
- Obsidian still reported no note in a sync conflict in the Projects and Areas folders;
- a fresh agent session was offered the same 48 GTD tools.
