# 038 — Save People and their roles in GTD

**Status** · Delivered and running on local-path BB. Continues [037](037-gtd-areas-saved-in-gtd.md). The relationship parts of the GTD Obsidian adapter are replaced.

## Owner decisions

1. **Obsidian is a view of what GTD owns.** Roles follow Projects and Areas ([ADR 0010](../adrs/0010-apply-gtd-project-changes-at-commit.md)). A role change is applied when GTD commits it to SQLite.
2. **A Person is GTD's own view.** It has an ID, a name, where its note is, and an optional reference to the contact it stands for. Roles are GTD's. People and Organisations will later be owned by a separate CRM plugin; GTD keeps its own view of them and projects it into Obsidian.
3. **GTD does not own a person's profile.** Organisation, email, bio and photo belong to the People source: the note today, a CRM plugin later. GTD will keep a local copy of whatever it shows, refreshed from that source. That copy is the next slice.
4. **`contact_id` is an outside reference, not GTD's identity.** Where a People note has it, GTD records it on the Person at import and when it first sees the note, so a CRM plugin can be matched to GTD's People without a re-import. GTD never writes it, never requires it, and does not use it to follow renames.
5. **The People note declares its Person ID.** GTD writes `id: person-<uuid>` into each People note, the property name Project and Area notes use, and nothing else. It finds a Person's note by that ID, so a note renamed in Obsidian is followed.
6. **The import is exact or waits.** A table GTD cannot read exactly, a row that links to no People note, or a missing Project or Area note makes the whole People import wait and names the category.
7. **Release safety is a backup, not a rehearsal.**

## Outcome

After a normal GTD update and reload, the owner opens a Project, an Area or a person and sees the same people and roles as before. Every note directly in the People folder is a Person with a stable `person-<uuid>` ID, and its note now declares that ID. Who is involved in a Project or Area, and everything a person is involved in, is answered from SQLite and is complete with Obsidian offline. Setting or removing a role is saved in GTD first and appears in the note's Relationships table afterwards. A People note renamed in Obsidian keeps its roles.

## Design

- **One write path.** A role change is an application function ([`application/people.ts`](../../plugins/gtd/application/people.ts)) that runs one transaction. It writes the role rows, appends a journal entry with the request ID and before and after values, records the request outcome, and marks the owner's table for projection. Several changes to one Project or Area apply together or not at all. A repeated request returns its first outcome; a different request under the same ID conflicts. SQLite and in-memory stores implement the port.
- **People.** GTD's view is `gtd_people` (ID, name, path, contact reference) with every path a note has had in `gtd_person_aliases`. Inputs name a person by Person ID or by the exact path of a note directly in the People folder. The first role for a note GTD has not seen needs Obsidian to confirm the note exists; known People work offline.
- **People source port.** `PeopleSource.readPeople` lists person notes with the ID each declares and its contact reference. The People folder, read through the Obsidian plugin, is today's adapter. A profile read can sit beside it later. Resolving a person by ID or path is answered from GTD's own view.
- **Following the notes.** Each projection pass, each People directory read, and a role change that names a path GTD has not seen reconciles GTD's view with a complete People listing. A note declaring a known Person ID is that person's note. If its path changed:
  - the new path becomes the current alias;
  - the old path still finds the person until a new note appears there;
  - the name follows the note;
  - the journal records one `follow_note` entry;
  - each of their table rows keeps its display text, is pointed at the new note, and is marked for projection. A table Obsidian has already relinked settles without a write.

  A note renamed only in case is the same note. Two notes declaring one ID are both left alone (`duplicate_note`). A note renamed onto another person's note takes its place, and that person reports `note_missing`. A note GTD has not seen becomes a Person with its contact reference, including a new note at a path an earlier note had.
- **Projection.** The existing projector writes two things. It writes each changed Relationships table, keeping the header and each imported row's text; it adds the section when missing and never recreates a missing note. And it writes each undeclared Person's ID into their note through the Obsidian property write. That write adds one line before the closing `---`, or a three-line block for a note with no frontmatter, and leaves the rest of the note alone. It holds a table that is neither what GTD last wrote or imported nor exactly what it would write now (`relationships_edited`). A link to a renamed note's old path still counts as that person when deciding whether the table is what GTD last wrote. It holds a People note that already declares another `id` (`different_id`) and never overwrites it.
- **Automatic import.** At startup, after the Area import, GTD reads every People note and every Project and Area Relationships section, and imports every Person and role in one transaction. It writes nothing to the vault. Each Person starts undeclared, so the projection after the import writes their ID; this is the one exception to imported rows not being marked for projection. A folder Area has no roles. If anything cannot be imported exactly, nothing is imported; GTD names the category in the panel, the tools and `gtd catalog status`, and tries again at the next start.

