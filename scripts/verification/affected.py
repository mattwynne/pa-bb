"""Select verification jobs from a main push or PR merge diff. Candidates run everything."""
import json
import os
import subprocess


def affected(paths):
    jobs = set()
    for path in paths:
        if path.startswith(('.github/workflows/pa-verify.yml', 'scripts/verification/')):
            return all_jobs
        if path.startswith('plugins/toolsmith/'):
            jobs.add('toolsmith')
        # The workshop installs a synthetic Fastmail.
        if path.startswith('plugins/fastmail/'):
            jobs.add('inbox-zero')
        if path.startswith(('plugins/inbox-zero/',
                            'shared/mail-dispatch/', 'scripts/sync-mail-dispatch.mjs')):
            jobs.update(('inbox-zero', 'workshop'))
        if path.startswith(('plugins/gtd/', 'plugins/obsidian/', 'fixtures/gtd-',
                            'shared/owned-helper/', 'scripts/sync-owned-helper.mjs')):
            jobs.add('gtd')
        if path.startswith(('shared/gtd-matching/', 'scripts/sync-gtd-matching.mjs',
                            'shared/connection-ui/', 'scripts/sync-connection-ui.mjs',
                            'plugins/gtd/gtd-matching.ts', 'plugins/inbox-zero/gtd-matching.ts')):
            jobs.update(('gtd', 'inbox-zero', 'workshop'))
    return sorted(jobs)


all_jobs = ['gtd', 'inbox-zero', 'toolsmith', 'workshop']


if __name__ == '__main__':
    base = os.environ.get('BASE_SHA')
    jobs = all_jobs
    if base and base != '0' * 40 and not os.environ['GITHUB_REF'].startswith('refs/heads/verify/'):
        # Count both sides of a rename. Never evaluate filenames as shell or workflow output.
        changes = subprocess.check_output(['git', 'diff', '--no-renames', '--name-only', '-z',
                                           base, os.environ['GITHUB_SHA'], '--'])
        jobs = affected(os.fsdecode(changes).split('\0'))
    print('jobs=' + json.dumps(jobs))
