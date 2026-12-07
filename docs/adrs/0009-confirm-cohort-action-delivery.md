# 9. Separate the GTD action commit from local delivery

Status: accepted for the disposable cohort in Plan 033 Phase 3.

This decision succeeds [ADR 0008](0008-transfer-responsibility-at-mutation-acceptance.md)
for actions in the explicitly selected cohort. Its legacy handoff still applies
to other commands.

GTD commits the action, its request outcome, the journal and publication intent
in SQLite. Queries see that commit immediately. GTD owns pending delivery after
restart. Obsidian owns the checked note save and its durable receipt. iCloud
owns sync beyond the local save.

An accepted Inbox Zero request is a durable handoff. Its
`mutationOutcome = applied` requires the exact command to have a confirmed local
save or a checked observation that satisfies it without a write. A SQLite
commit can remain pending under that contract. Inbox Zero retains the approved
save-before-archive gate and retries using the same request ID. Previously
applied outcomes survive. Admitted legacy work without a settled result is
fenced at the cohort boundary and needs review.

After a lost save reply GTD uses the operation receipt's previous and saved
hashes to advance its Obsidian baseline. It then interprets the current note
against that baseline, including a human edit that arrived after the save.
An unresolved save or observation prevents another write to that note.

The disposable slice keeps one direct command pending at a time for the
project. A newer observation can change the command's intended field before
delivery. In that case the archive gate stays held.
