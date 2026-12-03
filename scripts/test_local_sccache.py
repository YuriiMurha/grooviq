"""Exercise the Make entry point with a real private socket and a fake compiler cache."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
CHECK = """\
import { appendFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
let step, child;
if (process.env.HOLD_CHECK) {
  step = spawn(process.execPath, ["-e", `
    const { spawn } = require('node:child_process');
    const compiler = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"],
                           {stdio:"ignore"});
    console.log(compiler.pid);
    setInterval(() => {}, 1_000);
  `], { stdio: ["ignore", "pipe", "ignore"] });
  child = Number((await once(step.stdout, "data"))[0].toString().trim());
  process.on("SIGTERM", () => step.kill("SIGTERM"));
}
appendFileSync(process.env.RECEIPT, JSON.stringify({
  kind: "check", args: process.argv.slice(2), env: process.env, pid: process.pid,
  step: step?.pid, child
}) + '\\n');
if (process.env.CARGO_CONFIG_INJECT) {
  const result = spawnSync(process.env.RUSTC_WRAPPER, ["rustc", "src/lib.rs"], {
    env: { ...process.env, SCCACHE_CONF: "/untrusted.toml", SCCACHE_SERVER_UDS: "/user.sock",
           SCCACHE_BASEDIRS: "/", SCCACHE_SERVER_PORT: "9999", SCCACHE_S3_BUCKET: "remote" }
  });
  if (result.error || result.status !== 0) throw Error(result.error ?? result.stderr);
}
process.exitCode = Number(process.env.CHECK_STATUS || 0);
"""
CACHE = """\
import json
import os
from pathlib import Path
import socket
import sys

env = os.environ
if sys.argv[1:] == ["--version"]:
    print("sccache 0.20.1")
    sys.exit(0)

endpoint = Path(env["SCCACHE_SERVER_UDS"])
kind = {"--stop-server": "stop", "rustc": "compile"}.get(next(iter(sys.argv[1:]), ""), "daemon")
with open(env["RECEIPT"], "a") as log:
    print(json.dumps({"kind": kind, "env": dict(env),
                      "pid": os.getpid(), "owner": os.getppid(),
                      "config": Path(env["SCCACHE_CONF"]).read_text()}), file=log)
if kind == "compile":
    sys.exit(0)
with socket.socket(socket.AF_UNIX) as sock:
    if kind == "stop":
        sock.connect(str(endpoint))
        sock.sendall(b'x')
    else:
        if env.get("FAIL_START"):
            sys.exit(3)
        sock.bind(str(endpoint))
        sock.listen()
        while True:
            connection, _ = sock.accept()
            with connection:
                if connection.recv(1):
                    break
"""


class LocalSccacheTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)
        self.home = self.scratch / "home's cache"
        self.home.mkdir()
        self.bin = self.scratch / "bin"
        self.bin.mkdir()
        binary = self.bin / "sccache"
        binary.write_text(f"#!{sys.executable}\n{CACHE}")
        binary.chmod(0o700)
        self.receipt = self.scratch / "receipts"
        self.checkout = self.make_checkout("first checkout")
        self.env = {
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "HOME": str(self.home),
            "RECEIPT": str(self.receipt),
        }

    def make_checkout(self, name):
        checkout = self.scratch / name
        scripts = checkout / "scripts"
        scripts.mkdir(parents=True)
        shutil.copyfile(ROOT / "Makefile", checkout / "Makefile")
        launcher = ROOT / "scripts/local-sccache.py"
        shutil.copyfile(launcher, scripts / launcher.name)
        (scripts / "check-changed.mjs").write_text(CHECK)
        return checkout

    def records(self):
        return [json.loads(line) for line in self.receipt.read_text().splitlines()] if self.receipt.exists() else []

    def make(self, *args, checkout=None, env=None):
        return subprocess.run(
            ["make", "check-changed", *args], cwd=checkout or self.checkout,
            env=self.env | (env or {}), capture_output=True, text=True, timeout=16,
        )

    def assert_released(self, daemon):
        env = daemon["env"]
        self.assertFalse(Path(env["SCCACHE_SERVER_UDS"]).parent.parent.exists())
        with self.assertRaises(ProcessLookupError):
            os.kill(daemon["pid"], 0)

    def test_default_ci_and_plan_leave_only_the_original_check(self):
        for args, env in [
            ([], {}),
            (["LOCAL_SCCACHE=11"], {}),
            (["LOCAL_SCCACHE=1"], {"CI": "true"}),
            (["LOCAL_SCCACHE=1", "GITHUB_ACTIONS=true"], {}),
            (["LOCAL_SCCACHE=1", "ARGS=--plan"], {}),
            (["LOCAL_SCCACHE=1", 'ARGS=--base origin/main "--plan"'], {}),
        ]:
            with self.subTest(args=args, env=env):
                self.receipt.unlink(missing_ok=True)
                result = self.make(*args, env=env | {"SCCACHE_BASEDIRS": "ordinary"})
                self.assertEqual(result.returncode, 0, result.stderr)
                check, = self.records()
                self.assertEqual(check["kind"], "check")
                self.assertEqual(check["env"]["SCCACHE_BASEDIRS"], "ordinary")
                self.assertNotIn("CARGO_INCREMENTAL", check["env"])
                self.assertFalse((self.checkout / "target").exists())
                self.assertEqual(list(self.home.iterdir()), [])

    def test_opt_in_overrides_conflicts_and_separates_checkouts(self):
        config = self.scratch / "user.toml"
        config.write_text('basedirs = ["/"]\n[cache.disk]\nsize = 99999999999\n')
        polluted = {
            "SCCACHE_CONF": str(config),
            "SCCACHE_BASEDIRS": "/",
            "SCCACHE_BUCKET": "remote",
            "SCCACHE_REDIS": "redis://example.invalid",
            "SCCACHE_CACHE_SIZE": "9T",
            "SCCACHE_SERVER_PORT": "8888",
            "SCCACHE_SERVER_UDS": str(self.scratch / "user.sock"),
            "SCCACHE_START_SERVER": "1",
            "CARGO_TARGET_DIR": str(self.scratch / "shared"),
            "CARGO_BUILD_BUILD_DIR": str(self.scratch / "shared-build"),
            "CARGO_BUILD_JOBS": "2",
            "RUSTC_WRAPPER": "/external/wrapper",
            "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER": "/external/worker",
        }
        other = self.make_checkout("second")
        first = self.make("LOCAL_SCCACHE=1", env=polluted)
        second = self.make(checkout=other, env=polluted | {"LOCAL_SCCACHE": "1"})
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(second.returncode, 0, second.stderr)

        records = self.records()
        self.assertEqual([r["kind"] for r in records], ["daemon", "check", "stop"] * 2)
        stores = set()
        for checkout, (daemon, check, stop) in zip((self.checkout, other), (records[:3], records[3:])):
            with self.subTest(checkout=checkout):
                env = check["env"]
                self.assertEqual(env["CARGO_BUILD_JOBS"], "2")
                self.assertEqual(env["CARGO_INCREMENTAL"], "0")
                self.assertEqual(Path(env["RUSTC_WRAPPER"]).parent, Path(env["SCCACHE_CONF"]).parent)
                self.assertEqual(env["RUSTC_WORKSPACE_WRAPPER"], "")
                self.assertEqual(Path(env["CARGO_TARGET_DIR"]), checkout.resolve() / "target/local-sccache/artifacts")
                self.assertEqual(Path(env["CARGO_BUILD_BUILD_DIR"]), checkout.resolve() / "target/local-sccache/build")
                self.assertEqual(env["SCCACHE_CLIENT_SIDE"], "1")
                self.assertEqual(daemon["config"], "")
                self.assertEqual(daemon["env"]["SCCACHE_CACHE_SIZE"], "2G")
                self.assertEqual(env["SCCACHE_CACHE_SIZE"], "2G")
                self.assertEqual(env["SCCACHE_SERVER_UDS"], stop["env"]["SCCACHE_SERVER_UDS"])
                self.assertEqual(env["SCCACHE_SERVER_UDS"], daemon["env"]["SCCACHE_SERVER_UDS"])
                self.assertNotEqual(env["SCCACHE_SERVER_UDS"], polluted["SCCACHE_SERVER_UDS"])
                self.assertNotEqual(env["SCCACHE_CONF"], polluted["SCCACHE_CONF"])
                for key in ("SCCACHE_BASEDIRS", "SCCACHE_REDIS", "SCCACHE_BUCKET", "SCCACHE_SERVER_PORT"):
                    self.assertNotIn(key, env)
                    self.assertNotIn(key, daemon["env"])
                self.assertNotIn("SCCACHE_START_SERVER", env)
                self.assert_released(daemon)
                stores.add(env["SCCACHE_DIR"])
        store, = stores
        self.assertTrue(Path(store).is_relative_to(self.home.resolve()))
        self.assertNotEqual(records[0]["env"]["SCCACHE_SERVER_UDS"], records[3]["env"]["SCCACHE_SERVER_UDS"])
        self.assertFalse((self.scratch / "shared").exists())

    def test_wrapper_reasserts_private_settings_after_cargo_config_injects_environment(self):
        result = self.make("LOCAL_SCCACHE=1", env={"CARGO_CONFIG_INJECT": "1"})
        self.assertEqual(result.returncode, 0, result.stderr)
        daemon, check, compiler, stop = self.records()
        self.assertEqual(compiler["kind"], "compile")
        expected = {key: value for key, value in check["env"].items() if key.startswith("SCCACHE_")}
        self.assertEqual({key: value for key, value in compiler["env"].items()
                          if key.startswith("SCCACHE_")}, expected)
        self.assertEqual(compiler["env"]["SCCACHE_SERVER_UDS"], daemon["env"]["SCCACHE_SERVER_UDS"])
        self.assertEqual(stop["kind"], "stop")
        self.assert_released(daemon)

    def test_busy_cache_refuses_a_second_run_then_releases_after_check_failure(self):
        process = subprocess.Popen(
            ["make", "check-changed", "LOCAL_SCCACHE=1"], cwd=self.checkout,
            env=self.env | {"HOLD_CHECK": "1"}, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, start_new_session=True,
        )
        self.addCleanup(self.terminate, process)
        self.wait_for_check(process)
        endpoint = Path(self.records()[0]["env"]["SCCACHE_SERVER_UDS"])
        self.assertEqual(endpoint.parent.stat().st_mode & 0o777, 0o500)
        other = self.make_checkout("second")
        result = self.make("LOCAL_SCCACHE=1", checkout=other)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cache is busy", result.stderr)
        self.assertEqual([r["kind"] for r in self.records()], ["daemon", "check"])
        self.terminate(process)
        self.assert_released(self.records()[0])
        self.assert_stopped(self.records()[1]["child"])
        self.receipt.unlink()
        result = self.make("LOCAL_SCCACHE=1", env={"CHECK_STATUS": "7"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Error 7", result.stderr)
        daemon, _, stop = self.records()
        self.assertEqual(stop["kind"], "stop")
        self.assert_released(daemon)
        with open(Path(daemon["env"]["SCCACHE_DIR"]).parent / "session.lock", "rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def held_check(self):
        process = subprocess.Popen(
            ["make", "check-changed", "LOCAL_SCCACHE=1"], cwd=self.checkout,
            env=self.env | {"HOLD_CHECK": "1"}, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, start_new_session=True,
        )
        self.addCleanup(self.terminate, process)
        self.wait_for_check(process)
        daemon, check = self.records()
        owned = {pid: os.getpgid(pid) for pid in (check["child"], check["step"], check["pid"], daemon["pid"])}
        return process, daemon, owned

    def cleanup_fake_processes(self, daemon, owned):
        # These PIDs are recorded by the fake tools launched in this fixture.
        endpoint = Path(daemon["env"]["SCCACHE_SERVER_UDS"])
        for pid, group in owned.items():
            try:
                if os.getpgid(pid) == group:
                    os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        self.assert_stopped(daemon["pid"])
        if endpoint.parent.parent.exists():
            endpoint.parent.chmod(0o700)
            shutil.rmtree(endpoint.parent.parent)

    def test_make_cancellation_stops_all_owned_processes_before_unlock(self):
        for send, signum in ((os.kill, signal.SIGTERM), (os.killpg, signal.SIGKILL)):
            with self.subTest(signal=signum):
                self.receipt.unlink(missing_ok=True)
                process, daemon, owned = self.held_check()
                try:
                    send(process.pid, signum)
                    self.assertNotEqual(process.wait(timeout=12), 0)
                    self.assert_unlocked_after_exit(daemon, owned)
                    self.assert_released(daemon)
                finally:
                    self.cleanup_fake_processes(daemon, owned)

    def assert_unlocked_after_exit(self, daemon, owned):
        with open(Path(daemon["env"]["SCCACHE_DIR"]).parent / "session.lock", "rb") as lock:
            deadline = time.monotonic() + 10
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    self.assertLess(time.monotonic(), deadline, "cache never unlocked")
                    time.sleep(0.05)
            for pid in owned:
                self.assertFalse(self.running(pid), f"cache unlocked with fake process {pid} running")

    def test_supervisor_loss_stops_checks_while_daemon_holds_lock(self):
        process, daemon, owned = self.held_check()
        self.addCleanup(self.cleanup_fake_processes, daemon, owned)
        owner = daemon["owner"]
        self.assertNotEqual(owner, process.pid)
        check = self.records()[1]
        supervisor_children = self.children_of(owner)
        os.kill(owner, signal.SIGKILL)
        self.assertNotEqual(process.wait(timeout=10), 0)
        for pid in (check["child"], check["step"], check["pid"]):
            self.assert_stopped(pid)
        # The daemon must retain the lock on its own after the cleanup watcher exits.
        for pid in supervisor_children - {daemon["pid"], check["pid"]}:
            self.assert_stopped(pid)
        with open(Path(daemon["env"]["SCCACHE_DIR"]).parent / "session.lock", "rb") as lock:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_watcher_holds_lock_through_supervisor_and_daemon_loss(self):
        process, daemon, owned = self.held_check()
        self.addCleanup(self.cleanup_fake_processes, daemon, owned)
        check = self.records()[1]
        owner = daemon["owner"]
        watcher, = self.children_of(owner) - {daemon["pid"], check["pid"]}
        self.addCleanup(self.assert_stopped, watcher)
        lock_path = Path(daemon["env"]["SCCACHE_DIR"]).parent / "session.lock"
        with open(lock_path, "rb") as lock:
            # Keep the compiler alive until the lock assertion, independent of cleanup timing.
            os.kill(watcher, signal.SIGSTOP)
            try:
                os.kill(owner, signal.SIGKILL)
                self.assertNotEqual(process.wait(timeout=10), 0)
                os.kill(daemon["pid"], signal.SIGKILL)
                self.assert_stopped(daemon["pid"])
                self.assertTrue(self.running(check["child"]))
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                os.kill(watcher, signal.SIGCONT)
        self.assert_unlocked_after_exit(daemon, owned)

    @staticmethod
    def children_of(pid):
        table = subprocess.check_output(["ps", "-ax", "-o", "pid=,ppid="], text=True, timeout=2)
        return {int(child) for child, parent in map(str.split, table.splitlines()) if int(parent) == pid}

    @staticmethod
    def running(pid):
        state = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)],
                               capture_output=True, text=True, timeout=2).stdout.strip()
        return bool(state and not state.startswith("Z"))

    def assert_stopped(self, pid):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if not self.running(pid):
                return
            time.sleep(0.05)
        self.fail(f"owned fake process {pid} is still running")

    def test_failed_daemon_start_cleans_up_without_running_checks(self):
        result = self.make("LOCAL_SCCACHE=1", env={"FAIL_START": "1"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("sccache exited during startup", result.stderr)
        daemon, = self.records()
        self.assert_released(daemon)
        self.assertEqual(self.make("LOCAL_SCCACHE=1").returncode, 0)

    def test_rejects_checkout_target_and_fingerprint_symlinks(self):
        outside = self.scratch / "outside"
        outside.mkdir()
        target = self.checkout / "target"
        nested = target / "local-sccache/build/debug/build/crate/hash/fingerprint"
        for path in (target, nested):
            with self.subTest(path=path):
                path.parent.mkdir(parents=True, exist_ok=True)
                path.symlink_to(outside, target_is_directory=True)
                result = self.make("LOCAL_SCCACHE=1")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("symlink", result.stderr)
                self.assertEqual(self.records(), [])
                self.assertEqual(list(outside.iterdir()), [])
                path.unlink()

    def wait_for_check(self, process):
        deadline = time.monotonic() + 8
        while process.poll() is None and time.monotonic() < deadline:
            if "check" in [r["kind"] for r in self.records()]:
                return
            time.sleep(0.03)
        self.fail("check did not start")

    @staticmethod
    def terminate(process):
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
        process.communicate(timeout=10)


if __name__ == "__main__":
    unittest.main()
