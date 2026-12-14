# BB row menu

GTD imports its ellipsis menu from `@/components/ui/dropdown-menu`. The
package-local [registry configuration](../components.json) pins the
[BB 0.50.1 catalog](https://raw.githubusercontent.com/get-bb/bb/desktop-v0.50.1/packages/plugin-registry/r/index.json).
The [dropdown recipe](https://raw.githubusercontent.com/get-bb/bb/desktop-v0.50.1/packages/plugin-registry/r/dropdown-menu.json)
and its transitive registry files are vendored in `components/ui/` and `lib/`
under [BB's MIT license](../LICENSE.bb-ui). The
[bundled GitHub row menu](https://github.com/get-bb/bb/blob/desktop-v0.50.1/plugins/github/app.tsx)
uses the same trigger, content, and selection APIs.

From `plugins/gtd`, use `npx shadcn@4.24.1 add @bb/dropdown-menu` to vendor the
pinned recipe. To update it, set the registry URL to the target BB release,
rerun the command with `--overwrite`, and review the source and lockfile
changes. Shadcn adds dependencies as runtime dependencies. Place the shimmed
`@radix-ui/react-dropdown-menu`, `clsx`, and `tailwind-merge` in
`devDependencies`, run `bb plugin types` against that BB release, and refresh
the lockfile. Keep the bundled `@radix-ui/react-slot` in `dependencies` at the
target release's version. BB 0.49.0 and 0.50.1 ship the same versions of these
four packages and the same dropdown recipe. Review the existing GTD engine
floors as part of each update.

Keep focus handoff in [RowActions](../row-actions.tsx). The desktop menu is
non-modal so an action can focus an editor or open a dialog, and each handler
receives the original ellipsis button for focus return. The compact recipe
uses a drawer with Tab navigation. Run `npm run typecheck`, `npm run test:ui`,
and `npm run build`, then run the `malformed,project-actions` modes of
[the rendered review](../test/rendered-review.mjs) at both widths in BB.
See the [BB Plugin Guide](https://getbb.app/plugin-guide) and
[authoring UI reference](https://github.com/get-bb/bb/blob/main/plugins/bb-guide/skills/bb-plugin-authoring/references/frontend-hooks-and-ui.md).

## Forms and read states

GTD also vendors `@bb/input`, `@bb/textarea`, `@bb/button`, `@bb/alert`,
and `@bb/empty-state` from the same pin. They share the existing motion,
pointer sizing, icon and class utilities. `class-variance-authority` stays
in development dependencies because BB provides the runtime module. Both
BB 0.49.0 and 0.50.1 declare that shim. The controls use local
`data-slot` attributes so GTD's native styles leave the recipe variants
and focus rings intact. EmptyState accepts an optional role so an existing
polite announcement can keep its semantics.

The recipes render the existing native fields and submit buttons. GTD's
callers retain the form handlers, focus refs, and save receipts. Use the
rendered review's `area-standard`, `action-contexts`, `person-avatar`,
`people-directory`, `correspondence`, `empty`, `error`, `relationships`,
and `in-step` modes to exercise the affected surfaces on disposable BB.
`BB_REVIEW_DIRECT=1` starts panel scenarios at the GTD deep link and uses
dark mode at the compact width. The default run exercises the host rail.
