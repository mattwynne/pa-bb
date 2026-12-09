# 040 — Area pages and Contexts read only GTD's own data

**Status** · Delivered and running on local-path BB. Continues [039](039-gtd-people-pages-read-gtd-copy.md) under [ADR 0011](../adrs/0011-show-gtd-from-its-own-copy.md).

## Owner decisions

1. **The Area Standard is GTD's.** GTD keeps each Area's Standard with the Area. A save is one SQLite transaction: the text, a journal entry, the request outcome and the mark for projection. It works with Obsidian unreachable. The projector writes the Standard section of the Area's note to the end state and nothing else in the note.
2. **An Obsidian edit to the section is taken in when GTD has nothing waiting to write.** It is taken in as the text plus one journal entry, and nothing is written back. This is the rule the TODO sections already follow, applied to one more section. If both sides changed, GTD's Standard stays, the note is held, and nothing is overwritten. The hold clears when the owner makes either side match the other.
3. **The owner can see a held Standard.** The Area page shows one status line under the Standard, in plain words with no category codes. `gtd_read_area_standard` returns the hold as `notUpdated {id, reason}`, and catalog status lists each held Standard by Area ID and category.
4. **Contexts stay in Obsidian.** A Context is a note directly in the Contexts folder: its name is the file name and its colour is the `color` property. GTD has no operation that changes one, so it keeps a copy, as it does for People profiles, and adds no operations.
5. **The Area picker shows a copy.** `gtd_browse_area_targets` offers notes and folders under the Areas folder from the copy the scheduled listing keeps. Filing into a nested note GTD does not know yet still records a child Area.
6. **`gtd_inspect_action_save` is removed.** Since slices 1 and 3 every Action save goes through GTD's request record, so no save path can produce the Obsidian receipt it read. The 32 legacy `action_save_evidence` rows stay in the database, unread.

## Outcome

Area pages and the Context controls open at once and work with Obsidian unreachable. Saving a Standard is instant. A Standard edited in Obsidian shows in GTD after the next version check.

## Design

- **Standards.** `gtd_area_standards` holds, per Area, the text, a revision, the text last written or read in the note (the baseline), the note version, whether a write is pending, and any hold. `standards` in [`application/areas.ts`](../../plugins/gtd/application/areas.ts) holds the import, the save, the view, the take-in rule and the refresh. Handlers in `server.ts` call it and format the result.
- **Projection.** The existing projector writes the section through Obsidian's `writeNoteSection`, against the note version, under the existing per-note hold. An Area whose note has gone keeps its Standard in GTD. The projection holds it as `note_missing` and creates nothing.
- **Take-in.** The 5-minute version check (`PROFILE_CHECK_MS`, as for People) reads a note's Standard section only when the note's version changed. If the section equals the baseline, GTD's change is still to be written. If it equals GTD's text, the two are settled. If GTD has nothing pending, the edit is taken in. Otherwise the Standard is held as `standard_edited`.
- **Holds wait for the note.** These holds are excluded from projection passes and are looked at again only when the note's version changes or the owner saves again: `standard_edited`, `standard_invalid`, `section_refused`, `section_unreadable` and `note_missing`. Each is logged once when it starts and once when it clears. Only transient failures count as failed in a pass.
- **The validator.** A draft is refused at save if Obsidian's writer would refuse it or read it back differently. The same check applies to an Obsidian edit before it is taken in; a refused edit is held as `standard_invalid` and never taken in. Refused drafts include:
  - a heading at any level named Standard, TODO or Relationships;
  - a heading at level 1 or 2;
  - a setext heading;
  - an unclosed fence;
  - an HTML block or comment;
  - a `%%` comment.
- **The parser port.** [`core/standard-section.ts`](../../plugins/gtd/core/standard-section.ts) ports the part of the Obsidian plugin's heading parser the writer uses: masking of comments, HTML and code, top-level headings, and the writer's limits. GTD's suite does not install the Obsidian plugin's dependencies, so GTD does not import it. The two were compared on 784 pairs: 16 Area notes × 49 drafts (38 synthetic, 11 real). GTD never accepted a draft the writer refused, and no accepted draft read back differently. GTD is stricter in 51 pairs:
  - 35 are an unclosed or tilde fence, an HTML block or an HTML or `%%` comment, which the writer accepts only where nothing follows the Standard;
  - 16 are `### Relationships`.

  [`test/standard-section.test.ts`](../../plugins/gtd/test/standard-section.test.ts) keeps the 38 synthetic drafts and their verdicts as a table test.
