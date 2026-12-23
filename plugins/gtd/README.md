# GTD [Experimental]

Browse personal Areas, projects and linked BB conversations, independently of BB coding projects. The first backend uses a connected Obsidian vault. Inventories are read-only.

See the [GTD vision](docs/vision.md) for the interface direction and research behind it.
See the [GTD design heuristics](docs/design-heuristics.md) for how GTD treats Obsidian as a view of its model.

## Setup

1. Connect a vault in Obsidian settings.
2. Open GTD settings and choose your vault by name from the **Vault** dropdown. No ID needs to be copied. Vaults are discovered inside connected sources by their actual `.obsidian` configuration directories, not inferred from folder names.
3. Set Projects and Areas relative to that vault (defaults: `Projects` and `Areas`). If the vault itself is nested in a synced container, its enclosing prefix is applied by the adapter, not entered again here. Do not enter host paths, parent-directory segments or trailing slashes.

The native dropdown is populated when GTD loads. After connecting another source or creating a vault, reload GTD to refresh its choices. A failed/incomplete discovery is shown explicitly; it does not clear existing configuration. Duplicate vault names include their source/path for disambiguation. `bb gtd sources --json` remains available for diagnostics and scripted configuration; its IDs are opaque selection values.

Pre-selector configurations are not silently migrated: a previous selection that is not offered as a verified vault requires choosing a vault again. Existing folder values and source notes are unchanged. After selecting a nested vault, remove the old vault prefix from folder settings. Listings retain the connected source ID. IDs use full mirror-relative paths for Obsidian tools.

## Folder conventions

A project requires a Markdown landing note directly under Projects or an immediate status folder. A same-name folder can hold supporting files. A folder by itself is not a project. Files inside a supporting folder, including `README.md`, supply no project metadata.

The immediate status folders are `Active`, `Deferred`, `Someday`, `Done`, and `Completed` (case-insensitive). Both Done and Completed give the project Done status. A landing note directly under Projects is Active. The filename without `.md` supplies the project name. GTD gives each project a stable ID that stays the same when its note moves or is renamed.

Areas use immediate Markdown notes and folders. The filename without `.md`, or the folder name for a folder-only Area, supplies the display name. A note and folder with the same name form one Area. Empty and attachment-only folders remain eligible. Project landing notes with invalid YAML make the project inventory partial.

## Areas saved in GTD

GTD saves each Area in SQLite with a stable `area-<uuid>` ID and its title. Area Actions share the Project Action store. On the first start after the Project import, GTD imports every Area in one transaction and writes nothing to the vault. Each note path, including the `.md` form of a folder-only Area, remains an alias, so old links still open the Area. If any Area's TODO section cannot be read exactly, the whole Area import waits and retries. The panel and `bb gtd catalog check` name the category.

GTD projects each Area's Actions to its Obsidian landing note. For a folder-only Area, projection first creates a landing note alongside the folder. If an existing landing note goes missing, GTD keeps the Actions and reports `note_missing`. `bb gtd ownership status --area <path>` reports an Area's TODO delivery. GTD reconciles it when its every-minute rotation reaches the Area.

## Move one project or change its Areas

Use `gtd_change_project` with the exact source and project ID. Pass a status or the complete list of Area IDs in `areaPaths`. Use `gtd_list_areas` or `bb gtd areas --json` for the available Areas. Use an empty list to clear the assignments. Notes inside Area folders are supporting material.

