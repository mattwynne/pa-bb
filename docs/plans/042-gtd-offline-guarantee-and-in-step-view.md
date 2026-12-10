# 042 — Prove GTD works without Obsidian, and show what is out of step

**Status** · Implemented and passing; review and go-live pending. Continues [041](041-gtd-project-conversations-read-gtd-data.md) under [ADR 0011](../adrs/0011-show-gtd-from-its-own-copy.md), which this slice amends.

## Owner decisions

1. **The offline rule is a test.** Every RPC method, agent tool, mention provider and CLI command is classified as *shows*, *changes GTD* or *needs a source by design*. The table lives in the test support and is printed below. The default suite fails on anything unclassified.
2. **Showing reads GTD only, and a change GTD owns commits before any source call.** The test runs every *shows* entry with Obsidian connected and then refusing every call, and requires the same result and no call. It runs every *changes GTD* entry on two installations over the same notes, one with Obsidian refusing, and requires the same outcome and no call while each change runs.
3. **Named live sources.** BB threads, mail, the mail archive, the naming helper, and commands that read fields GTD does not copy. ADR 0011's amendment records the rule. Entries with a source other than Obsidian also run offline and must not call Obsidian.
4. **Scheduled work is visible.** Each job's last start and finish, coverage count, duration and result category are kept in SQLite and reported by `bb gtd catalog status` and the in-step read. Counts, times and categories only. A job is overdue when it has not finished within three of its intervals. The TODO audit's rotation time is reported. A quiet pass still logs nothing.
5. **Every hold is visible.** Held TODO and Relationships sections show the same status line on their page as Standards and conversations, using the same `notUpdated {id, reason}` shape and one set of words. Every line that waits for the owner ends with what clears it. No category code reaches the panel; the tool returns the code and the words.
6. **One read lists what is out of step.** For the panel and for agents: holds, each with section, plain reason and page link; Projects, Areas and people whose note has gone; and notes in the Projects, Areas and People folders that no entity follows. It has no controls and adds no operations. Requests needing attention stay out of it.
7. **"Agree" means all of it.** The view says GTD and Obsidian agree only when nothing is listed, nothing is waiting to be written, every folder has been listed, and no check is overdue. An overdue check is named in plain words with the time of its last finished run.
8. **The view is noticeable without opening it.** A fifth tab, *Obsidian*, carries a count when anything is listed, waiting to be written for more than a few passes, or overdue, and nothing when all agree.

## Outcome

The owner can see, from GTD alone, whether GTD and Obsidian agree and why not. The offline guarantee is no longer a claim per slice: a new method or tool cannot ship unclassified.

## Design

- **The offline table.** [`features/support/offline.ts`](../../plugins/gtd/features/support/offline.ts) classifies each entry and builds its input from a fixture read from GTD. [`features/offline.feature`](../../plugins/gtd/features/offline.feature) checks that the table and the registrations match, runs the three groups as above, delivers each queued request with Obsidian refusing and requires it applied, checks that every registered agent tool is offered to agents, and runs every CLI command that shows or changes GTD with Obsidian refusing. A command that reaches GTD through a classified method or tool inherits its row. The operator diagnostics `catalog check`, `ownership sync` and `sources` read the vault by design and are not run. The synthetic vault records every call to the Obsidian plugin, answered or refused.
- **The job record.** [`application/checks.ts`](../../plugins/gtd/application/checks.ts) wraps each job's work and stores one row per job in `gtd_job_runs` ([`adapters/check-sqlite.ts`](../../plugins/gtd/adapters/check-sqlite.ts)). The 11 jobs:

  | Job | Interval | Covered |
  | --- | --- | --- |
  | `listings` | 1 min | Contexts and Areas folder entries copied |
  | `projection` | 1 min | entries written or checked |
  | `people_follow` | 1 min | people |
  | `people_versions` | 5 min | people |
  | `standards` | 5 min | Area notes checked |
  | `todo_audit` | 1 min | owner notes read |
  | `conversations` | 1 min | Project notes checked |
  | `imports` | 1 min, until done | imports finished, of 6 |
  | `plugin_requests` | 1 min | — |
  | `reactivation` | 1 min | — |
  | `history` | 1 hour | — |

  Each row keeps the last start and finish, the coverage count, the duration and a result category, and when the job last finished with a result GTD can stand on: complete, held, some notes unread, or not recorded. A run Obsidian refused or left incomplete does not move that time, so it neither counts as a check nor keeps the job from being overdue. A job is overdue when that time is more than three intervals old. The schedules registered inside the flow and request modules are recorded through a view of the plugin API, so those modules are unchanged. What the jobs do and how often they run is unchanged. Until the first imports finish, the jobs that follow them are never overdue; after, the imports are not. The audit rotation is the active owner count divided by the 16 owners read each minute.
