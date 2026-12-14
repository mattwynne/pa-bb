# Connection UI

This is the source of the small shared settings UI used by service plugins: headings, account rows, status, buttons, onboarding, alerts, and footer. Google Calendar supplies the established visual pattern; each plugin keeps its provider-specific form and connection logic.

BB installs each marketplace plugin from its own subdirectory. Run `node scripts/sync-connection-ui.mjs` after editing these files. The script lists the seven consumers and copies the components, release-pinned BB registry source and [license](LICENSE.bb-ui) into their standalone packages. Use `--check` to detect drift. Review new consumers in BB at desktop and narrow widths. Edit this canonical source when changing a generated file.

Use `ConnectionEmpty` for a successful read of an empty collection, `ConnectionLoading` for initial reads, and `ConnectionAlert` for blocked steps and errors. Keep previously loaded rows when a refresh fails. `ConnectionAccount` leaves activation to the row's individual actions, and its BB status atom displays the caller's verified status.

Only put UI shared by at least two plugins here. This is not a service-account model, an OAuth abstraction, or an authorization policy. A provider-specific screen must not invent an account identity or access scope just to fill an account row.
