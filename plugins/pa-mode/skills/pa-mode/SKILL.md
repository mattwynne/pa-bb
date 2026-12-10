---
name: pa-mode
description: List BB devices and change Simple or Builder on one device when requested.
---

Use `pa_mode_list_devices` to read device IDs, names, modes and last seen times.
Use `pa_mode_set_device_mode` when the user requests a change for a specific
device. If multiple devices have the same name, ask which ID to use.
A saved change is applied the next time that device checks in.
A BB thread has no associated device or current mode.

Pass `diagnostics: true` to list each window’s latest control report, or use
`bb pa-mode list-devices --diagnostics`. Check its observation time, applied mode, composer surface and visibility. Null means the window has yet to send a report since the plugin loaded.

Use `pa_mode_forget_device` when the user asks to forget a specific device.
Pass an exact listed ID or unique name. Its diagnostics and remote mode choice
are removed. Confirm the match if the name is ambiguous.
