Feature: Git backups for local folders
  A backup records recoverable versions of a folder in a private Git destination.

  Rule: The source selection and destination must be reviewed before enabling backup

    @first-snapshot
    Scenario: An approved first snapshot of a local folder
      Given a local folder containing "Welcome.md" and an excluded file "scratch.tmp"
      And a private Git destination with an empty backup branch
      When I review the proposed backup
      Then the proposal identifies the destination branch and includes only "Welcome.md"
      And the destination has no backup commits
      When I enable the reviewed backup
      Then the destination contains a snapshot with only "Welcome.md"
      And the source folder is unchanged

    @vault-source
    Scenario: A connected vault is selected by identity
      Given a connected Obsidian vault named "Research" with a local copy
      When I back up the connected vault
      Then its local files are captured for the selected destination
      When that vault becomes unavailable
      Then the backup reports that its source is unavailable
      And the previous backup remains available

  Rule: A burst of edits produces one snapshot when the folder settles

    @quiet-window
    Scenario: Nearby edits are captured together
      Given an enabled backup with a successful snapshot
      When an included file changes and another is deleted 40 seconds later
      Then no new snapshot is taken during the next 59 seconds
      When the folder has been quiet for 60 seconds
      Then one new snapshot records both changes

    @reconcile
    Scenario: Continuous edits and missed notifications are still captured
      Given an enabled backup with a successful snapshot
      When included files keep changing with less than 60 seconds between changes
      Then a new snapshot is taken after 10 minutes
      When a file changes without a notification
      Then the next periodic scan captures the change
      When another edit occurs while the backup service is stopped
      Then it is captured after the service restarts
      And a later scan of the same files creates no additional commit

  Rule: A remote outage delays delivery while local snapshots remain recoverable

    @push-retry
    Scenario: Delivery catches up when the destination returns
      Given an enabled backup whose remote is temporarily unavailable
      When a changed folder is captured
      Then the new snapshot is available locally and delivery is pending
      When the destination becomes available again
      Then the snapshot is delivered without requiring another source edit

  Rule: Remote history is reconciled in the backup checkout

    @remote-reconcile
    Scenario: Independent remote and source edits both survive
      Given the remote contains an edit absent from the source folder
      And the backup has an unpublished commit for a different file
      When the source changes another file and the backup runs
      Then the delivered history contains all three edits
      And the source folder is unchanged by reconciliation

    @remote-conflict
    Scenario: Overlapping edits are held for review
      Given the remote and the source have changed the same note incompatibly
      When the backup runs
      Then both versions remain recoverable
      And delivery reports a conflict that needs review
      And the source folder is unchanged by reconciliation
