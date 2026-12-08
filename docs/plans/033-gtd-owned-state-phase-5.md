# 033 Phase 5 — Generated cohort recovery rehearsal

Phase base `4acf51a63f74594bf910291e59cc989978c38e53`. Review fix base `448b305939a208816ed464e1ee232e9b90924100`. The rehearsal covers the generated Phase 4 Project and Area, their flat action lists, reviewed Context and People notes, role tables and saved Project correspondence. Only GTD changed. [Plan 033](033-gtd-owned-state.md) · [Phase 4 report](033-gtd-owned-state-phase-4.md) · [ADR 0009](../adrs/0009-confirm-cohort-action-delivery.md)

## Run the rehearsal

1. Activate the full generated cohort in a disposable instance and run `bb gtd cohort backup`. The compatible manifest requires owned inventory, Project and Area actions, People and correspondence. SQLite's online backup captures the authority values, journals, bindings, aliases, request outcomes, checkpoints and pending deliveries at a consistent boundary. The original remains active. GTD adds the recovery fence to the copy, checks SQLite integrity, flushes the file, renames it to `recovery.db` and flushes the containing directories. The CLI returns the path and a distinct `recoveryId`.
2. Keep the copy private. It lives beside the plugin database in a mode-0700 directory with a mode-0600 file. GTD applies no automatic expiration. The operator manages retention. Keep a separately protected copy if recovery must survive loss of the BB data directory. The published file is standalone and opens without the source WAL. A leftover `staging.db` is incomplete evidence.
3. Before GTD first loads in a fresh disposable BB data directory, copy the checked backup to `<dataDir>/plugins/gtd/data.db`. Use the original reviewed manifest and select its exact vault and folders. Run `bb gtd cohort recovery-status` to read the fence and whether the owned delivery ledger has pending work without querying Obsidian. Run `bb gtd cohort recover` to check the bound vault and inspect retained receipts. Both commands report `state: fenced`. A zero exit code confirms that the command ran. Revision or receipt holds appear in the result.

Recovery matches the backed-up delivery and its saved operation ID, vault and note binding to the provider's exact receipt. The receipt must attest to a local save from the checked predecessor. For an action it advances the baseline to the receipt's saved hash and the prepared action list. For a correspondence write it also requires the backed-up preview's saved hash and sections. A later observation is compared with that receipt-derived baseline. If the current revision differs, recovery reports `newer_or_unconfirmed_revision` and holds it without importing it as a new GTD command. It checks both owners and the reviewed Context and People revisions for a consistent observation. Completed Project creations still participate in identity checks and do not count as pending catalog work.

`receipt_not_found` means the exact read returned no receipt. This can reflect absent or expired evidence, including legacy Obsidian receipts outside their roughly 30-day retention window. Recovery cannot infer which from a null result. Provider unavailability, a retained uncertain or refused receipt, or contradictory save evidence also holds the attempt. Repeated inspection does not replay a save. Unprepared deliveries, moves, pending creations and other catalog deliveries remain held where receipt coverage is incomplete.

## Rehearse a sealed handover

Use two disposable BB data directories on one host, the same reviewed generated cohort manifest, and the same quiet synthetic vault. Keep the original GTD database intact on local storage. Use the GTD code from this rehearsal on both sides throughout the handover.

1. On the active original, run `bb gtd cohort seal`. A successful seal records its ID durably and reports `admissionMayContinue: true`. The current runtime can still accept work. Run `bb plugin reload gtd --json` and wait for it to finish draining and reloading GTD. Confirm `bb gtd cohort recovery-status` reports the same seal ID and `state: fenced`. Approval RPCs now return retryable conflicts.
2. On the fenced original, run `bb gtd cohort final-backup`. The published SQLite copy includes admissions through the drain. The command holds on unresolved legacy admissions. Save the returned path and recovery ID. Keep the published backup private and intact, and copy it into the fresh disposable data directory as in the inspection rehearsal.
3. On the restored instance, select the exact reviewed vault and folders, then run `bb gtd cohort resume --original /absolute/path/to/original/plugins/gtd/data.db`. This command checks the selected scope, vault identity, note revisions and delivery evidence again. Promotion requires settled admissions, matching vault checkpoints and an unchanged candidate. The full logical SQLite snapshot must match on both the sealed original and the candidate, including request records and intent. Keep the vault quiet through the reload.
4. On `state: reload_required`, run `bb plugin reload gtd --json` on the restored instance. GTD opens normal routes for the claimed file only when the reviewed manifest and selection match at startup. If settings drift, restore the reviewed selection and reload again. Historic approvals can retry with their original request IDs. The original remains permanently fenced for that seal after the claim.

