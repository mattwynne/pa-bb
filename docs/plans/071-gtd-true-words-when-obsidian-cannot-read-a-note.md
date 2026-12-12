# 071 — GTD: the true reason when Obsidian cannot read a note, and "busy" taken for an answer

**Status** · Delivered 2026-12-12: built, checked, reviewed and live.

Three parts:

- **A.** When Obsidian cannot read the properties at the top of a Project, Area or People note, GTD now says so wherever it gives a reason for that note.
- **B.** When Obsidian answers `busy` to a bio save, GTD takes it as an answer: nothing was saved, and the page says Obsidian is busy.
- **C.** The agreement check from [070](070-gtd-stand-in-obsidian-checked.md) now runs GTD's own checks on every answer. A node test that meets a form the stand-in does not model now fails that test.

What GTD holds, takes in or writes, and when, is unchanged.

## A. A note Obsidian cannot read is held in words that say so

When a note's properties cannot be read, Obsidian's listing marks the note `malformed`, and GTD can no longer read it. Before this slice, GTD gave a reason that was true of something else. For a Project or Area note it said the note's ID or place did not match, or that the note was missing. For a People note it said Obsidian was not available.

Now the reason is `properties_unreadable`. For a Project or Area note, where {note} is "the project note" or "the Area note":

> Obsidian cannot read the properties at the top of {note}. Open the note in Obsidian and correct them; GTD leaves the note alone until they can be read, then takes it in again.

For a People note:

> Obsidian cannot read the properties at the top of the People note. Open the note in Obsidian and correct them; GTD takes it in again once they can be read.

A People note gets words of its own because GTD does not leave it alone: it still tries each minute to write the person's ID to it (see [Found and left](#found-and-left)). The test `the words name the note, in every place a hold can appear; only a People note gets its own` checks that the People note gets these words and the other two do not.

*2026-12-12, corrected:* GTD sent no write to such a note. Each minute it sent a checked read before the write, and Obsidian refused the read. Since [073](073-gtd-an-unreadable-note-no-longer-hides-others.md), GTD sends neither, and a People note gets the Project and Area words.

### One rule, everywhere a reason is shown

GTD keeps a copy, in memory, of which notes the latest complete listing of each folder marked `malformed`. The rule is `application/unreadable-notes.ts`. It shows `properties_unreadable` when all four of these hold:

- GTD has recorded a reason for the note;
- the note is in that copy;
- none of the recorded reasons is a sync conflict;
- GTD's latest check of the notes missing from the listings did not find a conflict copy beside the note.

A conflict keeps its own words, whether GTD recorded it or found it beside the note, and in whichever order the conflict and the broken properties came. The scenario outline `A note Obsidian cannot read with a conflict copy beside it keeps the conflict, whichever came first` covers both orders: in every place, the view shows the conflict and the other places show the recorded reason, and none shows `properties_unreadable`.

**Which note is whose.** A note whose properties cannot be read has no readable ID, so GTD never matches one by ID, name or folder name. It is matched only by the path GTD has recorded for that Project, Area or person: the path where GTD last found the note, or else the path it last wrote it to. For Projects, the unreadable paths come from the whole complete listing of the Projects folder, so a Project kept in a folder of its own is matched too. A listed unreadable note whose path matches no recorded path gets no words and binds nothing. Two scenarios in `note-moves.feature` cover this:

- `A note in "Work stuff" whose properties Obsidian cannot read is held in words that say so`;
- `A note in "Work stuff" that Obsidian cannot read and that is no Project's gets no words and becomes nothing`.

Every place that shows a reason takes it through this one rule:

- the out-of-step view and `gtd_read_in_step`. An unreadable note's holds, and its entry under notes missing, collapse into one hold on the note;
- the Project and Area pages and their lists;
- `gtd_list_projects`, `gtd_list_areas` and the other listing tools;
- the Standard, conversations and relationships reads;
- the page status, `bb gtd catalog status` and the inventory detail.

