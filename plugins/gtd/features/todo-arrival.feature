@installation
Feature: An action ticked or typed in a note reaches GTD at the second minute's look
  Each minute GTD asks Obsidian whether anything in the Projects or Areas folders has changed. When something has, or
  when Obsidian cannot say, GTD compares each Project's and Area's note with the version it last read. A note whose
  TODO section changed is read once a later look, at least 45 seconds on, finds the section the same, so an edit
  part-way through, such as a line cut and not yet pasted, is not taken in. It is read ahead of the rotation that reads
  every note in turn. What GTD does with the section it reads is unchanged. The rotation stays as the backstop.

  Background:
    Given GTD keeps 60 Projects and the Areas "Home" and "Garden", each note listing "Buy paint" and "Call Alex"

  Rule: A changed TODO section is taken in at the second minute's look, ahead of the rotation

    Scenario: An action ticked in a Project's note is Done in GTD at the second look after it, before the rotation comes back to the note
      Given the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is not yet done in "Errand 7"
      When GTD takes its next look
      Then "Buy paint" is done in "Errand 7"
      And GTD logged that it took in 1 note at once, with counts only

    Scenario: An action ticked while the owner keeps writing elsewhere in the note is Done in GTD at the second look after it
      Given the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      And the owner writes under another heading in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is done in "Errand 7"

    Scenario: An action ticked in an Area's note is Done in GTD at the second look after it
      Given the rotation has just read the note of "Garden"
      When the owner ticks "Call Alex" in the note of "Garden"
      And GTD takes its next 2 looks
      Then "Call Alex" is done in "Garden"

    Scenario: An action added under TODO is a new Action at the second look after it
      Given the rotation has just read the note of "Errand 7"
      When the owner adds "Sand the boards" under TODO in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the actions of "Errand 7" are "Buy paint", "Call Alex" and "Sand the boards"

    Scenario: An action reworded in the note keeps its identity at the second look after it
      Given the rotation has just read the note of "Errand 7"
      When the owner rewords "Buy paint" as "Buy primer" in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the actions of "Errand 7" are "Buy primer" and "Call Alex"
      And "Buy primer" in "Errand 7" is the action that was "Buy paint"

    Scenario: Edits to more notes than one minute reads are each taken in, in the minutes after
      When the owner ticks "Buy paint" in the notes of "Errand 1" to "Errand 20"
      And GTD takes its next 2 looks
      Then "Buy paint" is done in at least 16 of "Errand 1" to "Errand 20"
      When GTD takes its next look
      Then "Buy paint" is done in each of "Errand 1" to "Errand 20"

  Rule: A note that changed while GTD read it is read again at the next look, once

    Scenario: A tick made while the owner keeps writing under another heading, saved as GTD reads it, is Done in GTD at the next look, not after the rotation
      Given the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And his note of "Errand 7" will save more of what he writes under another heading while GTD reads it, once
      And GTD takes its next 2 looks
      Then "Buy paint" is not yet done in "Errand 7"
      And the actions of "Errand 7" are held
      When the owner writes under another heading in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is done in "Errand 7"
      And nothing is held for "Errand 7"

    Scenario: A note that keeps changing while GTD reads it is read again once, then left to the rotation
      Given the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And his note of "Errand 7" will save more of what he writes under another heading each time GTD reads it
      And GTD takes its next 3 looks
      Then "Buy paint" is not yet done in "Errand 7"
      And GTD read "Errand 7" in 2 of those looks
      Given the rotation has just read the note of "Errand 7"
      When the owner writes under another heading in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then GTD did not read "Errand 7" again

  Rule: An edit part-way through is not taken in

    Scenario: An action line cut and pasted elsewhere across a look is the same Action afterwards, with its contexts
      Given "Buy paint" in the note of "Errand 7" has the context "Errands", and GTD has taken that in
      And the rotation has just read the note of "Errand 7"
      When the owner cuts the line "Buy paint" from the note of "Errand 7"
      And GTD takes its next look
      And the owner pastes the line "Buy paint" below "Call Alex" in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the actions of "Errand 7" are "Call Alex" and "Buy paint [[Contexts/Errands]]"
      And "Buy paint" in "Errand 7" is the action that was "Buy paint", with the context "Errands"

    Scenario: An action line cut and pasted back in place across a look is never read
      Given the rotation has just read the note of "Errand 7"
      When the owner cuts the line "Buy paint" from the note of "Errand 7"
      And GTD takes its next look
      And the owner pastes the line "Buy paint" back where it was in the note of "Errand 7"
      And GTD takes 2 more looks
      Then GTD did not read "Errand 7" again
      And "Buy paint" in "Errand 7" is the action that was "Buy paint"

    Scenario: A cut line seen by two looks only seconds apart is not taken in
      Given the rotation has just read the note of "Errand 7"
      When the owner cuts the line "Buy paint" from the note of "Errand 7"
      And GTD takes its next look
      And GTD takes another look seconds later
      Then GTD did not read "Errand 7" again
      And the actions of "Errand 7" are "Buy paint" and "Call Alex"

  Rule: The rotation takes in a changed TODO section only once it has settled

    Scenario: An action line cut and pasted lower, with the rotation's read between the cut and the paste, is the same Action afterwards
      Given "Buy paint" in the note of "Errand 7" has the context "Errands", and GTD has taken that in
      And the rotation reads the note of "Errand 7" at the next look
      When the owner cuts the line "Buy paint" from the note of "Errand 7"
      And GTD takes its next look
      Then the actions of "Errand 7" are "Buy paint [[Contexts/Errands]]" and "Call Alex"
      When the owner pastes the line "Buy paint" below "Call Alex" in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the actions of "Errand 7" are "Call Alex" and "Buy paint [[Contexts/Errands]]"
      And "Buy paint" in "Errand 7" is the action that was "Buy paint", with the context "Errands"
      And no action of "Errand 7" was deleted or made

    Scenario: A line half typed when the rotation reads the note is not an action until the typing has stopped
      Given the rotation reads the note of "Errand 7" at the next look
      When the owner adds "Sand the bo" under TODO in the note of "Errand 7"
      And GTD takes its next look
      Then the actions of "Errand 7" are "Buy paint" and "Call Alex"
      When the owner finishes the line "Sand the bo" as "Sand the boards" in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the actions of "Errand 7" are "Buy paint", "Call Alex" and "Sand the boards"
      And no action of "Errand 7" was deleted, and one was made

    Scenario: A tick in a note the rotation reads at the next look is Done at the second look, as any tick is
      Given the rotation reads the note of "Errand 7" at the next look
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is not yet done in "Errand 7"
      When GTD takes its next look
      Then "Buy paint" is done in "Errand 7"
      And GTD logged that it took in 1 note at once, with counts only

    Scenario: An Area typed into a Project note whose TODO section is half made is taken in at the next look, and the TODO edit once it settles
      Given the rotation reads the note of "Errand 7" at the next look
      When the owner adds "Sand the bo" under TODO in the note of "Errand 7"
      And the owner changes the Area in the note of "Errand 7" to "[[Garden]]"
      And GTD takes its next look
      Then the Project of "Errand 7" is filed under "Garden"
      And the actions of "Errand 7" are "Buy paint" and "Call Alex"
      When the owner finishes the line "Sand the bo" as "Sand the boards" in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the actions of "Errand 7" are "Buy paint", "Call Alex" and "Sand the boards"

    Scenario: A note the owner keeps editing across a whole rotation is taken in once he stops, with his last words
      Given the rotation reads the note of "Errand 7" at the next look
      When the owner types "Sand the boards and prime them" under TODO in the note of "Errand 7", a few letters before each of 6 looks
      Then the actions of "Errand 7" are "Buy paint" and "Call Alex"
      When GTD takes its next look
      Then the actions of "Errand 7" are "Buy paint", "Call Alex" and "Sand the boards and prime them"
      And no action of "Errand 7" was deleted, and one was made

    Scenario: A reload between the rotation's read and the next look loses nothing
      Given the rotation reads the note of "Errand 7" at the next look
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      And the GTD plugin restarts
      And GTD takes its next look
      Then "Buy paint" is not yet done in "Errand 7"
      When GTD takes its next look
      Then "Buy paint" is done in "Errand 7"

    Scenario: A change made in GTD to a note the rotation finds part-way through an edit waits, and both are kept in one pass
      Given the rotation reads the note of "Errand 7" at the next look
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And "Wash the brushes" is added to "Errand 7" in GTD
      And GTD takes its next look
      Then the TODO section of "Errand 7" does not list "Wash the brushes"
      And "Buy paint" is not yet done in "Errand 7"
      When GTD takes its next look
      Then the TODO section of "Errand 7" lists "Wash the brushes", "Buy paint" and "Call Alex"
      And the TODO section of "Errand 7" shows "Buy paint" ticked
      And "Buy paint" is done in "Errand 7"

    Scenario: A note whose version Obsidian declines to show is taken in at the look after the rotation finds the edit
      Given Obsidian declines to show the version of the note of "Errand 7"
      And the rotation reads the note of "Errand 7" at the next look
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is not yet done in "Errand 7"
      When GTD takes its next look
      Then "Buy paint" is done in "Errand 7"

    Scenario: With Obsidian giving no versions, a held note and a note that has not changed are read only when the rotation reaches them
      Given the rotation has just read the note of "Errand 7"
      When the owner adds a second "Call Alex" line under TODO in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the actions of "Errand 7" are held
      Given Obsidian answers neither its folder counter nor a note's version
      When GTD takes its next 8 looks
      Then GTD looked at the TODO section of "Errand 7" in 2 of those looks
      And GTD looked at the TODO section of "Errand 8" in 2 of those looks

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

    Scenario: A line typed across several looks is read once, after the typing stops
      Given the rotation has just read the note of "Errand 7"
      When the owner types "Sand the boards" under TODO in the note of "Errand 7", a few letters before each of 3 looks
      Then GTD did not read "Errand 7" again
      When GTD takes its next look
      Then GTD read "Errand 7" once in each of those looks
      And GTD logged that it took in 1 note at once, with counts only
      And the actions of "Errand 7" are "Buy paint", "Call Alex" and "Sand the boards"

    Scenario: A held note is not read again while it stays the same, and is read once it changes
      Given the rotation has just read the note of "Errand 7"
      When the owner adds a second "Call Alex" line under TODO in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then the actions of "Errand 7" are held
      Given the rotation has just read the note of "Errand 7"
      When GTD takes its next 2 looks
      Then GTD did not look at the TODO section of "Errand 7"
      When the owner writes under another heading in the note of "Errand 7"
      And GTD takes its next look
      Then GTD did not read "Errand 7" again
      When the owner deletes the second "Call Alex" line in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then nothing is held for "Errand 7"

    Scenario: A note held on a line he added just before GTD read it is not read again while he writes elsewhere
      Given the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And he will add a second "Call Alex" line under TODO in the note of "Errand 7" just before GTD reads it to take the tick in
      And GTD takes its next 3 looks
      Then the actions of "Errand 7" are held
      Given the rotation has just read the note of "Errand 7"
      When the owner writes under another heading in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then GTD looked at the TODO section of "Errand 7" in 1 of those looks

    Scenario: A note Obsidian declines to show does not keep GTD checking every note each minute
      Given Obsidian declines to show the version of the note of "Errand 3"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then "Buy paint" is done in "Errand 7"
      When GTD takes its next look
      Then GTD asked Obsidian once whether its folders changed, and checked no note's version

  Rule: The rotation is the backstop

    Scenario: With the folder counter unavailable, GTD checks every note each minute and still takes an edit in at the second look
      Given Obsidian cannot say whether its folders changed
      And the rotation has just read the note of "Errand 7"
      When GTD takes its next look
      Then GTD checked the version of every note in that look
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next 2 looks
      Then "Buy paint" is done in "Errand 7"

    Scenario: A changed note the folder counter missed is still taken in within one rotation
      Given Obsidian's folder counter does not move
      And the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And GTD takes its next look
      Then "Buy paint" is not yet done in "Errand 7"
      When GTD has taken one rotation of looks
      Then "Buy paint" is done in "Errand 7"

    Scenario: With neither the folder counter nor note versions available, the rotation's sighting is taken in at the next look
      Given Obsidian answers neither its folder counter nor a note's version
      And the rotation has just read the note of "Errand 7"
      When the owner ticks "Buy paint" in the note of "Errand 7"
      And the rotation has just read the note of "Errand 7"
      Then "Buy paint" is not yet done in "Errand 7"
      When GTD takes its next look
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
      When GTD takes its next look
      Then "Buy paint" is not yet done in the note GTD checks last
      When GTD takes its next look
      Then "Buy paint" is done in the note GTD checks last