## Not in this slice

- A local copy of People profiles (organisation, email, bio, photo). That is the next slice.
- Organisations.
- Creating People notes, or an "add a person" command.
- Writing or requiring `contact_id`, or following renames by it.
- Correspondence, Area mail and Context definitions.
- Changes to photo search, bio drafting or bio saving beyond finding the note through the Person ID.
- Harnesses, fences or rehearsal modes.

## Known gaps

- These People views still read Obsidian at view time: the People directory (names and organisations), the person page profile (name, organisation, bio and email), and the photo. They move to GTD's local copy in the next slice.
- A People note renamed in Obsidian before the first projection has written its ID is seen as a new note, and the old Person reports `note_missing`.
- A note directly in the People folder created in Obsidian becomes a Person only when GTD next reads a complete People listing.
- Link display text (`[[People/Name\|Alias]]`) is kept in the table but is not the name GTD shows; rows show the note's name.
- A row added to a Relationships table in Obsidian after the import is not taken into GTD. If GTD then changes that table, the note is held (`relationships_edited`) until the table matches what GTD last wrote or would write. `gtd catalog status` reports it only as a count.
- When a note is renamed onto another person's note, the replaced Person keeps their roles; they are not moved to the person whose note took the place.
- The contact reference is recorded only at import and when GTD first sees a note. A `contact_id` added to a known note later is not recorded until the next slice, which refreshes a local profile copy from the People source.
- Some problems make the People import retry as `unavailable` rather than name a category: a Relationships section that keeps failing to read, one over the Obsidian section limit (16,000 characters), or two People notes whose paths differ only in case.
- Tables no longer read or written: none. The new tables are `gtd_people`, `gtd_person_aliases`, `gtd_roles`, `gtd_role_tables`, `gtd_role_requests`, `gtd_people_journal` and `gtd_people_catalog`.

## Slice 4 removals

The note-parsing relationship read and update paths and their table editor, the note scan behind a person's relationships and its partial result, the whole-note `version` in the role update contract, and the guarded SDK's allowance to write the relationships section.

Non-test GTD source was 11,709 lines before this slice. After it, the count is 12,255 (+546). The growth is GTD's People store, its application module and in-memory adapter, the import, the role and ID projection, and following notes by ID, including the cases the independent review found. About 100 lines of note scanning and table editing were removed against that.

## Acceptance

[`features/people.feature`](../../plugins/gtd/features/people.feature) runs role commands against the application with the in-memory and SQLite stores. Its `@installation` scenario runs the plugin with Obsidian disconnected and checks that the panel and the tools agree. [`features/projection.feature`](../../plugins/gtd/features/projection.feature) covers:

- tables written and kept, sections added, edited tables held, and missing notes;
- the import writing nothing, then the first projection writing only each People note's ID;
- a People note seen for the first time, with its contact reference;
- a People note renamed in Obsidian, with and without its links updated;
- a note declaring another `id`;
- two notes declaring one ID.

[`features/upgrade.feature`](../../plugins/gtd/features/upgrade.feature) imports People from a real SQLite file. It covers each category that makes the import wait and checks that the only vault change is one added ID property in each People note. [`fixtures/gtd-relationship-review.test.mjs`](../../fixtures/gtd-relationship-review.test.mjs) runs the review through the real Obsidian plugin and checks the exact text it writes.

## Done

The update is running in the owner's existing BB installation, after a backup of the GTD database and of the vault's Projects, Areas and People folders. A trial of the final build on fresh copies imports without waiting and writes nothing. Its first projection changes each People note by exactly one added `id` property, Projects and Areas files are unchanged, and a second pass changes nothing. The live check shows the same evidence against the backup, the same People count and roles per Project and Area, Project, Area and person pages showing the same people and roles, nothing awaiting Obsidian, and no held work. Record the running revision and the check in the iteration ledger.

Live GTD runs `efba62e2`, after the slice 3 Area relationships fix `1d477edf`. Before the reload, a trial of the final build over fresh copies imported every Person and role, wrote nothing at import, and changed only each People note's `id` through the first projection and a second pass. The live import matched it: 148 People (79 with a contact reference) and 136 roles, 114 on Projects and 22 on Areas across 28 owners, the same roles per owner as before the update, nothing awaiting Obsidian and no held work. Five projection passes then wrote the People IDs with no failures. Against the backup, 147 People notes gained only the `id` line and one note without frontmatter gained a block holding only `id`; the other 380 files in the Projects, Areas and People folders were unchanged, and stayed unchanged by checksum through a scheduled pass. A Project page, an Area page and a person page showed the same rows in every section before and after, and the person page still shows its photo and bio. The five child Areas whose Relationships the old reader could not open now read.
