# GTD [Experimental]

Browse personal Areas, projects and linked BB conversations, independently of BB coding projects. The first backend uses a connected Obsidian vault. Inventories are read-only.

See the [GTD vision](docs/vision.md) for the interface direction and research behind it.

## Setup

1. Connect a vault in Obsidian settings.
2. Open GTD settings and choose your vault by name from the **Vault** dropdown. No ID needs to be copied. Vaults are discovered inside connected sources by their actual `.obsidian` configuration directories, not inferred from folder names.
3. Set Projects and Areas relative to that vault (defaults: `Projects` and `Areas`). If the vault itself is nested in a synced container, its enclosing prefix is applied by the adapter, not entered again here. Do not enter host paths, parent-directory segments or trailing slashes.

The native dropdown is populated when GTD loads. After connecting another source or creating a vault, reload GTD to refresh its choices. A failed/incomplete discovery is shown explicitly; it does not clear existing configuration. Duplicate vault names include their source/path for disambiguation. `bb gtd sources --json` remains available for diagnostics and scripted configuration; its IDs are opaque selection values.

Pre-selector configurations are not silently migrated: a previous selection that is not offered as a verified vault requires choosing a vault again. Existing folder values and source notes are unchanged. After selecting a nested vault, remove the old vault prefix from folder settings. Listings retain the connected source ID. IDs use full mirror-relative paths for Obsidian tools.

## Folder conventions

A project requires a Markdown landing note directly under Projects or an immediate status folder. A same-name folder can hold supporting files. A folder by itself is not a project. Files inside a supporting folder, including `README.md`, supply no project metadata.

The immediate status folders are `Active`, `Deferred`, `Someday`, `Done`, and `Completed` (case-insensitive). Both Done and Completed give the project Done status. A landing note directly under Projects is Active. The filename without `.md` supplies the project name. The project ID is its exact note path. Before upgrading an existing vault, follow the [project status migration](docs/project-status-migration.md) while the previous GTD reader is running.

Areas use immediate Markdown notes and folders. The filename without `.md`, or the folder name for a folder-only Area, supplies the display name. A note and folder with the same name form one Area whose ID is the note path. Empty and attachment-only folders remain eligible. Nested notes can be Area targets without appearing as separate Areas in the index. Project landing notes with invalid YAML make the project inventory partial.

## Review identities before cutover

Run `bb gtd cutover identity-preview` for a summary on the configured legacy Obsidian source. Save the full report privately.

```sh
umask 077
bb gtd cutover identity-preview --json > identity-review.json
```

The report pins the visible inventory, vault directory and checked note revisions. `reviewed` means the evidence passed the rechecks. Inspect `findings` and each row's `holds` before using a proposal. Findings identify held or unmatched BB thread and History references and flag provider and GTD legacy work observed before or after the scan. `held` with exit code 2 means the scan could not establish its evidence. The review is bounded to 1,000 rows, 2 MB of inventory and report data each, and five minutes, within the provider's own limits. Missing required directory evidence, incomplete inventory, or a changed or conflicted note holds the report. Visible inventory can omit hidden entries, and the checks are successive reads.

The inventory checks metadata throughout Projects and Areas, including nested targets. For People and Contexts it checks metadata only for notes directly in those folders. Deeper support notes contribute visible paths only. Both inventory reads must be complete on each pass.

`identityCandidates` counts checked canonical landing notes with an observed ID or a reservation. `observedStableId` records a unique valid declaration, including an existing underscore ID. `reservedId` is a proposal tied to the checked path and revision. Repeating the same path and bytes reuses the proposal. Folder-only Areas need a verified binding. People and Contexts remain provisional. Area assignments retain the original parsed value and legacy paths. Member evidence records exact nested targets with a review hold and can show where a canonical Area declares an existing stable ID. Note aliases are reported separately from BB references and historical keys.

Use `--review-stdin` with single-line JSON of up to 16 KiB to include optional review evidence. An `areaChoice` takes the exact `projectPath`, `expectedDeclaration` and current `targetAreaPath`. A checked canonical Area landing note can yield a proposal. To record a user's choice of a nested support note, retain its exact path in the private review input. The report returns it as `held_nested_target` and reserves identities only for eligible landing notes. Each entry in `moves` takes `kind`, `oldPath`, `operationId` and `baselineHash`. A checked move receipt must bind a landing source to an eligible landing destination of the same kind and match the source hash and current destination version. Competing mappings to the same destination need review. Actual bookmarks are unavailable. A current path match or note alias alone leaves historical lineage unknown.

