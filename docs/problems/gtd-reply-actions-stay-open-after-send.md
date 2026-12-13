# GTD reply actions stay open after sending

## Problem

After a project moves to Done, Inbox Zero drafts a supplier update and captures an action to send the reply in the project's Area. The owner sends the reply from their email client after the original message has been archived. Fastmail shows the sent reply, but GTD still requires another confirmation to complete the action.

The wording fix shipped in `68ee58bf` gives a verified reply the “You replied” banner and puts the result first in the brief. Automatic completion is still a proposal. GTD correspondence is currently project-scoped. Looking up projects from a verified provider conversation and using that evidence to close an action are both proposed changes.

## Proposed direction

GTD would own action completion and run a single Sent refresh every 15 minutes on a schedule supplied by BB, with one checkpoint for catch-up. Fastmail would supply Sent evidence. Inbox Zero could record the source link when capturing a reply action. The shared refresh would serve all eligible actions without per-action watchers. Pipelines would retain control of mailbox disposition.

With the owner's up-front authorization, GTD would follow verified reply ancestry, resolve the provider conversation against saved project correspondence, including Archived links and Done projects, and use the verified source link to identify the exact open Project or Area action. A title or contact match alone would be insufficient. Ambiguous matches would stay open, and seeing the same evidence again would cause no second write.

## Verification outcomes

- With prior authorization, a verified sent reply closes the linked open Area action even when the original message and the saved correspondence link are archived and the project is Done. Mailbox disposition stays as set by the Pipeline.
- If the source link does not identify one exact open action, the candidates stay open. If a catch-up run sees evidence that already closed an action, it makes no additional write.