The person page shows no reason for a person today, so nothing changes there. For the rest of a person who cannot be read, see [Found and left](#found-and-left).

What is recorded, the identity hold and its probe are not touched. The rule changes only which reason is shown.

**The cost.** The copy is filled from complete listings:

- Project and Area notes come from the owner-inventory audit, which lists each folder at most every 5 minutes, and at once after a restart.
- People notes come from the People check, which runs at once after a restart and then every 5 minutes.

So after a note breaks, the true words appear at that folder's next complete listing, within about 5 minutes; until then the old words show. After a reload, the copy is empty until the first listings, about a minute; until then the old words show.

The lag runs the other way too. If he deletes or moves a note GTD cannot read, its words stay until that folder's next complete listing, up to about 5 minutes, and only then does it show as missing. For an Area the gap can be longer than for a Project: whether an Area note is gone comes from the Areas listing, and whether it is unreadable comes from the owner-inventory audit, which run separately.

A listing that is incomplete or not answered leaves the copy as the last complete listing left it.

**Open pages refresh.** The Projects and Areas pages fetch their lists again when `inventoryRevision` changes (`app.tsx`, comparing with `!==`). Its value was `<epoch>:<count of recorded changes>`. It is now `<epoch>:<recorded × 1000 + copy changes mod 1000>`:

- the recorded part is unchanged;
- the copy changes are counted each time a complete listing changes which notes are unreadable, or GTD's saved copy of the notes held by a sync conflict changes which notes it lists.

A recorded change moves the value by at least 1000 and a copy change by 1 to 999, so the two cannot cancel out. The shape is unchanged (`<uuid>:<1–16 digits>`), and the epoch is a new UUID at each start, so the count restarting at 0 is safe. Ten pins in `test/cli-doors.pins.json` change by ×1000.

**The tool descriptions.** `gtd_list_projects` and `gtd_list_areas` name the `conflict` code in their descriptions. Each gains the same 88 bytes after it: `; properties_unreadable means Obsidian cannot read the properties at the top of the note`. No schema lists hold reasons; they are free strings.

### The guard

A change GTD makes to a Project while its note cannot be read waits, and GTD makes no second note: a rename, a move to Someday, an Area change. The new scenario outline in `note-edits.feature` passes on base and on the final build. While the note is unreadable the change stays waiting, and GTD reads the note every minute. Once the owner corrects the properties, the change is written to that same note.

## B. `busy` from a bio save is an answer

`busy` is now one of the bio save's reasons (`person-contract.ts`, `bioSaved`). It takes the existing `not_saved` path: GTD reports it, does not retry, and does not send the same operation again. The bio draft is not restored; that is the next slice (see [Found and left](#found-and-left)).

The person page's words:

- bio: "Obsidian is busy, so the bio was not saved. Draft it again in a moment."
- photo: "Obsidian is busy, so the photo was not saved. Save it again in a moment."

**The real plugin cannot answer `busy` to either save today.** Its contract allows `busy`, but it only throws `WriteCheckBusy` in the `resolveConflict` path of `mutate` in `plugins/obsidian/adapters/filesystem-vault.ts`. Ordinary saves, bio and photo included, do not call the write check. GTD now accepts the answer the contract allows, so a later change in the Obsidian plugin cannot turn it into an error.

## C. The agreement check runs GTD's own checks

**GTD's own checks.** Each check GTD applies to an Obsidian answer is now a named export, moved without changing it. The agreement check imports those checks; it does not copy them.

- Six inline schemas were hoisted to named constants: `vaultLocationsReply`, `noteVersionReply`, `sectionTask`, `replyWithReason`, `folderReply` and `checkedSectionEvidence`. Each is the same expression, character for character.
- Eight more only gained `export`: `inventorySchema`, `personEvidence`, `receiptEvidence`, `moveReply`, `folderCounter`, `scopeEvidence`, `guardEvidence` and `areaGuardEvidence`.

`test/obsidian-agreement/reply-checks.ts` maps each of GTD's 18 calls, with its input, to the checks GTD applies to the answer. Every answer either side gives, the stand-in's and the real plugin's, goes through them. A refusal fails the case.

**Answers no case gave.** A new contract-driven test takes each answer a case gave and makes variants of it: every other choice of each enum or literal field, and each optional field left out. It keeps the variants the Obsidian plugin's contract accepts, and runs GTD's checks on them. GTD's checks accept all of them, except where GTD is stricter on purpose. Each of those is named in the test with its reason:

1. `noteEvidence` read with the TODO section: a missing section must come with its line ending. The plugin always sends both.
2. `noteEvidence` when GTD names a section: the section must be there. The plugin always sends the section it was asked for, or refuses. This one was found by this test. It is of the same kind as the first, so it is named as a fifth.
3. `gtdOwnershipEvidence` for an Area: the Area identity exclusions must be confirmed. A plugin that does not confirm them is too old to guard Area notes.
4. `vaultInventory`: a source's phase is kept to 64 characters and its failure to 128, as GTD's own model keeps them.
5. `replayLocalMutation`: GTD replays only TODO sections, which never answer with a move's shape.

Each deliberate check is named with its call, its field and the exact refusal it gives. A refusal of the same field for any other reason still fails the test. The field variants cannot reach the last two, so each has a worked example: an answer the contract allows and GTD's check refuses. The test fails if any deliberate check stops refusing something, and also if a call GTD makes has no check or no case.

What it varies, exactly: the choices of each top-level enum or literal field, and each top-level optional field left out. It does not vary nested fields, `null` on nullable fields, booleans or string lengths. The test's comment and title say so.

A mutation shows that the test bites. With `busy` taken out of GTD's `sectionSaveResult`, it fails and names both `writeNoteSection` and `replayLocalMutation`.

The test imports the Obsidian plugin's `contract.ts`. That adds one entry to the package-boundary test's allow-list in `test/host.test.ts`, beside the existing one for the plugin's `server.ts`, with the reason given there.

**A form the stand-in does not model fails the node test that met it.** `features/support/installation.ts` registers a node-test `afterEach` when it runs under node's test runner. The hook fails each test that met such a form, with the form named. A fixture, `test/fixtures/stand-in-limit.fixture.ts`, is run by `test/stand-in-limit.test.ts` in a test runner of its own. It shows a top-level test and a test inside a `describe` failing, and a third test that met no such form passing. Scenarios already failed this way.

## Changed expectations

- `note-edits.feature`, "An Area typed as a bare link in the note's source holds the note until it is corrected": the out-of-step words are now the `properties_unreadable` words, where slice 31 expected the words for an ID or place that does not match. That note is exactly one Obsidian cannot read.
- `test/hold-words.test.ts`: the list of every reason GTD records or shows gains `properties_unreadable`, and the test's name says "or shows in place of one".
- `test/people-doors.test.ts`: the bio-save test gains `busy` (operations 15 and 16): `not_saved` with reason `busy`, quiet, one call to Obsidian. The same draft then answers `expired` and is not sent again.
- `test/host.test.ts`: one allow-list entry, for the agreement check's import of the Obsidian plugin's contract.
- `test/cli-doors.pins.json`: the ten `inventoryRevision` pins change by ×1000 (for example `:2935` becomes `:2935000`), from the new combined value.

## What the owner could meet

- A Project, Area or People note whose properties he broke in Obsidian is listed as held, with words that tell him what is wrong and what to do. Before, it was a missing note, an ID that did not match, or Obsidian not available.
- For up to about 5 minutes after he breaks a note, and for about a minute after a reload, the old words show. For up to about 5 minutes after he deletes or moves a note GTD cannot read, the new words show in place of "missing" (see [the cost](#one-rule-everywhere-a-reason-is-shown)).
- **One hold per note.** While a note cannot be read, GTD shows only the one hold, with these words. Any other reason it has recorded for that note is not shown, but it is not changed either. It shows again at the first complete listing after he corrects the properties. For example, a rename waiting because its destination is taken would wait unseen behind the unreadable note. The scenario `The hold for a misspelt Area waits behind a note Obsidian cannot read, and shows again once the note is corrected` proves the hold comes back with a misspelt Area: its recorded `area_unmatched` shows again once the note is corrected. A rename whose destination is taken could not be used to prove it. A probe run in a scratch copy, not kept as a test, showed what he sees in that case:
  - while the name is taken, the hold says another note already has the name;
  - once the note cannot be read, GTD's projection records the note as missing in place of the taken name, as it did before this slice. It also forgets where it last found the note, and the note's path is not one GTD recorded as the Project's own, so the view lists the Project as gone, in the words for a missing note, not with the new words;
  - once he corrects the properties, the projection's next look records the taken name again, and its words show again.
  
  No existing test shows the last step.
- Nothing else changes for him: what GTD holds and writes, and when, is as before.
- If Obsidian ever answers a bio or photo save with `busy`, the page says Obsidian is busy and to try again in a moment. Today it cannot.

## Found and left

- **A bio save that fails before it reaches Obsidian loses his draft.** After such a save, the page says to try again, but the form and his edited text are gone, and he has to draft the bio afresh. The causes:
  - GTD deletes the draft before it sends the save (`application/people-operations.ts:313`) and answers `unavailable` when the save was not sent (`:324`);
  - the page closes the draft after any answer (`person-page.tsx:234–235`, `closeDraft` at `:207`), with the "try again" words at `:223`.
  
  The rendered review shows the same for a changed note (`test/rendered-review.mjs`, from line 1100). The photo, by contrast, keeps his choice unless the note changed (`person-page.tsx:293`). The `unavailable` words are left as they are; the next slice corrects them together with the behaviour.
  
  *2026-12-12:* closed by [072](072-gtd-a-bio-not-saved-keeps-his-text.md). A bio not saved keeps his text: to save again where that can work, otherwise to copy.
- **A person whose People note cannot be read** stays listed in the People list. The person page and `gtd_read_person` show the same name, bio and photo as before, with no notice, and the roles stay in the Project's and the person's lists. In the out-of-step view he sees one hold on the person, now with the `properties_unreadable` words; before, it said "Obsidian is not available. GTD tries again shortly." Every minute GTD tries to write the person's ID to the note, Obsidian refuses, and nothing is written. Once he corrects the note, everything is as before.

  *2026-12-12, corrected:* the person page kept the organisation and bio only until the next five-minute profile check. That check read the note as one with no properties and emptied both. The photo was kept. No write was sent to the note: Obsidian refused the checked read before it. Both were changed by [073](073-gtd-an-unreadable-note-no-longer-hides-others.md).
- **A conflict copy beside a note whose properties then break:** GTD's TODO hold changes from `conflict` to `binding`, because the identity check fails before the conflict check. That is recorded behaviour, unchanged. What is shown follows the rule: once GTD's check has found the conflict copy beside the note, the view shows the conflict and every other place the recorded reason, as before this slice; until then it shows `properties_unreadable`, where before it showed the words for an ID or place that does not match.
- **A Project with a change waiting while its note cannot be read** is recorded as `note_missing` and probed every minute, as before.
- **An unreadable People note gets an ID write attempt every minute.** While a People note cannot be read, GTD still tries each minute to write the person's ID to it. Obsidian refuses each one and nothing is written: one refused call a minute per such note. That is why the People words do not say GTD leaves the note alone. Stopping the attempts would change what GTD does, so it is for a later slice.

  *2026-12-12:* closed by [073](073-gtd-an-unreadable-note-no-longer-hides-others.md). While the latest complete People listing marks the note unreadable, GTD sends no read or write for the ID or the profile check, and writes the ID at the first run after he corrects it.
- **A note he moves and then breaks before GTD has settled the move shows as missing**, not with the new words. GTD forgets where it found the note once it cannot be read, and matches an unreadable note only by a path GTD recorded for the Project. The probe above shows it. This is what the recorded-path rule gives; it predates this slice in every respect but the words.
- **One unreadable note stops the conflict check for the notes after it** (`server/sync.ts`, `lookAtUnlisted`). This predates this slice. What he could meet: while one note that GTD has lost track of cannot be read, a sync conflict on another such note later in the list goes unnoticed. That note shows as missing, not as held by a sync conflict, until the first note is corrected or found again. GTD asks Obsidian about each note missing from the listings, to find any held by a sync conflict. Obsidian answers an unreadable note with an error that is not a conflict, and the check stops there without saving what it found. While such a note is among them, the notes after it are never checked, the saved copy of conflicted notes stays as it was, and the unreadable note is read again on every listings run, not on change and hourly as intended. This slice relies on that copy to keep a conflict's words. Changing the check would change the every-minute reads, which this slice leaves alone.

  *2026-12-12:* closed by [073](073-gtd-an-unreadable-note-no-longer-hides-others.md). The check leaves out a refused note that its folder's listing confirms is unreadable, goes on to the rest and saves what it found. It reads the left-out note again each minute, one call, as before.

**Conflicts.** This slice changes neither the moved-aside conflict behaviour ([070](070-gtd-stand-in-obsidian-checked.md#what-the-owner-could-meet)) nor the every-minute reads beside a conflict copy, for better or worse. The rule reads only memory, and a recorded conflict keeps its own words.

## Proof

Measured in disposable copies of the base (`be0bf374`) and of each commit, in scratch jobs. The surfaces, the trial on copies of the owner's data and Inbox Zero's tests were measured at `d45d9b7c`, before the review's fixes. The fixes change only which reason is shown, the in-memory copies and `inventoryRevision`'s value; the suite was rerun on each.

**Tests fail first.** On base, the new `in-step.feature` outline failed in all six rows (tick; rename Project; action and role; unsnooze a conversation; Area rename and Standard; People note), and so did the bare-link scenario's new words: 7 failures. Of the two other new scenarios, the incomplete listing passes once the rule exists, and the ticked action taken in after correction passes on base too: it pins today's behaviour.

The review's fixes each came with a test that failed without the fix:

- the Project kept in a folder of its own, without taking unreadable paths from the whole listing;
- both rows of the conflict outline, without the conflict copy rule;
- the People words test, before the People words.

The stray unreadable note's scenario passes both ways; it pins that such a note binds nothing.

| | Base | Final |
|---|---|---|
| `npm test` | 522 pass | 534 pass |
| `npm run spec` | 471 + 72 scenarios | 487 + 72 scenarios |
| `npm run test:ui` | 39 pass | 39 pass |
| tsc, `bb plugin types --check` | clean | clean |

Each commit in the range left the suite green on its own: tsc, node tests, both scenario runs and the UI tests.

**Surfaces.** Captured from both builds in the SDK's fake host:

- The 48 agent tools, 45 RPC methods, CLI with its 16 help texts, schedules, services, events, settings, mentions and the offline classification table are byte-identical, except:
  - `gtd_list_projects` and `gtd_list_areas`: each description gains the 88 bytes above;
  - the `savePersonBio` RPC output and `bioSaved`: the reason enum gains `"busy"`.

**On copies of the owner's data.** Both builds ran on fresh copies of GTD's database (taken with SQLite's backup API; integrity ok) and the vault's Areas, Projects, People and Contexts folders (547 files). The copies were first settled once on base. Each build then ran start-up and 22 minutes: one full rotation, then 11 quiet minutes.

- Held notes by reason: none on either build, at start-up and after the rotation. No listing reasons and nothing gone.
- 156 Projects and 477 Action rows on both. No writes; the vault unchanged.
- Tables identical, except `gtd_thread_links.refreshed_at` times. Lists, actions and the in-step answer identical. Logs identical.
- Minute run times (ms), all 22:
  - base: 359 240 260 236 254 242 204 283 339 346 248 243 237 248 236 231 223 190 254 328 343 249;
  - final: 333 242 272 231 231 232 191 287 390 347 306 379 227 242 226 227 220 187 247 318 335 264.

**Inbox Zero's tests**, identical before and after: 6 scenarios, 37 steps, 72 tests, all passing. Inbox Zero does not read GTD's `inventoryRevision`.

**Rerun on the build that goes live** (`c10a5cb3`), at the owner's agent's request, because the fixes change what GTD lists from his data:

- The trial on the same copies matched `d45d9b7c` and base. No hold of any reason, nothing gone, no writes, and the vault unchanged. The lists, actions and in-step answer were identical, and so were the logs. The tables matched apart from `gtd_thread_links` times. Minute run times (ms): 330 233 287 247 267 227 190 247 332 362 245 238 218 231 214 224 217 190 249 316 329 273.
- The surfaces were byte-identical to `d45d9b7c`.
- Inbox Zero's tests gave the same results as before.

**Notes in the copies Obsidian cannot read.** Of the 484 notes in the copies of the four folders, 6 have properties the stand-in reads as unreadable: 2 under Areas, three folders deep, and 4 under Projects, four folders deep. None is at a path GTD has recorded for a Project, Area or person, so none is an owner note. The build keeps their paths in its in-memory copy, and they bind nothing and give no words: the trial shows no hold of any reason. Whether the real Obsidian plugin also lists them as malformed is by reading, from the stand-in's agreement with it, not by a run of the real plugin on these notes.

**Non-test GTD source** is 18,352 lines, against 18,217 at base (+135). That counts `.ts`, `.tsx`, `.css`, `.mjs` and `.js` under `plugins/gtd`, outside `test/`, `features/`, `docs/` and `skills/`.

| | Added | Removed |
|---|---|---|
| New behaviour: the rule and words, the four stores, the catalog revision, in-step, the busy reason and words, the two descriptions | 139 | 32 |
| Wiring: compose, sync, the listings and inventory callbacks | 45 | 26 |
| Other: the schemas exported for the agreement check | 25 | 16 |

**Rendered review**, in BB's own app with GTD's rendered review script, under the usual gates (no other rendered run, memory pressure low, one scratch job at a time):

- **Base, person page** (`be0bf374`, both widths, passed). A bio save answered `busy` shows "Could not save the bio. Check the People note in Obsidian, then try again." Nothing is saved, and the saved bio stays.
- **Base, out-of-step page** (`be0bf374`, 1280 only, stopped). It passed the existing states (agree, holds, long list, note edits, replaced) and stopped at the new state with three unreadable notes. The rendered page does not ask GTD: the script answers from a fixture, which gives each hold the code `properties_unreadable` and the build's own words for it. Base has no words for that code, so all three show its fallback, "Obsidian does not show this yet. GTD tries again shortly.", and the check, which expects exactly one match of each wording, found three. The failure screenshot is kept. This is not a state base reaches, since base never records that code; what base shows for these notes is proven by the scenarios that fail on base, above. The 390 width did not run on base for this page. The check is committed as it ran on the final builds.
- **First final run** (`fddd8daf`, both modes, both widths, passed). This was the code before the review's fixes.
- **Second final run** (`c10a5cb3`, both modes, both widths, passed), after all fixes and the reviewer's re-read:
  - the out-of-step page lists "Not shown in Obsidian (3)": Garden (Area) and Fix the gate (Project) with the Project and Area words, and Avery Chen (person) with the People words, each once, with no other wording beside them;
  - the Project page for a note Obsidian cannot read gives the project words under Actions;
  - a bio save answered `busy` shows "Obsidian is busy, so the bio was not saved. Draft it again in a moment." The saved bio stays.
  
  The busy step answers GTD's own `savePersonBio` call itself, so it proves only the page's words. That GTD turns Obsidian's `busy` into `not_saved`, without a retry or a second send, is proven by `test/people-doors.test.ts`.

## Review

One independent review read the diff `be0bf374..fddd8daf`, read-only. It found nothing that changes what GTD holds, takes in or writes. GTD's reply checks are imported, not copied, and `busy` is not reported as saved, retried or sent twice. It found eight things. The owner's agent decided each; six were fixed and two recorded:

1. **The words were untrue for a People note**, which GTD does not leave alone. Fixed: People words of their own, above.
2. **A Project kept in a folder of its own never got the new words.** Fixed: the unreadable paths come from the whole listing, matched only by recorded path, above.
3. **An open Projects or Areas page kept the old words** when only the copy changed. Fixed: `inventoryRevision`, above.
4. **The words lag after a note is deleted or moved.** Recorded in [the cost](#one-rule-everywhere-a-reason-is-shown).
5. **The view said "sync conflict" where the lists said `properties_unreadable`** for a conflict copy found beside a note. Fixed: the conflict copy rule, above.
6. **Other holds wait unseen behind an unreadable note.** Kept as one hold; recorded in [What the owner could meet](#what-the-owner-could-meet), with a test that the other hold comes back.
7. **The agreement test varied less than its name said**, and excused any refusal of a named field. Fixed: exact refusals, and the test says what it varies.
8. **The rendered busy step answers GTD's own call.** Recorded under the rendered review, above.

The same reviewer re-read the fixes (`fddd8daf..490288bd`) and found each right. It found one new problem: a conflict copy found or gone did not refresh an open page. That was fixed in `978374fc`. A third read found a gap in that fix after a restart, which was fixed in `c10a5cb3`, and a fourth read found `c10a5cb3` right. It also found the older problem in the conflict check, recorded under [Found and left](#found-and-left).

## Go-live

GTD was reloaded once, on 2026-12-12 at 10:16:22 UTC, from the source at `c10a5cb3`.

**Before.** All of these were taken before the reload:

- a consistent copy of GTD's database (SQLite's backup API; integrity ok);
- checksums of the vault's Areas, Projects, People and Contexts folders (547 files);
- `bb gtd catalog status`, `bb gtd catalog check` (156 Projects, no problems) and the in-step read: in step, nothing held, nothing gone, no owner with unwritten changes, nothing overdue.

GTD had been quiet for 15 minutes: no change in its journals, requests or lists. An Inbox Zero session was open with plans waiting for the owner, and none was approved or running, then or since.

**The running build** is the newest `server.cjs` under BB's plugin runtime folder. The reload wrote it at 10:16:23 UTC, and it holds `properties_unreadable`, a name only the new source has. The bundle before it did not.

**After**, read over 20 minutes, which covers one full rotation of the TODO audit:

- no Action, Project, Area or person changed. GTD's tables for them, its journals and its requests are identical to the copy taken before;
- no vault file changed, and none is newer than the reload;
- every job has run since the reload, and none is overdue;
- the in-step read is in step, with nothing held, nothing gone and nothing waiting, and no note shown as unreadable;
- `bb gtd catalog check`: 156 Projects, no problems;
- the log has the same three start-up lines as earlier reloads, and no warnings;
- a fresh agent session sees the same 48 GTD tools;
- no Inbox Zero request reached GTD while it was stopping;
- the first `inventoryRevision` after the reload was `<uuid>:3702000`: the recorded part ×1000, and no change yet in the copy. It was still that 20 minutes later, so no complete listing since the reload has marked any note unreadable.

The six notes the trial counted sit deeper than the listings read properties, by reading. That would account for none being marked, but it is not confirmed by a run.

**Minute runs.** The minute runs started 1.26 s after each minute, in all 16 minutes before the reload and all 21 after. None was skipped, and none started more than 3 s late. The start-up run came 2 s after the reload. Times of each minute's run (ms):

- before: 1762 2102 4708 1921 1605 1742 1571 1631 4176 1289 1902 2097 2255 1697 4009 2522;
- after: 6407 1630 1756 1732 1771 4250 1365 1721 2068 2200 1685 4385 1605 1747 1533 1707 1400 3975 1730 2289 2149.

The first run after the reload includes the start-up conversation read.
