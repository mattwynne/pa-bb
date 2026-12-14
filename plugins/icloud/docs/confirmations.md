# iCloud settings confirmations

The settings section uses the [BB 0.50.1 alert dialog recipe](https://raw.githubusercontent.com/get-bb/bb/desktop-v0.50.1/packages/plugin-registry/r/alert-dialog.json)
for first enable, fresh mirror creation and Apple disconnect. Radix focuses
Cancel and restores focus to the trigger on dismissal. Settings discard an open
dialog when a status update changes the verified sign-in or replaces the
eligible folder target. The existing server operations enforce folder and
account binding at dispatch. Resume, Continue interrupted sync and Cancel setup
use their existing direct actions.

[components.json](../components.json) records the registry pin. The copy
includes `alert-dialog`, `button`, `motion`, `portal-scope` and `utils`
under [BB's MIT license](../LICENSE.bb-ui). To update, fetch those recipes
from the selected release and copy their source files, keeping the relative
`.js` import suffixes required by iCloud's NodeNext TypeScript configuration.
Run `bb plugin types` on the selected release to check shim declarations.
BB 0.49.0 and 0.50.1 ship the same recipes and shim ranges. Alert Dialog,
class-variance-authority, clsx and tailwind-merge resolve to the host. The
button recipe's Slot is the only new direct production dependency.

Run `npm run typecheck`, `npm test` and the
[rendered review](../test/rendered-review.mjs) against disposable BB.
Set `BB_REVIEW_CONFIRMATIONS_ONLY=1` to exercise the confirmations, Resume,
and continuation using synthetic RPC responses.
