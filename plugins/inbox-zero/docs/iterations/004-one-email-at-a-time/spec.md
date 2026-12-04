# Inbox Zero iteration 004 — One email at a time

Review shows the current conversation, its sender and original, the context for the decision, and the proposed actions. The batch count advances when Review accepts a decision. Preparation continues in the background while accepted work runs in order. Results has completed decisions and conversations that need follow-up.

## Card and chat

- The current email shows the Fastmail excerpt and verified original. Open the message-count disclosure for other messages in the conversation. The BB transcript opens on demand.
- Area and project pills identify verified GTD references. When only an Area is known, the card explains what is still uncertain about the project.
- The checklist shows each proposed title and destination. When project creation and action capture are both checked, the destination changes to the new project. Otherwise the action uses its displayed existing Area or project. An empty checklist explicitly archives the email.
- An optional reply draft requires the associated GTD action. Its body opens on demand. Chat uses BB's dictation field and sends to Review, which delivers the request to the assigned email thread.
- A question gets an answer on the card. A revision displays an updated checklist with a new approval revision. Clear approval of the displayed selection queues that exact work once. Ambiguous requests remain in chat.

## Execution and recovery

Review binds the session, conversation, approval revision, exact selected actions, and source evidence to each accepted request. One execution runs at a time. If Fastmail's conversation changes before execution, Review prepares the card again in the same thread. A request ID can be reused to check an uncertain submission. A changed selection or conversation needs its own request ID.

Review verifies the GTD destination and reads back a saved action before archiving. It records a due date in the action text and uses a GTD context link when an existing context was selected. A selected draft uses the verified original Fastmail conversation. Review verifies the draft, marks the captured GTD action In progress, and verifies the new state before archiving. No reply is sent by the checklist.

Other dispositions, including sender routing and unsubscribe, use their established confirmation and provider flows. Review retains earlier results, free-text corrections, and accepted decisions from existing batches. A started execution that cannot be verified follows the existing needs-you outcome. Reloading does not replay it.

## Acceptance checks

- Known project, Area-only capture, project-only creation, action in a newly created project, archive only, and capture with a verified draft.
- Exact context and due date, reply preview, chat revision, typed approval, repeated submission, and Fastmail changes between preparation and execution.
- Existing stop, resume, restart, missing-report, and look-ahead behavior.
- A disposable stock BB instance with synthetic Fastmail, GTD, and agent fixtures. Check desktop and narrow layouts, keyboard navigation, native mic and Send controls, disclosure, separate results, pending and empty states, and the owner agent tools alongside panel operations.
