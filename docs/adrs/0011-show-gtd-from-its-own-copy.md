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
