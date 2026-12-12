@installation
Feature: An Area or defer date GTD replaced, back in a Project note, is taken in like any other edit
  GTD used to hold an Area or defer date that was exactly the text its own last write of that field replaced, in case the
  note was an old copy come back (plan 058, decision 7). The owner prefers the note: "I think we should just use the
  note." The rule he kept is the one already agreed: the later change wins, in the order the changes reached GTD.

  Background:
    Given today is 11 December 2026
    And GTD keeps these Projects, each with its note:
      | Project        | Status   | Areas    | Defer until |
      | Fix the fence  | Active   | Workshop |             |
      | Book the cabin | Deferred | Family   | 2027-01-15  |
    And GTD also keeps the Area "Garden"

  Rule: A value GTD replaced, back in the note as the later change, is taken in like any other edit, with no notice

    Scenario: Workshop, back in Fix the fence's note after it was filed under Garden in GTD, files it under Workshop
      Given an agent files "Fix the fence" under "Garden"
      And GTD has looked at the note
      And its note says "Areas/Garden.md"
      When the Area "Workshop" reappears in "Fix the fence"'s note
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Workshop"
      And its note still says "Areas/Workshop.md"
      And the out-of-step view shows nothing for "Fix the fence"
      And the out-of-step view lists no replaced edit for "Fix the fence"
      And GTD logged taking in one Area it had replaced, with no names or values

    Scenario: January 15, back in Book the cabin's note after GTD changed it to January 22, defers it to January 15
      Given an agent defers "Book the cabin" until 2027-01-22
      And GTD has looked at the note
      And its note says 2027-01-22
      When the defer date 2027-01-15 reappears in "Book the cabin"'s note
      And GTD has looked at the note
      Then "Book the cabin" is Deferred until 2027-01-15
      And its note still says 2027-01-15
      And the out-of-step view shows nothing for "Book the cabin"
      And the out-of-step view lists no replaced edit for "Book the cabin"
      And GTD logged taking in one defer date it had replaced, with no names or values

    Scenario: Workshop comes back twice, and is taken in each time, once, with no back and forth
      Given an agent files "Fix the fence" under "Garden"
      And GTD has looked at the note
      When the Area "Workshop" reappears in "Fix the fence"'s note
      And GTD has looked at the note
      And GTD has looked at the note every minute for five more minutes, changing and writing nothing
      Then "Fix the fence" is filed under "Workshop"
      And GTD took in 1 change from the note
      When an agent files "Fix the fence" under "Garden"
      And GTD has looked at the note
      Then its note says "Areas/Garden.md"
      When the Area "Workshop" reappears in "Fix the fence"'s note
      And GTD has looked at the note
      And GTD has looked at the note every minute for five more minutes, changing and writing nothing
      Then "Fix the fence" is filed under "Workshop"
      And GTD took in 2 changes from the note
      And GTD logged taking in two Areas it had replaced, with no names or values

    Scenario: January 15 back after it has passed wakes Book the cabin now, as any passed date does, and only the log says it was GTD's replaced date
      Given an agent defers "Book the cabin" until 2027-01-22
      And GTD has looked at the note
      When it is 18 January 2027
      Then "Book the cabin" is Deferred until 2027-01-22
      When the defer date 2027-01-15 reappears in "Book the cabin"'s note
      And GTD has looked at the note
      Then "Book the cabin" is Active
      And its note is in the "Active" folder with no defer date
      And the out-of-step view shows nothing for "Book the cabin"
      And the out-of-step view lists no replaced edit for "Book the cabin"
      And GTD logged taking in one defer date it had replaced, with no names or values

  Rule: GTD's own change still wins while the note shows GTD's last confirmed write, or when no look has passed since GTD's change

    Scenario: GTD's filing not yet written: the note still shows Workshop, and Garden wins and is written
      Given Obsidian refuses to save note properties
      And an agent files "Fix the fence" under "Garden"
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Garden"
      And its note still says "Areas/Workshop.md"
      And GTD took nothing in from the note
      When Obsidian saves note properties again
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Garden"
      And its note says "Areas/Garden.md"
      And the out-of-step view shows nothing for "Fix the fence"
      And GTD logged taking in nothing it had replaced

    Scenario: Workshop back while GTD's newer filing has not reached the note: GTD's filing wins before a look, and the note's value after one
      Given an agent files "Fix the fence" under "Garden"
      And GTD has looked at the note
      And Obsidian refuses to save note properties
      When the Area "Workshop" reappears in "Fix the fence"'s note
      And before GTD looks at the note, an agent files "Fix the fence" under "Family"
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Family"
      And GTD took nothing in from the note
      When Obsidian saves note properties again
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Family"
      And its note says "Areas/Family.md"
      And the out-of-step view lists the Areas typed in "Fix the fence"'s note, "Workshop", as replaced today, saying:
        """
        GTD replaced the Areas in the project note, Workshop, because its own change came later. To keep them, put them back in the note or file the project under them in GTD.
        """
      # Second half: a look finds the note unedited after GTD's newer filing, so the note's value that follows is the later change.
      Given Obsidian refuses to save note properties
      And an agent files "Fix the fence" under "Garden"
      And GTD has looked at the note
      When the Area "Workshop" reappears in "Fix the fence"'s note
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Workshop"
      When Obsidian saves note properties again
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Workshop"
      And its note says "Areas/Workshop.md"
      And the out-of-step view shows nothing for "Fix the fence"
      And GTD logged taking in one Area it had replaced, with no names or values

  Rule: A hold an earlier build kept for a value GTD replaced clears when GTD starts, and the note is then taken in

    Scenario: A held Workshop clears at start and is taken in
      Given an agent files "Fix the fence" under "Garden"
      And GTD has looked at the note
      And an earlier build held the Area in "Fix the fence"'s note as one GTD had replaced
      Then the out-of-step view says of "Fix the fence" that its Area is held as one GTD replaced
      When GTD is reloaded
      Then the out-of-step view shows nothing for "Fix the fence"
      And "Fix the fence" is filed under "Garden"
      When GTD has looked at the note
      Then "Fix the fence" is filed under "Workshop"
      And the out-of-step view shows nothing for "Fix the fence"

    Scenario: A held January 15 clears at start and is taken in
      Given an agent defers "Book the cabin" until 2027-01-22
      And GTD has looked at the note
      And an earlier build held the defer date in "Book the cabin"'s note as one GTD had replaced
      Then the out-of-step view says of "Book the cabin" that its defer date is held as one GTD replaced
      When GTD is reloaded
      Then the out-of-step view shows nothing for "Book the cabin"
      When GTD has looked at the note
      Then "Book the cabin" is Deferred until 2027-01-15
      And the out-of-step view shows nothing for "Book the cabin"

  Rule: What still keeps an old copy of a note from changing a Project

    Scenario: A confirmed sync conflict holds the note and nothing is taken from it; once resolved, Workshop in it is taken in
      Given an agent files "Fix the fence" under "Garden"
      And GTD has looked at the note
      When the Area "Workshop" reappears in "Fix the fence"'s note
      And Obsidian has an unresolved sync conflict on "Fix the fence"'s note, with the conflict copy beside it
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Garden"
      And GTD took nothing in from the note
      And the out-of-step view says of "Fix the fence" that it has an unresolved sync conflict
      When the sync conflict on "Fix the fence"'s note is resolved, leaving the note as it is
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Workshop"
      And the out-of-step view shows nothing for "Fix the fence"

    Scenario: An old copy landing where the note was before GTD moved it to Someday is held, and nothing is taken from it
      Given GTD keeps a copy of "Book the cabin"'s note as it is now
      And an agent moves "Book the cabin" to Someday
      And GTD has looked at the note
      When that old copy of the note comes back where it was
      And GTD has looked at the note
      Then "Book the cabin" is Someday
      And GTD took nothing in from either note and changed neither
      And the out-of-step view holds "Book the cabin" because two notes have its ID

    Scenario: An old copy without the date GTD added, landing where the note was before it was deferred, is held, and nothing is taken from it
      Given GTD keeps a copy of "Fix the fence"'s note as it is now
      And an agent defers "Fix the fence" until 2027-02-01
      And GTD has looked at the note
      When that old copy of the note comes back where it was
      And GTD has looked at the note
      Then "Fix the fence" is Deferred until 2027-02-01
      And GTD took nothing in from either note and changed neither
      And the out-of-step view holds "Fix the fence" because two notes have its ID

    Scenario: An old copy under the name GTD renamed the note from is held, and nothing is taken from it
      Given GTD keeps a copy of "Fix the fence"'s note as it is now
      And an agent renames "Fix the fence" to "Mend the fence"
      And GTD has looked at the note
      When that old copy of the note comes back where it was
      And GTD has looked at the note
      Then "Fix the fence" is filed under "Workshop"
      And GTD took nothing in from either note and changed neither
      And the out-of-step view holds "Fix the fence" because two notes have its ID
