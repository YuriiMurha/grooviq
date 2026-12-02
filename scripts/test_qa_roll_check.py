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
import subprocess
import sys
import tempfile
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

# The launched child owns the socket. It speaks the native driver's response envelope,
# and can independently refuse shutdown or stop answering probe polls.
FAKE = r"""
import json, os, signal, socket, sys
from pathlib import Path
home, mode, trace, measurement = sys.argv[1:]
home = Path(home)
measurement = json.loads(measurement)
owner_on = mode in {"owner-on", "owner-display-changed", "owner-no-silence"}
if owner_on or mode == "owner-unavailable":
    settings = home / "Library/Application Support/io.github.yuriimurha.grooviq.qa-roll/settings.json"
    settings.parent.mkdir(parents=True)
    settings.write_text(json.dumps({"highRefresh": owner_on}))
with open(trace, "w") as f:
    json.dump({"pid": os.getpid(), "home": str(home)}, f)
path = home / ".qa-driver"
path.mkdir(mode=0o700)
sock = path / "control.sock"
if mode == "unsafe":
    sock.symlink_to(home.parent / "foreign.sock")
    signal.pause()
with socket.socket(socket.AF_UNIX) as server:
    server.bind(str(sock))
    sock.chmod(0o600)
    server.listen()
    seed = {"count": 10000, "revision": 4, "patternId": 0, "generation": 1, "channel": 1, "steps": 256}
    startup_disconnected = False
    display_checks = 0
    while True:
        conn, _ = server.accept()
        with conn:
            request = json.loads(conn.makefile("rb").read())
            if request == {"shutdown": True}:
                with open(trace + ".shutdown", "w") as f:
                    f.write("shutdown")
                conn.sendall(b'{"ok":true}')
                if mode != "hang":
                    break
                continue
            script = request["script"]
            if not startup_disconnected and (mode == "startup-disconnect" or
                    (mode == "seed-disconnect" and script.startswith("const config = "))):
                startup_disconnected = True
                conn.sendall(b'{"error":"channel is empty and sending half is closed"}')
                continue
            if script.startswith("const config = "):
                configuration = json.loads(script.split(" = ", 1)[1].split(";\n", 1)[0])
                if configuration.get("stage") == "measure":
                    Path(trace + ".measure").write_text(json.dumps(configuration))
                state = {"state": "armed"}
            elif 'invoke("audio_log")' in script:
                state = {"state": "armed"}
            elif "return window.__qaRollDisplayCheck;" in script:
                display_checks += 1
                refresh = "High refresh rate on: applied" if owner_on else None
                if mode == "owner-unavailable":
                    refresh = "High refresh rate is not available: fake WebKit"
                refresh_id = 3 if mode == "owner-display-changed" and display_checks > 1 else 2
                state = {"state": "done", "visible": True, "focused": True, "silent": mode != "owner-no-silence",
                         "screen": {"width": 1512, "height": 982, "dpr": 2},
                         "refresh": refresh, "refreshEventId": refresh_id if refresh else None}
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
            conn.sendall(json.dumps({"result": json.dumps({"ok": True, "value": state})}).encode())
"""


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="qrc.", dir=Path("/tmp").resolve())
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.report = self.root / "report.json"
        self.trace = self.root / "child.json"

    def run_fake(self, mode, timeout=1.5, *, owner=False, owner_wait=0.25, measurement=None):
        def finish_fake(child):
            if child.poll() is None:
                child.kill()
            child.wait(timeout=2)

        def launch(home):
            child = subprocess.Popen(
                [sys.executable, "-c", FAKE, str(home), mode, str(self.trace), json.dumps(measurement)],
                start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            self.addCleanup(finish_fake, child)
            return child

        result = qa.run(self.report, {"audio": "null"}, launch, temp_root=self.root,
                        timeout=timeout, shutdown_grace=0.15, owner=owner, owner_wait=owner_wait)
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

    def test_timeout_keeps_last_stage_and_shuts_down(self):
        result, report = self.run_fake("timeout", timeout=1.5)
        self.assertEqual(result, 1)
        self.assertIn("raf-baseline", report["error"])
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

    def test_forced_teardown_invalidates_run_and_removes_home_after_exit(self):
        result, report = self.run_fake("hang")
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

    def test_owner_modes_in_ambient_environment_cannot_leak_into_hidden_launch(self):
        names = ("QA_PRESENT", "QA_ROLL_HAND_CHECK", "GROOVIQ_QA_PRESENT")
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

    def test_denied_group_probe_requires_a_clean_launcher_exit(self):
        for returncode, alive in ((None, True), (1, True), (0, False)):
            with self.subTest(returncode=returncode):
                child = SimpleNamespace(pid=1234, returncode=returncode, poll=lambda: returncode)
                with patch.object(qa.os, "killpg", side_effect=PermissionError(1, "Operation not permitted")):
                    self.assertEqual(qa.group_alive(child), alive)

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

    def test_owner_on_still_needs_genuine_frames_and_always_quits(self):
        result, report = self.run_fake("owner-on", owner=True, owner_wait=2)
        self.assertEqual(result, 2)
        self.assertEqual(report["status"], "unqualified")
        self.assertTrue(report["displayBefore"]["savedHighRefresh"])
        self.assertTrue(json.loads(self.trace.with_suffix(".json.measure").read_text())["owner"])
        self.assertFalse(report["physicalRefreshQualified"])
        self.assert_clean()

    def test_owner_waits_for_the_live_menu_and_exits_when_unavailable_or_timed_out(self):
        for mode, reason in (("owner-unavailable", "fake WebKit"), ("owner-off", "before the deadline")):
            with self.subTest(mode=mode):
                result, report = self.run_fake(mode, owner=True)
                self.assertEqual(result, 2)
                self.assertEqual(report["status"], "unqualified")
                self.assertIn(reason, report["frameBudget"]["reason"])
                self.assertFalse(self.trace.with_suffix(".json.measure").exists())
                self.assert_clean()
                self.report.unlink()

    def test_owner_rejects_a_changed_display_after_valid_timing(self):
        evidence = workload_evidence()
        evidence.update(state="done", mode="raf", baseline={"windowMs": 167, "delivered": 21,
                                                               "intervalsMs": [8.333] * 20},
                        idle={"intervalsMs": [8.333] * 60, "drawMs": [], "forcedDraws": 0})
        for phase in evidence["phases"].values():
            phase.update(forcedDraws=0, intervalsMs=[8.333] * 20)
        for mode, qualified in (("owner-on", True), ("owner-display-changed", False)):
            with self.subTest(mode=mode):
                result, report = self.run_fake(mode, owner=True, owner_wait=2, measurement=evidence)
                self.assertEqual(result, 0 if qualified else 2)
                self.assertIs(report["physicalRefreshQualified"], qualified)
                self.assertEqual(report["status"], "measured" if qualified else "unqualified")
                if not qualified:
                    self.assertIn("changed", report["frameBudget"]["reason"])
                self.assert_clean()
                self.report.unlink()

    def test_owner_requires_the_apps_null_audio_log(self):
        result, report = self.run_fake("owner-no-silence", owner=True, owner_wait=2)
        self.assertEqual(result, 1)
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
