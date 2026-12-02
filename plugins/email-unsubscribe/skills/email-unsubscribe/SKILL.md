---
name: email-unsubscribe
description: Unsubscribe from the mailing list linked to one exact Gmail or Fastmail email at the user's request.
---

Call `email_unsubscribe` with `provider`, `account`, and the exact provider message `emailId`. For Gmail select the connected email address. For Fastmail use the authenticated JMAP account ID or login address. An MCP sending alias does not identify the JMAP account.

Report the returned method and outcome. For `in_progress`, link the BB child thread using `@thread:<childThreadId>`. BB will deliver its result or blocker to the parent. `confirmed` requires an acknowledgment, and `request_sent` means the endpoint accepted RFC 8058 or the mailbox accepted a mail request. Use the original message's provider link for manual follow-up if needed. An `unverified` result can mean the request took effect. Do not retry it automatically. If `draftMayRemain` is true, the Fastmail Drafts folder may contain the request. Follow separate workflow instructions when triaging Screener.

If `diagnostics.nextStep` is `manual_confirmation`, report the HTTP status and response class when available, and suggest checking the subscription manually. These fields describe the response and cannot establish whether the subscription changed. Do not replay the request or automatically try another unsubscribe method.

For `one_click_signature_unverified`, relay the receipt's guidance and stop. The signature check stopped the workflow before any unsubscribe request. Leave any further action to the user after manual review.
