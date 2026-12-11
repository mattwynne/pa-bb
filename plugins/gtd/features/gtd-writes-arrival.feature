@installation
Feature: An action changed in GTD shows in its note at the next look
  An action the owner adds, ticks, rewords or deletes in GTD, on a page or through an agent, is written to its Project's
  or Area's note at the next minute's look, ahead of the rotation that reads every note in turn. What GTD writes is
  unchanged; only when it writes. A note whose TODO section the owner is still changing is not written onto: GTD waits
  until the section settles, then takes the owner's edit in and writes its own change in the same pass.

  Background:
    Given GTD keeps 60 Projects and the Areas "Home" and "Garden", each note listing "Buy paint" and "Call Alex"

  Rule: A change made in GTD shows in the note at the next look, ahead of the rotation

    Scenario: An action added in GTD shows in its Project's note at the next look
      Given the rotation has just read the note of "Errand 7"
      When "Sand the boards" is added to "Errand 7" in GTD
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Sand the boards", "Buy paint" and "Call Alex"

    Scenario: An action ticked in GTD shows in its Area's note at the next look
      Given the rotation has just read the note of "Garden"
      When "Call Alex" is ticked in "Garden" in GTD
      And GTD takes its next look
      Then the TODO section of "Garden" shows "Call Alex" ticked

    Scenario: An action reworded in GTD shows in its note at the next look, as the same line
      Given the rotation has just read the note of "Errand 7"
      When "Buy paint" is reworded as "Buy primer" in "Errand 7" in GTD
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Buy primer" and "Call Alex"
      And "Buy primer" in "Errand 7" is the action that was "Buy paint"

    Scenario: An action deleted in GTD is gone from its note at the next look
      Given the rotation has just read the note of "Errand 7"
      When "Buy paint" is deleted from "Errand 7" in GTD
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Call Alex"

    Scenario: A change elsewhere in the note since GTD last read it does not make GTD's change wait
      Given the rotation has just read the note of "Errand 7"
      When the owner writes under another heading in the note of "Errand 7"
      And "Sand the boards" is added to "Errand 7" in GTD
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Sand the boards", "Buy paint" and "Call Alex"
      And the note for "Errand 7" still has what the owner wrote under the other heading

    Scenario: GTD logs once that it wrote 1 note and none wait, with counts only; a quiet minute logs nothing
      Given the rotation has just read the note of "Errand 7"
      When "Sand the boards" is added to "Errand 7" in GTD
      And GTD takes its next look
      Then GTD logged that it wrote 1 note and 0 wait, with counts only
      When GTD takes its next look
      Then GTD logged nothing about writing at that look

  Rule: A note the owner is editing is not written onto

    Scenario: An action changed in GTD while the owner's edit to that TODO section settles waits, then both are kept in one pass
      Given the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And "Call Alex" is reworded as "Call Alex about the paint" in "Errand 7" in GTD
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Buy paint" and "Call Alex"
      And the TODO section of "Errand 7" shows "Buy paint" ticked
      When GTD takes its next look
      Then the TODO section of "Errand 7" lists "Buy paint" and "Call Alex about the paint"
      And the TODO section of "Errand 7" shows "Buy paint" ticked
      And "Buy paint" is done in "Errand 7"
      And "Call Alex about the paint" in "Errand 7" is the action that was "Call Alex"
      And the actions of "Errand 7" are "Buy paint" and "Call Alex about the paint"

    Scenario: A TODO section that changes between the look and the write is not written or taken in at that look
      Given the rotation has just read the note of "Errand 7"
      When "Sand the boards" is added to "Errand 7" in GTD
      And the owner will tick "Buy paint" in the note of "Errand 7" just after GTD's look checks it
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Buy paint" and "Call Alex"
      And "Buy paint" is not yet done in "Errand 7"
      And nothing is held for "Errand 7"
      When GTD takes its next 2 looks
      Then the TODO section of "Errand 7" lists "Sand the boards", "Buy paint" and "Call Alex"
      And "Buy paint" is done in "Errand 7"

    Scenario: GTD's change waits while the owner writes under another heading, and is in the note within two looks, with nothing he wrote lost
      Given the rotation has just read the note of "Errand 7"
      When "Sand the boards" is added to "Errand 7" in GTD
      And the owner will write under another heading of the note for "Errand 7" while GTD writes it
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Buy paint" and "Call Alex"
      When GTD takes its next look
      Then the TODO section of "Errand 7" lists "Sand the boards", "Buy paint" and "Call Alex"
      And the note for "Errand 7" still has what the owner wrote under the other heading
      And nothing is held for "Errand 7"

  Rule: GTD's own write is not read back

    Scenario: A note GTD has just written is not read again at the next two looks, and no action changes
      Given the rotation has just read the note of "Errand 7"
      When "Sand the boards" is added to "Errand 7" in GTD
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Sand the boards", "Buy paint" and "Call Alex"
      When GTD takes its next 2 looks
      Then GTD did not read "Errand 7" again
      And GTD still holds "Sand the boards", "Buy paint" and "Call Alex" for "Errand 7", each the action it was

  Rule: Order and bounds in a minute's batch

    Scenario: The owner's settled edits go before GTD's changes, and GTD's changes before the rotation
      Given the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 3"
      And GTD takes its next look
      And "Sand the boards" is added to "Errand 5" in GTD
      And GTD takes its next look
      Then at that look GTD read "Errand 3", then "Errand 5", then the rotation's notes

    Scenario: Changes in GTD to 20 notes are written 8 a minute, oldest first, and none is dropped
      Given GTD keeps 40 more Projects, each note listing "Buy paint" and "Call Alex"
      And the rotation has just read the note GTD checks last
      When "Sand the boards" is added in GTD to the first 10 of the 20 notes the rotation comes to last
      And GTD takes its next look
      Then 8 of the first 10 notes list "Sand the boards"
      When "Sand the boards" is added in GTD to the other 10 of those notes
      And GTD takes its next look
      Then all of the first 10 notes and 6 of the other 10 list "Sand the boards"
      When GTD takes its next look
      Then all 20 notes list "Sand the boards"
      And GTD logged that it wrote 8, 8 and 4 notes, with 2, 4 and 0 waiting

    Scenario: With GTD changing 16 notes every minute, the rotation still reaches every note
      Given Obsidian's folder counter does not move
      And the rotation has just read the note GTD checks last
      When the owner ticks "Buy paint" in the note GTD checks last
      And GTD has taken one rotation of looks, with "Sand the boards" added in GTD to 16 other notes before each
      Then "Buy paint" is done in the note GTD checks last

  Rule: A note that cannot be written is not retried every minute

    Scenario: A note that has gone is tried once, then left to the rotation
      Given the rotation has just read the note of "Garden"
      And the note for "Garden" has gone from the vault
      When "Call Alex" is ticked in "Garden" in GTD
      And GTD takes its next look
      And GTD takes its next 2 looks
      Then GTD did not check the note for "Garden" again

    Scenario: A note in a sync conflict is tried once, then left to the rotation
      Given the rotation has just read the note of "Errand 7"
      And the note for "Errand 7" is in a sync conflict
      When "Sand the boards" is added to "Errand 7" in GTD
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Buy paint" and "Call Alex"
      When GTD takes its next 2 looks
      Then GTD did not check the note for "Errand 7" again

    Scenario: A note whose write Obsidian keeps failing is tried twice, then left to the rotation, and holds back no other note
      Given the rotation has just read the note of "Errand 7"
      And Obsidian fails every write to the note for "Errand 7"
      When "Sand the boards" is added to "Errand 7" in GTD
      And GTD takes its next look
      And "Sand the boards" is added in GTD to "Errand 11" to "Errand 18"
      And GTD takes 2 more looks
      Then GTD tried to write the note for "Errand 7" at the first 2 of those 3 looks only
      And the TODO sections of "Errand 11" to "Errand 18" list "Sand the boards"

    Scenario: A held note is not written by this path, and is written once the hold clears
      Given the rotation has just read the note of "Errand 7"
      When the owner adds a second "Call Alex" line under TODO in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the actions of "Errand 7" are held
      When "Sand the boards" is added to "Errand 7" in GTD
      And GTD takes its next 2 looks
      Then the TODO section of "Errand 7" does not list "Sand the boards"
      When the owner deletes the second "Call Alex" line in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the TODO section of "Errand 7" lists "Sand the boards", "Buy paint" and "Call Alex"
      And nothing is held for "Errand 7"

  Rule: With Obsidian not answering, GTD's change waits and is written when it answers

    Scenario: A write Obsidian does not answer is tried again at the next look
      Given the rotation has just read the note of "Errand 7"
      And Obsidian will fail the next write to the note for "Errand 7"
      When "Sand the boards" is added to "Errand 7" in GTD
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Buy paint" and "Call Alex"
      When GTD takes its next look
      Then the TODO section of "Errand 7" lists "Sand the boards", "Buy paint" and "Call Alex"
      And nothing is held for "Errand 7"

    Scenario: The change is counted as waiting while Obsidian does not answer, and is in the note at the first look after it answers
      Given the rotation has just read the note of "Errand 7"
      And Obsidian is not answering GTD
      When "Sand the boards" is added to "Errand 7" in GTD
      And GTD takes its next 4 looks
      Then the out-of-step view counts 1 change waiting to be written
      When Obsidian answers GTD again
      And GTD takes its next look
      Then the TODO section of "Errand 7" lists "Sand the boards", "Buy paint" and "Call Alex"
      And the out-of-step view counts nothing waiting to be written
