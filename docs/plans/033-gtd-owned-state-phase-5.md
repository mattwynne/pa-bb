# 033 Phase 5 — Generated cohort recovery rehearsal

Base commit `4acf51a63f74594bf910291e59cc989978c38e53`. The scope is the generated Phase 4 Project and Area, their flat action lists, reviewed Context and People notes, role tables and saved Project correspondence. Only GTD changed. The rehearsal uses the existing Obsidian evidence calls and leaves the wider cutover held. [Plan 033](033-gtd-owned-state.md) · [Phase 4 report](033-gtd-owned-state-phase-4.md) · [ADR 0009](../adrs/0009-confirm-cohort-action-delivery.md)

## Run the rehearsal

1. Activate the full generated cohort in a disposable instance and run `bb gtd cohort backup`. SQLite's online backup takes a consistent image of the plugin database, including current authority values, journals, bindings, aliases, request outcomes, checkpoints and pending deliveries. GTD checks the copy and publishes it as a private file with a durable, distinct recovery generation. Keep the returned path and backup private. The original remains the active authority during the backup.
2. Open the published database as the GTD database in a separate disposable generation using the original reviewed manifest and exact vault selection. The generated file-backed test opens the artifact through the plugin storage handle. It keeps the original database and all provider data separate from the recovery copy. The published `recovery.db` can be used independently of the source database's WAL. A partially produced `staging.db` is outside the restore procedure.
3. Run `bb gtd cohort recovery-status` to read the fence locally. Run `bb gtd cohort recover` explicitly to inspect current vault and receipt evidence. An exit code of zero means the inspection ran. The returned state remains `fenced`. Normal agent tools, panel and consumer RPCs, schedules, import and publication are unavailable in this generation. The inspection can advance an exact backed-up delivery checkpoint in the recovery copy.

The receipt check uses the original bound path and operation ID, the backed-up predecessor hash, and exact saved evidence. For a correspondence write it requires the backed-up preview's resulting hash and sections. For an action write it requires the current whole-note hash to equal the receipt's saved hash and the checked TODO text to equal the prepared text. Each settlement is transactional. A second inspection cannot create a new request, publish a new file effect or grant archive approval.

The inspection checks both owner revisions and the reviewed Context and People revisions as one consistent observation. Matching revisions establish agreement with the checkpoint for that observation. Unexplained changes are reported and held for reconciliation. Missing, unavailable and unsupported receipt evidence leaves the pending work in place. The slice settles saved actions and previewed saved links. Unprepared deliveries, moves, creation evidence and other catalog writes require additional checks before they can be settled in a restore. No recovery command changes authority or enables ordinary traffic.

## Verified recovery and rollback hold

- A generated WAL-backed run compared every stored table row in the backup against the checkpoint. It preserved the original alias after a reviewed rename, both pending owners, SQLite-only request and journal records, and checked baselines.
- The original generation published both pending deliveries under their original operation IDs after the backup and accepted an additional Inbox Zero action. The restored generation checked the newer correspondence receipt against its saved preview even after the later action changed that note. The Area receipt was temporarily unavailable. Reopening resumed the Area check and kept the settled correspondence checkpoint stable. The later action remained in the vault, and its absent request ID was rejected at the fenced entry point. Repeated inspection added no publication, import, journal entry or duplicate effect.
- A separate restore held a missing receipt first against matching pre-save bytes and then against bytes containing the expected link. Neither observation served as proof of the original save. The Inbox Zero mutation and exact-link approval RPCs were unavailable throughout recovery, including after the two known operations settled.
- Return to the legacy owner stays held. The generated backup preserves SQLite-only identities, bindings, journals, command outcomes and delivery progress. Revision agreement alone cannot show which request IDs were accepted after backup. Provider receipts require a known operation ID, and the restored database lacks the newer command admissions. No coordinated fresh-submission boundary or exact legacy parity proof for those changes was established. Reverting would require freezing admission, settling or accounting for those commands, verifying field and identity parity through the legacy reader and preserving the backed-up metadata.

Run the two recovery cases with:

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

The new commands are `cohort backup` for a full active generated cohort and `cohort recovery-status` and `cohort recover` inside a fenced copy. Production activation, live data work, installed reload, main integration and publishing remain outside this review.

## Verification by environment

| Environment | Verified behavior |
| --- | --- |
| GTD file-backed plugin fixture | The published backup reopened directly as a fenced generation. All backed-up table rows matched, including request and publication state. Checked receipts survived reopening, a missing receipt held even with matching projected bytes, and no provider write or Inbox Zero approval was emitted. |
| Stock BB 0.50.1 with a generated Obsidian peer and synthetic research agent | Installed GTD in a fresh disposable host, activated the generated cohort, replayed one undispatched action under its original ID and served inventory and action views with zero vault inventory RPCs. The backup command published a private file. The real Area create dialog opened and submitted by keyboard at 1280 and 390 pixels, disabled invalid input, and returned focus after Escape. The People bio editor received focus at both widths and saved the edited bio by keyboard in the narrow view. Its relationship panel displayed partial coverage from the generated peer. These checks used the installed UI and real GTD handlers. |
| Agent parity | The generated GTD fixture called `gtd_create_project_in_area` and checked creation under the same owned route used by the panel. `gtd_draft_person_bio` opened the approval interaction, performed no write before approval, then used the same checked save and returned the edited bio in the profile. Agent interaction parity was checked in the fixture. |
| Managed Obsidian Desktop | The native generated-vault test passed, including checked save and replay, standalone rename/status change and the fixture's specific backlink. It uses a synthetic iCloud directory grant. |
| GTD, Obsidian Desktop, rclone and Inbox Zero together | All nine opt-in checks passed using the real plugin handlers, Desktop and rclone 1.75.2 in the cross-plugin fixture. The authoritative case used a generated local replica and synthetic BB host and mail responses. It held archive while the action was pending and required exact local save evidence before completing the approved workflow. The same four providers together under stock BB, and a combined native-provider run of the restored generation itself, remain unverified. |

GTD passed typecheck, build, 221 package tests and 27 UI tests. The initial concurrent native runs failed during catch-up and the UI component suite timed out on one case. The isolated managed Desktop retry, the full nine-check sync rerun and the UI rerun passed. The general rendered fixture stopped while waiting for a stock navigation entry. The targeted stock run entered the generated panels directly after marking disposable onboarding complete and exercised both controls against the running GTD handlers. First-run navigation remains unverified in this phase.

Run the combined fixture from `plugins/inbox-zero` with `PA_GTD_TEST_NATIVE=1 RCLONE_TEST_BINARY=/path/to/rclone npm run test:sync`. Run the Desktop case from `plugins/obsidian` with `PA_OBSIDIAN_TEST_MANAGED=1 PA_GTD_TEST_NATIVE=1 node --import tsx --test --test-name-pattern 'normal tools use native Desktop' test/desktop-links.test.ts`.
