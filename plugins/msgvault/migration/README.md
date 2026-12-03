# Migrate an existing Email archive to MsgVault

Check `bb plugin source email` first. The new marketplace entry `msgvault` installs a separate BB registration. BB 0.50.1 checks managed Git updates against the installed ID and the saved source subdirectory. An existing managed `email` install keeps running its previously installed artifact when the new revision lacks the legacy package or declares a different ID. It will report the update as unavailable. Keep `email` installed while you transfer and verify the archives.

For a local-path installation, keep its current source checkout available when advancing your development checkout past the rename. The last legacy package with the archive shutdown drain is also available at [commit 7327f2b](https://github.com/mattwynne/pa-bb/tree/7327f2b9bcdf0563929652cd1450aa9969164328/plugins/email). Preserve this source reference even if you later retire the old registration.

## Run the rehearsal

From the plugin directory, install dependencies with `npm ci`. Set `BB_REVIEW_APP_ROOT` to the installed BB app package and `BB_REVIEW_CHROME` to the Chromium binary. With Node 24 and MsgVault 0.26 on PATH, run:

```sh
node --experimental-transform-types test/migration-review.mjs
```

This starts a disposable BB server, checks how managed Git updates handle an identity change, and migrates synthetic archives from the legacy ID to the published package. It also exercises the same-ID local-path source move, rollback, and removal of the old registration.

## Transfer and rollback

The transfer helper only handles plugin-owned files. It copies the complete per-account archive tree, the plugin's SQLite bookkeeping database and any plugin secret files. It stages private copies beside the destination and checks the bytes, modes and file modification times before publishing. Use a host with `cp -pPR` and a filesystem that preserves the source timestamps. MsgVault 0.26 uses nanosecond timestamps to validate the [analytics cache](https://github.com/kenn-io/msgvault/blob/v0.26.0/internal/query/cache_state.go).

The helper refuses existing forward destinations, open bookkeeping journals, symlinks and special files. Use an operator maintenance window for any live transfer. Review available space for the copy and backup and check for archive configurations with external file references before proceeding.

1. Keep the old source available. Verify that Google Workspace and Fastmail accept both archive caller IDs. Obtain the new source or identify the marketplace entry, and wait until step 4 to install it. Set the server data directory explicitly to the path reported by `bb status`. Use a maintenance window that can accommodate the verified copy.
2. Disable `email` with BB and wait for the command to complete. BB invokes the plugin's shutdown hook, which cancels the active scan and closes its subprocesses. A canceled scan continues from its last committed page; MsgVault's importer deduplicates a batch interrupted between import and bookkeeping. Stop the BB server and prevent restarts for the entire copy. Make sure any independently started MsgVault processes using the same archive homes have stopped. The helper's lock excludes other copies, while the stopped server and drained writers provide exclusive access to the archives.
3. Run `node migration/archive-state.mjs --offline forward <BB data directory>`. The original data remains in place. The copy must complete before registering or enabling the candidate. Keep the legacy registration disabled when the server restarts.
4. Restart BB, leaving `email` disabled. Install the `msgvault` entry from the PA for BB marketplace or use `bb plugin install path:/absolute/checkout/path/plugins/msgvault` for a local path. Check account selections, scan state, agent tools and representative message, participant and saved person IDs. Compare the first scan requests to the saved cursor and existing indexed IDs. Account pause is separate from disabling the plugin and must survive both directions.
5. To roll back with candidate writes preserved, disable `msgvault` through BB and stop the server under the same conditions. Run `node migration/archive-state.mjs --offline rollback <BB data directory>`. This transfers the candidate's latest data back to the legacy location and retains both the candidate and the original legacy directory. Start BB with `msgvault` disabled and enable `email`. If BB reports the registration enabled but the runtime disabled, reload `email` and confirm it is running before rechecking the same invariants.

If there is insufficient space for another full copy during rollback, use `--offline rollback-move` under the same stopped conditions. It retains the original legacy directory in `original-email` and moves the latest archive back under `email`, leaving the disabled candidate without a data directory. A new forward transfer can then start from the legacy directory.

After a successful cutover, run `node migration/archive-state.mjs --legacy-disabled retain-original <BB data directory>` before using `bb plugin remove email`. This verifies the original fingerprint and retains the complete legacy directory outside both plugin data roots on the same filesystem. BB 0.50.1 removes the legacy registration, settings, secrets and schedules. The disposable rehearsal verifies that the active archives and independently retained copy remain readable after the removal. Keep the original source and the retained data together in the deployment recovery notes so a future recovery can reconstruct the legacy registration if needed.

The rollback refuses to replace legacy archive files or bookkeeping that changed after the forward copy. If a transfer is interrupted, keep BB stopped and inspect the two data locations and any private `.msgvault-migration-*` directory. The source of the transfer remains available. On rollback, `original-email` is the legacy directory from before promotion and `verified-copy`, if present, is the staged candidate copy. Recover the legacy directory to its original name before retrying an interrupted rollback that left its location absent. Clear a leftover `.msgvault-migration-lock` only once the original transfer process is known to have exited and the data locations have been reconciled. Keep both copies until verification is complete.

The helper leaves BB schedule history and registration metadata under `email`. Scan cursors, due times, and account pause state are in the transferred bookkeeping database. Obtain approval to retire the old registration if its BB-owned history matters.
