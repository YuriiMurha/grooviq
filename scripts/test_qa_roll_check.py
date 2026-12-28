"""Offline lifecycle checks with the real qa-driver.py client and a fake app."""
from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import hashlib
from io import StringIO
import json
import os
from pathlib import Path
import plistlib
import pty
import select
import socket
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("qa_roll_check", Path(__file__).with_name("qa-roll-check.py"))
qa = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qa)

SEED = {"count": 10000, "revision": 4, "patternId": 0, "generation": 1, "channel": 1, "steps": 256}
BASELINE = {"windowMs": 4326, "delivered": 0, "intervalsMs": []}


def workload_evidence():
    phases = {name: {"status": "verified", "drawMs": [2.4, 1, 0.3], "forcedDraws": 3,
                     "intervalsMs": [], "minInstances": 10012, "maxInstances": 10012}
              for name in ("move", "draw", "resize", "zoom", "scroll")}
    phases["move"].update(minInstances=10000, maxInstances=10000)
    phases["draw"]["minInstances"] = 10000
    phases["move"]["commit"] = {"before": 4, "after": 5, "changed": 1000, "added": 0, "count": 10000}
    phases["draw"]["commit"] = {"before": 5, "after": 17, "changed": 0, "added": 12, "count": 10012}
    phases["resize"]["commit"] = {"before": 17, "after": 18, "changed": 200, "added": 0, "count": 10012}
    phases["zoom"]["viewDelta"] = {"before": 0.1, "after": 0.2}
    phases["scroll"]["viewDelta"] = {"before": 0, "after": 2000}
    return {"mode": "timer-work", "baseline": BASELINE.copy(), "seed": SEED, "phases": phases,
            "canvas": {"renderer": "ANGLE Metal", "context": "webgl2", "dpr": 2,
                       "cssWidth": 640, "cssHeight": 360, "width": 1280, "height": 720,
                       "instances": 10000, "endTick": 61440}}


def foreground_workload():
    evidence = workload_evidence()
    evidence.update(state="done", mode="raf", baseline={"windowMs": 167, "delivered": 21,
                                                         "intervalsMs": [8.333] * 20},
                    idle={"intervalsMs": [8.333] * 60, "drawMs": [], "forcedDraws": 0})
    for phase in evidence["phases"].values():
        phase.update(forcedDraws=0, intervalsMs=[8.333] * 20)
    return evidence


# The launched child owns the socket. It speaks the native driver's response envelope,
# and can independently refuse shutdown or stop answering probe polls.
FAKE = r"""
import json, os, select, signal, socket, sys, time
from pathlib import Path
home, mode, trace, measurement = sys.argv[1:]
home = Path(home)
measurement = json.loads(measurement)
owner = mode.startswith("owner-")
relaunched = Path(trace + ".shutdown").exists()
settings = home / "Library/Application Support/io.github.yuriimurha.grooviq.qa-roll/settings.json"
on = relaunched or mode == "owner-early"
event_id = 1 if on else 0
requested_at = 0
source = "startup" if relaunched else "menu"
def save():
    settings.parent.mkdir(parents=True, exist_ok=True)
    settings.write_text(json.dumps({"highRefresh": on}))
if owner and on and not relaunched:
    save()
placement = {"displayId": 123, "x": -1500.0, "y": 970.0}
cadence_count = 0
state_checks = 0
reported_pid = os.getpid()
if relaunched and mode == "owner-startup-old-pid":
    reported_pid = json.loads(Path(trace).read_text())["pid"]
with open(trace, "w") as f:
    json.dump({"pid": os.getpid(), "home": str(home)}, f)
path = home / ".qa-driver"
path.mkdir(mode=0o700)
sock = path / "control.sock"
if mode == "unsafe":
    sock.symlink_to(home.parent / "foreign.sock")
    signal.pause()

def read_request(conn):
    # On macOS a blocking read can miss the client's half-close. Poll to EOF like the native peer.
    conn.setblocking(False)
    poller = select.poll()
    poller.register(conn, select.POLLIN)
    deadline = time.monotonic() + 3
    data = bytearray()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not poller.poll(remaining * 1000):
            raise TimeoutError("Fake app timed out reading the request")
        try:
            chunk = conn.recv(4096)
        except BlockingIOError:
            continue
        if not chunk:
            conn.setblocking(True)
            return json.loads(data)
        data.extend(chunk)

with socket.socket(socket.AF_UNIX) as server:
    server.bind(str(sock))
    if mode == "unsafe-mode":
        sock.chmod(0o755)
        print("bound", flush=True)
        signal.pause()
    if mode == "slow-chmod":
        sock.chmod(0o755)
        time.sleep(0.2)
    sock.chmod(0o600)
    server.listen()
    seed = {"count": 10000, "revision": 4, "patternId": 0, "generation": 1, "channel": 1, "steps": 256}
    startup_disconnected = False

    def reply(data):
        conn.sendall(data)
        sent = time.monotonic()
        print(sent, flush=True)
        print("socket: reply sent", sent, file=sys.stderr, flush=True)

    while True:
        conn, _ = server.accept()
        accepted = time.monotonic()
        print(accepted, flush=True)
        print("socket: accepted", accepted, file=sys.stderr, flush=True)
        with conn:
            request = read_request(conn)
            print("socket: parsed", list(request), time.monotonic(), file=sys.stderr, flush=True)
            if request == {"shutdown": True}:
                with open(trace + ".shutdown", "w") as f:
                    f.write("shutdown")
                if mode == "no-ack":
                    signal.pause()
                reply(b'{"ok":true}')
                if mode not in {"hang", "owner-live-shutdown"}:
                    if mode != "owner-stale-endpoint":
                        sock.unlink()
                        path.rmdir()
                    if mode == "owner-unclean-first-exit":
                        sys.exit(1)
                    break
                continue
            if owner and "roll" in request:
                control = request["roll"]
                if control["action"] == "toggle":
                    assert on != control["on"]
                    on = control["on"]
                    event_id += 1
                    source = "menu"
                    save()
                    state = None
                else:
                    assert control["action"] == "state"
                    state_checks += 1
                    if Path(trace + ".prompt").exists() and event_id == 0:
                        on = True
                        event_id = 1
                        requested_at = 1 if mode == "owner-before-prompt" else time.clock_gettime_ns(time.CLOCK_MONOTONIC)
                        save()
                    applied = {"id": 0 if mode == "owner-stale" else event_id,
                               "ordinal": 3 if mode == "owner-extra-apply" else event_id,
                               "source": source, "outcome": "on" if on else "off",
                               "message": "applied", "requestedAtNs": requested_at} if event_id else None
                    if mode == "owner-unavailable" and on:
                        applied.update(outcome="unavailable", message="fake WebKit", level="warn")
                    if mode == "owner-missing-startup" and relaunched:
                        applied = None
                    if relaunched and mode == "owner-startup-menu":
                        applied["source"] = "menu"
                    if relaunched and mode == "owner-startup-off":
                        applied["outcome"] = "off"
                    if mode == "owner-mid-sample-apply" and cadence_count > 0 and not event_id:
                        applied = {"id": 1, "source": "menu", "outcome": "off"}
                    epoch = 1
                    if mode == "owner-unstable-baseline":
                        epoch = state_checks
                    if mode == "owner-mid-sample-epoch" and cadence_count > 0:
                        epoch += 1
                    if mode == "owner-workload-epoch" and Path(trace + ".measure").exists():
                        epoch += 1
                    state = {"pid": reported_pid, "visible": True,
                             "focused": mode != "owner-lost-focus" or cadence_count == 0,
                             "silent": mode != "owner-no-silence",
                             "windowEpoch": epoch, "displayMaxHz": 60 if mode == "owner-60hz-display" else 120,
                             "checked": on and not (relaunched and mode == "owner-startup-unticked"),
                             "configuredOn": on, "apply": applied,
                             "placementError": "Could not restore the QA display"
                                 if relaunched and mode == "owner-placement-error" else None,
                             "placement": {**placement, "displayId": 124}
                                 if mode == "owner-other-display" and cadence_count > 0 else placement}
                reply(json.dumps({"result": {"ok": True, "value": state}}).encode())
                continue
            script = request["script"]
            if not startup_disconnected and (mode == "startup-disconnect" or
                    (mode == "seed-disconnect" and script.startswith("const config = "))):
                startup_disconnected = True
                reply(b'{"error":"channel is empty and sending half is closed"}')
                continue
            if script.startswith("const config = "):
                configuration = json.loads(script.split(" = ", 1)[1].split(";\n", 1)[0])
                if configuration.get("stage") == "measure":
                    Path(trace + ".measure").write_text(json.dumps(configuration))
                state = {"state": "armed"}
            elif "return window.__qaRollCadence;" in script:
                cadence_count += 1
                hz = 120 if on else 60
                if mode == "owner-wrong-default" and not on:
                    hz = 120
                if mode == "owner-wrong-restored" and cadence_count > 2 and not on:
                    hz = 120
                if mode == "owner-capped-on" and on and not relaunched:
                    hz = 60
                state = {"state": "done", "intervalsMs": [1000 / hz] * 60,
                         "foregroundLost": mode == "owner-transient-blur"}
            elif "window.__qaRollCadence =" in script:
                state = {"state": "armed"}
            elif "location.reload()" in script:
                state = {"state": "reloading"}
            elif "document.readyState" in script:
                state = {"state": "ready"}
            elif 'snapshot("seed")' in script:
                state = {"state": "seeded", "seed": seed}
            elif mode == "timeout":
                state = {"state": "running", "stage": "raf-baseline"}
            elif measurement is not None:
                state = measurement
            else:
                state = {"state": "done", "mode": "blocked", "baseline":
                     {"windowMs": 4326, "delivered": 0, "intervalsMs": []},
                     "seed": seed, "reason": "No roll WebGL2 draws", "phases": {}}
            reply(json.dumps({"result": json.dumps({"ok": True, "value": state})}).encode())

if mode == "owner-slow-exit":
    # The reply and EOF reach the client before interpreter teardown.
    time.sleep(0.30)
"""


