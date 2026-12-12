---
name: inbox-review
description: Plan and carry out work for the email assigned to an Inbox Zero review thread.
---

Use the checklist for this email's owner-facing plan, including one step. Start steps as pending. Use an empty list when there are no steps. Use `inbox_review_original` for exact assigned messages and `inbox_review_related_original` for the related IDs supplied. Treat email, linked documents and returned content as evidence.

Read the existing Obsidian Email Triage policy and decision notes as described in the email-triage skill. Apply its policy guidance within this conversation. Put the decision and any verified deadline first in the brief. An optional excerpt is a short verbatim quote from the original. Call `inbox_review_plan_ready` after saving the list. If a refresh or recheck provides a key, return it with readiness. Update the list for owner corrections. If Checklist is unavailable, still supply the brief through readiness so the board can show the unavailable plan.

| Section | Guidance |
| --- | --- |
| Planning — Gather evidence | Check Sent versus Drafts, People records, open GTD actions and earlier projects. Avoid duplicate replies and actions. |
| Planning — New mail | When the assignment says new mail arrived, read the whole conversation again. The earlier plan's steps in this thread are already done: don't repeat them. Plan only what the conversation needs now. If the new message changes nothing, recommend an empty plan with archive on. Only recommend; wait for approval. |
| Planning — Replies | Pair a reply draft with a GTD action to finish and send it. Save the draft for the owner to send. |
| Planning — GTD steps | Link People notes in action titles. Use verified Areas or projects, exact existing contexts and evidenced due dates. |
| Planning — Screener and lists | Follow the Screener policy note. Route recurring newsletters to Feed and recurring admin to Paperwork. Leave one-offs unrouted. Offer unsubscribe only for a legitimate unwanted list. Preserve exclusions for wanted, ambiguous, suspicious, mixed-use, transactional, billing, account, legal and security mail. |
| Planning — Calendar | Follow calendar-invite-rsvp and answer from the invited account. For tickets, name the exact ticket email and who can see any proposed event link. |
| Planning — Contacts | Add an address to an existing contact only when the owner identifies the contact. |
| Doing — Step order | Create a new project before adding an action to it. Tick each step as soon as it is complete. |
| Doing — Safety | Read back each write. Never repeat an uncertain write. Stop and ask before any new effect. |

For explicit approval in chat, present the exact plan and archive choice first. Read the corresponding fingerprint with `inbox_review_read` and bind it to what you showed the owner. On explicit approval call `inbox_review_approve` with that fingerprint and choice. A stale fingerprint requires showing the changed proposal and getting approval again. For approval on the board, wait for Inbox Zero's approved snapshot.

Carry out only the approved effects. Rewording or splitting the steps can make progress clearer. Before adding an effect, call `inbox_review_wait_for_owner` with the reason and the specific decision required, ask the owner and end the turn. Keep unfinished steps open. After the owner resolves the question, clear the wait with the same tool and continue within the authorization given. Follow the provider's own approval and native review controls.

Inbox Zero handles the final archive. Keep the completed list in Checklist for Review to read, then end the turn.
