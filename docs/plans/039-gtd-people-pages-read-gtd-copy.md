# 039 — People pages read only GTD's own copy

**Status** · Delivered and running on local-path BB. Continues [038](038-gtd-people-saved-in-gtd.md). Records the standing rule in [ADR 0011](../adrs/0011-show-gtd-from-its-own-copy.md).

## Owner decisions

1. **Everything GTD shows comes from its own copy.** A copy is not ownership. A person's name, organisation, bio and photo still belong to the People source: the note today, a CRM plugin later. GTD keeps a copy of each, with the version of the note it was copied from and when.
2. **Showing People reads SQLite only.** This covers the People directory, the person page, its photo, people pills, link resolution and the `gtd_read_person` and `gtd_list_people` tools. They show the same with Obsidian offline.
3. **One refresh mode.** The People listing runs every minute, as slice 4 runs it. It finds new notes, follows renames, picks up `contact_id` changes and notices notes that have gone. Every 5 minutes (`PROFILE_CHECK_MS`, a named constant, not a setting), GTD checks each followed note's version, 8 at a time, and reads the whole profile only for notes whose version changed. It does not use Obsidian Desktop's inventory revision, which only works through Desktop.
4. **A save updates the copy at once.** A GTD bio or photo save that the source confirms updates that person's copy in the same step. A command that finds the note changed does the same.
5. **A person whose note has gone is still listed** from their copy, marked `note_missing`, matching the person page and relationship rows.
6. **The contact reference follows the note.** It is added, changed or removed as the note's `contact_id` is.
7. **The first fill is exact or waits.** It runs once at startup, after the People import, and writes nothing to the vault. A note GTD cannot read makes it wait and names the category (`note_unreadable`). A photo GTD cannot open is copied as "photo unavailable" and does not hold the fill.
8. **The photo is a BLOB** in `gtd_person_profiles`, capped at the existing photo limit, and is never selected by directory or pill queries.

## Outcome

After a normal GTD update and reload, the owner sees the same People directory, person pages and people pills as before. They now come from GTD's copy, so they look the same with Obsidian offline. A bio or photo saved through GTD shows at once. An edit made in Obsidian shows within about 5 minutes.

## Design

