# 075 — GTD: an Area or defer date GTD replaced, back in the note, is taken in

**Status** · Live since 12 December 2026.

Plan 058, decision 7, held a Project note's Areas or defer date when they were exactly the text GTD's last write of that field replaced, in case the note was an old copy come back (`area_replaced`, `defer_replaced`). The plan said the owner might later prefer that it flows. He does: "I think we should just use the note." The rule he kept is the one already agreed: the later change wins.

## The rule

A value GTD replaced, back in the note, is an edit like any other. It is taken in by [plan 058, decision 6](058-gtd-note-area-and-defer-date-taken-in.md#decisions)'s order, with no notice. "Later" is still the order in which the changes reached GTD: GTD's change wins when it came after the last time GTD found the note unedited, and the note's edit wins otherwise.

- The two notices and their words are removed. Nothing records them any more.
- A hold of either kind that an earlier build stored is cleared when GTD starts (hold and held text only). The next minute's look then decides the note by the rule above. Every other hold, `status_replaced` included, is left exactly as stored.
- The words for an edit GTD replaced, listed for seven days, now say the value can be put back in the note:
  - Areas: "… To keep them, put them back in the note or file the project under them in GTD."
  - Areas removed: "… To keep the project with no Area, remove its Areas again in the note or in GTD."
  - A date: "… To keep it, defer the project to it in GTD, or put it back in the note while the project is Active or Deferred and the date is still ahead." (Putting it back in a Someday or Done note, or after the date has passed, is held or wakes the Project, so the note is offered only when it works.)
  - A date removed: "… To keep the project with no date, remove the date again in the note or change its status in GTD."

  The page and `gtd_read_in_step` get these from the same function.
- One log line counts what used to be held, once per pass and field, when a take-in ran on the text GTD's last write replaced, whether an old copy come back or a deliberate put-back: `GTD note_fields stage=take_in outcome=taken_in_replaced field=area count=1` (or `field=defer`). It holds no name, value or path. GTD still records the replaced text when it writes an Area, or changes a date to another date, so that it can count it. A take-in forgets it.

Unchanged: `status_replaced` (a note back in Done after a reopen is held), the name, the status folder, actions, what happens to a value GTD cannot use, a confirmed sync conflict, and simultaneous edits.

| The note shows | Before | Now |
|---|---|---|
| The Area GTD replaced, after GTD's write reached the note (the write confirmed; no look is needed) | Held, `area_replaced`; GTD's Area kept | Filed there; one log line |
| A date GTD changed to another date, the old one back, still future | Held, `defer_replaced` | Deferred to it; one log line |
| The same, the old date now passed, Deferred Project | Held, `defer_replaced` | Active now, the note moved to Active with no date (decision 3) |
| GTD's last confirmed write, while GTD's newer change is not yet written | GTD's change written | The same |
| An old value, before any look after GTD's newer change | GTD's change written; the note's value listed for seven days | The same |
| An old value, after a look found the note unedited since GTD's newer, unwritten change | Held, `area_replaced`; GTD's change never written | Taken in; GTD's unwritten change gives way |
| Any value while Obsidian reports a sync conflict on the note | Nothing taken in; held `conflict` | The same; once resolved, the note's value is taken in |
| An old copy landing beside a note GTD moved or renamed | Two notes with the ID; the actions held (`binding`); nothing taken in | The same |
| A hold of either kind stored by the earlier build | Shown and kept | Cleared at start; the note taken in at the next look |
| An unmatched Area, more than eight, an unreadable date, a passed date on an Active Project, a date on Someday or Done | Held for that reason | The same |

## What protects him from an old copy now

An old copy of a note, arriving late from a device that was offline, can undo a change he made in GTD. What still catches it:

- **GTD's change not yet in the note.** While GTD's change is unwritten and no look has found the note unedited since that change, GTD's change wins and is written. The old value is listed for seven days. An unwritten GTD change survives only until a look has found the note unedited.
- **A confirmed sync conflict.** GTD reads and takes nothing from the note while Obsidian reports the conflict, and the out-of-step view says so. Once he resolves it, whatever the note then says is taken in.
- **A copy landing beside the note.** When GTD moved the note (a status change, including a date added or removed, which moves it between Active and Deferred) or renamed it, an old copy lands at the old path. Two notes then share the Project's ID. Their actions are held, and nothing is taken from either note. Each case is a named scenario.
- **Back in Done after a reopen:** held, as before (`status_replaced`).
- **Values GTD cannot use** are held as before.

What does not catch it:

- An old copy that lands on the note itself, after GTD's Area change, or date-to-date change, reached the note (its write confirmed), or after a look found the note unedited. No look is needed after a confirmed write: a copy synced seconds after GTD wrote is taken in at the next look. It is taken in with no notice; only the log line counts it. On a Deferred Project, an old date that has since passed wakes the Project now.
- Copies older than GTD's last write of the field, as before ([058, known gaps](058-gtd-note-area-and-defer-date-taken-in.md#known-gaps)).
- A note he is editing is no protection. Only a TODO section waits to settle ([068](068-gtd-every-read-waits-for-a-note-to-settle.md)). Properties are read as they are, and a half-typed value can be taken in.
- Old copies of the note's name, of a folder other than Done, and of actions follow their own rules, unchanged.

## Cost and its bound

No new reads, writes, calls or jobs. One comparison per field GTD takes in, and at most two log lines a pass. The clearing at start is one statement over one table. On the owner's database it matches no row: no Project was held with either notice, and none had replaced text recorded.

## What the owner could notice

Nothing at once. On his data, the change has no effect until GTD next changes a Project's Area, or changes a date to another date, and the replaced value then comes back in that note. The Obsidian tab no longer shows either notice. The seven-day list's words now offer putting the value back in the note.

## Proof

**Tests fail first.** The first commit pins today's behaviour in `features/note-replaced-back.feature`, green on base. The final scenarios, run against base's source, fail in 8 of 12. The four that pass are meant to pass on both:

- GTD's change not yet written;
- the three old copies landing beside a note.

| | Base `50acd0cf` (GTD code as at `42c64f8c`) | Final `713196c9` |
|---|---|---|
| `npm test` | 432 + 154 (agreement) pass | 589 pass |
| `npm run spec` | 514 + 72 scenarios | 511 + 72 scenarios |
| `npm run test:ui` | 51 pass | 51 pass |
| tsc | clean | clean |

**Changed expectations.**

- `note-edits.feature`: the rule "A value GTD replaced, back in the note, is held…" is removed. Its two held scenarios, and the two that cleared a hold, have no hold left to test. "Deleting a date GTD added … wakes the Project" moves, unchanged, under the defer-date rule. The two seven-day scenarios' words change. A new scenario, "Filing the Project in GTD under the note's Area clears the notice at once, with no look", keeps the path the removed "Filing the Project the same way in GTD clears the notice" was the only test of: with that path made to do nothing, it fails.
- `test/note-edits.test.ts`: the decision table's replaced rows now file, defer and wake. The words test drops the two reasons and checks the four new sentences.
- `test/rendered-in-step.mjs`: the note-edits state loses its two notices (15 to 13).

**Surfaces.** The agent tools, RPC methods and contracts, the CLI and its help, schedules, services, events, settings, mentions and the offline classification table are byte-identical, base and final.

**On copies of the owner's data.** Fresh copies of GTD's database (SQLite backup API; integrity ok) and the vault's Areas, Projects, People and Contexts folders were settled once on base. Each build then ran start-up and 22 minutes: one full rotation and 9 quiet minutes. No Project was held with either notice, so the trials are identical:

- no writes, and the vault is unchanged;
- tables (times masked), lists, actions, holds and the out-of-step answer are identical, apart from each job's measured duration;
- every Obsidian and BB call, minute by minute, is identical;
- logs are identical.

Every-minute run times (ms), all 22:

- base `42c64f8c`: 370 236 272 248 260 234 182 269 338 339 250 250 211 233 236 226 217 181 244 321 336 243;
- final `713196c9`: 304 225 253 245 251 252 188 284 354 353 257 247 212 234 216 224 217 181 243 333 337 242.

**Inbox Zero's tests**, the same on both: 8 scenarios, 50 steps and 74 tests, all passing.

**Rendered review** of the out-of-step view, one run of each build, both widths, in BB's own app with synthetic data:

- **Base:** the note-edits state shows 15 notices, the two removed ones among them. The replaced-edits state shows the old words.
- **Final** (`dcc8efd1`, before the review changed the date sentence): the note-edits state shows the other 13 notices, each once. The replaced-edits state shows the four corrected sentences.

- **Final again** (`713196c9`, after the review), the same checks: the replaced-edits state shows the longer date sentence whole at both widths, nothing cut off, and the tab's accessible names are those of the first final run.

The view's checks, the Obsidian tab's accessible name ("13 to check") and the result all passed. The Project page shows neither the notices nor the words, so it was not reviewed.

## Size

Non-test GTD source is 18,633 lines, against 18,625 at base (+8), counted as in plan 058:

- the rule removed and the two notices' words: −3;
- the log count: +6;
- the clearing at start: +2;
- comments: +3.

## Review

One independent review (Claude Code, Opus), read-only, of the rule and its proofs. No must-fix finding. What it raised and what was done:

- **The date's seven-day words offered putting it back in the note where that is held** (Someday, Done, or a date since passed). The sentence now offers GTD first, and the note only while the Project is Active or Deferred and the date is still ahead.
- **This plan said a look was needed after GTD's write for an old copy to be taken in.** It is not: a confirmed write is enough. The table and "What does not catch it" now say so.
- **A path lost its only scenario** (a held field clears, with no look, once GTD's change matches the note). A scenario now keeps it, shown to fail with the path disabled.
- **The log count also counts a deliberate put-back,** and **it was counted before the take-in's write.** The comment and this plan say what it counts; it is counted after the write.
- **A file count from the owner's data** was dropped from this plan.

The same reviewer re-read the fix and found it right and complete.

## Found and left

- The seven-day list still lists an edit GTD replaced only when GTD's change came later. A replaced value taken back in is not listed; only the log counts it.
- At 390 px a typed date in the seven-day words can break at its hyphen ("2027-05-" / "01"). Base does the same.

## Live

Went live in one reload through BB's local-path reload, at 18:23:19–18:23:21 UTC, keeping GTD's ID, settings, enabled state and data. Only GTD was reloaded; the shared checkout's fast-forward changed paths under `plugins/gtd` and `docs` only.

**Before the reload:**

- a backup of GTD's database (SQLite backup API; integrity ok);
- checksums of the vault's Areas, Projects, People and Contexts folders;
- the catalog's status and check: 156 Projects, no problems;
- the out-of-step view: it agrees, nothing held, nothing waiting to be written, so no owner had unwritten Action changes;
- no Inbox Zero review running or started that day;
- GTD quiet: no Action, Project, Area, person, journal, request or mutation row changed from 18:07:36, when the recorder started, to the reload.

**After the reload,** over 20 minutes and a full TODO audit rotation (11 minutes), reads only:

- no Action, Project, Area, person, journal, request or mutation row changed;
- no vault file changed, and none is newer than the reload;
- no field is held and none has replaced text recorded, so the clearing at start had nothing to clear, as expected;
- the out-of-step view agrees, with nothing held and nothing waiting;
- every job ran after the reload, and none is overdue;
- GTD logged the usual three start-up lines once each, no warnings, and no `note_fields` line;
- the minute's work started at :07 (within 3 s) in every minute, 17 before (18:07–18:23) and 20 after (18:24–18:43), with none skipped, except two after the reload: 18:30:17 (10 s late) and 18:31:20 (13 s late). Neither GTD's log nor the host journal shows a cause; no note was taken in, so the changed code did not run in those minutes. The reload's own start-up pass ran once at 18:23:20;
- a fresh agent session sees the same 48 GTD tools before and after, with `gtd_read_in_step`'s description unchanged;
- the running server bundle is the newest `server.cjs` under BB's plugin runtime folder, written by the reload at 18:23:20 UTC. It holds `taken_in_replaced` and the new date sentence, which only the new source has, and not the removed notices' words.
