---
name: pa-mode
description: List BB devices and change Simple or Builder on one device when requested.
---

Use `pa_mode_list_devices` to read device IDs, names, modes and last seen times.
Use `pa_mode_set_device_mode` when the user requests a change for a specific
device. If multiple devices have the same name, ask which ID to use.
A saved change is applied the next time that device checks in.
A BB thread has no associated device or current mode.
