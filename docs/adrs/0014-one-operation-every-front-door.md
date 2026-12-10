# 0014 — One operation for every front door

**Status** · Accepted. First applied in [plan 046](../plans/046-gtd-projects-and-thread-links-one-operation.md).

## Context

A GTD user operation can have several front doors: an RPC method the panel calls, an agent tool, sometimes a CLI command. Before plan 046, each door carried its own copy of the operation's logic. The copies drifted. The panel's Done archived a Project's linked threads and the agent's did not. The tool waited for write admission where the panel refused at once. Every agent-facing operation must match what the person can do in the panel ([UX standards](../ux-standards.md)), and copies make that a matter of vigilance.

## Decision

- **One operation per user operation.** Each user operation on a subject is one function in an operations object for that subject, in `application/`. Its ports are declared beside it, and adapters and `core/` supply them from `server/`. A read that must read the adapters stays a closure in its server module; both doors call it.
- **Doors only parse, call and format.** Every front door parses its input, calls the operation and formats the answer. Words, answer shapes and log lines may differ between doors, but only in the format step.
- **Behaviour that differs by caller is a parameter.** It is not a second code path. For example, the agent's Done passes the calling thread to keep it open, and the panel passes nothing.
- **Pin the answers before moving.** Before handlers move, tests through the registered doors pin every answer: success, each refusal, exact words, shape and log line. They pass on the code before and, apart from listed deliberate changes, after.

## Consequences

- A change to what an operation does reaches every door at once. A difference between doors can be found by reading their format steps alone.
- Port declarations cost lines. In plan 046 they took 43 lines of a +66 net change, with the operations equal in size to the logic they replaced.
- Later slices (People, Actions, plugin requests, Mail, the CLI) follow this rule, and start with answer tests of their doors.
