# Iteration 009 — Review a Topic and approve one Plan at a time

I want to see what matters now, check the original mail and know exactly what approving will do. I need to leave and come back without losing my place.

## Lead with what matters

Start with the [Paper Kite Arts flow](plan.md#1-deliver-the-first-plan-and-its-follow-up). In [ReviewPanel](../../../app.tsx) and [review-card.tsx](../../../review-card.tsx), use **Topics** for the list and **Review next** to open the next Topic with one ready Plan in BB’s main pane. Keep the existing Mailbox picker, saved selection, detailed Mail flow and native thread navigation. Other configured Mailboxes keep preparing independently.

Lead with a concise Plan heading that shares news or advice. Use a question only when it helps the owner choose. Keep the enduring Topic title and relevant prior decision visible. Show Community Events as context and the proposed Project step. On the later survey show the automatic Project Association and only the new work. **Why?** reveals evidence. Let the owner correct which Topics a Conversation concerns without changing the original Topic’s Association. Keep **Change** and **Remove** beside the GTD Association and remember both kinds of correction. Show unresolved evidence separately. A BB Thread link must never mask a correction or restore a removed Association.

Group original emails by whole Conversation with verified links. Separate supporting evidence. For the rota, show the successor’s reply beside the explanation and only the eligible request in the archive scope. Keep the real Plan editable with remove and undo. Keep the exact final archive scope visible beside Approval as long Plans scroll.

For the venue email, show two independent Plans. While both are open, explain why the email stays in the Mailbox. Finishing the layout Plan while renewal is in **Later** leaves the email there. On resume, show the renewal draft step and the exact email to archive beside **Approve plan**. After the draft succeeds and the [final checks](spec.md#when-two-plans-need-one-email) pass, archive once without a second prompt. Show the verified outcome in **Activity**.

## Keep the owner’s place

| Interaction | Required behaviour |
| --- | --- |
| Start with **Review next** | Save the ready Plan IDs once at the start for this Mailbox. With one of six approved, approving a three-email Plan shows **2 of 6 Plans approved** immediately. Count each starting Plan once on its first accepted Approval receipt, even after reapproval. Show Applying and new Plans separately. |
| Nothing ready while preparation continues | Show **No Plans ready** and work underway. **Mail flow** uses actual Mailbox observations and shows gaps. Two approved Plans for one email count as two Plans and one email. |
| Choose **Later** | Persist the Plan, advance without credit and free its look-ahead slot. Keep it aside across restarts until explicit resume and freshness check. Keep any shared email it still needs. No cycling as with Skip, no timed snooze. |
| Visit the thread or Mail flow and return | Restore Mailbox, Topic, Plan, edits, disclosure, scroll and keyboard focus. If the revision changed, explain it and protect edits from silent replacement. Unrelated arrivals never steal focus. |
| Switch between workshop date and grant report | Explain the shared lookup and keep the register open. Each Plan retains its own Approval, progress and completion. |
| Inspect **Activity** | Lead with **Needs you**, then work underway and outcomes. Keep recovery, thread access and verified results available. Distinguish Approval from completion. Show failures and uncertain effects separately and explain which Plan still needs a shared email. |
| Receive a relevant reply after Approval | Show changed coverage, the earlier decision and completed steps. Require fresh Approval for the revised Plan. Never automatically repeat uncertain effects. |

## Verify the shipping plugin

Extend [deck-contract.ts](../../../deck-contract.ts) and [deck-registration.ts](../../../deck-registration.ts) so every operation, including inspecting reasons, correcting a Conversation’s Topics or a Topic’s Association, Later, resume and recovery, has a supported agent path. Exercise the same permissions, persisted state, revision checks and owner consent from both surfaces.

Follow the [UX standards](../../../../../docs/ux-standards.md). Inspect BB and a comparable plugin, then run the built plugin in [disposable stock BB](../../../README.md#review-history) with fictional inputs through the production Pipeline. Extend [rendered-review.mjs](../../../test/rendered-review.mjs). Run `node test/rendered-review.mjs` and `node test/rendered-review.mjs --history`. Check the automatic archive result and December Vancouver range label independently. Both previously timed out and remain unverified until observed.

At 1280, 390 and 320 px check first run, configured Mailboxes, preparing, empty, approval, failure and recovery. Exercise all interactions above, keyboard navigation, focus return, accessible labels and announcements. Check sticky archive scope never obscures steps. Record fictional screenshots and results by width. Resolve failures before [live rollout and owner use](plan.md#4-roll-out-and-verify-owner-use).