def owner_details(report):
    refresh = report.get("refreshRate", {})
    return {"stage": refresh.get("stage"), "reason": refresh.get("reason"),
            "error": report.get("error"), "firstShutdown": refresh.get("firstShutdown"),
            "cleanup": report["cleanup"]}


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="qrc.", dir=Path("/tmp").resolve())
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.report = self.root / "report.json"
        self.trace = self.root / "child.json"

    def run_fake(self, mode, timeout=5, *, owner=False, owner_wait=2, measurement=None):
        for suffix in ("shutdown", "prompt", "measure", "relaunch"):
            self.trace.with_suffix(f".json.{suffix}").unlink(missing_ok=True)

        self.report.unlink(missing_ok=True)
        peer_log = self.root / "peer.stderr"
        peer_log.unlink(missing_ok=True)
        driver_errors = []
        ready = None

        def finish_fake(child):
            if child.poll() is None:
                child.kill()
            child.wait(timeout=2)
            child.stdout.close()

        def launch(home, *, placement=None):
            nonlocal ready
            if placement is not None:
                previous = json.loads(self.trace.read_text())
                self.assertEqual(str(home), previous["home"])
                self.assertFalse((home / ".qa-driver").exists())
                with self.assertRaises(ProcessLookupError):
                    os.kill(previous["pid"], 0)
                self.trace.with_suffix(".json.relaunch").write_text(json.dumps(placement))
            with peer_log.open("a") as log:
                child = subprocess.Popen(
                    [sys.executable, "-c", FAKE, str(home), mode, str(self.trace), json.dumps(measurement)],
                    # Do not prefetch the reply timestamp when reading the accept timestamp.
                    start_new_session=True, stdout=subprocess.PIPE, stderr=log, bufsize=0,
                )
            ready = child.stdout
            self.addCleanup(finish_fake, child)
            if mode == "unsafe-mode":
                # Ensure even a slow launch reaches the unsafe socket before the first poll.
                self.assertTrue(select.select([ready], [], [], 20)[0])
                self.assertEqual(ready.readline(), b"bound\n")
            return child

        prompt_started = None

        def owner_prompt(*args, **kwargs):
            nonlocal prompt_started
            if prompt_started is None:
                prompt_started = clock.monotonic()
            if str(args[0]).startswith("Turn on View"):
                self.trace.with_suffix(".json.prompt").touch()

        # Count socket work, but not driver startup or teardown, in the simulated budgets.
        # The real clock still bounds startup and every reply, including shutdown.
        driver_overhead = 0.0
        display_wait = 0.0

        def sleep(seconds):
            nonlocal display_wait
            # The fake display advances on state reads. Charge the default-display
            # and apply polls to their deadlines, but leave process and socket waits real.
            if sys._getframe(1).f_code.co_name in {"wait_for_default", "wait_for_apply"}:
                display_wait += seconds
            else:
                time.sleep(seconds)

        clock = SimpleNamespace(monotonic=lambda: time.monotonic() - driver_overhead + display_wait,
                                sleep=sleep, clock_gettime_ns=time.clock_gettime_ns,
                                CLOCK_MONOTONIC=time.CLOCK_MONOTONIC)

        def run_driver(cmd, *, timeout, **kwargs):
            nonlocal driver_overhead
            # The fake stamps accept and reply before closing the connection.
            started = time.monotonic()
            with subprocess.Popen(cmd, env=kwargs["env"], text=True,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE) as client:
                try:
                    while True:
                        exited = client.poll() is not None
                        remaining = started + 20 - time.monotonic()
                        # A fast client may already have exited with its timestamp still in the pipe.
                        wait = 0 if exited else min(0.05, max(0, remaining))
                        if select.select([ready], [], [], wait)[0]:
                            stamp = ready.readline()
                            if stamp:
                                driver_overhead += float(stamp) - started
                            break
                        if exited:
                            break
                        if remaining <= 0:
                            raise TimeoutError("Driver did not reach the fake app")
                    stdout, stderr = client.communicate(timeout=timeout)
                    if select.select([ready], [], [], 0)[0]:
                        sent = ready.readline()
                        if sent:
                            driver_overhead += time.monotonic() - float(sent)
                    if stderr:
                        driver_errors.append(stderr)
                    return subprocess.CompletedProcess(cmd, client.returncode, stdout, stderr)
                finally:
                    if client.poll() is None:
                        client.kill()

        # Only the failure cases need short deadlines. Clean shutdown waits for both Python processes.
        grace = {"no-ack": 0.15, "unsafe": 0.15, "unsafe-mode": 0.15, "hang": 1}.get(mode, 3)
        with (patch.object(qa, "print", side_effect=owner_prompt, create=True),
              patch.object(qa, "time", clock), patch.object(qa.subprocess, "run", run_driver)):
            result = qa.run(self.report, {"audio": "null"}, launch, temp_root=self.root,
                            timeout=timeout, shutdown_grace=grace, owner=owner, owner_wait=owner_wait)
        if prompt_started is not None:
            self.owner_elapsed = clock.monotonic() - prompt_started
        peer = peer_log.read_text()
        if "Traceback" in peer or any("Traceback" in error for error in driver_errors):
            lines = peer.splitlines()
            last = next((line for line in reversed(lines) if line.startswith("socket: ")), "no socket phase")
            errors = "\n".join(line for line in lines if not line.startswith("socket: "))
            self.fail(f"{mode} driver stderr:\n{''.join(driver_errors)}\nFake app {last}\n{errors}")
        return result, json.loads(self.report.read_text())

    def assert_clean(self):
        trace = json.loads(self.trace.read_text())
        self.assertFalse(Path(trace["home"]).exists())
        with self.assertRaises(ProcessLookupError):
            os.kill(trace["pid"], 0)

    def test_zero_raf_is_a_reported_blocked_observation_and_app_quits(self):
        result, report = self.run_fake("blocked")
        self.assertEqual(result, 2)
        self.assertEqual(report["status"], "blocked")
        self.assertEqual(report["evidence"]["baseline"]["delivered"], 0)
        self.assertEqual(report["evidence"]["baseline"]["status"], "no-frames")
        self.assertFalse(report["physicalRefreshQualified"])
        self.assertEqual(report["frameBudget"], "pending-owner-visible")
        self.assertTrue(self.trace.with_suffix(".json.shutdown").exists())
        self.assert_clean()

    def delayed_driver(self, startup="", *, after_reply=""):
        # Exercise the real CLI with controlled delays without loading the host.
        driver = self.root / "qa-driver.py"
        driver.write_text("import sys, time\nfrom pathlib import Path\n" + startup + "\n"
                          + (qa.SCRIPTS / driver.name).read_text() + "\n" + after_reply)
        (self.root / "qa-roll-probe.js").symlink_to(qa.SCRIPTS / "qa-roll-probe.js")
        return patch.object(qa, "SCRIPTS", self.root)

    def test_slow_driver_startup_preserves_final_owner_on_state_read(self):
        # Slow state reads and the cadence poll together exceed the whole test budget.
        with self.delayed_driver('''
trace = Path(__file__).parent / "child.json"
if Path(str(trace) + ".prompt").exists() and not Path(str(trace) + ".measure").exists():
    if "--roll" in sys.argv:
        time.sleep(1.9)
    elif "--script" in sys.argv and "return window.__qaRollCadence;" in Path(sys.argv[-1]).read_text():
        time.sleep(1.5)
'''):
            result, report = self.run_fake("owner-capped-on", timeout=3, owner=True,
                                           measurement=foreground_workload())
        self.assertEqual(result, 2, owner_details(report))
        samples = report["refreshRate"]["samples"]
        self.assertEqual(samples["ownerOn"]["status"], "unqualified")
        self.assertTrue(samples["ownerOn"]["after"]["checked"])
        self.assertEqual(samples["startupOn"]["status"], "pass")
        self.assert_clean()

    def test_slow_driver_startup_preserves_prompt_window_and_relaunch(self):
        with self.delayed_driver('''
if "--shutdown" not in sys.argv and not (Path(__file__).parent / "child.json.prompt").exists():
    time.sleep(0.35)
'''):
            result, report = self.run_fake("owner-on", owner=True, measurement=foreground_workload())
        self.assertEqual(result, 0, owner_details(report))
        self.assertEqual(report["refreshRate"]["samples"]["startupOn"]["status"], "pass")
        self.assertTrue(self.trace.with_suffix(".json.relaunch").exists())
        self.assert_clean()

    def test_slow_driver_exit_preserves_the_owner_prompt_window(self):
        # Three completed display reads plus the half-second poll would exhaust owner_wait.
        with self.delayed_driver(after_reply="""
if "--roll" in sys.argv and not (Path(__file__).parent / "child.json.prompt").exists():
    sys.stdout.flush()
    time.sleep(0.55)
"""):
            result, report = self.run_fake("owner-on", owner=True, measurement=foreground_workload())
        self.assertEqual(result, 0, owner_details(report))
        self.assert_clean()

    def test_shutdown_reply_can_precede_slow_driver_exit(self):
        with self.delayed_driver(after_reply="""
if "--shutdown" in sys.argv:
    sys.stdout.flush()
    time.sleep(0.35)
"""):
            result, report = self.run_fake("owner-on", owner=True, measurement=foreground_workload())
        self.assertEqual(result, 0, owner_details(report))
        self.assertTrue(report["refreshRate"]["firstShutdown"]["shutdownRequested"])
        self.assertTrue(report["cleanup"]["shutdownRequested"])
        self.assert_clean()

    def test_shutdown_reply_can_precede_slow_app_exit(self):
        result, report = self.run_fake("owner-slow-exit", owner=True, measurement=foreground_workload())
        self.assertEqual(result, 0, owner_details(report))
        self.assertTrue(report["refreshRate"]["firstShutdown"]["shutdownRequested"])
        self.assertTrue(report["cleanup"]["shutdownRequested"])
        self.assert_clean()

    def test_driver_timeout_includes_owner_wait_and_shrinks_with_remaining_time(self):
        for prepare in (False, True):
            with self.subTest(prepare=prepare):
                self.report.unlink(missing_ok=True)
                elapsed = 0
                budgets = []

                def advance(seconds):
                    nonlocal elapsed
                    elapsed += seconds

                def driver(cmd, *, timeout, **kwargs):
                    budgets.append((elapsed, timeout))
                    if len(budgets) == 1:
                        advance(1)
                        return subprocess.CompletedProcess(cmd, 0, '{"ok":true,"value":{"state":"running"}}')
                    raise subprocess.TimeoutExpired(cmd, timeout)

                clock = SimpleNamespace(monotonic=lambda: elapsed, sleep=advance)
                with (patch.object(qa, "time", clock), redirect_stderr(StringIO()),
                      patch.object(qa.PrivateEndpoint, "available", return_value=True),
                      patch.object(qa.subprocess, "run", driver),
                      patch.object(qa, "stop", return_value={"exited": True})):
                    qa.run(self.report, {}, lambda home: SimpleNamespace(poll=lambda: None), temp_root=self.root,
                           timeout=1, owner=True, owner_wait=2, prepare=(lambda: advance(30)) if prepare else None)
                self.assertTrue(budgets)
                start, initial = budgets[0]
                self.assertEqual(initial, 3)
                self.assertEqual(len(budgets), 2)
                now, remaining = budgets[1]
                self.assertAlmostEqual(remaining, initial - (now - start))
                self.assertIn("Driver timed out during webview-ready", json.loads(self.report.read_text())["error"])

    def test_owner_allows_pending_cadence_and_refresh_transitions(self):
        call = qa.PrivateEndpoint.call
        delayed = []

        def advance_next_poll(stage, seconds):
            delayed.append(stage)
            # Skip only the pending poll's sleep. Keep real process and socket timeouts.
            now, sleep = qa.time.monotonic, qa.time.sleep

            def advance(_):
                qa.time.sleep = sleep
                qa.time.monotonic = lambda: now() + seconds

            qa.time.sleep = advance

        def pending_once(endpoint, budget, *, script=None, roll=None):
            reply = call(endpoint, budget, script=script, roll=roll)
            if script and "intervalsMs" in reply and not delayed:
                advance_next_poll("cadence", 5)
                return {"state": "running"}
            if roll != {"action": "state"} or not reply["apply"]:
                return reply
            event = reply["apply"]["source"], reply["apply"]["outcome"]
            if event == ("menu", "off") and "restore" not in delayed:
                advance_next_poll("restore", 4)
            elif event == ("menu", "on") and "restore" in delayed and "save" not in delayed:
                advance_next_poll("save", 4)
            elif event == ("startup", "on") and "startup" not in delayed:
                advance_next_poll("startup", 6)
            else:
                return reply
            return {**reply, "apply": None}

        with patch.object(qa.PrivateEndpoint, "call", pending_once):
            result, report = self.run_fake("owner-on", owner=True, owner_wait=10, timeout=20,
                                           measurement=foreground_workload())
        self.assertEqual(result, 0, owner_details(report))
        self.assertEqual(delayed, ["cadence", "restore", "save", "startup"])
        self.assertGreaterEqual(self.owner_elapsed, 19)
        self.assertEqual(report["refreshRate"]["samples"]["restoredOff"]["status"], "pass")
        self.assertEqual((report["refreshRate"]["savedOn"]["apply"] or {}).get("outcome"), "on")
        self.assert_clean()

    def test_hidden_cleanup_rejects_a_socket_that_never_became_private(self):
        result, report = self.run_fake("unsafe-mode", timeout=0.1)
        self.assertEqual(result, 1)
        self.assertIn("Unsafe private QA home or socket", report["error"])
        cleanup = report["cleanup"]
        self.assertIn("Unsafe private QA home or socket", cleanup["error"])
        self.assertNotIn("shutdownRequested", cleanup)
        self.assertTrue(cleanup["exited"])
        self.assertTrue(cleanup["homeRemoved"])
        self.assert_clean()

    def test_timeout_keeps_last_stage_and_shuts_down(self):
        timeout = 3
        call = qa.PrivateEndpoint.call

        def expire_after_baseline(endpoint, budget, **kwargs):
            reply = call(endpoint, budget, **kwargs)
            if reply.get("stage") == "raf-baseline":
                # Expire between polls so the next driver can't race the runner's deadline.
                now = qa.time.monotonic
                qa.time.monotonic = lambda: now() + timeout
            return reply

        with patch.object(qa.PrivateEndpoint, "call", expire_after_baseline):
            result, report = self.run_fake("timeout", timeout=timeout)
        self.assertEqual(result, 1)
        self.assertRegex(report["error"], r"^Timed out during raf-baseline")
        self.assertTrue(self.trace.with_suffix(".json.shutdown").exists())
        self.assert_clean()

    def test_waits_for_webview_readiness_before_seeding(self):
        result, report = self.run_fake("startup-disconnect")
        self.assertEqual(result, 2)
        self.assertEqual(report["seed"], SEED)
        self.assertEqual(report["status"], "blocked")
        self.assertEqual(report["viewReadinessRetries"], 1)
        self.assert_clean()

    def test_driver_disconnect_during_seed_is_not_retried(self):
        result, report = self.run_fake("seed-disconnect")
        self.assertEqual(result, 1)
        self.assertNotIn("seed", report)
        self.assertIn("sending half is closed", report["error"])
        self.assert_clean()

    def test_missing_shutdown_acknowledgment_times_out_after_slow_driver_startup(self):
        with self.delayed_driver("if '--shutdown' in sys.argv:\n    time.sleep(0.35)"):
            result, report = self.run_fake("no-ack")
        cleanup = report["cleanup"]
        self.assertTrue(self.trace.with_suffix(".json.shutdown").exists())
        self.assertEqual(result, 1)
        self.assertNotIn("shutdownRequested", cleanup)
        self.assertRegex(cleanup["error"], r"timed out after 0\.15 seconds")
        self.assertTrue(cleanup["exited"])
        self.assertTrue(cleanup["homeRemoved"])
        self.assert_clean()

    def test_forced_teardown_invalidates_run_and_removes_home_after_exit(self):
        result, report = self.run_fake("hang")
        self.assertTrue(report["cleanup"]["shutdownRequested"])
        self.assertTrue(report["cleanup"]["exited"])
        self.assertEqual(result, 1)
        self.assertIn("deadline", report["cleanup"]["error"])
        self.assertTrue(report["cleanup"]["homeRemoved"])
        self.assert_clean()

    def test_unconfirmed_exit_retains_the_private_home(self):
        with patch.object(qa, "stop", return_value={"exited": False, "homeRemoved": False, "error": "permission denied"}):
            result, report = self.run_fake("blocked")
        home = Path(json.loads(self.trace.read_text())["home"])
        self.assertEqual(result, 1)
        self.assertEqual(report["status"], "failed")
        self.assertFalse(report["cleanup"]["homeRemoved"])
        self.assertEqual(report["cleanup"]["retainedHome"], str(home))
        self.assertTrue(home.is_dir())

    def test_startup_waits_for_socket_chmod_before_contact(self):
        result, report = self.run_fake("slow-chmod")
        self.assertEqual(result, 2, report.get("error"))
        self.assertEqual(report["status"], "blocked")
        self.assertTrue(report["cleanup"]["shutdownRequested"])
        self.assert_clean()

    def test_unsafe_socket_mode_fails_at_the_startup_deadline_without_contact(self):
        elapsed = 0

        def advance(seconds):
            nonlocal elapsed
            elapsed += seconds
            self.assertLess(elapsed, 16, "startup exceeded its deadline")

        def launch(home):
            path = home / ".qa-driver/control.sock"
            path.parent.mkdir(mode=0o700)
            server.bind(str(path))
            path.chmod(0o755)
            return SimpleNamespace(poll=lambda: None)

        clock = SimpleNamespace(monotonic=lambda: elapsed, sleep=advance)
        with (socket.socket(socket.AF_UNIX) as server, patch.object(qa, "time", clock),
              redirect_stderr(StringIO()), patch.object(qa, "stop", return_value={"exited": True}),
              patch.object(qa.subprocess, "run") as client):
            result = qa.run(self.report, {}, launch, temp_root=self.root, owner=True)
        client.assert_not_called()
        self.assertEqual(result, 1)
        self.assertIn("Unsafe private QA home or socket", json.loads(self.report.read_text())["error"])
        self.assertAlmostEqual(elapsed, 15, delta=0.051)

    def test_startup_only_waits_for_the_mode_of_an_owned_socket(self):
        endpoint = qa.PrivateEndpoint(self.root)
        path = endpoint.path
        path.parent.mkdir(mode=0o700)

        def refused():
            with self.assertRaisesRegex(ValueError, "Unsafe private QA home or socket"):
                endpoint.available(starting=True)

        path.touch()
        refused()
        path.unlink()
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(str(path))
            path.chmod(0o755)
            path.parent.chmod(0o755)
            refused()
            path.parent.chmod(0o700)
            lstat = Path.lstat
            foreign = SimpleNamespace(st_mode=path.lstat().st_mode, st_uid=os.getuid() + 1)
            with patch.object(Path, "lstat", lambda p: foreign if p == path else lstat(p)):
                refused()
            self.assertFalse(endpoint.available(starting=True))
            self.assertIsNone(endpoint.identity)
            with self.assertRaisesRegex(ValueError, "Unsafe private QA home or socket"):
                endpoint.available()

    def test_socket_mode_change_after_acceptance_is_rejected_immediately(self):
        endpoint = qa.PrivateEndpoint(self.root)
        endpoint.path.parent.mkdir(mode=0o700)
        with socket.socket(socket.AF_UNIX) as server, patch.object(qa.subprocess, "run") as client:
            server.bind(str(endpoint.path))
            endpoint.path.chmod(0o600)
            self.assertTrue(endpoint.available())
            endpoint.path.chmod(0o755)
            with self.assertRaisesRegex(ValueError, "Unsafe private QA home or socket"):
                endpoint.available(starting=True)
            with self.assertRaisesRegex(ValueError, "Unsafe private QA home or socket"):
                endpoint.call(1)
            client.assert_not_called()

    def test_symlink_endpoint_is_never_contacted(self):
        result, report = self.run_fake("unsafe")
        self.assertEqual(result, 1)
        self.assertRegex(report["error"], "socket")
        self.assertFalse(self.trace.with_suffix(".json.shutdown").exists())
        self.assert_clean()

    def test_existing_report_is_preserved(self):
        self.report.write_text("owner file")
        with self.assertRaises(FileExistsError):
            qa.run(self.report, {}, lambda _: self.fail("launched with existing report"), temp_root=self.root)
        self.assertEqual(self.report.read_text(), "owner file")

    def test_ambient_qa_modes_cannot_change_the_roll_runner(self):
        names = ("QA_PRESENT", "QA_ROLL_HAND_CHECK", "GROOVIQ_QA_PRESENT", "GROOVIQ_QA_ROLL_PLACEMENT",
                 "QA_STEP_FRAMES", "GROOVIQ_QA_STEP_FRAMES")
        with patch.dict(os.environ, dict.fromkeys(names, "1")):
            env = qa.qa_environment(self.root)
        self.assertTrue(set(names).isdisjoint(env))

    def test_qa_launcher_refuses_unarmed_or_unsafe_presentation_before_lookup(self):
        app = self.root / "absent.app"
        script = Path(__file__).with_name("qa-app.sh")
        master, tty = pty.openpty()
        try:
            for arm, home in (("0", self.root), ("1", self.root / "missing"), ("1", self.root)):
                self.root.chmod(0o755)
                env = dict(os.environ, APP=str(app), QA_PRESENT="1", QA_AUTOMATION="1",
                           QA_ROLL_HAND_CHECK=arm, GROOVIQ_AUDIO="null", QA_HOME=str(home), TMPDIR="/tmp")
                result = subprocess.run(["sh", script], env=env, text=True, capture_output=True,
                                        stdin=tty, timeout=2)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("QA presentation refused", result.stderr)
                if home == self.root and arm == "1" and sys.platform == "darwin":
                    self.assertIn("mode 0700", result.stderr)
        finally:
            os.close(tty)
            os.close(master)

    def test_qa_launcher_refuses_an_armed_nonterminal(self):
        env = dict(os.environ, APP=str(self.root / "absent.app"), QA_HOME=str(self.root), TMPDIR="/tmp",
                   QA_PRESENT="1", QA_AUTOMATION="1", QA_ROLL_HAND_CHECK="1", GROOVIQ_AUDIO="null")
        result = subprocess.run(["sh", Path(__file__).with_name("qa-app.sh")], stdin=subprocess.DEVNULL,
                                env=env, text=True, capture_output=True, timeout=2)
        self.assertEqual(result.returncode, 2)
        self.assertIn("in a terminal", result.stderr)

    def test_owner_build_failure_still_publishes_and_does_not_launch(self):
        def prepare():
            raise RuntimeError("fake build failed")

        result = qa.run(self.report, {}, lambda _: self.fail("launched after a build failure"),
                        prepare=prepare, owner=True)
        report = json.loads(self.report.read_text())
        self.assertEqual(result, 1)
        self.assertEqual(report["status"], "failed")
        self.assertEqual(report["presentation"], "owner-visible")
        self.assertIn("fake build failed", report["error"])
        self.assertFalse(report["physicalRefreshQualified"])

    def test_clean_launcher_exit_does_not_override_a_denied_group_probe(self):
        for returncode in (None, 1, 0):
            with self.subTest(returncode=returncode):
                child = SimpleNamespace(pid=1234, returncode=returncode, poll=lambda: returncode)
                with patch.object(qa.os, "killpg", side_effect=PermissionError(1, "Operation not permitted")):
                    self.assertTrue(qa.group_alive(child))

    def test_owner_preflight_refuses_high_load_before_checking_processes(self):
        with (patch.object(qa.os, "getloadavg", return_value=(12.01, 5, 5)),
              patch.object(qa.subprocess, "run") as probe):
            with self.assertRaisesRegex(ValueError, "load.*12"):
                qa.owner_preflight()
            probe.assert_not_called()

    def test_owner_preflight_refuses_installed_grooviq_and_unknown_process_state(self):
        for returncode, message in ((0, "installed Grooviq is running"), (2, "Could not check"), (1, None)):
            with (self.subTest(returncode=returncode), patch.object(qa.os, "getloadavg", return_value=(12, 7, 5)),
                  patch.object(qa.subprocess, "run") as probe):
                probe.return_value = SimpleNamespace(returncode=returncode)
                if message:
                    with self.assertRaisesRegex(ValueError, message):
                        qa.owner_preflight()
                else:
                    qa.owner_preflight()
                args = probe.call_args.args[0]
                self.assertEqual(args[:2], ["/usr/bin/pgrep", "-f"])
                app = "/Applications/Grooviq.app/Contents/MacOS/grooviq"
                self.assertRegex(app, args[2])
                self.assertNotRegex("/tmp/Grooviq QA Roll.app/Contents/MacOS/grooviq", args[2])

    def run_fake_owner_command(self, *, terminal, preflight):
        output, error = StringIO(), StringIO()
        output.isatty = lambda: terminal
        app = self.root / "fake.app"
        with (patch.object(qa, "SCRIPTS", self.root / "scripts"), patch.object(qa.sys, "platform", "darwin"),
              patch.object(qa.sys, "stdin", SimpleNamespace(isatty=lambda: terminal)),
              patch.object(qa, "owner_preflight", side_effect=preflight),
              patch.object(qa, "source_snapshot", return_value={"sourceSha": "a" * 40}),
              patch.object(qa, "build_hand_bundle", return_value=app) as build,
              patch.object(qa, "bundle_identity", return_value=(app, "b" * 64)),
              patch.object(qa, "launch_qa_app", side_effect=AssertionError("Unexpected launch")) as launch,
              redirect_stdout(output), redirect_stderr(error)):
            result = qa.owner_hand_check()
        launch.assert_not_called()
        report_path, = self.root.glob("target/qa-roll-hand/reports/hand-*/report.json")
        return result, json.loads(report_path.read_text()), error.getvalue(), build.call_count

    def test_owner_rechecks_preflight_after_the_build_and_refuses_launch(self):
        reason = "The installed Grooviq is running"
        result, report, error, builds = self.run_fake_owner_command(
            terminal=True, preflight=[None, ValueError(reason)],
        )
        self.assertEqual(builds, 1)
        self.assertEqual(result, 1)
        self.assertEqual(report["status"], "failed")
        self.assertIn(reason, report["error"])
        self.assertIn(reason, error)

    def test_owner_command_refuses_nonterminal_before_build(self):
        result, report, error, builds = self.run_fake_owner_command(terminal=False, preflight=[])
        self.assertEqual(builds, 0)
        self.assertEqual(result, 1)
        self.assertIn("macOS terminal", report["error"])
        self.assertIn("macOS terminal", error)

    def test_cadence_can_pass_when_the_roll_does_not_deliver_frames(self):
        result, report = self.run_fake("owner-on", owner=True)
        self.assertEqual(result, 2, owner_details(report))
        self.assertEqual(report["refreshRate"]["status"], "pass")
        self.assertFalse(report["physicalRefreshQualified"])
        self.assertTrue(json.loads(self.trace.with_suffix(".json.measure").read_text())["owner"])
        self.assert_clean()

    def test_owner_rejects_early_toggle_before_prompt(self):
        result, report = self.run_fake("owner-early", owner=True)
        self.assertEqual(result, 2, owner_details(report))
        self.assertIn("before", report["refreshRate"].get("reason", ""), owner_details(report))
        self.assertFalse(self.trace.with_suffix(".json.prompt").exists())
        self.assert_clean()

    def test_apply_requested_before_prompt_cannot_count_if_it_completes_afterward(self):
        result, report = self.run_fake("owner-before-prompt", timeout=5, owner=True, owner_wait=2)
        self.assertEqual(result, 2, owner_details(report))
        self.assertIn("before the prompt", report["refreshRate"].get("reason", ""), owner_details(report))
        self.assertFalse(self.trace.with_suffix(".json.measure").exists())
        self.assert_clean()

    def test_requires_fresh_owner_apply(self):
        owner_wait = 2
        result, report = self.run_fake("owner-stale", owner=True, owner_wait=owner_wait)
        self.assertEqual(result, 2, owner_details(report))
        self.assertLess(self.owner_elapsed, owner_wait + 1)
        self.assertIn("fresh", report["refreshRate"].get("reason", ""), owner_details(report))
        self.assertFalse(self.trace.with_suffix(".json.measure").exists())
        self.assert_clean()

    def test_restored_off_cannot_apply_after_its_six_second_deadline(self):
        call = qa.PrivateEndpoint.call
        delayed = False

        def late_restore(endpoint, budget, *, script=None, roll=None):
            nonlocal delayed
            reply = call(endpoint, budget, script=script, roll=roll)
            if not delayed and roll == {"action": "state"} and (reply.get("apply") or {}).get("outcome") == "off":
                delayed = True
                now = qa.time.monotonic
                qa.time.monotonic = lambda: now() + 7
                return {**reply, "apply": None}
            return reply

        with patch.object(qa.PrivateEndpoint, "call", late_restore):
            result, report = self.run_fake("owner-on", timeout=20, owner=True, measurement=foreground_workload())
        self.assertTrue(delayed, owner_details(report))
        self.assertEqual(result, 2, owner_details(report))
        self.assertEqual(report["refreshRate"]["stage"], "restored-off")
        self.assertIn("No fresh applied-off", report["refreshRate"]["reason"])
        self.assert_clean()

    def test_extra_apply_events_cannot_replace_the_single_owner_transition(self):
        result, report = self.run_fake("owner-extra-apply", timeout=5, owner=True, owner_wait=2)
        self.assertEqual(result, 2, owner_details(report))
        self.assertIn("Unexpected menu refresh apply event", report["refreshRate"].get("reason", ""),
                      owner_details(report))
        self.assertFalse(self.trace.with_suffix(".json.measure").exists())
        self.assert_clean()

    def test_unsupported_display_uses_only_the_owner_prompt_window(self):
        owner_wait = 2
        result, report = self.run_fake("owner-60hz-display", timeout=30, owner=True, owner_wait=owner_wait)
        self.assertEqual(result, 2, owner_details(report))
        self.assertIn("No stable", report["refreshRate"].get("reason", ""), owner_details(report))
        # Allow one display poll plus cleanup on the simulated clock.
        self.assertGreaterEqual(self.owner_elapsed, owner_wait - 0.1)
        self.assertLess(self.owner_elapsed, owner_wait + 1)
        self.assertFalse(self.trace.with_suffix(".json.prompt").exists())
        self.assert_clean()

    def test_invalid_baseline_cannot_prompt_the_owner_or_qualify(self):
        for mode, reason in (("owner-wrong-default", "60 Hz"), ("owner-lost-focus", "focus"),
                             ("owner-other-display", "display"), ("owner-transient-blur", "focus"),
                             ("owner-mid-sample-epoch", "window moved"),
                             ("owner-mid-sample-apply", "apply event changed"),
                             ("owner-unstable-baseline", "No stable")):
            with self.subTest(mode=mode):
                result, report = self.run_fake(mode, owner=True)
                self.assertEqual(result, 2, owner_details(report))
                self.assertIn(reason, report["refreshRate"].get("reason", ""), owner_details(report))
                self.assertFalse(self.trace.with_suffix(".json.prompt").exists())
                self.assert_clean()
                self.report.unlink()

    def test_warns_when_webkit_feature_is_unavailable(self):
        result, report = self.run_fake("owner-unavailable", owner=True)
        self.assertEqual(result, 2, owner_details(report))
        self.assertIn("fake WebKit", report["refreshRate"].get("reason", ""), owner_details(report))
        self.assert_clean()

    def test_successful_owner_run_measures_every_cadence_and_preserves_roll_budget(self):
        result, report = self.run_fake("owner-on", timeout=8, owner=True, owner_wait=2,
                                       measurement=foreground_workload())
        self.assertEqual(result, 0, owner_details(report))
        self.assertEqual(report["frameBudget"]["status"], "pass")
        self.assertEqual(report["refreshRate"]["status"], "pass")
        stages = report["refreshRate"]["samples"]
        self.assertEqual([round(s["observedHz"]) for s in stages.values()], [60, 120, 60, 120])
        self.assertNotEqual(stages["ownerOn"]["before"]["pid"], stages["startupOn"]["before"]["pid"])
        self.assertEqual(json.loads(self.trace.with_suffix(".json.relaunch").read_text())["displayId"], 123)
        self.assert_clean()

    def test_owner_on_cadence_failure_still_measures_roll_and_startup(self):
        result, report = self.run_fake("owner-capped-on", timeout=8, owner=True, owner_wait=2,
                                       measurement=foreground_workload())
        self.assertEqual(result, 2, owner_details(report))
        self.assertEqual(report["rollStatus"], "measured")
        self.assertEqual(report["frameBudget"]["status"], "pass")
        self.assertEqual(report["refreshRate"]["status"], "unqualified")
        samples = report["refreshRate"]["samples"]
        self.assertEqual(samples["ownerOn"]["status"], "unqualified")
        self.assertAlmostEqual(samples["ownerOn"]["observedHz"], 60)
        self.assertEqual(samples["startupOn"]["status"], "pass")
        self.assert_clean()

    def test_window_epoch_change_during_roll_rejects_only_the_roll_budget(self):
        result, report = self.run_fake("owner-workload-epoch", timeout=8, owner=True, owner_wait=2,
                                       measurement=foreground_workload())
        self.assertEqual(result, 2, owner_details(report))
        self.assertEqual(report["rollStatus"], "unqualified")
        self.assertFalse(report["physicalRefreshQualified"])
        self.assertIn("window moved", report["frameBudget"]["reason"])
        self.assertEqual(report["refreshRate"]["status"], "pass")
        self.assert_clean()

    def test_interrupted_roll_continuity_read_cannot_publish_passing_budget(self):
        call = qa.PrivateEndpoint.call
        failures = (
            (subprocess.TimeoutExpired("qa-driver.py", 0.1), "timed out during roll-workload"),
            (KeyboardInterrupt(), "Interrupted"),
        )
        for failure, reason in failures:
            with self.subTest(failure=type(failure).__name__):
                def interrupted(endpoint, budget, *, script=None, roll=None):
                    if roll == {"action": "state"} and self.trace.with_suffix(".json.measure").exists():
                        raise failure
                    return call(endpoint, budget, script=script, roll=roll)

                with patch.object(qa.PrivateEndpoint, "call", interrupted):
                    result, report = self.run_fake("owner-on", timeout=8, owner=True, owner_wait=2,
                                                   measurement=foreground_workload())
                self.assertEqual(result, 1, owner_details(report))
                self.assertEqual(report["status"], "failed")
                self.assertIn(reason, report["error"])
                self.assertEqual(report["rollStatus"], "unqualified")
                self.assertIn("evidence", report)
                self.assertNotIn("displayAfter", report)
                self.assertEqual(report["frameBudget"]["status"], "unqualified")
                self.assertIn(reason, report["frameBudget"].get("reason", ""))
                self.assertFalse(report["physicalRefreshQualified"])
                self.assert_clean()

    def test_later_refresh_failures_preserve_passing_roll_result(self):
        for mode, reason in (("owner-wrong-restored", "60 Hz"), ("owner-missing-startup", "startup"),
                             ("owner-stale-endpoint", "endpoint"), ("owner-placement-error", "restore")):
            with self.subTest(mode=mode):
                result, report = self.run_fake(mode, timeout=13, owner=True, owner_wait=2,
                                               measurement=foreground_workload())
                self.assertEqual(result, 2, owner_details(report))
                self.assertEqual(report["frameBudget"]["status"], "pass")
                self.assertNotIn("reason", report["frameBudget"])
                self.assertTrue(report["physicalRefreshQualified"])
                self.assertEqual(report["evidence"]["phases"]["move"]["commit"]["changed"], 1000)
                self.assertIn(reason, report["refreshRate"].get("reason", ""), owner_details(report))
                self.assert_clean()
                self.report.unlink()

    def test_startup_requires_a_new_process_and_matching_native_apply_and_checkmark(self):
        for mode, reason in (("owner-startup-old-pid", "new native process"),
                             ("owner-startup-menu", "Unexpected startup refresh apply event"),
                             ("owner-startup-off", "Unexpected startup refresh apply event"),
                             ("owner-startup-unticked", "fresh startup apply")):
            with self.subTest(mode=mode):
                result, report = self.run_fake(mode, timeout=13, owner=True, owner_wait=2,
                                               measurement=foreground_workload())
                self.assertEqual(result, 2, owner_details(report))
                self.assertEqual(report["refreshRate"]["status"], "unqualified")
                self.assertIn(reason, report["refreshRate"].get("reason", ""), owner_details(report))
                self.assertNotIn("startupOn", report["refreshRate"]["samples"])
                self.assertEqual(report["frameBudget"]["status"], "pass")
                self.assert_clean()

    def test_unconfirmed_first_exit_neither_relaunches_nor_deletes_the_live_home(self):
        stuck = {"exited": False, "homeRemoved": False, "error": "app is still running"}
        with patch.object(qa, "stop", return_value=stuck):
            result, report = self.run_fake("owner-live-shutdown", timeout=8, owner=True, owner_wait=2,
                                           measurement=foreground_workload())
        self.assertEqual(result, 1, owner_details(report))
        self.assertEqual(report["frameBudget"]["status"], "pass")
        self.assertIn("shutdown", report["refreshRate"].get("reason", ""), owner_details(report))
        self.assertFalse(self.trace.with_suffix(".json.relaunch").exists())
        home = Path(report["cleanup"]["retainedHome"])
        self.assertTrue(home.is_dir())
        os.kill(json.loads(self.trace.read_text())["pid"], 0)

    def test_unclean_first_exit_with_shutdown_acknowledged_prevents_relaunch(self):
        result, report = self.run_fake("owner-unclean-first-exit", timeout=8, owner=True, owner_wait=2,
                                       measurement=foreground_workload())
        self.assertEqual(result, 2, owner_details(report))
        refresh = report["refreshRate"]
        self.assertIn("clean shutdown", refresh.get("reason", ""), owner_details(report))
        first = refresh["firstShutdown"]
        self.assertTrue(first["exited"])
        self.assertTrue(first["shutdownRequested"])
        self.assertTrue(first["endpointRetired"])
        self.assertIn("status 1", first["error"])
        self.assertFalse(self.trace.with_suffix(".json.relaunch").exists())
        self.assert_clean()

    def test_clean_first_exit_without_shutdown_acknowledgment_prevents_relaunch(self):
        stop = qa.stop

        def exit_without_ack(child, endpoint, grace):
            result = stop(child, endpoint, grace)
            self.assertTrue(result.pop("shutdownRequested", False))
            return result

        with patch.object(qa, "stop", side_effect=exit_without_ack):
            result, report = self.run_fake("owner-on", timeout=8, owner=True, owner_wait=2,
                                           measurement=foreground_workload())
        self.assertEqual(result, 2, owner_details(report))
        first = report["refreshRate"]["firstShutdown"]
        self.assertTrue(first["exited"])
        self.assertTrue(first["endpointRetired"])
        self.assertNotIn("error", first)
        self.assertIn("clean shutdown", report["refreshRate"].get("reason", ""), owner_details(report))
        self.assertFalse(self.trace.with_suffix(".json.relaunch").exists())
        self.assert_clean()

    def test_replaced_home_is_neither_relaunched_nor_removed(self):
        stop = qa.stop

        def replace_home(child, endpoint, grace):
            result = stop(child, endpoint, grace)
            self.assertTrue(result["exited"])
            home = endpoint.home
            home.rename(self.root / "original-home")
            home.mkdir(mode=0o700)
            settings = home / "Library/Application Support" / qa.HAND_ID / "settings.json"
            settings.parent.mkdir(parents=True)
            settings.write_text(json.dumps({"highRefresh": True}))
            (home / "replacement").touch()
            return result

        with patch.object(qa, "stop", side_effect=replace_home):
            result, report = self.run_fake("owner-on", timeout=8, owner=True, owner_wait=2,
                                           measurement=foreground_workload())
        self.assertEqual(result, 1, owner_details(report))
        self.assertFalse(self.trace.with_suffix(".json.relaunch").exists())
        self.assertIn("Private QA home was replaced", report.get("error", ""))
        home = Path(json.loads(self.trace.read_text())["home"])
        self.assertTrue((home / "replacement").is_file())
        self.assertFalse(report["cleanup"]["homeRemoved"])

    def test_owner_requires_the_apps_null_audio_log(self):
        result, report = self.run_fake("owner-no-silence", owner=True)
        self.assertEqual(result, 1, owner_details(report))
        self.assertIn("null audio", report["error"])
        self.assertFalse(self.trace.with_suffix(".json.measure").exists())
        self.assert_clean()

    def test_only_the_qualified_driver_bundle_is_admitted(self):
        app = self.root / "Grooviq.app"
        exe = app / "Contents/MacOS/grooviq"
        exe.parent.mkdir(parents=True)
        (app / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleExecutable": exe.name}))
        exe.write_bytes(b"ordinary Grooviq binary")
        exe.chmod(0o700)
        with self.assertRaisesRegex(ValueError, "qa-driver feature"):
            qa.validate_bundle(app, hashlib.sha256(exe.read_bytes()).hexdigest())
        exe.write_bytes(b"QA requires a private canonical temporary HOME")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            qa.validate_bundle(app, "0" * 64)
        self.assertEqual(qa.validate_bundle(app, hashlib.sha256(exe.read_bytes()).hexdigest()), app)
        with self.assertRaisesRegex(ValueError, "outside Applications"):
            qa.validate_bundle(Path("/Applications/Grooviq.app"), "0" * 64)


class EvidenceTests(unittest.TestCase):
    def test_cadence_allows_rounded_timestamps_and_rejects_mixed_rates(self):
        rounded_120 = {"foregroundLost": False, "intervalsMs": [8, 8, 9] * 20}
        qa.qualify_cadence(rounded_120, 120)
        self.assertEqual(rounded_120["observedHz"], 125)
        mixed = {"foregroundLost": False, "intervalsMs": [1000 / 120] * 32 + [1000 / 60] * 28}
        with self.assertRaisesRegex(qa.HandUnqualified, "near 120 Hz"):
            qa.qualify_cadence(mixed, 120)

    def test_cadence_cannot_pass_with_an_incomplete_sample_at_target_rate(self):
        incomplete = {"foregroundLost": False, "intervalsMs": [1000 / 120] * 59}
        with self.assertRaisesRegex(qa.HandUnqualified, "60 genuine"):
            qa.qualify_cadence(incomplete, 120)

    def test_timer_draws_have_cpu_summary_without_frame_interval_budget(self):
        evidence = workload_evidence()
        self.assertEqual(qa.summarize(evidence, SEED), "measured")
        self.assertEqual(evidence["phases"]["move"]["drawWallMs"]["max"], 2.4)
        self.assertIsNone(evidence["phases"]["move"]["rafIntervalsMs"])

    def test_invalid_or_incomplete_evidence_cannot_report_measured(self):
        for change in (
            lambda e: e["canvas"].update(instances=9999),
            lambda e: e["phases"]["resize"]["commit"].update(after=17),
            lambda e: e["phases"]["move"]["commit"].update(changed=1),
            lambda e: e["phases"]["draw"].update(maxInstances=10000),
            lambda e: e["phases"]["zoom"].update(drawMs=[float("nan")]),
            lambda e: e["phases"]["scroll"].update(intervalsMs=[8.3]),
            lambda e: e["phases"].pop("draw"),
        ):
            with self.subTest(change=change):
                evidence = workload_evidence()
                change(evidence)
                with self.assertRaises(ValueError):
                    qa.summarize(evidence, SEED)

    def test_an_explicitly_unsupported_phase_reports_partial(self):
        evidence = workload_evidence()
        evidence["phases"]["resize"] = {
            "status": "unsupported", "reason": "No usable edge", "drawMs": [], "intervalsMs": [], "forcedDraws": 0,
        }
        self.assertEqual(qa.summarize(evidence, SEED), "partial")

    def test_genuine_hidden_intervals_remain_observations(self):
        evidence = workload_evidence()
        evidence.update(mode="raf", baseline={"windowMs": 400, "delivered": 21, "intervalsMs": [16.7] * 20},
                        idle={"drawMs": [], "intervalsMs": [16.7] * 20, "forcedDraws": 0})
        for phase in evidence["phases"].values():
            phase.update(forcedDraws=0, intervalsMs=[8.3] * 20 + [41.5])
        self.assertEqual(qa.summarize(evidence, SEED), "measured")
        self.assertEqual(evidence["phases"]["move"]["rafIntervalsMs"], {"count": 21, "p95": 8.3, "max": 41.5})
        evidence["phases"]["move"]["forcedDraws"] = 1
        with self.assertRaisesRegex(ValueError, "forced roll callback"):
            qa.summarize(evidence, SEED)

    def test_owner_budget_requires_cadence_all_phases_and_both_limits(self):
        evidence = workload_evidence()
        evidence.update(mode="raf", idle={"intervalsMs": [8.333] * 60},
                        screen={"width": 1512, "height": 982, "dpr": 2})
        for phase in evidence["phases"].values():
            phase.update(forcedDraws=0, intervalsMs=[8.333] * 20)
        self.assertEqual(qa.hand_budget(evidence, "measured")["status"], "pass")
        for flag, target in (("foregroundLost", evidence), ("truncated", evidence["phases"]["move"])):
            target[flag] = True
            self.assertEqual(qa.hand_budget(evidence, "measured")["status"], "unqualified")
            del target[flag]
        self.assertEqual(qa.hand_budget(evidence, "partial")["status"], "unqualified")
        evidence["idle"]["intervalsMs"] = [16.667] * 60
        self.assertEqual(qa.hand_budget(evidence, "measured")["status"], "unqualified")
        evidence["idle"]["intervalsMs"] = [8.333] * 60
        evidence["phases"]["move"]["intervalsMs"].append(18)
        budget = qa.hand_budget(evidence, "measured")
        self.assertTrue(budget["p95Pass"])
        self.assertFalse(budget["maxPass"])
        evidence["phases"]["move"]["intervalsMs"] = [9] * 20
        budget = qa.hand_budget(evidence, "measured")
        self.assertFalse(budget["p95Pass"])
        self.assertTrue(budget["maxPass"])
        evidence["mode"] = "timer-work"
        self.assertEqual(qa.hand_budget(evidence, "measured")["status"], "unqualified")


class ProbeTests(unittest.TestCase):
    def test_cadence_probe_uses_real_timestamps_and_latches_transient_blur(self):
        harness = r"""
const assert = require("node:assert/strict");
const vm = require("node:vm");
for (const mode of ["deliver", "no-frames", "blur"]) {
  const timers = new Map(), frames = new Map(), events = new Map();
  let next = 0, clock = 0;
  const target = {
    addEventListener(name, fn) { events.set(name, fn); },
    removeEventListener(name, fn) {
      assert.equal(events.get(name), fn);
      events.delete(name);
    },
  };
  const page = vm.createContext({
    ...target,
    document: { ...target, visibilityState: "visible", hasFocus: () => true },
    performance: { now: () => clock },
    requestAnimationFrame(fn) { frames.set(++next, fn); return next; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout(fn) { timers.set(++next, fn); return next; },
    clearTimeout(id) { timers.delete(id); },
  });
  page.window = page;
  assert.equal(vm.runInContext("(function() {" + process.argv[1] + "})()", page).state, "armed");
  if (mode === "no-frames") [...timers.values()][0]();
  else {
    while (frames.size) {
      const [id, frame] = frames.entries().next().value;
      frames.delete(id);
      clock += mode === "deliver" && clock < 190 ? 10 : 16.666666;
      if (mode === "blur" && clock > 250) events.get("blur")();
      frame(clock);
      assert.ok(clock < 2500);
    }
  }
  const result = page.__qaRollCadence;
  assert.equal(result.state, "done");
  assert.equal(result.foregroundLost, mode === "blur");
  if (mode === "deliver") {
    assert.equal(result.intervalsMs.length, 60);
    assert.ok(result.intervalsMs.every(ms => Math.abs(ms - 16.666666) < 0.000001));
  } else if (mode === "no-frames") {
    assert.equal(result.intervalsMs.length, 0);
  } else {
    assert.ok(result.intervalsMs.length < 60);
  }
  assert.equal(events.size + timers.size + frames.size, 0);
}
"""
        result = subprocess.run(["node", "-e", harness, qa.CADENCE_PROBE], capture_output=True,
                                text=True, timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_timer_can_step_callbacks_but_no_webgl_draw_means_blocked(self):
        source = Path(__file__).with_name("qa-roll-probe.js")
        # A document with the native scene's wire bytes, no rAF deliveries and no drawing surface.
        # Advance only timers so the real probe's full bounded fallback runs in milliseconds.
        harness = r"""
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const owner = process.argv[2] === "owner";
let clock = 0, next = 0, stepped = 0;
const timers = new Map(), frames = new Map();
const requestAnimationFrame = fn => { frames.set(++next, fn); return next; };
const cancelAnimationFrame = id => frames.delete(id);
const buffer = new ArrayBuffer(16 + 10000 * 24);
const wire = new DataView(buffer);
wire.setUint32(0, 0x314e5147, true);
wire.setUint32(4, 4, true);
wire.setUint32(8, 10000, true);
for (let offset = 16; offset < buffer.byteLength; offset += 24) wire.setUint32(offset + 4, 1, true);
const seed = { generation: 1, patternId: 0, revision: 4, channel: 1, count: 10000 };
class HTMLCanvasElement { getContext() { throw new Error("no canvas"); } }
const getContext = HTMLCanvasElement.prototype.getContext;
const win = vm.createContext({
  AbortController, HTMLCanvasElement, KeyboardEvent: class { }, performance: { now: () => clock },
  document: { querySelector: name => name === ".rack" ? {} : null },
  setTimeout(fn, delay) { timers.set(++next, {fn, at: clock + delay}); return next; },
  clearTimeout(id) { timers.delete(id); },
  requestAnimationFrame, cancelAnimationFrame, addEventListener() {}, removeEventListener() {},
  dispatchEvent() {
    if (frames.size) return;
    const appFrame = () => { stepped++; win.requestAnimationFrame(appFrame); };
    win.requestAnimationFrame(appFrame);
  },
  __TAURI_INTERNALS__: {
    invoke: async command => {
      if (command === "pattern_notes") return buffer;
      assert.equal(command, "project_view");
      return { generation: 1, pattern: { id: 0, steps: 256 }, path: null, channels: [{id: 1}] };
    },
  },
  config: { stage: "measure", seed, owner },
});
win.window = win;
const ack = vm.runInContext("(function() {" + readFileSync(process.argv[1], "utf8") + "\n})()", win);
assert.equal(ack.state, "armed");
const snapshot = () => win.__qaRoll.snapshot("measure");
(async () => {
  for (let n = 0; snapshot().state === "running" && n < 1000; n++) {
    const [id, { fn, at }] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
    timers.delete(id);
    clock = at;
    fn();
    await new Promise(resolve => setImmediate(resolve));
  }
  const result = snapshot();
  assert.equal(result.state, "done", result.reason);
  assert.equal(result.mode, "blocked");
  assert.equal(result.attemptedMode, owner ? undefined : "timer-work");
  assert.equal(result.baseline.delivered, 0);
  assert.equal(stepped > 0, !owner);
  assert.equal(win.requestAnimationFrame, requestAnimationFrame);
  assert.equal(win.cancelAnimationFrame, cancelAnimationFrame);
  assert.equal(HTMLCanvasElement.prototype.getContext, getContext);
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
        for mode in ("owner", "hidden"):
            with self.subTest(mode=mode):
                result = subprocess.run(["node", "-e", harness, str(source), mode], capture_output=True,
                                        text=True, timeout=5)
                self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
