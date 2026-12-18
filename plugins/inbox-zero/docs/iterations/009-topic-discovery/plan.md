# Iteration 009 plan — Bring the next decision to the owner

When I return to a Mailbox, I want a Plan ready for the next decision, with earlier work remembered. Ship [Topic recognition](spec.md) and the [focused Review](ux.md) together in Inbox Zero. Keep one Pipeline per configured Mailbox. Defer vector retrieval, a general discovery framework and changes to BB’s sidebar.

## 1. Deliver the first Review and its follow-up

Take one path through the existing plugin first, from background intake to a real editable Checklist, Approval, execution and verified archive. Drive it in tests with fictional mail and controlled provider responses. Reveal only each row’s new evidence.

| Input in order | Observable result |
| --- | --- |
| Paper Kite Arts sends new access standards M1 in C1. The owner wants step-free access at every studio, requiring surveys and renovations. GTD has Community Events and no matching Project. | With the panel closed, prepare R1 covering M1. Show the Uncaptured Topic, the Area as context and one proposed Project step. |
| The owner decides to arrange capture separately, removes that step and approves the archive. Fastmail confirms it. | Finish R1. Retain the decision, edits, exact coverage and receipt. Capture remains unverified. |
| Restart with identical inputs. | Recover the Topic, Area context, empty lookup and completed R1. Another scan starts no investigation, Plan or effect. |
| Only GTD changes. A matching Project now references C1. | At the next inventory check associate the Topic with that Project. Retire the suggestion without reopening R1. |
| Survey M2 in C2 cites C1 and asks which studio to inspect first. | Prepare R2 on the same Topic. Show the earlier decision and Project. Only M2 is covered. No duplicate proposal or inherited Approval. |

Also approve the creation step in a separate regression. Verify the returned GTD ID before using it. An uncertain outcome must stop repetition pending reconciliation.

## 2. Wire that flow into the existing Pipeline

- **Save safely first.** Extend the existing `iz_pipelines` state in [pipelines.ts](../../../pipelines.ts) with optional fields saved in the same SQLite transaction as Review history and triage decisions. Keep the deck version readable. A version mismatch currently hides the session. Scope evidence by provider, account, Mailbox, Conversation and message. Assign durable Topic IDs and distinct Review IDs. Preserve existing session, Conversation and thread bindings. Keep Topic history when `addPage` retires a finished row. A later arrival in the same Conversation gets a new Review ID.
- **Screen once per evidence version.** Use [deck.ts](../../../deck.ts) discovery and its bounded look-ahead, `screenAhead` and `screenConversation`. Preserve standing cleanup offsets, receipts and exact apply-mode limits. For remaining mail use [review-mail.ts](../../../review-mail.ts) originals and membership checks. Save the four [screening findings](spec.md#what-to-decide-before-planning), reasons, source versions and dependencies. Reuse unchanged findings across ticks and restarts. Keep freshness checks.
- **Discover before writing the Plan.** In the existing lead preparation, extend `selectGroup` to reconcile exact evidence with prior Topics and claim whole waiting Conversations once. Verify evidence, ownership and revision again at save. Persist the Topic, Association, related pairs and exact Review coverage together. Reject stale or overlapping claims. Return this context to the same preparer through [deck-prompts.ts](../../../deck-prompts.ts) and [Review guidance](../../../skills/inbox-review/SKILL.md). Resume from saved findings after interruption. Keep one queue, one preparation per Review and one Checklist.
- **Refresh selectively.** Use GTD’s [read contracts](../../../../gtd/contract.ts) through [deck-registration.ts](../../../deck-registration.ts). Check `inventoryRevision` on discovery passes even without arrivals. On change use `browseInventory` to revisit matches and misses. Check relevant `readCorrespondence` results separately. Save lookup criteria, candidate digests including empty results and matched source, kind and ID. GTD owns the catalogue. Treat partial or unavailable reads as unresolved and withhold creation. Preserve explicit overrides. Revisit only dependent findings when candidates, originals, membership, rules, responsibility, replies or receipts change.
- **Apply exactly what was approved.** Feed remaining work to `ready`. Keep owner revisions, fingerprint checks, request IDs, `approve`, `applyNext`, freshness and final archive checks. A changed decision invalidates the old proposal. Never rewrite an accepted snapshot. Reconcile receipts before resuming interrupted work. Route uncertainty to **Needs you**.

## 3. Complete the experience and prove recovery

Extend the first flow to every [regression example](spec.md#regression-examples) and [UX check](ux.md). Test missing originals, moved mail, a corrected cutoff, a changed rule, an unresolved match becoming clear and a late reply after Approval. Verify unrelated work stays untouched. Block unsafe steps and show how to recover.

Exercise upgrade, restart and rollback with multiple Mailboxes, a legacy one-off session, preparing, edited, Later and Applying Reviews, queued Approvals and uncertain receipts. Preserve selection, IDs, coverage, corrections and history. Reattach in-flight threads and reconcile requests by ID before new dispatch. Never enable continuous processing for a one-off session, duplicate a preparer or redispatch an effect. Test bounded [failure diagnostics](../../../../../docs/o11y-standards.md) with private-content sentinels.

Extend Cucumber scenarios and the Pipeline, Review and triage suites. From `plugins/inbox-zero` run `npm ci --ignore-scripts`, `npm test`, `npm run typecheck` and `npm run build`, then the rendered checks in disposable BB. Update usage guidance with the shipped behaviour.

## 4. Roll out and verify owner use

1. Follow [local-path delivery](../../../../../CONTRIBUTING.md#local-path-development). Fetch main, reconcile scoped changes and rerun affected checks. Inspect the actual installation and record the last compatible build. Check active preparations, approvals and pending operations. Drain through supported shutdown before switching builds. Keep plugin identity, enablement, configuration and data. A required source migration or unsafe reload blocks delivery.
2. Apply only the verified changes to the clean install checkout. Build and reload Inbox Zero through BB. Read `inbox_review_mailboxes` and `inbox_review_read` for an existing session without opening a Conversation. Check the new view fields, retained Mailboxes, progress and bounded logs. Never add mail, approve, recheck or trigger effects as a live test.
3. If unsafe, drain again and reload the tested compatible fallback. Preserve all subsequent decisions, Later state and receipts. If compatibility is uncertain, hold dispatch and reconcile before resuming. Never restore an old snapshot over newer work.
4. Commit only verified changes, fast-forward shared main when safe, push normally and verify the published range and running build separately. Invite the owner to try a real Review and report whether the question, context and scope were clear. Approval remains their choice. Record feedback without mail content, identifiers or private screenshots. Resolve blockers and reverify. **Done requires a deployed, usable Review and owner feedback.**
