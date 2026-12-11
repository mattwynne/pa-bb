# 054 — Simple and Builder in PA Mode

**Status** · Implemented and reviewed in disposable BB.

PA Mode gives BB one shared choice between Simple for conversation and Builder for the full coding workspace. The default is Simple. The sidebar's projects, threads and their arrangement remain BB's own.

## What the two modes show

Simple keeps the model and reasoning pickers and all of Settings. New-thread composers select BB's personal project through the composer selection API. Existing coding threads open in place with their coding controls hidden. Builder restores the ordinary controls and lets the user choose where to start a thread.

The sidebar header shows Simple with a speech bubble and Builder with a code icon. The selected segment is highlighted, and both segments have accessible names and tooltips. The navigation uses the bundled Rail as its starting point and draws items from the sidebar navigation hook. It retains BB's New thread, Home, destination order, overflow, shortcuts and split behavior.

BB's Keyboard settings and command palette offer **PA Mode: switch Simple/Builder**. Use **Mod+Shift+F7**. Chrome, Edge and Firefox reserve Mod+Shift+B for the bookmarks or favorites bar. BB already uses Mod+Shift+digit for pane and thread navigation on the web. The replacement is free in BB’s defaults and the published browser shortcut lists.

## How BB changes mode

The plugin stores one mode on the BB server. Per-device storage, labels and
selection cost more than they gave, including registrations that accumulated
when the iOS app relaunched. Switching mode in any window switches all
windows. The old device registry is deleted on activation and migration
starts in Simple. Browser windows remove their old saved device preference
when the new plugin loads.

The sidebar and homepage switches, shortcut, palette, CLI and agent tools
all use the shared value. The new CLI commands are `bb pa-mode get` and
`bb pa-mode set <simple|builder>`, with matching `pa_mode_get` and
`pa_mode_set` tools. Open windows apply changes when they next check in,
normally within five seconds. The initiating window applies the confirmed
value as soon as BB responds.

The content script uses one selector module and hides each recognized control independently. An unsuccessful check leaves its own control visible. Builder, reload and disable restore the controls owned by the script. Composer selection must succeed before hiding its project picker.

## Candidate BB SDK requests

| Control | Supported API that would replace DOM hiding |
| --- | --- |
| Composer project picker | Configure project-picker visibility for each new-thread composer. |
| Environment and worktree picker | Configure environment-picker visibility independently of the selected project. |
| Branch controls | Control branch status and branch actions on coding threads. |
| Diff and Changes | Control built-in Changes affordances and diff tab visibility and rendering. |
| Terminal | Control built-in terminal tabs, actions and panel visibility. |

## Evidence for delivery

- Synthetic tests cover first-run mode, shared persistence, window diagnostics and expiry, selector matching, fail-open cleanup and the CLI and tool handlers. Backend failure diagnostics name the operation and a bounded failure category.
- A disposable BB host exercises the header at desktop and phone widths in both modes, the shortcut, palette, personal composer selection, coding threads and the response to a missing target.
- Install through the same native local-path registration used by the host, verify a harmless read and bounded logs, then verify delivery to main. The package lives at `plugins/pa-mode`.

At 1280 px and 390 px the rendered checks exercised the toggle, the default
shortcut and palette command, personal-project routing from a selected project,
and fail-open restoration. A synthetic Git thread exercised branch details,
Changes, Diff and Terminal. The CLI and a synthetic ACP agent changed the open
window while BB was running. Keyboard settings showed the rebindable command,
and disabling the plugin restored the composer controls.

## Follow-up after the live report

The original scanner returned no targets whenever any check failed. On the
live BB web client, adding one synthetic unknown control beside the project
picker reproduced the symptom. An environment-control check returned early
and both recognized pickers became visible. The fixture changed only the
test browser’s DOM. The triggering check in the owner’s original window was
not captured by the first version.

The CLI and read tool can include the latest control report from each
open window. It carries fixed control names, fixed check names and the
report time. The per-control tests cover a pending project
selection and unrecognized project, environment, branch and diff controls.

## Composer permissions and current-screen reports

Simple selects the personal project for a new thread. Once that selection is
confirmed, it uses the composer API to select Auto when the selected provider
supports it. The permission picker hides only after Auto is confirmed. When
Auto is unavailable, the picker stays visible and the report includes
`permission_auto_unavailable`. Existing-thread composers hide the picker
with the current permission setting intact.

An existing coding thread can show a project label, machine or environment
label, checkout chip, or a compact details shortcut in its composer footer.
Simple hides each recognized control independently, including the action to
start another thread in the same environment.

An empty report used to say nothing about what screen it described. The latest
report now includes the composer surface and whether the document is visible.
A changed report is sent after the visible controls settle, with the regular
heartbeat as a fallback. It contains no route, title, or page content.

Use `bb pa-mode get --diagnostics` or pass `diagnostics: true` to the
read tool to see reports keyed by temporary window IDs. BB keeps IDs and
reports only in memory, removes them on normal close, and expires entries
after two minutes without a check-in. The automated review opens two
browser windows in a disposable BB instance and verifies that both update
on the same pages.

## New thread homepage switch

New thread shows the same Simple and Builder control at the top of the page
at desktop and phone widths. Both switches use the same window mode and
update the open composer without navigating or reloading. The same CLI and
agent operations apply. The checked segment is the tab stop, and
arrow keys move focus and select the other segment.

BB's homepage section slot renders below the main content. The plugin uses
a bare new-thread composer banner for React ownership and mounts the switch
at the top of its verified New thread layout. This placement depends on
private BB DOM. If those anchors are absent, the homepage switch is omitted
and the sidebar switch remains available. A supported top-of-New-thread slot
would remove this DOM dependency. The rendered review covers both directions
on the same open page, including project routing, permission behavior,
keyboard focus and sidebar synchronization.

## Thread Info panel

Simple also hides the built-in Project, Environment, Machine and Directory
rows in an open Info panel. The environment's new-thread button goes with its
row. Parent, Child threads, Thread storage and contributed sections stay
available. When every row in the built-in group is hidden, its empty heading
and divider go with it. Builder restores the rows on the open panel as soon as
that window applies the mode change.

The selector checks BB's core row group, the definition-row structure and
the row's icon or action. Where provider icons are shared, the label helps
identify the row. Unknown rows stay visible. Diagnostics use `info_project`,
`info_environment`, `info_machine` and `info_directory`, with
`info_row_unrecognized` for a known label on an unfamiliar row.

The disposable BB review exercises the open Info panel at 1280 px and 390 px
in both modes, including restoration without navigation.
