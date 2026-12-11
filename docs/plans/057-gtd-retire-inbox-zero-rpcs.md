# 057 — Retire the Inbox Zero GTD RPCs

Inbox Zero [iteration 006](../../plugins/inbox-zero/docs/iterations/006-model-driven-plan/spec.md) moved Review to Checklist plans that its email threads carry out through agent tools. GTD no longer admits those plugin requests or exposes their status and correspondence receipt checks through `requestProjectCreation`, `addAction`, `changeAction`, `mutationOutcome` or `inspectReviewCorrespondence`.

GTD still delivers requests accepted by earlier versions. (Delivery ended with [Plan 065](065-gtd-remove-the-unreachable-request-queue.md): no request was left to deliver.) Delivery keeps the same dependency order, retry rules and Action list generation check. The CLI's needs-attention view and the remaining commit-state read still report recorded requests. GTD's agent tools and CLI keep their existing registrations and answers.

Synthetic tests construct queue rows as earlier GTD versions stored them and exercise delivery, retry, commit status, and needs-attention reporting. A disposable trial confirmed that the queue row counts by state agreed after startup and two delivery passes on a private database copy. The copy had no pending requests. The registered agent tools and CLI matched the previous build, and its RPC contract differed only by the five removals.

After a verified database backup, GTD closed write admission and drained its admitted work during one local-path reload. All five names returned `unknown_method`. The Project list, Action list and Inbox Zero board answered, and the in-step read agreed. No new warnings appeared in the bounded log check.
