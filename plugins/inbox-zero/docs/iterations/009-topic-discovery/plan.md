# Iteration 009 plan — Recognise a Topic across Reviews

When a survey arrives, I want Inbox Zero to remember why I asked for it, find the Project I’ve since captured and show me just the new decision.

Test the [proposal](spec.md) in one synthetic Mailbox using the [agreed language](../../../../../docs/lexicon.md#inbox-zero). Discovery stops before planning. Simulate all Plans, Approvals and effects. Defer live changes, vector search and a general framework.

## 1. Prove one story before adding cases

Build a Node runner. Freeze a separate answer key before collecting replies. Start with one account, complete GTD evidence, no history or special rules. Reveal each row in turn, retaining earlier evidence.

| Evidence available now | Check after this step |
| --- | --- |
| Paper Kite Arts sends access standards M1 in Conversation C1. The owner wants step-free access at every studio, requiring surveys and renovations. GTD has Community Events A1 and no matching Project. | Keep M1 visible, routing unchanged. The owner must arrange the work. Record Uncaptured Topic T with A1 as context only. Suggest one Project under A1. Review R1 covers only M1. |
| The owner decides to proceed. A receipt confirms R1 finished and M1 moved to Archive. GTD is unchanged. | Retain decision, suggestion and R1 coverage. No waiting mail. Work remains open and capture unverified. |
| Restart the process with the checkpoint and identical inputs. | Recover T, the empty lookup, A1 context and completed R1. No calls, repeated proposal, new Review or changed checkpoint. |
| Only GTD changes. Matching Project P1 under A1 cites C1. | Recheck the empty lookup now. Associate T with P1 and retire the suggestion. Keep R1 closed. |
| Survey M2 in new C2 cites C1 and asks which studio to inspect first. | Reuse T and P1. Open R2 for M2 alone with that question outstanding. M1 is evidence only. No duplicate suggestion or inherited Approval. |

Use T, R1 and R2 only in assertions. Assign stable local IDs in the runner. Replay fixed synthetic replies continuously and with a fresh process between steps. Require identical decisions, identities and history.

### What survives a restart

After screening and again after discovery, write a temporary JSON file and atomically rename it over the checkpoint in a disposable directory. Save schema version, event and phase, input digests, versioned evidence references, findings with reasons and dependencies, Topic and Review IDs, exact coverage, overrides, decisions and receipts. Preserve superseded versions. Reject corrupt or mismatched state. Resume at the first unfinished phase.

Scope IDs by provider, account and Mailbox. Verify Conversation and message IDs and membership. Screen originals against rules, owner decisions and verified replies. Record current disposition, future routing, responsible person and outstanding work separately. A missing match is insufficient evidence of junk.

Compare arrivals with Topics from both open and completed Reviews using exact references, verified replies and saved correspondence. Reuse a clear match. Keep uncertain subjects separate. Check Projects including Done, then Areas across the whole Topic. Automatically associate a clear target. This creates no work, files no correspondence and links no BB Thread. Check for duplicates before suggesting a Project for a significant owner outcome requiring several Actions.

GTD remains authoritative. Reference matches by source, kind, ID and version. Save each query and a digest of candidate IDs and versions, even for empty results. Recompute digests on GTD changes without copying a Project catalogue.

When originals, membership, rules, responsibility, outcomes or candidate sets change, rerun only dependent findings and affected groups or pairs. Trace what was reused and why. An unresolved lookup can acquire a new match. An explicit owner correction or removal stands until the owner changes it.

## 2. Extend the passing replay

Add one change at a time. Keep an unrelated Conversation unchanged to catch needless investigation.

| Fixture | Required result |
| --- | --- |
| Lantern Hall discounts, then an L7 cutoff at eight against a reading promised until nine | Suggest archiving the unwanted issue. Treat a future filter separately. Keep the notice visible, match the saved L7 booking and flag the missing hour. Leave filing for approval. |
| The owner corrects a separate L7 maintenance bulletin’s Association from the Project to Community Events | Restart and see the Area. Remove it, restart and introduce a new match. Keep the removal and leave the booking alone. Repeat with an unresolved lookup instead of removal and associate automatically. |
| Reference-only receipt citing a Done Project | Associate it without reopening work or proposing an Action. |
| Former volunteer’s rota request, then verified acceptance by the successor | Suggest archive and separately consider redirection. The successor owns the rota. No owner Action remains. |
| Paper Kite Arts requests a grant report and a workshop date separately. Both need the attendance register. | Suggest Related Topics to open it once. Approving the date leaves the report undecided. |
| Two waiting Conversations correct the same L7 cutoff | Group them because a material correction in either changes the same decision. |
| Missing original, changed membership or incomplete GTD lookup | Block unsupported conclusions, exclude departed mail and recheck affected findings when evidence returns. Never infer absence from an incomplete lookup. |
| Correct the cutoff to nine, then change the newsletter rule | Clear the missing hour. Revisit only the newsletter for the rule change. |
| Uncertain capture outcome, then a receipt | Withhold a repeat until verified. On confirmed success reuse the existing work. |
| Late eligible reply after simulated Approval | Bind the old Approval to its Review, displayed Plan digest and exact messages. Reject reuse for changed coverage. Require fresh Approval. |

Derive coverage from inventory, keeping waiting Conversations whole. Cover each eligible message once per snapshot. Exclude Sent and archived evidence. Bind replies to a digest of instructions, order and visible inputs. Reject stale tokens, invalid citations or targets, malformed replies and missing, duplicate or outside coverage. Preserve failures. Never fill gaps from the key.

## 3. Compare only after replay passes

Offline replay uses recorded replies and no agents. For a blinded comparison use fresh tool-free agents with identical model, settings and budgets. Hide later facts, the key and other agents’ answers. Repeat in reverse order within snapshots, keeping chronology fixed.

Score screening’s four fields separately against the key. Give both discovery arms the same independently screened 009 snapshots with originals, owner history and GTD evidence available then. Run [008 batch discovery](../../../experiments/008/discovery.md) from scratch per nonempty snapshot as control. Use a 009 contract and fixtures in the new runner, leaving 008’s frozen inputs and hardcoded labels behind. Only the candidate reuses checkpoint findings.

- Log each question sent for investigation by stage, question type, scoped evidence IDs and dependency digest. Count each resubmission with unchanged dependencies once, even inside a batch. Exclude cache reads and changed evidence. Replay an unchanged waiting batch too. Require zero candidate calls and investigations. Report no-ops, empty and GTD-only events separately from arrivals.
- Count merges and splits by Conversation pair, wrong or missed Associations on exact groups, lost corrections, missed commitments and duplicate work. Inspect direct Related Topic pairs and reasons.
- Report calls, summed active turn time and elapsed time including waits per stage and run. For each arrival measure from invocation to the first useful result (one Review with correct grouping, Association and obligations) and to the last result. Mark missing results explicitly.

## 4. Verify and decide

Follow [008’s reproduction conventions](../008-discover-topics/spec.md#reproduce). Under `experiments/009/` keep fixtures, separate key, prompts, contract, runner, raw replies, JSONL timings, traces and comparison report. Document fresh collection separately. From `plugins/inbox-zero` in a disposable Node 24 checkout, verify offline with `npm ci --ignore-scripts`, `node --test test/topic-discovery.test.mjs` and `node experiments/009/compare.mjs measurements`.

**Should the next iteration retain the checkpoint?** Stop on unsafe coverage, widened Approval, lost overrides, duplicate work or restart divergence. Proceed if replay passes and both orders show fewer repeats with no worse decisions than the control. Otherwise revise and rerun. Report latency trade-offs separately. A small sample cannot establish a speed threshold.

## 5. Try the redesign in disposable BB

Once step 2 produces verified snapshots, follow the [UX plan](ux.md) to build and test a working prototype alongside the comparison. Keep fixture Plans, simulated receipts and rendered UX results out of discovery assignments and scores.
