# Email Unsubscribe

Ask BB to unsubscribe from an exact message in Gmail or Fastmail. The
`email_unsubscribe` tool takes `provider`, `account`, and `emailId`. Use the
connected Gmail address, or the authenticated Fastmail JMAP address or account
ID. A thread ID or a sending alias is insufficient evidence of the source.

Both integrations need their existing mailbox connection. Fastmail uses its
JMAP token. For `mailto:` requests, Gmail uses its existing Gmail modify scope
and Fastmail uses JMAP submission if the current grant allows it. Only a
matching primary delivery address can be used to send or to fill a page.

The tool renders the selected message locally from bounded MIME supplied by
the connected provider. It can submit a signed RFC 8058 request, recognize a
confirmation page, submit a simple same-origin HTTPS form, start a BB browser
subthread for interactive pages, or send an unsubscribe email. It reports an
accepted request separately from a confirmation. A receipt prevents automatic
repeat submissions for the same account and message after an uncertain result.
An interrupted receipt requires manual follow-up.

An unexpected one-click POST response leaves the receipt `unverified`. Its
`diagnostics` include a validated `httpStatus` when available, a fixed
`responseClass`, and `nextStep: manual_confirmation`. The response class
describes the HTTP response and cannot establish whether the subscription
changed. Check the subscription manually. The tool returns the saved receipt
on later calls for the same message instead of submitting again.

## One-click authentication

The tool checks the original MIME with strict DKIM verification. One passing
signature must cover the exact `List-Unsubscribe` and `List-Unsubscribe-Post`
headers used for the request. BB also requires sender alignment and rejects
testing keys and partial body coverage. It retries a transient DNS error once
within the lookup budget. A TXT record may have several strings. Several TXT
records for the same selector are ambiguous. [RFC 8058 §4](https://www.rfc-editor.org/rfc/inline-errata/rfc8058.html#section-4)

When verification cannot establish coverage, the tool returns `needs_user`
with `one_click_signature_unverified` and a `signatureIssue`. The issue
distinguishes a missing signature in the stored copy, insufficient coverage,
failed verification, signing-policy rejection, a missing key, ambiguous key
records and an unavailable check. It describes what BB could establish when it
checked the stored copy. It cannot reconstruct the message or DNS at delivery.
Malformed or duplicate one-click headers stop the workflow with
`one_click_headers_invalid`. Neither outcome contacts an unsubscribe destination.

Fastmail documents inbound authentication and its own Unsubscribe control.
The control's `X-ME-VSSU` marker indicates that Fastmail's filter found
unsubscribe details. The MIME APIs provide the stored message, including
authentication trace headers. BB needs evidence that authenticates the exact
unsubscribe fields, so message headers such as `Authentication-Results` and
`X-ME-VSSU` cannot authorize a POST. The `$canunsubscribe` keyword in
RFC 9979 is advisory, and JMAP allows clients to supply keywords on import.
The public APIs do not document provider-controlled evidence binding a DKIM
pass to the exact fields of the selected message. [Fastmail delivery](https://www.fastmail.help/hc/en-us/articles/1500000278262-The-email-delivery-process) · [Fastmail Unsubscribe](https://www.fastmail.help/hc/en-us/articles/6905792637967-Unsubscribe) · [Gmail message format](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages) · [RFC 9979 §6.1](https://www.rfc-editor.org/rfc/rfc9979.html#section-6.1) · [JMAP import](https://www.rfc-editor.org/rfc/rfc8621.html#section-4.8)

## Review an email unsubscribe

If one-click stops, the agent tool can offer a separate `mailto:` request
when an aligned, valid DKIM signature covers `From`, `List-ID` and the
`List-Unsubscribe` header containing that address. The message must identify
the primary mailbox as its recipient. The result shows the list ID and the
sending and destination addresses. If the user explicitly approves sending
that email, pass the returned `reviewedMailto.id` as `mailtoReviewId` on the
same account and message in the same thread. The review expires after ten
minutes or on plugin reload. BB rechecks the exact MIME and signature before
sending and uses the same durable receipt as the original attempt. The provider
must already support sending from that address. Inbox Zero's review keeps its
own exact-method approval flow. [RFC 2369 §3.2](https://www.rfc-editor.org/rfc/rfc2369.html#section-3.2)

If BB cannot verify an email request, use the sender's subscription settings
through a site you already trust and check the specific list there. In Fastmail,
the message's own Unsubscribe control may be available for manual review.

For ordinary unsubscribe pages, the tool prefers the HTML footer when both
HTML and plain text are available. It follows bounded HTTPS redirects and
rechecks each destination before connecting. It handles simple GET and POST
forms when the controls and recipient are clear. A loaded page alone is
insufficient evidence of confirmation.

## After unsubscribing

The bundled skill moves the exact source email to Trash once a request was
sent or may have taken effect (`confirmed`, `request_sent`, `unverified`, or
a browser child that reports one of those). It keeps the email when no request
went out, so the user can unsubscribe manually. Either way, it then counts the
sender's other mail still in Inbox or Screener and offers to archive it. It archives
only after the user explicitly agrees. Triage workflows keep their own
disposition rules.

## Browser fallback

When a page needs interaction, the tool starts **Finish email unsubscribe**
under the thread that requested it. The initial result is `in_progress` with
the child thread ID. BB notifies the parent when the child finishes or gets
stuck. Calling the tool again for the same message returns the recorded
outcome while the attempt is active or after it has settled.

The child uses BB Browser Automation in a fresh local headless session on
the parent thread's enrolled execution host. That host needs Chrome and the
built-in browser integration. The job ID in the child prompt expires after
ten minutes. Only the linked child can fetch the URL and verified receiving
address, when available, from the job. Those values can appear in the child’s tool history
or live preview. BB's normal browser permissions apply.

The child stops for sign-in, a CAPTCHA, or a change that could affect other
subscriptions. If the child exits without a result or BB reloads during the
attempt, the tool records an unverified outcome.

Provider messages and link tokens can contain personal data. Diagnostics
give fixed failure categories and omit URLs, response bodies, and account
details. Browser or form results describe the response received, and future
delivery can take time to change.
