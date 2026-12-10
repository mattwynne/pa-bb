@installation
Feature: GTD works with Obsidian offline
  GTD keeps its own Projects, Areas, People and their sections. Everything GTD shows reads GTD only, and every change
  GTD owns commits in GTD before Obsidian is asked for anything (ADR 0011). A few commands need another source by
  design; the offline table in the test support names each with its source and reason. The plan prints the same table.

  Background:
    Given GTD is installed over a vault with one of everything a page shows

  Scenario: Everything GTD registers is in the offline table
    Then every RPC method, agent tool, mention provider and CLI command GTD registers is in the offline table
    And every entry in the offline table is registered
    And every agent tool GTD registers is offered to agents

  Scenario: A tool missing from the offline table is caught
    When GTD registers a tool the offline table does not name
    Then the offline table check names that tool as unclassified

  Scenario: Everything GTD shows reads the same with Obsidian refusing every call
    When each entry that shows is read with Obsidian connected and again with Obsidian refusing every call
    Then the reads with Obsidian refusing made no call to Obsidian
    And each read with Obsidian refusing equals the read with Obsidian connected

  Scenario: Every change GTD owns commits with Obsidian refusing every call, without asking it first
    Given a second installation over the same vault with Obsidian refusing every call
    When each change GTD owns runs in the same order on both installations
    Then the installation with Obsidian refusing made no call to Obsidian while each change ran
    And each change has the same outcome on both installations
    And GTD applied each queued request with Obsidian refusing, without calling it

  Scenario: What needs another source never calls Obsidian unless that source is Obsidian
    Given Obsidian refuses every call
    When each entry that needs a source other than Obsidian runs
    Then those entries made no call to Obsidian
    And starting a thread from an action committed it in progress, and the delivery it woke called Obsidian only afterwards

  Scenario: CLI commands that show or change GTD never call Obsidian
    Given Obsidian refuses every call
    When each CLI command that shows or changes GTD runs
    Then each of those commands succeeded without calling Obsidian

  Scenario: A role for a People note GTD has not listed is refused plainly with Obsidian offline
    Given Obsidian refuses every call
    When an agent gives the unlisted People note "People/Sam Unlisted.md" a role on the Project
    Then the role change is not saved because Obsidian is unavailable
    And the Project's relationships are unchanged
