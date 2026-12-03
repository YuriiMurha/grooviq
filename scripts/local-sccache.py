"""Run an opt-in local check with checkout-local Cargo output and an owned sccache."""
from contextlib import suppress
import fcntl
import os
from pathlib import Path
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time

VERSION = "sccache 0.20.1"
STOP_TIMEOUT = 3


def directory(parent, *parts):
    for part in parts:
        parent /= part
        parent.mkdir(mode=0o700, exist_ok=True)
        if parent.is_symlink() or not parent.is_dir():
            raise ValueError(f"expected a real directory, not a symlink: {parent}")
    return parent


def no_symlinks(path):
    with os.scandir(path) as entries:
        for entry in entries:
            if entry.is_symlink():
                raise ValueError(f"symlink in isolated Cargo output or cache: {entry.path}")
            if entry.is_dir(follow_symlinks=False):
                no_symlinks(entry.path)


def wait_for_socket(server, endpoint, interrupted):
    deadline = time.monotonic() + 5
    while not interrupted():
        if server.poll() is not None:
            raise ValueError("sccache exited during startup")
        try:
            with socket.socket(socket.AF_UNIX) as probe:
                probe.settimeout(0.1)
                probe.connect(str(endpoint))
            return
        except (FileNotFoundError, ConnectionRefusedError, TimeoutError):
            if time.monotonic() >= deadline:
                raise ValueError("timed out waiting for the private sccache socket")
            time.sleep(0.05)


def stop_check_group(group, check=None):
    for signum in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(group, signum)
        except ProcessLookupError:
            break
        deadline = time.monotonic() + STOP_TIMEOUT
        while time.monotonic() < deadline:
            if check is not None:
                check.poll()
            try:
                os.killpg(group, 0)
            except ProcessLookupError:
                return
            time.sleep(0.05)
    if check is not None:
        check.wait(timeout=STOP_TIMEOUT)


def watch_checks(fd):
    with os.fdopen(fd, "rb") as lifetime:
        group = lifetime.readline().strip()
        if group and not lifetime.read():
            stop_check_group(int(group))
    return 0


def run_checks(command, env, lock_fd, server, interrupted):
    # The check reports its own group before exec. The launcher and supervisor
    # can die during spawn without leaving an unregistered command running.
    read_fd, write_fd = os.pipe()
    with os.fdopen(read_fd, "rb") as reader, os.fdopen(write_fd, "wb", buffering=0) as writer:
        watcher = subprocess.Popen(
            [sys.executable, "-B", __file__, "--watch-checks", str(read_fd)],
            pass_fds=(read_fd, lock_fd), start_new_session=True,
        )
        reader.close()
        try:
            check = subprocess.Popen(
                [sys.executable, "-B", __file__, "--exec-check", str(write_fd), *command],
                env=env, pass_fds=(write_fd,), start_new_session=True,
            )
            try:
                while not interrupted():
                    if server.poll() is not None:
                        raise ValueError("private sccache exited while checks were running")
                    if watcher.poll() is not None:
                        raise ValueError("the check cleanup watcher exited while checks were running")
                    status = check.poll()
                    if status is not None:
                        return status if status >= 0 else 128 - status
                    time.sleep(0.05)
                return 128 + signal.SIGTERM
            finally:
                stop_check_group(check.pid, check)
                # A blank line records normal cleanup, even if exec never started.
                with suppress(BrokenPipeError):
                    writer.write(b"\n")
        finally:
            writer.close()
            watcher.wait(timeout=2 * STOP_TIMEOUT + 1)


def stop_cache(server, binary, env):
    if server.poll() is not None:
        return
    try:
        # Only the private endpoint is addressed. This waits for outstanding cache writes.
        subprocess.run([binary, "--stop-server"], env=env, check=True, timeout=STOP_TIMEOUT,
                       stdout=subprocess.DEVNULL)
        server.wait(timeout=STOP_TIMEOUT)
        return
    except (OSError, subprocess.SubprocessError):
        server.kill()
        server.wait(timeout=STOP_TIMEOUT)
        raise ValueError("private sccache did not shut down cleanly")


def compiler_wrapper(path, binary, env):
    # Cargo can add [env] settings when spawning the compiler wrapper.
    assignments = " ".join(
        f"{name}={shlex.quote(value)}" for name, value in env.items()
        if name.startswith("SCCACHE_")
    )
    path.write_text(
        '#!/bin/bash -p\nunset "${!SCCACHE_@}"\n'
        f'{assignments} exec {shlex.quote(binary)} "$@"\n'
    )
    path.chmod(0o700)