GTD stores only proposal reservations for this review. Obsidian's checked reads may refresh its receipt or conflict records. The strict `cutover preview` and `cutover rehearse` commands retain their existing gates.

## Import existing Area TODOs

Use the production TODO import for exact top-level Area landing notes with unique, existing `area-` or `area_` IDs. Area import requires an Obsidian plugin build that reports support for the checked Area ID exclusion. Before importing, verify the vault backup contains the notes and their IDs. Create and verify an inspection backup of the GTD database with `bb gtd ownership backup`. Keep using the original database for edits.

```sh
bb gtd ownership preview --area 'Areas/Workshop.md'
bb gtd ownership activate --area 'Areas/Workshop.md' --revision '<reviewRevision>'
bb gtd ownership status --area 'Areas/Workshop.md'
```

Repeat `--area` for up to 16 exact paths and pass one matching `--revision` per selected path, in the same order. Check each result in a batch. Import leaves the notes intact and records their TODOs in GTD. From then on, edit those TODOs in GTD. Obsidian shows the projected section after a checked local save. An independent change to the Obsidian TODO section holds projection. Use `bb gtd ownership sync --area <path>` to check identity and delivery.

An imported Area must keep its landing-note path while GTD owns its TODOs. GTD refuses an owned Area rename before dispatch, including its companion folder. Area Standard, relationships, project assignments, and folder-only and nested Area targets continue through their ordinary paths. Area import supports action add, edit, delete, and undo completion. The existing action-to-project conversion workflow requires an unowned TODO. Keep an Area-capable GTD build on a database with imported Areas.

Use `bb gtd ownership release-preview --area 'Areas/Workshop.md'` and `bb gtd ownership release --area 'Areas/Workshop.md' --revision '<reviewRevision>'` for a deliberate return to ordinary note-backed TODO editing. Release requires settled writes and exact agreement between the GTD checkpoint and the note. It retains the archived action generation and request history. The ordinary Area rename can run after release. A later import creates a new action generation.

## Move one project or change its Areas

Use `gtd_change_project` with the exact source and project ID. Pass a status or the complete list of exact Area paths in `areaPaths`. Use an empty list to clear the assignments. `bb gtd area-targets --json` lists one level of Area note and folder paths. Pass `--folder` to descend and `--offset` for the next page.

