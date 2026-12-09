# 035 — Run GTD independently of Obsidian

**Status** · Proposed. [Plan 033's production TODO migration](033-gtd-owned-state-production-todo.md#production-rollout-status) is complete. This iteration changes who owns Project status and what GTD needs to run.

## Outcome

Use BB to browse Projects and Next Actions, add or edit Project tasks, and mark a Project Done or reopen it with Obsidian absent. GTD saves the result immediately and keeps the same Project and task IDs across restarts. For an existing installation, a checked import seeds the Project catalog from the current vault. The imported Project and task records belong to the GTD dataset after cutover.

When Obsidian is connected, it shows the resulting state. A user can also deliberately move a Project into a status folder there. GTD accepts that move through its normal status command when it can verify the Project's identity and the move's origin.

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
