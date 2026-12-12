# 061 — An action ticked or typed in a note reaches GTD within about two minutes

**Status** · Delivered and running on local-path BB.

The owner's words, on 11 December, on hearing that an edit in a note takes up to 12 minutes to reach GTD: "12 minutes seems long".

Plans 058 to 060 made four kinds of edit arrive in about two minutes: an Area, a defer date, a renamed note and a note moved between status folders. The edit he makes most often was still on the slow path: ticking an action off, adding one or rewording one under TODO in a Project's or Area's note. GTD only saw those when its rotation reached the note, 16 notes a minute, so up to about 12 minutes on his vault. Now GTD notices a changed TODO section each minute. Once the section has stayed the same for a minute, GTD reads the note at the front of the minute's batch.

Only *when* the TODO take-in runs has changed. What it accepts, matches and writes is unchanged: which lines match an Action, what becomes a new Action, what GTD writes back, and what it holds. The rotation, its page and its pace are unchanged and remain the backstop. Tools, RPC, CLI and pages are unchanged, except one sentence of `gtd_save_area_standard`'s description.

## How it works

Each minute, before the TODO audit's batch:

1. **Ask whether anything changed.** GTD asks the Obsidian plugin for its change counter for the Projects and Areas folders (`inventoryRevision`, which GTD was already allowed to call). Obsidian's desktop watch moves the counter on every create, delete, rename and metadata-cache change under those folders, at any depth. Its metadata cache recomputes a note whenever the file's modified time or size changes, so a ticked checkbox moves the counter even when no property changes. If the counter is the one seen when the last complete check began, nothing more is done that minute: one call.
2. **Otherwise, check versions.** When the counter has moved, is null, fails or has never been read, GTD compares each Project and Area note's version with the version it last read. The version is the note's hash, as People notes already use it (`noteEvidence` with no section), so Obsidian does not parse the TODO section for it.
3. **Look only at a changed TODO section.** For a note whose version differs, GTD looks at the TODO section once and compares it with the section it last took in. A note changed elsewhere, such as its conversations or Relationships section or a property, has its version remembered as looked at and is not read again.
4. **Wait for the section to settle.** A note whose TODO section differs is taken in only once a later look, at least 45 seconds on by GTD's clock, finds the same TODO section. A further change to the section starts the wait again; writing elsewhere in the note does not. Notes settling, or settled and waiting to be read, are checked first each minute, before the counter's check, whether or not the counter moved. This keeps an edit part-way through from being taken in: an action line cut and not yet pasted would otherwise delete the Action, and the paste would make a new one, losing its identity and history with nothing to tell the owner. His edits reach the server through iCloud, so a half-made state can sit there longer than it took him to make it.
5. **Read the settled notes first.** Settled notes go to the front of the minute's batch, after plan 058's edited notes and ahead of the rotation's page, up to the batch's 16. The existing take-in runs on them unchanged. The version GTD actually read is remembered.

The counter only gates. It is never the only source of truth: when it is null or failing, GTD checks every note each minute.

### Bounds

- **A check covers at most 200 notes and 10 seconds a minute.** A longer check continues from where it stopped the next minute. The counter call has its own 5-second limit.
- **More changed notes than a batch reads** stay queued in the order found and go first the next minute. Nothing is dropped.
- **A TODO section still being typed in** is not read by this path until the typing stops for a minute; then it is read once, with its last words. Typing elsewhere in the note does not hold up a tick.
- **A note he keeps editing for many minutes** is not starved: the rotation still reaches it, as before, and reads whatever it finds.
- **A held note** is read again only when its TODO section changes. A change elsewhere in the note does not re-read it.
- **A note Obsidian declines to show,** with a refusal rather than no answer, is left to the rotation and does not keep the check running every minute.
- **A note the minute never reached,** because the minute was cut short or Obsidian did not answer, is tried again the next minute.
- **A minute cut short before reading anything** keeps the rotation's place.
- **A note that has gone, that Obsidian declines to show, or that another read has already taken in** stops waiting.
- The memory of what GTD looked at is kept in memory only. A reload checks every note once, then goes quiet. A note changed before the reload waits to settle again.

### GTD's own writes

GTD's own writes do not come back as changed:
- a TODO write sets the version GTD last read to the saved version;
- a property write through the guarded SDK is re-read under the owner's lock;
- any other write, such as a conversation or a Relationships section, changes the version but not the TODO section, so step 3 remembers it as looked at.

The rotation itself is unchanged. It still reads whatever it reaches, settled or not.

### Logs

