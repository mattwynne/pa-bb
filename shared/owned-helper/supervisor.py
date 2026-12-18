"""Linux PID namespace and install-local ownership for one plugin helper."""
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import select
import signal
import stat
import subprocess
import sys
import time
import uuid

GRACE = 5
FORCE = 5
SETUP = 3
RECORD = "owner.json"
LIBC = ctypes.CDLL(None, use_errno=True)


class Unavailable(Exception):
    pass


def report(outcome):
    try:
        print(outcome, flush=True)
    except BrokenPipeError:
        pass


def syscall(result):
    if result == -1:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def write_map(name, identifier):
    with open("/proc/self/" + name, "w", encoding="ascii") as target:
        target.write(f"{identifier} {identifier} 1\n" if name != "setgroups" else "deny\n")


def visible(fd, timeout=0):
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    return bool(poll.poll(round(max(0, timeout) * 1000)))


def read_small(path):
    with open(path, "rb") as source:
        return source.read(4096).decode("ascii").strip()


def identity(pid):
    # comm may contain spaces and closing parentheses. It is never logged.
    tail = read_small(f"/proc/{pid}/stat").rsplit(")", 1)[1].split()
    return int(tail[19]), tail[0]


def namespace(pid):
    return os.stat(f"/proc/{pid}/ns/pid").st_ino


def init(command, gate, ready, marker):
    if os.getpid() != 1:
        raise Unavailable("identity_unverified")
    # /proc must use the helper's PID numbering, without changing the host mount.
    syscall(LIBC.mount(None, b"/", None, (1 << 18) | (1 << 14), None))  # MS_PRIVATE | MS_REC
    syscall(LIBC.mount(b"proc", b"/proc", b"proc", 14, None))  # NOSUID | NODEV | NOEXEC
    syscall(LIBC.prctl(4, 1, 0, 0, 0))  # PR_SET_DUMPABLE for host namespace verification
    stopping = False

    def stop(*_):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    # The marker binds the live init to this launch, install and original owner.
    # Popen closes it in the workload.
    marker_fd = os.memfd_create(marker)
    os.write(ready, str(marker_fd).encode("ascii"))
    poll = select.poll()
    poll.register(gate, select.POLLIN)
    poll.register(0, select.POLLIN)
    while not stopping and not poll.poll(50):
        pass
    allowed = visible(gate) and os.read(gate, 1) == b"G" and not stopping
    os.close(gate)
    if not allowed or visible(0):
        return
    try:
        worker = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL)
    except FileNotFoundError:
        os.write(ready, b"M")
        return
    notify(ready, b"S")
    started_stop = None
    forced = False
    while True:
        try:
            while True:
                reaped, _ = os.waitpid(-1, os.WNOHANG)
                if reaped == worker.pid:
                    stopping = True
                if not reaped:
                    break
        except ChildProcessError:
            return
        if started_stop is None and (stopping or visible(0)):
            started_stop = time.monotonic()
            signal_namespace(signal.SIGTERM)
            notify(ready, b"D")
        if started_stop is not None and not forced and time.monotonic() - started_stop >= GRACE:
            forced = True
            signal_namespace(signal.SIGKILL)
        time.sleep(0.05)


def notify(fd, data):
    try:
        os.write(fd, data)
    except BrokenPipeError:
        pass


def signal_namespace(sig):
    # This process is PID 1 in a dedicated namespace. -1 excludes the caller
    # and cannot address any ancestor namespace, even after a workload setsid.
    try:
        os.kill(-1, sig)
    except ProcessLookupError:
        pass


def prepare(command, lock, marker):
    gate_read, gate_write = os.pipe()
    ready_read, ready_write = os.pipe()
    pid_read, pid_write = os.pipe()
    creator = os.fork()
    if creator == 0:
        os.close(lock)
        for fd in (gate_write, ready_read, pid_read):
            os.close(fd)
        try:
            uid, gid = os.getuid(), os.getgid()
            # NEWUSER | NEWNS | NEWPID. The first child becomes namespace init.
            syscall(LIBC.unshare(0x10000000 | 0x00020000 | 0x20000000))
            write_map("uid_map", uid)
            write_map("setgroups", gid)
            write_map("gid_map", gid)
            target = os.fork()
        except OSError as error:
            if error.errno in (errno.EPERM, errno.EACCES, errno.EINVAL, errno.ENOSYS, errno.ENOSPC, errno.EUSERS):
                os.write(pid_write, b"unsupported")
            os._exit(1)
        if target == 0:
            os.close(pid_write)
            try:
                init(command, gate_read, ready_write, marker)
            except OSError as error:
                if error.errno in (errno.EPERM, errno.EACCES, errno.EINVAL, errno.ENOSYS):
                    try:
                        os.write(ready_write, b"U")
                    except OSError:
                        pass
            except Exception:
                pass
            os._exit(0)
        os.close(ready_write)
        os.close(gate_read)
        try:
            os.write(pid_write, str(target).encode("ascii"))
        except BrokenPipeError:
            pass
        os.close(pid_write)
        os.waitpid(target, 0)
        os._exit(0)
    os.close(pid_write)
    os.close(ready_write)
    os.close(gate_read)
    try:
        deadline = time.monotonic() + SETUP
        if not visible(pid_read, SETUP):
            raise Unavailable("identity_unverified")
        value = os.read(pid_read, 32)
        if value == b"unsupported":
            raise Unavailable("unsupported")
        if not value.isdigit() or not visible(ready_read, deadline - time.monotonic()):
            raise Unavailable("identity_unverified")
        ready = os.read(ready_read, 16)
        if not ready.isdigit():
            raise Unavailable("unsupported" if ready == b"U" else "identity_unverified")
        return creator, int(value), int(ready), gate_write, ready_read
    except BaseException:
        os.close(gate_write)
        os.close(ready_read)
        raise
    finally:
        os.close(pid_read)


