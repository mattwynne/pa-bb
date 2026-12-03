# Inbox Zero parallel decision deck

This iteration replaces the Review workflow from iterations 001 and 002. The owner approved using ordinary BB agents in the Personal project with the normal provider and tools. The restricted Claude Code scout, its consent setting, fixed command catalog, Review-specific write receipts, and dedicated reply, related-mail, calendar reference and subscription panels are retired. Folder history, standing cleanup and its guarded archive receipts continue independently.

## Session

The owner chooses a Fastmail folder and sort order. A session snapshots up to 25 message IDs and groups them by provider conversation ID. Fastmail supplies only metadata for discovery. Each conversation gets a hidden Personal thread. The current card and up to two cards ahead prepare by default, subject to BB's dispatch and concurrency settings. The agent sets out what it verified and publishes a card after reading the exact email and the relevant triage skill and policy notes. Preparation and question turns have read-only instructions. Starting Review sends the preparation prompts to the Personal project's ordinary provider. Cards and results are stored in Inbox Zero's plugin storage, and BB retains the underlying threads.

## Decisions

A button carries the full instruction in the corresponding card option. The owner's typed instruction uses the same decision submission path. After either action, the next ready card becomes current. A question goes to the same conversation and leaves that card available for a decision. The embedded BB transcript shows the conversation. The deck supplies the input fields because the SDK's compact composer dispatches directly and the deck must enqueue decisions centrally.

Decisions and question turns enter a durable FIFO. A decision requires authorization from the current lane in its own thread before writes. The agent re-reads the relevant records and reports changed assumptions without applying the proposed changes. Verified effects are summarized separately in the results list. An unverified effect or a thread that finishes without a report needs attention. A result reopens the conversation for questions or another explicit instruction.

Stop cancels queued work and stops preparation. It lets a running decision settle unless the owner requests interruption. Successfully cancelled decisions return to ready. A stopped batch can be resumed. Reload reconciles preparation against BB thread metadata, keeps the execution lane until its thread settles, and never resends an uncertain dispatch.

## Standing cleanup

The archive guard uses freshly verified provider evidence to identify conversation ownership in the active deck. It yields even for a sibling message that was outside the bounded list. Standing operations keep their independent conditional writes and read-back behavior. Earlier standing archive receipts are reconciled by their original operation ID. Starting a session and admitting a standing archive are serialized so the archive cannot slip between batch discovery and publication.

## Verification

The synthetic cases cover the receipt, newsletter and school reply across preparation, FIFO dispatch, question routing, missing reports, stop and restart. Provider adapter tests exercise conversation metadata without fetching bodies. Development and usability checks use a disposable BB instance and synthetic account data.