Counts only, never a name, path or text:
- `GTD todo_changes stage=look outcome=taken_in notes=… held=… swept=… settling=…`, once in a minute that reads one or more changed notes. `swept` is how many versions that minute compared, and `settling` how many changed notes are still waiting to settle.
- `stage=counter outcome=available` or `outcome=unanswered`, once, at the first look after start.
- `stage=counter outcome=unavailable` (a warning), once, after three minutes without a counter, and `outcome=available` once when it comes back.
- `stage=check outcome=failed` (a warning), once, when a check could not finish because Obsidian did not answer, and `outcome=recovered` once when one finishes again.

Nothing is logged on a quiet minute.

## Speed

A ticked, added or reworded action is taken in at the second look after the change reaches the server's copy of the vault and Obsidian's metadata cache, the same for a Project note and an Area note:

- **Usually** between one and two minutes after it reaches the server, about a minute and a half on average.
- **At worst** two minutes after it reaches the server, plus the look's own seconds. In a minute whose job ran late, the two sightings can fall less than 45 seconds apart; the note then waits one more look, up to three minutes.
- **From the edit,** add however long iCloud takes to bring the change from his device to the server.

The wait for the note to settle is the second of those minutes. Without it the usual case would be about half a minute and the worst case one minute.

It falls back to the rotation's 12 minutes when:
- Obsidian's watch misses a change and the counter does not move;
- Obsidian cannot show the note's version;
- the read of the note fails.

It also takes longer when:
- more than 16 notes settle in the same minute: the rest arrive in the minutes after, 16 a minute;
- he keeps editing the TODO section: the wait starts again with each change the look sees, and the rotation is the backstop;
- the vault has more than 200 owner notes: a check takes one more minute per 200 notes.

## Cost each minute

Measured on copies of his vault's 173 owner notes (156 Projects, 17 Areas), median and worst of 11 runs, and on the live server:

| What | Cost |
| --- | --- |
| Folder counter, a quiet minute | One call. The live `listings` job, the same kind of desktop call, does its listings in 48 ms. |
| A version for every note (Obsidian's own work) | 44.5 ms median, 50.5 ms worst |
| The same through BB, estimated from People's live check | About 14 ms a call: about 2.4 s for 173 notes |
| Measured live after go-live | A minute that checked all 173 versions took 5.4 s and 6.0 s for the TODO audit, against 0.9 to 1.9 s for a quiet minute: about 4 to 4.5 s for the check |
| The TODO section for every note, for comparison | 2,459 ms median on copies, which is why the check does not ask for it |

- **A quiet minute** costs one counter call.
- **A minute after a change** costs one version per note, about 4 to 4.5 s live, plus one section look for each note whose version changed. The check is capped at 200 notes and 10 s.
- **A note settling** costs one version check in the next minute, plus a section look if the note changed again, on top of whatever else that minute does. These checks share the check's 10 seconds and come first.
- **With the counter unavailable for good,** for example in Obsidian's file-scan mode, every minute is a checking minute: about 4 to 4.5 s a minute on his vault, growing with the number of notes until the cap. An edit still arrives at the second look.

In a fake host on copies, the whole minute job took a median of 194 ms on a quiet minute and 161 ms on a minute that checked all 173 versions (worst 215 ms and 189 ms), against 136 ms and 137 ms for the build before (worst 151 ms and 169 ms). One run of the same build gave 234 ms for a quiet minute, so differences of a few tens of milliseconds are noise. The fake host answers far faster than live BB, so these show the job's own work, not live time. The live times are in [Go-live](#go-live).

### A cheaper signal, not built

The listing GTD already takes every minute could return each note's modified time and size from Obsidian's own file table. On copies a stat of all 173 notes took 4.4 ms median and 7.1 ms worst, against about 4 to 4.5 s for versions through BB, measured live. That would make a checking minute nearly free and would not depend on the desktop watch. It needs a change to the Obsidian plugin: an opt-in input and two fields in the listing's output. It was not built, because it needs the owner's agreement to an Obsidian change and the counter-gated check is cheap on a quiet minute. Ask for it if the check's cost ever matters, for example if the counter is often unavailable or the vault grows well past 200 notes.

## Also in this slice

- `gtd_save_area_standard`'s description ended "Edit the Standard here, not in the Area note." That had been untrue since GTD began taking Standard edits in from the note. It now ends: "An edit to the Standard section of the Area note in Obsidian is also taken in, within about five minutes, unless GTD's Standard changed since GTD last wrote or read it; then neither is overwritten until they agree."
- The `attach` docblock in `adapters/project-action-ownership.ts` said it binds only to a note GTD has made. It is also called for a note the projection found carrying the Area's ID, such as a note that came back, whose task lines are taken in. The comment now says so. No code changed.

## Scenarios

`features/todo-arrival.feature`, written first and failing, then passing. Each edit lands on a note the rotation has just read, so only the new path can take it in within the next few looks.

- **A changed TODO section is taken in at the second minute's look, ahead of the rotation:**
  - an action ticked in a Project's note is not yet Done at the first look and is Done at the second, with the log line checked for counts only;
  - an action ticked while the owner keeps writing elsewhere in the note;
  - an action ticked in an Area's note;
  - an action added under TODO;
  - an action reworded, keeping its identity;
  - edits to 20 notes, at least 16 at the second look and the rest at the third.
- **An edit part-way through is not taken in:**
  - an action line cut and pasted elsewhere across a look is the same Action afterwards, with its context;
  - an action line cut and pasted back in place across a look is never read, at any of the three looks;
  - a cut line seen by two looks only seconds apart is not taken in.
- **Nothing is read again for nothing:**
  - a quiet minute asks Obsidian once and checks no note;
  - a note GTD has just written is not read again;
  - a note whose other sections GTD changed is not read again;
  - a line typed across several looks is read once, after the typing stops, by this path, as its log line shows;
  - a held note is not read again while it stays the same, nor when the owner writes under another heading, and is read once its TODO section changes;
  - a note Obsidian declines to show does not keep GTD checking every note each minute.
- **The rotation is the backstop:**
  - with the counter unavailable, GTD checks every note each minute and still takes an edit in at the second look;
  - a changed note the counter missed is still taken in within one rotation;
  - with neither the counter nor note versions available, the rotation still takes the edit in, and GTD says once each that the counter is unavailable and that it could not check the notes.
- **Checking notes takes a bounded time each minute:** with 160 more Projects, one look checks 200 notes, the next finds the last note changed, and the one after takes it in.

The Obsidian stand-in gained a folder counter that moves on each change it sees under the folders asked for, and ways to leave it unanswered, failing or frozen, to refuse note versions, and to decline one note.

### Expectations changed

None in the existing suite. Within this slice, the scenarios first written for a read at the next look changed to the second look when the settle step was added, and "A note still being typed in is read once a minute" became "A line typed across several looks is read once, after the typing stops". Without the settle step, five of them fail; the two added after its review fail on the first version of the settle step. The scenarios' clock moves on a minute each look.

## What stayed the same

Compared with the build before, by capturing every registration in a fake host:

- `gtd_save_area_standard`'s description changed as above.
- Everything else is byte-identical: the other agent tools, the RPC methods and contract (48), the CLI's 17 commands and every help text, schedules and the offline classification table (98 lines).
- The rendered review of every page, at both widths, gives the same pages and the same accessibility text. See [Rendered review](#rendered-review).

## Trial on copies

The final build ran in a fake host over fresh copies of the owner's GTD database and of the vault's Areas, Projects, People and Contexts folders: 156 Projects and 173 Project and Area notes. The build before ran over the same copies for comparison.

- **The first rotation** (13 looks) asked for the counter each look and checked every note's version once, at the first look. It found no changed TODO section and read nothing for that reason. No Action, Project or Area changed, and no vault file changed or was written. GTD logged one line: the counter available.
- **A second rotation** asked for the counter each look and checked no note.
- **Two controls** worked on the in-memory copy only.
  - It ticked one action in one Project note and one in one Area note. Both were still open after the first look and Done after the second, with one log line, `notes=2 held=0 swept=2 settling=0`, and only those two Action rows changed. In the build before, both were still open after two looks.
  - It cut an open action line from another Project note, one the rotation would not reach in the next four looks, took one look, pasted the line one line lower and took two more looks. Nothing was read while the line was cut; the note was read once after the paste; the Action kept its row ID and no Action row changed. The same control on the build without the settle step deleted the Action at the first look and made a new one, with a new ID, after the paste.
- **In both builds** the out-of-step view lists two to four checks as overdue, because the trial's clock moves on faster than the fake host runs every job. It shows nothing held, gone or waiting to be written.

## Inbox Zero

Inbox Zero's own tests, run unedited against this build and the build before, passed in both: 6 scenarios and 37 steps, and 72 node tests. The final build gave the same counts.

## Rendered review

The default rendered run, every page at 1280 and 390 pixels wide, on the build before and the build before the settle step, which is server-only work in the minute job and changes no page, so it was not rendered again. Both runs passed every check and produced the same 214 screenshots, the same accessibility text and the same result.

Screenshots were then compared pixel by pixel. Two runs of the build before already differ on 114 of the 214, by animation and loading timing: a toast part-way through its fade, a hover highlight, a chip not yet loaded. Against the final build, every difference was of the same kinds and confined to those areas. One page lacked the thread context chip in one run and had it in the next. Three runs of the slice's builds and two of the build before were compared; one more run failed early on a BB sidebar click that did not land, before any GTD page. The GTD rail icon's highlight differs on one page in both final runs, and that highlight also toggles between the two runs of the build before. No page differs in content.

## Size

Non-test GTD source is 17,612 lines, against 17,440 at the slice's base (+172), counted as in plan 058:

- **New behaviour: +169.** The counter read and its limits, the version check and its cap, the section compare, the settle step, the queue and what is remembered, the held-section memory, the log lines, and the refusal test in `adapters/obsidian.ts`.
- **Port declarations and wiring: +1.** The ownership adapter takes GTD's clock, which `server/compose.ts` passes on an existing line. The counter is read through the existing Obsidian call helper. No port or schedule changed.
- **Everything else: +2.** The `attach` docblock. One sentence of a tool description changed with no change in lines.

## Known gaps

- **A missed watch event waits for the rotation.** If Obsidian's desktop watch misses a change, the counter does not move and the change waits for the rotation, up to about 12 minutes.
- **A busy vault checks often.** While notes in the Projects or Areas folders keep changing, through his edits, sync or GTD's own writes, the counter moves most minutes and each of those minutes checks every note, about 4 to 4.5 s live. GTD's own write to a note moves it too: on the first rotation after go-live, GTD's write of two Actions to an Area note caused one full check. The cheaper signal above would remove most of that cost.
- **A check can skip a note while the list of notes changes.** The check walks GTD's owner list a page at a time. A note added or removed during a check that spans minutes can shift the pages, so one note may be skipped until the next check or the rotation. The rotation pages the same way.
- **The rotation can still read a note mid-edit, as before.** It reads whatever it reaches, settled or not, so a cut and paste that straddles the rotation's read of the note can still delete the Action and make a new one. This slice did not change the rotation.
  - **2026-12-11:** closed in [068](068-gtd-every-read-waits-for-a-note-to-settle.md): every read in the minute, the rotation's included, takes in a changed TODO section only once it has settled.
- **A cut and paste whose gap spans two looks still loses the Action's identity.** If the line stays cut for a whole minute, the section settles without it, the Action is deleted, and the paste makes a new one.
- **A TODO section he keeps editing** waits while he edits. The rotation reaches the note within about 12 minutes, as before.
- **The memory is in memory.** After a reload every note's version is checked once, and each held note is read once more.
- **Over 200 owner notes** take more than one minute to check, so an edit can take one more minute per 200 notes.
- **Outside this slice, and the next candidate:** an Action GTD changes, such as one added with `gtd_add_action` or edited on a page, is written to the note only when the rotation reaches it, up to about 12 minutes later. This slice speeds up edits arriving from the note, not GTD's writes to it. GTD already knows, from its own records and without asking Obsidian, which owners have Actions still to write: the out-of-step view counts them through the ownership adapter's `undelivered()`. Putting those owners at the front of the minute's batch, as this slice does for settled notes and plan 058 does for edited ones, would write them at the next look through the existing delivery under the owner's lock. Points to settle then: how it shares the batch's 16 with the other two, and that a write must not land on a note still settling from an edit he has not finished.

## Review

One independent, read-only review of the slice's code before going live. It found no blocker. It confirmed that what the take-in accepts, matches and writes is unchanged, and that the rotation still reaches every note.

1. **One note Obsidian refused kept the check running every minute.** Any failure marked the whole check failed, so the counter was never recorded. Fixed: a refusal about one note leaves it to the rotation; only no answer fails the check. A scenario covers it.
2. **No time limit on the counter call or the check.** A slow Obsidian could hold up the whole minute, and a minute cut short reset the rotation to its first page. Fixed: 5 s for the counter, 10 s for the check, which continues next minute from where it stopped, and a minute cut short before reading anything keeps the rotation's place.
3. **A queued note was marked as looked at before it was read.** If the minute was cut short, the edit waited for the rotation. Fixed: the version actually read is remembered after the read, and a note the minute never reached, or that Obsidian did not answer for, is tried again the next minute.
4. **A note read part-way through an edit.** Reading a changed note at the next look made a half-made state likelier to be taken in, and a cut and paste that straddles the read loses the Action's identity. Fixed with the settle step, decided at the second checkpoint. The rotation's own exposure is recorded in Known gaps. A follow-up review of the settle step is below.
5. **A busy vault checks often.** By design. Recorded in Known gaps, with the cheaper signal as the remedy.
6. **The version remembered could be older than the one read.** Fixed: when GTD reads the section, it remembers that read's version.
7. **A check spanning minutes can skip a note** while the owner list changes. Recorded in Known gaps; the rotation has the same weakness.
8. **A held note was re-read on every change anywhere in it.** Fixed: a held note is read again only when its TODO section differs from the one it held on. A scenario covers it.
9. **A failing check was invisible in the logs.** Fixed with the once-each `stage=check` lines.
10. **The stand-in's counter could repeat a value.** Fixed: it now counts up on each change, as Obsidian's does.

### Follow-up review of the settle step

A second read-only review, of the settle step's diff and scenarios only. It found no blocker. It confirmed no settled edit is taken in twice and every waiting note clears.

1. **Should fix: a tick waited until all typing in the note stopped.** The wait compared the whole note's version, so writing in another section restarted it every minute. Fixed: the wait compares the TODO section. A scenario covers it.
2. **Should fix: two looks are not a fixed time apart.** A long minute can put two looks only seconds apart, so a cut line could be seen twice and taken in. Fixed: the second sighting must be at least 45 seconds after the first, by GTD's clock. A scenario covers it.
3. **Minor: a note settled and waiting to be read was not checked again before the read.** A new cut after it settled could be read half made. Fixed: waiting notes are checked each minute too, and a changed section goes back to settling.
4. **Minor: a note another read had already taken in was still queued and counted.** Fixed: it stops waiting.
5. **Minor: a note that had gone, or that Obsidian declined, kept waiting.** Fixed: it stops waiting.
6. **Minor: settling notes were checked after the counter's check,** which could use the minute's 10 seconds first. Fixed: they are checked first.
7. **Minor: two scenarios asserted less than their titles.** "Never read" now covers all three looks, and the typing scenario checks the log line of the look that read it, so the rotation cannot pass it.

## The way back

The previous build runs unchanged on a database this build has used: this slice adds no table, column or setting. Its memory is in memory and goes with the reload.

## Go-live

Went live in one reload through BB's local-path build and reload, keeping GTD's ID, settings, enabled state and data. iCloud sync kept running and the Obsidian plugin was not touched. The live build was byte-identical to the one compared and tried. The build took under a second and the reload under two.

Before the reload:
- no Inbox Zero review was running;
- GTD had changed nothing for over seven hours and logged nothing for over an hour and a half;
- the GTD database was backed up and checked, and the vault's Areas, Projects, People and Contexts folders were checksummed;
- the catalog status, the catalog check and the out-of-step view were saved: in step, no holds, nothing waiting to be written, nothing overdue; the catalog check reported 156 Projects with no problems.

The first look found the folder counter available. It checked every note's version, as the first look after a start always does. No TODO section had changed, so nothing settled and nothing was taken in. The counts of versions and sections a look compares are logged only in a minute that takes something in, so this is from the code and the timing: that look's TODO audit took 5.4 s, against 1.1 s the next minute.

The every-minute jobs, five minutes before and the rotation after:

| Job | Before | After |
| --- | --- | --- |
| Listings | 49–74 ms | 46–86 ms |
| Projection | 95–114 ms | 91–141 ms, and about 2.7 s every five to six minutes, its existing inventory refresh |
| TODO audit | 1.0–1.5 s | 0.9–1.9 s, and 5.4 s and 6.0 s on the two minutes that checked every note |

After the reload, by reads only, over one full rotation (13 minutes):
- no Project's title, status or path changed, no Area changed, and GTD's Project journal has no new entry;
- two Actions in one Area were marked Done directly in GTD, by the owner or an agent, five and seven minutes after the reload. GTD wrote them to the Area note when the rotation reached it. That note is the only vault file that changed. No other Action changed, and this slice took in nothing;
- no BB thread's archived state changed;
- the out-of-step view agrees, with nothing held, gone or waiting, and the catalog check reports 156 Projects with no problems;
- every job that runs on its own ran, and none is overdue;
- GTD logged three information lines, once each, at start, and no warnings;
- a fresh agent session was offered the same 48 GTD tools, with `gtd_save_area_standard`'s new description.

One thing differed from expected. Two minutes' runs started about 10 seconds late, and one minute had no run. The delay came before each run's first step, the listing, so before any code this slice changed. Its cause was not established. Nothing was overdue, and the runs after it started on time.
