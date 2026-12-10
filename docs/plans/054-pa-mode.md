# 054 — Simple and Builder in PA Mode

**Status** · Implemented and reviewed in disposable BB.

PA Mode gives each BB window a choice between Simple for conversation and Builder for the full coding workspace. A new device starts in Simple. The sidebar's projects, threads and their arrangement remain BB's own.

## What the two modes show

Simple keeps the model and reasoning pickers and all of Settings. New-thread composers select BB's personal project through the composer selection API. Existing coding threads open in place with their coding controls hidden. Builder restores the ordinary controls and lets the user choose where to start a thread.

The sidebar header shows Simple with a speech bubble and Builder with a code icon. The selected segment is highlighted, and both segments have accessible names and tooltips. The navigation uses the bundled Rail as its starting point and draws items from the sidebar navigation hook. It retains BB's New thread, Home, destination order, overflow, shortcuts and split behavior.

BB's Keyboard settings and command palette offer **PA Mode: switch Simple/Builder**. Use **Mod+Shift+F7**. Chrome, Edge and Firefox reserve Mod+Shift+B for the bookmarks or favorites bar. BB already uses Mod+Shift+digit for pane and thread navigation on the web. The replacement is free in BB’s defaults and the published browser shortcut lists.

## How a device changes mode

The window remembers a generated device ID and its last applied mode. The registry tracks the device's readable browser and OS label, mode and last seen time. Local and remote changes use the same registry operation, and an open window picks up changes without a reload. The CLI and agent tools list devices and select one by ID or a unique name. Thread sessions have no device association.

The content script uses one selector module and only hides controls after it has recognized the controls expected on that surface. Missing selectors restore all controls owned by the script. Builder, reload and disable also restore those controls. Composer selection must succeed before hiding its project picker.

## Candidate BB SDK requests

| Control | Supported API that would replace DOM hiding |
| --- | --- |
| Composer project picker | Configure project-picker visibility for each new-thread composer. |
| Environment and worktree picker | Configure environment-picker visibility independently of the selected project. |
| Branch controls | Control branch status and branch actions on coding threads. |
| Diff and Changes | Control built-in Changes affordances and diff tab visibility and rendering. |
| Terminal | Control built-in terminal tabs, actions and panel visibility. |

## Evidence for delivery

- Synthetic tests cover first-run mode, persistence, device lookup and updates, selector matching, fail-open cleanup and the CLI and tool handlers. Backend failure diagnostics name the operation and a bounded failure category.
- A disposable BB host exercises the header at desktop and phone widths in both modes, the shortcut, palette, personal composer selection, coding threads and the response to a missing target.
- Install through the same native local-path registration used by the host, verify a harmless read and bounded logs, then verify delivery to main. The package lives at `plugins/pa-mode`.

At 1280 px and 390 px the rendered checks exercised the toggle, the default
shortcut and palette command, personal-project routing from a selected project,
and fail-open restoration. A synthetic Git thread exercised branch details,
Changes, Diff and Terminal. The CLI and a synthetic ACP agent changed the open
window while BB was running. Keyboard settings showed the rebindable command,
and disabling the plugin restored the composer controls.
