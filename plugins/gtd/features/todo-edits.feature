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
    And nothing is held for the Project
    When someone deletes the line "Sand the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy primer", "Call Alex", "Scrape the boards" and "Paint the fence", as the note lists them

  Scenario: An action a thread was started from, already in progress in the note, goes as any rewritten line does
    Given the owner starts a thread from "Sand the boards"
    And GTD's scheduled checks have run
    When someone rewrites "Buy paint" as "Buy primer" and "Sand the boards" as "Scrape the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy primer", "Call Alex", "Scrape the boards" and "Paint the fence", as the note lists them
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

  Scenario: A note that changes between GTD's two reads is held, says GTD tries again, and clears once the change has settled
    Given the note will change once more while GTD reads it
    When someone rewrites "Buy paint" as "Buy primer" and "Sand the boards" as "Scrape the boards" in the note
    And GTD's TODO audit runs twice, a minute apart
    Then the Project's actions are held, with these words on the page and in the Obsidian view:
      """
      The project note changed while GTD was updating it. GTD tries again shortly.
      """
    When GTD's TODO audit runs twice, a minute apart
    Then GTD's actions are "Buy primer", "Call Alex", "Scrape the boards" and "Paint the fence and the gate", as the note lists them
    And nothing is held for the Project

  Scenario: A hold that cannot clear by itself says what the owner does, and clears when the owner does it
    When someone adds a second "Call Alex" line to the note
    And GTD's scheduled checks have run
    Then the Project's actions are held, with these words on the page and in the Obsidian view:
      """
      GTD cannot read the actions in the project note exactly, for example because a task is empty, repeated, nested, quoted, very long or has a hidden character such as a tab. GTD shows its own actions and leaves the note alone until the TODO section is changed in Obsidian so that GTD can read it.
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

  Scenario: A rename GTD was waiting to write, made in the note too and ticked there, is that action and stays done
    Given Obsidian is not answering
    And an agent renames "Buy paint" to "Buy primer" in GTD
    And Obsidian answers again
    When someone changes the note's TODO section to:
      """
      - [x] Buy primer
      - [ ] Call Alex
      - [ ] Scrape the boards
      - [ ] Paint the fence
      """
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy primer", "Call Alex", "Scrape the boards" and "Paint the fence", as the note lists them
    And "Buy primer" is the action that was "Buy paint"
    And "Buy primer" is done
    And nothing is held for the Project and GTD wrote nothing to the note

  Scenario: A rename GTD was waiting to write, made in the note too and moved there, takes the note's place
    Given Obsidian is not answering
    And an agent renames "Buy paint" to "Buy primer" in GTD
    And Obsidian answers again
    When someone changes the note's TODO section to:
      """
      - [ ] Call Alex
      - [ ] Sand the boards
      - [ ] Paint the fence
      - [ ] Buy primer
      """
    And GTD's scheduled checks have run
    Then GTD's actions are "Call Alex", "Sand the boards", "Paint the fence" and "Buy primer", as the note lists them
    And "Buy primer" is the action that was "Buy paint"
    And nothing is held for the Project and GTD wrote nothing to the note

  Scenario: An action GTD added and has not yet written, which the owner also adds lower down, takes the note's place
    Given Obsidian is not answering
    And an agent adds "Wash the brushes" in GTD
    And Obsidian answers again
    When someone changes the note's TODO section to:
      """
      - [ ] Buy paint
      - [ ] Call Alex
      - [ ] Sand the boards
      - [ ] Wash the brushes
      - [ ] Paint the fence
      """
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy paint", "Call Alex", "Sand the boards", "Wash the brushes" and "Paint the fence", as the note lists them
    And nothing is held for the Project and GTD wrote nothing to the note

  Scenario: Where GTD cannot place a kept action in the note's list, the page still lists GTD's actions and says what the owner does
    Given the note's tasks are numbered, and GTD has taken that in
    And Obsidian is not answering
    And an agent marks "Sand the boards" in progress in GTD
    And Obsidian answers again
    When someone rewrites "Buy paint" as "Buy primer" and "Sand the boards" as "Scrape the boards" in the note
    And GTD's scheduled checks have run
    Then the Project's actions are held, with these words on the page and in the Obsidian view:
      """
      GTD cannot read the actions in the project note exactly, for example because a task is empty, repeated, nested, quoted, very long or has a hidden character such as a tab. GTD shows its own actions and leaves the note alone until the TODO section is changed in Obsidian so that GTD can read it.
      """
    And GTD's page lists "Buy primer", "Call Alex", "Sand the boards", "Scrape the boards" and "Paint the fence"

  Scenario: A line that repeats an action GTD has not yet written is held, says what the owner does, and clears when they do it
    Given Obsidian is not answering
    And an agent renames "Buy paint" to "Buy primer" in GTD
    And Obsidian answers again
    When someone changes the note's TODO section to:
      """
      - [ ] Buy paint
      - [ ] Buy primer
      - [ ] Call Alex
      - [ ] Sand the boards
      - [ ] Paint the fence
      """
    And GTD's scheduled checks have run
    Then the Project's actions are held, with these words on the page and in the Obsidian view:
      """
      A line in the project note has the same words as an action GTD has not yet written to the note. GTD shows its own actions and leaves the note alone until that line is changed or removed in Obsidian.
      """
    When someone deletes the line "Buy primer" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy primer", "Call Alex", "Sand the boards" and "Paint the fence", as the note lists them
    And "Buy primer" is the action that was "Buy paint"
    And nothing is held for the Project

  # What GTD does when the note and GTD have both changed since GTD last wrote the note. GTD's own change now reaches the
  # note at the next minute's look, so the owner sees this within a minute (Plan 062).

  Scenario: A tick in the note and new words in GTD for the same action are both kept
    Given Obsidian is not answering
    And an agent renames "Buy paint" to "Buy the paint" in GTD
    And Obsidian answers again
    When someone ticks "Buy paint" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy the paint", "Call Alex", "Sand the boards" and "Paint the fence", as the note lists them
    And "Buy the paint" is the action that was "Buy paint"
    And "Buy the paint" is done
    And nothing is held for the Project

  Scenario: An action marked in progress in GTD and ticked in the note is done, as the note says
    Given Obsidian is not answering
    And an agent marks "Sand the boards" in progress in GTD
    And Obsidian answers again
    When someone ticks "Sand the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy paint", "Call Alex", "Sand the boards" and "Paint the fence", as the note lists them
    And "Sand the boards" is done
    And nothing is held for the Project

  Scenario: An action given new words in GTD and other new words in the note takes the note's words
    Given Obsidian is not answering
    And an agent renames "Buy paint" to "Buy the paint" in GTD
    And Obsidian answers again
    When someone rewrites "Buy paint" as "Buy primer" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy primer", "Call Alex", "Sand the boards" and "Paint the fence", as the note lists them
    And "Buy primer" is the action that was "Buy paint"
    And nothing is held for the Project

  Scenario: An action GTD has changed that the owner deletes in the note, adding nothing, is deleted
    Given Obsidian is not answering
    And an agent renames "Buy paint" to "Buy the paint" in GTD
    And Obsidian answers again
    When someone deletes the line "Buy paint" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Call Alex", "Sand the boards" and "Paint the fence", as the note lists them
    And nothing is held for the Project

  Scenario: An action deleted in GTD stays deleted when the owner changes other lines in the note
    Given Obsidian is not answering
    And an agent deletes "Sand the boards" in GTD
    And Obsidian answers again
    When someone ticks "Call Alex" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy paint", "Call Alex" and "Paint the fence", as the note lists them
    And "Call Alex" is done
    And nothing is held for the Project

  Scenario: An action deleted in GTD and ticked in the note comes back, done
    Given Obsidian is not answering
    And an agent deletes "Sand the boards" in GTD
    And Obsidian answers again
    When someone ticks "Sand the boards" in the note
    And GTD's scheduled checks have run
    Then GTD's actions are "Buy paint", "Call Alex", "Sand the boards" and "Paint the fence", as the note lists them
    And "Sand the boards" is the action that was "Sand the boards"
    And "Sand the boards" is done
    And nothing is held for the Project

  Scenario: The owner's new order in the note is kept, and an action GTD added stays first, where GTD put it
    Given Obsidian is not answering
    And an agent adds "Wash the brushes" in GTD
    And Obsidian answers again
    When someone changes the note's TODO section to:
      """
      - [ ] Paint the fence
      - [ ] Buy paint
      - [ ] Call Alex
      - [ ] Sand the boards
      """
    And GTD's scheduled checks have run
    Then GTD's actions are "Wash the brushes", "Paint the fence", "Buy paint", "Call Alex" and "Sand the boards", as the note lists them
    And "Buy paint" and "Paint the fence" keep their identity
    And nothing is held for the Project

  Scenario: GTD's write that meets the owner typing elsewhere in the note is refused, says GTD tries again, and is written at the next pass
    Given an agent adds "Wash the brushes" in GTD
    And the owner will write under another heading of the note while GTD writes it
    When GTD's TODO audit runs
    Then the Project's actions are held, with these words on the page and in the Obsidian view:
      """
      The project note changed while GTD was updating it. GTD tries again shortly.
      """
    When GTD's TODO audit runs
    Then GTD's actions are "Wash the brushes", "Buy paint", "Call Alex", "Sand the boards" and "Paint the fence", as the note lists them
    And the note still has what the owner wrote under the other heading
    And nothing is held for the Project