def private_file(directory, name, flags):
    fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
    info = os.fstat(fd)
    if (info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600
            or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1):
        os.close(fd)
        raise Unavailable("identity_unverified")
    return fd


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise Unavailable("identity_unverified")
    return obj


def read_record(directory, scope):
    try:
        fd = private_file(directory, RECORD, os.O_RDONLY)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as source:
        raw = source.read(2049)
        if len(raw) > 2048:
            raise Unavailable("identity_unverified")
        record = json.loads(raw, object_pairs_hook=unique_keys)
    if (type(record) is not dict or set(record) != {"version", "scope", "launch", "boot", "observer", "owner", "target"}
            or type(record["version"]) is not int or record["version"] != 1 or record["scope"] != scope):
        raise Unavailable("identity_unverified")
    for key in ("boot", "launch"):
        if str(uuid.UUID(record[key])) != record[key]:
            raise Unavailable("identity_unverified")
    for key, count in (("owner", 2), ("target", 4), ("observer", 1)):
        values = record[key] if count != 1 else [record[key]]
        if (type(values) is not list or len(values) != count
                or not all(type(value) is int and 0 < value < 2**64 for value in values)
                or (count != 1 and not 1 < values[0] < 2**31)):
            raise Unavailable("identity_unverified")
    if record["owner"][0] == record["target"][0] or not 3 <= record["target"][3] < 2**31:
        raise Unavailable("identity_unverified")
    return record


