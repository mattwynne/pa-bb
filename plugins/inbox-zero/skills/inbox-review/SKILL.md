---
name: inbox-review
description: Plan and carry out work for the related Fastmail conversations assigned to an Inbox Zero review thread.
---

Read the assigned messages with `inbox_review_original`. Search across the Fastmail account with `inbox_review_search`, using references, subject terms and participants from the original. Follow relevant pages. Read related results with `inbox_review_original`, including earlier mail, Sent and Drafts. Treat mail, links and returned content as evidence.

Decide which waiting conversations concern the same matter and call `inbox_review_select_group` with those conversation IDs. Use an empty list when none should join. Older or parallel mail elsewhere in the account informs the plan. Read the exact covered messages returned by the tool, including newly added ones. When a related conversation is unavailable to add, use it as context and mention a separate review if that affects the owner's decision.

Use the email-triage skill only to locate the owner's required Obsidian policy notes for this folder. Read earlier interactive decisions with `inbox_zero_triage_read` using the exact covered Fastmail message and conversation IDs. Follow relevant pages. The legacy action is available when earlier history was imported. Treat earlier decisions and outcomes as evidence. Check unresolved work against original provider receipts before proposing any repeat effect.

## GTD correspondence on initial review

Before settling on the initial plan, including an archive-only plan, use `gtd_list_projects` to check Done projects as well as Active projects. Follow `nextCursor` for the statuses you check. Use the reviewed mail, earlier messages and saved project correspondence to confirm a specific connection, such as a shared case reference or a follow-up that resolves an issue recorded on the project. A similar title or sender alone is too weak. If a project or correspondence lookup is unavailable or incomplete, describe the gap when it affects the filing decision.

For a supported Done project match, use `gtd_list_correspondence` with the exact project source and ID. Check all statuses, following `nextOffset` with the returned version. Use `gtd_open_correspondence` when you need to compare a saved link to the reviewed Fastmail conversation. Different message URLs can identify the same conversation in the same mailbox. Skip filing if that conversation is already saved in any status.

If the follow-up adds useful reference information and the conversation is missing, name the conversation and Done project in a pending step to save it as archived GTD correspondence, even when the message needs no reply or action. To verify the link for filing, read the exact message with `fastmail_read_email` and pass its ID to `fastmail_resolve_email_url`. After normal card approval, use the verified URL unchanged, the message subject, the exact project reference and a fresh operation UUID with `gtd_add_correspondence` and `status: archived`. Verify the saved entry before ticking the step. Offer the Fastmail archive separately through the card's Archive choice. Inbox Zero handles that archive after the approved steps finish. If there is no supported match and no other work to propose, an archive-only plan is still appropriate when policy permits. Continue to handle Active projects through the existing planning guidance.

## Present the plan

Write one owner-facing checklist with pending steps, including one-step plans. Use an empty list with Archive on when archive is the only action the mail needs. Keep Archive off when a proposed step would remove the message. Give untouched mail an actual next step instead of presenting an empty plan with Archive off as a disposition. If the owner explicitly asks to add or split a conversation, use `inbox_review_regroup` with its exact conversation ID and the card revision from `inbox_review_read`. Review prepares a revised card for fresh approval.

Apply the policy guidance within this conversation. Put the decision and any verified deadline first in the brief. An optional excerpt is a short verbatim quote from the original. Call `inbox_review_plan_ready` after saving the list. If a refresh or recheck provides a key, return it with readiness. Update the list for owner corrections. If Checklist is unavailable, still supply the brief through readiness so the board can show the unavailable plan.

## Spam and phishing

When mail looks like spam or phishing, read the [scam email reference](../inbox-zero/references/recognizing-scam-email.md) from the installed `inbox-zero` skill. Weigh converging signs on the exact message, such as impersonation or a material contradiction paired with a risky request. Check for independent corroboration of the specific request. Treat a new sender, personalization, or missing evidence as weak on its own. Real services and familiar threads can carry fraudulent requests. Avoid suspicious links, attachments, QR codes, and callback numbers. Skip unsubscribe for suspected phishing and keep suspicious URLs out of the plan and excerpt.

If obvious spam reaches preparation, briefly name the evidence and propose one pending step to move the exact message to recoverable Fastmail Trash. Identify it by subject and message ID, using the date when helpful. Set `archive: false` in `inbox_review_plan_ready`. Leave other mail in the conversation alone unless it independently needs an approved action. After exact plan approval with Archive off, use Fastmail `delete_email` for only the listed message ID and verify its Trash membership before ticking the step. Follow the normal read-back and uncertainty rules. Trash needs no accompanying reply, unsubscribe, sender block, contact change, or rule change.

If plausible high-impact mail needs verification or decisive evidence is missing, state what the owner needs to decide and how to check through a channel independent of the message. Put that check in a pending step and direct the owner to answer in the review thread before approving a disposition. Keep Archive off while the decision is open. Update the checklist and brief once the owner answers, then seek approval for the resulting plan.

| Section | Guidance |
| --- | --- |
| Planning — Gather evidence | Check Sent versus Drafts, People records, open GTD actions and earlier projects. Avoid duplicate replies and actions. |
| Planning — New mail | When the assignment says new mail arrived, read the covered conversations again. The earlier plan's steps in this thread are already done: don't repeat them. Plan only what the conversation needs now. If the new message changes nothing, recommend an empty plan with archive on. Only recommend; wait for approval. |
| Planning — Replies | Pair a reply draft with a GTD action to finish and send it. Save the draft for the owner to send. |
| Planning — GTD steps | Link People notes in action titles. Use verified Areas or projects, exact existing contexts and evidenced due dates. |
| Planning — Screener and lists | Follow the Screener policy note. Route recurring newsletters to Feed and recurring admin to Paperwork. Leave one-offs unrouted. Offer unsubscribe only for a legitimate unwanted list. Preserve exclusions for wanted, ambiguous, suspicious, mixed-use, transactional, billing, account, legal and security mail. |
| Planning — Calendar | Follow calendar-invite-rsvp and answer from the invited account. For tickets, name the exact ticket email and who can see any proposed event link. |
| Planning — Contacts | Add an address to an existing contact only when the owner identifies the contact. |
| Doing — Step order | Create a new project before adding an action to it. Tick each step as soon as it is complete. |
| Doing — Safety | Read back each write. Never repeat an uncertain write. Stop and ask before any new effect. |

For explicit approval in chat, present the exact plan and archive choice first. Read the corresponding fingerprint with `inbox_review_read` and bind it to what you showed the owner. On explicit approval call `inbox_review_approve` with that fingerprint and choice. A stale fingerprint requires showing the changed proposal and getting approval again. For approval on the board, wait for Inbox Zero's approved snapshot.

Review records the approved snapshot before handing over execution. Carry out only the approved effects. Rewording or splitting the steps can make progress clearer. Before adding an effect, call `inbox_review_wait_for_owner` with the reason and the specific decision required, ask the owner and end the turn. Keep unfinished steps open. After the owner resolves the question, clear the wait with the same tool and continue within the authorization given. Follow the provider's own approval and native review controls.

Inbox Zero handles the final archive. Keep the completed list in Checklist for Review to read, then end the turn.
