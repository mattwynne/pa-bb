# Inbox Zero iteration 008 — Discover Topics before preparing Plans

When several emails arrive about similar work, I want to see what I can deal with in one sitting and what I can decide independently, so I can finish the straightforward work even if something else needs investigation.

## Decision rules under test

A [Topic](../../../../../docs/lexicon.md#inbox-zero) keeps each Conversation whole. Combine Conversations when a material correction in either should make the owner reconsider the same Plan. Keep them separate when either can proceed independently or evidence is inconclusive. Preserve owner corrections.

Suggest **Related Topics** only with a concrete reason why reviewing them together saves work. A common sender, subject or Area is insufficient. The relationship owns no mail, Checklist, Approval or completion state. A reason to review A with B and another to review B with C imply nothing about A and C. Each Approval stays with its own displayed Plan and exact messages.

Use GTD evidence during investigation. Once membership is known, check the **Association** across the whole Topic before planning. Prefer a single clear existing Project, then one clear Area if no Project fits. Saved correspondence with a booking reference carries more weight than a familiar sender. Leave ambiguous matches open. Ask only if the answer changes what happens next. Preserve explicit removal. Association is separate from linking, creating Projects or Actions and filing correspondence. An archive-only confirmation can have an Association and no Checklist steps.

## Read-only experiment

The [synthetic snapshot](../../../experiments/008/evidence.json) represents one bounded, screened Pipeline with ten waiting Conversations. The [expected decisions](../../../experiments/008/expected.json) were recorded before collecting replies and stay out of the assignments.

| Waiting Conversations | One decision per row | Association |
| --- | --- | --- |
| C1, C5 | Check E47 at 4 Birch once, retaining both copies | Birch properties |
| C3 | Check E49 at 6 Birch independently | Birch properties |
| C2, C8 | Confirm June 12 for H82, superseding June 8 | Drawing workshop |
| C4 | Archive the H91 confirmation only | Clay workshop |
| C6 | Keep the offer separate as requested, no work | None |
| C7 | Answer about chairs only. The verified Sent reply resolves permission to print the name | None after explicit removal |
| C9 | Archive the duplicate venue map without an interruption | Unresolved |
| C10 | Identify the booking before amending catering | Unresolved |

The one expected relationship connects the two bills because the owner can check both accounts in one portal session. C7 has two eligible Inbox messages. S1 in the same Conversation and A1 in Archive are evidence only.

The [baseline](../../../experiments/008/baseline.md) simulates the initial unassigned queue in [007](../007-related-conversations/spec.md). It follows the read, search, select once and check GTD sequence in [preparePrompt](../../../deck-prompts.ts), [inbox-review](../../../skills/inbox-review/SKILL.md) and [selectGroup](../../../deck.ts). Each fresh agent gets the next lead and can claim other available Conversations. Its choice removes those from later assignments. It reports the existing target it would display. The [discovery agent](../../../experiments/008/discovery.md) gets one call for the batch and reports Associations and explicit pairs. Both receive the [same response contract](../../../experiments/008/contract.md), full synthetic lookup results and a vocabulary of possible obligations including resolved and irrelevant ones.

This is a proxy for preparation. Supplying complete results removes search quality and tool latency from the comparison. No agent runs a real Pipeline or writes a Plan. Timings end before planning. The experiment has no provider, queue, approval, thread management or GTD integration. The CLI only reads files and prints text. Any future board, planner, automatic linking or approval changes require separate work.

## What happened in the first experiment

All 18 replies came from fresh BB agents using `gpt-6.3-astra`, high reasoning and the default tier. The agents received only the assigned synthetic exercise and used no tools. Both methods in both orders found the same eight Topics. Each run covered all eleven eligible messages exactly once, respected both owner corrections and matched the expected obligations and Associations. Neither claimed Sent or Archive mail.

Discovery suggested reviewing the two bills together in both orders. It also paired the catering request separately with each possible booking. The references could save a lookup, but neither tells the owner which reservation to change. The two additional suggestions merit owner review. The original answer key still counts just the shared portal.

| Run | Calls | First useful, active | Batch, active | First useful, elapsed | Batch, elapsed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Baseline forward | 8 | 6.3 s | 57.3 s | 31.9 s | 317.9 s |
| Discovery forward | 1 | 27.5 s | 27.5 s | 28.8 s | 28.8 s |
| Baseline reverse | 8 | 6.9 s | 63.5 s | 14.3 s | 509.7 s |
| Discovery reverse | 1 | 23.2 s | 23.2 s | 53.4 s | 53.4 s |

Active time runs from BB's `turn/started` to `turn/completed`. Elapsed time starts at invocation and includes provisioning, substantial queue delays and CLI polling through wait return. For the fourth call in each baseline run, the connection dropped during the wait, so elapsed time ends at the original turn's completion. Neither call was repeated.

Discovery used less total active time, while the baseline returned a useful Topic sooner in active time. Elapsed time to first result varied with queueing. One batch in two orders gives no evidence of a grouping improvement here and cannot predict production latency.

## Reproduce

Use Node 24 in a disposable checkout. From the repository root run the following to replay the [recorded calls](../../../experiments/008/measurements/) offline and inspect all four results.

```sh
cd plugins/inbox-zero
npm ci --ignore-scripts
node --test test/discover-topics.test.mjs
cd experiments/008
node compare.mjs measurements
```

To collect a fresh sample, stay in that directory. Use a new empty directory for each experiment.

```sh
sample=$(mktemp -d)
arm=baseline
order=forward
file="$sample/$arm-$order.jsonl"
touch "$file"
node next.mjs "$arm" "$order" "$file"
```

1. Give only stdout to one fresh agent without tools, real accounts, prior turns or the answer key. Use the same model and settings throughout. Start timing at invocation. Record elapsed milliseconds through response and optionally active turn milliseconds. Keep raw outputs separately. Never substitute the expected answer for a failed call.
2. Append a single JSON line to the file. Use the keys `elapsedMs` (positive integer), optional `activeMs` (positive integer) and `reply` (the agent's JSON object). Run the same `node next.mjs` command again. Stop that arm and order at `DONE`. Preserve and investigate a rejected response. A partial baseline cannot be scored.
3. Repeat with fresh files for baseline reverse, discovery forward and discovery reverse. Reversal changes the queue and original order while preserving the contents and each Conversation's message inventory. Run `node compare.mjs "$sample"`. Compare grouping and reasons across orders. Fresh model replies and timing can vary.

## What to inspect

- Validation checks a pinned SHA-256 digest of the entire snapshot including versions, originals, prior decisions and GTD. Each reply echoes a token derived from its instructions, input order, lead, available members and evidence. The runner rechecks the source before returning. Missing originals, changed input, unsupported fields, outside mail, duplicate or incomplete coverage and malformed pairs block comparison. Coverage always comes from the inventory. A reply cannot specify message IDs to act on.
- Valid coverage still allows poor judgments. Compare co-grouped Conversation pairs against the key for merges and splits. Each obligation counts once within its expected matter. Show missing, duplicate or unexpected work and ignored owner corrections. Score Associations on exact membership only, distinguishing wrong targets, unjustified targets and omitted clear matches. Report other groups separately.
- Compare unordered direct relationships by whole membership. List extra suggestions for owner judgment. The baseline has no such feature. Read each title, reason, Association basis and cited evidence alongside the original subjects and exact covered IDs. Human review still has to check whether the reasoning holds and would save work.
- Count calls and sum durations within each run. First useful result means the first response containing at least one Topic with the expected membership, Association and obligations. This proxy cannot measure owner comprehension or time to an approvable Plan. Never trade lost mail or wider coverage for fewer cards.
