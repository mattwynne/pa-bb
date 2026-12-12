# 058 — An Area or defer date typed into a Project note is taken in

**Status** · Delivered and running on local-path BB.

GTD keeps its own Projects, and Obsidian shows them. Before this slice, an Area or defer date the owner changed in a Project's note was not taken in, and the projector silently overwrote it the next time GTD changed anything else about the Project. Now GTD takes the edit in, through the same operations GTD's own pages and tools use, and never overwrites an edit it has not taken in. What GTD cannot take in, it says in the out-of-step view, with what clears it.

Not in this slice: renamed notes, notes moved between status folders, new Project notes, the Relationships table and new Area notes are not taken in. Tools, RPC, CLI and pages are unchanged; the out-of-step view has new words.

## Decisions

1. **The note's Area files the Project.** A second Area files it under both, deleting the Area leaves it under none, and a child Area is named like any other. A note's Area is matched by link or exact name only, as GTD already reads Area links. A nested note that is not an Area is not one, and a note edit never creates a child Area.
   - *2026-12-12 (Vancouver time):* this holds for the form Obsidian's Properties panel writes, a quoted link or a list. A bare unquoted `[[link]]` typed into the note's source is refused by the Obsidian plugin: GTD takes nothing in from that note and holds it until it is corrected. See [070](070-gtd-stand-in-obsidian-checked.md#what-the-owner-could-meet).
2. **An Area GTD cannot match is never guessed.** The Project stays where it is, the note is not rewritten, and the out-of-step view says so (`area_unmatched`). So does a note that names more Areas than a Project can be filed under, eight (`area_refused`); a date GTD's Defer refuses is held as one it cannot read.
3. **The note's defer date is the wake date,** through the same operations as GTD's Defer and status change:
   - A future date on an Active Project defers it, and its note moves to the Deferred folder.
   - Deleting the date from a Deferred Project, or giving it today or a passed date, makes it Active now.
   - A date today or already passed on an Active Project leaves it Active, with a notice (`defer_passed`).
   - On a Someday or Done Project, a date never changes the status; a notice shows instead (`defer_status`).
   - A date GTD cannot read keeps GTD's date, with a notice (`defer_unreadable`).
4. **What is an edit.** For each Project, GTD keeps each field as the note had it when GTD last wrote it or took it in, and what that meant. The note's field is an edit only when its text and its meaning both differ. Another way of writing the same Areas, or the same date, is adopted silently. So is a note that already says what GTD has. GTD's own writes are never taken back.
5. **GTD never overwrites an edit it has not taken in.** The projector writes `area` or `defer-until` only when the note still means what GTD last wrote or took in, or already means what GTD has. Otherwise it leaves that field as it is and makes every other change: a rename, a move, the other field.
6. **When both sides changed the same field, the later one wins, in GTD and in the note, with no hold.** GTD cannot see when a note was edited, so "later" is the order in which the changes reached GTD. GTD's change wins when it came after the last time GTD found the note unedited; the note's edit wins otherwise. Since [075](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md) there is no exception: a value GTD itself replaced, back in the note, follows the same order. GTD's changes are counted by its journal, never by file times. Two gaps follow from this order (see [Known gaps](#known-gaps)). When GTD's change wins, GTD logs that it dropped an edit, with the field and no names: `GTD note_fields stage=projection outcome=dropped field=area`.
7. **A value GTD replaced, back in the note, is held in case it is an old copy.** When a note's Areas, or its date, are exactly the text GTD replaced in its last write of that field, GTD keeps its own value, leaves the note as it is, and shows one notice (`area_replaced`, `defer_replaced`). When GTD cannot tell an old copy from an edit, the safe side is the one that changes nothing; the owner may later prefer that it flows. Setting the same value in GTD clears the notice as soon as GTD writes the Project, and the note is then in step; any other value in the note is an edit and is taken in. A date GTD added or removed moved the note to another status folder, where an old copy cannot land on it, so only a date GTD changed to another date is guarded: deleting a date GTD added wakes the Project, as any deleted date does. Taking an edit in forgets the replaced text.
   - *2026-12-12 (Vancouver time):* replaced by [075](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md). The owner prefers the note: a value GTD replaced, back in the note, is taken in like any other edit by decision 6's order, with no notice. Both notices are gone, and a hold an earlier build stored clears when GTD starts.
8. **A difference from before this slice waits until one side changes it.** At its first start on this build GTD records, for every Project, its own values and no note text. A Project still marked for projection is recorded from before every GTD change, so a change GTD had not yet written is still written. A note that means the same is adopted on its first look. One that differs is held (`note_differs_area` or `note_differs_defer`), and the note is left as it is. Then a later edit in the note is taken in, and a later change in GTD wins.
9. **A link to an Area note renamed in Obsidian still names that Area.** When the owner renames an Area note in Obsidian, Obsidian rewrites the links to it in Project notes, and GTD's Area check later moves the note back to the Area's name.
   - A link to a live note that declares an Area's ID names that Area.
   - When GTD moves an Area's note back to its name, after finding it by its ID, it records the name the owner gave it as a name the Area once had.
   - A link nothing live has names the Area that once had that name, only when that is an Area the Project is already filed under. An earlier name never files a Project anywhere else.
   - An Area's current note or name comes before any earlier name. A name two Areas once had, or one a live note has now, is never resolved by an earlier name.
   - A link that names the same Areas GTD holds, but that GTD would write differently, is rewritten once, to GTD's path, and logged as a count (`stale=`).
10. **An edit is taken in within the minute after Obsidian lists it.** GTD lists the Projects folder every minute and asks for each note's `area` and `defer-until` with its ID. A note whose listed values differ from what GTD last wrote, took in or held is read that minute, up to 16 a minute. The listing only says where to look: the decision is made on the note itself, read under its owner's lock, as the TODO audit reads it, and each decision and its command commit in one transaction. A listed value GTD has already looked at is not read again each minute, so a hold that stands costs nothing. The TODO audit's rotation of every note, about 12 minutes, stays as the backstop.
11. **Nothing is silent.** Each field GTD could not take in is held with words that say what clears it, beside any other hold on the note. GTD logs each pass's counts (`taken_in=`, `held=`, `gtd_won=`, `stale=`), a hold once when it starts, and a dropped edit. No names, paths or note text are logged. After the import, `bb gtd catalog check` reports a note's Area or defer date only by the reason the out-of-step view shows. Areas GTD never read are still reported as information, as before.

### Words

- `area_unmatched`: "The project note names an Area GTD does not have. GTD keeps the project filed where it is and leaves the note's Areas as they are until the Area is corrected in Obsidian or the project is filed in GTD."
- `area_replaced`: "The Areas in the project note are back to what they were before GTD last filed the project, which may be an old copy of the note. GTD keeps the project filed where it is and leaves the note's Areas as they are until the project is filed the same way in GTD, if that is what is meant, or the Areas are changed in Obsidian."
- `defer_replaced`: "The defer date in the project note is back to the date GTD replaced when it last changed it, which may be an old copy of the note. GTD keeps its own and leaves the note's date as it is until the project is deferred to that date in GTD, if that is what is meant, or the date is changed in Obsidian."
  - *2026-12-12 (Vancouver time):* `area_replaced` and `defer_replaced` and their words are removed by [075](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md).
- `area_refused`: "GTD cannot file the project under the Areas the project note names; a project can be filed under eight at most. GTD keeps the project filed where it is and leaves the note's Areas as they are until they are changed in Obsidian or the project is filed in GTD."
- `defer_unreadable`: "GTD cannot read the defer date in the project note as a date. GTD keeps its own and leaves the note's date as it is until the date is corrected in Obsidian or the project is deferred in GTD."
- `defer_passed`: "The defer date in the project note has already passed, so GTD leaves the project Active. GTD leaves the note's date as it is until the date is changed in Obsidian or the project is deferred in GTD."
- `defer_status`: "The project note has a defer date, but the project is Someday or Done in GTD, and a date does not change that. GTD leaves the note's date as it is until it is removed in Obsidian or the project's status is changed in GTD."
- `note_differs_area`: "The Areas in the project note differed from GTD's before GTD took in edits from Obsidian. GTD keeps its own and leaves the note's Areas as they are until they are changed in Obsidian or the project is filed in GTD."
- `note_differs_defer`: "The defer date in the project note differed from GTD's before GTD took in edits from Obsidian. GTD keeps its own and leaves the note's date as it is until it is changed in Obsidian or the project is deferred in GTD."

A note held for more than one reason shows each sentence, in one entry.

## How it works

- **Baseline.** A new table holds, per Project and field, the note's text as GTD last wrote or took it in, its meaning, the last GTD change GTD knew of when it last found the note unedited, and any hold with the text it is about. It is filled at start and at import from GTD's own values.
- **Take-in.** The TODO audit's read of a Project note, under its owner's lock, decides each field and runs the command (`fileProject`, `defer`, or a status change to Active) in the same transaction. The Project is then projected as after any GTD change.
- **Projector.** Before writing `area` or `defer-until`, it reads the baseline and GTD's latest change to that field, and drops the field from the write unless decision 5 or 6 allows it. After a write it records the new baseline.
- **Out-of-step view.** A Project note's entry joins its projection hold and its field holds.
- **One operation for every front door ([ADR 0014](../adrs/0014-one-operation-every-front-door.md)).** The take-in calls the same Project and Area commands as the page's Defer, status change and filing. Besides admission and the command, those front doors check that the catalog is imported and resolve the Project from a reference. The take-in runs only on an imported catalog and already holds the Project's ID. Queuing the projection, the journal entry and the request record are inside the commands, so the take-in gets them too. Waking a Project whose date has come is the reactivation job's, and the take-in wakes such a Project itself.

## Scenarios

`features/note-edits.feature`, written first and failing, then passing, one `Rule:` per rule:

- **The Area in the note files the Project:** changing it files the Project there and the note stays as typed; a second Area; deleting it; a child Area; the same Area written another way is not an edit.
- **An Area GTD cannot match is never guessed:** a misspelt Area holds with its words; correcting it, or putting it back, clears the notice; a name that matches only a note in an Area's folder, or only part of a name, is not matched.
- **The defer date in the note is the date GTD wakes the Project:** moving it; a date on an Active Project defers it into the Deferred folder; deleting it, or moving it to today, wakes it now; an unreadable date; a passed date; a date on a Someday or Done Project.
- **GTD takes an edit in within the minute after Obsidian lists it:** with 44 Projects, four edits, each taken in at the next minute's look. Without the per-minute listing, this scenario fails.
- **GTD never overwrites a note edit it has not taken in:** an Area edit survives a rename, a move to Someday and a deferral made in GTD before GTD looks; a defer date edit survives a rename and a filing; what GTD itself writes is not taken back.
- **When the note and GTD both change the same thing, the change that reached GTD later wins:** a filing in GTD after the note's edit stands in both, and logs one dropped edit; a note edited after a GTD change that Obsidian refused to save stands in both; a GTD change Obsidian had not yet saved when GTD started taking in note edits is still written.
- **A value GTD replaced, back in the note, is held in case it is an old copy of the note** (removed by [075](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md)): the Areas GTD replaced, or a date it changed, are held and GTD is unchanged; filing the Project the same way in GTD clears the notice and the note is in step; another Area typed afterwards is taken in; deleting a date GTD added wakes the Project.
- **A difference from before GTD took in note edits waits until one side changes it:** it is shown and kept through other changes; a later note edit is taken in; a later filing in GTD is written.
- **A link to an Area note renamed in Obsidian still names that Area:** in both orders of reading, with no notice and one stale link rewritten; the owner's added Area is kept; a name another Area has now names that Area; a name only another Area once had is not matched.

The scenarios that check GTD's log lines also check that no line holds a Project or Area name or a path. Unit tests pin the decision table, the earlier-name rule, the per-minute listing's memory of values already looked at (a copy sharing a Project's ID included), a refused take-in held once, and the words.

### Expectations changed, and why

None. The test stand-in for Obsidian can now refuse to save note properties, and the rendered review gains a state with each new notice.

## What stayed the same

Compared with the build before the slice, by capturing every registration in a fake host: the agent tools (48: names, schemas, descriptions, order), the RPC methods and contract (48), the CLI's 17 commands and every help text, schedules, services and the offline classification table (98 lines) are byte-identical.

## Trial on copies

The final build's take-in ran over fresh copies of the owner's GTD database and the vault's Areas and Projects folders, every Project note, twice:

- **156 Project notes:** none differs from GTD in `area` or `defer-until`. 0 are taken in, 0 held, 0 existing differences, 0 stale Area links; none has Areas GTD never read. The first look records the baseline of every note and changes nothing else.
- **A second rotation** changes nothing, and the per-minute listing then sends no note to be read.

## Speed

An edit is looked at within about 2 minutes of reaching the server's copy of the vault and Obsidian's metadata cache: up to a minute for the next listing, then the take-in in that same minute. More than 16 edited notes spill into the following minutes. The rotation of every note, about 12 minutes, is the backstop.

Before this slice the TODO audit listed the Projects folder at most every 5 minutes; it now lists it every minute, with the same 12-second limit, as it already listed the Areas folder. On copies of the owner's Projects folder (268 notes), a listing that reads and parses each note took a median 1.26 s for the ID alone and 0.95 s with the two fields as well: the number of fields makes no measurable difference. Live listings use Obsidian's metadata cache, where the fields are only a filter.

## Inbox Zero

Inbox Zero's own tests, run unedited against this build and the build before: 6 scenarios and 37 steps, and 72 node tests, passed in both.

## Size

Non-test GTD source is 16,901 lines, against 16,389 at the slice's base (+512), counted as `.ts`, `.tsx`, `.css`, `.mjs` and `.js` under `plugins/gtd` outside `test/`, `features/`, `docs/` and `skills/`:

- **New behaviour: +427.** The decisions, meanings and take-in, the projector's guard and baselines, the baseline store and its seeding, the per-minute listing's look at edited notes, the earlier-name rule and its record, the out-of-step join, the catalog check's reasons and nine sets of words. The review's fixes added 11 of these, and the guard against old copies 26.
- **Port declarations and wiring: +82.** The take-in's, baseline store's and Area names' ports, the ownership adapter's take-in port, and their wiring in `server/compose.ts` and `server/sync.ts`.
- **Everything else: +3.** One helper that reads a link's target, now shared by both Area lookups.

## Known gaps

- **"Later" is the order in which changes reached GTD.** An edit from a device that syncs late wins over a GTD change actually made after it. An edit made after a GTD change, while GTD could neither write nor read the note, loses to it, and GTD logs that it dropped an edit.
- **GTD still moves an Area note the owner renamed in Obsidian back to the Area's name**, undoing that rename. A later story.
- **A held field is decided again only when its text changes.** A misspelt Area that later becomes a real Area's name, without the note changing, stays held until the note or the Project's filing changes, as its words say.
- **A note GTD has never looked at is left to the rotation** for its first look, so edits in the first rotation after this build starts may take up to about 12 minutes.
- **A recorded earlier name blocks that name for another Area,** as every earlier path an Area has held already does.
- **Obsidian's metadata cache can lag** the file; the rotation covers a listing that shows an old value.
- **Some old copies of a note are still taken in.** GTD remembers only the text its last write of a field replaced, so a copy older than that, or one older than an edit GTD has since taken in, files the Project or moves its date back with no notice. An old copy without a date that GTD had added lands beside the moved note, not on it. *2026-12-12 (Vancouver time):* since [075](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md), every old copy that lands on the note after a look found it in step is taken in; see its [protections](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md#what-protects-him-from-an-old-copy-now).
- **Undoing in Obsidian to the value GTD just replaced is held** as a possible old copy; the notice says how to keep it. *2026-12-12 (Vancouver time):* no longer true since [075](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md); it is taken in.
- **A held notice can flicker.** If an old copy arrives after the projector's folder listing and before it reaches that Project, the projector clears the hold from the older listing and the next look holds it again, logging it twice. No value changes.
- **A note corrected back to GTD's exact text keeps its notice until the rotation reaches it,** up to about 12 minutes, as for every hold.
- **A half-typed value can be taken in.** A look during a pause in typing reads what the note says then: a deleted date wakes a Deferred Project before the new date defers it again; `[[Garden]]` on the way to `[[Garden Shed]]` files under Garden, and if Garden Shed is not an Area the hold keeps Garden.
- **A late-evening postponement can lose to the midnight wake.** A date moved just before the old one falls due, and looked at after GTD's midnight wake, is dropped and logged as a GTD change that came later.
- **A Project named exactly like an Area.** A bare `[[Kitchen]]` is ambiguous to the projector when a Project note shares the Area's name, so the next projection rewrites an adopted `[[Kitchen]]` to the Area's path, as the projector already did.

## Candidates

- **Ticked Actions arriving faster.** A ticked task in a note reaches GTD through the TODO audit's rotation, about 12 minutes. Bringing it to within the minute needs a cheap per-note change signal in the minute's listing, as People notes already have with their version check: a content hash or modification counter per note from Obsidian's listing, so only changed notes are read.

## Review

One independent, read-only review of the slice's code before going live. Nine findings:

1. **A GTD change not yet written at the first start would never be written** and would be held as an old difference: the start recorded every Project from the latest GTD change. Fixed: a Project still marked for projection is recorded from before every change. A scenario covers it, and fails without the fix.
2. **An old copy of a note that comes back undoes a change GTD made and wrote,** with no notice. Fixed by decision 7: a value GTD replaced, back in the note, is held. *2026-12-12 (Vancouver time):* replaced by [075](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md): at the owner's choice it is taken in again, counted by one log line, and his remaining protections are listed there.
3. **A take-in GTD's command refuses showed nothing,** and the note's value was never written or taken in (nine Areas). Fixed: held with words (`area_refused`), logged once.
4. **A half-typed value can be taken in.** Recorded under known gaps; waiting for a value to settle would slow every edit.
5. **A hold that stands is not decided again until its text changes,** even after the Area it names appears. Already a known gap, as its words say.
6. **An earlier name recorded for an Area blocks that name for a new Area.** Already a known gap.
7. **A copy that shares a Project's ID sent the Project to be looked at every minute,** and a minute the edited notes used up sent the rotation back to its start. Fixed: every note listed with the ID counts as one, and the rotation resumes where it stopped.
8. **A Project named exactly like an Area.** Recorded under known gaps; the rewrite is the projector's existing behaviour.
9. **Midnight's wake beats a postponement typed just before** and looked at after. The agreed rule; recorded under known gaps.

The same reviewer then read the guard alone. Seven findings:

1. **Deleting a date GTD had added was held instead of waking the Project,** which almost every Deferred Project would have met. Fixed: only a date GTD changed to another date is guarded, since adding or removing a date moves the note. A scenario covers it.
2. **The new column has no migration.** No installation has the table: the slice has not been pushed or loaded, and the live database has no such table. Nothing to do.
3. **The date notice's words did not fit a note without a date, or say what to change.** Reworded; the date notice now always has a date.
4. **Some old copies are still taken in,** older than GTD's last write or than an edit taken in since. Recorded under known gaps.
5. **Undoing to the value GTD just replaced is held.** Recorded under known gaps; the notice says how to keep it.
6. **A held notice can flicker** between the projector's listing and its write. Recorded under known gaps.
7. **A note corrected back to GTD's exact text keeps its notice until the rotation.** Recorded under known gaps; true of every hold.

The first review found no way to change a Someday or Done Project's status, to change GTD or rewrite the note for an unmatched Area or unreadable date, to take GTD's own write back as an edit, to make GTD and the note undo each other in turn, to take in a half-synced file, or to file a Project under the wrong Area by an earlier name.

## Go-live

Went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. Before it, no Inbox Zero review was running and GTD had written nothing for two hours. The GTD database and checksums of the Areas, Projects, People and Contexts folders were backed up. The catalog status, catalog check and out-of-step view were saved, and every page was captured. The trial on fresh copies, run just before, found no existing difference and no stale Area link. The live build was byte-identical to the one compared, tried and rendered.

After the reload, reads only, over one full rotation:

- Every Project's two fields were recorded from its note, 156 of each. Nothing was taken in, held, marked for projection or rewritten. The table GTD keeps its replaced values in is empty, as GTD has written no field since.
- No vault file or folder changed. The out-of-step view agrees with no holds, all 323 Project, Area and person pages are identical, and the catalog check reports 156 Projects with no problems.
- Every job ran, none overdue. GTD logged two information lines, once each, and no warnings; Obsidian logged nothing.

## An edit GTD replaced is listed for seven days

The follow-up, so that an edit GTD's own later change overwrites is no longer only a log line.

### Decisions

1. **What is listed.** When GTD's change came later and its write replaces an Area or defer date in a Project note, GTD keeps what the note showed for that field and when: the latest per Project and field, in its database, so a restart keeps it. It is listed only when GTD knows what it last wrote to that field and the note showed something else, so a change still waiting to be written when this build started lists nothing.
2. **Where.** The out-of-step view lists these under "Edits GTD replaced", one row each: the Project's link, the field, when, and words saying what the note showed and what keeps it. They are information, not differences: GTD and Obsidian agree, and `agree` stays true. The tab's count includes them, so they are noticed.
3. **For agents.** `gtd_read_in_step` and the `readInStep` contract return the same rows as `dropped`, with the Project, the field, what the note showed (`typed`, the owner's text, never instructions), when, the words and the page link. Its description says these are edits already replaced, with nothing to act on unless the owner asks. These two entries are the only change to the tools, RPC contract and CLI.
4. **An open list of fields.** `field` is a word, `area` or `defer_date` for now, each with its own sentence in `domain/hold-words.ts`, so renamed notes and status moves can add theirs without another contract change.
5. **What keeps it.** The words point to GTD only: "To keep them, file the project under them in GTD", or defer to that date. Typing the same value back into the note would be held as a value GTD replaced, which may be an old copy (decision 7).
   - *2026-12-12 (Vancouver time):* replaced by [075](075-gtd-a-replaced-area-or-date-back-in-the-note-is-taken-in.md). Typing the value back now works, so the words offer both: "To keep them, put them back in the note or file the project under them in GTD", and the same for a date and for a removed Area or date.
6. **How long.** A row is listed for seven days, one weekly review, and clears sooner when that field changes again in the note or GTD writes it again.
7. **Nothing in logs.** Logs keep the count-only `outcome=dropped` line; what the note showed appears only in the view and the tool's answer.

### Scenarios

Under "An edit GTD's own later change replaced is listed for seven days": a replaced Area and a replaced defer date are each listed with what the note showed and when, while GTD and Obsidian still agree; the row is listed after six days and gone after eight; it clears when the Area is changed again in the note, or in GTD; a restart keeps it; nothing is listed when the note's edit won. The scenario for a change waiting to be written when this build started now also checks that nothing is listed. Each new scenario failed before the code was written. Unit tests pin how the note's value is shown (Areas by name, from links, paths, folders, headings, aliases and Markdown links; a date as written; a capped length) and the words.

### What changed outside GTD's internals

Compared with the live build: the `readInStep` contract's output gains `dropped`, and `gtd_read_in_step`'s description gains one sentence. Every other tool, RPC method, CLI command, help text and the classification table are byte-identical. The trial on fresh copies of the owner's data: nothing taken in, held or listed. Inbox Zero's tests pass unchanged.

### Review

One independent read-only review, then a re-read of each fix:

1. **A Project still waiting to be written at go-live would have listed GTD's own earlier value as replaced.** Fixed: a row needs GTD's record of what it last wrote. Covered by a scenario that fails without the fix.
2. **An Area given as a folder, heading, alias, Markdown link, nested list or other form showed badly, or as removed.** Fixed in how the value is shown; unit tests cover each form.
3. **The words said "typed" when the value may have been an old copy or an earlier difference.** Reworded to what the note showed.
4. **The tool's description did not say `typed` is the owner's text,** and the contract did not cap it. Fixed.
5. **The badge cannot be dismissed.** Kept, as decided: the row clears itself.
6. Recorded as known gaps below: an uncertain write, rows that clear early, and a date that cannot be set.

### Known gaps

- **After a write GTD could not confirm but that landed,** GTD's record of the note lags, and a later change can list GTD's own earlier value as replaced. A replaced edit can also go unlisted when the replacing write itself could not be confirmed.
- **A row clears on any change to the field in the note,** including Obsidian rewriting a link when an Area note is renamed, and on any later GTD write of the field, including rewriting a stale link or a status change that writes the date.
- **A replaced date GTD cannot read, or one already passed,** is listed with words that say to defer to that date, which GTD would not accept.

### Size

Non-test GTD source is 16,978 lines, +77 on the live slice: the record and its clearing, the out-of-step view's list, the contract entry, the words, the panel's section and the wiring.

### Go-live

Went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data, after the same backups and saved reads as the slice. The live build was byte-identical to the one compared, tried and rendered. After the reload, reads only: the list of replaced edits is empty, nothing was taken in, held, marked or rewritten, no vault file or folder changed, the out-of-step view agrees, all 323 pages are identical, every job ran with none overdue, and GTD logged two information lines once each with no warnings.