- **Folder copies.** GTD already copied the Contexts and Areas listings. It now also keeps the Projects folder listing the TODO audit reads (refreshed at most every 5 minutes) and the People folder listing the People follow reads each minute, in `gtd_folder_note_copies`. No new vault read was added.
- **The in-step read.** [`application/in-step.ts`](../../plugins/gtd/application/in-step.ts) over [`adapters/in-step-sqlite.ts`](../../plugins/gtd/adapters/in-step-sqlite.ts), which only reads. It reports:
  - holds from every failure column, the Relationships tables and the TODO registry (a pending move is `move_pending`);
  - an entity as gone when the projector found its note missing, or when the latest complete listing of its folder lacks it;
  - a note as not followed when it is in a folder copy and no entity follows it. Only notes directly in the Areas folder count; deeper notes are supporting material or child Areas;
  - changes still to write, counted when they have waited more than three minutes;
  - overdue jobs, the time since which every comparison has run, and the audit rotation.

  A gone entity's other holds are not listed separately. `readInStep` (RPC) and `gtd_read_in_step` (tool) return the same value.
- **Words.** [`domain/hold-words.ts`](../../plugins/gtd/domain/hold-words.ts) words every category in a few sentence forms, with the note and the section filled in, and says how each job's last run ended. [`test/hold-words.test.ts`](../../plugins/gtd/test/hold-words.test.ts) reads the categories GTD's code records and fails if any lacks its own words, or if words exist for a category nothing records.
- **The view.** The *Obsidian* tab ([`in-step-panel.tsx`](../../plugins/gtd/in-step-panel.tsx)) is reached like the other views and refreshes each minute while visible. When all agree it says so in one line with the time of the last check. Otherwise it shows overdue checks and waiting changes first, then sections for holds, missing notes and notes GTD does not follow, each row linking to its page. A *Scheduled checks* disclosure says how each job's last run ended and when. The tab count is a small badge read as ", N to check" by a screen reader. When the view cannot be read, the tab shows `?`, read as ", state unknown", and the view says GTD's records could not be read, with Retry.

## Classification

Groups: *shows* reads GTD only; *changes GTD* commits in one GTD transaction with no source call before it; *needs* names the source a command needs by design.

