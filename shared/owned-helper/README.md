# Owned plugin helpers on Linux

Obsidian Desktop and Google Workspace share this supervisor. The two plugins carry generated modules so their packages can be built and installed independently. Regenerate both modules with `node scripts/sync-owned-helper.mjs` and verify them with the same command plus `--check`.

Each plugin's data directory has one private lock and one versioned ownership slot. The supervisor holds the lock through setup and disposal. It starts a dedicated PID namespace init with the launch gate closed. The init opens a private kernel marker bound to the launch, installation and BB owner. The coordinator opens a pidfd, verifies the init, reconciles the previous slot and durably replaces the record before allowing the workload to start. Only the BB process holds the writing end of the liveness channel.

The init stops the namespace on EOF, a graceful stop request or workload exit. It reaps descendants even when they start new sessions. On recovery, the record must identify the same boot and observer namespace, the live init must match its launch marker and the original BB owner must be gone. Recovery signals only through the verified pidfd. It waits up to five seconds after each signal within one cleanup budget. A held lock, contradictory identity or unconfirmed exit can leave the slot unavailable. The log records a bounded outcome without provider data or process details.

The Linux path needs unprivileged user, mount and PID namespaces, a private proc mount, memfd and pidfd signaling. The supervisor checks those capabilities before it can reconcile a slot. Hosts without support preserve their previous launch behavior when they have no managed record. macOS and Windows use their previous behavior. The coordinator never uses process-group signals for reconciliation.

Run the kernel checks as the deployment user with `python3 -B shared/owned-helper/test_supervisor.py`. Run the crash check with `BB_REVIEW_APP_ROOT=/path/to/bb-app node shared/owned-helper/verify-bb.mjs` after installing the plugin development dependencies. The harness uses new BB data directories and a local stand-in Workspace server. It exercises the actual adapters with temporary Obsidian profiles.

Before rolling back a running managed version, drain each affected plugin while its supervisor is available and verify that the ownership slot has retired. Preserve unresolved records and profiles. The plugins do not adopt legacy helpers or use iCloud's sync lifecycle.