def run(binary, command, env, lock_fd, interrupted):
    # Darwin's Unix socket paths are short, even when the checkout or TMPDIR is long.
    with tempfile.TemporaryDirectory(prefix="grooviq-sccache-", dir="/tmp") as scratch:
        private = Path(scratch)
        conf = private / "config.toml"
        conf.touch()
        sockets = directory(private, "socket")
        endpoint = sockets / "server.sock"
        env |= {"SCCACHE_CONF": str(conf), "SCCACHE_SERVER_UDS": str(endpoint)}
        client = private / "rustc-wrapper"
        check_env = env | {
            "RUSTC_WRAPPER": str(client),
            "CARGO_BUILD_RUSTC_WRAPPER": str(client),
            "SCCACHE_CLIENT_SIDE": "1",
        }
        compiler_wrapper(client, binary, check_env)
        daemon_env = env | {
            "SCCACHE_START_SERVER": "1",
            "SCCACHE_NO_DAEMON": "1",
            # Bound retention after launcher loss, with room for non-Rust check steps.
            "SCCACHE_IDLE_TIMEOUT": "600",
        }
        server = subprocess.Popen([binary], env=daemon_env, pass_fds=(lock_fd,),
                                  start_new_session=True)
        try:
            wait_for_socket(server, endpoint, interrupted)
            if interrupted():
                return 128 + signal.SIGTERM

            # An sccache client can auto-start a daemon on a dead socket. Deny rebinding
            # while checks run so that only this tracked foreground process can use the cache.
            sockets.chmod(0o500)
            return run_checks(command, check_env, lock_fd, server, interrupted)
        finally:
            sockets.chmod(0o700)
            if endpoint.exists():
                stop_cache(server, binary, env)
            elif server.poll() is None:
                server.kill()
                server.wait(timeout=STOP_TIMEOUT)


def run_cached(command, interrupted):
    if interrupted():
        return 128 + signal.SIGTERM
    env = {name: value for name, value in os.environ.items() if not name.startswith("SCCACHE_")}
    binary = shutil.which("sccache")
    if not binary or subprocess.check_output([binary, "--version"], env=env, text=True,
                                            timeout=5).strip() != VERSION:
        raise ValueError(f"{VERSION} is required on PATH for LOCAL_SCCACHE=1")
    binary = os.path.abspath(binary)

    home = Path.home().resolve()
    cache_parts = ("Library", "Caches") if sys.platform == "darwin" else (".cache",)
    cache = directory(home, *cache_parts, "Grooviq", "local-sccache")
    with os.fdopen(os.open(cache / "session.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600),
                   "rb") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("the local sccache cache is busy; retry when the other check finishes") from None

        root = Path(__file__).resolve().parents[1]
        local_target = directory(root, "target", "local-sccache")
        target = directory(local_target, "artifacts")
        build = directory(local_target, "build")
        store = directory(cache, "objects")
        no_symlinks(local_target)
        no_symlinks(store)
        env |= {
            "CARGO_TARGET_DIR": str(target),
            "CARGO_BUILD_TARGET_DIR": str(target),
            "CARGO_BUILD_BUILD_DIR": str(build),
            "CARGO_INCREMENTAL": "0",
            "RUSTC_WORKSPACE_WRAPPER": "",
            "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER": "",
            "SCCACHE_DIR": str(store),
            "SCCACHE_CACHE_SIZE": "2G",
            "SCCACHE_DIRECT": "false",
        }
        if interrupted():
            return 128 + signal.SIGTERM
        return run(binary, command, env, lock.fileno(), interrupted)


def main(command):
    if command[:1] == ["--watch-checks"]:
        return watch_checks(int(command[1]))
    if command[:1] == ["--exec-check"]:
        with os.fdopen(int(command[1]), "wb") as lifetime:
            lifetime.write(f"{os.getpgrp()}\n".encode())
        os.execvp(command[2], command[2:])
    if command[:1] == ["--supervise"]:
        with os.fdopen(int(command[1]), "rb", buffering=0) as caller:
            os.set_blocking(caller.fileno(), False)
            return run_cached(command[2:], lambda: caller.read(1) == b"")
    if "--plan" in command or os.environ.get("CI") or os.environ.get("GITHUB_ACTIONS"):
        os.execvp(command[0], command)

    # Only this launcher owns the write end. Signals and launcher death both
    # close it, so the supervisor can stop the full check group before unlocking.
    read_fd, write_fd = os.pipe()
    caught_signal = 0
    with os.fdopen(read_fd, "rb") as reader, os.fdopen(write_fd, "wb") as writer:
        def cancel(signum, _frame):
            nonlocal caught_signal
            caught_signal = signum
            writer.close()

        for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(signum, cancel)
        worker = subprocess.Popen(
            [sys.executable, "-B", __file__, "--supervise", str(read_fd), *command],
            pass_fds=(read_fd,), start_new_session=True,
        )
        reader.close()
        status = worker.wait()
    return 128 + caught_signal if caught_signal else (status if status >= 0 else 128 - status)


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"LOCAL_SCCACHE=1: {error}")