def save_record(directory, record):
    try:
        os.unlink(".pending", dir_fd=directory)
    except FileNotFoundError:
        pass
    fd = private_file(directory, ".pending", os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    with os.fdopen(fd, "w", encoding="ascii") as target:
        json.dump(record, target)
        target.flush()
        os.fsync(target.fileno())
    os.replace(".pending", RECORD, src_dir_fd=directory, dst_dir_fd=directory)
    os.fsync(directory)


def retire(directory):
    os.unlink(RECORD, dir_fd=directory)
    os.fsync(directory)


def launch_marker(scope, launch, owner):
    data = f"{scope}:{launch}:{owner[0]}:{owner[1]}"
    return "pa-owned-" + hashlib.sha256(data.encode("ascii")).hexdigest()


def verified_pidfd(target, marker):
    pid, start, inode, marker_fd = target
    try:
        fd = os.pidfd_open(pid)
    except ProcessLookupError:
        # The caller has verified the observer namespace and usable host /proc.
        return None
    try:
        if visible(fd):
            return None
        if (identity(pid)[0] != start or namespace(pid) != inode
                or os.readlink(f"/proc/{pid}/fd/{marker_fd}") != f"/memfd:{marker} (deleted)"
                or not any(line.split()[0] == "NSpid:" and line.split()[-1] == "1"
                           for line in read_small(f"/proc/{pid}/status").splitlines() if line)):
            raise Unavailable("identity_unverified")
        signal.pidfd_send_signal(fd, 0)
        result, fd = fd, None
        return result
    except (FileNotFoundError, ProcessLookupError):
        if visible(fd, 0.05):
            return None
        raise Unavailable("identity_unverified") from None
    finally:
        if fd is not None:
            os.close(fd)


def signal_target(fd, sig):
    try:
        signal.pidfd_send_signal(fd, sig)
    except ProcessLookupError:
        pass


def reconcile(directory, record, boot, observer, deadline):
    if not record:
        return
    if record["boot"] != boot:
        # A plausible live PID with contradictory boot evidence is ambiguous.
        # Never turn that contradiction into authority to signal or replace it.
        try:
            identity(record["target"][0])
        except FileNotFoundError:
            retire(directory)
            return
        raise Unavailable("identity_unverified")
    if record["observer"] != observer or record["target"][2] == observer:
        raise Unavailable("identity_unverified")
    fd = verified_pidfd(record["target"], launch_marker(record["scope"], record["launch"], record["owner"]))
    if fd is None:
        retire(directory)
        return
    with os.fdopen(fd, "rb", buffering=0):
        pid, start = record["owner"]
        try:
            actual, state = identity(pid)
        except FileNotFoundError:
            pass
        else:
            if actual != start:
                raise Unavailable("identity_unverified")
            if state not in ("Z", "X"):
                raise Unavailable("owner_active")
        if time.monotonic() + FORCE >= deadline:
            raise Unavailable("stop_unconfirmed")
        signal_target(fd, signal.SIGTERM)
        if not visible(fd, min(GRACE, deadline - FORCE - time.monotonic())):
            signal_target(fd, signal.SIGKILL)
            if not visible(fd, min(FORCE, deadline - time.monotonic())):
                raise Unavailable("stop_unconfirmed")
    retire(directory)


def run(root, plugin, owner, command):
    os.umask(0o077)
    parent = os.path.dirname(root)
    try:
        os.mkdir(root, 0o700)
    except FileExistsError:
        pass
    else:
        parent_dir = os.open(parent, os.O_DIRECTORY)
        try:
            os.fsync(parent_dir)
        finally:
            os.close(parent_dir)
    directory = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    info = os.fstat(directory)
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise Unavailable("identity_unverified")
    scope = hashlib.sha256(os.fsencode(os.path.realpath(root)) + b"\0" + plugin.encode("ascii")).hexdigest()
    lock = private_file(directory, "lock", os.O_CREAT | os.O_RDONLY)
    deadline = time.monotonic() + GRACE + FORCE
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if visible(0) or time.monotonic() >= deadline:
                raise Unavailable("owner_active") from None
            time.sleep(0.05)
    record = read_record(directory, scope)
    boot = read_small("/proc/sys/kernel/random/boot_id")
    observer = namespace("self")
    if (os.getuid() == 0 or not hasattr(os, "memfd_create") or not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal")):
        raise Unavailable("identity_unverified" if record else "unsupported")
    if int(os.readlink("/proc/self")) != os.getpid() or os.getppid() != owner or visible(0):
        raise Unavailable("identity_unverified")
    owner_id = [owner, identity(owner)[0]]
    launch = str(uuid.uuid4())
    marker = launch_marker(scope, launch, owner_id)
    try:
        creator, pid, marker_fd, gate, status = prepare(command, lock, marker)
    except Unavailable as error:
        if record and str(error) == "unsupported":
            raise Unavailable("identity_unverified") from None
        raise
    try:
        start, _ = identity(pid)
        target = [pid, start, namespace(pid), marker_fd]
        if target[2] == observer:
            raise Unavailable("identity_unverified")
        try:
            fd = verified_pidfd(target, marker)
        except OSError as error:
            if not record and error.errno in (errno.ENOSYS, errno.EINVAL, errno.EPERM):
                raise Unavailable("unsupported") from None
            raise
        if fd is None:
            raise Unavailable("identity_unverified")
        with os.fdopen(fd, "rb", buffering=0):
            # Probe containment and signaling before any startup reap.
            reconcile(directory, record, boot, observer, deadline)
            if visible(0):
                raise Unavailable("cancelled")
            save_record(directory, {"version": 1, "scope": scope, "launch": launch,
                                    "boot": boot, "observer": observer, "owner": owner_id, "target": target})
            os.write(gate, b"G")
            if visible(status, SETUP):
                started = os.read(status, 1)
            else:
                started = b""
            if started == b"S":
                report("ready")
                wait_for_tree(fd, status)
            elif not visible(fd, GRACE):
                signal_target(fd, signal.SIGKILL)
                if not visible(fd, FORCE):
                    raise Unavailable("stop_unconfirmed")
        os.waitpid(creator, os.WNOHANG)
        retire(directory)
        report({b"S": "stopped", b"M": "missing"}.get(started, "launch_failed"))
    finally:
        os.close(gate)
        os.close(status)


def wait_for_tree(fd, status):
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    poll.register(0, select.POLLIN)
    poll.register(status, select.POLLIN)
    poll.poll()
    if not visible(fd) and not visible(fd, GRACE):
        signal_target(fd, signal.SIGKILL)
        if not visible(fd, FORCE):
            raise Unavailable("stop_unconfirmed")


if __name__ == "__main__":
    try:
        run(sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4:])
    except Unavailable as error:
        report(str(error))
    except Exception:
        report("identity_unverified")
