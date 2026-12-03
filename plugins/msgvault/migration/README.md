# MsgVault archive recovery

This runbook is for the operator of a completed cutover with a separately retained original archive. Start with the private recovery notes stored alongside that copy. They identify the original and active source checkouts and the location of the retained data. The legacy package with the archive shutdown drain is also available at [commit 7327f2b](https://github.com/mattwynne/pa-bb/tree/7327f2b9bcdf0563929652cd1450aa9969164328/plugins/email).

## Recover under the original installed ID

Use an authorized maintenance window. Both Google Workspace and Fastmail must still recognize the `email` and `msgvault` archive callers. Confirm the server data directory with `bb status`.

1. Disable `msgvault` and let BB finish shutting it down. Stop BB and prevent restarts during recovery. Confirm that any independently started MsgVault processes using either archive have stopped. Keep the separately retained original and the newer active data available.
2. Restore the retained original's `email` directory to the vacant `plugins/email` path on the same filesystem. Leave its private notes alongside the recovery location. The helper will compare the restored files and bookkeeping with the fingerprint recorded during the cutover.
3. From the MsgVault package directory, run `node migration/archive-state.mjs --offline rollback-move <BB data directory>`. It puts the original in a private `.msgvault-migration-*/original-email` directory and moves the latest archive to `plugins/email`, including post-cutover writes. If there is space for another full copy and the newer archive should stay in its current directory, use `--offline rollback` instead.
4. Restart BB with `msgvault` disabled. Reinstall the pinned legacy package only after the recovered files are in place. If `email` is still registered, enable it. Confirm it is running and verify account selection, scan state, provider access, and representative message, participant, and saved person IDs. Keep both archive copies and record the new location of the original in the private recovery notes.

The helper handles plugin-owned archive files, the SQLite bookkeeping database, and any plugin secret files. It refuses open bookkeeping journals and an original whose files or bookkeeping differ from the recorded fingerprint. Copies use `cp -pPR` and verify file contents, modes and nanosecond modification times. MsgVault uses those timestamps to validate its [analytics cache](https://github.com/kenn-io/msgvault/blob/v0.26.0/internal/query/cache_state.go). BB-owned registration and schedule history live outside the archive.

If recovery is interrupted, keep BB stopped. Inspect both plugin data locations and any private `.msgvault-migration-*` directory. On rollback, `original-email` is the retained original and `verified-copy`, if present, is the staged copy of the newer archive. Restore the original to the vacant `plugins/email` path before retrying if the prior attempt stopped after moving it away. Clear a leftover `.msgvault-migration-lock` only after the transfer process has exited and the data locations have been reconciled.

## Rehearse on synthetic data

From the plugin directory, install dependencies with `npm ci`. Set `BB_REVIEW_APP_ROOT` to the installed BB app package and `BB_REVIEW_CHROME` to the Chromium binary. With Node 24 and MsgVault 0.26 on PATH, run:

```sh
node --experimental-transform-types test/migration-review.mjs
```

The disposable rehearsal exercises the original transfer, incremental resume, same-ID source move, rollback with new writes, and separate archive retention after removing the old registration.