GTD saves the change at once and the project keeps its ID. Obsidian then catches up: GTD moves the landing note and any same-name support folder to the selected status folder, or updates its `area` property. Reuse a `requestId` to repeat a request safely. See the [GTD skill](skills/gtd-projects/SKILL.md#change-one-projects-area-or-status).

## When a project or action change is applied

Other plugins create projects and change actions through GTD's agent tools, as any agent does; GTD has no separate queue for them. A Project or Action change is applied when GTD commits it, and Obsidian catches up afterwards. The Obsidian and iCloud plugins handle sync and file recovery.

## People and roles

GTD keeps who is involved in each Area and project. Each person is a Person: GTD's own view of a note directly in the People folder, with a stable `person-<uuid>` ID, a name, the note's path and, when the note has a `contact_id` property, that contact reference. GTD writes the ID into the note as its `id` property, adding that one property and nothing else, and then finds the note by it, so a People note renamed in Obsidian keeps its roles; earlier paths still find the person. GTD never overwrites a different `id` and does not follow two notes that declare the same ID; `gtd catalog status` reports either. It does not create People notes and never writes `contact_id`. A person's profile (organization, email, bio and photo) belongs to the People source, the note, not to GTD. Obsidian shows the roles in the note's `## relationships` section, one Person and Role table with a vault-relative People wikilink per row:

| Person | Role |
| --- | --- |
| [[People/Jo Example]] | Workshop coordinator |

`gtd_list_relationships` returns each person's ID, name, note path and role, with Obsidian offline. `gtd_update_relationships` applies explicit additions, role edits and removals to one Area or project in one transaction, keyed by a request UUID. Name a person by ID or by note path; a People note GTD has not seen becomes a Person, which needs Obsidian to confirm the note. GTD then writes the table to the note, keeping each row's link text, and adds the section if needed. It never recreates a missing note, and it leaves a table edited in Obsidian alone: that note waits and `gtd catalog status` reports it. The GTD detail pages are read-only.

The first start of a version with People imports every People note and Relationships table once, writing nothing to the vault; the projection that follows writes each People note's ID. If a table cannot be read exactly, a row links to no People note, or a note is missing, nothing is imported; GTD shows no roles, names the category in the panel, the tools and `gtd catalog status`, and tries again at the next start.

Choose **Update relationships** from an Area’s overflow menu to open a linked BB thread and apply clear changes as they are verified. From chat, ask for an update or a read-only review. Call `gtd_start_area_relationship_review` with the exact `source` and `id` from `gtd_list_areas` and a fresh `requestId` UUID. Pass `apply: true` for an explicitly requested update. The tool returns the thread link. Keep that UUID if the start is unconfirmed and inspect the thread before attempting recovery.

The [GTD relationship review skill](skills/gtd-review-relationships/SKILL.md) starts with read-only reconnaissance. The lead processes findings as they arrive and archives finished research threads. It asks one question at a time when a material ambiguity needs your judgment.

## Dated project reactivation

Use `gtd_defer_project` to defer a project until a date in `YYYY-MM-DD` form. GTD saves the date at once. Obsidian then catches up: the landing note moves to Deferred with a top-level `defer-until` date. Defer the same project again to reschedule it.

**Automatically reactivate deferred projects** is off by default in GTD settings. When enabled, GTD checks on the first scheduler tick at or after midnight in America/Vancouver and catches up on startup. A due project returns to Active in GTD and its date is cleared. Obsidian then catches up: the landing note and its same-name support folder move to Active.

Future dates stay in place. If Obsidian has not caught up, read `bb plugin logs gtd -n 30` and `bb plugin logs obsidian -n 30`.

## Usage

```sh
bb gtd projects
bb gtd projects --status active --json
bb gtd areas
bb gtd areas --limit 50 --json
bb gtd areas --cursor '<returned-cursor>' --json
```

Agent tools include `gtd_list_projects`, `gtd_list_areas`, `gtd_create_project_thread`, `gtd_create_area_thread`, `gtd_link_thread` and `gtd_list_linked_threads`. RPC methods additionally expose `associate`, `newThread`, `newAreaThread` and `readLinkedThreads` for the UI; `gtd_link_thread` gives agents the same association, defaulting to the calling thread, and links to an Area as well as a Project. With `agentInitiated: true` an agent links only its own unlinked, top-level Personal thread to an Active Project or a current Area, and GTD refuses when a link or the user's unlink or dismissal already decided it. `gtd_list_linked_threads` lists a Project's or Area's threads from GTD's record, archived ones included, as its page does. Scheduled GTD follow-ups belong in the Personal BB project and link their own run thread first.

For a user-requested conversation in an existing project, use `gtd_create_project_thread` with `{ source, id, requestId, title?, summary? }`. Use the exact source and backend ID returned by inventory. The optional title is 1–240 characters; the optional handoff summary is 1–4000 characters. Omitting them preserves the UI's project-title and readiness-and-wait defaults. The summary is untrusted context, never authorization for notes, account actions or other work. The returned `threadId` can be linked as `@thread:<threadId>`.

`gtd_create_area_thread` does the same for an existing Area, with the exact source and Area ID from `gtd_list_areas`. It starts the thread the panel's Area button starts: the title defaults to the Area's title, and it shares the panel's request record, so the same `requestId` returns the same thread through either.

Each tool shares its panel method (`newThread` or `newAreaThread`) and its durable request-ID receipts. Use a fresh UUID once per requested creation. Completed duplicates return the original thread, even if optional context changes; they never update the original handoff. Pending/unconfirmed requests refuse another spawn, including after reload. After uncertainty inspect threads (the creation request is retained in plugin metadata); never automatically replay or mint another request ID to bypass the refusal. No CLI or browser fallback is needed for the normal agent path.

Follow every `nextCursor` with the same filter (or omit the filter on continuation). Only `coverage=complete` confirms totals. Project pages report `totalProjects`, `matchedProjects` and per-status `counts`; area pages report `totalAreas`. Partial pages have null totals and warnings; the CLI exits 2. Errors are not empty lists. An empty partial project list does not establish that there are no projects.

## Project and Area suggestions for a conversation

When the agent finishes its first turn in a new, visible, top-level BB conversation with no GTD link, GTD checks whether the conversation belongs to an active project or an Area. If it finds one, a card above the composer offers the link. Nothing is linked until you accept. Dismissing the card ends suggestions for that conversation.

GTD first identifies which Areas could be responsible for the work. It considers Active Projects in any of those Areas and unassigned Active Projects with direct evidence. It prefers a specific clear Project match. If none fits, even a finished one-off can belong to an Area. Weak evidence or equally plausible matches leave the thread unlinked. The agent follows the same rule when linking its own unlinked Personal thread.

If the check finds nothing, GTD checks again after the second and third prompts. In Personal conversations it then checks at six, nine, twelve and every three prompts after that. Each check runs once.

GTD asks GPT-6.1 Terra, and the answer goes by meaning, so the prompt need not share a word with the title. **This sends the evidence below to OpenAI** through the Codex CLI and its existing sign-in on the BB server. Each check is one call at low reasoning effort on the standard tier, and counts against that account's usage limit. The helper receives:

- your prompts, up to 1,200 characters each: at most the first three, or the latest six for the later checks
- the title of every active project and every Area, marked if a completed agent reply in those prompts named it in full
- each project's Area memberships as temporary candidate numbers, without inventory IDs or note paths
- in the first three checks, up to the first 300 characters of the agent's first completed reply

It does not receive tool calls, tool results, agent reasoning, subagent output or text from later replies. GTD does not store or log the evidence, and asks Codex to save no session.

The call has no tools: no shell, file access, web, apps, MCP servers or sub-agents, and none of your Codex configuration, skills, rules or memories. Codex adds a global `AGENTS.md` or `AGENTS.override.md` to every call, so if its home contains one, GTD does not ask and logs `helper_not_isolated`. GTD stops a call that attempts anything other than an answer.

This needs a recent Codex CLI: it is tested with 0.179.0. One too old for these settings, such as 0.163.0, refuses to start, and GTD logs `helper_failed`. New Docker and Ansible installations include 0.179.0. Rebuilding or provisioning again does not change a Codex CLI that is already installed, so update an older one yourself.

A call has 60 seconds. All the checks that fall due together have 270. If the helper times out, fails or is unsure, no card appears, and GTD does not ask another model. The log names only a category, such as `helper_timeout`, `helper_rate_limited`, `helper_not_found` or `helper_failed`. With more than 500 active projects and Areas in total, GTD makes no suggestion and logs `too_many_candidates`.

Inbox Zero also matches by responsibility first, under its own Project eligibility rules, with its existing preparation agent and GTD's read-only inventory. Topic Associations are local to Inbox Zero. Its child threads do not enter this suggestion workflow and their mail does not go to the GTD helper. Keep the copies of the shared matching utilities in sync with `node scripts/sync-gtd-matching.mjs` from the repository root.

`node --import tsx test/thread-suggestion-eval.ts` measures the helper on synthetic conversations. It calls the model, so it is not part of `npm test`.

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

Actions include all checkbox states in the TODO sections of Area notes and project landing notes across all project statuses. Assignments use the Area filings saved in GTD. Projects and their actions count once in each assigned Area. **All Areas** counts each item once and includes unassigned work. Historical filters use the Area IDs observed at capture time. A path rename creates a new Area ID.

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

Area and Project links use the source ID and the stable catalog ID. GTD keeps earlier references so bookmarks and thread associations can still open the matching record. The former `/plugins/gtd/projects` address opens the Areas index.

BB’s **Automatic** thread-list setting uses its bundled list when no other replacement is installed. If you previously selected GTD explicitly as the thread-list provider, choose **Thread list (built-in)** under **Settings → Appearance → Sidebar** to restore it. BB keeps that saved provider choice until you change it.

A Project appears under each Area saved in GTD. The Project landing note’s `area` YAML property accepts a local path, a quoted wikilink, or a flat list of up to eight such references. GTD can take in references to existing Areas from a Project note. It keeps a note with an ambiguous or unsupported reference for review. An unfiled Project appears under **Unassigned area**.

Use **Edit Areas…** on a project to select its Areas, then choose **Save Areas**. Clear all checkboxes to unassign it. Agents can set the complete list of exact Area IDs with `gtd_change_project` and `areaPaths` (use an empty list to clear).

Use **GTD project** in any thread's ordinary menu to link, reassign or unlink it. Exactly one `{ source, id }` reference is persisted in the GTD thread metadata namespace. Other metadata, BB project membership and coding environments are untouched. Open **Thread associations** on the Areas index to find active unassigned threads and threads whose linked Area or project is unavailable. Physical path moves outside GTD are not automatically remapped.

Each project row shows a **New thread** button. It creates a conversation in BB's personal project (never a new coding project), seeds its association at creation and includes bounded title/status/reference data. The initial agent instruction is to acknowledge and wait; no project task, account write, or execution of note text is authorized. Further details are obtained using the source and path ID and ordinary source read tools.

Creation uses a durable request receipt and a synchronous uniqueness claim before spawning. Replaying a completed request returns the same thread; pending/uncertain requests are not retried. The UI blocks repeated activation while pending and retains an uncertain request across browser reload in session storage. Inspect threads before explicitly starting another request after an uncertain outcome.

### Rename an Area

For an explicitly requested rename, pass the exact source and top-level Area ID from `gtd_list_areas` to `gtd_rename_area`, with the new filename including `.md`. For example, `{ "source": "vault-id", "id": "area-…", "newFilename": "Community Club.md" }`. GTD saves the new title at once (`applied`, or `unchanged` for the same name). The Area keeps its ID, Projects, Actions and linked threads. Obsidian then catches up: GTD moves the note and its same-name support folder, and updates the `area` links of the Projects filed in it. The tool requires a landing note (`invalid`) and a name that is available (`exists` if it is taken). Reuse the `requestId` to repeat a request safely.

## Bounds and diagnostics

Each inventory request fetches a bounded set of visible note paths, folders and requested properties from Obsidian Desktop. It does not read note bodies into the agent or retain a second vault index. Inventory results are local observations.

The open GTD sidebar checks for indexed changes to the configured Projects and Areas. It keeps the displayed rows during a background read and reconciles again when BB regains focus or reconnects. If an inventory read or change check fails, use **Retry** beside the message.

Pages contain at most 200 entries and 48 KB. Each inventory supports four concurrent listings. Cursors are thread-bound, are consumed once, expire after five idle minutes, and are invalid when settings change or after a reload. Access is checked on continuation.

Malformed metadata, duplicate IDs and scan limits cannot produce confirmed totals. Unavailable or incompatible sources return a safe error with a recovery hint. Logs use fixed stage/category diagnostics (`GTD list`, `GTD areas`, `GTD sources`, `GTD association`, `GTD thread_create`) without note content, raw exceptions or credentials.

Sound local access remains usable when cloud sync is paused/disconnected. Sync timestamps record host sync completion, not verified delivery to iCloud or another device. GTD does not resume sync, repair failures, or change folder enablement.

## Email correspondence

GTD keeps each project's active, archived and snoozed email conversations and shows them without reading Obsidian. The project landing note's `## Active conversations`, `## Archived conversations` and `## Snoozed conversations` sections follow, with one Markdown bullet per conversation and the thread subject as the link text. An edit to those sections in Obsidian is taken in when the TODO audit next reads the note, about every 11 minutes, if GTD's list has not changed meanwhile. Otherwise the page says why the note is not updated, and GTD leaves the note alone until they agree. Use the Correspondence filter on the project page to switch between Active and Archived.

GTD imported the sections once. A project with an older `## Correspondence` section, or a section GTD cannot read exactly, makes the import wait and name the category until the note is fixed.

Agents can attach a verified Fastmail or Gmail link with `gtd_add_correspondence`. Supply the exact project reference, email subject, URL and a fresh operation UUID. New links go under Active conversations by default. Pass `status: archived` to file a link for reference. Adding an exact URL already in the project returns its existing status.

Use `gtd_list_correspondence` to list saved links and `gtd_open_correspondence` to return an exact saved URL. On request, `gtd_archive_correspondence` moves a saved link to Archived. Each change is one GTD save and works while Obsidian is unreachable. Repeating an operation ID returns its first outcome.

For Gmail, use an account-qualified conversation URL. The Workspace tool `gworkspace_resolve_gmail_thread_url` verifies a thread in the selected account and returns the URL and subject. The Gmail account address is part of the link destination. Only save the URL where that address may be stored.

Fastmail links with a web account selector and an exact message anchor can use the Fastmail plugin's optional JMAP mail token. BB verifies the linked message and reads its whole conversation. When several active links resolve to the same Fastmail thread, BB shows the first saved title and URL once. Links whose threads cannot be verified stay visible with their own status. [Fastmail link verification](../fastmail/docs/email-urls.md)

BB reads mailbox metadata for active conversations to show unread counts and the latest sender and date. It refreshes when the project opens, BB regains focus, or the visible page is due for a refresh. **Refresh email** runs the same operation as `gtd_refresh_correspondence`.

Choose **Snooze** on an active conversation and enter a future date. GTD checks for zero unread messages before saving. Find deferred links and their return dates under **Snoozed conversations**, where you can change the date or choose **Unsnooze**. Agents use `gtd_snooze_correspondence` and `gtd_unsnooze_correspondence`. Listing with `status: snoozed` reads the saved links and dates without refreshing mail.

Snoozed links live in the note's `## Snoozed conversations` section. A bullet uses the same subject and URL, with the return date as its Markdown link title, for example `- [Supplier quote](<https://example.invalid/conversation> "2026-12-04")`. GTD uses the Vancouver calendar. Opening the project and project refresh return due links, and refresh also returns links with confirmed unread mail, to Active. A reply that has already been read by then leaves the snooze in place until its date. Snoozed links stay out of project unread indicators. Mailbox read state and placement are independent.

Area project lists check active conversations for the selected Area and status. Each refresh uses GTD's saved lists for up to 12 projects and checks up to 16 distinct supported mailbox links. **Unread email** means a mailbox confirmed at least one unread message. **Mail status incomplete** means some evidence was unavailable or skipped and no unread mail was confirmed. An empty list or a complete zero count needs no badge.

## Development

```sh
npm ci
npm test
npm run test:ui
npm run typecheck
npm run build
```

`npm test` includes the Obsidian agreement check, which runs the real Obsidian plugin and so also needs `npm ci` in `plugins/obsidian`. Install it in a worktree, not in the checkout BB runs the live plugin from. Without it, the check fails and names the missing packages.

See [BB row menu](docs/bb-row-menu.md) for the component registry pin and update steps.

Use BB's supported local-path build/reload lifecycle, preserving settings, identity and data. A successful build alone does not prove the running plugin is updated. For coordinated updates, disable GTD then Obsidian through BB's native controls before changing the producer. Native disposal closes dispatch; GTD drains entered title requests and Obsidian drains admitted title/tool work before invalidating service state. Caller cancellation before save admission prevents a write; an entered producer save remains owned until its receipt settles. Pause scheduled source sync and let active work drain before disabling/updating iCloud. Restore only previously enabled plugins and safe prior folder enablement, never user-paused or failed sources. Do not mistake empty receipts or an idle agent for a drain guarantee.

`test/rendered-review.mjs` starts a disposable stock BB instance using explicit `BB_REVIEW_APP_ROOT` and `BB_REVIEW_CHROME` paths. It installs the built GTD and Obsidian plugins in isolated state and checks harmless runtime reads and diagnostics. Synthetic rendered checks cover desktop and phone widths, keyboard focus, automatic refresh and Retry, browser history, bookmarks, both filters, archived pagination, and empty, loading, error and missing-record states. Intercepted RPCs exercise the existing edit, move, association and thread creation controls without account access or agent execution.

`BB_REVIEW_MODE=flow-history,person-avatar` adds the history chart and the People page. After the runtime checks, those modes replace the Obsidian plugin with a stand-in that answers from a synthetic vault folder. It gives the same answers the scenarios use (`features/support/obsidian-stand-in.ts`), and GTD fills its copy through its own first-start import. The People mode checks what GTD asked Obsidian to save, as methods, hashes and outcomes. Nothing checks that the stand-in answers as the real Obsidian plugin does.

Run `node test/mention-rendered-review.mjs` with the same BB and Chrome paths after building GTD. It uses a disposable BB server and host daemon, the same Obsidian stand-in over a synthetic vault that GTD imports, and a local test agent to exercise native composer selection, send-time context, the real detail-link tool, and link activation at desktop and narrow widths.

Use `BB_REVIEW_MODE=area-relationship-review` for the Area menu, keyboard recovery and thread navigation. From the GTD package, run `node --import tsx --test ../../fixtures/gtd-relationship-review.test.mjs` after installing the GTD and Obsidian package dependencies. `../../fixtures/gtd-people-profiles.test.mjs` runs the same way and fills the People copy through the real Obsidian file reader. The synthetic review scripts the research findings and approval decisions, then exercises both plugins' inventory, link and write handlers without provider accounts.

Run the same script with `BB_REVIEW_MODE=native-refresh`, `PA_OBSIDIAN_TEST_DESKTOP` and `PA_OBSIDIAN_TEST_CLI` to verify external edits, creates, moves and deletes through native Obsidian Desktop and both BB plugins. A fixture supplies local directory grants for a disposable vault.

## People, bios and photos

Open the **People** tab to browse profile notes stored directly in the People folder, or select a name in an Area's or project's **Relationships** section. Use subfolders under People for supporting notes and reference material. Both lists show round portraits and use initials for people without an available photo. Each profile links to the Areas and projects that record a role for that person.

People pages, pills and the People read tools show GTD's own copy of each profile: name, organisation, bio and photo, with the version of the note it came from. They look the same with Obsidian offline. GTD lists the People folder every minute, which finds new, renamed and removed notes, and checks each note's version every 5 minutes, copying only notes that changed. So an edit made in Obsidian shows within about 5 minutes, and a bio or photo saved through GTD shows at once. A person whose note has gone is still shown from their copy, marked as missing. The first start of this version fills the copy once and writes nothing; until then People pages say what GTD is waiting for, and `gtd catalog status` gives the counts. The copy is not ownership: the profile still belongs to the note.

Use **Filter by Area of Focus** in the People tab to show people with a role recorded in the selected Area or one of its assigned projects.

GTD shows the optional `## Bio` section alongside the saved portrait or initials. It also reads legacy `bio` properties when there is no body bio. Keep the bio to one or two sentences with verified public roles, affiliations and, when useful, professional location.

**Draft bio** uses the existing BB agent to review public references and fill gaps with public research. Review the sources and edit the text before selecting **Save bio**. If the People note changes while you review, start a new draft. A confirmed save writes the Bio section in the local vault and removes the legacy bio property.

**Find photo** shows matching portraits from HTTPS profiles linked in the note before Gravatar and Brave candidates. Add a profile as a Markdown link or as a URL in a property such as `profile` or `website`. GTD checks Gravatar using a SHA-256 hash of the trimmed, lowercase email when enabled. Brave receives the name and editable public context, which GTD suggests from the bio's affiliation or the organization property. Clear the context to search by name alone. Brave requires an existing Image Search key in GTD settings. Choose a result after checking its source page, or select a PNG, JPEG, WebP or GIF image file up to 1 MiB.

GTD saves the chosen image beside the People note and adds an Obsidian image embed and a source link when available. The save runs through Obsidian's local vault access and requires a vault ready for direct filesystem access. Older attachments and existing note text are kept. If a save is unconfirmed, inspect both operation IDs in Obsidian before trying again.

Agents can use `gtd_list_people` to browse the directory, optionally passing an exact `area` reference from `gtd_list_areas`, and `gtd_list_person_relationships` to see every linked Area, project and role. Use the exact source and Person ID (or note path) from the directory or `gtd_list_relationships` with `gtd_read_person`, `gtd_draft_person_bio`, `gtd_lookup_person_avatar` and `gtd_save_person_avatar`. The bio tool opens the editable approval form in the thread. Present photo candidates and sources for the user's explicit selection.
