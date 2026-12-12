# 073 — GTD: a note Obsidian cannot read no longer hides other notes' state

**Status** · Live since 12 December 2026.

Two things went wrong while Obsidian could not read the properties at the top of a note ([071](071-gtd-true-words-when-obsidian-cannot-read-a-note.md#found-and-left)):

- **The check for sync conflicts stopped at that note.** GTD asks Obsidian about each note missing from its listings, to find any that a sync conflict holds. An unreadable note among them made the check stop. The notes after it were never asked about, and the saved list of conflicts was never updated. A sync conflict on another lost note was shown as "gone".
- **GTD kept sending a People note it knew was unreadable a read it would refuse.** Each minute it tried to write the person's ID, and Obsidian refused the read before the write. Every five minutes, the profile check read the note as one with no properties. That emptied GTD's copy of the person's organisation and bio.

## The rule

**A. The check for sync conflicts finishes.**

- Obsidian refuses an unreadable note with the same answer it gives for a paused source, a note too large to read, or any other failure (`handler_error`, "Check source status and reread the note…"). The refusal alone does not say which happened.
- So a refused note is left out of the check only when two things agree:
  - GTD's latest complete listings already mark its properties unreadable;
  - a listing of its folder, taken in the same check, still marks it.

  The check then goes on to the rest and saves what it found.
- **Any other refusal stops the check at once, as before.** So does Obsidian not answering, a time limit, an answer that fails GTD's check, or a folder listing that fails or no longer marks the note. A stopped check saves nothing, and the next minute checks again.
- A note that breaks between listings is not marked yet, so it stops the check, as before, until a listing marks it. People marks come from each minute's People listing. Project and Area marks come from the TODO audit, at most five minutes apart.
- **The notes left out are asked about each minute, one call each, as before.** If the answer is anything but the same refusal, the full check runs in that minute: a correction, a sync conflict on that note, or it going missing.
- Every other lost note is asked about when the listings change and hourly, as before. A note the listings newly mark unreadable counts as a change.
- **Logs only.** There is one warning when the check begins stopping, giving the reason and the counts (`GTD unlisted_notes outcome=stopped reason=… looked_at=… refused=…`).
  - The reasons are `unavailable`, `invalid_answer`, `refused` (a note no listing marks) and `unconfirmed` (the folder listing no longer marks it).
  - There is one line when the check completes again (`outcome=checked after=…`).
  - The completed check's line gains `unreadable=N`.
  - Nothing changes in the out-of-step view. The warning is the one log change in a run with no unreadable note: a check that stops for a paused source says so once.

**B. GTD sends no write to a People note it knows is unreadable.**

- **The ID write is not sent** while the latest complete People listing marks the note unreadable. It is recorded `unavailable`, as a refused read was before. The ID is written at the first run after he corrects the note.
- **The five-minute profile check does not read the note** while the listing taken in the same run marks it unreadable. GTD keeps its copy of the person.
  - A note that is not marked, but whose version Obsidian refuses, is still read whole at each version check, every five minutes, with the same calls as before. If GTD has a copy, that read does not replace it, and it is not counted as unread. This covers a note that breaks between the listing and the check, and a note Obsidian Desktop's listing does not mark (see the cost below).
  - A bio draft or photo lookup that reads such a note does not replace a copy GTD already has.
  - When he corrects the note, the next profile check takes in whatever the note now holds.
- **The People words are the Project and Area words**: "Obsidian cannot read the properties at the top of {note}. Open the note in Obsidian and correct them; GTD leaves the note alone until they can be read, then takes it in again." The People-only sentence ("GTD takes it in again once they can be read.") and its test are gone.
- A save he asks for himself, such as a bio or a photo, is his act, not GTD's, and is unchanged. Obsidian refuses it with `not_saved` `invalid_section`, and writes nothing.

**Projects and Areas are unchanged.** While a change waits, the refused reads per minute are as before:

| Change waiting | Refused reads a minute |
|---|---|
| An action ticked in the note | 0 |
| The Project renamed | 1 (the check for sync conflicts, now the per-minute re-read) |
| An action and a role added | 1 |
| A conversation unsnoozed | 6 |
| The Area renamed and its Standard changed | 3 |

## The cases

| Situation | Before | Now |
|---|---|---|
| No unreadable note | — | Every call, minute by minute, identical |
| An unreadable lost note, a sync conflict on a lost note after it | Check stops at the unreadable note every minute; conflict shown as gone | Conflict found in the same minute; the unreadable note re-read once a minute |
| An unreadable lost note, a sync conflict on a lost note before it | Conflict found and thrown away every minute; shown as gone | Conflict found and saved |
| The unreadable lost note corrected | Check completes | The next minute's re-read answers, and the full check runs |
| A conflict copy appears beside the unreadable lost note | Not found | The next minute's re-read answers `conflict`, and the full check runs |
| Obsidian not answering, a bad answer, a refusal of a note no listing marks (a paused source, a note too large to read), or the folder listing failing or not marking the note | Check stops at that read, saves nothing | The same calls, with one warning |
| An unreadable People note | Refused ID-write read every minute; profile check empties organisation and bio | Nothing asked; copy kept |
| The People note corrected | ID written; profile taken in | The same, at the first run after |
| An unreadable People note, a bio draft or photo lookup | Copy replaced by one with no properties | Copy kept |
| A People note that breaks between the listing and the profile check | Version refused, whole read empties the copy | The same calls; copy kept |
| An unreadable People note, a bio or photo save he asks for | Obsidian refuses, nothing written | The same |

## The cost and its bound

- **With N unreadable lost notes, the check costs N calls a minute, as before.** Before, the first unreadable note was read each minute and stopped the check; now each one left out is read once a minute.
- Every other lost note stays on change and hourly.
- With no unreadable note, nothing changes: no extra call in any minute. That holds when every lost-note read is refused too: the check stops at the first, as before.
- **The one-off cost of a full check** is one call per lost note, plus one listing per folder holding a left-out note.
- **A marked note whose fresh folder listing does not mark it stops the check every minute.** That minute's calls are the lost notes up to and including the first such note, plus its folder's listing. For one lost note, that is 2 calls a minute. It needs a note that GTD's listings mark but the folder listing a moment later does not: the note corrected in between, which the next minute settles, or one of these. The causes found in the Obsidian plugin (`plugins/obsidian/core/service.ts`, `noteEvidence` and `note`; `plugins/obsidian/adapters/icloud.ts`, `vaultInventory`) are:
  - the Desktop listing path, for a note whose properties Desktop has cached. That listing checks a note's properties itself only when Desktop has none cached. Two cases follow:
    - Desktop's cache lags behind the file. This lasts until Desktop catches up.
    - Desktop reads the properties, but the plugin's own parser refuses them (`properties_unsupported`). Such a note is never marked by that listing, so it is never left out. It stops the check at once every minute, as any unreadable note did before this slice, until it is corrected. A People note in this state is not marked either, so GTD treats it as before this slice: a refused read each minute. The profile check reads it whole but now keeps the copy.

  The other refusals found (a note too large to read, `output_limit`; a file-system failure other than a missing file; the vault's source changing during the read; a paused or unavailable source) are not marked by any listing. They stop the check at once, as before.

  None was seen in the owner's data.

## What the owner could notice

- A sync conflict on a lost note is shown as a conflict, not as gone, while another lost note cannot be read.
- On the out-of-step page, an unreadable People note's hold reads as a Project's or Area's does.
- The person page keeps his organisation and bio while his People note cannot be read, and shows what the note holds once corrected.
- Nothing else. Pages, tools, lists and counts are unchanged for every note Obsidian can read.

## Found and left

- **Option 2: show a stopped check in the out-of-step view.** Today a stopped check shows only in the logs. If the view showed it, these surfaces would change:
  - the in-step RPC answer and `gtd_read_in_step` would gain a field (contract and tool schema);
  - the out-of-step page would gain a line;
  - `bb gtd catalog status` would gain a job, or the listings job a reason.

  This is a follow-up, not this slice.
- **Option B: confirm a refusal by Obsidian Desktop's counter, not by a listing.** This could save the listing call. It depends on a Desktop counter that the agreement check does not compare ([070](070-gtd-stand-in-obsidian-checked.md#what-remains-unchecked)). It is recorded as a possibility.
- **The first copy of a People note that is already unreadable when GTD first meets it** has no properties, because GTD has nothing to keep.
- **A person whose photo could not be opened** is read whole at each version check without a version read, so the kept-copy rule does not reach that person. If such a person's note breaks and no listing marks it yet, the copy is emptied, as before this slice. Guarding it would add a version read for people whose notes are readable.
- **[039](039-gtd-people-pages-read-gtd-copy.md) says a note whose version cannot be checked on its own is read whole, "though it reads the profile".** For a note whose properties Obsidian cannot read, that read gives no properties and no bio (`plugins/obsidian/adapters/markdown-notes.ts`, `header`; `core/note-section.ts`). GTD now keeps its copy instead. The scenario "A note whose version cannot be checked on its own is read whole at the version check" still describes a version read that fails without a refusal, as from an older Obsidian plugin.
- **A refused version read is still followed by a whole read** for a note that is not marked. That keeps every call as before when nothing is unreadable, for example during a paused source. The read's answer no longer replaces a copy. Skipping the read would save a call, but it would change what GTD asks during an outage.
- **The projection's log line for a held ID write** still says `reasons=unavailable`, as it did when Obsidian refused the read. GTD now sends no call, so a log-only category such as `properties_unreadable` would be truer. The recorded failure is kept as it was.
- **A bio draft, photo lookup or save he asks for** still goes to a note GTD knows is unreadable. GTD keeps its copy, and Obsidian refuses the save with `invalid_section`. The bio form's words for that answer lead with "Take any heading or code block out of the bio", which is not the cause here. Answering `properties_unreadable` up front while the note is marked would be truer.
- **A lost note at the vault's root** would be confirmed by a listing of the root folder as `.`. That listing would likely fail and stop the check every minute. GTD's notes live in folders.
- **The full check spends more of the minute's 45-second budget** than before, one call per lost note, before the projection runs. That happens on a change and hourly.
- **The stand-in does not return `references` for `readPerson`**. It is unchanged and was not compared here.

## Live

Went live in one reload through BB's local-path reload, at 13:47:01–13:47:03 UTC, keeping GTD's ID, settings, enabled state and data.

**Before the reload:**

- a backup of GTD's database (SQLite backup API; integrity ok);
- checksums of the vault's Areas, Projects, People and Contexts folders (547 files);
- the catalog's status and check: 156 Projects, no problems;
- the out-of-step view: it agrees, nothing held, nothing waiting to be written, so no owner had unwritten Action changes;
- no Inbox Zero review running or started that day;
- 15 quiet minutes: no Action, Project, Area, person, journal, request or mutation row changed. Thread links' refresh times moved, and the projection rewrote the same Project fields.

**After the reload,** over 20 minutes (four of the profile check's five-minute checks), reads only:

- no Action, Project, Area, person, journal, request or mutation row changed;
- no vault file changed, and none is newer than the reload;
- the out-of-step view agrees, with nothing held and nothing waiting;
- every job ran after the reload, and none is overdue. The hourly history job ran at 14:10. The catalog import runs only when one is requested and had not run before either;
- GTD logged three information lines once each, and no warnings. The new stop warning has not appeared;
- each every-minute job ran in every minute for 15 minutes before and 20 after, with none skipped or doubled. Each starts at its usual offset in the minute. In the first minute after the reload only, the conversation, thread-link and reactivation jobs started at :12.8, against :07.9–:11.4 before; every later minute is in the usual range;
- a fresh agent session sees the same 48 GTD tools, with `gtd_draft_person_bio`'s description unchanged;
- the running server bundle is the newest `server.cjs` under BB's plugin runtime folder, built at 13:47:02 UTC. It holds `GTD unlisted_notes outcome=stopped reason=` and `outcome=checked after=`, which only the new source has. The page bundle, `dist/app.js`, rebuilt at 13:47:02 UTC, holds the shared words "GTD leaves the note alone until they can be read, then takes it in again." and no longer the People-only sentence.

## Size

Non-test GTD source is 18,481 lines, against 18,431 at the slice's base (+50), counted as in [058](058-gtd-note-area-and-defer-date-taken-in.md#size):

- **New behaviour: +45.** The check's leaving out and re-reading (sync.ts, +30), the People ID write held back (+4), the profile check's and take-in's guards and the refused version (+11).
- **Wiring: +8.** Two imports, the People role mark and its type, the profile store's new argument and the source's documented refusal.
- **Other: −3.** The People-only words, removed.

## Proof

Measured on disposable copies of the base (`5fb5660c`) and of each commit, in scratch jobs. The surfaces, the trial on copies of the owner's data and Inbox Zero's tests were rerun on `89164f82`, the last code commit, after the review's fixes. The one commit after it (`dcf2a87c`) adds a test only; GTD's non-test source is identical, so the proof is of the code that went live.

**Tests fail first.** On base, with the final tests and scenarios from before the review (`3f8c24f5`), 11 node tests and 8 scenarios fail:

- the Plan 071 outline's People row (its words);
- both rows of the lost-note conflict outline;
- the saved conflicts across a restart;
- the per-minute re-read;
- Obsidian not answering;
- the People ID scenario;
- the person page scenario.

The review's fixes each came with a test:

- The test with nothing unreadable and every lost-note read refused passes on base. It pins that the calls stay as they were.
- The note that breaks between the listing and the profile check fails without the kept-copy rule.
- The version that is always refused fails without the five-minute rule.
- The stand-in's agreement steps fail with the earlier stand-in (2 cases, then 1).
- A People note the listing marks unreadable, whose photo could not be opened, is not read by the profile check and keeps its copy. That person is read whole at each check, with no version read, so this is the one path not covered by the version rules. The test fails, with three reads, when the profile check's skip for a marked note is taken out.

| | Base | Final |
|---|---|---|
| `npm test` | 538 pass | 562 pass |
| `npm run spec` | 495 + 72 scenarios | 502 + 72 scenarios |
| `npm run test:ui` | 51 pass | 51 pass |
| tsc | clean | clean |

Each commit in the range left the suite green on its own: tsc, node tests, both scenario runs and the UI tests.

**Changed expectations.**

- `in-step.feature`: the People row of the Plan 071 outline now has the shared words.
- `unreadable-notes.test.ts`: the People-only words test is replaced by one test showing the words are the same for a Project, Area or People note.
- `unreadable-every-minute.test.ts`: this is the base-pinning test from this slice, and its expectations now give the final behaviour.
- The stand-in: a photo save to a People note Obsidian cannot read is refused with `invalid_section` and writes nothing, as the plugin does.

**The agreement check** passes 154 cases (151 at base). It has three new cases: an unreadable People note's reads, a bio save and a photo save, each also with a stale version; the same with an embedded photo; and a photo save with a conflict copy beside the note.

**Calls per minute**, in the fake host. Calls are compared per minute as a set, because the order of concurrent reads within a minute varies even on base.

- **No unreadable note:** identical to base in every minute over 12 minutes, in four cases. They are a quiet vault; a readable People note; lost notes with a sync conflict; and lost notes whose every read Obsidian refuses.
- **One unreadable People note:** 11 a minute on base, 10 now. The refused read is no longer sent.
- **One unreadable lost note, with two lost notes after it:**
  - Base: 13 a minute, and the two after it are never asked about.
  - Final: 16 in the minute of the full check (the two read once, plus one folder listing), then 13 a minute.
  - A sync conflict on the two is now shown; on base they showed as gone.

**Surfaces.** The agent tools, RPC methods and contracts, the CLI and every help text, schedules, services, events, settings, mentions and the offline classification table are byte-identical. The People words are not among them. They show on the out-of-step page.

**Rendered review** of the out-of-step page, one base run and one final run, at 1280 and 390 pixels wide. The page with a hold on an unreadable Area, Project and People note differs only in the People sentence. "GTD takes it in again once they can be read." (44 bytes) became "GTD leaves the note alone until they can be read, then takes it in again." (73 bytes), so the page's text grew from 872 to 901 bytes at both widths. Every other capture differs only in the "Checked" time and in BB's own "Provider usage" label, which appears at a varying moment. All checks in the review passed in both runs.

**On copies of the owner's data.** Both builds ran on fresh copies of GTD's database (taken with SQLite's backup API; integrity ok) and the vault's Areas, Projects, People and Contexts folders (547 files). The copies were first settled once on base. Each build then ran start-up and 22 minutes, one full rotation and then 9 quiet minutes, with BB's clock moving with GTD's.

- No writes on either build, and the vault was unchanged.
- Tables (times masked), lists, actions and the out-of-step answer identical, apart from each job's duration. That includes the People rows' and profiles' checksums.
- Every Obsidian call, minute by minute, identical. That includes the profile check's 150 version reads of People notes at each five-minute check.
- Logs identical.
- Every-minute run times (ms), all 22:
  - base: 386 248 285 267 287 262 193 259 351 365 261 249 230 251 244 245 234 186 263 352 368 258;
  - final: 332 229 246 262 267 244 203 268 359 354 272 263 230 275 229 236 226 189 247 336 358 254.

**Inbox Zero's tests**, identical before and after: 6 scenarios, 37 steps, 72 tests, all passing.

## Review

One independent read-only review (Claude Code, Opus), with two re-reads of the fixes.

- **Must fix, fixed.** With nothing unreadable, a paused source or a note too large to read made the check read every lost note and list their folders each minute, where base stopped at the first. Now only a note the listings already mark is left out, and any other refusal stops the check at once.
- **Should fix, fixed.** The stand-in answered `changed` before `invalid_section` for a photo save to an unreadable note, and kept that order beside a conflict copy. It now follows the plugin, with agreement cases for both.
- **Should fix, fixed.** A refused version read followed by a whole read still emptied the copy of a note no listing marks. The copy is now kept, with the same calls as before.
- **Should fix, fixed.** Counting that kept copy as unread made the profile check run every minute. It no longer counts.
- **Notes, left and recorded under Found and left:**
  - comparing the refusal's words would not tell refusals apart, because they are all the same;
  - the projection's `reasons=unavailable` log;
  - saves and lookups he asks for himself;
  - a lost note at the vault's root;
  - the minute's budget;
  - a person whose photo could not be opened;
  - plan 039's "read whole" wording.
