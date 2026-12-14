# Email correspondence for GTD projects

In a project’s Correspondence panel, open **Find and attach** to search the selected MsgVault archives. Match the subject and mailbox, choose **Verify**, then attach the verified conversation. The attachment goes to Active. Results with an ambiguous or unresolved match have no attachment action.

For the equivalent agent workflow, use `email_search`, then pass the selected result’s account key and local message ID to `email_resolve_archived_conversation`. Pass its verified URL and title to `gtd_add_correspondence`. For EML imports, MsgVault retains the original MIME digest and RFC Message-ID. Fastmail and Gmail check candidates within the originating account and verify the original bytes before returning a provider conversation link. A missing identifier, removed message, changed MIME, or unconfirmed provider response can leave a result unresolved or unavailable.

GTD project pages link to related Fastmail and Gmail conversations and show unread messages for active conversations. GTD keeps each project's active, archived and snoozed lists and shows them without reading Obsidian. The project note's conversation sections follow GTD. The connected mailbox owns read and unread state.

## Fastmail projection

GTD owns each Project's links to Correspondence Threads and their Active, Archived, and Snoozed states. A thread can be linked to several Projects, each with its own state. Fastmail and Gmail supply verified, account-qualified identities for supported links. Older saved URLs remain available and can acquire identity when verified. The same model can represent a Slack workspace and thread, with Fastmail providing the polling and label integration in this iteration.

In an enabled Fastmail account, the existing top-level **Projects** label contains a child named after each Active Project with eligible Fastmail correspondence. All messages in each linked thread appear under its Project, including Archived and Snoozed correspondence. The top-level **Active** label includes a thread as long as any eligible Project has that link Active. A Project that becomes Done, Deferred, or Someday loses its child label. Returning the Project to Active restores the label from GTD. The next reconciliation repairs changes to the managed labels.

A GTD change queues reconciliation immediately. The separate mailbox poll discovers new mail. The first complete read establishes a durable baseline without reopening historical references. A later incoming or sent reply returns the link to Active on eligible Projects, even if the reply has already been read. The baseline uses Fastmail's message-store order and IDs at the newest timestamp. A known draft that moves to Sent can also trigger reopening. Inbox and unread status are independent of these changes.

### Set up Fastmail projection

Projection starts off. In **Settings → Plugins → GTD [Experimental] → Correspondence projection**:

1. Check the primary personal Fastmail account. If GTD needs a token, follow the [Fastmail JMAP setup guide](../../fastmail/docs/jmap-labels.md) and save the token under **Settings → Plugins → Fastmail → Configuration**. Use the existing token if it already has mail access.
2. In Fastmail, ensure that account has a top-level **Projects** label. Return to GTD Settings and choose **Refresh status**.
3. Verify the shown account, review the managed-label scope, and choose **Enable projection**. The account comes from the authenticated JMAP session. If the JMAP token later points to another account, GTD stops applying to it until you disable the old binding and enable the newly verified account.
4. To change how often GTD checks the mailbox, save a **Mailbox polling interval** between 10 and 3600 seconds. The default is 60 seconds. **Disable** stops reconciliation and leaves the existing labels, messages, and saved correspondence in place. A request already sent to Fastmail may finish.

The settings take effect in the running plugin and persist across plugin reloads and BB restarts. Agents use `gtd_read_correspondence_projection` and `gtd_change_correspondence_projection` with the same checks.

#### Existing environment configuration

The legacy server variables remain optional fallbacks. Until the first saved Enable or Disable, a valid `PA_GTD_FASTMAIL_PROJECTION_ACCOUNT` supplies the enabled account, subject to the same JMAP account check on each pass. A saved Enable binds the selected account. A saved Disable overrides the environment opt-in across restarts. The saved polling interval takes precedence over `PA_GTD_FASTMAIL_POLL_SECONDS`. With neither a saved interval nor a valid environment interval, GTD uses 60 seconds.

Enabling makes **Active** and the direct children under **Projects** managed views. An unmatched legacy child is eligible for cleanup. Fastmail first removes managed memberships with conditional, read-back-verified message updates, using system Archive when a message would otherwise have no mailbox. It then deletes only an empty managed child with the provider's message removal option disabled. Partial reads and provider mismatches hold cleanup until a later pass. The integration uses a private GTD-only Fastmail RPC and the existing JMAP permissions. [JMAP mailbox deletion semantics](https://www.rfc-editor.org/rfc/rfc8621.html#section-2.5)

## Project note

Use `## Active conversations` for current work and `## Archived conversations` for reference on the project's Obsidian landing note. Store one Markdown bullet per conversation. Use the conversation's subject as the link text and its provider's conversation URL as the destination.

~~~markdown
## Active conversations

- [Workshop logistics](<conversation-url>)

## Archived conversations

- [Previous venue booking](<conversation-url>)
~~~

Use the same format for Fastmail and Gmail. Preserve the list order and use the saved URL unchanged when opening a conversation. Add an existing conversation to the list once its conversation URL has been verified.

GTD writes only these three sections, after each change, and keeps every line it already finds as written. It takes in an edit made in Obsidian when the TODO audit next reads the note, about every 11 minutes, if GTD's list has not changed since it last wrote or read the sections. When both changed, or a section holds something other than conversation links, GTD keeps its list, says why the note is not updated and leaves the note alone until they agree. A missing project note keeps its conversations; GTD does not create the note.

