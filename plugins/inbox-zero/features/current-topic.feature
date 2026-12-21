Feature: Inbox Zero keeps an opened Topic current

  The owner reviews Topics on the Review board. After a Plan is prepared,
  the Topic's emails can still change in Fastmail: the owner on another
  device, a Fastmail rule or another agent can move or relabel them, and
  new replies can arrive. Inbox Zero checks a Topic when it is opened, so
  the owner never approves a Plan for email that has changed.

  Background:
    Given the venue email from Dana is Ready to review in Screener

  Rule: Opening a Ready Topic checks its emails against Fastmail

    Scenario: The venue email has not changed
      When the owner opens the venue Topic
      Then the venue Plan is shown without a notice

    Scenario: The owner read the venue email on another device
      Given the venue email has been marked read in Fastmail
      When the owner opens the venue Topic
      Then the venue Plan is shown without a notice

    Scenario: The caterer Topic is next in Now
      Given the caterer email is next in Now
      And the caterer email has been moved from Screener to Events
      When the owner opens the venue Topic
      Then the caterer Topic is Done
      And the board records that the caterer email had already moved
      And the caterer Topic is no longer waiting in Now

    Scenario: The venue Plan was already approved
      Given the owner has approved the venue Plan
      And the venue email has been moved from Screener to Events
      When the owner opens the venue Topic
      Then the venue Topic is still Applying

    Scenario: Fastmail can't be reached
      Given Fastmail can't be reached
      When the owner opens the venue Topic
      Then the venue Plan is shown with a note that it couldn't be checked

  Rule: A Topic whose emails have all left the Mailbox is Done

    Scenario: The venue email was filed in Events
      Given the venue email has been moved from Screener to Events
      When the owner opens the venue Topic
      Then the venue Topic is Done
      And the venue email is not archived

    Scenario: The venue Plan had a step to link the Events Area
      Given the venue Plan says "Link this review to the Events Area"
      And the venue email has been moved from Screener to Events
      When the owner opens the venue Topic
      Then the venue Topic is Done
      And the venue review is not linked to the Events Area

    Scenario: The caterer's email in the same Topic is still in Screener
      Given the venue Topic also covers the caterer's conversation
      And the venue email has been moved from Screener to Events
      When the owner opens the venue Topic
      Then the venue Topic is prepared again

  Rule: A Topic whose email changed, or whose conversation has a new message, is prepared again

    Scenario: A Fastmail rule labelled the venue email Events
      Given a Fastmail rule has added the Events label to the venue email
      When the owner opens the venue Topic
      Then the venue Topic is prepared again

    Scenario: Dana's follow-up was filed in Events
      Given Dana has replied to the venue email
      And a Fastmail rule has filed the reply in Events
      When the owner opens the venue Topic
      Then the venue Topic is prepared again

    Scenario: The owner replied to Dana
      Given the owner has replied to Dana from the owner's Fastmail account
      When the owner opens the venue Topic
      Then the venue Plan is shown without a notice

  Rule: A Topic is prepared again automatically for changed emails at most 3 times

    Scenario: A Fastmail rule keeps relabelling the venue email
      Given the venue Topic has been prepared again for changed emails 3 times
      And a Fastmail rule has added the Archive label to the venue email
      When the owner opens the venue Topic
      Then the venue Topic needs the owner
      And the owner is told the venue email keeps changing

    Scenario: Dana's next reply still updates the Plan
      Given the venue Topic has been prepared again for changed emails 3 times
      When Dana's next reply to the venue email arrives in Screener
      Then the venue Topic is prepared again

  Rule: The owner never acts on a Topic that has changed

    Scenario: The venue email moved while the owner had the Topic open
      Given the venue email has been moved from Screener to Events
      When the owner opens the venue Topic
      Then the venue Topic stays open with the notice "Already moved out of Screener"
      And the venue Plan can no longer be approved

    Scenario: The owner reads the venue email after a Fastmail rule labelled it
      Given a Fastmail rule has added the Events label to the venue email
      When the owner reads the venue email
      Then the owner is told the email changed and the Plan is being updated
      And the owner is not offered another attempt to read it

    Scenario: Fastmail briefly can't be reached while the owner reads the venue email
      Given Fastmail briefly can't be reached
      When the owner reads the venue email
      Then the owner can try reading the venue email again

  Rule: An authorized agent sees the same outcome as the owner

    Scenario: An agent reads the board after the venue email moved
      Given the venue email has been moved from Screener to Events
      When an authorized agent reads the venue Topic
      Then the agent sees the venue Topic is Done

    Scenario: An agent reads the venue email after a Fastmail rule labelled it
      Given a Fastmail rule has added the Events label to the venue email
      When an authorized agent reads the venue email
      Then the agent is told the email changed and the Plan is being updated

  Rule: An approved Plan preserves the exact Fastmail membership

    Scenario: A verified GTD filing is followed by an unattributed label addition
      Given the venue Plan says "File the correspondence on the venue Project"
      And the owner has approved the venue Plan
      When GTD confirms the filing and the Events label appears without an attribution receipt
      Then the venue email keeps its Screener membership and Events label
      And the venue Plan still has the original approved removal
