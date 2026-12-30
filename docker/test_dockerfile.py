"""Keep inline Docker pins aligned with provisioning, without requiring Ansible."""
from pathlib import Path
import os
import json
import re
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = (ROOT / 'Dockerfile').read_text()
ROLES = ROOT / 'provisioning/roles'


def scalar(text, key):
    # The compared manifest fields are simple one-line YAML scalars.
    match = re.search(r'^\s*' + re.escape(key) + r':\s*([^\n]+)$', text, re.MULTILINE)
    if not match:
        raise AssertionError(f'Missing provisioning scalar: {key}')
    return match[1].strip().strip('\'"')


class DockerfileTests(unittest.TestCase):
    def test_debian_base_packages_receive_security_updates(self):
        self.assertRegex(DOCKERFILE.replace('\\\n', ''),
                         r'apt-get update;\s+apt-get upgrade -y;\s+apt-get install ')

    def test_application_pins_match_ansible(self):
        args = dict(re.findall(r'^ARG (\w+)=(\S+)$', DOCKERFILE, re.MULTILINE))
        runtime = (ROLES / 'pa_bb_runtime/defaults/main.yml').read_text()
        for tool in ['bb', 'pi', 'codex', 'claude']:
            with self.subTest(tool=tool):
                self.assertEqual(args[f'{tool.upper()}_VERSION'], scalar(runtime, f'pa_bb_{tool}_seed'))
        uv = (ROLES / 'pa_bb_runtime/tasks/uv.yml').read_text()
        self.assertEqual(args['UV_VERSION'], scalar(uv, 'workspace_uv_version'))
        self.assertEqual(args['UV_SHA256'], scalar(uv, 'workspace_uv_sha256'))
        manifest = (ROLES / 'pa_bb_host_dependencies/vars/main.yml').read_text()
        rclone = manifest.split('  rclone:\n', 1)[1]
        self.assertEqual(args['RCLONE_VERSION'], scalar(rclone, 'version'))
        self.assertEqual(args['RCLONE_ARCHIVE_SHA256'], scalar(rclone, 'archive_sha256'))
        self.assertEqual(args['RCLONE_BINARY_SHA256'], scalar(rclone, 'binary_sha256'))
        self.assertEqual(args['CHROME_KEY_SHA256'], scalar(manifest, 'key_sha256'))
        self.assertEqual(args['RIPGREP_VERSION'], scalar(manifest.split('  ripgrep:\n', 1)[1], 'version'))
        for key in ['RIPGREP_ARCHIVE_SHA256', 'RIPGREP_BINARY_SHA256']:
            self.assertRegex(args[key], r'^[0-9a-f]{64}$')
        for name in args:
            with self.subTest(argument=name):
                self.assertRegex(DOCKERFILE, r'\$(?:' + name + r'\b|\{' + name + r'\})')

    def test_shared_runtime_apt_packages_are_present_in_docker(self):
        unfolded = DOCKERFILE.replace('\\\n', '')
        installs = re.findall(r'apt-get install -y --no-install-recommends\s+([^;]+);', unfolded)
        docker_packages = {name for command in installs for name in command.split()}
        for path in sorted((ROLES / 'pa_bb_runtime/tasks').glob('*.yml')):
            source = path.read_text()
            declarations = re.findall(r'^([ ]*)ansible\.builtin\.apt:\n\1  name: ([^\n]+)$', source, re.MULTILINE)
            self.assertEqual(len(declarations), source.count('ansible.builtin.apt:'),
                             f'Handle the APT declaration explicitly: {path.name}')
            for _, value in declarations:
                for package in value.strip('[]').split(','):
                    package = package.strip()
                    self.assertRegex(package, r'^[a-z0-9][a-z0-9.+:-]*$')
                    if package == 'nodejs':
                        # Docker provides Node through its base image, not APT.
                        self.assertIn('FROM node:24-bookworm-slim\n', DOCKERFILE)
                    else:
                        self.assertIn(package, docker_packages, f'Ansible prerequisite in {path.name}')

    def test_xero_ocr_packages_are_in_docker_and_ansible(self):
        ocr_packages = {'poppler-utils', 'tesseract-ocr', 'tesseract-ocr-eng'}
        manifest = (ROLES / 'pa_bb_host_dependencies/vars/main.yml').read_text()
        host_packages = set(re.findall(r'^    - ([a-z0-9.+-]+)$', manifest, re.MULTILINE))
        unfolded = DOCKERFILE.replace('\\\n', '')
        installs = re.findall(r'apt-get install -y --no-install-recommends\s+([^;]+);', unfolded)
        docker_packages = {name for command in installs for name in command.split()}
        self.assertEqual(ocr_packages - host_packages, set(), 'Ansible OCR packages')
        self.assertEqual(ocr_packages - docker_packages, set(), 'Docker OCR packages')

    def test_codex_sandbox_prerequisite_matches_ansible_and_runs_as_bb(self):
        sandbox = (ROLES / 'pa_bb_runtime/tasks/codex-sandbox.yml').read_text()
        # This task deliberately uses a simple scalar package name, not a YAML
        # expression. Keep this check dependency-free like the other pin checks.
        package = re.search(r'ansible\.builtin\.apt:\n    name: (\S+)\n', sandbox)
        self.assertIsNotNone(package, 'Handle the Ansible package declaration explicitly')
        self.assertEqual(package[1], 'bubblewrap')
        unfolded = DOCKERFILE.replace('\\\n', '')
        installs = re.findall(r'apt-get install -y --no-install-recommends\s+([^;]+);', unfolded)
        self.assertIn(package[1], {name for command in installs for name in command.split()})
        user_build = DOCKERFILE.split('USER bb\n', 1)[1]
        self.assertIn('bwrap --version;', user_build)

    def test_host_pin_meets_included_plugins_runtime_requirements(self):
        host = tuple(map(int, re.search(r'^ARG BB_VERSION=(\S+)$', DOCKERFILE, re.MULTILINE)[1].split('.')))
        # The former 0.50.1 seed met the manifests' declared minima but lacked
        # experimental_useThread. Inbox Zero's stock verification uses 0.52.0.
        self.assertGreaterEqual(host, (0, 52, 0), 'Use the verified BB seed for Inbox Zero registration')
        for manifest in (ROOT / 'plugins').glob('*/package.json'):
            package = json.loads(manifest.read_text())
            if not isinstance(package.get('bb'), dict):
                continue
            with self.subTest(plugin=manifest.parent.name):
                required = package.get('engines', {}).get('bb', '')
                minimum = re.fullmatch(r'>=(\d+)\.(\d+)(?:\.(\d+))?', required)
                self.assertIsNotNone(minimum, 'Handle the declared BB range explicitly: ' + required)
                self.assertGreaterEqual(host, tuple(int(part or 0) for part in minimum.groups()))

    def test_every_included_plugin_has_a_matching_npm_ci_lock(self):
        for manifest in (ROOT / 'plugins').glob('*/package.json'):
            with self.subTest(plugin=manifest.parent.name):
                package = json.loads(manifest.read_text())
                lock_path = manifest.with_name('package-lock.json')
                self.assertTrue(lock_path.is_file(), 'Docker runs npm ci for every plugin')
                lock = json.loads(lock_path.read_text())
                self.assertGreaterEqual(lock['lockfileVersion'], 1)
                root = lock['packages']['']
                for field in ('name', 'version', 'dependencies', 'devDependencies'):
                    self.assertEqual(root.get(field), package.get(field), field)

    def test_msgvault_release_integrity_license_and_supported_line(self):
        args = dict(re.findall(r'^ARG (\w+)=(\S+)$', DOCKERFILE, re.MULTILINE))
        self.assertRegex(args['MSGVAULT_VERSION'], r'^0\.28\.\d+$')
        for key in ['MSGVAULT_ARCHIVE_SHA256', 'MSGVAULT_BINARY_SHA256', 'MSGVAULT_LICENSE_SHA256']:
            self.assertRegex(args[key], r'^[0-9a-f]{64}$')
        self.assertIn('msgvault_${MSGVAULT_VERSION}_linux_amd64.tar.gz', DOCKERFILE)
        self.assertIn('"$MSGVAULT_ARCHIVE_SHA256  /tmp/msgvault.tar.gz" | sha256sum -c -', DOCKERFILE)
        self.assertIn('"$MSGVAULT_BINARY_SHA256  /tmp/msgvault" | sha256sum -c -', DOCKERFILE)
        self.assertIn('/usr/local/bin/msgvault;', DOCKERFILE)
        self.assertIn('"$MSGVAULT_LICENSE_SHA256  /tmp/msgvault-LICENSE" | sha256sum -c -', DOCKERFILE)
        self.assertIn('/usr/local/share/licenses/msgvault/LICENSE', DOCKERFILE)

    def test_run_commands_have_valid_shell_syntax(self):
        unfolded = DOCKERFILE.replace('\\\n', '')
        for line in unfolded.splitlines():
            if line.startswith('RUN '):
                with self.subTest(command=line[:80]):
                    result = subprocess.run(['/bin/sh', '-n'], input=line[4:],
                                            text=True, capture_output=True)
                    self.assertEqual(result.returncode, 0, result.stderr)

    def test_rclone_check_does_not_inherit_its_boolean_version_flag(self):
        # Docker exposes ARG values to RUN. rclone treats RCLONE_VERSION as a
        # boolean --version flag, not the release number used for the download.
        check = next(line.strip() for line in DOCKERFILE.splitlines()
                     if 'rclone version;' in line)
        with tempfile.TemporaryDirectory() as tmp:
            tools = Path(tmp)
            for name, body in [('rclone', 'test -z "${RCLONE_VERSION+x}"\n'),
                               ('uv', 'exit 0\n'), ('uvx', 'exit 0\n')]:
                path = tools / name
                path.write_text('#!/bin/sh\n' + body)
                path.chmod(0o755)
            result = subprocess.run(['/bin/sh', '-ec', check], capture_output=True,
                                    text=True, env={**os.environ, 'RCLONE_VERSION': '1.75.2',
                                                   'PATH': str(tools) + ':' + os.environ['PATH']})
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_ripgrep_uses_verified_upstream_binary_not_bookworm_package(self):
        unfolded = DOCKERFILE.replace('\\\n', '')
        installs = re.findall(r'apt-get install -y --no-install-recommends\s+([^;]+);', unfolded)
        self.assertTrue(installs)
        self.assertTrue(all('ripgrep' not in command.split() for command in installs))
        self.assertIn('ripgrep-${RIPGREP_VERSION}-x86_64-unknown-linux-musl.tar.gz', DOCKERFILE)
        self.assertIn('"$RIPGREP_ARCHIVE_SHA256  /tmp/ripgrep.tar.gz" | sha256sum -c -', DOCKERFILE)
        self.assertIn('"$RIPGREP_BINARY_SHA256  /tmp/ripgrep-${RIPGREP_VERSION}-x86_64-unknown-linux-musl/rg" | sha256sum -c -', DOCKERFILE)
        self.assertIn('/usr/local/bin/rg;', DOCKERFILE)
        self.assertIn('/usr/local/share/licenses/ripgrep/LICENSE-MIT', DOCKERFILE)

    def test_image_omits_experimental_hermes_runtime(self):
        self.assertNotIn('hermes', DOCKERFILE.lower())
        self.assertRegex(DOCKERFILE, r'ARG NPM_VERSION=\d+\.\d+\.\d+\n')
        self.assertIn('npm install -g "npm@$NPM_VERSION"', DOCKERFILE)

    def test_image_path_puts_bbs_own_launcher_first_like_ansible(self):
        # BB's updater leaves the npm seed CLI behind; its own launcher in the data
        # directory follows the running version, so it must win over ~/.local/bin.
        path = re.search(r'^\s+PATH=(\S+)$', DOCKERFILE, re.MULTILINE)[1]
        self.assertEqual(path.split(':')[:2], ['/home/bb/.bb/bin', '/home/bb/.local/bin'])
        for role in ['pa_bb_runtime', 'pa_bb_browser_automation']:
            with self.subTest(role=role):
                template = scalar((ROLES / role / 'defaults/main.yml').read_text(), 'pa_bb_user_path')
                rendered = re.sub(r'\{\{ pa_bb_data_dir[^}]*\}\}', '/home/bb/.bb', template)
                rendered = re.sub(r'\{\{ pa_bb_prefix[^}]*\}\}', '/home/bb/.local', rendered)
                self.assertNotIn('{{', rendered)
                self.assertEqual(rendered, path)
        self.assertIn('mkdir -p .local/bin .bb ', DOCKERFILE)

    def test_node_base_without_ansible(self):
        self.assertIn('FROM node:24-bookworm-slim\n', DOCKERFILE)
        self.assertNotIn('ansible-playbook', DOCKERFILE)
        self.assertNotIn('ansible-core', DOCKERFILE)
        self.assertFalse((ROOT / 'docker/build.yml').exists())
        self.assertIn('USER bb\n', DOCKERFILE)
        self.assertIn('VOLUME ["/home/bb"]', DOCKERFILE)
        self.assertIn('npm ci --include=dev', DOCKERFILE)


if __name__ == '__main__':
    unittest.main()
