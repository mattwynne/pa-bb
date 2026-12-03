# Inbox Zero decision review and folder history

Discovery draft for the first usable iteration. This supersedes the earlier metrics sketch wherever they differ. The intended outcome is to keep Inbox close to empty by moving commitments and reference material into trusted places. A successful session helps the user make several decisions of the same kind and leaves a usable record of any work that remains.

## Starting when behind

The user can choose where to begin on each visit. As a proposed first interaction, offer an optional folder and an oldest-first or newest-first starting order. The kind of round is an independent choice, initially GTD capture or unsubscribe. For example, “oldest in Paperwork” works for catching up and “newest in Inbox” works for firefighting. The starting choice guides scouting and presentation. Related evidence can come from any folder. Changing the starting point preserves prior decisions and queued work. There is no commitment to scan the entire backlog on first launch.

Scout ahead with bounded concurrency. Each email gets a BB thread as it is taken up for investigation. Repeated discovery of that email reuses its thread. Threads may consult related messages, MsgVault and GTD records to understand the people, commitments and projects involved. Keep background threads out of the user's working view until needed. Open the relevant prepared thread from a review item to ask a question or correct a suggestion. Eventual direction: a new arrival wakes BB automatically. Initial trigger, prefetch depth, concurrency limit and ordering among equally ready items are implementation or trial decisions.

## Reviewing one judgment at a time

A review item can draw on several emails, including different mail conversations or folders. An email may support several independent decisions, pieces of news or reference updates. Link each source email directly from every item it supports. Show a summary and a contextual recommendation first. Make the full original available in one click. Search for related evidence before presenting a recommendation. When sources conflict, expose the uncertainty and let the user decide. Allow the user to split mistakenly grouped items. Keep unfinished processing visible if new evidence changes an item while it is being reviewed.

Examples:

- A school bulletin requests a consent form by Friday. A teacher corrects the date to Thursday in another thread. Show one proposed action with Thursday and links to both originals. If the action already exists, present the proposed correction for review. If the teacher's note could refer to either of two trips, show that ambiguity.
- The bulletin also announces a concert. After the form action is captured, archive the teacher's correction if fully settled. Keep the bulletin until the user decides whether to put the concert on Anna's agenda, capture it elsewhere, or dismiss it. An explicit “I don't care” settles that item.
- Three fundraiser emails report a single result. One news summary links all three. Acknowledging it settles that news across all three sources. Separate news and decision rounds are a possible later refinement.
- An invoice in Paperwork and its correction in Inbox can both be archived from one decision. If the correction also asks a separate question, keep that email until the question is settled.

## Capturing the outcome

The model proposes updates wherever the information belongs. It should suggest an existing project when the linked conversation or the sender and content support it. The user can correct the destination. For a distinct new outcome, first ask whether the user wants a project. If yes, propose a concrete outcome, initial action and Area for review. Offer a one-off action and, when appropriate, Someday/Maybe. When the user defers a decision, capture what requires further thought in GTD. “Archive this email” and “complete the captured work” are separate events.

- A one-off bill-payment action saved in its Area with a link to the invoice is enough to release that source for archive. Project work retains the source on the project. A task that takes roughly two minutes can be done immediately. Completed work needs no redundant action.
- One email can call for a calendar event update and an Obsidian reference update. Show the concrete changes together. A single confirmation authorizes the displayed edits. Archive only after every accepted change is saved and every other item on the email is settled. Preserve successful edits across retries.
- A reply action links to the incoming message. Once captured, the incoming message can be archived. Starting a reply, personally or with a model draft, moves the action to In Progress. When a model draft is ready, tell the user so they can review and send using their own tools. Confirmed sending completes the corresponding action automatically. External drafting and sending require reliable provider evidence before recording a transition.
- When the sent reply requests a response, create the Waiting For item automatically. An incoming answer that settles it closes it automatically. Suggest consequential changes such as adding the confirmed time to the calendar for review. A promise to text the time on Wednesday keeps the same item open and records the promise. Missed promises surface during the GTD Waiting For review.
- After all decisions on an email settle, archive it. Retry a confirmed transient archive failure quietly. Reconcile an uncertain provider result before repeating the write. Retain pending work across restart and avoid duplicating actions or reference edits.

## Classification and unsubscribe rounds

Preserve the existing Fastmail routing convention: contacts in Paperwork or Feed route to the corresponding folder, and other contacts route to Inbox. Classifying a sender establishes future routing. For the message at hand the user can move it to Paperwork for later or process it immediately. Feed can contain commitments, events, news and reference material and receives the same decision review as other folders.

Batch the kind of judgment. In an unsubscribe round, present real source emails individually, link each original, and offer a contextual action. When evidence is weak, offer the choice neutrally. Show the mailing list and consequences of any combined unsubscribe and archive action. An interesting event remains available for later review even if the subscription decision is settled. Use verified list identity and the exact source message for unsubscribe. One sender can distribute several lists. Whether a decision automatically settles other issues of a verified identical list remains open. Try the layout and shortcuts in a real session.

## Five-folder chart

