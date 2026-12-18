# Iteration 009 — Decide one Review at a time

I want to see what needs my decision, check the original mail and know exactly what approving will do. I need to leave and come back without losing my place.

## Put the decision first

Start with the [Paper Kite Arts flow](plan.md#1-deliver-the-first-review-and-its-follow-up). In [ReviewPanel](../../../app.tsx) and [review-card.tsx](../../../review-card.tsx), show one ready Review in BB’s main pane. Keep the existing Mailbox picker, saved selection, detailed Mail flow and native thread navigation. Other configured Mailboxes keep preparing independently.

Lead with the question, then the enduring Topic and relevant prior decision. Show Community Events as context and the proposed Project step. On the later survey show the automatic Project Association and only the new work. **Why?** reveals evidence. **Change** and **Remove** persist local choices. Show unresolved evidence separately. A BB Thread link must never mask a correction or restore a removed Association.

Group original emails by whole Conversation with verified links. Separate supporting evidence. For the rota, show the successor’s reply beside the explanation and only the eligible request in the archive scope. Keep the real Plan editable with remove and undo. Keep the exact final archive scope visible beside Approval as long Plans scroll.

## Keep the owner’s place

| Interaction | Required behaviour |
| --- | --- |
| Start reviewing a Mailbox | Save the starting set of ready Review IDs. With one of six approved, accepting a three-email Review shows **2 of 6 Reviews approved** immediately. Count distinct Reviews with accepted Approval receipts once, even after reapproval. Show Applying and new Reviews separately. Completion belongs to the Review. |
| Nothing ready while preparation continues | Show **No Reviews ready** and work underway. Use actual Mailbox observations for the chart. Keep gaps visible and email counts separate from Review progress. |
| Choose **Later** | Persist the Review, advance without credit and free its look-ahead slot. Keep it aside across restarts until explicit resume and freshness check. No cycling as with Skip, no timed snooze. |
| Visit the thread or Mail flow and return | Restore Mailbox, Review, edits, disclosure, scroll and keyboard focus. If the revision changed, explain it and protect edits from silent replacement. Unrelated arrivals never steal focus. |
| Switch between workshop date and grant report | Explain the shared lookup and keep the register open. Each Review retains its own Plan, Approval and completion. |
| Inspect **Activity** | Lead with **Needs you**, then work underway and outcomes. Keep recovery, thread access and verified results available. Show failures and uncertain effects separately. |
| Receive a relevant reply after Approval | Show changed coverage, the earlier decision and completed steps. Require fresh Approval for the revised Plan. Never automatically repeat uncertain effects. |

## Verify the shipping plugin

Extend [deck-contract.ts](../../../deck-contract.ts) and [deck-registration.ts](../../../deck-registration.ts) so every operation, including inspecting reasons, correcting Associations, Later, resume and recovery, has a supported agent path. Exercise the same permissions, persisted state, revision checks and owner consent from both surfaces.

Follow the [UX standards](../../../../../docs/ux-standards.md). Inspect BB and a comparable plugin, then run the built plugin in [disposable stock BB](../../../README.md#review-history) with fictional inputs through the production Pipeline. Extend [rendered-review.mjs](../../../test/rendered-review.mjs). Run `node test/rendered-review.mjs` and `node test/rendered-review.mjs --history`. Check the automatic archive result and December Vancouver range label independently. Both previously timed out and remain unverified until observed.

At 1280, 390 and 320 px check first run, configured Mailboxes, preparing, empty, approval, failure and recovery. Exercise all interactions above, keyboard navigation, focus return, accessible labels and announcements. Check sticky archive scope never obscures steps. Record fictional screenshots and results by width. Resolve failures before [live rollout and owner use](plan.md#4-roll-out-and-verify-owner-use).
