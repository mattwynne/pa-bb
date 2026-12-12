# 069 — GTD: the last two reads that took in an unfinished edit, removed

**Status** · Live since 2026-12-11 (Vancouver time).

Plan 068 made every read in the minute wait for a changed TODO section to settle. It left two paths that still took in a section as they found it ([068, found and left](068-gtd-every-read-waits-for-a-note-to-settle.md#found-and-left)). Nothing used either path, so this slice removes them instead of making them wait:

- **The on-request command `bb gtd ownership sync`.** It listed the owner notes, then read and took in each note's TODO section at once. No skill, schedule, page, tool, script or other plugin ran it. It is gone, with the port and the "fresh listing" switch only it used.
- **The guarded SDK's allowance to write an owner note's Area or defer date, and the readback after that write.** The readback took in the note's TODO section as it found it. GTD's own property writes never used this path: they go through the projection, which has its own SDK and already waits (plan 068's rebind). The only writes through the guarded SDK are People bio and photo saves, which never touch an owner note. A write to an owner note through the guarded SDK is now refused.

Nothing else changed. What a take-in accepts, matches and writes is unchanged, as are the merge rules, the 45 s settle, the caps (16 and 8), the rotation and the schedules. Agent tools and RPC are byte-identical. The CLI differs by exactly the one command, and the offline classification table by exactly its row. Pages and the database schema are unchanged.

## The rule

GTD takes in a change to a note's action list only after it has settled. The exceptions are the first read of a note GTD has just started following, and the few seconds after it.

That sentence is accurate. "A note GTD has just started following" covers three cases:

- a note found for the first time;
- a note GTD wrote for a Project or Area whose Actions it held with no note;
- the one-time imports, which are first reads of every note.

| Path | Before | Now |
|---|---|---|
| The minute's look, rotation, edited notes and GTD's own writes | Waits for the section to settle (068) | Unchanged |
| A rename or move (projection rebind) | Binds at once; the take-in waits (068) | Unchanged |
| GTD's own Area or defer-date change | Through the projection; waits (068) | Unchanged |
| `bb gtd ownership sync` | Took in the section as found | Removed: `unknown command 'ownership sync'` |
| A guarded write to an owner note's Area or defer date | Written, then the section read back and taken in as found | Refused with the existing refusal; nothing read, taken in or written |
| A People bio or photo save | Through the guarded SDK | Unchanged: same calls, answers and time limits |
| A note GTD has just started following | Its task lines taken in at the bind, then delivered at once | Unchanged (see found and left) |
| The one-time imports | Take in each note as found | Unchanged |

The refusal is GTD's existing `invalid_source` answer: "GTD invalid source." with the hint "The backend returned invalid inventory metadata. Check its integration and GTD plugin logs." Before this slice, the guarded SDK already gave that answer to every write to an owner note except an Area or defer-date property write.

## Cost and its bound

- **Holds can no longer be cleared on request.** A `binding` or `inventory` hold clears when the minute next takes a fresh listing, which can take up to about 5 minutes, or when the rotation reaches the note, which takes about 11 minutes. There is no way to make that happen sooner.
- **There is no longer a slower listing to fall back on.** The command listed Projects with a 60 s limit; the minute lists them with 12 s (Areas keep 60 s). If listing the Projects folder ever took longer than 12 s every time, a `binding` or `inventory` hold on a Project would not clear until a listing succeeded, and nothing could ask for a slower one. Today the whole minute's TODO audit, listing included, takes about 1.5 s.
- **Time:** on copies, a quiet minute's job took the same on both builds (see Proof).

## What the owner could notice

Nothing in everyday use. If he ran `bb gtd ownership sync`, he now gets "unknown command". A line he cuts and pastes back while running that command no longer loses its Action: on copies, the base build deleted the Action when the command ran, then made a new one with a new ID when the rotation reached the note nine minutes later. This build kept the Action and its ID throughout.

## Found and left

- **A note GTD has just started following is delivered in the seconds after its first read, without settling** (`adapters/owner-binding.ts`, the delivery after a bind from GTD's local list). GTD reads the note to take in its task lines, then delivers its Actions straight away. An edit he makes between those two reads is taken in as found. He could meet this only by typing under the TODO heading of a note GTD has just created or found again, within a few seconds of GTD finding it.
- **The one-time imports take in each note as found.** They run once per installation, on the first start after an upgrade, before GTD follows any note. He could meet this only by editing a TODO section while that first import is running.

## Changed scenarios and tests

- `features/note-names.feature`: a new rule of four scenarios, "GTD's own change to a Project does not take in an edit he has not finished". It covers a defer, a rename, a move to Someday and a change of Area while he edits. They pass on the base build too, because plan 068's rebind already made those reads wait. They are not failing-first tests: they pin that GTD's property writes follow the rule without the removed path.
- `test/guarded-writes.test.ts` (new): a write to an owner's note through the guarded SDK is refused, and nothing is read, taken in or written. It fails on the base build, which made the write and its readback.
- `test/cli-doors.test.ts`: the `ownership sync` calls are removed, and one call pins that `ownership sync` is not a command. That call fails on the base build. In the pins, the other changes only renumber masked IDs.
- `features/support/offline.ts`: the command's classification row is removed.

## Proof

- **Suite:** 373 unit tests, 469 + 72 scenarios and 39 UI tests pass. tsc and the SDK types check are clean. Inbox Zero's 6 scenarios (37 steps) and 72 node tests pass on both builds.
- **Surfaces:** the agent tools (48) and RPC methods (45) are byte-identical. The CLI's 16 commands become 15; the only other difference in help text is the missing `ownership sync` line in the command list.
- **Trial on copies:** both builds ran over copies of GTD's database and the vault's Areas, Projects, People and Contexts folders, first settled once on the base build. Through start-up and 22 minutes, which is two full rotations:
  - both builds gave identical lists, counts, holds (none), tables and log lines (no warnings), with times masked;
  - neither build attempted a vault write, and no vault file changed.
- **Time:** over the 9 quiet minutes after the first rotation, the median minute's job took 175, 178 and 191 ms on base and 185, 182 and 203 ms on this build, in three pairs of runs that each started with base. With this build run first, it took 174 ms on this build and 175 ms on base. The difference follows the run order, not the build.
- **Control on copies:** an open line in an active Project's TODO section was cut, then pasted back.
  - With GTD's own defer between the cut and the paste, the note moved and the Action kept its row ID, on both builds.
  - With `ownership sync` between the cut and the paste, base deleted the Action at once. Nine minutes after the paste, when the rotation reached the note, it made the Action again with a new ID. On this build the command is unknown, and the Action kept its row ID through all 14 minutes.
- **Rendered review,** one base run and one final run: the same 214 captures, the same 54 checks passed in each, and the six accessibility texts and the result file are identical. The first base run stopped when a click on GTD's entry in BB's own sidebar did not navigate in time; its rerun passed.

## Review

An independent read-only review found nothing that called either path and nothing that relied on them. It found no People save that now behaves or answers differently, and no hold that now never clears. It also found no other read that takes in a TODO section without settling beyond the two left above. Its findings:

1. **The command was the only way to list Projects with a 60 s limit.** This was already there; the removal takes away a workaround. Left, and recorded as a cost above. Today's listing is far inside 12 s, and this slice does not change time limits.
2. **This plan did not exist yet, and the README said an Area is reconciled "each minute".** The plan is written. The README now says GTD reconciles an Area when its every-minute rotation reaches it.

## Size

Non-test GTD source is 18,217 lines, against 18,287 at the slice's base (−70), counted as `.ts`, `.tsx`, `.css`, `.mjs` and `.js` under `plugins/gtd` outside `test/`, `features/`, `docs/` and `skills/`. 27 lines added and 97 removed:

- **New behaviour: 0.** The guarded SDK's existing refusal now also covers Area and defer-date writes; no new code decides anything.
- **Port declarations and wiring: +9 −12.** The ownership adapter's wiring of the guarded SDK and the audit, the delivery's exports, the minute's call and the inventory's exports.
- **Everything else: +18 −85.** The command and its catalog function, the readback and the writers only it used in the guarded SDK, the audit's command and fresh-listing switch, and their comments.

## Go-live

Live on 2026-12-11 at 22:28 (Vancouver time), with one reload. BB built a new server bundle from the checkout at the reload. Unlike the bundle before it, it holds neither the removed command's name nor its summary.

Before it:
- No Inbox Zero review was in progress: the board's threads were idle and nothing was applying.
- GTD had made no change for hours. Over the last 15 minutes before the reload, none of its journals, requests, Actions, Projects or Areas changed.
- Saved: a consistent backup of GTD's database, checksums of the vault's Areas, Projects, People and Contexts folders, `catalog status`, `catalog check` (156 Projects, no problems) and the in-step view (in step, no holds, nothing waiting, no owner with unwritten Action changes).

Over the next 20 minutes, which is more than one full rotation of 11, with reads only:

- No Action, Project or Area changed, and GTD's journal did not move. GTD's Action, Project, Area, People and owner records match the backup. No vault file changed (587 files, the same checksums), as expected with no unwritten changes.
- Every job ran and none is overdue. The import runs only when needed and ran neither before nor after.
- `gtd_read_in_step` agrees, with nothing held and nothing waiting. `catalog status` and `catalog check` agree with before.
- The log shows the same three start-up lines as earlier starts, once each, and nothing else: no warning, nothing repeating.
- A fresh agent session was offered the same 48 GTD tools.
- The minute's work, 17 runs before and 21 or 22 after:

  | Job | Median before | Median after |
  |---|---|---|
  | listings | 49 ms | 50 ms |
  | projection | 96 ms | 97 ms |
  | TODO audit | 1,322 ms | 1,337 ms |

- Each minute's start, 15 minutes before and 20 after:
  - **Listings:** no minute was skipped, and every scheduled start was 0.5 s into the minute. GTD also listed once at start-up, 2 s after the reload.
  - **The reactivation check:** no minute was skipped. It starts about 2 s in, and about 4.4 s in every six minutes, behind the People check, both before and after the reload. In the first minute after the reload it started 6.0 s in.
