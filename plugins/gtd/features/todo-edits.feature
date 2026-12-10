@installation
Feature: An edit to a TODO section in Obsidian is the owner's
  GTD takes in an edit to a Project's or Area's TODO section whenever it can read the section. A line that matches an
  action GTD holds keeps that action. Where GTD cannot tell which old action became which new line, it does not guess
  and does not hold: an old action with no line goes as a deleted line does, unless GTD has changed it since the note
  last showed it. Then it is kept and written back once, and the owner can delete it there. A new line with no match
  is a new action. A hold that cannot clear by itself says what the owner does, in the same words on the page and in
  the Obsidian view.

  Background:
    Given GTD keeps a Project whose note lists "Buy paint", "Call Alex", "Sand the boards" and "Paint the fence"

  Scenario: Two actions rewritten at once are taken in, and nothing is held
    When someone rewrites "Buy paint" as "Buy primer" and "Sand the boards" as "Scrape the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy primer", "Call Alex", "Scrape the boards" and "Paint the fence", as the note lists them
    And "Buy paint" and "Sand the boards" have gone from GTD, as deleted lines do
    And nothing is held for the Project and GTD wrote nothing to the note

  Scenario: One action rewritten keeps its identity
    When someone rewrites "Sand the boards" as "Scrape the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy paint", "Call Alex", "Scrape the boards" and "Paint the fence", as the note lists them
    And "Scrape the boards" is the action that was "Sand the boards"
    And nothing is held for the Project and GTD wrote nothing to the note

  Scenario: Lines added, removed, completed and reordered in one edit are taken in, in the note's order
    When someone changes the note's TODO section to:
      """
      - [ ] Paint the fence
      - [ ] Wash the brushes
      - [ ] Call Alex
      - [x] Buy primer
      """
    And GTD's scheduled checks have run
    Then GTD's actions are "Paint the fence", "Wash the brushes", "Call Alex" and "Buy primer", as the note lists them
    And "Buy primer" is done
    And "Call Alex" and "Paint the fence" keep their identity
    And nothing is held for the Project and GTD wrote nothing to the note

  Scenario: An action a thread was started from, in progress in GTD but not yet in the note, is kept and written back once
    Given Obsidian is not answering
    And the owner starts a thread from "Sand the boards"
    And Obsidian answers again
    When someone rewrites "Buy paint" as "Buy primer" and "Sand the boards" as "Scrape the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy primer", "Call Alex", "Sand the boards", "Scrape the boards" and "Paint the fence", as the note lists them
    And "Sand the boards" is in progress, with the identity it had
    And the thread started from "Sand the boards" is still linked to the Project
    And nothing is held for the Project
    When someone deletes the line "Sand the boards" in the note
    And GTD's scheduled checks have run
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy primer", "Call Alex", "Scrape the boards" and "Paint the fence", as the note lists them

  Scenario: An action a thread was started from, already in progress in the note, goes as any rewritten line does
    Given the owner starts a thread from "Sand the boards"
    And GTD's scheduled checks have run
    When someone rewrites "Buy paint" as "Buy primer" and "Sand the boards" as "Scrape the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy primer", "Call Alex", "Scrape the boards" and "Paint the fence", as the note lists them
    And the thread started from "Sand the boards" is still linked to the Project
    And nothing is held for the Project and GTD wrote nothing to the note

  Scenario: A GTD change waiting to be written is kept and never applied to the owner's new line
    Given Obsidian is not answering
    And an agent renames "Buy paint" to "Buy the paint" in GTD
    And Obsidian answers again
    When someone rewrites "Buy paint" as "Buy primer" and "Sand the boards" as "Scrape the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy the paint", "Buy primer", "Call Alex", "Scrape the boards" and "Paint the fence", as the note lists them
    And "Buy the paint" is the action that was "Buy paint"
    And nothing is held for the Project

  Scenario: A note that changes between GTD's two reads is held, says GTD tries again, and clears on the next pass
    Given the note will change once more while GTD reads it
    When someone rewrites "Buy paint" as "Buy primer" and "Sand the boards" as "Scrape the boards" in the note
    And GTD's TODO audit runs
    Then the Project's actions are held, with these words on the page and in the Obsidian view:
      """
      The project note changed while GTD was updating it. GTD tries again shortly.
      """
    When GTD's TODO audit runs
    Then GTD's actions are "Buy primer", "Call Alex", "Scrape the boards" and "Paint the fence and the gate", as the note lists them
    And nothing is held for the Project

  Scenario: A hold that cannot clear by itself says what the owner does, and clears when the owner does it
    When someone adds a second "Call Alex" line to the note
    And GTD's scheduled checks have run
    Then the Project's actions are held, with these words on the page and in the Obsidian view:
      """
      GTD cannot read the actions in the project note exactly, for example because a task is empty, repeated, nested or quoted. GTD is showing the actions as it last read them until the TODO section in Obsidian holds only plain task lines, each with its own words.
      """
    When someone deletes the line "Call Alex" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy paint", "Call Alex", "Sand the boards" and "Paint the fence", as the note lists them
    And nothing is held for the Project

  Scenario: A deletion an earlier GTD left waiting needs attention, and is never bound to the owner's new line
    Given Obsidian is not answering
    And an agent deletes "Sand the boards" in GTD, and the deletion waits to be written as earlier versions of GTD left it
    And Obsidian answers again
    When someone rewrites "Sand the boards" as "Scrape the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy paint", "Call Alex", "Scrape the boards" and "Paint the fence", as the note lists them
    And "Scrape the boards" is a new action
    And the waiting deletion needs attention
    And nothing is held for the Project