The original records the claim before the target records permission to reopen. After an interruption between those commits, run the same resume command against the same target file and original. GTD binds the claim to both files' local identities. A second copy, an altered snapshot, a replaced original or a cancelled seal cannot open normal routes. Keep both database files at their original identities during the handover.

`cohort recover` still reports the Phase 5 evidence and can settle an exact retained receipt in a fenced copy. A copy changed by settlement stays available for inspection. If pending work or revision holds prevent promotion, preserve that evidence. Before anyone claims the seal, `bb gtd cohort unseal` followed by the supported GTD reload returns to the original so its normal workflow can settle outstanding work. A new seal and final backup then capture the settled checkpoint. A promoted database supports normal GTD operation and ordinary inspection backups. A second planned handover from that promoted database remains outside this slice.

This rehearsal uses the intact same-host original to establish the admission boundary. Host loss and replication remain outside its scope. Return to legacy stays gated on freezing admissions, accounting for commands and effects, proving field and identity parity through the legacy reader, and preserving SQLite-only records.

## Verified recovery and rollback hold

- The file-backed fixture compared every backed-up table row with the source checkpoint. The copy preserved the reviewed rename alias, both pending owners, SQLite-only request and journal records, and checked baselines. It settled the retained correspondence receipt after the Project note changed. It held an unavailable Area receipt and settled it after reopening when the provider returned it. A separate copy held missing correspondence receipt evidence against both pre-save and projected bytes.
- The action regression delivers a backed-up Project action on the original authority, then delivers a later action on the same note. The copy holds the later receipt when it is supplied for the original request, and holds explicit uncertainty and refusal. With the exact original receipt, it settles only that request, stores its saved hash and action list, and holds the later revision. The catalog regression opens a backup with a completed Project creation and verifies that the checkpoint revisions match.
- The stock BB cold restore uses the exact checked backup, verified byte-for-byte before first load. The synthetic Inbox Zero peer retries the backed-up action, a different request accepted after the backup, and a never-admitted request. All get a retryable RPC conflict before and after the original receipt settles locally. Outcome and exact-link approval checks stay held. The restored host registers only recovery CLI commands and RPC refusals for these existing consumer contracts. Agent tools, ordinary operations, schedules, imports and publication remain fenced.
- The original authority can admit work beyond the backup, and the restored copy cannot enumerate those admissions or effects from the available records. Matching note revisions establish agreement at the observation, even if an unseen command had no file effect. Positive resumption and a legacy retry after resumption were therefore outside the verified scope. Return to the legacy owner requires frozen admissions, accounted-for commands and effects, field and identity parity through the legacy reader, and preservation of SQLite-only records. A coordinated caller generation fence could distinguish fresh submissions. This rehearsal establishes neither condition.

The stock run used recovery ID `c99d141b-ea85-4833-bafc-9d70ab43109d` and verified backup SHA-256 `4a7d3f208167cdf1a58a00f52dac04f79fb4b4aae432cc3c12405cd6fe5e05b7`.

| Synthetic request ID | Original authority | Restored submission and outcome check, before and after settlement |
| --- | --- | --- |
| `ce67ffaa-bbc1-43a3-b99a-9ecf3f118ace` | Admitted before backup, then applied | HTTP 409 `conflict` |
| `0db79e23-9371-4a98-90cb-06b17fa5c4ef` | Admitted and applied after backup | HTTP 409 `conflict` |
| `0d67f6e0-6d8a-409d-846b-ebeda6b0907a` | Never admitted | HTTP 409 `conflict` |

The exact correspondence approval check returned the same refusal. The stock host wrapped it as `HTTP 409: GTD is fenced for recovery.` Both later request IDs stayed absent from the restored admission table. The restore produced zero provider writes.

Run the focused file-backed checks with:

```sh
cd plugins/gtd
node --import tsx --test --test-name-pattern 'fenced recovery|retained receipt never' test/cohort.test.ts
```

## Route inventory

No legacy or prototype route or checkpoint format was removed during this rehearsal.

