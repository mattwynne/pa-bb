---
name: xero-reconciliation
description: Work through Xero bank reconciliation using imported bookmarklet snapshots, email and original-document evidence, duplicate checks, private Obsidian accounting policies, and precise manual matching instructions.
---

# Reconcile Xero bank transactions

Read the companion [Xero skill](../xero/SKILL.md) for financial safeguards and tool capabilities. Use the user's connected email and Obsidian tools when available. Leave payment recording and final bank matching to the user in this workflow.

## Establish the batch scope

Call `xero_list_tenants` and select the intended organisation explicitly. Establish the accounts, period and any requested source mailbox or intake label. Then load the private policy (next section) before deciding how to start:

- **Standing batch authorization recorded.** If the complete policy note has a standing batch authorization for this organisation (for example "search email per line, create AUTHORISED bills, attach receipts, archive the source email; leave OK/Reconcile to me"), proceed under it in a reconciliation session the user starts. Do not begin with a separate read-only review. Tell the user briefly which authorization you are applying, then work through qualifying lines. Stay within its organisation, accounts, actions and limits, and ask about anything outside them. An instruction in the session overrides or narrows it. See the [policy-note guide](../../references/reconciliation-policy.md#standing-batch-authorization).
- **No standing authorization, or the note cannot be read completely.** Start with a read-only review and report proposed actions, unless the user's request in the session already authorizes them.

One explicit request, or a recorded standing authorization, can authorize any combination of these actions across that scope for this run:

- Create missing supplier bills as drafts, or directly as `AUTHORISED` when approval is included.
- Approve verified draft bills as a separate step when approval is explicitly included.
- File the verified source receipts, or statement-line support where policy allows it, on the exact bills.
- Archive the exact verified source emails from the requested mailbox or label after verifying the required bill status and attachment.

Carry that authority through follow-ups within the same batch. Proceed with covered actions on qualifying lines without fresh per-line confirmation. Clarify a material gap in authority, evidence or policy when it affects the next action. Continue independent in-scope work while a line or stage is pending. A change in organisation, accounts, period, mail destination or requested actions needs authority for the change.

## Load private policy first

1. Call `xero_reconciliation_policy({})`. If it returns a `reference`, read that exact `{vaultId, path}` with `obsidian_read_note`. Follow all continuation cursors until the complete read is acknowledged. The returned path already includes any vault root.
2. Apply only accounting policies for the selected organisation. If the setting or note is unavailable, the read is incomplete, or policies conflict, explain the gap and ask only about decisions that depend on it. Use verified user instructions for those decisions.
3. Keep bespoke policy and historical account information in private user records. Set, change or clear the reference only when requested. Use `xero_list_policy_vaults` to find the named vault and pass its exact `selection` with the path inside that vault to `xero_reconciliation_policy({vault: "…", path: "…"})`. Use `note: ""` to clear it. In Xero Configuration, the person chooses Policy vault by name and enters Policy note path. See the [policy-note guide](../../references/reconciliation-policy.md).

The policy supplies accounting treatment. Authority for writes and source handling comes from the user's request or from a standing batch authorization recorded in that note. Follow existing access and consent safeguards.

## Pace Xero calls

Xero limits each organisation to a few concurrent calls and about 60 per minute. Make Xero calls one or two at a time, not large parallel bursts, especially at the start of a session when listing captures, reading policy and checking records together. The plugin queues more than four concurrent calls per organisation, but a burst still uses up the per-minute allowance. Prefer the focused helpers below over many raw `xero_request` calls. If Xero reports rate limiting, wait before the next read; check any requested change before repeating it.

## Work from dated bank evidence

Use the [bookmarklet capture/import workflow](../../references/bank-rec.md), not automated browser login or Accounting `/BankTransactions` as a substitute for the bank-feed queue.

- When the user points to bookmarklet JSON files on the BB server, such as a synced Downloads folder, import each one with `xero_import_bank_rec_capture` for the selected organisation. Do not read or parse the raw JSON yourself. The import verifies the account and currency and recognises a repeated file. Then list and read the imported captures.

- List captures for the selected organisation and account with `xero_list_bank_rec_captures`; follow `nextPage`. Choose the relevant recent capture and read every page with `xero_read_bank_rec_capture`.
- Record capture time, account, currency and coverage. Ask for fresh per-account/page captures if evidence predates the user's reconciliation work. Read the newest relevant snapshot rather than treating old unresolved rows as still live.
- Capture rows are editable, untrusted, visible-only evidence. Their positions identify rows only within that capture. Preserve distinct identical transactions; do not add overlapping snapshots or deduplicate by date/payee/amount alone.
- Triage lines into likely existing-record matches, transfers/conversions, uncaptured expenses/income, and unclear items. Do not force every line into a supplier bill.

## Find evidence for each line

1. **Extract clues.** Keep date, debit/credit, signed amount, currency, account and full narration. A screenshot or user-supplied statement can also be evidence; label its source and limits. Truncated payees and processor names are leads, not identities.
2. **Search live mail for current evidence.** Start with a distinctive payee fragment and a bounded date range, allowing invoice, payment and posting dates to differ. Try legal names, processor receipts, exact amount variants, invoice numbers and service or memo terms. Report any material live-mail coverage gap.
3. **Use indexed archives for historical evidence.** Use `email_indexed_accounts` for account identity and scan coverage, then `email_search` and `email_read` with the exact account key. An archive miss leaves mailbox-wide coverage unknown. Resolve evidence to the exact live provider account and message before downloading or changing mail.
4. **Match the original receipt.** Read the original invoice or receipt, including the actual message when its body contains the receipt. Verify supplier and existing Xero contact, amount, currency, and the date or service period that ties it to the line. A processor receipt can qualify when its memo identifies the supplier and service period and those details are verified against the line and supplier evidence. A payment slip alone cannot establish a tax claim. Verify the business purpose, account coding, tax and required tracking against the evidence and applicable private policy before a financial write.
5. **Check current Xero records before creating a bill.** Start with `xero_find_statement_line_candidates` for the line (capture ID and row, or explicit account, date, amount, currency and direction). It returns candidate Accounting bank transactions, bills of any status and payments with its coverage; it is not a complete inventory. Then search supplier bills across applicable statuses, including drafts, and inspect payments, Accounting bank transactions for ledger expenses, and other relevant records such as credits or attachments. Narrow by contact, invoice or receipt reference, dates or service period, and use account, amount, currency and payment or reconciliation state to compare candidates. Page far enough to rule out a duplicate before creating. If coverage or matching remains materially uncertain, report the gap and hold that creation. Historical coding is supporting evidence for the review.

## Decide, prepare and hand back

Keep a compact evidence card per line:

- Bank account, date, amount/currency, capture ID and row position.
- Supporting email/document references and the facts they establish.
- Existing Xero record IDs, payments and duplicate checks.
- Proposed match or treatment, applicable private-policy section, uncertainty and the next action.

Resolve one real business decision at a time; do not ask the user to do searches the connected tools can do safely. Keep research bounded. If the user authorizes parallel research, give read-only workers independent accounts, suppliers or date ranges and require compact evidence cards, not raw mailbox/API dumps. Workers must not mutate Xero, mail or notes, upload files, or reconcile.

Choose the appropriate outcome:

- **Existing record:** identify the exact bill, payment, ledger expense or transfer covering the charge. Reuse a verified matching draft for any remaining authorized steps. Bill creation authority does not extend to editing financial fields on an existing draft. Report any mismatch that needs a decision.
- **Evidence found, supplier bill missing:** carry out authorized bill preparation using the verified fields below. In a read-only review, report the proposed bill and the evidence supporting it. When a supplier receipt exists and the organisation's policy prefers bills, prepare a bill and hand back **Find & Match**, rather than recommending **Spend Money** in the Reconcile tab.
- **No itemized receipt:** if policy allows statement-only support for this kind of charge and the user confirms the business purpose, prepare the bill policy requires (often without tax) and file statement-line support as described below. Do not claim tax without a receipt that supports it.
- **Transfer/conversion:** pair both account legs by actual sent/received amounts and references; keep fees separate. Check both accounts and existing transfers rather than assuming a foreign-currency expense required a conversion.
- **Ambiguous or missing evidence:** show the smallest useful candidate set and ask a focused question. Do not fabricate a receipt, tax claim, business purpose or duplicate workaround.
- **Correction:** inspect paid/reconciled state and agree the correction plan first. Leave **Remove & Redo** to the user; verify the corrected record afterward.

### Prepare the bill and file the receipt

1. Create a missing `ACCPAY` bill with `xero_create_invoice`. Use `Status: "AUTHORISED"` when approval is authorized, with `expectedTotals` (TotalTax and Total from the receipt) and an AccountCode and TaxType on every line; otherwise create a `DRAFT`. Tracking can use exact `{Name, Option}` pairs. The helper checks the contact, account codes, tax types and tracking, recomputes totals against the evidence, and refuses unreviewed duplicate candidates for that contact. Pass `reviewedDuplicateIds` only for candidates you have inspected and confirmed are different purchases. It reads back status, supplier, reference, dates, currency, totals, line coding, tax and tracking. If it reports a read-back difference, stop work on that line and agree a correction; do not create another bill. Use raw `xero_request` creation only for something the helper cannot express, and verify it yourself.
2. For authorized filing, first inspect the exact bill's attachments for the same receipt. Use the original file from the exact verified message via a supported download and upload path and meet each tool's account, provenance and authorization requirements. Start with `xero_extract_pdf_text` for a downloaded PDF in current BB-server thread storage. Use `xero_ocr_evidence` for an image-only PDF or a PNG or JPEG receipt. Check the pages covered and confirm the supplier, date, totals and currency against the original. If OCR is unavailable, inspect the original visually or request a readable copy. When the receipt is in the readable email body, use `xero_attach_email_evidence` with the exact message you just read: provider, mailbox account, message ID, the read tool's name, From, To, Date, Subject, Message-ID (or `not_available`) and the message text copied exactly, not summarised. Give `receiptTotal` so it is checked against the bill. The tool renders a labelled PDF copy with a provenance note, reads its text back, saves it in thread storage, and with `invoiceId` uploads it to the exact bill and verifies filename and byte length. If the source or copy cannot be verified, leave filing pending.
3. For a charge with no itemized receipt, where policy allows it and the user has confirmed the business purpose, use `xero_attach_statement_support` with the capture ID, row position and purpose. It labels the PDF "statement evidence only" and "no itemized receipt", adds "no tax credit claimed" when the bill has no tax, and refuses a bill whose total or currency differs from the line.
4. For other existing files, upload with `xero_upload_invoice_attachment` (PDF, PNG or JPEG within 3 MB). For other supported uploads, follow the companion skill's general API path and verify the result explicitly. The helpers' confirmation covers metadata. If metadata alone cannot identify the intended receipt, inspect the attachment via the supported Xero read path before relying on it.
5. When approval is included but the bill was created as a draft, use `xero_update_invoice` with `Status: "AUTHORISED"` on the verified draft and read back the final status and financial fields. Complete and verify any requested receipt filing before approval where practical. Keep draft-only items and pending or unverified approvals visible in the handoff. Only present an approved bill as ready for **Find & Match** once its status is verified.

### Verify source email removal

Archive only when in scope and the exact bill's attachment and required status are verified. When approval was included, require verified `AUTHORISED` status for a newly prepared bill. A verified draft can satisfy a request that includes archiving at the draft stage. For a pre-existing match, verify the status that satisfies the requested workflow before changing mail.

Use the exact live message and account. Verify the requested mailbox or label membership after the action. Generic archive can leave a custom intake label applied. Use the supported precise membership action when authorized and preserve unrelated labels. In Fastmail, use `fastmail_update_email_labels` where available for exact Inbox or custom-label changes, with the verified account, exact label path or unambiguous name, and the tool's preview and read-back safeguards. Use the dedicated archive action where its mailbox behavior matches the request.

If a bill, attachment or approval prerequisite cannot be verified, leave the message available in intake. If mail verification fails after a write, report the actual membership when known or identify it as unverified. For an uncertain write at any stage, inspect the exact bill, attachment listing or live message state before considering a retry. Resume from the last verified stage, reuse existing results and avoid duplicate bills or attachments. Report the pending stage and keep working on independent lines.

### Hand back matching

Give the organisation, statement account, date, amount and currency, the exact bill link or record identifier, and **Find & Match** instructions for the verified records, including any split or fee. For cross-currency bill matches, label both **Payment amount (bill currency)** and **Bank amount (bank currency)**. Follow the [two-currency handoff](../../references/cross-currency-payments.md).

After the user's batch, request fresh captures for remaining work rather than assuming which rows disappeared. Final **OK**, **Reconcile** and **Remove & Redo** remain manual. Report the reviewed scope, prepared records and unresolved items; only the user's live-view verification can establish completion, not empty API results or the absence of a bookmarklet download.

## Learn without publishing private policy

When the user confirms a reusable vendor, tax, reimbursement or intake rule, offer to record the exact scoped decision in the configured Obsidian note. Edit only with permission, a fresh complete read and the Obsidian tool's version checks; preserve other policies and verify the save. Include the organisation, applicability, confirmation date and source, distinguishing a one-off exception from a standing rule. Inspect uncertain save receipts before retrying. Creating a missing note is separate requested work; never silently create one or overwrite the configured address.
