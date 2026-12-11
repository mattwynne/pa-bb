# 064 — The three faults the adapter split left, closed

**Status** · Delivered and running on local-path BB.

[Plan 063](063-gtd-note-syncing-adapter-split.md) split GTD's note-syncing adapter without changing behaviour, and left three faults it found. This slice closes them. The third needed one small change of behaviour, a bounded second read, and that change comes first below because it is the one thing the owner could notice.

## What the owner could notice

**A tick made while he keeps writing in the same note could wait about 11 minutes, and now waits one more look.** When GTD reads a settled TODO section, it reads the note twice and checks that nothing changed in between. If he saved the note between those two reads, for example while writing under another heading, the read was held as "the note changed while GTD read it". The note was then left to the rotation, which comes round about every 11 minutes, because typing elsewhere does not start a new settle. Now the note is read again at the next look, once. Its section has already settled, so it does not wait to settle again. If that second read is held the same way, the note is left to the rotation, so no note is read every minute because a hold never clears.

**An Area or defer date typed into a Project note, at the moment a projection rebinds the note, is taken in one look later.** The old behaviour was sometimes quicker by accident. A rebind that happened to fall inside the few seconds the minute's run was open joined that minute's record, so its take-in ran at once. A rebind at any other time waited for the minute's own delivery, and now every rebind does. The same goes for the read of the note's Conversations section, which now happens at the minute's own delivery of that note. Nothing is lost, nothing is taken in twice, and nothing is written onto his edit.

**One fewer read for nothing.** A note held on a line he added just before GTD read it is no longer read again when he then writes elsewhere in the note. He would not see this, apart from fewer reads.

## The faults and what changed

### The read that met a changing note (with fault 3)

The holds read again at the next look, once, are these, met after the delivery has read the note:
- **'observation'**: the note changed while GTD read it; or GTD's write to it was refused because it had changed; or a note GTD does not keep differs from GTD's Actions with no request waiting. Another read does not clear the last case, so there the second read is wasted.
- **'unavailable'**: Obsidian did not answer, or anything else failed.
- **'receipt'**: a save's outcome was not yet certain.

The bound is once. A second such hold in a row leaves the note to the rotation. The one retry is given back by a read that does not hold, or by a new TODO section starting to settle. So a hold that another read does not clear costs at most one wasted read per settled edit. The retried note is read only at a look that compared it, so a TODO edit he made since its first read settles before it is taken in.

Two holds that another read can clear are left out:
- **'inventory'** comes after the delivery has read and taken in the note: the listing of the vault's folders was incomplete. Reading the note again does not complete the listing.
- **'legacy_pending'** waits for an older kind of plugin request to be accepted. Reading the note again does not accept it.

Both stay with the rotation, as [plan 061](061-gtd-todo-edit-taken-in-within-two-minutes.md) says. A test ties the list of holds read again to the "tries again" words, minus these two.

The holds GTD's own writes retry ([plan 062](062-gtd-own-action-changes-reach-the-note-at-the-next-look.md)) are a separate set without 'receipt': a save whose outcome is uncertain is settled at a read, from its receipt or by replaying that same save, never by a new write. The look's set is named `readAgainHolds` so the two are not confused.

**Fault 3, one read too many after a held read.** The look remembered the TODO section it had queued, not the one the delivery read. Now the delivery returns the section it read, and the look remembers that one. A delivery that held before reading the note keeps the section that was queued.

### Fault 1, a record of writes under way that nothing read

The guarded SDK added each write that touches no owner's note to a set and removed it afterwards, and nothing read the set. Its one reader was the check before GTD's own Project move, and that check went with the move. The set is removed. Nothing else changes in what the guarded SDK lets through:
- a write to an owner's note is refused, except a Project note's Area or defer date, which runs under the owner's lock with a checked read before and after;
- other writes run as they did, past the move fence.

Two gaps in that fence are recorded below as found and left.

### Fault 2, a delivery outside the minute added to the minute's record

While the minute was open, a rebind from a projection woken by a page or a tool added the version it read to the minute's record and ran plan 058's take-in of an Area or defer date. Now the minute makes its own record each minute and hands it only to the deliveries in its own batch. The rule for the take-in (a Project GTD keeps) lives with the minute's decisions in `application/minute-batch.ts`, not in the composition root's callback. A rebind reads and takes in the note's TODO edit as before; its Area or defer date waits for the minute's own delivery.

## How it was shown

- **The suite:** 347 unit tests (339 before) and 454 + 72 scenarios (451 + 72 before) pass, with tsc and the UI tests. No existing test or scenario changed. Each fault's test was seen failing first.
- **Tools, RPC, CLI and classification:** the agent tools, the RPC methods and contract (48), the CLI's 17 commands with every help text, the schedules and the offline classification table (98 lines) are byte-identical to a capture taken before the slice.
- **Same-behaviour trial on copies**, plan 063's trial with three steps added. The build before and the final build ran over the same fresh copies of the owner's GTD database and of the vault's Areas, Projects, People and Contexts folders. The runs were identical step by step except at these steps:
  - **A rebind inside the minute.** Before, the Area is taken in at look 1 and three Conversations sections are read at the minute's end. After, both happen at look 2 through the minute's own delivery. The vault is the same at the end of the step.
  - **A save landing between GTD's two reads of a note with a fresh tick.** Both builds hold the note after look 2. After look 3 the build before still holds it with the tick not taken in; the final build has taken it in, holds nothing, and its out-of-step view agrees.
  - **A note held on a line added just before GTD read it, then writing elsewhere.** The build before reads the note again; the final build does not.

  By the next step both builds again had the same Actions, apart from their IDs. The final build draws one more ID from the rebind step on. The later take-in wakes the projection once more, and that pass draws a request ID for People and writes nothing.