GTD keeps the full correspondence record. The note shows up to 40 Active and Snoozed links together in stable GTD order, plus up to 40 of the newest Archived links, within 15,000 rendered characters per section. Only links that appeared in the note can be removed by editing it. Mailbox projection uses the full GTD list.

GTD imported each project's sections once. The import waits and names the category for a project it cannot read exactly, such as an older `## Correspondence` section, until the note is fixed.

## BB display

The project page displays **Correspondence** alongside BB threads. Active conversations show the saved subject as a link and, when available, unread count, latest sender and message date. Use the Correspondence filter to switch to Archived and see its saved links.

Refresh on opening a project, returning to the BB window, and periodically while the GTD page is visible. Share in-flight lookups across views and limit concurrency. The Area-list indicator shows **Unread email** when an active conversation has confirmed unread mail. It shows **Mail status incomplete** when evidence is missing and none of the confirmed counts are positive.

Display supported saved links immediately. If a mailbox is disconnected, a conversation can't be resolved, or a refresh fails, keep the link usable and indicate the reason that mail status is unavailable. Show available results when only some lookups succeed. After a failed refresh, clear the unread count and label any retained sender and date with the last successful check time.

## Mailbox lookup and unread state

Give GTD a common read-only interface that takes a saved conversation URL and returns thread metadata or an explicit lookup failure. Fastmail and Google Workspace need GTD-facing RPCs for these reads. Each provider handles verified account selection, thread lookup, and link generation for new entries. A recognized link whose mailbox can't be identified can still open in the browser and shows unavailable status in BB. Keep any confirmed identity and cached metadata outside the project note. Invalidate cached data when the account changes or disconnects.

- **Fastmail** needs a verified conversation URL. Test a conversation-level route in a signed-in browser, including after archiving. The existing resolver emits exact-message links and requires a recent message lookup. Refreshing saved conversation links needs a separate account-verified JMAP read. When the connected account lacks JMAP access, show the stored link with unavailable status. [Fastmail email URL resolver](../../fastmail/docs/email-urls.md) · [JMAP thread lookup](https://www.rfc-editor.org/rfc/rfc8621.html#section-3.1)
- **Gmail** exposes a permalink in Apps Script. The Gmail REST thread response supplies thread and message data. The current Workspace connector uses browser-slot links. Use `https://mail.google.com/mail/?authuser=<encoded-mailbox-address>#all/<thread-id>` as the candidate for GTD. A manual browser test confirmed that the account-qualified inbox and a conversation link opened the intended mailbox and conversation in one session. Verify both sign-in orders with two accounts before adopting this form. The generated URL contains the mailbox address, which is stored wherever the link is saved. [Gmail thread permalink](https://developers.google.com/apps-script/reference/gmail/gmail-thread#getPermalink()) · [Gmail thread lookup](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/get)

Mailbox read state is authoritative. Count eligible messages individually and take the latest sender and date from the same set. For Gmail, count `UNREAD` messages after excluding `DRAFT`, `TRASH`, and `SPAM`. For Fastmail, count messages without `$seen` after excluding drafts and messages whose only mailboxes are Trash or Junk. Archived messages count. An incomplete read leaves the count unknown. Marking a message read or unread in either mailbox changes the count on refresh. The read uses message metadata and requires no separate GTD review state. [Gmail labels](https://developers.google.com/workspace/gmail/api/guides/labels) · [JMAP Mail](https://www.rfc-editor.org/rfc/rfc8621.html#section-2)

## First delivery

The project page shows saved links for both providers. Account-qualified Gmail links and supported Fastmail links can show mailbox metadata. Fastmail links with a single message anchor and links with a dotted thread and message anchor both use the authenticated JMAP thread for status. Rows for the same verified Fastmail thread retain the first saved title and URL. Area project lists show the unread and incomplete indicators for the selected filter. The scan covers up to 12 projects and 16 distinct supported mailbox links per refresh, using GTD's saved lists.

## Implementation and acceptance

1. Prove both providers' round trip from a conversation URL to a verified account and API thread. Use already-read test conversations for browser checks. A provider whose round trip remains unproven can display saved links with unavailable status. Live status is complete when both providers pass.
2. Read the named section through Obsidian's plugin interface. The existing section RPC returns bounded Markdown text. Establish a reliable parsing path for top-level link bullets, with explicit handling of missing, ambiguous, malformed, and oversized sections. Escape Markdown characters in subjects and use `(no subject)` for an empty subject. Verify exact URL deduplication, mixed-provider lists, and project moves. Only recognized HTTPS mail origins can open from BB.
3. Add project-page details and unread counts. Test new unread mail, read and unread transitions, ambiguous accounts, deleted threads, archived mail, mixed provider availability, and failed refreshes. Verify the empty state, keyboard use, and narrow panes in running BB. Test that logs contain bounded failure categories and exclude private provider values. [Observability standards](../../../docs/o11y-standards.md)
4. Add the Area-list indicator after validating the cost of reading and refreshing correspondence across active projects.

Coordinate the GTD, Obsidian, Fastmail, and Google Workspace changes with their plugin owners. GTD should display saved links with a clear status when a provider plugin is missing or too old to supply live data.

This plan covers saved correspondence and unread indicators inside BB. Inbox matching by contact or text similarity is a follow-on that can add links using the same note format.
