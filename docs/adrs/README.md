# Architecture decision records

These records explain consequential choices and their trade-offs. Keep superseded
records so their original reasoning remains discoverable. Implementation tasks and
migration sequences belong in [plans](../plans/README.md).

| ADR | Status | Decision summary |
| --- | --- | --- |
| [0001 — Provision rclone as a BB host dependency](0001-provision-rclone-on-the-pa-host.md) | Accepted | Provision stock rclone separately from the iCloud plugin; the host owns installation and the plugin owns sync behaviour and user state. |
| [0002 — Release PA components explicitly through one shared pipeline](0002-component-releases.md) | Historical; updater retired | Originally required explicit component releases; current [local-path development](../../CONTRIBUTING.md#local-path-development) uses stock BB and normal Git without a mandatory release stage. |
| [0003 — Adopt a hexagonal (ports-and-adapters) architecture for all plugins](0003-layered-hexagonal-testing.md) | Accepted | Keep all business logic and domain models in the core, with thin adapters and fast core tests. |
| [0004 — Use Workspace MCP behind a thin Google Workspace plugin](0004-google-workspace-mcp.md) | Accepted | Delegate Drive, Docs, Sheets, Calendar and Gmail to upstream; keep Google authentication in BB and build confident software without extra approval or recovery frameworks. |
| [0005 — Give each Obsidian vault index one writer](../../plugins/obsidian/docs/adr/0005-one-actor-per-vault-index.md) | Accepted | A per-vault actor serializes refreshes and publishes immutable metadata snapshots so readers never observe a partial update. |
| [0006 — Queue bursts of Workspace token validation](../../plugins/google-workspace/docs/adr/0006-queue-workspace-token-validation.md) | Superseded by [0007](../../plugins/google-workspace/docs/adr/0007-limit-workspace-calls-in-bb.md) | Use a bounded queue in the upstream verifier and report overload separately from invalid credentials. |
| [0007 — Limit concurrent Google Workspace calls in BB](../../plugins/google-workspace/docs/adr/0007-limit-workspace-calls-in-bb.md) | Accepted | Bound concurrency in BB and use the pinned server’s configurable validation pool with caching off. |
| [0008 — Transfer responsibility at mutation acceptance](0008-transfer-responsibility-at-mutation-acceptance.md) | Accepted; scoped successor [0009](0009-confirm-cohort-action-delivery.md) | Give GTD durable ownership at acceptance, preserve approved archive gates, and keep persistence and cloud sync with Obsidian and iCloud. |
| [0009 — Separate the GTD commit from local delivery](0009-confirm-cohort-action-delivery.md) | Accepted for the disposable cohorts; succeeds [0008](0008-transfer-responsibility-at-mutation-acceptance.md) within that scope | Commit authoritative commands in SQLite and preserve the save-before-archive gate with exact local delivery evidence. |
| [0010 — Apply GTD-owned Project changes at commit](0010-apply-gtd-project-changes-at-commit.md) | Accepted | A Project command in the GTD SQLite catalog is applied at commit; Obsidian is a projection. |
| [0011 — Show GTD from its own copy](0011-show-gtd-from-its-own-copy.md) | Accepted | Everything GTD shows comes from its own SQLite copy, refreshed in the background; a copy of source-owned data is not ownership. |
| [0012 — A note can show part of a list GTD owns](0012-note-shows-part-of-a-gtd-list.md) | Accepted | Comparisons with the note are made against what GTD last showed there; nothing GTD holds outside it is changed by the note. |
| [0013 — Take in a TODO edit without guessing](0013-take-in-a-todo-edit-without-guessing.md) | Accepted | An edit to a TODO section is the owner's. Where GTD cannot match old actions to new lines it does not guess: an unchanged old action goes as a deleted line does, one GTD changed is kept and written back, and new lines are new actions. |
| [0014 — One operation for every front door](0014-one-operation-every-front-door.md) | Accepted | Each user operation is one function in `application/`; every front door parses, calls it and formats, and any difference between doors lives only in the format step. Answer tests through the registered doors come first. |