- **Profile copy.** `gtd_person_profiles` holds one row per Person: the note path and version copied, when, name, organisation, bio, photo (path, source page, MIME type and bytes) and whether the photo was unavailable. `gtd_person_profiles_catalog` records that the first fill completed. The tables sit beside slice 4's People tables in the same store; there is no second store or scheduler.
- **Ports.** `PeopleSource` gains `noteVersion` (the note's text hash) and `readProfile`. The Obsidian adapter implements both through the Obsidian plugin's existing `noteEvidence` and `readPerson` methods. `PeopleStore` gains the profile, contact and problem operations, with SQLite and in-memory adapters.
- **Application.** `peopleProfiles` in [`application/people.ts`](../../plugins/gtd/application/people.ts) holds the fill, the refresh, what a page shows, and the save and command updates. Handlers in `server.ts` call it and format its result.
- **Fill.** It needs a complete People listing and reads every followed person. Everything is written in one transaction that also records the fill. Before the fill, People reads answer with the same `waiting` shape the earlier imports use, at stage `profiles`; the panel names it and offers Retry.
- **Refresh.** It runs in the existing scheduled pass. A person with no copy, or whose note path differs from the one copied, is read at once, so a rename shows the new name. Otherwise the version check decides. A refresh over unchanged notes reads no profile and changes nothing. Obsidian being unreachable changes nothing. The version check also re-reads a copy whose photo could not be opened, since the note's text does not show when the photo opens again. A note whose version cannot be checked on its own (Obsidian refuses evidence for frontmatter it cannot parse exactly, though it reads the profile) is read whole instead.
- **Copies never go backwards.** A copy records the path it was read from. A background read writes only if the copy is still the version it started from, so a read that was in flight when a GTD save finished does not put the old bio or photo back.
- **Missing notes.** A complete listing without a person's note marks them `note_missing`, unless two listed notes still declare their ID (`duplicate_note`). Their copy is kept and shown; the directory row, the person page and the read tools carry `noteMissing`, and the page says the note is missing instead of offering to open it in Obsidian. A note that comes back clears the mark.
- **A vault inside a folder.** The scheduled pass compares the vault and folder the GTD setting names with the catalog's scope. Slice 4 compared the whole setting with the catalog's source alone, so with a vault inside a folder the pass never listed People. Renames, new notes and contact changes were followed only when the People directory was opened.
- **Names.** A note whose file name is stored decomposed (NFD) is found by the composed name the listing gives. The Obsidian plugin's file reader matches names in composed form; [`fixtures/gtd-people-profiles.test.mjs`](../../fixtures/gtd-people-profiles.test.mjs) covers it through the real reader.

## Not in this slice

- Moving profile ownership into GTD, or editing beyond the existing bio and photo saves.
- Organisations.
- Area Standard, correspondence, Contexts, Area targets and action save inspection. They still read Obsidian at view time (see Known gaps).
- Any change to how People pages look, apart from the waiting message.
- A per-note change signal in the Obsidian listing.
- Harnesses, fences or rehearsal modes.

## Known gaps

- An edit made in Obsidian can take up to 5 minutes to show, plus the minute between passes.
- A photo replaced under the same file name is not noticed: the note's text, and so its version, is unchanged.
- The next read-model slices will want a per-note change signal (size and modification time, or a content hash) from the Obsidian listing, so a refresh can skip unchanged notes without reading each one. Measured on the live vault of 148 People notes: one listing takes about 100 ms; one whole-profile read takes about 100 ms on the server; a sequential full pass takes about 15 s; the photos total about 0.6 MB, the largest 0.4 MB. Each 5-minute version check reads each note's text once.
- A GTD bio or photo save while Obsidian is unreachable reports `uncertain`, as before this slice. The copy is unchanged until the source confirms.
- `gtd_read_person` given the path of a People note GTD has not listed yet fails until the next listing, up to a minute.
- After a bio save whose follow-up read fails, the page keeps the old version, so the next photo save is refused once as changed. Nothing is lost.
- The first fill waits for every note. One unreadable People note holds the whole fill, and People pages wait, until it can be read.
- These panel reads and read tools still call the vault when shown. Each belongs to a later read-model slice:
  - correspondence: `readCorrespondence`, `readCorrespondenceStatus`, `readAreaMailStatus`, `inspectReviewCorrespondence`, `gtd_list_correspondence` and `gtd_open_correspondence`, each with an identity check on the Project note;
  - the Area Standard: `readAreaStandard`;
  - Contexts: `listContexts` and `gtd_list_contexts`, which have no GTD store yet;
  - Area targets: `gtd_browse_area_targets`;
  - action save inspection: `gtd_inspect_action_save`, when GTD's record shows Obsidian was called.

  The bio draft and photo search commands also read the person's note when run, by design.

## Size

Non-test GTD source was 12,255 lines before this slice and 12,557 after (+302). The growth is the profile copy: the application module's fill, refresh, save updates and the review's fixes (+145), the profile tables and store methods in the SQLite and in-memory adapters (+55), the Obsidian adapter's version and profile reads (+33), the handlers in `server.ts` (+63 net, with about 100 lines of view-time note reading replaced), and the waiting message, Retry and missing-note line in the panel (+6). The People list's always-true `complete` flag, its partial-listing message and the unused People `list()` query were removed.

## Acceptance

[`features/people.feature`](../../plugins/gtd/features/people.feature) runs against the in-memory and SQLite stores and covers:

- the first fill, and that it runs once;
- a note GTD cannot read holding the fill, and a photo GTD cannot open not holding it;
- the same pages and tools with the source unreachable;
- a change shown after the version check, re-reading only that note, and an unchanged refresh reading nothing;
- a new note, a renamed note, and a contact reference that follows the note;
- a saved bio or photo shown at once and after a restart, whether or not the note can be read straight after;
- a person whose note has gone keeping their copy, including one whose two notes declaring one ID are both deleted;
- a photo that could not be opened copied once it opens, with the note's text unchanged;
- a note whose version cannot be checked on its own read whole;
- a refresh read in flight when a bio is saved not putting the old bio back.

[`test/person.test.ts`](../../plugins/gtd/test/person.test.ts) checks that the panel and the tools mark a person whose note has gone. Two `@installation` scenarios run the plugin with Obsidian disconnected. They check that the panel and the tools agree, that a photo save offline is `uncertain` with the page unchanged, and the waiting state before the fill. [`fixtures/gtd-people-profiles.test.mjs`](../../fixtures/gtd-people-profiles.test.mjs) fills the copy through the real Obsidian plugin and file reader from a decomposed file name, and checks that showing the person reads nothing from the vault.

## Rendered review

The People directory, the person page with and without a photo and bio, the waiting state, a missing note and relationship pills were reviewed with synthetic data, before and after, at desktop and phone widths, with the keyboard. The two review modes that use real GTD People data, a photo and bio saved through the real plugins and people pills resolved by GTD, cannot run where the disposable environment cannot start a desktop browser sandbox: GTD's catalog import lists the vault through Obsidian Desktop. They were already failing there before this slice. The real-backend and unreachable-source paths are covered in-process by the `@installation` scenarios, the panel and tool tests and the real-reader fixture.

## Done

The update is running in the owner's existing BB installation, after a backup of the GTD database and a checksum list of the vault's People, Projects and Areas folders. A trial of the final build on fresh copies fills without waiting and writes nothing. After reload, the People directory and three person pages show the same counts and section states, the copy count equals the People count, the vault is unchanged by checksum through two scheduled passes, and showing People made no Obsidian read.

Live GTD runs `82e1fd7a` (the shared checkout is at `d03282f9`, which adds only documentation). Before the reload, a trial of the final build over fresh copies filled all 148 People without waiting (146 bios, 1 organisation, 4 photos), wrote nothing to the vault, and its first version check read each People note once and changed nothing. That check found the slice 4 vault-in-a-folder bug fixed here: before it, the scheduled People follow never ran on a vault set inside a folder.

After the reload the fill ran once at startup: 148 copies for 148 People, with the trial's 146 bios and 4 photos and no photo unavailable. The catalog shows nothing awaiting Obsidian and the log has no warnings. The People directory showed 148 rows, 1 with an organisation; across every person page, 146 bios, 4 photos, 80 with roles, all 148 offering Open in Obsidian and none showing the missing-note line, the same as before the reload. The three chosen pages (photo, bio and roles; neither; roles and a bio) showed the same sections and role counts. Showing every person page opened 148 People notes before the reload and none after. The vault's 528 People, Projects and Areas files were unchanged by checksum after the scheduled listings and three 5-minute version checks, and no copy was rewritten. The only People note reads after the reload were those version checks and the iCloud mirror sync's own scans.