- **Every-minute job times**, 11 runs of each kind (milliseconds, median and range):

  | Minute | Before | After |
  | --- | --- | --- |
  | Quiet | 218 (203–285) | 238 (209–341) |
  | Writing | 244 (227–346) | 248 (217–289) |
  | Checking | 254 (224–362) | 254 (231–368) |

  In the previous trial run the quiet minute went the other way, 237 before against 210 after, so the difference is noise.
- **Inbox Zero's own tests**, against both builds: 6 scenarios, 37 steps and 72 node tests, passing in both.
- **Rendered review**, one run of each build at 1280 and 390 pixels wide: the same 54 checks passed, with identical accessibility text and result.

## Size

Non-test GTD source is 18,379 lines, against 18,336 at the slice's base (+43). It is counted as in plan 058: `.ts`, `.tsx`, `.css`, `.mjs` and `.js` under `plugins/gtd` outside `test/`, `features/`, `docs/` and `skills/`.

- **New behaviour: +25.** The minute's own record and its take-in rule, 12. The retry and the rule that a retried note is read only at a look that compared it, 13.
- **Port declarations and wiring: +5.** The record handed through the batch to the delivery, and the section digest shared from `owner-notes.ts`.
- **Removed: −12.** The record nothing read, and the delivery's old open-minute record.
- **Comments and blank lines: +25.**

The tests add 268 lines.

## Review

One independent, read-only review before going live. It found nothing that loses an edit, takes one in twice or writes onto his text, and no note read every minute because of the retry. Its findings:

1. **Low risk: 'observation' and 'unavailable' cover more than a note that changed under the read.** Each case is bounded to one extra read or write per settled edit. The set was kept and its comment now says what it covers.
2. **Low risk: a retried note skipped settling, so a look that could not compare it still read it.** That read could take in a line cut and not yet pasted. Fixed: a retried note is read only at a look that compared it.
3. **Structure: two exported sets with one name and different members.** The look's set is renamed `readAgainHolds`.
4. **Nit: a retry dropped without a read leaves a held note with no remembered section.** The next typing in the note costs one read. Left.
5. **Nit: retry marks for owners that go away are kept until reload.** Harmless; left.
6. **Nit: plan 063 was not yet updated.** Done with this plan.

The same reviewer read the fixes. It found that a retried note cannot be stranded: it is compared first at each look and costs at most one version check a minute while compares fail. It raised one nit that is recorded below, and one comment that was corrected.

## Faults found and left

1. **The guarded SDK fences an Area's note but not the Area's folder.** A write into the folder can run while the projection renames it.
2. **`moveFence` reads move checkpoints that nothing sets any more.**
3. **An Area or defer edit can wait for the rotation.** When the minute's own delivery holds before reading a note, an Area or defer edit already marked as sent waits for the rotation. A fix would leave the edit unsent when the delivery did not read the note.
4. **A held note can be checked every minute for nothing** (present before this slice). This happens to a note held for 'observation' or 'unavailable' when GTD has its own change waiting for it. The note's version and section are read once a minute until the rotation reads it, though nothing is taken in or written. GTD's own writes compare the section with GTD's record, not with the section the note held on. A fix would compare with the held section.
5. **A retried note whose Area or defer date was also edited enters the batch through that edit.** It is then read even at a look that did not compare it, as every note read for such an edit already is. A fix would have the batch skip a retried note that the look did not compare.

## The way back

The previous build runs unchanged on a database this build has used. This slice adds no table, column or setting, and its memory goes with the reload.

## Go-live

Went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. iCloud sync kept running and the Obsidian plugin was not touched. The live build was byte-identical to the one compared and tried.

Before the reload:
- no Inbox Zero review was running, and GTD had been quiet for over an hour;
- the GTD database was backed up and checked, and the vault's Areas, Projects, People and Contexts folders were checksummed;
- the catalog status, the catalog check and the out-of-step view were saved: in step, no holds, no owner with Action changes waiting to be written, nothing overdue; the catalog check reported 156 Projects with no problems.

The every-minute jobs, 15 minutes before and 20 after (milliseconds):

| Job | Before | After |
| --- | --- | --- |
| Listings | 49–80, median 53 | 50–89, median 56 |
| Projection | 99–119, and about 3 s three times, its inventory refresh | 100–135, and about 3 s three times, its inventory refresh |
| TODO audit | 1,001–1,829, median 1,434 | 1,097–1,914, median 1,426, and 6.3 s on the first look, which checks every note's version as the first look after a start always does |

The start of every minute's run was recorded for 15 minutes before the reload and 20 after. Two things stood out:
- **Five minutes before the reload, under the build before, the runs moved from 4.5 s to 8.1 s past the minute.** They then kept that new place every minute, 60 s apart. The backup of GTD's database had just started, which is the likely cause.
- **The reload came 5 s before a minute's run.** GTD's start-up run took that minute's place, so its request check did not run in that one minute. The next minute's run started on time.

No other run was skipped or late. Memory pressure stayed under 1.

After the reload, by reads only, over 21 minutes, more than one full rotation (11 minutes):
- no Action, Project or Area changed, and GTD's Project journal has no new entry;
- no vault file changed, as no owner had Action changes waiting;
- no BB thread's archived state changed;
- the out-of-step view agrees, with nothing held, gone or waiting, and the catalog check reports 156 Projects with no problems;
- every job that runs each minute ran, and none is overdue; the hourly history job is not due;
- GTD logged its three start-up information lines, once each, and no warnings;
- a fresh agent session was offered the same 48 GTD tools.
