# Inbox Zero iteration 009 — Recognise a Topic across Reviews

When I open a Mailbox, I want the next decision ready. If a survey follows a discussion we finished last week, show me what we decided, which Project now covers it and what still needs my answer.

Deliver this in the existing Inbox Zero plugin. Each configured Mailbox works ahead while I’m away. I can check the evidence, correct a match, edit and approve one Plan, then see what happened. The [implementation plan](plan.md) and [focused Review experience](ux.md) ship together. The iteration is complete when the installed plugin is working in an existing Mailbox and the owner has tried it.

[Iteration 008](../008-discover-topics/spec.md) started with an already screened snapshot. Both methods found the same eight groups in both orders. Batch discovery used less total active time, but the first useful result took more active time. Those groups were called Topics. In the [agreed language](../../../../../docs/lexicon.md#inbox-zero), a Topic endures across Reviews. Each Review has its own exact mail, Plan, Approval and completion.

## What to decide before planning

1. **Screen each arrival.** Verify the account, Mailbox membership, Conversation and message IDs. Read originals, handling rules, prior decisions and verified outcomes. Record separately what to do now, future routing, who is responsible and what work remains. A missing match is insufficient evidence of junk.
2. **Recognise the Topic.** Follow exact references, verified replies and saved correspondence across open and completed Reviews. Check GTD Projects including Done, then Areas. Automatically associate a clear existing target, even for reference mail. Leave incomplete or ambiguous matches unresolved. Preserve owner corrections and explicit removals.
3. **Identify missing work.** An Area may provide context for an Uncaptured Topic. For a significant owner outcome requiring several Actions, check for duplicates before proposing a Project under the appropriate Area. One-off tasks, reference mail and other people’s work can stand alone.
4. **Group for this Review.** Keep each provider Conversation whole. Combine waiting Conversations when a material correction in either would change the same decision. Cover each eligible message exactly once. Sent and archived mail provide evidence only. Suggest Related Topics only for a concrete benefit. Keep their decisions independent.

## What Approval covers

An Association is local to Inbox Zero. Show work creation, [Project correspondence](../../../../gtd/README.md#email-correspondence) filing, future routing changes and [BB Thread linking](../../../../gtd/README.md#sidebar-and-thread-associations) as separate proposed steps requiring approval. Respect [link restrictions](../../../../gtd/README.md#usage). Only existing, explicitly authorised apply-mode rules can automatically archive or trash matching mail. Discovery grants no new authority.

Show only remaining steps and the final archive scope. Approval covers exactly that displayed Plan and mail for one Review. A relevant reply during execution requires a fresh decision on changed scope. Preserve the original Approval, completed effects and unresolved receipts. Once a Review finishes, later correspondence can start another on the same Topic without inheriting Approval.

## Regression examples

Exercise these fictional cases through the shipping Pipeline, Review and agent tools.

| Arrival or change | Expected result |
| --- | --- |
| Paper Kite Arts changes its access standards. A survey follows after the Project is captured. | Follow the [first working flow](plan.md#1-deliver-the-first-review-and-its-follow-up). Remember the earlier decision and ask only the new question. |
| Lantern Hall sends unwanted offers, then says booking L7 must end at eight. The owner promised a reading until nine. | Suggest archiving the newsletter. Treat a future filter separately. Match the saved L7 booking, keep the notice visible and flag the missing hour. Filing still needs approval. |
| Two waiting Conversations correct that cutoff. A separate maintenance bulletin mentions L7. | Group the corrections. Keep the bulletin separate. Change its Association to Community Events, restart, remove it and restart again. Neither target returns automatically. Leave the booking alone. |
| A reference-only receipt identifies a Done Project. | Associate it without reopening the Project or inventing work. |
| Paper Kite Arts requests a grant report and a workshop date separately. Both need the attendance register. | Offer to review them together. Approving the date leaves the report undecided. |
| A former volunteer receives a rota request. A verified reply shows the successor accepted. | Suggest archiving only the request. Consider redirection separately. The successor owns the rota. No owner Action remains. |
