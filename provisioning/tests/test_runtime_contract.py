"""Portable bootstrap and service safety contracts; no real package operations."""
from pathlib import Path
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import yaml
from jinja2 import Environment

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / 'roles/pa_bb_runtime'


class RuntimeContractTests(unittest.TestCase):
    def test_existing_tools_are_never_upgraded_or_overwritten(self):
        tasks = yaml.safe_load((RUNTIME / 'tasks/tool.yml').read_text())
        install = next(t for t in tasks if t['name'] == 'Install only an absent runtime tool')
        self.assertEqual(install['when'], 'not pa_bb_tool_path.stat.exists')
        self.assertIn('creates', install['ansible.builtin.command'])
        refuse = next(t for t in tasks if t['name'] == 'Refuse to overwrite a broken installed runtime')
        guard = Environment().compile_expression(refuse['ansible.builtin.assert']['that'])
        self.assertTrue(guard(pa_bb_tool_path={'stat': {'exists': False}}))
        self.assertTrue(guard(pa_bb_tool_path={'stat': {'exists': True}}, pa_bb_tool_before={'rc': 0}))
        self.assertFalse(guard(pa_bb_tool_path={'stat': {'exists': True}}, pa_bb_tool_before={'rc': 1}))
        self.assertFalse(any('notify' in t for t in tasks))

    def test_ordinary_application_setup_has_no_restart_handler(self):
        source = (RUNTIME / 'tasks/main.yml').read_text()
        self.assertNotIn('notify:', source)
        self.assertNotIn('state: restarted', source)
        self.assertIn('Refuse implicit startup', source)
        self.assertIn('installKind', source)
        self.assertIn('force: false', source)

    def test_stock_service_preserves_native_updates_without_private_defaults(self):
        source = (RUNTIME / 'templates/bb.service.j2').read_text()
        self.assertIn('--in-app-updates', source)
        self.assertIn('{{ pa_bb_user }}', source)
        self.assertIn('{{ pa_bb_home }}', source)
        self.assertNotIn('/home/', source)
        self.assertNotIn('fork', source)

    def test_codex_installs_the_os_sandbox_without_restarts_or_policy_changes(self):
        codex = yaml.safe_load((RUNTIME / 'tasks/codex.yml').read_text())
        self.assertEqual(codex[0]['ansible.builtin.import_tasks'], 'codex-sandbox.yml')
        tasks = yaml.safe_load((RUNTIME / 'tasks/codex-sandbox.yml').read_text())
        install = tasks[0]
        self.assertEqual(install['ansible.builtin.apt'], {
            'name': 'bubblewrap', 'state': 'present', 'policy_rc_d': 101,
        })
        self.assertEqual(install['environment'], {'NEEDRESTART_MODE': 'l'})
        verify = tasks[1]
        self.assertEqual(verify['become_user'], '{{ pa_bb_user }}')
        self.assertEqual(verify['environment']['PATH'], '{{ pa_bb_user_path }}')
        self.assertEqual(verify['ansible.builtin.command']['argv'], ['bwrap', '--version'])
        self.assertFalse(verify['changed_when'])
        self.assertEqual(verify['when'], 'not ansible_check_mode')
        for unwanted in ['notify:', 'systemctl', 'sysctl', 'apparmor', 'state: restarted', 'auth.json']:
            self.assertNotIn(unwanted, str(tasks))

    def test_codex_only_inspects_login_and_never_exposes_its_output(self):
        tasks = yaml.safe_load((RUNTIME / 'tasks/codex.yml').read_text())
        check = next(t for t in tasks if t['name'] == 'Check Codex login without exposing account details')
        self.assertEqual(check['ansible.builtin.command']['argv'][-2:], ['login', 'status'])
        self.assertTrue(check['no_log'])
        fail = Environment().compile_expression(check['failed_when'])
        for rc, text, expected in [(0, 'Signed in', False), (1, 'Not logged in', False), (1, 'PRIVATE FAILURE', True), (127, 'Not found', True)]:
            self.assertEqual(fail(pa_bb_codex_login={'rc': rc, 'stdout': '', 'stderr': text}), expected)
        for task in tasks:
            self.assertNotIn('auth.json', str(task))
            self.assertNotIn('notify', task)
            if 'ansible.builtin.debug' in task:
                self.assertNotIn('.stdout', str(task['ansible.builtin.debug']))
                self.assertNotIn('.stderr', str(task['ansible.builtin.debug']))

    def test_workspace_launchers_keep_pins_and_refuse_partial_installations(self):
        source = (RUNTIME / 'tasks/uv.yml').read_text()
        self.assertIn('workspace_uv_version: "0.13.7"', source)
        self.assertIn('c5221ff41b7892bfc223543883600125f6a47fe845093e0f5bdff4f359196d83', source)
        self.assertIn('workspace_uv_paths.results[0].stat.exists == workspace_uv_paths.results[1].stat.exists', source)
        self.assertIn('unsafe_writes: false', source)
        for unwanted in ['systemctl', 'notify:', 'pip install', 'auth.json', 'refresh_token']:
            self.assertNotIn(unwanted, source)

    def test_dev_mode_uses_native_commands_and_never_enables_plugins(self):
        role = ROOT / 'roles/pa_bb_development'
        self.assertTrue(yaml.safe_load((role / 'defaults/main.yml').read_text())['pa_bb_dev_mode'])
        service = (role / 'templates/plugin.service.j2').read_text()
        self.assertIn('plugin dev', service)
        self.assertIn('PartOf={{ pa_bb_service_name }}.service pa-bb-dev.target', service)
        self.assertIn('User={{ pa_bb_user }}', service)
        tasks = (role / 'tasks/main.yml').read_text()
        self.assertIn("selectattr('enabled')", tasks)
        for unwanted in ['plugin enable', 'plugin disable', 'plugin install', 'pkill', 'killall', 'state: restarted']:
            self.assertNotIn(unwanted, tasks)
        self.assertFalse((role / 'handlers/main.yml').exists())

    @unittest.skipUnless(shutil.which('ansible-playbook'), 'requires ansible-core')
    def test_actual_ansible_cleanup_conditions_keep_desired_watchers(self):
        source = yaml.safe_load((ROOT / 'roles/pa_bb_development/tasks/main.yml').read_text())
        tasks = [t for t in source if 'ansible.builtin.set_fact' in t]
        for task in source:
            if task['name'] not in ['Stop obsolete or disabled plugin watchers', 'Remove obsolete or disabled watcher definitions']:
                continue
            for identity, obsolete in [('kept', False), ('disabled', True), ('retired', True)]:
                condition = task['when'] if obsolete else 'not (' + task['when'] + ')'
                tasks.append({'name': task['name'] + ': ' + identity,
                              'ansible.builtin.assert': {'that': condition},
                              'vars': {'item': {'path': '/etc/systemd/system/pa-bb-dev-' + identity + '.service'}}})
        play = [{'hosts': 'all', 'connection': 'local', 'gather_facts': False,
                 'vars': {'ansible_python_interpreter': sys.executable,
                          'pa_bb_inventory': {'plugins': [{'id': 'kept', 'enabled': True}, {'id': 'disabled', 'enabled': False}]}},
                 'tasks': tasks}]
        with tempfile.TemporaryDirectory(prefix='pa-watcher-condition-') as directory:
            path = Path(directory) / 'play.yml'
            path.write_text(yaml.safe_dump(play))
            result = subprocess.run(['ansible-playbook', '-i', 'localhost,', str(path)],
                                    env=dict(os.environ, ANSIBLE_NOCOLOR='1'), text=True,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
            self.assertEqual(result.returncode, 0, result.stdout)

    def test_bbs_own_launcher_precedes_the_npm_seed_on_every_path(self):
        runtime = yaml.safe_load((RUNTIME / 'defaults/main.yml').read_text())
        self.assertEqual(runtime['pa_bb_data_dir'], '{{ pa_bb_home }}/.bb')
        self.assertEqual(runtime['pa_bb_cli_launcher'], '{{ pa_bb_data_dir }}/bin/bb')
        self.assertTrue(runtime['pa_bb_user_path'].startswith('{{ pa_bb_data_dir }}/bin:{{ pa_bb_prefix }}/bin:'))
        browser = yaml.safe_load((ROOT / 'roles/pa_bb_browser_automation/defaults/main.yml').read_text())
        self.assertTrue(browser['pa_bb_user_path'].startswith(
            '{{ pa_bb_data_dir | default(pa_bb_home ~ "/.bb") }}/bin:{{ pa_bb_prefix | default(pa_bb_home ~ "/.local") }}/bin:'))
        self.assertEqual(browser['pa_bb_cli_argv'], runtime['pa_bb_cli_argv'])
        # The service launcher itself stays the npm seed; only `bb` follows updates.
        self.assertIn('ExecStart={{ pa_bb_prefix }}/bin/bb-app ', (RUNTIME / 'templates/bb.service.j2').read_text())

    def test_launcher_is_selected_after_bb_runs_and_seed_checks_stay_on_the_seed(self):
        browser_cli = ROOT / 'roles/pa_bb_browser_automation/tasks/cli.yml'
        self.assertEqual(browser_cli.read_text(), (RUNTIME / 'tasks/cli.yml').read_text())
        names = [t['name'] for t in yaml.safe_load((RUNTIME / 'tasks/main.yml').read_text())]
        select = names.index('Select the bb command for the version BB is running')
        self.assertLess(names.index('Verify the running installation, not just the launcher'), select)
        self.assertLess(select, names.index('Provision Codex and inspect native voice readiness'))
        source = (RUNTIME / 'tasks/main.yml').read_text()
        self.assertIn("version_argv: \"{{ pa_bb_seed_cli_argv + ['--version'] }}\"", source)
        browser = yaml.safe_load((ROOT / 'roles/pa_bb_browser_automation/tasks/main.yml').read_text())
        block = [t.get('name') for t in browser[1]['block']]
        self.assertLess(block.index('Select the bb command for the version BB is running'),
                        block.index('Read installed plugin state without exposing configuration'))

    @unittest.skipUnless(shutil.which('ansible-playbook'), 'requires ansible-core')
    def test_actual_ansible_uses_only_bbs_marked_launcher(self):
        marker = '# Written by bb: runs the bb command of the bb installed on this computer.\n'
        cases = {'absent': None, 'marked': (marker, 0o755), 'unmarked': ('# other\n', 0o755),
                 'not-executable': (marker, 0o644)}
        for role in ['pa_bb_runtime', 'pa_bb_browser_automation']:
            for case, launcher in cases.items():
                with self.subTest(role=role, case=case), tempfile.TemporaryDirectory(prefix='pa-bb-cli-') as home:
                    path = Path(home) / '.bb/bin/bb'
                    if launcher:
                        path.parent.mkdir(parents=True)
                        path.write_text('#!/bin/sh\n' + launcher[0] + 'exec true\n')
                        path.chmod(launcher[1])
                    expected = [str(path)] if case == 'marked' else ['/usr/bin/node', home + '/.local/lib/node_modules/bb-app/host-daemon/dist/bb']
                    play = [{'hosts': 'all', 'connection': 'local', 'gather_facts': False,
                             'vars': {'ansible_python_interpreter': sys.executable, 'pa_bb_home': home},
                             'tasks': [
                                 {'ansible.builtin.include_role': {'name': role, 'tasks_from': 'cli.yml', 'public': True}},
                                 {'ansible.builtin.assert': {'that': [
                                     'pa_bb_cli_argv == ' + repr(expected),
                                     "pa_bb_user_path.split(':')[:2] == " + repr([home + '/.bb/bin', home + '/.local/bin']),
                                 ]}}]}]
                    playbook = Path(home) / 'play.yml'
                    playbook.write_text(yaml.safe_dump(play))
                    result = subprocess.run(['ansible-playbook', '-i', 'localhost,', str(playbook)],
                                            env=dict(os.environ, ANSIBLE_NOCOLOR='1', ANSIBLE_ROLES_PATH=str(ROOT / 'roles')),
                                            text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
                    self.assertEqual(result.returncode, 0, result.stdout)

    def test_read_only_manifest_script_never_fetches_or_mutates_git(self):
        source = (ROOT / 'roles/pa_bb_plugins/files/manifest.py').read_text()
        for command in ["'fetch'", "'pull'", "'reset'", "'checkout'", "'switch'", "'stash'", "'merge'"]:
            self.assertNotIn(command, source)
        self.assertIn("'ls-tree'", source)
        self.assertIn("'show'", source)