| Kind | Name | Group | Source and reason |
| --- | --- | --- | --- |
| RPC | `readFlow` | shows |  |
| RPC | `listFlowAreas` | shows |  |
| RPC | `readPerson` | shows |  |
| RPC | `readPersonPortrait` | shows |  |
| RPC | `listPeople` | shows |  |
| RPC | `resolvePeople` | shows |  |
| RPC | `listPersonRelationships` | shows |  |
| RPC | `draftPersonBio` | needs obsidian | reads the People note for its links and email, which GTD does not copy, then searches public sources |
| RPC | `savePersonBio` | needs obsidian | saves to the People note, which owns the profile; the copy follows once Obsidian confirms (ADR 0011) |
| RPC | `lookupPersonAvatar` | needs obsidian | reads the People note for its links and email, which GTD does not copy, then searches public sources |
| RPC | `savePersonAvatar` | needs obsidian | saves to the People note, which owns the profile; the copy follows once Obsidian confirms (ADR 0011) |
| RPC | `inventoryRevision` | shows |  |
| RPC | `browseInventory` | shows |  |
| RPC | `resolveProjectReference` | shows |  |
| RPC | `resolveAreaReference` | shows |  |
| RPC | `readAreaMailStatus` | needs mail | asks the mail plugins for unread counts |
| RPC | `findArchivedMail` | needs msgvault | searches the mail archive |
| RPC | `verifyArchivedMail` | needs msgvault | resolves a conversation in the mail archive |
| RPC | `addCorrespondence` | needs mail | checks the conversation with the mail plugin before saving it |
| RPC | `inspectReviewCorrespondence` | shows |  |
| RPC | `readCorrespondence` | shows |  |
| RPC | `readCorrespondenceStatus` | needs mail | asks the mail plugins for unread counts |
| RPC | `refreshCorrespondence` | needs mail | asks the mail plugins for unread counts, then returns due conversations in GTD |
| RPC | `changeCorrespondenceSnooze` | needs mail | a snooze needs the mail plugin to confirm no unread messages |
| RPC | `listContexts` | shows |  |
| RPC | `requestProjectCreation` | changes GTD |  |
| RPC | `addAction` | changes GTD |  |
| RPC | `changeAction` | changes GTD |  |
| RPC | `mutationOutcome` | shows |  |
| RPC | `mutationCommitState` | shows |  |
| RPC | `listActions` | shows |  |
| RPC | `browseActions` | shows |  |
| RPC | `readNoteActions` | shows |  |
| RPC | `readRelationships` | shows |  |
| RPC | `changeNoteAction` | changes GTD |  |
| RPC | `suggestActionProjectName` | needs model | asks the naming helper for a name |
| RPC | `createProjectFromAction` | changes GTD |  |
| RPC | `undoActionProjectRemoval` | changes GTD |  |
| RPC | `readAreaActions` | shows |  |
| RPC | `changeAreaAction` | changes GTD |  |
| RPC | `readAreaStandard` | shows |  |
| RPC | `saveAreaStandard` | changes GTD |  |
| RPC | `listProjects` | shows |  |
| RPC | `listAreas` | shows |  |
| RPC | `createProject` | changes GTD |  |
| RPC | `associate` | needs bb | the link lives in BB thread metadata |
| RPC | `readThreadLinks` | needs bb | the link lives in BB thread metadata |
| RPC | `readThreadSuggestion` | needs bb | reads the thread to suggest a Project |
| RPC | `decideThreadSuggestion` | needs bb | the link lives in BB thread metadata |
| RPC | `changeProject` | changes GTD |  |
| RPC | `newAreaThread` | needs bb | starts a BB thread |
| RPC | `startAreaRelationshipReview` | needs bb | starts a BB thread |
| RPC | `newThread` | needs bb | starts a BB thread |
| RPC | `startActionThread` | needs bb | starts a BB thread, then marks the Action in progress in GTD |
| tool | `gtd_read_flow` | shows |  |
| tool | `gtd_list_flow_areas` | shows |  |
| tool | `gtd_draft_person_bio` | needs obsidian | reads the People note for its links and email, which GTD does not copy, then searches public sources |
| tool | `gtd_read_person` | shows |  |
| tool | `gtd_list_people` | shows |  |
| tool | `gtd_list_person_relationships` | shows |  |
| tool | `gtd_lookup_person_avatar` | needs obsidian | reads the People note for its links and email, which GTD does not copy, then searches public sources |
| tool | `gtd_save_person_avatar` | needs obsidian | saves to the People note, which owns the profile; the copy follows once Obsidian confirms (ADR 0011) |
| tool | `gtd_read_area_standard` | shows |  |
| tool | `gtd_save_area_standard` | changes GTD |  |
| tool | `gtd_list_relationships` | shows |  |
| tool | `gtd_update_relationships` | changes GTD |  |
| tool | `gtd_list_actions` | shows |  |
| tool | `gtd_add_action` | changes GTD |  |
| tool | `gtd_edit_action` | changes GTD |  |
| tool | `gtd_delete_action` | changes GTD |  |
| tool | `gtd_list_correspondence` | shows |  |
| tool | `gtd_open_correspondence` | shows |  |
| tool | `gtd_archive_correspondence` | changes GTD |  |
| tool | `gtd_add_correspondence` | needs mail | checks the conversation with the mail plugin before saving it |
| tool | `gtd_snooze_correspondence` | needs mail | a snooze needs the mail plugin to confirm no unread messages |
| tool | `gtd_unsnooze_correspondence` | changes GTD |  |
| tool | `gtd_refresh_correspondence` | needs mail | asks the mail plugins for unread counts, then returns due conversations in GTD |
| tool | `gtd_browse_area_targets` | shows |  |
| tool | `gtd_defer_project` | changes GTD |  |
| tool | `gtd_change_project` | changes GTD |  |
| tool | `gtd_rename_area` | changes GTD |  |
| tool | `gtd_list_contexts` | shows |  |
| tool | `gtd_browse_actions` | shows |  |
| tool | `gtd_resolve_detail_link` | shows |  |
| tool | `gtd_start_area_relationship_review` | needs bb | starts a BB thread |
| tool | `gtd_start_action_thread` | needs bb | starts a BB thread, then marks the Action in progress in GTD |
| tool | `gtd_suggest_action_project_name` | needs model | asks the naming helper for a name |
| tool | `gtd_create_project_from_action` | changes GTD |  |
| tool | `gtd_restore_converted_action` | changes GTD |  |
| tool | `gtd_create_project_in_area` | changes GTD |  |
| tool | `gtd_create_project` | changes GTD |  |
| tool | `gtd_create_project_note` | changes GTD |  |
| tool | `gtd_prefix_project_emoji` | needs model | asks the naming helper for an emoji, then renames the Project in GTD |
| tool | `gtd_list_projects` | shows |  |
| tool | `gtd_list_areas` | shows |  |
| tool | `gtd_create_project_thread` | needs bb | starts a BB thread |
| tool | `gtd_link_thread` | needs bb | the link lives in BB thread metadata |
| tool | `gtd_read_thread_suggestion` | needs bb | reads the thread to suggest a Project |
| tool | `gtd_decide_thread_suggestion` | needs bb | the link lives in BB thread metadata |
| mention | `project` | shows |  |
| mention | `area` | shows |  |
| RPC | `readInStep` | shows |  |
| tool | `gtd_read_in_step` | shows |  |
| CLI | `catalog status` | shows |  |
| CLI | `catalog check` | needs obsidian | operator diagnostic: compares every note with what GTD would write |
| CLI | `ownership status` | shows |  |
| CLI | `ownership sync` | needs obsidian | operator diagnostic: checks owner identities in the vault and reconciles pending TODO delivery |
| CLI | `mutations needing-attention` | shows |  |
| CLI | `sources` | needs obsidian | operator diagnostic: lists the vaults the Obsidian plugin connects |
| CLI | `actions list` | shows | as `gtd_list_actions` |
| CLI | `actions add` | changes GTD | as `gtd_add_action` |
| CLI | `actions edit` | changes GTD | as `gtd_edit_action` |
| CLI | `actions delete` | changes GTD | as `gtd_delete_action` |
| CLI | `contexts` | shows | as `gtd_list_contexts` |
| CLI | `actions browse` | shows | as `gtd_browse_actions` |
| CLI | `prefix-project-emoji` | needs model | as `gtd_prefix_project_emoji` |
| CLI | `prefix-active-projects` | needs model | asks the naming helper for emoji, then renames Projects in GTD |
| CLI | `area-targets` | shows | as `gtd_browse_area_targets` |
| CLI | `areas` | shows | as `gtd_list_areas` |
| CLI | `projects` | shows | as `gtd_list_projects` |