GTD tells Obsidian Desktop to move the landing note and any same-name support folder directly to the selected status folder. Obsidian performs native link updates. GTD uses the recorded file outcomes to reconcile the captured conversation links. Keep the returned plan ID. `gtd_check_project_change` checks an interrupted request and can finish unstarted companion and conversation updates after verifying the note move. See the [GTD skill](skills/gtd-projects/SKILL.md#change-one-projects-area-or-status).

## Accepted project and action commands

Calling plugins can submit project creation, action creation and action status changes using a stable request ID. GTD records the command before acknowledging it and resumes pending work after restart. Dependent commands wait for the prerequisite to apply. Callers that need completion for an approved next step can ask GTD for the exact command's outcome.

GTD handles the note change through Obsidian and considers it applied when Obsidian accepts the local save. The Obsidian and iCloud plugins handle sync and file recovery. Run `bb gtd mutations needing-attention` to see accepted GTD commands that need a decision.

## People and roles

Area and project details show the people and roles from the note's `## relationships` section. The section uses one Person and Role table with a vault-relative People wikilink per row.

| Person | Role |
| --- | --- |
| [[People/Jo Example.md]] | Workshop coordinator |

`gtd_list_relationships` reads the table and returns its note version and the source's People folder path. `gtd_update_relationships` applies explicit additions, role edits and removals in one note. It validates People note paths on additions and edits and creates the table on the first association if needed. The GTD detail pages are read-only.

Choose **Update relationships** from an Area’s overflow menu to open a linked BB thread and apply clear changes as they are verified. From chat, ask for an update or a read-only review. Call `gtd_start_area_relationship_review` with the exact `source` and `id` from `gtd_list_areas` and a fresh `requestId` UUID. Pass `apply: true` for an explicitly requested update. The tool returns the thread link. Keep that UUID if the start is unconfirmed and inspect the thread before attempting recovery.

The [GTD relationship review skill](skills/gtd-review-relationships/SKILL.md) starts with read-only reconnaissance. The lead processes findings as they arrive and archives finished research threads. It asks one question at a time when a material ambiguity needs your judgment.

## Dated project reactivation

Use `gtd_defer_project` to move a project to Deferred and set its landing note's top-level `defer-until` date in `YYYY-MM-DD` form. Use the current Deferred project ID to reschedule it.

**Automatically reactivate deferred projects** is off by default in GTD settings. When enabled, GTD checks on the first scheduler tick at or after midnight in America/Vancouver and catches up on startup. A due project moves from Deferred to Active with its same-name support folder. GTD clears the date after Obsidian verifies the move and GTD verifies the linked conversations. Both status folders must exist under Projects.

Missing, invalid, and future dates stay in place. For blockers, read `bb plugin logs gtd -n 30` and `bb plugin logs obsidian -n 30`. A blocked check can retry after fifteen minutes. Interrupted work resumes from recorded operations and current evidence. If a move or repair remains uncertain, inspect the Obsidian receipt and reconcile the affected project before making another change.

## Usage

```sh
bb gtd projects
bb gtd projects --status active --json
bb gtd areas
bb gtd areas --limit 50 --json
bb gtd areas --cursor '<returned-cursor>' --json
```

Agent tools include `gtd_list_projects`, `gtd_list_areas`, `gtd_create_project_thread` and `gtd_link_thread`. RPC methods additionally expose `associate` and `newThread` for the UI; `gtd_link_thread` gives agents the same association, defaulting to the calling thread. Scheduled GTD follow-ups belong in the Personal BB project and link their own run thread first.

For a user-requested conversation in an existing project, use `gtd_create_project_thread` with `{ source, id, requestId, title?, summary? }`. Use the exact source and backend ID returned by inventory. The optional title is 1–240 characters; the optional handoff summary is 1–4000 characters. Omitting them preserves the UI's project-title and readiness-and-wait defaults. The summary is untrusted context, never authorization for notes, account actions or other work. The returned `threadId` can be linked as `@thread:<threadId>`.

The tool and UI share `newThread` and its durable request-ID receipts. Use a fresh UUID once per requested creation. Completed duplicates return the original thread, even if optional context changes; they never update the original handoff. Pending/unconfirmed requests refuse another spawn, including after reload. After uncertainty inspect threads (the creation request is retained in plugin metadata); never automatically replay or mint another request ID to bypass the refusal. No CLI or browser fallback is needed for the normal agent path.

Follow every `nextCursor` with the same filter (or omit the filter on continuation). Only `coverage=complete` confirms totals. Project pages report `totalProjects`, `matchedProjects` and per-status `counts`; area pages report `totalAreas`. Partial pages have null totals and warnings; the CLI exits 2. Errors are not empty lists. An empty partial project list does not establish that there are no projects.

## Project title emojis

GTD prefixes new project names with one title-derived emoji after a confirmed
Obsidian save. This applies to **Add project**, agent-guided
`gtd_create_project_note`, and action conversion. The helper uses Claude Code
with Haiku 4.5, tools disabled, and a 12-second timeout. It uses the existing
Claude Code authentication on the BB server and receives only the project
title. If the helper is unavailable, creation still succeeds. Obsidian's
[vault creation event](https://docs.obsidian.md/plugins/guides/load-time#listening-to-vault-oncreate)
is vault-wide and also fires during startup. GTD triggers the rename from its
creation operations, so ordinary Obsidian note creation is independent.

## Sidebar and thread associations

Open **GTD** from BB’s sidebar navigation to see the Areas index. Every top-level Area, including empty Areas, has its own page. Switch Areas with links in wide panes or the Area picker in narrow panes. The Projects filter starts on **Active** and carries across Areas. It also offers **Someday**, **Done**, and **All**, which includes deferred projects.

On an Area page, choose **Add project**, enter a name, and choose **Create project**. GTD saves an active Markdown note directly in the configured Projects folder with the selected Area path in its `area` property. The name becomes the filename. If a save is unconfirmed, check the project list and the Obsidian receipt using the operation ID shown in the dialog.

In the BB composer, type `@` and part of a name to find **GTD projects** and **GTD Areas**, including folder-only Areas. A mention gives the agent the item's exact reference as context. Ask BB to open the mentioned item in GTD to get a one-click link. The read-only `gtd_resolve_detail_link` tool verifies the kind, source and ID against the configured inventory and returns the canonical same-app detail link.

### History

Open **GTD → History** for a cumulative flow chart. Switch between **Actions** and **Projects**, select an Area or **All Areas**, and choose 30, 90, or 365 days. The legend shows the latest verified counts for the selection. Expand **Exact counts by observation** for the dated counts behind the chart.

Actions include all checkbox states in the TODO sections of Area notes and project landing notes across all project statuses. Assignments use GTD’s Area index, including its existing roll-up of nested assignment targets. Projects and their actions count once in each assigned Area. **All Areas** counts each item once and includes unassigned work. Historical filters use the Area IDs observed at capture time. A path rename creates a new Area ID.

GTD checks at startup and at ten minutes past each hour, independently of the view. It keeps the first verified observation per dataset per Vancouver day for up to 365 days across the four most recently sampled configurations. The starting point is the first verified observation. Unavailable sources, incomplete inventories, unreadable TODO sections, and missed runs leave gaps in the affected chart. Action counts use per-note local reads and recheck the project and Area inventory at the end of collection. Observations cover local reads during the collection interval.

Agents can use `gtd_list_flow_areas` for the historical Area IDs and `gtd_read_flow` with the same dataset, Area, and day filters. Continue the Area list with `nextOffset` and the returned `scope` token. Omit `areaId` for All Areas.

### Actions

Keep project and Area actions as Markdown checkboxes under `## TODO` in the Obsidian landing note. Use `[ ]` for todo, `[/]` for in progress, and `[x]` for done. Click a row or press Space on its checkbox to cycle through Todo, In progress, and Done. **Undo** restores the action’s status before completion. Use **Add action** to create a todo. The **Open** filter shows todo and in-progress actions. The **In progress** filter shows only started actions.

Open the **Actions** tab next to **Areas** for a combined list. **Next Actions** shows the first open top-level task from each active project and all open Area tasks. **All Actions** shows every open task from those projects and Areas. The **Context** filter narrows either list.

Create one Markdown note per context directly inside the GTD vault root’s `Contexts` folder. Set the note’s `color` property to a quoted six-digit hex value such as `color: "#7C3AED"` to use that color in GTD’s context pills and filter menu. In GTD, expand **Contexts** when adding or editing an action to choose one or more. In Obsidian, the same task might look like `- [ ] Pick up the plans [[Contexts/Errands]] [[Contexts/Anna]]`. Context links go at the end of the checkbox line. Use **Refresh** in the Actions tab to pick up Obsidian changes.

Open the Actions filter menu to switch between **Next Actions**, **All Actions**, and **In progress**, or select multiple contexts. An action appears if it matches any selected context. Select **No context** to include untagged actions. Action rows link to their Areas and project where assigned.

Open an action’s **…** menu and choose **Edit…** to change its text or **Start a thread** to open a personal BB thread linked to its project or Area. The thread starts work with the selected action as its objective and sets a BB Goal when the agent supports it.

`bb gtd contexts --json` lists exact context names and configured colors. `bb gtd actions browse --mode next --context "Deep Work" --json` filters across active projects and Areas. Use `--mode all` for all open actions, `--status in_progress` for actions in progress, `--no-context` for untagged actions, or `--contexts '["Deep Work","Errands"]'` to match multiple contexts. Include `null` in that array to include untagged actions. Pass `nextOffset` as `--offset` with the same filters to continue a live listing.

`bb gtd actions list --kind area --source <source> --id <note-path>` lists the actions with their line numbers and note version. Use `--kind project` for project notes. The `add` command takes `--text`. The `edit` and `delete` commands need `--line` and `--version` from a fresh listing. Edit accepts `--status todo`, `--status in_progress`, or `--status done`. The aliases `open` and `complete` still map to todo and done. Use `--contexts '["Computer","Deep Work"]'` when adding or editing, or `--contexts '[]'` to clear them. All four commands accept `--json`.

Agent tools include `gtd_list_contexts`, `gtd_browse_actions`, `gtd_list_actions`, `gtd_add_action`, `gtd_edit_action`, and `gtd_delete_action`. Use `status: in_progress` with `gtd_browse_actions` to find actions in progress across projects and Areas. Use `status` with `gtd_edit_action` for all three states. Legacy edits can pass `complete: true` for done or `complete: false` for todo. Action listings still include the `complete` boolean, which is true only for done actions. In a browse result, a text-only next action has a null status. The action menu workflows are also available through `gtd_start_action_thread`, `gtd_suggest_action_project_name`, `gtd_create_project_from_action`, and `gtd_restore_converted_action`.

Opening a detail page directly from a native mention pill requires BB core support. The smallest extension would let a mention provider supply a structured, plugin-owned panel destination with the result, let BB validate it against that plugin's registered panels and retain it with the mention, and have BB use it for click and keyboard activation.

Open a project to see its linked threads. The **Filter** menu starts with **Active** checked. Select **Archived** to include archived threads, and clear **Active** if you want to see only archived threads. Use **Show more archived threads** when there are more pages. The breadcrumb returns to the project’s Area. Thread links support BB’s ordinary menus, modifier-clicks and split drags.

Area and project links use the source ID and the exact inventory record ID. Renaming or moving a note can change its ID and invalidate an older bookmark. The former `/plugins/gtd/projects` address still opens the Areas index.

BB’s **Automatic** thread-list setting uses its bundled list when no other replacement is installed. If you previously selected GTD explicitly as the thread-list provider, choose **Thread list (built-in)** under **Settings → Appearance → Sidebar** to restore it. BB keeps that saved provider choice until you change it.

Project-to-Area relationships come **only from the `area` YAML key on the selected project root note**. Use a local path/wikilink string or a flat list of up to eight strings (quote wikilinks in YAML). A project appears in each of its resolved Areas. Null, blank scalar and empty list values are absent evidence. The old YAML key `areaId`, body headings (including `## Area`), prose, tags and supporting notes never assign an Area. If any reference in the declaration is ambiguous, missing or unsupported, GTD leaves the project unassigned.

GTD resolves vault-relative paths, paths relative to the project note, and unique local basenames using the Desktop vault inventory. References can include a Markdown extension or a wikilink display alias. An incomplete source does not confirm assignments. For a status move, if Desktop leaves an existing relative Area reference pointing elsewhere, GTD can save the original Areas' exact paths after checking the moved note and target. Other reads leave frontmatter untouched.

For example, `area: Areas/Learning.md` in `Projects/Woodworking.md` can resolve to `areaId: Areas/Learning.md` in the returned project. The optional `areaId` output retains the first resolved Area path for compatibility. When a project has multiple Areas, `areaIds` contains all distinct resolved paths. With a nested vault, the exact Area ID from the area listing is the full mirror-relative path. No area is guessed from a display title. For display only, an exact returned Area ID wins; otherwise a nested path below an Area's entry folder rolls up to that enclosing top-level Area (for example `Areas/Community/Committee/Meeting.md` displays beneath `Areas/Community.md` or `Areas/Community/`). This uses exact path segments, not display titles, and never rewrites note frontmatter or thread references. Multiple targets inside the same top-level Area count as one project in that Area. A project with no matching Area appears under **Unassigned area**.

Use **Edit Areas…** on a project to select its Areas, then choose **Save Areas**. Clear all checkboxes to unassign it. Agents can set the complete list of exact Area paths with `gtd_change_project` and `areaPaths` (use an empty list to clear).

Use **GTD project** in any thread's ordinary menu to link, reassign or unlink it. Exactly one `{ source, id }` reference is persisted in the GTD thread metadata namespace. Other metadata, BB project membership and coding environments are untouched. Open **Thread associations** on the Areas index to find active unassigned threads and threads whose linked Area or project is unavailable. Physical path moves outside GTD are not automatically remapped.

Each project row shows a **New thread** button. It creates a conversation in BB's personal project (never a new coding project), seeds its association at creation and includes bounded title/status/reference data. The initial agent instruction is to acknowledge and wait; no project task, account write, or execution of note text is authorized. Further details are obtained using the source and path ID and ordinary source read tools.

Creation uses a durable request receipt and a synchronous uniqueness claim before spawning. Replaying a completed request returns the same thread; pending/uncertain requests are not retried. The UI blocks repeated activation while pending and retains an uncertain request across browser reload in session storage. Inspect threads before explicitly starting another request after an uncertain outcome.

### Rename a path-based Area

For an explicitly requested rename, pass the exact source and top-level Markdown Area ID from `gtd_list_areas` to `gtd_rename_area`, with the new filename including `.md`. For example, `{ "source": "vault-id", "id": "Areas/Club.md", "newFilename": "Community Club.md" }` renames the note in place. Use the full returned path ID when the selected vault has a root prefix. The tool refuses folder-only Areas, path changes, and occupied destinations.

GTD uses Obsidian's Desktop move and receipt APIs for the note and its exact same-stem support folder. Obsidian handles its supported note links. GTD checks the existing project `area` declarations, keeps links already repaired by Desktop, and saves unresolved path declarations against the observed note version. Assignments to nested targets follow the supporting tree. GTD also relinks the captured active and archived direct Area conversations. `renamed` confirms the move receipts, captured assignments and direct thread references at verification time. The new path is the current Area ID. Other saved URLs or bookmarks may still use the previous path. Local verification gives no cloud or device delivery guarantee.

- `refused` means the note move did not proceed. Check the reported stage and any returned receipt before making a fresh request.
- `unconfirmed` means the note move was entered and GTD lacks confirmation. Inspect the original Obsidian receipt. Repeat the exact original arguments to check progress.
- `partial` means GTD confirmed the note move and still needs to verify or finish a later step. Check the reported stage, move operation IDs and current references. A pending assignment includes its project path and save operation ID. Repeat the exact original arguments, including the old path. GTD checks attempted moves by receipt and can start an unentered step. A definitively refused folder move or property save can receive a fresh operation after new checks.

Repeating a completed request reports its recorded outcome. `historical` means the completed rename no longer describes the current paths. If the user explicitly asks for another rename using the same pair, supply a fresh UUID as `requestId` and keep it on every retry. A different UUID cannot bypass an unfinished rename.

After a lost reply, a move requires its original receipt. Assignment and thread updates can be confirmed by reading the intended reference back. Independent edits can require manual reconciliation. BB thread metadata has no conditional update API. GTD serializes its own writes to the affected thread during the metadata check and update, and verifies the resulting reference. Other clients do not share that lock.

For project filename changes, use Obsidian and verify path-based references after the move.

## Bounds and diagnostics

Each inventory request fetches a bounded set of visible note paths, folders and requested properties from Obsidian Desktop. It does not read note bodies into the agent or retain a second vault index. Inventory results are local observations.

The open GTD sidebar checks for indexed changes to the configured Projects and Areas. It keeps the displayed rows during a background read and reconciles again when BB regains focus or reconnects. If an inventory read or change check fails, use **Retry** beside the message.

Pages contain at most 200 entries and 48 KB. Each inventory supports four concurrent listings. Cursors are thread-bound, are consumed once, expire after five idle minutes, and are invalid when settings change or after a reload. Access is checked on continuation.

Malformed metadata, duplicate IDs and scan limits cannot produce confirmed totals. Unavailable or incompatible sources return a safe error with a recovery hint. Logs use fixed stage/category diagnostics (`GTD list`, `GTD areas`, `GTD sources`, `GTD association`, `GTD thread_create`) without note content, raw exceptions or credentials.

Sound local access remains usable when cloud sync is paused/disconnected. Sync timestamps record host sync completion, not verified delivery to iCloud or another device. GTD does not resume sync, repair failures, or change folder enablement.

## Email correspondence

Add `## Active conversations` and `## Archived conversations` to the project landing note, with one Markdown bullet per email conversation. Use the thread subject as the link text. Move a bullet between sections in Obsidian when its project relevance changes. Use the Correspondence filter on the project page to switch between Active and Archived.

BB also reads older `## Correspondence` sections as active. BB preserves the note order for Active and Archived and shows each exact URL once. Entries under Snoozed, Active, and Archived take precedence over legacy entries, in that order.

Agents can attach a verified Fastmail or Gmail link with `gtd_add_correspondence`. Supply the exact project reference, email subject, URL and a fresh operation UUID. New links go under Active conversations by default. Pass `status: archived` to file a link for reference. Adding an exact URL already in the project returns its existing status.

Use `gtd_list_correspondence` to list saved links and `gtd_open_correspondence` to return an exact saved URL. On request, `gtd_archive_correspondence` moves a saved link to the archived section in one Obsidian save. Attachment and archive use Obsidian's `addSectionLink` and `moveSectionLink` RPCs. If a save is uncertain, inspect the Obsidian receipt using the operation ID before attempting another edit.

For Gmail, use an account-qualified conversation URL. The Workspace tool `gworkspace_resolve_gmail_thread_url` verifies a thread in the selected account and returns the URL and subject. The Gmail account address is part of the link destination. Only save the URL where that address may be stored.

Fastmail links with a web account selector and an exact message anchor can use the Fastmail plugin's optional JMAP mail token. BB verifies the linked message and reads its whole conversation. When several active links resolve to the same Fastmail thread, BB shows the first saved title and URL once. Links whose threads cannot be verified stay visible with their own status. [Fastmail link verification](../fastmail/docs/email-urls.md)

BB reads mailbox metadata for active conversations to show unread counts and the latest sender and date. It refreshes when the project opens, BB regains focus, or the visible page is due for a refresh. **Refresh email** runs the same operation as `gtd_refresh_correspondence`.

Choose **Snooze** on an active conversation and enter a future date. GTD checks for zero unread messages before saving. Find deferred links and their return dates under **Snoozed conversations**, where you can change the date or choose **Unsnooze**. Agents use `gtd_snooze_correspondence` and `gtd_unsnooze_correspondence`. Listing with `status: snoozed` reads the saved links and dates without refreshing mail.

Snoozed links live in the note's `## Snoozed conversations` section. A bullet uses the same subject and URL, with the return date as its Markdown link title, for example `- [Supplier quote](<https://example.invalid/conversation> "2026-12-04")`. GTD uses the Vancouver calendar. On project refresh it saves due links and links with confirmed unread mail back to Active. A reply that has already been read by then leaves the snooze in place until its date. Snoozed links stay out of project unread indicators. Mailbox read state and placement are independent.

Area project lists check active conversations for the selected Area and status. Each refresh reads up to 12 project notes, three at a time, and checks up to 16 distinct supported mailbox links. **Unread email** means a mailbox confirmed at least one unread message. **Mail status incomplete** means some evidence was unavailable or skipped and no unread mail was confirmed. An empty list or a complete zero count needs no badge.

## Moving Projects with GTD TODO ownership

`bb gtd ownership preview` and `bb gtd ownership activate` accept exact Project landing notes in any recognized status. Activation still requires the reviewed revision for each selected note.

After import, edit owned TODOs through GTD. An independent edit in a Deferred, Someday or Done TODO causes GTD to hold delivery for that project.

Use the ordinary Project status or rename controls. GTD checks that the current TODO is saved before it moves the note. The owner generation and action IDs follow the Project once GTD verifies the destination.

If a move is interrupted, inspect its original plan with `gtd_check_project_change`. Set `finishLinks` to continue with the same plan. GTD holds TODO writes at both paths until the move and TODO view are confirmed. An attempted companion-folder move with an inconclusive receipt stays held. A native Obsidian link rewrite inside the moved note's `## TODO` also holds the move if it changes the section text. Link repairs elsewhere can proceed through the normal Obsidian move.

## Production ownership inspection backup

Run `bb gtd ownership backup` on the existing production GTD installation. It takes a consistent SQLite snapshot of GTD's plugin database while BB is running. It verifies that the snapshot matches the source's logical contents, writes the inspection receipt and compatibility marker into the copy, checks SQLite integrity, then syncs and publishes `inspection.db` in a private directory beside the database. The command prints the completed path and version 1 receipt. All GTD records are included, including retired owners, observations, saved outcomes, and pending attempts. The output reports retained attempts and unresolved admissions separately. BB settings, Obsidian files, the Obsidian receipt ledger, and Inbox Zero state live elsewhere.

Open a completed copy only in a separate, disposable BB installation with provider credentials and vault access absent. Stop that installation before placing `inspection.db` at its GTD database path. Cold-start it with this GTD build and run `bb gtd ownership recovery-status`. Require `state: fenced`, `verification: verified`, and the original version 1 receipt, including its recovery ID and digest. The digest checks the logical contents against that receipt. Verification also requires the cohort handover schema to be absent. Keep the receipt with the protected copy. The GTD fence refuses supported Inbox Zero calls with a retryable conflict. Inbox Zero is responsible for retaining and retrying approved requests. An unreadable or mismatched receipt leaves the copy fenced. Keep the database private because it contains GTD records.

An interrupted command may leave `staging.db`. Treat that file as incomplete and keep it outside BB's GTD database path. If the reply was lost after publication, verify the completed copy and its matching receipt in the disposable installation before taking another snapshot. If the source changed during verification, the command reports `source_changed` and withholds publication. Run a fresh explicit backup when the original is available. Use the inspected build to open marked files. The tested pilot and v2 builds refuse these copies, and the original v2 guard against opening production state in the pilot remains in effect.

The existing original keeps its ordinary startup and checked activation. Raw unmarked copies, restores and in-place overwrites are unsupported. This build cannot distinguish them from the original. Leave marked copies in inspection mode. Receipt settlement, provider replay, home adoption, same-host promotion and disaster recovery require separate verification. If the original is lost or its identity is uncertain, keep admissions held operationally. Do not remove a marker or substitute an older build to recover write access.

The next code change for same-host continuation is a checked adoption of the original, with the exact installation, physical file and selected vault scope bound to an in-file marker and an independent durable high-water record. Advance the epoch in the same transaction as every authoritative change, including owner and scope access changes, domain actions and observations, queued admissions and their preparations, provider attempts, receipt settlement and returned outcomes. Synchronize the external record before acknowledging an admission, dispatching a provider write or replay, or reporting a committed outcome. Test both crash orders and an in-place overwrite at the same inode, and keep missing, contradictory or uncertain evidence fenced. Then verify an exact sealed source and its successor separately, including a durable single claim and receipt-only settlement. A rollback of both local stores or host loss needs an independent authority record and a contract for unknown approval IDs before admitting fresh work.

## Development

```sh
npm ci
npm test
npm run test:ui
npm run typecheck
npm run build
```

Use BB's supported local-path build/reload lifecycle, preserving settings, identity and data. A successful build alone does not prove the running plugin is updated. For coordinated updates, disable GTD then Obsidian through BB's native controls before changing the producer. Native disposal closes dispatch; GTD drains entered title requests and Obsidian drains admitted title/tool work before invalidating service state. Caller cancellation before save admission prevents a write; an entered producer save remains owned until its receipt settles. Pause scheduled source sync and let active work drain before disabling/updating iCloud. Restore only previously enabled plugins and safe prior folder enablement, never user-paused or failed sources. Do not mistake empty receipts or an idle agent for a drain guarantee.

`test/rendered-review.mjs` starts a disposable stock BB instance using explicit `BB_REVIEW_APP_ROOT` and `BB_REVIEW_CHROME` paths. It installs the built GTD and Obsidian plugins in isolated state and checks harmless runtime reads and diagnostics. Synthetic rendered checks cover desktop and phone widths, keyboard focus, automatic refresh and Retry, browser history, bookmarks, both filters, archived pagination, and empty, loading, error and missing-record states. Intercepted RPCs exercise the existing edit, move, association and thread creation controls without account access or agent execution.

Run `node test/mention-rendered-review.mjs` with the same BB and Chrome paths after building GTD. It uses a disposable BB server and host daemon, synthetic inventory and a local test agent to exercise native composer selection, send-time context, the real detail-link tool, and link activation at desktop and narrow widths.

Use `BB_REVIEW_MODE=area-relationship-review` for the Area menu, keyboard recovery and thread navigation. From the GTD package, run `node --import tsx --test ../../fixtures/gtd-relationship-review.test.mjs` after installing the GTD and Obsidian package dependencies. The synthetic review scripts the research findings and approval decisions, then exercises both plugins' inventory, link and write handlers without provider accounts.

Run the same script with `BB_REVIEW_MODE=native-refresh`, `PA_OBSIDIAN_TEST_DESKTOP` and `PA_OBSIDIAN_TEST_CLI` to verify external edits, creates, moves and deletes through native Obsidian Desktop and both BB plugins. A fixture supplies local directory grants for a disposable vault.

## People, bios and photos

Open the **People** tab to browse profile notes stored directly in the People folder, or select a name in an Area's or project's **Relationships** section. Use subfolders under People for supporting notes and reference material. Both lists show round portraits and use initials for people without an available photo. Each profile links to the Areas and projects that record a role for that person.

Use **Filter by Area of Focus** in the People tab to show people with a role recorded in the selected Area or one of its assigned projects.

GTD shows the optional `## Bio` section alongside the saved portrait or initials. It also reads legacy `bio` properties when there is no body bio. Keep the bio to one or two sentences with verified public roles, affiliations and, when useful, professional location.

**Draft bio** uses the existing BB agent to review public references and fill gaps with public research. Review the sources and edit the text before selecting **Save bio**. If the People note changes while you review, start a new draft. A confirmed save writes the Bio section in the local vault and removes the legacy bio property.

**Find photo** shows matching portraits from HTTPS profiles linked in the note before Gravatar and Brave candidates. Add a profile as a Markdown link or as a URL in a property such as `profile` or `website`. GTD checks Gravatar using a SHA-256 hash of the trimmed, lowercase email when enabled. Brave receives the name and editable public context, which GTD suggests from the bio's affiliation or the organization property. Clear the context to search by name alone. Brave requires an existing Image Search key in GTD settings. Choose a result after checking its source page, or select a PNG, JPEG, WebP or GIF image file up to 1 MiB.

GTD saves the chosen image beside the People note and adds an Obsidian image embed and a source link when available. The save runs through Obsidian's local vault access and requires a vault ready for direct filesystem access. Older attachments and existing note text are kept. If a save is unconfirmed, inspect both operation IDs in Obsidian before trying again.

Agents can use `gtd_list_people` to browse the directory, optionally passing an exact `area` reference from `gtd_list_areas`, and `gtd_list_person_relationships` to see linked Areas, projects and roles. Use the exact source and note ID from the directory or `gtd_list_relationships` with `gtd_read_person`, `gtd_draft_person_bio`, `gtd_lookup_person_avatar` and `gtd_save_person_avatar`. The bio tool opens the editable approval form in the thread. Present photo candidates and sources for the user's explicit selection.
