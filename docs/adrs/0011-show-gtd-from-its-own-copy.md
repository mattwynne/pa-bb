# 11. Show GTD from its own copy

Status: accepted.

Follows [ADR 0010](0010-apply-gtd-project-changes-at-commit.md). First applied to People profiles in [Plan 039](../plans/039-gtd-people-pages-read-gtd-copy.md).

## Context

GTD owns Projects, Areas, Actions, People and roles in SQLite. Some of what it shows belongs to another source: a person's organisation, bio and photo belong to the People note today and to a CRM plugin later. Reading that source each time a page opens makes each page as slow and as available as the source, and gives each view its own way to fail.

## Decision

Everything GTD shows comes from its own SQLite copy. Opening a page or calling a read tool reads only that copy.

A copy is not ownership. For data another source owns, GTD keeps:

- a local copy;
- the version of the source it was copied from;
- when it was copied.

GTD refreshes the copy in the background through a source port. A GTD command that saves to the source updates the copy once the source confirms the save. GTD never writes the source to bring it into line with the copy, and edits to owned data still go to the owner.

## Consequences

- Pages show the same thing with the source offline. A change made directly in the source shows after the next refresh, not straight away.
- A refresh compares the version it last copied before reading the whole record, so a refresh over unchanged data is cheap.
- A record whose source has gone stays visible from its copy, marked as missing.
- Each source-owned dataset needs a first fill that writes nothing to the source. Its pages wait, naming the reason, until the fill completes.

## Amendment: what works without the source

Added in [Plan 042](../plans/042-gtd-offline-guarantee-and-in-step-view.md), which makes this rule a test.

- **Showing** is any page, read tool, mention or command that returns what GTD holds. It reads GTD's tables and copies only, and returns the same with the source refusing every call.
- **A change GTD owns** commits in one GTD transaction. It calls no source before the commit. The source follows through the projector afterwards; a refused or unreachable source leaves the change waiting, not undone.
- **Live sources by design.** A few commands need another source because its data is not GTD's and GTD does not copy it:
  - BB threads: starting and archiving a thread are BB's, and Done reads each thread's state before archiving it. Links between threads and Projects are GTD's since [ADR 0015](0015-gtd-owns-its-conversation-links.md);
  - mail: unread counts and the check before a conversation is added or snoozed;
  - the mail archive: searching and resolving archived mail;
  - the naming helper: suggested names and emoji;
  - commands that read fields GTD does not copy, such as a person's links and email for a bio or photo search, and the saves that go to the People note which owns the profile.

  These are named in the test's table with their source and reason. None of them may call Obsidian unless Obsidian is the source named.