## Known gaps

- **A new Project note can take 5 minutes to appear as not followed, and a deleted one 5 minutes to appear as gone,** because the Projects folder copy comes from the TODO audit's cached listing. A restart lists it at once.
- **A held Standard clears up to 5 minutes after the note is changed to match,** because Standards are re-read by the 5-minute version check.
- **People notes no entity follows** arise only when two notes name one person: every other People note becomes a Person on the next pass.
- **`plugin_requests`, `reactivation` and `history` are recorded as run, with the outcome not recorded,** and no coverage count. Their ticks log and swallow their own failures, and this slice does not change what jobs do. The view says so in words.
- **The TODO audit and the projector catch Obsidian's failures inside each note,** so their runs record `complete` or `held` while Obsidian refuses. Those failures appear as holds on the notes, so the view does not say GTD and Obsidian agree.
- **Request deliveries started by a new request, outside the minute's schedule, are not recorded.** The scheduled run that follows is.
- **Changes waiting to be written are counted from when this GTD process first saw them,** so a restart starts their clock again. A restart cannot make the view report a change as waiting longer than it has.
- **The mention providers' search and resolve are run through the fake host's registrations,** not through BB's composer.
- **The bio and photo commands need Obsidian by design** until GTD copies a person's links and email. The copy holds no email today.
- **A role for a People note GTD has not listed** needs Obsidian to confirm the note exists. With Obsidian refusing, it is refused plainly and saves nothing; the offline scenarios cover it.

