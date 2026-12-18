# PA Mode

Use the switch at the top of New thread or in the sidebar header to change
Simple or Builder for all BB windows. BB saves the shared mode on the server
and defaults to Simple. Connected windows apply the change on their next
check-in, normally within five seconds.

Use **Mod+Shift+F7** to switch, or search the command palette for **PA Mode**.
The shortcut can be changed in Settings → Keyboard. Settings → Appearance →
Navigation can select PA Mode if you use an explicit navigation provider.

Simple selects the personal project in New thread and selects Auto if the
provider supports it. The project and permission pickers hide after their
selections are confirmed. The permission picker stays available when Auto
is unsupported. Existing-thread composers hide it with their current
selection intact. Each failed selector check leaves its control visible
while recognized controls still hide.

In BB's bundled Thread List, Simple shows Personal thread rows, including
in Pinned and mixed groups. It hides coding project headings and empty
states, as well as coding project entries in More. Builder restores the
normal list with your saved organization, sort, collapse and visibility
preferences.

On the compact New thread homepage, Simple keeps only Personal threads
in Recent and hides the section when it has no eligible rows. Builder
shows the full native Recent list. Both modes use BB's native thread links
and ordering.

In the thread Info panel, Simple hides Project, Environment, Machine and
Directory. Parent, Child threads, Thread storage and contributed sections
stay available. Builder restores the rows in the open panel.

```sh
bb pa-mode get
bb pa-mode set builder
bb pa-mode get --diagnostics
```

The matching agent tools are `pa_mode_get` and `pa_mode_set`. Diagnostics
show the latest composer surface, visibility, fixed control names, fixed
failure codes and observation time from open windows. The temporary IDs
and reports are kept only in memory. Reports are removed on a normal
close and expire after two minutes without a check-in.

## Verification

Run `npm test`, `npm run typecheck`, and `npm run build`. For the rendered
review, set `BB_REVIEW_APP_ROOT` to an installed BB app package and
`BB_REVIEW_CHROME` to a Chromium executable, then run `npm run review`. It
starts a disposable BB instance with a synthetic Git project and agent.
`BB_REVIEW_ARTIFACTS` selects where to save the screenshots.

## Draft-only agent email

In **Settings → Plugins → PA Mode → Configuration**, turn on **Draft-only agent email** to let agents save Gmail and Fastmail drafts, including replies and forwards, for manual sending. The same switch blocks immediate sends, immediate forwards, and delivery of existing drafts where the provider offers it. Agents can read or change this setting with `pa_agent_email_policy`. To re-enable sending from chat, approve **Allow sending** in BB.

The setting starts off. The covered send tools check it before dispatch. If PA Mode is missing, disabled, or unreachable, those sends pause until the tools can check the setting. Drafts and reads remain available. A request already admitted for sending can finish.

The setting covers PA’s Gmail and Fastmail send tools. Xero can still email invoices through its existing authorization and PDF review workflow. The existing exact-message Email Unsubscribe workflow can still send unsubscribe requests by email. A reviewed mailto fallback still needs its separate explicit approval. Calendar invitations, RSVP replies, sharing notifications, and manual sending in your email client remain available. Separate connectors such as Codex Apps Gmail and other agent access outside the PA tools have their own controls.
