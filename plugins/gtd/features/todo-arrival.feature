@installation
Feature: An action ticked or typed in a note reaches GTD at the next minute's look
  Each minute GTD asks Obsidian whether anything in the Projects or Areas folders has changed. When something has, or
  when Obsidian cannot say, GTD compares each Project's and Area's note with the version it last read. It reads at once
  the notes whose TODO section changed, ahead of the rotation that reads every note in turn. What GTD does with the
  section it reads is unchanged. The rotation stays as the backstop.

  Background:
    Given GTD keeps 60 Projects and the Areas "Home" and "Garden", each note listing "Buy paint" and "Call Alex"

  Rule: A changed TODO section is taken in at the next minute's look, ahead of the rotation

    Scenario: An action ticked in a Project's note is Done in GTD at the next minute's look, before the rotation comes back to the note
      Given the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is done in "Errand 7"
      And GTD logged that it took in 1 note at once, with counts only

    Scenario: An action ticked in an Area's note is Done in GTD at the next minute's look
      Given the rotation has just read the note of "Garden"
      When the owner ticks "Call Alex" in the note of "Garden"
      And GTD takes its next look
      Then "Call Alex" is done in "Garden"

    Scenario: An action added under TODO is a new Action at the next minute's look
      Given the rotation has just read the note of "Errand 7"
      When the owner adds "Sand the boards" under TODO in the note of "Errand 7"
      And GTD takes its next look
      Then the actions of "Errand 7" are "Buy paint", "Call Alex" and "Sand the boards"

    Scenario: An action reworded in the note keeps its identity at the next minute's look
      Given the rotation has just read the note of "Errand 7"
      When the owner rewords "Buy paint" as "Buy primer" in the note of "Errand 7"
      And GTD takes its next look
      Then the actions of "Errand 7" are "Buy primer" and "Call Alex"
      And "Buy primer" in "Errand 7" is the action that was "Buy paint"

    Scenario: Edits to more notes than one minute reads are each taken in, in the minutes after
      When the owner ticks "Buy paint" in the notes of "Errand 1" to "Errand 20"
      And GTD takes its next look
      Then "Buy paint" is done in at least 16 of "Errand 1" to "Errand 20"
      When GTD takes its next look
      Then "Buy paint" is done in each of "Errand 1" to "Errand 20"

  Rule: Nothing is read again for nothing

    Scenario: A quiet minute asks Obsidian once whether anything changed, and checks no note
      When GTD takes its next look
      Then GTD asked Obsidian once whether its folders changed, and checked no note's version

    Scenario: A note GTD has just written is not read again
      When the owner adds "Wash the brushes" to "Errand 7" in GTD, and GTD writes it to the note
      And GTD takes its next look
      Then GTD did not look at the TODO section of "Errand 7"

    Scenario: A note whose other sections GTD changed is not read again
      Given the rotation has just read the note of "Errand 7"
      When an agent adds a conversation to "Errand 7", and GTD writes it to the note
      And GTD takes its next look
      Then GTD did not read "Errand 7" again
      When GTD takes its next look
      Then GTD did not look at the TODO section of "Errand 7"

    Scenario: A note still being typed in is read once a minute, and its last words are taken in
      Given the rotation has just read the note of "Errand 7"
      When the owner types "Sand the boards" under TODO in the note of "Errand 7", a few letters before each of 3 looks
      Then GTD read "Errand 7" once in each of those looks
      And the actions of "Errand 7" are "Buy paint", "Call Alex" and "Sand the boards"

    Scenario: A held note is not read again while it stays the same, and is read once it changes
      Given the rotation has just read the note of "Errand 7"
      When the owner adds a second "Call Alex" line under TODO in the note of "Errand 7"
      And GTD takes its next look
      Then the actions of "Errand 7" are held
      When GTD takes its next 2 looks
      Then GTD did not look at the TODO section of "Errand 7"
      When the owner writes under another heading in the note of "Errand 7"
      And GTD takes its next look
      Then GTD did not read "Errand 7" again
      When the owner deletes the second "Call Alex" line in the note of "Errand 7"
      And GTD takes its next look
      Then nothing is held for "Errand 7"

    Scenario: A note Obsidian declines to show does not keep GTD checking every note each minute
      Given Obsidian declines to show the version of the note of "Errand 3"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is done in "Errand 7"
      When GTD takes its next look
      Then GTD asked Obsidian once whether its folders changed, and checked no note's version

  Rule: The rotation is the backstop

    Scenario: With the folder counter unavailable, GTD checks every note each minute and still takes an edit in at once
      Given Obsidian cannot say whether its folders changed
      And the rotation has just read the note of "Errand 7"
      When GTD takes its next look
      Then GTD checked the version of every note in that look
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is done in "Errand 7"

    Scenario: A changed note the folder counter missed is still taken in within one rotation
      Given Obsidian's folder counter does not move
      And the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is not yet done in "Errand 7"
      When GTD has taken one rotation of looks
      Then "Buy paint" is done in "Errand 7"

    Scenario: With neither the folder counter nor note versions available, the rotation still takes the edit in
      Given Obsidian answers neither its folder counter nor a note's version
      And the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD has taken one rotation of looks
      Then "Buy paint" is done in "Errand 7"
      And GTD logged once that the folder counter is unavailable
      And GTD logged once that it could not check the notes

  Rule: Checking notes takes a bounded time each minute

    Scenario: A vault with more notes than one minute's check continues the check the next minute
      Given GTD keeps 160 more Projects, each note listing "Buy paint" and "Call Alex"
      And the rotation has just read the note GTD checks last
      When the owner ticks "Buy paint" in the note GTD checks last
      And GTD takes its next look
      Then GTD checked the version of 200 notes in that look
      And "Buy paint" is not yet done in the note GTD checks last
      When GTD takes its next look
      Then "Buy paint" is done in the note GTD checks last