Sample the current message count for each of Screener, Inbox, Feed, Paperwork and Archive every 15 minutes, including while the review UI is closed. Chart the five folder populations over time. A message routed directly to Paperwork appears there from its first observation. These measurements describe stock. They cannot establish all the entries and exits between samples. Keep missing observations visibly missing. Preserve UTC capture times and show local dates in Vancouver time. Import validated historical samples with their actual folder coverage. The historical Archive investigation stays open. Attention tracking and attention-triggered end-of-session samples are deferred.

## Architectural boundaries proposed for review

- **Review and settlement.** Own the many-to-many links between source messages and review items, revisions to a recommendation, explicit decisions, confirmed effects and archive eligibility. An item is settled when its judgment is recorded and its required effects are confirmed. A source becomes eligible when scouting has completed and every item associated with it is settled. Store outstanding operations durably. On replay or overlapping scouts, match existing operations and reconcile evidence. In particular, an unscanned message with an empty list of decisions must never qualify for archive by accident.
- **Scouting and presentation.** The scout assembles evidence and proposes structured review items with source references and uncertainty. The model cannot silently approve its own proposals. Explicitly agreed automatic rules, such as closing a confirmed sent-reply action, have their own triggers. The dashboard, agent tools, and background workers call the same application use cases. BB owns the investigation threads. Queue selection and concurrency are distinct from the decision rules.
- **External collaborators.** Use narrow ports for mail observations and actions, thread investigation, GTD changes, calendar changes, Obsidian reference updates, and durable review state. Reuse existing provider integrations and verified links. Have adapters translate results into confirmed, failed or unknown outcomes. Implement replay safety per effect, since a note and a calendar event cannot share a transaction. Keep provider content and credentials out of logs.
- **Metrics.** A scheduled sampler reads folder counts through a mail port and stores timestamped observations. Historical import is another input to the series. The chart reads those observations independently of the scout, archive worker and review queue. Sampling still works for mail handled entirely outside BB.

## Test shape

Use cucumber-js for a small set of executable business examples through application use cases with in-memory collaborators. Start with the corrected bulletin and concert, a split grouping, a capture spanning two destinations where one fails, archive retry after capture, and an unsubscribe that leaves an event unresolved. Include the agreed lifecycle of a reply and Waiting For when delivering that slice. Assert visible decisions and effects. No browser, live account, LLM call or elapsed-time wait is required to prove those rules.

Use regular unit tests for chart and dashboard behaviour, date calculations, import parsing and queue ordering. Test adapter mappings at their individual boundaries. Keep a few real checks for BB rendering, provider capabilities, restart durability and timestamp provenance where the claim depends on the actual machinery. Measure the focused and full test run times during implementation. [Writing tests](https://github.com/mattwynne/skills/blob/main/skills/writing-tests/SKILL.md)

## First implementation slice

Deliver a thin end-to-end path: choose where to begin, scout a small set, review one supported GTD capture with linked sources, verify the write and archive eligible mail. Add the unsubscribe round and the independent five-folder chart to the iteration. Expand to the agreed calendar and reference edits, then prove the reply and Waiting For lifecycle through their actual provider boundaries. These are delivery slices, not changes to the requested behaviour.

## Product precedents and design choices

| Product | Documented workflow | Application to this iteration |
| --- | --- | --- |
| Inbox Zero | Deep Clean scopes by age, protects selected kinds of mail and starts with a bounded batch before expansion. Bulk Unsubscriber provides sender-level signals and an individual-message drill-down. | Begin with a manageable round and let the user change its scope. Preserve individual source links and decide which issues are eligible for archive, particularly when an issue contains a still-open event. [Deep Clean](https://docs.getinboxzero.com/essentials/deep-clean) · [Bulk Unsubscriber](https://docs.getinboxzero.com/essentials/bulk-email-unsubscriber) |
| HEY | Power Through New puts individual actions in one focused view. Collections gather related conversations on one page. | Reuse the focused working view and the ability to inspect related conversations. Our scout proposes a reversible grouping around the judgment to make, even across threads. [Power Through New](https://help.hey.com/article/923-power-through-new) · [Collections](https://help.hey.com/article/762-collections) |
| OmniFocus | Perspectives offer different views of the same work. In project Review, the user can choose a starting project and advance after marking it reviewed. | Starting with old Paperwork or recent Inbox is a choice of view. Completing a decision advances the current round and preserves all underlying commitments. [Perspectives](https://support.omnigroup.com/documentation/omnifocus/universal/4.10.1/en/perspectives/) |
| Things | A captured item can become a one-off in an Area, a project, or a Someday item. Email capture supports a link back to the original. | Suggest the most likely destination and let the user correct it. Verify the source link and accepted capture before releasing the email for archive. [Things workflow](https://culturedcode.com/things/support/articles/6378414/) · [Email capture](https://culturedcode.com/things/support/articles/2803569/) |

These sources document shipped behaviour. They provide no comparative evidence that any one presentation will reduce this user's backlog. Trial questions include whether scouting finds the right related mail, whether the proposed action usually fits, and whether changing the starting folder or order makes it easier to begin when behind.
