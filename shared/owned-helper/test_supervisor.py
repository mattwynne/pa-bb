"""Run on the deployment host as an unprivileged user, with no plugin data."""
import importlib.util
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from unittest.mock import patch

SOURCE = Path(__file__).with_name("supervisor.py")
spec = importlib.util.spec_from_file_location("owned_helper", SOURCE)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

# A separate owner keeps the only write end and forwards controller protocol.
OWNER = """
import os, subprocess, sys
child = subprocess.Popen([sys.executable, "-I", "-c", sys.argv[1], *sys.argv[2:4],
                          str(os.getpid()), *sys.argv[4:]], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE)
print(child.pid, flush=True)
for line in child.stdout:
    print(line.decode().strip(), flush=True)
child.wait()
"""

# Use a double fork to escape ancestry/session-based cleanup. The detached
# grandchild ignores TERM to exercise the bounded escalation path.
WORKLOAD = """
import os, signal, sys, time
if os.fork() == 0:
    os.setsid()
    if os.fork() != 0:
        os._exit(0)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    with open(sys.argv[1], 'w') as proof:
        print('descendant ready', file=proof)
    while True:
        time.sleep(1)
while True:
    time.sleep(1)
"""


def line(pipe, timeout=15):
    if not select.select([pipe], [], [], timeout)[0]:
        raise AssertionError("supervisor protocol timed out")
    return pipe.readline().decode().strip()


def wait_until(check, timeout=12):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if check():
            return
        time.sleep(0.025)
    raise AssertionError("condition timed out")


