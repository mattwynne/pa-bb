---
name: email-unsubscribe
description: Unsubscribe from the mailing list linked to one exact Gmail or Fastmail email at the user's request, then trash that email and offer to archive the sender's other mail.
---

When the user asks to unsubscribe from one exact email, follow these three steps in order: unsubscribe, delete the source email, then offer to archive the sender's other mail. All three steps need the exact provider message ID of the source email. Without that ID, ask which email the user means. Never act on a sender address, thread ID or subject match alone.

Inside Screener triage, email triage or an Inbox Zero run, that workflow's approved disposition and routing rules govern. Use step 1 there, and skip steps 2 and 3 unless the workflow explicitly asks for them.

## 1. Unsubscribe

Call `email_unsubscribe` with `provider`, `account`, and the exact provider message `emailId`. For Gmail select the connected email address. For Fastmail use the authenticated JMAP account ID or login address. An MCP sending alias does not identify the JMAP account.

Report the returned method and outcome. For `in_progress`, link the BB child thread using `@thread:<childThreadId>`. BB will deliver its result or blocker to the parent. Wait for that result before step 2. `confirmed` requires an acknowledgment, and `request_sent` means the endpoint accepted RFC 8058 or the mailbox accepted a mail request. An `unverified` result can mean the request took effect. Do not retry it automatically. If `draftMayRemain` is true, the Fastmail Drafts folder may contain the request.

If `diagnostics.nextStep` is `manual_confirmation`, report the HTTP status and response class when available, and suggest checking the subscription manually. These fields describe the response and cannot establish whether the subscription changed. Do not replay the request or automatically try another unsubscribe method.

If BB opens **Review unsubscribe site**, wait for the user to choose **Unsubscribe** or **Skip** in the BB card. One approval lets BB visit the reviewed site and submit a supported form for this list if needed. The choice belongs to the user in the card. Use the result BB delivers before continuing with disposition. Keep message URLs, tokens and page content out of chat. Use the result's plain-language guidance if BB couldn't complete or confirm removal. Share technical diagnostics only if asked.

If BB opens **Review the new unsubscribe site**, wait for the user's choice in that card. If the user later explicitly asks to continue for this exact message, pass `resumeApprovedWebsite: true`. A saved redirect can reopen the new site's approval and continue from the saved destination. Older redirect stops without a saved destination cannot continue. Use the tool's guidance and leave the saved result in place.

If the user asks again after BB stopped before sending the form, call `email_unsubscribe` for the same exact message. BB can show **Visit unsubscribe site again** when the saved evidence supports it. The card explains that the previous visit may have changed the subscription. An older stopped-form receipt qualifies for a fresh website-only approval when it matches the original receipt format and the message still supplies an eligible link. The older receipt cannot distinguish one-click being skipped from a website explicitly rejecting it. Wait for the user’s choice in BB. If BB shows a second card for an exact list option, only the user can select it. Use `receiptOnly: true` for the exact message when asked to explain the saved outcome or link category. It reads the message and receipt without contacting the website. Use the returned recovery guidance when explaining which evidence and approval are needed. When BB cannot prove the scope of a page or bound the browser interaction, use the result’s guidance.

Pass `resumeApprovedWebsite: true` only for a fresh, direct request to continue on the previously approved website for that exact message. BB can reuse the approval if the saved stop binds it to the exact message and link, and shows that the form and one-click were never submitted. If the receipt shows a supported stop but cannot establish the earlier approval, ask the user to select **Visit again and unsubscribe** in BB and explain why the earlier approval could not be reused. Report a confirmed website form as a website unsubscribe.

If `reviewedMailto` is present, show its list ID, sending address and destination address and ask whether to send that list's email unsubscribe request. Wait for explicit approval of that email. Then call `email_unsubscribe` again in the same thread with the same provider, account and source message, using `reviewedMailto.id` as `mailtoReviewId`. The review expires after ten minutes or a reload. Apply steps 2 and 3 to the final result. If the user declines or the tool offers no reviewed request, relay its manual guidance and keep the source message.

## 2. Delete the source email

Move the exact source email to Trash only when an unsubscribe request was sent or may have taken effect:

| Final status | Source email |
| --- | --- |
| `confirmed`, `request_sent` | Move to Trash |
| `unverified` for a reviewed website | Keep it and report what prevented BB from confirming the unsubscribe |
| Other `unverified`, including `manual_confirmation` | Move to Trash |
| `page_opened` | Keep it and report that BB opened the page |
| `in_progress` | Wait for the child, then apply this table to its final result |
| `needs_user` (including `one_click_signature_unverified`), `unavailable`, an error, or a blocked child | Keep it |

When you keep it, say so, and explain that the user still needs it for a manual unsubscribe. Link the original message with its provider link when available. Then continue to step 3.

To delete:

- **Fastmail:** call the Fastmail delete-email tool with only the source email ID. It moves the email to Trash, where it can still be recovered.
- **Gmail:** call the Gmail modify-labels tool for the source message ID and add the `TRASH` label.

Read the email back and confirm it is in Trash. If the move fails or its outcome is uncertain, report that and do not retry blindly.

## 3. Offer to archive the sender's other mail

Make this offer every time, whether the source email was trashed or kept. This step is only an offer. Never archive in bulk without the user's explicit yes to the stated count and address.

1. Take the exact sender address from the source email's From header. If it has no single clear address, say so and skip the offer.
2. Search for other mail from that exact address that is still in Inbox or Screener. For Fastmail, search `from:<address> in:Inbox`, and `from:<address> in:Screener` when the account has a Screener mailbox. For Gmail, search `from:<address> in:inbox`. Follow every page cursor. Keep only results whose From address matches exactly, ignoring case, and exclude the source email.
3. If nothing matches, say so. Otherwise ask, for example: "There are 14 other emails from no-reply@news.example.com in Inbox or Screener. Archive them all?"
4. After a clear yes, archive only the email IDs you counted. Archiving removes mail from Inbox and Screener. It never deletes mail.
   - **Fastmail:** preview `fastmail_update_email_labels` with `removeLabels` for the Inbox and Screener memberships each email has, then apply with `apply=true`. Use at most 50 IDs per call. If the tool refuses an email because no membership would remain, use the Fastmail archive-email tool for that ID instead.
   - **Gmail:** call the Gmail batch-modify tool with the message IDs and `remove_label_ids: ["INBOX"]`, and keep its readback verification on.
5. Report how many emails were archived and list any that failed or are uncertain. Do not blindly retry uncertain writes.

If the user declines or does not answer, leave those emails where they are.
