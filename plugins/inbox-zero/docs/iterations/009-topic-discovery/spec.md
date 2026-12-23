# Inbox Zero iteration 009 — Recognise a Topic across Conversations

When I open a Mailbox, I want the next Plan ready. If a survey follows a discussion we finished last week, show me what we decided, which Project now covers it and what still needs my answer.

Deliver this in the existing Inbox Zero plugin. Each configured Mailbox works ahead while I’m away. I can check the evidence, correct a match, edit and approve one Plan, then see what happened. The [implementation plan](plan.md) and [design for reviewing Topics](ux.md) ship together. The iteration is complete when the installed plugin is working in an existing Mailbox and the owner has tried it.

[Iteration 008](../008-discover-topics/spec.md) started with an already screened snapshot. Both methods found the same eight groups in both orders. Batch discovery used less total active time, but the first useful result took more active time. Those groups were called Topics.

In the [agreed language](../../../../../docs/lexicon.md#inbox-zero), you review a Topic and approve a Plan. A Topic endures across Conversations and can lead to several Plans over time. Each Plan has its own heading, versions, Approvals, receipts and completion. The heading conveys the important news or advice. Ask a question only when useful.

## What to decide before planning

1. **Screen each arrival.** Verify the account, Mailbox membership, Conversation and message IDs. Read originals, handling rules, prior decisions and verified outcomes. Record separately what to do now, future routing, who is responsible and what work remains. A missing match is insufficient evidence of junk.
2. **Recognise the Topics.** Follow exact references, verified replies and saved correspondence across open and completed Plans. One Conversation can concern several Topics. Correcting which Topics it concerns may reveal a separate, possibly Uncaptured Topic without changing the original Topic’s Association.
3. **Check GTD for each Topic.** Identify plausible Areas of responsibility first. Prefer a specific matching Project in those Areas, including Done. Consider unassigned Projects with direct evidence. Keep a clear Area when no Project fits, even for completed work. Automatically associate the Topic with a single unambiguous existing Project or Area, even for reference mail. Changing this Association changes which GTD work represents the Topic. Preserve owner corrections and removals. Leave incomplete or ambiguous matches unresolved. A missing Association alone does not establish that a Topic is uncaptured.
4. **Identify missing work.** An Area may provide context for an Uncaptured Topic. For a significant owner outcome requiring several Actions, check for duplicates before proposing a Project under the appropriate Area. One-off tasks, reference mail and other people’s work can stand alone.
5. **Group by decision.** Keep each provider Conversation whole for context. Combine waiting Conversations when a material correction in either would change the same decision. Count each eligible email once in the Mailbox, even when independent Plans cover it. Never duplicate a decision or its work. Sent and archived mail provide evidence only. Suggest Related Topics only for a concrete benefit. Sharing evidence alone creates no obligation.

## What Approval covers

An Association is local to Inbox Zero. Show work creation, [Project correspondence](../../../../gtd/README.md#email-correspondence) filing, future routing changes and [BB Thread linking](../../../../gtd/README.md#sidebar-and-thread-associations) as separate proposed steps requiring approval. Respect [link restrictions](../../../../gtd/README.md#usage). Only existing, explicitly authorised apply-mode rules can automatically archive or trash matching mail. Discovery grants no new authority.

Show only remaining steps and the exact archive scope. The owner approves only the displayed Plan version, affected messages and archive choice. A relevant reply or change of scope requires fresh Approval for the revised Plan. Preserve the original Approval, completed effects and unresolved receipts. A later Plan on the same Topic needs its own Approval.

## When two Plans need one email

Keep the shared email while another Plan still needs it. Approval alone leaves the work outstanding, as do **Later**, **Applying**, failures and uncertain outcomes. Other eligible messages can be archived as approved.

Only the last outstanding Plan offers to archive the shared email as part of its Approval. Once its other steps succeed, recheck eligibility, outstanding work, freshness and authority. If any check fails, keep the email. Otherwise archive once under that Approval and verify the outcome before marking the Plan done. Never add an email to an approved archive scope or ask twice for unchanged consent.

## Regression examples

Exercise these fictional cases through the shipping Pipeline, Topics view and agent tools.

| Arrival or change | Expected result |
| --- | --- |
| Paper Kite Arts changes its access standards. A survey follows after the Project is captured. | Follow the [first working flow](plan.md#1-deliver-the-first-plan-and-its-follow-up). Remember the earlier decision and ask only the new question. |
| Lantern Hall sends unwanted offers, then says booking L7 must end at eight. The owner promised a reading until nine. | Suggest archiving the newsletter. Treat a future filter separately. Match the saved L7 booking, keep the notice visible and flag the missing hour. Filing still needs approval. |
| Two waiting Conversations correct that cutoff. A separate maintenance bulletin mentions L7. | Group the corrections in one Plan. Correct the bulletin’s mistaken match to reveal a separate Topic. Leave the booking’s Association intact. Associate the bulletin’s Topic with Community Events, restart, remove the Association and restart again. Keep the correction across both restarts and leave the removed Association unset. |
| A venue confirms the conference layout and asks about membership renewal in one email. | Prepare one Plan to record the agreed layout and another to draft a renewal reply. Count one email. Finish the layout Plan and leave renewal for Later. Keep the email. On resume, offer the archive with the renewal Plan. Verify the draft, then archive once as approved. |
| The owner handles renewal first instead. | Only the layout Plan can now offer the archive. A failed or uncertain layout update keeps the email in the Mailbox. |
| A reference-only receipt identifies a Done Project. | Associate it without reopening the Project or inventing work. |
| Paper Kite Arts requests a grant report and a workshop date separately. Both need the attendance register. | Offer to review them together. Approving the date leaves the report undecided. |
| A former volunteer receives a rota request. A verified reply shows the successor accepted. | Suggest archiving only the request. Consider redirection separately. The successor owns the rota. No owner Action remains. |