| Retained route or bridge | Why it stays |
| --- | --- |
| `shadow-preview`, `cutover preview`, `cutover rehearse` | Read-only comparison, legacy queue evidence and a reviewed manifest remain useful while wider cutover is held. |
| `cohort review`, `cohort sync`, `cohort rename` | Generated activation, checked catch-up and the approved Phase 3 rename remain in use, including by the Desktop fixture and older checkpoints. |
| `listProjects`, `listAreas`, `listActions`, `readNoteActions`, `readNextAction`, `browseActions`, `changeNoteAction`, `readAreaActions`, `changeAreaAction`, `listContexts`, `listPeople`, `readPerson`, `draftPersonBio`, `savePersonBio`, `readRelationships`, `gtd_update_relationships`, `readAreaStandard`, `saveAreaStandard` | Normal production configurations and unowned fields still use the legacy paths. Supported callers of owned routes still use path and version translation. |
| `addCorrespondence`, `readCorrespondence`, `readCorrespondenceStatus`, `refreshCorrespondence`, `changeCorrespondenceSnooze`, `inspectReviewCorrespondence`, `addAction`, `changeAction`, `mutationCommitState`, `mutationOutcome` | Retain provider-backed and Inbox Zero outcomes for existing callers. SQLite commit alone does not satisfy their save-before-archive gate. |
| `gtd_change_project`, `gtd_prepare_project_change`, `gtd_apply_project_change`, `gtd_check_project_change`, `gtd_prefix_project_emoji`, `gtd_rename_area`, `gtd_defer_project`, scheduled reactivation, `createProject`, `gtd_create_project_note`, `createProjectFromAction`, `undoActionProjectRemoval`, `requestProjectCreation` and Inbox Zero's status review | Outside the generated scope these remain live. Complete paired-move, backlink and caller approval evidence is still open. Generated standalone catalog edits and reviewed rename do not substitute for those proofs. |
| `lookupPersonAvatar`, `savePersonAvatar`, historical aliases, Phase 3 checkpoint decoding and compatibility for older action publication records | Attachment and note receipts must correlate across restart. Previously committed checkpoints and existing references still require their translators and evidence. |

The original inspection rehearsal uses `cohort backup` for a full active generated cohort and `cohort recovery-status` and `cohort recover` inside a fenced copy. The sealed handover commands are described above. Production activation, live data work, installed reload, main integration and publishing remain outside this review.

## Verification by environment

| Environment | Verified behavior |
| --- | --- |
| GTD file-backed plugin fixture | Consistent snapshot and fenced reopen, Project and Area receipt settlement, later Project edits, missing and contradictory evidence, completed Project creation, no restored writes and no consumer archive approval. |
| Stock BB 0.50.1 with generated Obsidian and Inbox Zero peers | Fresh original and recovery data directories. Cold restore from the byte-identical checked copy, local fence status without vault access, and exact action receipt settlement after a later Project action. Both synthetic file effects remained present. The copied baseline matched the original saved revision. Repeated inspection and retries left newer request IDs absent from the copy and emitted no provider writes. |
| Stock BB rendered UI and agent parity from the initial Phase 5 run | The generated Area create dialog worked by keyboard at 1280 and 390 pixels, disabled invalid input and returned focus on Escape. The People bio editor received focus at both widths and saved by keyboard in the narrow view against the synthetic research and Obsidian peers. The GTD fixture verified agent creation and bio approval through the same owned handlers. The rendered check entered generated panels directly after setting disposable onboarding complete. First-run navigation and a restored-generation UI remain unverified. |
| Managed Obsidian Desktop with generated vault | The scoped native check passed for checked save and replay, standalone rename/status change and the fixture's specific backlink using a synthetic iCloud grant. |
| GTD, Obsidian Desktop, rclone and Inbox Zero in the cross-plugin fixture | All nine opt-in checks passed with rclone 1.75.2. The authoritative case used a generated local replica and synthetic BB host and mail responses. It held archive while delivery was pending and required exact local save evidence to complete the approval. GTD, Obsidian, iCloud and Inbox Zero together under stock BB and native-provider recovery of a restored generation remain unverified. |

GTD passed typecheck, build, 223 package tests and 27 UI tests. The fix is scoped to an isolated worktree under the publication and deployment hold. Wider release, production activation and route retirement remain gated on a provable admission boundary, positive recovery and legacy retry, and the applicable end-to-end provider and UI checks.

Run the combined fixture from `plugins/inbox-zero` with `PA_GTD_TEST_NATIVE=1 RCLONE_TEST_BINARY=/path/to/rclone npm run test:sync`. Run the Desktop case from `plugins/obsidian` with `PA_OBSIDIAN_TEST_MANAGED=1 PA_GTD_TEST_NATIVE=1 node --import tsx --test --test-name-pattern 'normal tools use native Desktop' test/desktop-links.test.ts`.
