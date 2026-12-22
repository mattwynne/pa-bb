import unittest

from affected import affected, all_jobs


class AffectedTest(unittest.TestCase):
    def test_direct_and_transitive_changes(self):
        for expected, files in [
            ([], ['README.md', '.github/workflows/docker.yml']),
            (['toolsmith'], ['plugins/toolsmith/delivery.ts']),
            (['gtd'], ['plugins/gtd/test/app.test.tsx', 'plugins/obsidian/package-lock.json',
                       'shared/owned-helper/launch.mjs', 'fixtures/gtd-people-profiles.test.mjs']),
            (['inbox-zero', 'workshop'], ['plugins/inbox-zero/deck.ts', 'plugins/fastmail/server.ts',
                                          'scripts/sync-mail-dispatch.mjs']),
            (['gtd', 'inbox-zero', 'workshop'], ['shared/gtd-matching/policy.ts', 'scripts/sync-gtd-matching.mjs',
                                                'plugins/gtd/gtd-matching.ts', 'shared/connection-ui/lib/utils.ts']),
            (all_jobs, ['scripts/verification/workshop.sh', '.github/workflows/pa-verify.yml']),
        ]:
            for name in files:
                with self.subTest(name=name):
                    self.assertEqual(affected([name]), expected)

    def test_combined_changes(self):
        self.assertEqual(affected(['plugins/toolsmith/server.ts', 'plugins/gtd/server.ts',
                                   'plugins/fastmail/server.ts']), all_jobs)
