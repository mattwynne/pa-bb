import unittest

from affected import affected, all_jobs


class AffectedTest(unittest.TestCase):
    def test_direct_and_transitive_changes(self):
        for expected, files in [
            ([], ['README.md', '.github/workflows/docker.yml']),
            (['toolsmith'], ['plugins/toolsmith/delivery.ts']),
            (['gtd'], ['plugins/gtd/test/app.test.tsx', 'plugins/obsidian/package-lock.json',
                       'shared/owned-helper/launch.mjs', 'fixtures/gtd-people-profiles.test.mjs']),
            (['inbox-zero'], ['plugins/fastmail/server.ts', 'plugins/fastmail/test/paste-back.test.mjs',
                              'plugins/fastmail/features/lifecycle.feature', 'plugins/fastmail/package-lock.json']),
            (['inbox-zero', 'workshop'], ['plugins/inbox-zero/deck.ts',
                                          'shared/mail-dispatch/policy.ts', 'scripts/sync-mail-dispatch.mjs']),
            (['gtd', 'inbox-zero', 'workshop'], ['shared/gtd-matching/policy.ts', 'scripts/sync-gtd-matching.mjs',
                                                'plugins/gtd/gtd-matching.ts', 'shared/connection-ui/lib/utils.ts',
                                                'scripts/sync-connection-ui.mjs']),
            (all_jobs, ['scripts/verification/workshop.sh', '.github/workflows/pa-verify.yml']),
        ]:
            for name in files:
                with self.subTest(name=name):
                    self.assertEqual(affected([name]), expected)

    def test_combined_changes(self):
        changed = ['plugins/toolsmith/server.ts', 'plugins/gtd/server.ts', 'plugins/fastmail/server.ts']
        self.assertEqual(affected(changed), ['gtd', 'inbox-zero', 'toolsmith'])
        self.assertEqual(affected(changed + ['plugins/inbox-zero/deck.ts']), all_jobs)
        self.assertEqual(affected(changed + ['scripts/sync-mail-dispatch.mjs']), all_jobs)
