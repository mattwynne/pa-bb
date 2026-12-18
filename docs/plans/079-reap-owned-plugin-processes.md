# 079 — Stop plugin helpers that outlive BB

**Status:** Implemented and verified in disposable Linux BB. Live reload awaits separate approval.

When BB crashes, the Obsidian and Google Workspace plugins can leave their helper processes running. A replacement BB starts new helpers, and each crash can leave another copy taking up memory. In this iteration, new helpers end when their BB owner dies. If cleanup was interrupted, the plugin checks for its own leftover helpers before starting a replacement. **We never close the user's Obsidian, even if it has the same vault open.**

## Scope

- Cover the headless Obsidian Desktop session and the Google Workspace `uvx`/Python backend on Linux. Keep normal startup and shutdown behavior on platforms where we cannot prove ownership and signal safely. Do not add startup reaping on macOS or Windows in this iteration.
- Keep the existing Obsidian profile isolation, Workspace account behavior, plugin interfaces, settings, and data. No UI or new operator control is required.
- Leave iCloud `rclone` out of this slice. Its lock can outlive BB while a transfer is still active. A follow-up must preserve that lock, sync baselines, pending receipts, and recovery state. Do not turn an interrupted sync or Obsidian write into an automatic retry.
- Do not adopt or stop legacy processes that lack ownership records. A one-time cleanup of those processes is a separate, explicitly approved operation. This iteration does not diagnose or fix growth inside BB's JavaScript heap.

## The ownership rule

**Only a helper recorded by this installation and plugin, whose original owner has exited, is eligible for startup cleanup.** Process name, executable, user ID, vault path, port, parent PID, and age are not proof by themselves. The same user can run a personal Obsidian, another BB installation, or a Workspace backend by hand. None is ours to stop.

1. **Record ownership before the helper can escape.** Use a private, versioned registry outside the temporary profile or working directory. Scope each record to the BB data directory and plugin. Record a unique launch ID, the BB owner identity, and the supervisor's or containment unit's identity. On Linux, a process identity includes its PID, kernel start time, and boot identity. Keep the record private and update it atomically. Use a launch handshake so a crash between reserving a record and starting the workload cannot leave an untracked helper. Do not record credentials, raw arguments, or account or vault content.
2. **Keep the tree with its owner.** Run each helper under a supervisor or an OS containment mechanism dedicated to that launch. Detect owner death independently of JavaScript disposal, for example through a parent-only liveness pipe whose write end is not inherited by the helper. Normal plugin disposal goes through the same stop path. Stop the entire owned tree, including Electron renderers and the Workspace Python backend, not just the first executable. Do not use BB's service group as the kill target: it contains unrelated work.
3. **Reconcile before launching.** Serialize launch, disposal, and reconciliation for the same managed helper. If the recorded owner is still alive, leave the helper alone. That includes hot reload while the old generation is still disposing. If the owner is gone, verify the exact live target and act through a mechanism that cannot hit a reused PID between verification and signaling, such as a verified Linux pidfd or an exclusively owned containment unit. Do not translate a stale PID into a process-group signal. If the target is already gone, retire the record without signaling anything. If a record is corrupt, the target cannot be verified, or cleanup cannot be confirmed, leave the process and record alone. If that record could still own the managed slot, report the feature unavailable rather than start a second copy.
4. **Bound cleanup.** Give a verified tree up to 5 seconds to exit after a graceful stop. Escalate only against the same verified tree and wait up to 5 more seconds. Do not launch a replacement until the old managed tree is confirmed gone. Startup reconciliation must be bounded per helper, not multiplied by the number of old records. A stuck helper must not block BB or unrelated plugin work. Never delete a profile that may still be in use.

If a target Linux environment cannot provide verifiable containment and signaling, leave the new startup reaper off there. Never substitute a name scan, a port scan, or a broad signal. An implementation must prove the supported mechanism unprivileged in the intended deployment before enabling it.

## Acceptance tests

Use synthetic profiles and a local stand-in backend. No real vault, Google account, or iCloud transfer is needed.

| Case | Required result |
|---|---|
| Kill BB without running disposal while the helper and its grandchildren are alive | The owned tree exits. If the supervisor is also interrupted, the next start cleans up any still-verifiable tree before launching one replacement. Repeated crash/start cycles do not accumulate helpers. |
| Crash during the launch handshake or restart while cleanup is in progress | No untracked worker starts. Startup either confirms the old work is gone or reports the managed slot unavailable. |
| Open a second Obsidian with the same executable and synthetic vault under the same user; run a second BB data directory and an independent Workspace backend | Unrelated processes receive no signals. Their profiles, data, and ports are untouched. |
| Race two starts or reload while the old plugin still owns its helper | No live owner is reaped and no duplicate managed helper starts. After disposal, one replacement can start. |
| Supply a reused PID or group, wrong boot, a different owner, an unverifiable target, or a corrupt or legacy record | No signal is sent on ambiguous evidence. A confirmed-gone record can be retired without signaling. Inject identity changes at signal time, not just during the initial lookup. |
| Stop a healthy helper or clean up a helper that ignores termination | A normal stop drains as before. Escalation is confined to the verified tree; after the deadline, report unconfirmed cleanup rather than success. |
| Run where the feature is unsupported | No startup reaper runs. Existing supported plugin behavior is unchanged. |

Follow the [observability standard](../o11y-standards.md): log stable stages and outcomes for abnormal cleanup, such as `owner_active`, `identity_unverified`, and `stop_unconfirmed`. Do not dump process listings, arguments, private paths, vault names, or provider data. Test with synthetic private values and assert they stay out of the logs.

## Rollout and rollback

Prove the crash cases in a disposable Linux BB instance first. Coordinate Obsidian and Workspace ownership for any shared code. Verify normal use with a harmless read per plugin after a separately approved reload; do not stop iCloud for this slice. If rollout fails, drain the new managed helpers while their supervisor is still available before reverting. Keep their records until exit is confirmed. Do not uninstall plugins, change accounts, or remove legacy profiles to make the check pass.
