# MsgVault ID migration rehearsal

The rehearsal uses stock BB and synthetic mail. The new package differs in package identity and the two installations keep separate BB registrations. The old registration remains available for rollback. For an in-place rename that also carries host-managed state, BB needs a supported cross-ID migration operation that drains the old runtime, transfers the registration and its references, and supports undo.

## Run the rehearsal

From the plugin directory, install dependencies with `npm ci`. Set `BB_REVIEW_APP_ROOT` to the installed BB app package and `BB_REVIEW_CHROME` to the Chromium binary. With Node 24 and MsgVault 0.26 on PATH, run:

```sh
node --experimental-transform-types test/migration-review.mjs
```

This starts a disposable BB server, installs a synthetic provider and the legacy plugin, and builds a candidate named `bb-plugin-msgvault`. It never connects to a real mailbox.

## Transfer and rollback

The transfer helper only handles plugin-owned files. It copies the complete per-account archive tree, the plugin's SQLite bookkeeping database and any plugin secret files. It stages private copies beside the destination and checks the bytes, modes and file modification times before publishing. Use a host with `cp -pPR` and a filesystem that preserves the source timestamps. MsgVault 0.26 uses nanosecond timestamps to validate the [analytics cache](https://github.com/kenn-io/msgvault/blob/v0.26.0/internal/query/cache_state.go).

The helper refuses existing forward destinations, open bookkeeping journals, symlinks and special files. Use an operator maintenance window for any live transfer. Review available space for the copy and backup and check for archive configurations with external file references before proceeding.

1. Keep the old source available. Before a production rehearsal, deploy provider updates that accept either exact archive caller ID and retain the old caller for rollback. Keep the candidate out of automatic installation until the transfer has been verified.
2. Disable `email` with BB and wait for the command to complete. BB invokes the plugin's shutdown hook, which cancels the active scan and closes its subprocesses. A canceled scan continues from its last committed page; MsgVault's importer deduplicates a batch interrupted between import and bookkeeping. Stop the BB server and prevent restarts for the entire copy. Make sure any independently started MsgVault processes using the same archive homes have stopped. The helper's lock excludes other copies, while the stopped server and drained writers provide exclusive access to the archives.
3. Run `node migration/archive-state.mjs --offline forward <BB data directory>`. The original data remains in place. The copy must complete before registering or enabling the candidate. Keep the legacy registration disabled when the server restarts.
4. Check account selections, scan state, agent tools and representative message, participant and saved person IDs. Compare the candidate's first scan requests to the saved cursor and existing indexed IDs. Account pause is separate from disabling the plugin and must survive both directions.
5. To roll back with candidate writes preserved, disable `msgvault` through BB and stop the server under the same conditions. Run `node migration/archive-state.mjs --offline rollback <BB data directory>`. This transfers the candidate's latest data back to the legacy location and retains both the candidate and the original legacy directory. Start BB with `msgvault` disabled and enable `email`. If BB reports the registration enabled but the runtime disabled, reload `email` and confirm it is running before rechecking the same invariants.

If there is insufficient space for another full copy during rollback, use `--offline rollback-move` under the same stopped conditions. It retains the original legacy directory in `original-email` and moves the latest archive back under `email`, leaving the disabled candidate without a data directory. A new forward transfer can then start from the legacy directory.

After a successful cutover, run `node migration/archive-state.mjs --legacy-disabled retain-original <BB data directory>` before using `bb plugin remove email`. This verifies the original fingerprint and retains the complete legacy directory outside both plugin data roots on the same filesystem. BB 0.50.1 removes the legacy registration, settings, secrets and schedules. The disposable rehearsal verifies that the active archives and independently retained copy remain readable after the removal. Keep the original source and the retained data together in the deployment recovery notes so a future recovery can reconstruct the legacy registration if needed.

The rollback refuses to replace legacy archive files or bookkeeping that changed after the forward copy. If a transfer is interrupted, keep BB stopped and inspect the two data locations and any private `.msgvault-migration-*` directory. The source of the transfer remains available. On rollback, `original-email` is the legacy directory from before promotion and `verified-copy`, if present, is the staged candidate copy. Recover the legacy directory to its original name before retrying an interrupted rollback that left its location absent. Clear a leftover `.msgvault-migration-lock` only once the original transfer process is known to have exited and the data locations have been reconciled. Keep both copies until verification is complete.

BB configuration and provider connections should be verified using BB's supported interfaces. The helper never accesses BB's host database. It does not transfer schedule run history or other host-owned metadata. Agree on how to preserve that metadata before a production cutover.
