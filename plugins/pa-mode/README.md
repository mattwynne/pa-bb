# PA Mode

Use the switch at the top of New thread or in the sidebar header to switch
this BB window between Simple and Builder.
New windows start in Simple. The choice survives reloads of the same window.
Settings → Appearance → Navigation can select PA Mode if you use an explicit
navigation provider.

Use **Mod+Shift+F7** to switch, or search the command palette for **PA Mode**.
The shortcut can be changed in Settings → Keyboard.

Simple preselects the personal project in the new-thread composer, then
hides workspace and coding controls it can reliably identify. When the
composer cannot be recognized or cannot select the personal project, it
keeps its controls visible. Switching to Simple with a coding tab open hides
the content and leaves BB’s panel frame in place. Switching back restores
the same tab.

The device list includes a generated ID, browser and OS label, mode, and last
seen time. Use the ID if the label matches more than one window.

```sh
bb pa-mode list-devices
bb pa-mode set-mode 'Mac · Chrome' simple
```

An open window checks for device changes every five seconds and when it
regains visibility or goes online. The registry retains up to 100 recently
seen windows. Last seen is updated at most once a minute during ordinary
polling. A saved remote change takes effect when that window next checks in.

Device storage failures log the operation and a fixed category. The log helps
identify a registry read or save failure. The last seen time helps identify
when a window checked in.

## Verification

Run `npm test`, `npm run typecheck`, and `npm run build`. For the rendered
review, set `BB_REVIEW_APP_ROOT` to an installed BB app package and
`BB_REVIEW_CHROME` to a Chromium executable, then run `npm run review`. It
starts a disposable BB instance with a synthetic Git project and agent.
`BB_REVIEW_ARTIFACTS` selects where to save the screenshots.

A failed check leaves its control visible while the other recognized controls
still hide. The project picker stays visible until the personal selection is
confirmed. Use `bb pa-mode list-devices --diagnostics` or call
`pa_mode_list_devices` with `diagnostics: true` to see each window’s latest
report. It contains fixed control names, fixed failure codes, the window’s
applied mode, and the observation time. Reports live in memory until BB
reloads PA Mode. A null report means the window has yet to check in with
diagnostics. If a control is absent from the screen, it can be absent from
both report lists.

In Simple, a new-thread composer selects Auto before hiding the permission
picker. The picker stays available when the provider cannot use Auto.
Existing-thread composers hide it with their current selection intact.

The diagnostics include the composer surface and document visibility. A
report from a screen with no composer can legitimately have empty lists.
Observation times show when the window last sent the report.

`bb pa-mode forget-device <device>` and `pa_mode_forget_device` remove an
exact device by ID or unique name. A forgotten window retains its local
choice and stops reporting to BB. BB retains up to 1,000 forgotten IDs.
The rendered review uses a disposable registry. Close and forget live
verification windows using their exact IDs when finished.
