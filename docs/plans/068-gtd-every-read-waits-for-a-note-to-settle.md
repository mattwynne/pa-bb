# 068 — GTD: the slow round waits for a note to settle too

**Status** · Live since 2026-12-11 (Vancouver time).

Plan 061 made the minute's look wait until a changed TODO section has stayed the same for a look before it takes the section in, so a line cut and not yet pasted is not taken in. The rotation, which reads 16 notes a minute, did not wait. If its read landed between a cut and a paste, the Action was deleted and the paste made a new one with a new ID ([061, known gaps](061-gtd-todo-edit-taken-in-within-two-minutes.md#known-gaps)). Other reads did not wait either: plan 058's edited notes, plan 062's writes and a projection's rebind after a rename or move.

Now every read in the minute takes in a changed TODO section only once it has settled. What a take-in accepts, matches and writes is unchanged, and so are the merge rules in `features/todo-edits.feature`. The 45 s settle, the caps (16 at the front, 8 writes), the rotation's page and order, and the schedules are also unchanged. Tools, RPC, CLI, pages and the database schema are byte-identical. No log line was added or reworded; the look's `taken_in` count leaves out a read whose section was left to settle.

## The rule

A read takes in a TODO section that differs from GTD's record only if one of these is true:

- it is the section the note settled with;
- an earlier look, at least 45 s before, found the same section;
- the note is held, and this is the section it held on.

Otherwise the read takes nothing in, writes nothing and records no hold. The section starts to settle, or goes on settling, and from the next look the look follows it as it follows any other edit. The note's Area and defer date are still taken in at that read (plan 058); they are properties, not the TODO section.

| Read | Finds | Now |
|---|---|---|
| Any read | The section GTD last read or wrote | As before |
| Any read | The note's bytes exactly as GTD last read or wrote them | As before: the record is refilled, nothing is taken in |
| A settled note picked from the queue | The section it settled with | Taken in, as before |
| A settled note picked from the queue | Another section | Not taken in or counted; settles again (this is why one scenario needs a third look) |
| The rotation, an edited note (058), a note GTD writes to (062) | A section seen at an earlier look ≥ 45 s before | Taken in |
| The same | A new section | Waits; taken in at the front once settled, usually at the next look |
| A held note | The section it held on | Read as before, so the hold can clear |
| A rename or move (projection rebind) | A changed section | Bound to the new path or name at once. The TODO take-in and GTD's TODO write wait to settle |
| A note bound from GTD's local list | Its task lines | Taken in at the bind, as before |
| A cut left in place for a whole minute | The section without the line | Settles as a deletion, as before |

**A note the look cannot follow** is one whose version Obsidian declines to show, or one the look cannot compare (no answer, or no note versions). When the rotation's read is the first sighting of a changed section on such a note, the note is read once at the next look at least 45 s later, at the front of the batch like a settled note. If that read finds the same section, the section is taken in. If it finds another section, that counts as a new sighting, so the note keeps being read only while he keeps changing it. If Obsidian does not answer that read for a note whose version it declined, the note is left to the rotation. If a settled note's version is declined, the note stops waiting, as before.

**Where the follow-up reads sit in the batch.** They join the look's queue of settled notes. So they come after plan 058's edited notes and before plan 062's writes, and they share the front's 16 places. The rotation keeps its own 16. They sit with settled notes because each is a settled note: a section seen at least 45 s apart at two looks. Putting them anywhere else would either delay a settled edit behind GTD's own writes or let them push out plan 058's edits.

## Cost and its bound

- **An edit the rotation sees first** now costs one version check at each look until it settles, then one read at the front. Before, it was taken in at the rotation's read. These reads share the 16 front places and the look's existing limits (200 notes or 10 s a minute).
- **A note that is not changing is never read by this.** A held note on its section and a note at GTD's record are each read only by the rotation: a direct test, and a scenario of eight looks.
- **A note the look cannot follow** is read once per new sighting.
  - An unanswered read leaves a declined note to the rotation.
  - While both the comparison and the read of one note keep failing without an answer, that note is read every minute. A settled note behaved the same way before this slice.
- **Time:** on copies, a quiet minute's job took 211 ms median on the base build and 267 ms on this one. With the run order reversed it was 223 ms on this build and 298 ms on base. The difference follows the run order, not the build.

## What the owner could notice

- A line cut and pasted across the rotation's read keeps its Action and the Action's ID. On copies, the base build deleted the row while the line was cut, then made a new row with a new ID and changed two others. This build kept the row and changed nothing.
- An edit the rotation sees half made reaches GTD a minute or two after that read, instead of at it.
- A note renamed or moved while he is editing its TODO section is bound at once; his edit is taken in once it settles.
- GTD's own Action change to a note he is editing waits until his edit settles, on the rotation's read as well as the look's (062).

## Changed scenarios and tests

The harness now has GTD's clock: a step can run the minute's job a minute later by that clock. No merge rule's expectation changed.

- `features/step_definitions/in-step.ts` (the out-of-step checks), `areas.ts` ("GTD checks Obsidian for changes") and `todo-edits.ts` ("GTD's TODO audit runs", and the numbered-tasks setup): the second pass comes a minute later by GTD's clock. These steps ran two passes seconds apart, so nothing could settle.
- `todo-edits.feature`, "A note that changes between GTD's two reads is held…": retitled "…and clears once the change has settled". It now runs the audit twice, a minute apart, because the hold clears at the read that takes the edit in, which now waits for the settle.
- `todo-arrival.feature`, "A note held on a line he added just before GTD read it…": three looks instead of two. A picked note whose section changed again since it settled now settles again.
- `todo-arrival.feature`, the scenario with neither the folder counter nor note versions: now "…the rotation's sighting is taken in at the next look", with the rotation's read, the tick, the next rotation read, nothing taken in yet, then taken in at the next look.
- `test/action-doors.test.ts`, the panel-read test: one more minute before the renamed heading is held.

