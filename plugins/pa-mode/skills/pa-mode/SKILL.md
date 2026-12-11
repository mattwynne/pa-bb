---
name: pa-mode
description: Read the shared PA Mode and switch all BB windows between Simple and Builder when requested.
---

Use `pa_mode_get` to read the shared mode and `pa_mode_set` with
`mode: "simple"` or `mode: "builder"` when the user requests a change.
A saved change applies to all connected BB windows as they check in.

Pass `diagnostics: true` to read each recently active window’s latest
control report. Each temporary ID identifies a report within one open
window session. Check its observation time, composer surface and visibility.
An empty object means there are no current reports.

The CLI equivalents are `bb pa-mode get`, `bb pa-mode get --diagnostics`,
and `bb pa-mode set <simple|builder>`.
