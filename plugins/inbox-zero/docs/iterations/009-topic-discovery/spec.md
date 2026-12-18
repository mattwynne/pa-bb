# Inbox Zero iteration 009 proposal — Recognise a Topic across Reviews

**Recommended next slice.** Replay one synthetic Mailbox over time, read-only. Test whether Inbox Zero can remember screening decisions and recognise a [Topic](../../../../../docs/lexicon.md#inbox-zero) after a restart. Discovery stops before planning and is scored independently.

[Iteration 008](../008-discover-topics/spec.md) started with an already screened snapshot. Both methods found the same eight groups in both orders. Batch discovery used less total active time, but the first useful result took more active time. Those groups were called Topics. They tell us which Conversations needed one decision, leaving open what to reuse next time.

Follow the [iteration plan](plan.md) for discovery and the [UX plan](ux.md) for a separate working prototype in disposable BB. The prototype pairs replay snapshots with fixture Plans and simulated receipts.

## What to decide before planning

1. **Screen each arrival.** Verify the account, Mailbox membership, Conversation and message IDs. Read the originals, handling rules, earlier decisions and verified outcomes. Record separately what to do with this message, how future mail should be routed, who is responsible and what work remains. A missing match is never enough to classify mail as junk.
2. **Identify the subject.** Follow exact references, saved correspondence and verified replies. Check GTD Projects including Done, then Areas. Automatically associate an unambiguous existing target before planning, even for reference mail. Preserve owner corrections and explicit removals. Leave ambiguous or incomplete lookups unresolved.
3. **Look for missing work.** An Area may supply context while the desired outcome remains an Uncaptured Topic. If the owner wants a significant outcome requiring several Actions, check for duplicates and propose a missing Project under the appropriate Area. One-off tasks, reference mail and other people’s work can stand alone.
4. **Group for this Review.** Keep each provider Conversation whole. Combine waiting Conversations when a material correction in either would change the same decision. Derive exact coverage from eligible messages only. Sent replies and archived evidence can resolve work without becoming actionable mail. Suggest reviewing Related Topics together only for a concrete benefit. Each Review retains its own Plan, Approval and completion.

An Association identifies an existing GTD record. Creating work, saving a Conversation as [Project correspondence](../../../../gtd/README.md#email-correspondence) and linking a BB Thread are separate effects. [Today's Review guidance](../../../skills/inbox-review/SKILL.md#gtd-association-on-initial-review) proposes useful links and filing for approval. A [BB Thread](../../../../gtd/README.md#sidebar-and-thread-associations) has at most one GTD target. [Agent-initiated linking](../../../../gtd/README.md#usage) is limited to the agent's own unlinked top-level Personal thread and an Active Project or current Area, respecting unlink and dismissal.

## Fictional acceptance cases

| Arrival or change | Expected result |
| --- | --- |
| Lantern Hall sends an optional newsletter advertising winter discounts. | The owner wants no offers. Suggest archiving this issue. A future newsletter filter is a separate choice. No commitment or work. |
| The same sender says booking L7 must end at eight. The owner promised a public reading until nine. | Keep this notice visible. L7 matches the reading Project's saved booking. Associate it and flag the need to secure the last hour. Saving this new notice still requires approval. Never route all Lantern Hall mail as promotions. |
| A separate hall maintenance bulletin mentions L7. The owner corrects the reading Project to its Community Events Area. | Keep that Area for the bulletin after restart. Leave the booking decision alone. Then remove the Association and restart again. Neither target should return automatically. |
| Paper Kite Arts changes its access standards. The owner wants step-free access at every studio, requiring surveys and renovations. | Community Events provides context. Propose one Project under it. After that Review finishes, a survey arrives and the next GTD snapshot contains the matching Project. Associate the same Topic with its GTD ID in a new Review. Drop the creation proposal and retain the earlier decision. |
| The same arts partner asks for a grant report and a workshop date in separate Conversations. Both need the attendance register. | Suggest reviewing these Related Topics together to open the register once. Approving the date leaves the report undecided. |
| A former volunteer receives a rota request. A verified reply shows the successor accepted it. | Suggest archiving the request and consider redirecting future requests separately. The successor owns the rota. No outstanding owner Action. |

## How to judge the replay

Save a local checkpoint after screening and discovery. Keep references to versioned originals, Topic evidence, exact Review coverage, reasons, corrections and prior decisions, including verified outcomes. Reference GTD by source and ID without maintaining a parallel catalogue. Restart between arrivals. Replaying unchanged input should reuse screening and discovery without another investigation. Reconsider only affected decisions when originals, membership, rules, ownership or GTD evidence change. Retain superseded decisions and check uncertain effects before suggesting repeats.

Use the 008 discovery method as a control. Give it each screened snapshot from scratch with the same evidence available at that time. Score screening separately against expected decisions fixed in advance. Require the same decisions with and without restarts and cover each eligible message exactly once. Fail on lost corrections, duplicate work or widened Approvals. Count incorrect merges and splits, wrong or missed Associations, and missed commitments. Look for fewer repeated investigations without worse decisions. Report calls and time to first useful result alongside total active time.

Defer live integration, Plan generation, writes and production board changes. Keep live Approval scoped to one Review’s displayed Plan and exact mail. Inject a late reply after a simulated Approval and verify that the old Approval cannot cover it. Changed scope requires fresh approval. Test semantic retrieval later only if exact evidence misses relevant material, measuring additional correct matches against false Associations and lookup cost.
