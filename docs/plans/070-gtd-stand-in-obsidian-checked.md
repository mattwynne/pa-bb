# 070 — GTD: the stand-in Obsidian is checked against the real Obsidian plugin

**Status** · Delivered 2026-12-12 (Vancouver time). Tests and the stand-in only: no code that runs in the owner's BB changed, and there is no go-live.

Every proof of how the owner's edits reach GTD, and how GTD's changes reach his notes, runs against one stand-in for the Obsidian plugin: `features/support/obsidian-stand-in.ts`. The scenarios use it, and so do the rendered reviews, through `test/obsidian-stand-in-plugin.ts`. Until this slice nothing checked it against the real plugin ([049](049-inbox-zero-correspondence-rehearsal.md#not-covered)).

## What is checked

`test/obsidian-agreement.test.ts`, part of `npm test`, runs 149 cases against both sides and compares them. Each case writes synthetic notes into a temporary folder, makes GTD's calls in order, and compares two things: each answer as GTD reads it, and the folder afterwards. An answer is compared only in the fields GTD reads. A refusal is compared by its code and by how GTD's own classifiers in `adapters/obsidian.ts` sort it: declined, conflict, or unknown method. A difference fails the test, unless `test/obsidian-agreement/pins.json` pins it with both answers and its reason. A pinned difference that changes also fails.

It covers all 18 calls GTD makes to Obsidian: `noteEvidence` (89 cases), `writeNoteSection` (24), `writeProperties` (19), `readNoteSection` (16), `readPerson` (11), `readSectionTask` (11), `noteSaveReceipt` (7), `savePersonAvatar` (7), `createFolder` (5), `movePath` (5), `createNote` (4), `savePersonBio` (4), `gtdOwnershipScope` (3), `replayLocalMutation` (3), `vaultInventory` (2), `gtdOwnershipEvidence`, `inventoryRevision` and `vaultLocations` (1 each). Of the 149 cases, 134 agree, 6 are pinned differences, and 9 are not compared (see [What remains unchecked](#what-remains-unchecked)). The file runs in about 5 s.

### Each rule the stand-in reimplements, and the cases that fail if it drifts

| Rule | Cases |
|---|---|
| Line endings (CRLF kept on read and write; none of the owner's notes has CRLF today) | `todo-windows-line-endings`, `task-windows-line-endings`, `write-todo-windows-line-endings`, `write-section-windows-line-endings`, `properties-windows-line-endings` |
| Heading depth and case (a section starts at a top-level heading of any depth, matched ignoring case and spacing) | `todo-level-three`, `todo-level-one`, `todo-heading-case-and-space`, `todo-duplicate-heading`, `todo-setext-heading` |
| Fences, lists and quotes (a heading inside one is not a section) | `todo-heading-in-code-fence`, `todo-fence-inside-section`, `todo-unclosed-fence-no-heading`, `todo-heading-in-list`, `todo-heading-in-quote`, `task-in-code-fence` |
| Section ends (at the next top-level heading of any depth, or the note's end) | `todo-ends-at-next-heading`, `todo-ends-at-level-one`, `todo-heading-at-end`, `todo-no-final-newline`, `todo-blank-section` |
| Layout of a new section (before TODO, or after it with no blank line; no final newline) | `write-section-before-todo`, `write-section-append-after-todo-at-end`, `write-section-after-todo-mid-note`, `write-section-no-final-newline`, `write-todo-no-heading`, `write-todo-no-heading-no-final-newline` |
| Drafts containing headings or fences (refused as `invalid_section`) | `write-todo-draft-with-heading`, `write-todo-draft-lower-heading`, `write-section-draft-with-todo`, `write-section-draft-with-fence` |
| Malformed properties (the note is refused, not guessed at) | `evidence-malformed-properties`, `properties-malformed`, `properties-form-malformed-flow`, `properties-form-malformed-quote`, `properties-form-duplicate-key`, `properties-form-bare-link`, `properties-form-bare-links-list`, `properties-form-flow-map`, `properties-form-nested-map`, `properties-form-bad-date`, `properties-form-tags-not-list`, `properties-form-unclosed-frontmatter` |
| Property forms the owner's notes hold | `properties-form-quoted`, `-plain`, `-block-list`, `-inline-list`, `-empty`, `-empty-list-item`, `-numbers-booleans`, `-dates`, `-bad-defer-date`, `-comments`, `-hash-in-quotes`, `-comment-between-items`, `-nested-colon` |
| Property writes (value replaced in place; lists; comments; a value below its key) | `properties-two`, `properties-none-before`, `properties-set-and-remove`, `properties-over-block-list`, `properties-remove-block-list`, `properties-set-list`, `properties-with-comment`, `properties-over-list-with-comments`, `properties-over-indented-list-with-comments`, `properties-over-hash-in-quotes`, `properties-value-below-key`, `properties-bare-link`, `properties-stale`, `properties-missing-note` |
| Tasks (first open task, markers, numbered and nested lists) | `task-first-open`, `task-markers`, `task-numbered`, `task-nested`, `task-empty-text`, `task-no-section` |
| Sync conflicts, in both shapes | `conflict-copy-beside-note`, `conflict-note-moved-aside`, `conflict-create-at-moved-aside-name`, `conflict-write-beside-copy`, `conflict-properties-beside-copy`, `conflict-section-beside-copy`, `conflict-moved-aside-writes` |
| Names (decomposed Unicode, a colon in a folder) | `evidence-decomposed-name`, `evidence-colon-area-folder` |
| Person notes (only under People; managed avatar block; bio; image types) | `person-read`, `person-read-outside-people`, `person-save-avatar`, `person-save-avatar-then-bio`, `person-legacy-bio`, `person-save-avatar-jpeg`, `-jpeg-truncated`, `-gif`, `-webp`, `-not-an-image` |

## How the real side runs

The real plugin's own `server.ts` runs, imported through `test/obsidian-agreement/real-plugin.mjs`, so GTD's typecheck does not check Obsidian's source. It runs in the plugin SDK's fake host, with a real SQLite file for its storage, over a temporary vault folder. GTD's calls enter through the plugin's RPC contract with GTD as the caller. The stand-in runs over the same kind of folder through `standInFolder`, the code the rendered reviews serve.

The real side is not faked anywhere in Obsidian's code, but three things around it are:

- **iCloud** is a small synthetic answerer. It reports one ready mirror with direct local access at the temporary folder, grants that folder, admits every write check, and has no older receipts.
- **Obsidian Desktop** is not configured, so the plugin neither downloads nor starts one.
- **The network** is blocked for the whole file, and the check fails if anything tries it.

The check needs the Obsidian plugin's dependencies installed. Without them it fails with one sentence that says so; it never skips silently. `test/host.test.ts` allows exactly one import from outside GTD's package, `real-plugin.mjs`, and its comment says why.

## Every difference found, and what was done

**Corrected in the stand-in** (each now agrees):

1. **Refusals.** The stand-in answered a refused read with plain errors or values. It now refuses with the real plugin's code and words: the default refusal, "keep one matching heading" for a duplicate heading, and the sync conflict's own message.
2. **A note moved aside by a sync conflict** is refused as a conflict, not answered as missing. A section write at it is `not_saved`.
3. **A note with a conflict copy beside it** is a second shape the stand-in now holds. The note is listed, plain reads answer, a checked read is refused as a conflict, and a section or property write is refused as `changed`. The stand-in decides the shape from the files, as the real plugin does: the note present means a copy beside it; the note absent means moved aside. The parent asked for a separate setting; deriving the shape was chosen because two existing steps already keep the note in place when they declare a conflict.
4. **Properties.** The stand-in now reads frontmatter as the plugin does: YAML core, strict, with its validation. A bare unquoted `[[link]]` is a flow sequence, so the plugin refuses the note. Writes replace the value in place, and a value the plugin writes on the line below its key is read back. Any form the stand-in does not model throws `StandInLimit` (below).
5. **Sections.** Top-level headings only, outside fences, lists and quotes, with the plugin's section ends and new-section layout. Drafts containing headings are refused as `invalid_section`.
6. **Cheap ones:**
   - a note in a missing folder is refused;
   - a folder over a note is refused;
   - names are matched in composed Unicode form;
   - a person note outside People is refused;
   - the avatar is written as the plugin's managed block, with real file extensions;
   - images are checked by their real signatures;
   - the ownership scope needs `.obsidian` at a nested vault root;
   - a property write at a missing note is refused as its read is;
   - the unused `vaultDirectoryEvidence` was removed.

Correcting 4 made 26 scenarios fail. Their steps typed an Area into the note unquoted, a form the real plugin refuses. The steps now write it as Obsidian's Properties panel does: quoted, or as an inline list. One new scenario pins the unquoted form (below). The People tests' fake images and private photo layout were replaced with real ones. One nested-vault test fixture gained `.obsidian`.

**Pinned as known**, each with both answers in `pins.json`:

- **Four note forms the stand-in does not model:** a value continued over several lines, a block scalar, a YAML anchor, and `%%` comments or HTML in a note whose sections are read. The stand-in throws `StandInLimit`, which fails the scenario or test outright; it never reaches GTD as a refusal. The real plugin's answer is kept beside each, for whoever extends the stand-in. Five cases pin these four forms.
- **A replay of a change Obsidian has already saved.** The stand-in answers `not_saved`/`changed`; the real plugin refuses it as declined. GTD replays only after `noteSaveReceipt` answers that the change is absent (todo delivery's settle step), so it never sends this.

**Left open:** none in the compared calls.

### New scenarios, pinning what GTD does today with the real answers

- **An Area typed as a bare link in the note's source holds the note until it is corrected** (`note-edits.feature`). Obsidian's plugin refuses the note, and GTD takes nothing in from it. The Project stays filed where it was, and the note is listed as held. Once the link is quoted, the next look files the Project.
- **A note with a sync conflict copy beside it is not written onto, is held for the conflict, and is taken in again once the copy is gone** (`in-step.feature`).

## What the owner could meet

Plan [058](058-gtd-note-area-and-defer-date-taken-in.md)'s Area-typed-into-a-note behaviour holds for the form the Properties panel writes. A bare unquoted link typed into the note's source makes the whole note unreadable to Obsidian's plugin, and GTD holds it. While held, GTD's out-of-step view gives the words for a note whose ID or place does not match. It does not name the Area. Whether to support the bare form is the owner's decision; nothing was built for it.

**2026-12-12:** since [071](071-gtd-true-words-when-obsidian-cannot-read-a-note.md), the out-of-step view and every other place that gives a reason for such a note say that Obsidian cannot read the properties at the top of the note, and that he should correct them in Obsidian.

With a conflict copy beside a note, GTD asks Obsidian about the note each minute while its change waits: about ten reads in five minutes in the scenario. That is reads only, and it ends when the copy is gone.

**Candidate:** for a note moved aside by a conflict, GTD's checked reads get the code `conflict` and are held as a conflict. Its unchecked reads do not: the minute's version read, the note read in `adapters/obsidian.ts`, `readNoteSection`, `readSectionTask` and a property write get the plugin's sync-conflict message, which GTD's conflict test does not recognise, so GTD reads them as declined. The note is held, not lost, by a different route. The clean fix is for the Obsidian plugin to answer with a conflict code, which is outside this slice.

## What remains unchecked

- **Four calls the real plugin answers through Obsidian Desktop:** `vaultInventory`, `inventoryRevision`, `movePath`, and `writeProperties` with exactly one property. Nine cases. Comparing them needs a real Obsidian Desktop. This slice does not launch one. The run prints a "not compared" line, and the stand-in's answers to these cases are pinned. Any future change to these four calls, on either side, should run the comparison once it exists. The design for that run, point by point as agreed at checkpoint 2:
  1. **Its own profile.** The plugin's Desktop launcher makes a fresh temporary folder and starts Desktop with its user data, home, temp and XDG folders all inside it. It writes a fresh `obsidian.json` and removes the folder on close.
  2. **The CLI reaches only that instance.** The Obsidian CLI only opens a socket under its environment's runtime folder, which the plugin points inside the temporary folder. It cannot start or find another instance. Electron's single-instance lock lives in the user-data folder, which also differs. Before any call, the plugin's ready probe checks that the instance's only vault is the temporary one. The plugin's native test (`desktop-links.test.ts`) runs the same path.
  3. **The temporary vault is its only vault:** `obsidian.json` names only it, and the probe checks it.
  4. **No network. Open:** with named binaries the plugin does not turn off Desktop's updates, and an in-process fetch block does not reach Electron. A user and network namespace (`unshare -Un`) blocks the network and leaves the CLI's socket working, but the scratch-job wrapper refuses to make one. The run therefore needs either to run outside the wrapper inside that namespace, or to run in the wrapper with Desktop's network open. Neither is decided; that is the open decision, and it is with the owner.
  5. **Gates:** no rendered review running, memory pressure under the usual limits, one scratch job at a time.
  6. **Nothing left running:** the plugin's close sends SIGTERM, then SIGKILL to the process group, and removes the folder. The run then checks that no process from it is left.
  7. **The live instance untouched:** the live Obsidian process's ID and start time, and the newest file time in the live mirror, are the same before and after.

  The differences visible by reading are listed below as unconfirmed.
- **iCloud's own behaviour.** The synthetic answerer is not what is checked; it is as small as the Obsidian plugin's own tests have it. GTD's results depend on four of its answers:
  - a ready mirror with direct local access, which puts the plugin in the mode where it reads and writes the folder itself;
  - the folder grant, which lets it open the folder;
  - every write check admitted, which is why saves answer `saved_locally_pending_sync`;
  - no older receipts, so `noteSaveReceipt` knows only this run's writes.
  A paused mirror, a refused write check, a cloud conflict found later, or a receipt from before a restart are not compared. GTD's handling of those rests on the stand-in alone.
- **Obsidian's guarded and read-only modes.** Only the direct-access mode runs.
- **BB's real RPC bridge.** Both sides run in the SDK's fake host; how BB itself carries a refusal is not checked.
- **GTD's own reply checks.** The comparison keeps the fields GTD reads. It does not run GTD's strict reply schemas, which live in GTD source this slice does not change, so an extra field or an out-of-range value on both sides would pass. One such mismatch exists today, by reading: Obsidian's `savePersonBio` contract allows the reason `busy`, which GTD's bio-save reply check does not. No case produces it.
  **2026-12-12:** checked since [071](071-gtd-true-words-when-obsidian-cannot-read-a-note.md). Every answer on both sides goes through GTD's own checks, and a contract-driven test tries each other answer the contract allows. GTD now accepts `busy`.
- **The rendered reviews' stand-in plugin**, which only adds a folder load and save around the same answers; the agreement check calls that same code.

### Unconfirmed differences in the four Desktop calls, by reading

Each item comes from reading Obsidian's Desktop code (`plugins/obsidian/adapters/desktop-inventory-watch.ts`, `desktop-links.ts`, `icloud.ts` and `filesystem-vault.ts`); none is confirmed by a run. The change counter and the move matter most, because the owner's edits depend on them.

**The change counter (`inventoryRevision`).** GTD reads only whether it answered, and whether the value moved.

- **It answers nothing for a moment after each change.** The real counter answers null while Obsidian's metadata cache is not clean, and for 150 ms after any change. The stand-in only answers null when a step tells it to. A null makes GTD look at every note, and enough of them log "unavailable". Met by: "An action ticked in a Project's note is Done in GTD at the second look after it…", "An action ticked in an Area's note…", "An action added under TODO is a new Action at the second look after it" and "With the folder counter unavailable, GTD checks every note each minute…" (`todo-arrival.feature`).
- **What counts as a change.** The real counter adds one for each event Obsidian reports: a note or folder created, deleted or renamed in the scope, or a note's metadata changed. It cannot see changes made while it was not watching. The stand-in compares a digest of the notes when asked, so a change undone before the next look does not count. GTD compares only for equality, so this matters only when the two disagree about whether anything changed.
- **A different scope.** The real counter restarts under a new random epoch when the folders asked about change. The stand-in keeps one epoch and starts each scope at 1, so after GTD's folders change it could repeat GTD's last value. No scenario changes the folders.
- **A one-property write** makes the real counter answer null for at least 150 ms; the stand-in's moves at once.

**The move (`movePath`).** GTD reads only the outcome; anything except `moved_locally_pending_sync` holds the note as `move_refused` or `uncertain`.

- **Links in other notes.** The real move is Obsidian's own rename, which updates links in other notes, so their versions change. The stand-in moves only the note. Met by: "Renaming an Area renames its note and companion folder, and its Projects link to the new name" and "A child Area follows its parent's companion folder" (`projection.feature`), and "Renaming an Area keeps its identity" (`areas.feature`).
- **Obsidian's "update links" setting off:** the real move answers `not_moved`. The stand-in does not model it.
- **`uncertain` and thrown errors.** The real move can answer `uncertain` after Desktop was sent the move, when its after-move checks fail, or when the connection changed. It refuses outright when Desktop is not set up, unavailable or busy. The stand-in does neither for a note that exists.
- **An occupied destination.** The real move checks any file or folder on disk and in Obsidian's index. The stand-in checks only its notes, or for a folder only its folder list. The real move also refuses a folder moved into itself.
- **Folder moves** in the stand-in leave attachments behind.
- **Case-only renames** ("Changing only letter case renames the note", `projection.feature`): the stand-in allows them. Whether the real move does depends on the file system and Obsidian's checks; not determined.
- **Receipts and repeated IDs.** The real move keeps a receipt and refuses a repeated operation ID. GTD does not read move receipts and always uses fresh IDs.

**The inventory (`vaultInventory`).**

- **Property depth.** The real inventory gives properties only for notes within the depth GTD asks for (`metadataDepth`); deeper notes come back with none. The stand-in gives them for every note. A note inside a Project's or Area's companion folder may therefore have properties in the stand-in but none in the real plugin. Met by: the two companion-folder scenarios in `projection.feature` named above.
- **`malformed`** is checked by the real inventory only for notes in the property scope, and only when fields are asked for. The stand-in marks any note whose header is invalid.
- **Folders.** The real inventory lists every folder Obsidian has loaded, including parents (and, by inference, no hidden folders). The stand-in lists its own folder list, which can hold `.obsidian`.
- **Incomplete answers.** The real inventory reports itself incomplete when the folder and Obsidian's index differ, when the set changed during the read, when a note could not be read, or past 10,000 entries. GTD then holds `inventory`. The stand-in is incomplete only when a step sets it, and with no folders it gives its flag where the real one answers complete.
- **The vault root and source name** are filtered and taken from the catalog by the real inventory, and fixed in the stand-in. This matters only with a vault root that is not the vault's top folder.

**A one-property write (`writeProperties`).** Through Desktop, a failure answers `uncertain`, not `not_saved`: Desktop unreachable, a failure after the write was sent, a version mismatch once written, or a command over 100,000 bytes. The stand-in answers only `not_saved` or saved. GTD treats `uncertain` differently from `not_saved`. Met by: "A note edited after GTD's change, which GTD could not yet write, stands in GTD and in the note" and "A change GTD had not yet written when it started taking in note edits is still written" (`note-edits.feature`); "Dragging "Book summer camp" from Deferred to Active…" and "…to Someday…" (`note-moves.feature`); "A People note GTD has not seen becomes a Person when it is first given a role" (`people.feature`).

**Not determined by reading:** whether Obsidian's rename creates a missing destination folder; whether it rewrites links in properties or inside the moved note; how Obsidian's own reading of properties compares with the plugin's; whether an idle Desktop session closes, which would restart the counter; how quickly Obsidian notices a write made straight to disk.

One difference this read found was this slice's own: the corrected stand-in refused a move at a note moved aside by a conflict, where the plugin's code answers `not_moved`. The stand-in answers `not_moved` again, as it did before.

## Found and left

- `adapters/guarded-writes.ts` still names `vaultDirectoryEvidence` in its list of read methods. GTD no longer calls it, and the stand-in no longer answers it. Left: it is GTD source outside this slice.
- The out-of-step words for a note held for a bare-link Area (above). **2026-12-12:** corrected in [071](071-gtd-true-words-when-obsidian-cannot-read-a-note.md).
- Obsidian's `savePersonBio` may answer the reason `busy`, which GTD's bio-save reply check rejects (above). It predates this slice. **2026-12-12:** accepted in [071](071-gtd-true-words-when-obsidian-cannot-read-a-note.md).
- In GTD's node tests, a form the stand-in does not model fails the run, not the test: the run's exit code is set and the form is logged, while that test can show as passed. Scenarios fail on it directly. **2026-12-12:** since [071](071-gtd-true-words-when-obsidian-cannot-read-a-note.md), it fails the node test that met it.

## Also fixed

- **Two Mail tests depended on start-up timing.** Since GTD's every-minute delivery job was removed (8136cbec), the start's projection runs on its own turns, woken by whichever call comes next. Its line could land in a check of a test's own lines, so the test failed in some checkouts and not in others. GTD's writes were the same either way. The Mail tests now set aside a projection line that completed with nothing failed; a projection held or failed is still checked.
- **The rendered reviews' stand-in plugin** now takes the new notes module into the disposable BB, which it otherwise could not build. It now serves `replayLocalMutation` too. A review fails if GTD met a form the stand-in does not model.

## For the writer of the next story

- Write notes in scenarios as Obsidian writes them. Quote a link in a property; a bare `[[link]]` makes the note unreadable. If a scenario fails with "The stand-in Obsidian does not model …", extend `features/support/obsidian-stand-in-notes.ts` and add an agreement case for the form. Do not change the note to avoid it.
- A new call GTD makes to Obsidian needs agreement cases. An unknown call makes the stand-in throw `StandInLimit`.
- If a story relies on the change counter, a move, the inventory or a one-property write, the stand-in's answers there are unconfirmed. Read the list above first. If the story depends on one of those differences, build the Desktop run.
- A sync conflict has two shapes, and they differ: the copy beside the note, and the note moved aside. Say which one the story means.

## Review

An independent read-only review (Claude Code, Opus) checked the range against the brief's questions. It confirmed:
- the 18 calls are exactly what GTD sends;
- the real side is the plugin's own code, with nothing inside it mocked;
- the Desktop routing matches the plugin's;
- refusals are compared through GTD's own classifiers, not trivially;
- the pins' reasons hold, and no scenario was weakened;
- fixtures are synthetic, and no code that runs in the owner's BB changed.

Its findings:

1. **The stand-in refused two frontmatter forms the real plugin reads,** as ordinary refusals, not as forms it does not model: a `#` inside a quoted value or flow list, and a comment line between list items. Fixed, with five new cases, including writes over them.
2. **This plan overstated the moved-aside conflict candidate.** Checked reads do get a conflict. Narrowed to the unchecked reads.
3. **The comparison does not run GTD's strict reply schemas.** Not done: the schemas are private to GTD source this slice does not change, and copying them would be a copied constant. Recorded under unchecked, with the one mismatch found by reading (`busy`).
4. **A stand-in limit did not fail a scenario whose world keeps its installation under another name.** Fixed with one record that all installations share. Node tests still fail the run rather than the test; recorded under found and left.

The re-read of those fixes found nothing new. A later change, setting aside the Mail tests' projection lines, was re-read twice. The first re-read found that the filter also hid a projection held or failed. It now sets aside only a projection that completed with nothing failed.

## Proof

Measured in disposable clones of the base and the final commit, in scratch jobs:

| | Base | Final |
|---|---|---|
| `npm test` | 373 pass, 34.7 s | 522 pass (149 of them the agreement check), 38.6 s |
| Agreement check alone | — | 149 pass, 4.6 s |
| `npm run spec` | 469 + 72 scenarios, 115.6 s | 471 + 72 scenarios, 133.1 s |
| `npm run test:ui` | 39 pass | 39 pass |
| tsc | clean | clean |
| Built `dist/server.js` (sha256) | `992c64c6…5d641be924` | `992c64c6…5d641be924`, byte-identical |

Before the fix, two Mail tests failed in some checkouts and passed in others. Each now passes repeatedly in this worktree and in a separate checkout at another path.

**Rendered reviews.** The stand-in's answers to the rendered reviews' setup changed (the person page's photo and bio saves), so the three reviews that use the stand-in ran on both builds in a disposable BB: `person-avatar`, `flow-history` and the mention review. Both builds passed at both widths, with identical check lines and identical result files. The final build's run also shows that the stand-in plugin builds with its new notes module, and that no review met a form the stand-in does not model.

**Nothing ran against the owner's BB.** No plugin was reloaded. No vault, mirror, backup or GTD database was read or written by any check. Obsidian Desktop was not launched in this slice.