New: a rule of nine scenarios in `todo-arrival.feature` and a rename scenario in `note-names.feature`. Eight of the nine and the rename fail on the base build; the scenario showing a held note read only by the rotation passes there by design. Also new: thirteen unit tests of the look's decisions, and two tests of a minute's read. One shows the Area taken in while the TODO section is half made; the other shows a note at GTD's record refilled and written to.

## Proof

- **Suite:** 372 unit tests, 465 + 72 scenarios and 39 UI tests pass, and tsc is clean. Inbox Zero's 6 scenarios and 72 node tests pass on both builds.
- **Surfaces:** agent tools (48), RPC methods and contract (45), the CLI's 16 commands and their help, the schedules and the classification are byte-identical to base.
- **Trial on copies** of GTD's database and the vault's four folders, with the base build and this one:
  - two full rotations gave identical results on both builds: no vault write, and no Action, Project, Area or held owner changed;
  - the only difference is the cut-and-paste control above.
- **Rendered review,** one base run and one final run: the same 233 captures, all 56 checks passed in each, and the six accessibility texts and the result file are identical.

## Review

An independent read-only review found no lost or double take-in, no half-made edit taken in and no new GTD write onto an edited note. Its findings:

1. A note whose version Obsidian declined could be read every minute. Fixed: a follow-up read that gets no answer leaves the note to the rotation, and a declined settled note stops waiting as before. Tested.
2. A note at GTD's record bytes whose stored section lacked its line endings could wait for ever and block GTD's writes. Fixed: those bytes are not an edit. Tested.
3. A rebind clears an owner's hold, and the hold comes back only at the settled read, one to two minutes later. Left: see below.
4. A read left to settle skips the inventory hold until the next read. Left: see below.
5. The local-only bind was gated. Fixed: it takes in as before.
6. A stale comment. Fixed.

The reviewer re-read the fixes. Its re-read found one problem: a note whose comparison failed and whose read was not answered could wait for the rotation. That was fixed by leaving only declined notes to the rotation. The reviewer then found nothing more.

## Found and left

- **The on-request `bb gtd ownership sync`** still takes in a TODO section as it finds it. He would meet this only if he ran that command while editing a note's TODO section.
  - *2026-12-12:* nothing ran the command, and [plan 069](069-gtd-remove-the-two-unsettled-reads.md) removes it.
- **The readback after GTD writes a Project note's properties** (a defer date, for example) still takes in the TODO section as it finds it. He would meet this only if GTD wrote that note's properties in the seconds he was typing under its TODO.
  - *2026-12-12:* GTD's own property writes never used this readback. They go through the projection, whose rebind already waits as this plan describes. The readback belonged to the guarded SDK's Area and defer-date writes, which nothing made, and [plan 069](069-gtd-remove-the-two-unsettled-reads.md) removes that unreachable code.
- **A rebound owner shows as not held for a minute or two** if its TODO section is settling; the settled read holds it again if the reason remains. GTD's writes stay blocked meanwhile because the note is settling.
- **An inventory hold waits for the next read** when a read is left to settle, as it already did when a note changed under a read.

## Size

Non-test GTD source is 18,287 lines, against 18,207 at the slice's base (+80), counted as `.ts`, `.tsx`, `.css`, `.mjs` and `.js` under `plugins/gtd` outside `test/`, `features/`, `docs/` and `skills/`:

- **New behaviour: +66.** The look's settled check and its follow-up of notes it cannot follow, the delivery's gate and the minute's use of them. The review's fixes added 10 of these.
- **Wiring: +11.** One look shared by the minute and the rebind, and the check passed through.
- **Everything else: +3.** A helper moved to the owner-notes adapter, and a comment.

## Go-live

Live on 2026-12-11 (Vancouver time), with one reload. BB built the new server bundle from the checkout at the reload, and it holds the new look.

Before it:
- No Inbox Zero review was in progress, and GTD had been quiet for over two hours.
- Saved: a consistent backup of GTD's database, checksums of the vault's Areas, Projects, People and Contexts folders, `catalog status`, `catalog check` (156 Projects, no problems) and the in-step view (in step, no holds, nothing waiting, no owner with unwritten Action changes).

Over the next 21 minutes, which is more than one full rotation of 11, with reads only:

- No Project, Area or Action changed, and GTD's journal did not move. No vault file changed (660 entries, the same checksums), as expected with no unwritten changes.
- Every job ran and none is overdue. The import runs only when needed and ran neither before nor after.
- The in-step view and `gtd_read_in_step` agree, with nothing held and nothing waiting. `catalog check` agrees with before.
- The log shows the same three start-up lines as the last start, once each, and nothing else: no warning, nothing repeating.
- A fresh agent session was offered the same 48 GTD tools, in the same order.
- The minute's work, 19 runs before and 21 after:

  | Job | Median before | Median after |
  |---|---|---|
  | listings | 61 ms | 58 ms |
  | projection | 124 ms | 127 ms |
  | TODO audit | 1,593 ms | 1,582 ms |

  The first TODO audit after the reload took 6.6 s, because the first look checks every note once.
- Each minute's start, 15 minutes before and 20 after:
  - **Listings:** no minute was skipped, and every start was within 0.7 s of the minute.
  - **The reactivation check:**
    - it did not run in the minute of the reload, which began 4 s before that minute;
    - in the first minute after, it started 7.2 s into the minute, against its usual 2.2 s;
    - every five minutes it starts about 5 s in, behind the People check, both before and after the reload.
