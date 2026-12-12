# 075 — GTD: an Area or defer date GTD replaced, back in the note, is taken in

**Status** · Built and reviewed; going live.

Plan 058, decision 7, held a Project note's Areas or defer date when they were exactly the text GTD's last write of that field replaced, in case the note was an old copy come back (`area_replaced`, `defer_replaced`). The plan said the owner might later prefer that it flows. He does: "I think we should just use the note." The rule he kept is the one already agreed: the later change wins.

## The rule

A value GTD replaced, back in the note, is an edit like any other. It is taken in by [plan 058, decision 6](058-gtd-note-area-and-defer-date-taken-in.md#decisions)'s order, with no notice. "Later" is still the order in which the changes reached GTD: GTD's change wins when it came after the last time GTD found the note unedited, and the note's edit wins otherwise.

- The two notices and their words are removed. Nothing records them any more.
- A hold of either kind that an earlier build stored is cleared when GTD starts (hold and held text only). The next minute's look then decides the note by the rule above. Every other hold, `status_replaced` included, is left exactly as stored.
- The words for an edit GTD replaced, listed for seven days, now say the value can be put back in the note:
  - Areas: "… To keep them, put them back in the note or file the project under them in GTD."
  - Areas removed: "… To keep the project with no Area, remove its Areas again in the note or in GTD."
  - A date: "… To keep it, put that date back in the note or defer the project to it in GTD."
  - A date removed: "… To keep the project with no date, remove the date again in the note or change its status in GTD."

  The page and `gtd_read_in_step` get these from the same function.
- One log line counts what used to be held, once per pass and field, when a take-in ran on the text GTD's last write replaced: `GTD note_fields stage=take_in outcome=taken_in_replaced field=area count=1` (or `field=defer`). It holds no name, value or path. GTD still records the replaced text when it writes an Area, or changes a date to another date, so that it can count it. A take-in forgets it.

Unchanged: `status_replaced` (a note back in Done after a reopen is held), the name, the status folder, actions, what happens to a value GTD cannot use, a confirmed sync conflict, and simultaneous edits.

| The note shows | Before | Now |
|---|---|---|
| The Area GTD replaced, after GTD's write reached the note and a look found it in step | Held, `area_replaced`; GTD's Area kept | Filed there; one log line |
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

- An old copy that lands on the note itself, after GTD's Area change, or date-to-date change, reached the note and a look found it in step. It is taken in with no notice; only the log line counts it. On a Deferred Project, an old date that has since passed wakes the Project now.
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

| | Base `50acd0cf` | Final |
|---|---|---|
| `npm test` | 432 + 154 (agreement) pass | 589 pass |
| `npm run spec` | 514 + 72 scenarios | 510 + 72 scenarios |
| `npm run test:ui` | 51 pass | 51 pass |
| tsc | clean | clean |

**Changed expectations.**

- `note-edits.feature`: the rule "A value GTD replaced, back in the note, is held…" is removed. Its two held scenarios, and the two that cleared a hold, have no hold left to test. "Deleting a date GTD added … wakes the Project" moves, unchanged, under the defer-date rule. The two seven-day scenarios' words change.
- `test/note-edits.test.ts`: the decision table's replaced rows now file, defer and wake. The words test drops the two reasons and checks the four new sentences.
- `test/rendered-in-step.mjs`: the note-edits state loses its two notices (15 to 13).

**Surfaces.** The agent tools, RPC methods and contracts, the CLI and its help, schedules, services, events, settings, mentions and the offline classification table are byte-identical, base and final.

**On copies of the owner's data.** Fresh copies of GTD's database (SQLite backup API; integrity ok) and the vault's Areas, Projects, People and Contexts folders (548 files) were settled once on base. Each build then ran start-up and 22 minutes: one full rotation and 9 quiet minutes. No Project was held with either notice, so the trials are identical:

- no writes, and the vault is unchanged;
- tables (times masked), lists, actions, holds and the out-of-step answer are identical, apart from each job's measured duration;
- every Obsidian and BB call, minute by minute, is identical;
- logs are identical.

Every-minute run times (ms), all 22:

- base: 325 258 234 244 266 236 189 263 334 330 254 237 219 236 216 254 221 186 245 322 360 253;
- final: 328 229 246 243 261 232 184 270 350 373 269 373 250 236 222 235 216 181 240 318 330 246.

**Inbox Zero's tests**, the same on both: 8 scenarios, 50 steps and 74 tests, all passing.

**Rendered review** of the out-of-step view, one run of each build, both widths, in BB's own app with synthetic data:

- **Base:** the note-edits state shows 15 notices, the two removed ones among them. The replaced-edits state shows the old words.
- **Final:** the note-edits state shows the other 13 notices, each once. The replaced-edits state shows the four corrected sentences.

The view's checks, the Obsidian tab's accessible name ("13 to check") and the result all passed. The Project page shows neither the notices nor the words, so it was not reviewed.

## Size

Non-test GTD source is 18,633 lines, against 18,625 at base (+8), counted as in plan 058:

- the rule removed and the two notices' words: −3;
- the log count: +6;
- the clearing at start: +2;
- comments: +3.

## Review

To come.

## Found and left

- The seven-day list still lists an edit GTD replaced only when GTD's change came later. A replaced value taken back in is not listed; only the log counts it.

## Live

To come.
