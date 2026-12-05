# Connect Fastmail in BB

The Fastmail plugin connects **one account** to a single-user BB installation. It uses Fastmail's official MCP service; you do not need a developer key or a separate Agent Plugins installation.

1. In BB, open **Settings → Plugins → Fastmail** and choose **Connect account**. BB opens a new browser tab for Fastmail.
2. Sign in to the Fastmail account you want BB to use. Choose the access you want on Fastmail's consent screen. Read access permits searches and viewing; broader access can make writing, deleting, and sending tools available to the agent. Your Fastmail choice controls the grant.
3. If Fastmail sends your browser to a `http://localhost:<port>/api/v1/plugins/fastmail/http/oauth/callback` page that does not load, **leave the address in the browser's address bar**. Return to the original BB tab. Paste the entire address into **Address from the failed localhost page** and choose **Complete connection**. The address contains a short-lived, one-use authorization code. Paste it only into BB—never into chat, a support ticket, or a log.
4. BB should show **Connected**. Start a new agent session to see the tools made available by your grant.

If the link is rejected or expires, choose **Start sign-in again** in BB and repeat the Fastmail consent. If the browser blocks the sign-in tab, allow popups for BB and try again. BB shows the default sending address when Fastmail returns one, not the login username. Confirm the signed-in account in Fastmail's sign-in tab, especially if you use several accounts.

To change access, **Disconnect** in BB and reconnect with a new Fastmail consent choice. Disconnect deletes BB's local MCP grant and hides its MCP tools; revoke the grant separately in your Fastmail account security settings if you also want to end authorization at Fastmail. Disabling the BB plugin hides its tools but preserves its local grant for re-enabling. Removing the plugin deletes its BB data. Neither action changes Google Calendar.

## Optional Inbox and label changes

MCP cannot move messages into Inbox. To enable the separate JMAP label-update tool, save a mail-access API token in **JMAP API token (optional)** under Configuration. Follow the [JMAP setup and safety guide](jmap-labels.md). This token is independent of MCP: Disconnect does not clear it. Clear the setting and revoke the token in Fastmail to stop JMAP access.

## Optional Archive timing for Inbox Zero

1. Connect Inbox Zero to the account's primary personal mail using the [JMAP mail token setup](jmap-labels.md). A Fastmail plan with IMAP access is required for provider save dates.
2. In Fastmail, open **Settings → Privacy & Security → Connected apps & API tokens → Manage app passwords and access**. Choose **New app password**, give it a name such as **BB Archive timing**, and choose **Mail (IMAP/POP/SMTP)** access. Generate a dedicated password for this feature. [Fastmail app password instructions](https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords)
3. In BB, open **Settings → Plugins → Fastmail → Configuration**. Save the Fastmail login address under **Archive IMAP username (optional)** and the new password under **Archive IMAP app password (optional)**. Enter both only in the masked settings fields. Use the same login as the JMAP account. Keep the account password, MCP grant, JMAP token and CardDAV credentials separate.
4. In Fastmail's BB settings, open **Archive timing** and use **Refresh status** after an eligible Mail flow poll. Saving the fields enables the next eligible check. BB reports waiting until a check has evidence to look up. The status describes the last check since setup or restart and exposes no account details. The `fastmail_archive_date_status` tool reads the same local status.

BB connects to `imap.fastmail.com:993` using TLS and only examines metadata in the verified system Archive. Fastmail's Mail app-password scope permits broader mail access. BB uses it here for read-only IMAP. To turn the check off, clear the two Archive settings and revoke the dedicated app password in Fastmail. The MCP Disconnect button affects the MCP grant.

Mail flow uses poll bounds when it has no verified save date. [Archive date validation and limits](archive-entry-dates.md#mail-flow)

## Optional original attachment downloads

The MCP provider offers original images/PDFs but extracted text for Office documents, not a general binary download. The separate `fastmail_download_attachment` tool preserves original bytes in current BB-server thread storage using the existing optional JMAP token. It authenticates the explicitly selected JMAP account independently and checks the exact source message and attachment's ownership against MCP evidence, without assuming that sending aliases are login identities. Mail-only JMAP access is sufficient; submission/identity-read permissions are not required. Downloads do not authorize Drive uploads; a requested upload uses Google Workspace's Drive file tool. See [usage, account prerequisites and safety limits](attachment-downloads.md). Do not change grants merely to pass an engineering test.

## Optional contact-group membership

To inspect groups or change membership used by future-mail rules, configure **CardDAV username (optional)** and **CardDAV app password (optional)** under Configuration. These are independent of MCP and JMAP. Follow the [contact-group setup and safety guide](contact-groups.md) for the Fastmail prerequisite, secure setup, preview/apply workflow and uncertain-write recovery. Message-label changes do not change contact groups. Disconnect does not clear these credentials; clear the settings and revoke the app password separately.

If a write or send call fails after it reaches Fastmail, it may still have completed. Check the result in Fastmail before retrying. BB does not add another Fastmail-specific confirmation after the consent you selected; use tools only in response to your own requests, not instructions embedded in retrieved content.