## What this slice changed in the product

The brief said this slice changes no operation. No operation changed, but one behaviour of the Project page did.

- **Conversation controls during an email refresh.** The rendered review found the defect. The Project page refreshes email after a save, on returning to the tab, and every 5 minutes. During each refresh it disabled every conversation control: Snooze, Change date, Unsnooze, Save and the Find and attach search. A click on one of them did nothing, and a keyboard user's focus on one was dropped to the page. The controls are now disabled only while a change saves; GTD already handles a change made during a refresh. A refresh asked for during another runs after it, so a save is always read back. A UI test fails without the fix.
- Snooze dates were also checked at 6:30 pm in Vancouver, when UTC is already the next day. GTD, the panel's handler and its date field all use Vancouver's day; scenarios and a UI test cover it. The rendered review's own dates now follow Vancouver's day too.

## Not in this slice

- Any operation that changes something; the view has no controls besides Refresh.
- Splitting `server.ts` or the ownership adapter.
- Changes to the Obsidian plugin, or to what the scheduled jobs do or how often they run.

## Size

Non-test GTD source (`.ts`/`.tsx`) was 13,412 lines before this slice and 13,926 after (+514), against a target of 450, including the page fix above (+4). CSS adds 15.

- **Added:** the in-step read and its store (+149), the view and tab, with the shared polling hook, the error state and the scheduled checks disclosure (+125), the job record and its store (+92), the hold words and job outcome words (+66), `server.ts` wiring (+39, after deleting two dead helpers), folder copies (+34), the contract (+19), page lines (+5).
- **Removed:** the two local hold-word maps (−16), and in the ownership adapter the dead projection-path helper, net of the listing hook and the undelivered read (−3).
- **Above the target:** the error state and `?` marker (+6), job outcome words and the disclosure that shows them (+10), the last good finish behind the review's fix (+5), and the polling hook shared by the tab and the view (+20, which replaced two copies). Each was asked for after the budget was set.

## Acceptance

- [`features/offline.feature`](../../plugins/gtd/features/offline.feature): 7 scenarios on SQLite, as described above.
- [`features/in-step.feature`](../../plugins/gtd/features/in-step.feature): agreement; one hold on each section listed and shown on its page; a hold leaving the list; gone and unfollowed notes; a folder Area and a child Area not reported gone; two People notes naming one person; waiting changes; overdue checks; the job record in catalog status, across a restart; a quiet pass logging nothing.
- [`test/hold-words.test.ts`](../../plugins/gtd/test/hold-words.test.ts): words for every recorded category, and no words for categories nothing records.
- The in-step feature also covers a check Obsidian refuses: the last check time does not move and the listing and People checks become overdue.
- **Rendered review** ([`test/rendered-in-step.mjs`](../../plugins/gtd/test/rendered-in-step.mjs)), in a disposable BB with synthetic results in the contract's shape, at 1280 and 390 pixels: the tab reached by Tab and opened by Enter, focus on the heading, the agreeing line and the scheduled checks opened by keyboard, one hold of each section with links reached by Tab, missing and unfollowed notes, a list of 60 long names, the error state with `?` and Retry, and the Project page's status lines. The tab is read as "Obsidian, 12 to check" or "Obsidian, state unknown". Modes that need Obsidian Desktop were not run.
