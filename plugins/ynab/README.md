# YNAB for BB

BB runs version 0.8.0 of the community [YNAB MCP server](https://github.com/calebl/ynab-mcp-server) over stdio. It uses a YNAB personal access token. The plugin exposes the server’s tool catalog and passes tool calls through to the pinned package.

## Set up

1. Install the plugin with `bb plugin install path:/path/to/pa-bb/plugins/ynab`. The BB server needs Node 22 or 24 and later.
2. Create a personal access token in YNAB under **Account Settings → Developer Settings**. [YNAB token documentation](https://api.ynab.com/#personal-access-tokens)
3. In BB, open **Settings → Installed plugins → YNAB → Configuration**. Enter the token in **YNAB personal access token**. BB stores it as a secret on the server.
4. Run `bb ynab check` to verify access. This lists plans through YNAB’s API and reports whether the read succeeded. It keeps plan names and IDs out of the command output.
5. Open a fresh BB agent session. Use `ynab_list_tools` to discover tools and schemas, then `ynab_call_tool` to make a request.

The plugin starts in read-only mode. Enable **Allow changes to YNAB plans** if you want the same write tools available in a read/write stdio configuration. The package’s AI categorization feature stays disabled. The token can access the plans that YNAB grants to that account.

Clear the token in BB Configuration to disconnect. Revoke it in YNAB Developer Settings if you want to invalidate it at YNAB.

## Change scheduled transactions

The community server can list scheduled transactions but not change them. With **Allow changes to YNAB plans** on, BB adds three tools of its own to the same catalog: `ynab_update_scheduled_transaction`, `ynab_delete_scheduled_transaction` and `ynab_create_scheduled_transaction`. They call [YNAB's scheduled transaction endpoints](https://api.ynab.com/v1#/Scheduled%20Transactions) directly with the same token.

An update changes only the fields you give. YNAB's update replaces the whole schedule, so BB reads it first and keeps its other values, including the next date. Amounts are in dollars. Category names use the community server's matching and fail without a change when a name is ambiguous or unknown. YNAB requires dates in the future and no more than five years ahead. Its API cannot save split schedules, so BB refuses to update one.

When YNAB rejects a change, the tool returns YNAB's reason and confirms that nothing changed. If YNAB doesn't confirm a write, read the schedule back with `ynab_list_scheduled_transactions` before trying again.

## Change a category target amount

With **Allow changes to YNAB plans** on, use `ynab_update_category_target_amount` with the exact plan ID, category ID, and a positive amount in the plan's currency. It updates an existing target through [YNAB's category endpoint](https://api.ynab.com/v1#tag/categories/PATCH/plans/%7Bplan_id%7D/categories/%7Bcategory_id%7D). Monthly assignments use the separate `ynab_update_category_budget` tool. Use YNAB's Edit Target screen for Target Balance by Date targets. If the update is uncertain, check the amount with `ynab_list_categories` before retrying.

## Review imported transactions

In a BB conversation, ask YNAB to categorize transactions or clear the approval queue. The [transaction review skill](skills/ynab-transaction-review/SKILL.md) uses the plan's approved history, applies supported categories and approvals when requested, and asks about ambiguous transactions. Connected notes and receipts are optional.

## Verify

Run `npm ci`, `npm run typecheck`, `npm test`, and `bb plugin build`. Tests start the pinned package for catalog discovery with a synthetic token and use a local stdio fixture for tool results and failures. Scheduled transaction tests use synthetic plan data and a mocked HTTP layer. `bb ynab check` makes the live read. `bb plugin logs ynab -n 20` gives failure categories without including the token, provider stderr, or plan data.
