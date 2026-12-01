# Inbox Zero

Inbox Zero is a headless BB plugin for the repeatable part of email triage. It scans newly received mail in selected Fastmail mailboxes, applies standing archive and Trash rules, and logs each decision in a private Obsidian folder. Existing interactive triage still handles the conversations that need judgment or GTD capture.

Install with `bb plugin install ./plugins/inbox-zero` from a permanent checkout. The plugin uses the existing Fastmail and Obsidian integrations. Email Unsubscribe handles separately authorized requests for exact messages. Recurring runs use BB Automations.

## Configure a run

Save an agent automation prompt in BB with the following fields, or supply them for a manual run. Choose one or more exact Fastmail mailbox paths and one shared rules note. Use preview first to check matches in the run transcript. Set mode to apply when the scope and standing rules are ready for unattended mailbox changes.

```text
Run the Inbox Zero skill.
Mode: preview
Fastmail mailboxes:
- <exact mailbox path or Inbox system role>
- <optional additional exact mailbox path>
Obsidian vault: <exact connected vault ID>
Shared rules note: <exact vault-relative Markdown path>
Inbox Zero log folder: <existing vault-relative folder, or omit to use the saved setting>
Lookback: 24 hours
Message cap: 100
```

To save the log folder for future runs, put the vault-relative folder path in the `inbox-zero-log-folder` property of a single note named `Inbox Zero Configuration.md` anywhere in the selected vault. An explicit run setting overrides the saved path. Preview runs only log to the BB transcript.

Set the lookback longer than the cadence to cover normal scheduling delays. For example, a six-hour cadence and a 24-hour lookback allow repeated scans while the dated log prevents replaying prior decisions. Runs report incomplete scans when the message cap is reached. A gap longer than the lookback requires an explicit catch-up run with a larger window.

The skill reads the shared rules note each run and applies the same rules across the selected mailboxes. In apply mode, decisions go into `YYYY-MM-DD Inbox Zero.md` in the configured log folder, using the message's UTC receipt date. The log records what matched, what stayed, what changed, and any uncertain outcomes. Unsubscribe candidates appear in the log. Calling Email Unsubscribe requires an explicit request for the exact source message.
