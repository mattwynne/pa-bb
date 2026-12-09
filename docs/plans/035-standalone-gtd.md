# 035 — Run GTD independently of Obsidian

**Status** · Implementation rehearsed in disposable BB. Live cutover requires separate authorization. [Plan 033's production TODO migration](033-gtd-owned-state-production-todo.md#production-rollout-status) is complete. This iteration changes who owns Project status and what GTD needs to run.

## Outcome

Use BB to browse Projects and Next Actions, add or edit Project tasks, and mark a Project Done or reopen it with Obsidian absent. GTD saves the result immediately and keeps the same Project and task IDs across restarts. For an existing installation, a checked import seeds the Project catalog from the current vault. The imported Project and task records belong to the GTD dataset after cutover.

When Obsidian is connected, it shows the resulting state. A user can also deliberately move a Project into a status folder there. GTD accepts that move through its normal status command when it can verify the Project's identity and the move's origin.

> Superseded by [036](036-gtd-projects-normal-update.md): GTD does not read Project moves back from Obsidian.

## Architecture

- **GTD commands and queries own GTD state.** BB, agent tools, and jobs use the same application interfaces. Commands and queries for the migrated workflows take stable GTD IDs and use GTD's own authorization. Preserve existing path-based references at the boundary and resolve them to stable IDs where the binding is known.
- **Storage is required.** Keep SQLite as the production store and reuse the existing task identities, transactions, and request outcomes. A status change, its outcome, and any needed delivery work commit together. Any future storage implementation must preserve those guarantees.
- **Integrations are optional.** Put file paths, Markdown, folder rules, provider grants, receipts, and delivery retries behind the adapter. With zero adapters the same commands and queries run against GTD storage. Use the existing Obsidian integration first and keep the interface in GTD terms. A Logseq or plain-files integration can provide a view or submit supported edits. An AT Protocol integration could publish explicitly selected data. Each can implement just the operations it supports.
- **Keep intent and delivery separate.** A receipt for an outbound move can update the confirmed file location for the matching Project and operation. It leaves the GTD status alone. A notification about a manual move prompts a check. Only verified, independent user intent becomes a status command. Ambiguous observations stay available for review.

## Iteration

1. **Run the ordinary Project and task routes with no Obsidian.** Seed a minimal SQLite Project catalog from generated data through a repeatable import. Read it through the existing Project list, Project detail, and Next Actions. Route ordinary Project task edits and Done/reopen through the GTD store. Prove restart behavior in disposable BB without the Obsidian plugin or a connected vault.
2. **Connect the existing Obsidian view.** Reuse the current checked move and save paths for delivery after a local commit. Record confirmed locations separately. Verify retries after interrupted delivery and accept a verified manual status move through the same command. Keep direct Markdown TODO editing outside this iteration.
3. **Rehearse an upgrade before switching authority.** Upgrade a disposable copy with generated data in the current production format. Verify imported IDs, task lists, Project statuses, existing BB links, and recorded outcomes. Keep existing Inbox Zero approval semantics, including the requirement for a confirmed local save where a user approved that condition. Record the outcome of the rehearsal before proposing a live cutover.

This iteration covers the Project lifecycle of Done and reopen and ordinary Project task work. Project creation, deferral and its scheduled reactivation, Area task independence, People, and correspondence need their own end-to-end coverage before claiming the whole GTD system can run standalone. Additional adapters are follow-on work.

## Acceptance checks

- With no Obsidian plugin or vault, list a Project and its tasks, add or edit and complete a task, mark the Project Done, and reopen it through supported BB routes. Restart BB and verify status, tasks, and IDs. Exercise the same outcomes through the supported agent tools.
- With the adapter connected, interrupt the move after the note moves but before its support folder follows. GTD keeps serving its committed state. On restart the adapter resumes the unfinished work or reports that the move needs attention.
- Commit Done, then reopen before the Done receipt arrives. A late or duplicate receipt records the matching delivery and leaves the Project Active. The adapter uses the confirmed physical location to plan the remaining update.
- Move the same Project manually into a recognized status folder and verify that one normal GTD status command is recorded. A replay or a second note with the same ID cannot apply another change.
- A Project imported from the previous version retains its IDs and references. A save-gated Inbox Zero approval still waits for the exact save and archives once.

## Disposable upgrade rehearsal

The rehearsal starts with the exact Plan 033 production source at
`7017903189242bd1dd03a36f404abadfc7096a72`. It creates a generated vault and
an owned Project, applies an Inbox Zero task request, and links a BB thread.
It then copies the stopped BB data directory and starts the candidate on
that copy. Before import, the candidate still serves the Plan 033 routes.

On the disposable server, set `PA_GTD_STANDALONE_REHEARSAL=1` for the reviewed
import. `bb gtd standalone import` checks the selected vault, declared IDs,
exact landing-note and TODO evidence, scope, and unsettled writes. Pass the
returned revision with `bb gtd standalone import --revision <revision>`.
A changed revision holds import. Repeating the applied revision returns the
recorded result. SQLite retains the Plan 033 task rows and mutation outcomes,
and associates each imported path and task generation with the stable Project ID.
It also retains settled legacy move outcomes from the exact imported scope.
Agents and Inbox Zero can read the original outcome by plan ID after restart
or after Obsidian disconnects. Pre-import plans remain fenced from dispatch.
The catalog reopens from its committed import on restart.

After import, the existing BB panels and agent tools read the same SQLite
Project state. Mark as done and Reopen project commit status in GTD. The
Obsidian adapter tries the remaining delivery from the last confirmed path.
It retains the original note and companion operation IDs during interruption.
A matching late receipt updates delivery evidence. If the desired status
has changed, the next delivery starts from the confirmed destination.
The stable Project ID and its established path aliases continue to resolve
BB thread links after either kind of move.
`gtd_check_project_change` accepts the request ID or the adapter plan ID.
A definitive Obsidian refusal keeps its plan ID and pauses retries for that
status. After addressing the cause, use `gtd_check_project_change` with the
refused plan ID and `finishLinks: true` to recheck the current path and TODOs.
GTD prepares a fresh move only if delivery is still needed. The old refusal
remains readable. `bb gtd standalone sync` checks pending delivery in a
rehearsal.

> Superseded by [036](036-gtd-projects-normal-update.md): the verified inbound move and the Inbox Zero save gate below no longer apply to GTD-owned Projects.

For a deliberate move in Obsidian, use its checked Desktop move tool with
`gtdStatusChange: true`, an exact operation ID, and the note's complete
pre-move hash. Use the same intent option for a companion folder move.
Obsidian records the explicit origin and notifies GTD. GTD rechecks the live
receipt, exact imported identity, source and destination, and any competing
work before it records the move. A proof that has already been recorded
leaves both Project path records unchanged, including when the audit
discovers it without an operation ID. When a fresh proof moves the note
before GTD has dispatched its own move, GTD checks and records the physical
location, preserves the latest committed GTD status, and queues only the
remaining projection. Ordinary local TODO edits follow the Project if
the destination still matches the saved TODO baseline. Uncertain saves
and save-gated work hold the rebind. Use
`gtd_accept_obsidian_project_move` with the exact operation IDs to check an
unsettled notification. The provider checks for later recorded moves touching
either endpoint and requires the same destination file version it captured at
the explicit move. A file-explorer move, sync observation, or an unmarked
tool move has no verified user origin in this iteration. GTD holds that
observation for inspection. An external round trip of the landing note
invalidates the old proof when the local filesystem reports the changed
file version. The rehearsal covers direct renames of the landing note.
There is no event-history guarantee for arbitrary external vault changes or
filesystems that cannot supply a usable move witness.

An edit or an Obsidian link rewrite can change the note's version before
intake. A companion folder change can also invalidate its witness. GTD
holds these moves. The original operation ID cannot be retagged. Where
the note and any companion can be safely restored to their verified source
paths, check their identity, contents and pending work before making a
fresh explicit move with new IDs. Keep ambiguous states held for inspection.
The Desktop rehearsal does not cover link rewrites within the landing note.

Inbox Zero can resolve a previously recorded Project path to the imported ID.
A save-gated approval waits for its confirmed Obsidian save even while the task
is visible in GTD. The ordinary task controls can commit additional changes
locally while the adapter has work to deliver.

### Verification

- Stock BB 0.50.1 upgraded a generated copy with four Projects covering Active,
  Deferred, Someday and Done. It preserved the existing task IDs, BB bookmark,
  linked thread, earlier applied request and historical move receipt. The
  prior Done receipt stayed readable after a later reopen and after Obsidian
  removal. An unapplied pre-import plan stayed fenced. With Obsidian removed,
  it exercised Project lists, Project detail, Next Actions, task add/edit and
  completion, and Done/reopen through the rendered panels and actual BB agent
  tools. The rendered checks ran at 1280 and 390 pixels and exercised keyboard
  controls. A restart preserved the task list, IDs and status.
- The same stock-BB fixture reattached a generated file-backed peer and held
  the Done receipt after the note moved, with the companion still at its
  original location. Reopen committed before the receipt arrived. Restart
  resumed the original companion step and then returned both paths to Active.
  A duplicate identity held manual intake and replay of the accepted move
  produced one status command. The audit also received an old origin without
  an operation ID and kept both path bindings usable. It reconciled competing
  physical and GTD moves while retaining a local TODO edit, and cleared the
  delivery when the physical and GTD targets matched. A definitive refusal
  produced no new receipt across repeated syncs, then recovered through an
  explicit check of the refused plan. Agent checks rejected mismatched
  receipts and a success receipt supplied for the refused plan. An
  uncertain save-gated approval held a subsequent rebind with its
  original save operation intact.
- A separate managed Obsidian Desktop test used checked note and companion
  moves, a delayed Done receipt, and actual Inbox Zero review execution with
  synthetic mail. It also withheld the explicit move notification across a
  recorded and a filesystem round trip. The old physical receipt still
  matched the same note and bytes. GTD held the superseded intent. The
  approval used an old Project path, waited for its original save operation,
  then archived once after the save was confirmed.

Run the stock rehearsal from `plugins/gtd` with the plugin dependencies
installed and `BB_REVIEW_APP_ROOT` and `BB_REVIEW_CHROME` pointing to stock BB
and the Chromium executable.

```sh
node test/standalone-rehearsal.mjs
PA_GTD_TEST_NATIVE=1 node --import tsx --test test/standalone-native.test.js
```

The native check also needs the Obsidian and Inbox Zero plugin dependencies
and managed Desktop support. The import holds catalogs with ambiguous IDs,
unsettled writes, or unsupported TODO sections. A live migration must first
establish eligibility and review recovery for its actual data. Before a
cutover, rehearse restoring consistent copies of the GTD and Obsidian BB
stores and matching vault state with compatible builds. The Plan 033
GTD binary has no verified rollback path for an imported catalog. The
earlier Obsidian binary rejects the new explicit-move witness in stored
receipts, so rolling back binaries in place after these writes would break
receipt reads. This rehearsal retains the original copy and verifies the
forward upgrade only.