@unittest.skipUnless(sys.platform == "linux" and os.getuid() != 0, "requires unprivileged Linux")
class Supervision(unittest.TestCase):
    def setUp(self):
        self.root = self.enterContext(tempfile.TemporaryDirectory(prefix="owned-helper-test-"))
        self.source = SOURCE.read_text()

    def owner(self, install, fault="", workload=WORKLOAD):
        slot = Path(self.root, install)
        proof = Path(self.root, install + "-synthetic-private")
        code = self.source.split('if __name__ == "__main__":')[0] + fault + '\n' + self.source[self.source.index('if __name__ == "__main__":'):]
        process = subprocess.Popen([sys.executable, "-c", OWNER, code, str(slot), "obsidian",
                                    sys.executable, "-c", workload, str(proof)],
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
        self.addCleanup(process.stdout.close)
        self.addCleanup(self.stop, process)
        controller = int(line(process.stdout))
        return process, controller, slot / "owner.json", proof

    @staticmethod
    def stop(process):
        if process.poll() is None:
            process.kill()
        process.wait(timeout=12)

    def active(self, owner):
        process, _, record, proof = owner
        self.assertEqual(line(process.stdout), "ready")
        wait_until(proof.exists)
        wire = record.read_text()
        self.assertNotIn("synthetic-private", wire)
        self.assertEqual(record.stat().st_mode & 0o777, 0o600)
        self.assertEqual(record.parent.stat().st_mode & 0o777, 0o700)
        pid = json.loads(wire)["target"][0]
        fd = os.pidfd_open(pid)
        self.addCleanup(os.close, fd)
        return fd, pid

    def test_crash_recovery_and_isolation_with_two_installs(self):
        external = subprocess.Popen(["/bin/sleep", "60"], start_new_session=True)
        self.addCleanup(self.stop, external)
        independent = self.owner("second")
        other_fd, _ = self.active(independent)
        first = self.owner("first")
        first_fd, _ = self.active(first)
        # Kill the coordinator and the original owner. The namespace remains
        # verifiable while its detached descendant ignores TERM.
        with os.fdopen(os.pidfd_open(first[1]), "rb", buffering=0) as controller:
            signal.pidfd_send_signal(controller.fileno(), signal.SIGKILL)
            self.assertTrue(helper.visible(controller.fileno(), 2))
        self.stop(first[0])
        self.assertTrue(first[2].exists())
        replacement = self.owner("first")
        replacement_fd, _ = self.active(replacement)
        self.assertTrue(helper.visible(first_fd))
        self.assertFalse(helper.visible(other_fd))
        self.assertIsNone(external.poll())
        self.stop(replacement[0])
        self.assertTrue(helper.visible(replacement_fd, 7))
        wait_until(lambda: not replacement[2].exists())
        self.assertFalse(helper.visible(other_fd))

    def test_handshake_interruption_never_starts_worker(self):
        interrupted = self.owner("before-commit", """
publish = save_record
def save_record(directory, record):
    publish(directory, record)
    os.kill(os.getpid(), signal.SIGKILL)
""")
        self.assertEqual(line(interrupted[0].stdout), "")
        self.assertFalse(interrupted[3].exists())
        self.assertTrue(interrupted[2].exists())
        self.stop(interrupted[0])
        replacement = self.owner("before-commit")
        fd, _ = self.active(replacement)
        self.stop(replacement[0])
        self.assertTrue(helper.visible(fd, 7))

    def test_live_owner_and_corrupt_or_unverifiable_record(self):
        first = self.owner("shared")
        fd, _ = self.active(first)
        competing = self.owner("shared", "GRACE = 0.4\nFORCE = 0.4")
        self.assertEqual(line(competing[0].stdout), "owner_active")
        self.assertFalse(helper.visible(fd))
        with os.fdopen(os.pidfd_open(first[1]), "rb", buffering=0) as controller:
            signal.pidfd_send_signal(controller.fileno(), signal.SIGKILL)
            self.assertTrue(helper.visible(controller.fileno(), 2))
        original = json.loads(first[2].read_text())
        for field, value in [
            ("scope", "another-install"), ("version", 0), ("boot", str(uuid.uuid4())),
            ("target", [*original["target"][:1], original["target"][1] + 1, *original["target"][2:]]),
            ("owner", [original["owner"][0], original["owner"][1] + 1]),
            ("observer", original["observer"] + 1),
        ]:
            payload = json.dumps({**original, field: value})
            first[2].write_text(payload)
            candidate = self.owner("shared")
            self.assertEqual(line(candidate[0].stdout), "identity_unverified")
            self.assertEqual(first[2].read_text(), payload)
            self.assertFalse(helper.visible(fd))
        first[2].write_text("synthetic-private corrupt input")
        candidate = self.owner("shared")
        self.assertEqual(line(candidate[0].stdout), "identity_unverified")
        self.assertFalse(helper.visible(fd))
        first[2].write_text(json.dumps(original))
        self.stop(first[0])
        self.assertTrue(helper.visible(fd, 7))

    def test_unsupported_probe_leaves_existing_record_and_tree(self):
        active = self.owner("probe")
        fd, _ = self.active(active)
        with os.fdopen(os.pidfd_open(active[1]), "rb", buffering=0) as controller:
            signal.pidfd_send_signal(controller.fileno(), signal.SIGKILL)
            self.assertTrue(helper.visible(controller.fileno(), 2))
        fault = "def prepare(*args): raise Unavailable('unsupported')"
        record = active[2].read_bytes()
        blocked = self.owner("probe", fault)
        self.assertEqual(line(blocked[0].stdout), "identity_unverified")
        self.assertEqual(active[2].read_bytes(), record)
        self.assertFalse(helper.visible(fd))
        unsupported = self.owner("unsupported", fault)
        self.assertEqual(line(unsupported[0].stdout), "unsupported")
        self.assertFalse(unsupported[2].exists())
        self.assertFalse(unsupported[3].exists())
        self.stop(active[0])
        self.assertTrue(helper.visible(fd, 7))

    def test_stop_deadline_retains_record(self):
        record = {"boot": "boot", "observer": 42, "target": [214, 20, 41, 5],
                  "owner": [216, 24], "scope": "scope", "launch": "launch"}
        with (patch.object(helper, "verified_pidfd", return_value=os.open("/dev/null", os.O_RDONLY)),
              patch.object(helper, "identity", side_effect=FileNotFoundError),
              patch.object(helper, "visible", return_value=False) as waits,
              patch.object(helper, "signal_target") as sent,
              patch.object(helper, "retire") as retire):
            with self.assertRaisesRegex(helper.Unavailable, "stop_unconfirmed"):
                helper.reconcile(37, record, "boot", 42, time.monotonic() + 10)
        self.assertEqual([call.args[1] for call in sent.call_args_list], [signal.SIGTERM, signal.SIGKILL])
        self.assertTrue(all(0 <= call.args[1] <= 5.01 for call in waits.call_args_list))
        retire.assert_not_called()

    def test_signal_time_identity_change_uses_only_the_original_descriptor(self):
        # Model numeric PID recycling exactly at signal dispatch. The fd
        # remains attached to the original task even after the number is reused.
        tasks = {214: "original"}
        descriptors = {91: tasks[214]}
        sent = []

        def at_signal(fd, sig):
            tasks[214] = "unrelated replacement"
            sent.append((descriptors[fd], sig))
            raise ProcessLookupError()

        record = {"boot": "boot", "observer": 42, "target": [214, 20, 41, 5],
                  "owner": [216, 24], "scope": "scope", "launch": "launch"}
        fd = os.open("/dev/null", os.O_RDONLY)
        descriptors[fd] = descriptors.pop(91)
        with (patch.object(helper, "verified_pidfd", return_value=fd),
              patch.object(helper, "identity", side_effect=FileNotFoundError),
              patch.object(helper, "retire") as retire,
              patch.object(signal, "pidfd_send_signal", at_signal),
              patch.object(os, "kill") as numeric):
            helper.reconcile(37, record, "boot", 42, time.monotonic() + 10)
        retire.assert_called_once_with(37)
        numeric.assert_not_called()
        self.assertEqual(sent, [("original", signal.SIGTERM)])
        self.assertEqual(tasks[214], "unrelated replacement")


if __name__ == "__main__":
    unittest.main()
