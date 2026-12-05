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

When verification cannot establish coverage, the tool reports
`one_click_signature_unverified` and a `signatureIssue`. Its fixed categories
describe the stored copy and the check, including whether it could find and
validate a key and a signature covering the required headers. Invalid headers
yield `one_click_headers_invalid`. The check stops before issuing any
unsubscribe request. The default explanation says BB couldn't check the link.

Fastmail documents inbound authentication and its own Unsubscribe control.
The control's `X-ME-VSSU` marker indicates that Fastmail's filter found
unsubscribe details. The MIME APIs provide the stored message, including
authentication trace headers. BB needs evidence that authenticates the exact
unsubscribe fields, so message headers such as `Authentication-Results` and
`X-ME-VSSU` cannot authorize a POST. The `$canunsubscribe` keyword in
RFC 9979 is advisory, and JMAP allows clients to supply keywords on import.
The public APIs do not document provider-controlled evidence binding a DKIM
pass to the exact fields of the selected message. [Fastmail delivery](https://www.fastmail.help/hc/en-us/articles/1500000278262-The-email-delivery-process) · [Fastmail Unsubscribe](https://www.fastmail.help/hc/en-us/articles/6905792637967-Unsubscribe) · [Gmail message format](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages) · [RFC 9979 §6.1](https://www.rfc-editor.org/rfc/rfc9979.html#section-6.1) · [JMAP import](https://www.rfc-editor.org/rfc/rfc8621.html#section-4.8)

## Review an unsubscribe site

BB asks permission to use an eligible page when an ordinary unsubscribe link
goes to a different website or BB can't establish a clear match with the
sender's website. An explicitly requested interactive unsubscribe can skip
the website review for a bounded SendGrid group, Mailchimp audience, or legacy
Ghost(Pro) newsletter link when the exact message also supplies the required
footer evidence. BB validates the selected form or newsletter action and
preserves the original recipient and scope. The usual review remains available
for other eligible URLs. See the [provider coverage inventory](provider-coverage.md)
for the exact supported routes, sources, and exclusions.

BB can also offer a review when a one-click check fails and
the message supplies one clear HTTPS destination. A passing one-click check
still permits the existing signed POST. [RFC 8058 §3.2](https://www.rfc-editor.org/rfc/rfc8058.html#section-3.2)

The BB card explains why it needs approval and shows short website names where
available. **Website details** shows the exact website addresses without paths
or link tokens. Choose **Unsubscribe** to let BB complete removal from this
list on that website. **Skip** closes the review before a visit.

BB rereads the exact message and checks the approved URL before making a
bounded HTTPS GET. The request uses a checked public address. Redirects can
continue within the approved origin. If the reviewed GET redirects to an
eligible unsubscribe endpoint on another origin, BB saves the exact
destination privately and shows **Review the new unsubscribe site**. The card
shows both website addresses. **Continue and unsubscribe** authorizes a
visit and a supported unsubscribe on the new site. **Skip** leaves the new
site unvisited. A fresh request to continue for the exact message can
reopen that approval after a skip or reload. BB starts at the saved
destination and uses the same public-address checks. Further changes of
origin and cross-origin redirects after a form submission stop the flow.
Older redirect-stop receipts lack the saved destination and cannot resume.
BB does not repeat the original GET because it may already have changed
the subscription.
Page scripts and resources stay inactive and BB uses no browser profile. If the
page offers a clearly identified GET or POST form for this list, BB can submit
it once within the approved origin without entering personal details. An
explicit list selector must be retained. A form's single list option can be
submitted when its value matches the original link or the message's
`List-ID`. Rejected forms record fixed diagnostic categories such as
`list_selector_changed`, `ambiguous_submit`, and `unsafe_action`. An approved
HTML page can contain a hidden `List-Unsubscribe=One-Click` field as its only
POST field. BB submits it as a website form when there is one visible
unsubscribe button and the page and form action keep the exact approved URL,
including its opaque path or query. BB reports whether the site confirms
removal. A failed DKIM check still blocks the automatic RFC 8058 POST. For more complex
pages, use a subscription settings page you already trust and check the list there.

Each native confirmation is tied to its thread, account, message, destination,
and action. It expires after ten minutes or on plugin reload. Existing receipts
prevent repeat visits and submissions. An exact saved stop before form
submission can permit a separately approved website visit. An older
`reviewed_form_stopped` receipt records the stop but cannot distinguish
skipped one-click from an explicit rejection by the site. A recovery visits
the website under the current form checks and preserves the earlier receipt.
When the durable stop establishes that BB approved the same website for the
exact message and stopped at its operation field before any submission, the
user can explicitly ask to continue on that approved website. The agent
passes `resumeApprovedWebsite: true` for that request. BB reserves one new
attempt and checks the form and exact URL again. If the stop establishes
safety but cannot establish earlier website approval, BB asks for a new
website approval.
The tool reports `confirmed` when the
site acknowledges removal. If the site doesn't confirm or BB has to stop, it
reports what happened. The selective Inbox Zero RPC retains its existing
exact-method flow for verified list headers.

For a footer-only Fastmail message, Inbox Zero's preparation agent can assess
the full rendered text and nominate a numbered link. The evidence omits
website addresses and link parameters. BB checks the nomination against the
exact original and offers an unchecked row. Selecting it records the link
choice locally. Ask BB to unsubscribe in that email's review conversation to
see the website approval. BB checks the original again before visiting, and
requires the website approval even when the link uses the sender's domain.

## Review an email unsubscribe request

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

The bundled skill moves the source email to Trash after a confirmed removal
or a sent request. It also moves it after an uncertain automated request or
browser job that may have removed the subscription. It keeps the message if
the user still needs it to check or finish a reviewed web visit. Either way,
it counts the sender's other mail still in Inbox or Screener and offers to
archive it. Triage workflows keep their own disposition rules.

## Browser fallback

When an ordinary page outside the new site review needs interaction, the tool starts **Finish email unsubscribe**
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
