---
name: gtd-review-relationships
description: Review or update who is involved in a GTD Area and its projects. Apply clear changes during an authorized update and ask about material ambiguities one at a time.
---

# Review GTD relationships

Use this for a user-requested Area-wide review or update. A direct request to change a named relationship can use the GTD tools directly. From another conversation, start a dedicated thread with `gtd_start_area_relationship_review`, the exact Area reference and a fresh request UUID. Pass `apply: true` only for an explicit update request. Keep the UUID for recovery and give the user the returned thread link.

**Update relationships** in the Area menu or an explicit request to update the Area authorizes incremental changes supported by the evidence. A request to review or report authorizes research only. Respect any limits the user sets. The lead owns writes and decisions. Research children are read-only.

Keep the review at the level of who people are, how they fit into the Area or project, and what they broadly own. Focus on roles that help the user know whom to contact, consult, or rely on months later. Use meeting assignments and handoffs as evidence for those broader roles. Leave task ownership, document follow-up, and one-off assignments in the project records unless they establish or change a broader responsibility or the user asks for that detail.

## Reconnaissance and candidate research

Verify the linked Area using `gtd_list_areas` and its exact source and ID. Follow all cursors and stop if the linked Area no longer resolves. Ask which Area the user means when multiple Areas fit.

Use `bb thread spawn --parent-self` on the lead's project, environment and host to start one reconnaissance child. Tell it to follow this section, hand back its findings and finish. Check host and global limits with `bb concurrency-limit status --json` and account for running work. Use filtered CLI output. When there is no free slot and new work is allowed, queue at most one next child and yield the lead turn if it holds the child's only slot. Inspect uncertain starts before spawning again. If children cannot run, continue useful scoped reads in the lead and report any material coverage gap.

- Find Area projects across all statuses. Follow every page, match the exact Area in `areaIds` or legacy `areaId`, include assignments to Area companion notes that appear under the Area in GTD, and deduplicate by source and ID.
- Read the Area and project relationship baselines and identify the exact People folder. Folder-only or unreadable Area rows are coverage gaps. Continue with accessible projects.
- Start from landing notes, supporting notes, transcripts and linked sources. Page through saved correspondence across statuses. Follow [Archived email evidence](references/archived-email-evidence.md) to search for dated introductions, role changes and handoffs across selected MsgVault archives when available. Follow [Meeting evidence](references/meeting-evidence.md) for meeting and live provider searches and citations. Return a compact inventory, relevant candidates with their targets, citations to material evidence, and gaps that affect a decision.

Reconcile duplicates using exact People paths and corroborating details such as organization, dates or contact evidence. Give each distinct candidate or unresolved identity question one child as slots become available. Pass relevant targets, known People paths and precise citations. Assign shared sources once where possible. Prioritize people whose active responsibilities matter to the Area or project. Consider historical contributions when they explain a material responsibility or project decision.

Have each child check scoped People paths and aliases, corroborate identity and role claims, and check for contradictions and source gaps. Follow the archived email guidance when checking observed addresses and later role changes. Use public names and affiliations for public searches. Keep private evidence in authorized sources. Ask for a concise handoff with exact targets, the finding, the proposed change, and the smallest dated citation or excerpt that supports it. Keep transcripts, full email threads, broad tool results and detailed research in the child or source. Read only the passages the lead needs to verify a material claim.

Record candidate keys, child IDs, compact evidence pointers and write outcomes in private thread storage as the review progresses. Retain a pending decision and its evidence there so the lead can resume after compaction. Once a child has finished and its handoff is recorded, archive that child and link back to its evidence as needed. Leave running and unrelated threads alone. Continue with the next available candidate without waiting for a full wave.

## Apply clear changes as they are ready

As each handoff arrives, check the exact person, the target and the role against dated evidence. Prefer first-hand evidence and check for superseding decisions. A project-specific responsibility belongs on the project unless the evidence supports an Area role too. A removal requires affirmative evidence that it is warranted.

Write roles that still make sense when the next meeting, handoff or milestone has passed. Use the enduring responsibility, such as partner liaison, when the evidence supports it. Keep dates and specific assignments in the evidence. Put the term or period in the role itself when it matters to interpretation, such as an interim appointment or a significant past contribution. Describe historical involvement as historical.

For an authorized update, apply each sufficiently supported change as soon as it can be verified. Resolve or create the People note first, then save the relationship and read it back. Leave uncertain changes pending while other candidates proceed. For a read-only review, record the findings and report the material ones without writing.

- Use the exact People folder and check for duplicates and aliases with complete scoped coverage before creating a missing People note. Recheck immediately before creation. Use `obsidian_create_note` with the exact connected vault and verified path. Start with the person's name, relevant project links and verified references. Add a brief public bio only when useful and supported by public evidence. Keep private material out of public copy. Leave optional profile details for a separate request when they do not affect the relationship review.
- Preserve existing useful People content. For warranted project links or references, resolve internal links with `obsidian_resolve_link` and use verified provider URLs. Read every cursor until `complete=true` and `editReady=true` before using `obsidian_edit_note` with the returned hash. Verify the saved links. If the user requests bio drafting or portrait selection, use the People tools and keep their built-in save and selection requirements.
- Use `gtd_list_relationships` for the current roles. Each row gives the Person ID, name and People note path. Apply changes with `gtd_update_relationships`, the exact target and a fresh request UUID. Name a person by Person ID, or by the exact People note path for a note GTD has not listed yet, such as one you just created. Group ready changes to one Area or project up to the tool's 25-change limit; they apply together or not at all. GTD saves them at once and updates Obsidian afterwards. Verify the returned rows. If the outcome is uncertain, repeat the same request with the same UUID rather than minting a new one.

## Ask only for decisions that need the user

Do the reasonable research first. Ask only when the answer could change who belongs in the relationship list or how a person's broad role is described. For example, clarify who is the ongoing contact for a partner organization when the sources disagree. Leave the question of who finished a particular agreement in the project records unless it affects that ongoing role. Apply the same filter when the user asks to be interviewed. Record material gaps that can stand on their own without a question.

Show one open question in a visual card in the lead thread. Use the person's name and the exact Area or project in plain language. Include the current relationship, the possible change, the relevant dated evidence and links, what remains unclear, and the effect of each choice. Include any dependent People-note creation in the same decision with its proposed contents if it is material to the choice. Offer plain-language buttons and allow a typed correction. Keep later questions in thread storage until the current question is answered or skipped. Continue independent work without posting more approval requests. An answer applies only to the decision shown.

For an identity question, put a canonical URL for the proposed person inside the card above the answer buttons. Use their direct LinkedIn profile, official employer bio, personal website or another authoritative page that identifies them. Include any public detail that helps distinguish the person, and link separately to the dated project record that names them. Explain what connects the two and what is still missing. Show comparable evidence for any plausible alternatives. If you cannot find a canonical URL, say so and give the strongest available identifying links. Label an unverified profile as a possible match.

## Close the review

After each answer or skip, record the decision and verify any resulting save. Reopen the saved review record in the same turn. Continue outstanding work, including dependent links and uncertain saves, using fresh reads and existing receipts. Then present the next material question if one is ready. A save confirmation alone leaves the user without a next step.

Before ending, account for every remaining item. Finish what can proceed independently. For work that depends on an unavailable source or a future event, record the specific dependency and report it. Ask the user only when their answer can advance the work.

When all actionable work is complete, say so explicitly. Summarize verified changes by Area or project and include relevant links. Report deferred items, coverage gaps and unconfirmed saves. Treat confirmed local saves as local saves.
