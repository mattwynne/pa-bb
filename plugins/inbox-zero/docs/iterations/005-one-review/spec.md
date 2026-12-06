# Inbox Zero iteration 005 — One review, typed checklist

Iterations 001–004 stacked several review modes, two execution routes and many optional flags. This iteration replaces them with one review and one execution route.

## One review per mailbox

- The only setting is the Fastmail mailbox. Screener is the default, else Inbox. Review queues conversations oldest first.
- Changing the mailbox ends the current review. A running checklist or standing archive settles first, then the new review starts. There is no Stop, Resume or Interrupt.
- Review prepares the first three open conversations in queue order. Now selects the first ready card and keeps it visible as other cards become ready, including during a refresh. Skip sends the card to the back.
- When the mailbox is clear, Review says so. Opening Review again checks the same mailbox for new mail. Conversations left as *Needs you* or *Blocked* stay in Results unless new mail arrives in them.
- Each email has its own Personal thread, grouped under a parent thread in the sidebar. Archiving either thread does not stop the review. Review reopens a thread when it next needs it.
- Older saved sessions (fixed batches, whole-folder discovery without slots, chat recovery) are treated as finished on load.

## Conversation status

Each conversation has one status: found → screening → preparing → ready → applying → done, needs you, blocked or moved.

## Typed checklist

Row types:

| Row | Provider call |
| --- | --- |
| Create GTD project, add GTD action, save reply draft | GTD and Fastmail Inbox Zero RPCs (existing) |
| Link conversation to project | GTD `addCorrespondence`, read back with `readCorrespondence` |
| Add sender to Contacts, route to Paperwork or Feed | Fastmail `inboxZeroRouteState` / `inboxZeroRouteWrite` |
| Unsubscribe | Email Unsubscribe `unsubscribeReviewInspect` / `unsubscribeReviewApply` |
| Add or move an event | Destination calendar RPCs for search, exact reads, creation and updates |
| Answer an invitation | Fastmail `inboxZeroInviteState` / `inboxZeroInviteReply`, or Google Workspace `inboxZeroGoogleInviteState` / `inboxZeroGoogleInviteReply` |

Every provider pair reads state with a proof hash, then writes only if the proof still matches and reads the effect back. The calls are restricted to the Inbox Zero caller. An invitation is answered by the invited attendee's own account, following the calendar-invite-rsvp skill. A website-only unsubscribe is a *Needs you* row that does not block the archive.

The preparation agent proposes typed rows with `inbox_review_card` and changes them with `inbox_review_revise`. Review verifies each row while preparing the card. Unverified rows show the reason and cannot be selected. Questions and changes happen in the email's thread chat; approval only comes from the checklist.

For a digital ticket, Review verifies the selected message through Fastmail and offers its link as an unchecked option on the calendar row. The approval identifies the message and explains who can see the link. Calendar creation supports the link on both destinations. Google Calendar can also append it to an existing description using a conditional update. An unavailable link leaves the event available for separate approval.

On approval, Review's executor:

1. Checks once, right before writing, that the messages are still in the mailbox, the source is unchanged and no new related mail has appeared. If anything changed, the card is prepared again with a short notice.
2. Runs the selected rows in a fixed order, reading back each effect. A conditional write that reports a change before anything was written prepares the card again.
3. Archives the reviewed messages.

A row that cannot be confirmed ends as *Needs you*, and later rows and the archive are not run. Uncertain writes are never replayed, including after a restart.

## Message bodies

Cards do not read message bodies. The preparing agent supplies an optional excerpt: a short verbatim quote of the most relevant lines, without forward headers, signatures or quoted history. Review shows it as the card's quote and does not verify it. Review still checks message IDs, folder membership, version and identity fingerprints and the original link.

Standing rules keep Review's own reader, because the screening agent has no tools. Fastmail reads every text part of a message, skipping image, audio and video parts, up to 500 parts. HTML-only parts use their visible text. A body that still can't be read reports a specific reason, such as `body_parts_limit`, and the email goes to review.

## Acceptance checks

- Node and Cucumber tests cover discovery, screening, look-ahead, related-mail freshness before writes, mailbox change during a running write, parent and email thread archive, restart during writes, Skip, each row type, and HTML-only bodies.
- A disposable stock BB instance with synthetic Fastmail, GTD and agent fixtures. Check desktop and narrow layouts, keyboard navigation, tabs, disclosure and the empty, clear, preparing and needs-you states.