- **Import.** The first start after this release reads every Area note's Standard exactly and writes nothing to the vault. An Area gets an empty Standard only when a complete listing shows its note is absent. If Obsidian is unreachable, the listing is incomplete or the read fails, the import waits and names the category. While it waits, the Standard section shows the earlier slices' waiting message (stage `standards`) with Retry. Child Areas, whose nested notes had no Standard section, now have an empty Standard that can be edited; before, their pages said the standard could not be read. An Area added later is read at the next pass, and until then its page says GTD has not read the note yet.
- **Listing copies.** [`application/listings.ts`](../../plugins/gtd/application/listings.ts) keeps the Contexts (names and colours) and the Areas-folder targets from the listing the scheduled pass already runs. Each copy is replaced only by a complete listing. A copy is used only if its vault and folder match the current settings. Otherwise the Context controls say "Could not load contexts", and the picker refuses until the next complete listing, about a minute.

## Not in this slice

- Correspondence and Area mail.
- Any new operation on Contexts, or any change to how pages look, beyond the waiting message and the hold line.
- A per-note change signal in the Obsidian listing.
- Harnesses, fences or rehearsal modes.

## Known gaps

- The Contexts and Area picker scenarios run on SQLite only. The in-memory listing store was removed as unused.
- GTD's Standard validator is a port of Obsidian's heading parser, compared on 784 pairs. A later change could share one parser.
- A held Standard has no control to take Obsidian's version. The owner edits one side to match the other.
- Whole-note limits (a note near 64 KB or 20,000 parsed nodes) can still make the writer refuse a draft GTD accepts. The Standard is held as `section_refused`, shown on the page, and nothing is written.
- An Obsidian edit to a Standard can take up to 5 minutes to show, plus the minute between passes.
- These panel reads and read tools still call the vault when shown. They belong to a later slice:
  - `readCorrespondence`;
  - `readCorrespondenceStatus`;
  - `readAreaMailStatus`;
  - `inspectReviewCorrespondence`;
  - `gtd_list_correspondence`;
  - `gtd_open_correspondence`.

## Size

Non-test GTD source was 12,559 lines before this slice and 13,114 after (+555).

- **Standards, about +470:**
  - the application module's import, save, take-in, holds and refresh (+207);
  - the parser port (+103);
  - handlers, the import retry and the version check in `server.ts` (+111);
  - the projector (+63);
  - SQLite (+36);
  - the hold line in the panel (+15);
  - the contract and the app (+10).
- **Listing copies:** +102.
- **Removed:** the action save inspection (−82), the Area-targets and Contexts completeness flags, and dead parameters (−15).

## Acceptance

[`features/standards.feature`](../../plugins/gtd/features/standards.feature) covers:

- saving offline;
- repeats and the journal;
- projection that leaves the rest of the note alone;
- take-in;
- holds and the hold line;
- a refused Obsidian edit;
- the import, including each side of the absent-note rule.

It runs against the in-memory and SQLite stores, with its `@vault` and `@installation` rules on SQLite through the real plugin.

[`features/contexts.feature`](../../plugins/gtd/features/contexts.feature) covers the Contexts, the picker and a new child Area offline. Unit tests cover the validator table and the panel.

## Rendered review

These modes were reviewed with synthetic data before and after, at 1280 and 390 px, with the keyboard:

- **area-standard:** the hold line for `standard_edited` and `note_missing`, found by its status role, plus the waiting, invalid-section and changed messages;
- **area-actions;**
- **section-filters;**
- **action-contexts:** the Context controls and the "Could not load contexts" state.

The action-contexts mode no longer needs Obsidian Desktop, which cannot start in the disposable environment. It was run after the change only.

## Done

The update is running in the owner's existing BB installation. Before the reload:

- the GTD database was backed up;
- the vault's Areas, Projects, People and Contexts folders (542 files) were checksummed;
- the Area pages, Context controls and Area picker were captured twice, as counts and states.

A trial of the final build on fresh copies imported every Standard without waiting and wrote nothing. Its 16 Area notes (11 Standards, plus 5 child Areas whose notes have no Standard section) all equal an exact read of the note. Showing every Area, the Contexts and the picker made no vault call.

After the reload, the import ran once at startup over 16 notes and took in 11 Standards. The only change across the 17 Area pages was the intended one: the five child Area pages now show an empty Standard that can be edited, where before they said the standard could not be read. Everything else matched the captures:

- the 11 Standards (by private hash);
- the folder-only Area;
- every Area's Actions, Relationships and Area mail;
- the 11 Contexts and their colours (the colour map is now in name order);
- the picker's 48 notes and 17 folders.

Catalog status shows Standards imported, 11 Contexts and 65 picker entries copied, nothing awaiting Obsidian, nothing held and no warnings. Reading a Standard or the Contexts through the CLI takes as long as a bare CLI call, about 280 ms, and Obsidian logged nothing while they were read. The first 5-minute version check read 16 notes in 390 ms and took in nothing. The vault was unchanged by checksum after the scheduled passes and two version checks.
