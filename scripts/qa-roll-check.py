#!/usr/bin/env python3
"""Run #143 hidden work measurements or the combined #143 and #126 ProMotion hand check."""
import argparse
from contextlib import ExitStack
from datetime import datetime, timezone
import hashlib
import json
import math
import mmap
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import signal
import stat
from statistics import median
import subprocess
import sys
import tempfile
import time

SCRIPTS = Path(__file__).resolve().parent
PHASES = ("move", "draw", "resize", "zoom", "scroll")
EXPECTED_NOTES = 10000
FEATURE_MARKER = b"QA requires a private canonical temporary HOME"
HAND_ID = "io.github.yuriimurha.grooviq.qa-roll"
PLACEMENT_ENV = "GROOVIQ_QA_ROLL_PLACEMENT"
QA_MODE_ENV = (
    "QA_PRESENT", "QA_ROLL_HAND_CHECK", "GROOVIQ_QA_PRESENT", PLACEMENT_ENV,
    "QA_STEP_FRAMES", "GROOVIQ_QA_STEP_FRAMES",
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def bundle_identity(path, *, owner=False):
    raw = path.absolute()
    require("Applications" not in raw.parts, "Use a separate QA bundle outside Applications")
    app = raw.resolve(strict=True)
    require("Applications" not in app.parts and app.suffix == ".app" and app.is_dir(),
            "Use a separate QA .app bundle outside Applications")
    require(not any(c in str(app) for c in "$\r\n"), "Unsafe path for make APP")
    with (app / "Contents/Info.plist").open("rb") as stream:
        info = plistlib.load(stream)
    if owner:
        require(info.get("CFBundleIdentifier") == HAND_ID, "Expected the separate QA Roll bundle")
    exe_name = info["CFBundleExecutable"]
    require(isinstance(exe_name, str) and Path(exe_name).name == exe_name and exe_name not in {"", ".", ".."},
            "Invalid CFBundleExecutable")
    exe = app / "Contents/MacOS" / exe_name
    require(exe.resolve(strict=True) == exe and exe.is_file() and os.access(exe, os.X_OK),
            "QA executable must be a regular executable inside the bundle")
    with exe.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as image:
        require(image.find(FEATURE_MARKER) >= 0, "Executable has no qa-driver feature marker")
        digest = hashlib.sha256(image).hexdigest()
    return app, digest


def validate_bundle(path, expected_hash):
    app, digest = bundle_identity(path)
    require(digest == expected_hash, "Executable does not match the qualified QA SHA-256")
    return app


def summary(samples, *, positive=False, limit=360):
    require(isinstance(samples, list) and len(samples) <= limit, "Invalid sample array")
    require(all(type(s) in (float, int) and math.isfinite(s) and
                (0 < s if positive else 0 <= s) for s in samples), "Invalid timing sample")
    if not samples:
        return None
    ranked = sorted(samples)
    return {"count": len(ranked), "p95": ranked[math.ceil(0.95 * len(ranked)) - 1], "max": ranked[-1]}


def validate_seed(seed):
    fields = ("count", "revision", "patternId", "generation", "channel", "steps")
    require(isinstance(seed, dict) and all(type(seed.get(k)) is int and seed[k] >= 0 for k in fields)
            and seed["count"] == EXPECTED_NOTES and seed["revision"] > 0 and seed["steps"] == 256,
            "Missing a confirmed 10,000-note native seed")


def summarize(evidence, seed):
    validate_seed(seed)
    require(evidence["seed"] == seed, "Measured pattern does not match the native seed")
    mode = evidence["mode"]
    require(mode in {"blocked", "raf", "timer-work"}, "Invalid hidden sampling mode")
    baseline = evidence["baseline"]
    delivered = baseline["delivered"]
    intervals = baseline["intervalsMs"]
    baseline["timing"] = summary(intervals, positive=True)
    require(type(delivered) is int and delivered >= 0 and len(intervals) == max(0, delivered - 1)
            and math.isfinite(baseline["windowMs"]) and baseline["windowMs"] > 0,
            "Invalid genuine rAF baseline")
    baseline["status"] = ("no-frames" if delivered == 0 else
                          "insufficient-frames" if delivered < 21 else "observed")
    if mode == "blocked":
        require(evidence["reason"] and not evidence["phases"], "Missing blocked observation")
        return "blocked"
    require((mode == "raf") == (delivered >= 21), "Sampling mode disagrees with delivered rAF evidence")
    canvas = evidence["canvas"]
    require(canvas["context"] == "webgl2" and canvas["renderer"].strip() and
            canvas["instances"] == EXPECTED_NOTES and canvas["endTick"] == 61440,
            "Missing expected roll WebGL2 scene")
    require(all(0 < canvas[k] < 65536 for k in ("cssWidth", "cssHeight", "width", "height"))
            and 0 < canvas["dpr"] <= 16
            and abs(canvas["width"] - canvas["cssWidth"] * canvas["dpr"]) <= 1
            and abs(canvas["height"] - canvas["cssHeight"] * canvas["dpr"]) <= 1,
            "Invalid roll canvas geometry")
    if mode == "raf":
        idle = evidence["idle"]
        require(len(idle["intervalsMs"]) >= 20 and idle["forcedDraws"] == 0,
                "Missing genuine idle roll cadence")
        idle["rafIntervalsMs"] = summary(idle["intervalsMs"], positive=True)
        idle["drawWallMs"] = summary(idle["drawMs"])
    phases = evidence["phases"]
    require(set(phases) == set(PHASES), "Missing workload phase")
    count, revision = seed["count"], seed["revision"]
    status = "measured"
    for name in PHASES:
        phase = phases[name]
        phase["drawWallMs"] = summary(phase["drawMs"])
        phase["rafIntervalsMs"] = summary(phase["intervalsMs"], positive=True)
        require(mode == "raf" or not phase["intervalsMs"], "Timer-driven callbacks cannot measure frame intervals")
        forced = phase["forcedDraws"]
        require(type(forced) is int and 0 <= forced <= len(phase["drawMs"]) and (mode != "raf" or forced == 0),
                "Invalid forced roll callback count")
        if phase["status"] == "unsupported":
            require(phase["reason"], "Missing unsupported phase reason")
            status = "partial"
            continue
        max_count = count + (12 if name == "draw" else 0)
        require(phase["status"] == "verified" and phase["drawMs"] and
                count <= phase["minInstances"] <= phase["maxInstances"] == max_count,
                f"Missing roll draw callback evidence for {name}")
        require(mode != "raf" or phase["intervalsMs"], f"Missing genuine task intervals for {name}")
        if name in {"zoom", "scroll"}:
            delta = phase["viewDelta"]
            require(math.isfinite(delta["before"]) and math.isfinite(delta["after"])
                    and delta["before"] != delta["after"], f"Unverified {name} view change")
            continue
        commit = phase["commit"]
        require(commit["before"] == revision and commit["after"] > revision,
                f"Missing native revision advance for {name}")
        added, changed = commit["added"], commit["changed"]
        require(
            (name == "move" and added == 0 and 800 <= changed <= 1200)
            or (name == "resize" and added == 0 and 150 <= changed <= 250)
            or (name == "draw" and added == 12 and changed == 0),
            f"Unexpected native note changes for {name}",
        )
        count += added
        require(commit["count"] == count, f"Unexpected native note count for {name}")
        revision = commit["after"]
    return status


def hand_budget(evidence, status):
    if evidence["mode"] != "raf":
        return {"status": "unqualified", "reason": evidence.get("reason", "Workload or genuine rAF evidence is incomplete")}
    idle_ms = median(evidence["idle"]["intervalsMs"])
    task = summary(
        [sample for name in PHASES for sample in evidence["phases"][name]["intervalsMs"]],
        positive=True, limit=360 * len(PHASES),
    )
    budget = {"status": "unqualified", "idleMedianMs": idle_ms, "observedHz": 1000 / idle_ms,
              "p95LimitMs": 1.05 * idle_ms, "maxLimitMs": 2 * idle_ms, "task": task}
    nominal = 1000 / 120
    budget.update(near120Hz=0.95 * nominal <= idle_ms <= 1.05 * nominal,
                  p95Pass=bool(task and task["p95"] <= budget["p95LimitMs"]),
                  maxPass=bool(task and task["max"] <= budget["maxLimitMs"]))
    if evidence.get("foregroundLost") or evidence["idle"].get("truncated") or any(
        phase.get("truncated") for phase in evidence["phases"].values()
    ):
        budget["reason"] = "The QA window lost foreground focus or a sample window reached its limit"
    elif status != "measured":
        budget["reason"] = "Workload evidence is incomplete"
    elif not budget["near120Hz"]:
        budget["reason"] = "Idle cadence was outside 5% of the 120 Hz interval"
    elif not (budget["p95Pass"] and budget["maxPass"]):
        budget["reason"] = "Task intervals exceeded the frame budget"
    else:
        budget["status"] = "pass"
    return budget


class HandUnqualified(RuntimeError):
    pass


def saved_high_refresh(home):
    path = home / "Library/Application Support" / HAND_ID / "settings.json"
    try:
        require(path.resolve(strict=True) == path and path.is_file() and path.stat().st_size <= 32768,
                "Unexpected QA Roll settings path")
        saved = json.loads(path.read_text()).get("highRefresh")
        require(saved is None or type(saved) is bool, "Invalid saved refresh preference")
        return saved
    except FileNotFoundError:
        return None


CADENCE_PROBE = """
const intervalsMs = [];
const foreground = () => document.visibilityState === "visible" && document.hasFocus();
let foregroundLost = !foreground();
let last, frame;
const settle = performance.now() + 200;
const markLost = () => { foregroundLost = true; };
const checkVisibility = () => { if (!foreground()) markLost(); };
window.addEventListener("blur", markLost);
document.addEventListener("visibilitychange", checkVisibility);
window.__qaRollCadence = {state:"running"};
const finish = () => {
  clearTimeout(timer);
  cancelAnimationFrame(frame);
  window.removeEventListener("blur", markLost);
  document.removeEventListener("visibilitychange", checkVisibility);
  checkVisibility();
  window.__qaRollCadence = {state:"done", intervalsMs, foregroundLost};
};
const tick = stamp => {
  checkVisibility();
  if (stamp >= settle) {
    if (last !== undefined && stamp > last) intervalsMs.push(stamp - last);
    last = stamp;
  }
  if (foregroundLost || intervalsMs.length === 60) finish();
  else frame = requestAnimationFrame(tick);
};
const timer = setTimeout(finish, 2500);
frame = requestAnimationFrame(tick);
return {state:"armed"};"""


def display_id(state):
    return (state["placement"] or {}).get("displayId")


def same_window(before, after):
    if not (after["visible"] and after["focused"]):
        raise HandUnqualified("The QA Roll window lost visibility or focus")
    if display_id(after) != display_id(before) or after["pid"] != before["pid"]:
        raise HandUnqualified("The QA Roll window changed display or process")
    if after["windowEpoch"] != before["windowEpoch"]:
        raise HandUnqualified("The QA Roll window moved, resized, or lost focus during the sample")
    if any(after[key] != before[key] for key in ("checked", "configuredOn", "savedHighRefresh", "apply")):
        raise HandUnqualified("The QA Roll refresh preference or apply event changed during the sample")


def qualify_cadence(evidence, hz):
    if evidence["foregroundLost"]:
        raise HandUnqualified("The webview lost visibility or focus during rAF sampling")
    intervals = evidence["intervalsMs"]
    evidence["timing"] = summary(intervals, positive=True, limit=60)
    if len(intervals) != 60:
        raise HandUnqualified("The webview did not deliver 60 genuine rAF intervals")
    nominal = 1000 / hz
    observed = median(intervals)
    evidence["observedHz"] = 1000 / observed
    # Allow timestamp rounding on individual frames while rejecting a mixture of rates.
    near = sum(0.875 * nominal <= interval <= 1.125 * nominal for interval in intervals)
    evidence["intervalsNearTarget"] = near
    if not 0.95 * nominal <= observed <= 1.05 * nominal or near < 54:
        raise HandUnqualified(f"rAF cadence did not settle near {hz} Hz (median {1000 / observed:.1f} Hz)")


class PrivateEndpoint:
    def __init__(self, home):
        self.home = home
        self.path = home / ".qa-driver/control.sock"
        self.identity = None
        self.home_identity = None
        self.check_home()

    def check_home(self):
        meta = self.home.lstat()
        require(stat.S_ISDIR(meta.st_mode) and meta.st_uid == os.getuid()
                and stat.S_IMODE(meta.st_mode) == 0o700, "Unsafe private QA home")
        identity = (meta.st_dev, meta.st_ino)
        require(self.home_identity in (None, identity), "Private QA home was replaced")
        self.home_identity = identity

    def available(self, *, starting=False):
        self.check_home()
        for path, is_kind, mode in (
            (self.path.parent, stat.S_ISDIR, 0o700),
            (self.path, stat.S_ISSOCK, 0o600),
        ):
            try:
                meta = path.lstat()
            except FileNotFoundError:
                return False
            require(is_kind(meta.st_mode) and meta.st_uid == os.getuid(), "Unsafe private QA home or socket")
            if stat.S_IMODE(meta.st_mode) != mode:
                # The native listener binds before chmod. Never relax a previously accepted socket.
                if starting and path == self.path and self.identity is None:
                    return False
                raise ValueError("Unsafe private QA home or socket")
        identity = (meta.st_dev, meta.st_ino)
        require(self.identity in (None, identity), "QA socket was replaced")
        self.identity = identity
        return True

    def call(self, budget, *, script=None, roll=None):
        require(self.available(), "Private QA socket disappeared")
        cmd = [sys.executable, "-I", str(SCRIPTS / "qa-driver.py"), "--home", str(self.home)]
        if roll is not None:
            cmd.extend(["--roll", json.dumps(roll)])
        elif script is None:
            cmd.append("--shutdown")
        else:
            script_path = self.home / "roll-probe.js"
            script_path.write_text(script)
            cmd.extend(["--script", str(script_path)])
        raw = subprocess.run(cmd, env=qa_environment(self.home), capture_output=True, text=True, timeout=budget)
        if raw.returncode:
            raise RuntimeError(f"QA driver: {raw.stderr.strip()[:500] or raw.stdout.strip()[:500]}")
        reply = json.loads(raw.stdout, parse_constant=reject_nonfinite)
        require(reply.get("ok") is True, f"QA script failed: {reply.get('error', 'invalid reply')}")
        return reply["value"] if script is not None or roll is not None else reply


def reject_nonfinite(value):
    raise ValueError(f"Invalid JSON number from QA driver: {value}")


def group_alive(child):
    child.poll()
    try:
        os.killpg(child.pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        # Even a clean launcher exit cannot prove that the entire group is gone.
        return True
    return True


def wait_group(child, seconds):
    end = time.monotonic() + seconds
    while group_alive(child):
        if time.monotonic() >= end:
            return False
        time.sleep(0.025)
    return True


def stop(child, endpoint, grace):
    result = {"exited": False, "homeRemoved": False}
    try:
        if group_alive(child) and endpoint.available():
            endpoint.call(min(3, grace))
            result["shutdownRequested"] = True
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        result["error"] = str(error)
    if wait_group(child, grace):
        result["exited"] = True
        if child.returncode != 0:
            result.setdefault("error", f"Launcher exited with status {child.returncode}")
        return result
    result.setdefault("error", "Owned app exceeded shutdown deadline")
    for how in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(child.pid, how)
        except ProcessLookupError:
            pass
        if wait_group(child, grace):
            result["exited"] = True
            break
    return result


def qa_environment(home):
    env = os.environ.copy()
    for name in ("MAKEFLAGS", "MAKEOVERRIDES", "MFLAGS", "GNUMAKEFLAGS", "MAKEFILES", *QA_MODE_ENV):
        env.pop(name, None)
    # Match the native driver's canonical temporary root even if inherited TMPDIR is long.
    env.update(HOME=str(home), CFFIXED_USER_HOME=str(home), TMPDIR=str(home.parent), GROOVIQ_AUDIO="null")
    return env


def launch_qa_app(app, home, *, owner=False, placement=None):
    env = qa_environment(home)
    with ExitStack() as resources:
        stderr = subprocess.DEVNULL
        if owner:
            env.update(QA_PRESENT="1", QA_ROLL_HAND_CHECK="1")
            log_name = "launcher.stderr"
            if placement is not None:
                env[PLACEMENT_ENV] = json.dumps(placement, allow_nan=False)
                log_name = "launcher-relaunch.stderr"
            stderr = resources.enter_context((home / log_name).open("xb"))
        return subprocess.Popen(
            ["make", "--no-print-directory", "qa-app", f"APP={app}", f"QA_HOME={home}", "QA_AUTOMATION=1"],
            cwd=SCRIPTS.parent, env=env, start_new_session=True,
            stdout=subprocess.DEVNULL, stderr=stderr,
        )


def publish(report_path, report):
    with tempfile.NamedTemporaryFile(mode="w", dir=report_path.parent, prefix=".qa-roll-", delete=False) as file:
        pending = Path(file.name)
        try:
            json.dump(report, file, indent=2, allow_nan=False)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
            # Atomically publish without replacing an existing file.
            os.link(pending, report_path)
        finally:
            pending.unlink()


def run(report_path, provenance, launch, *, temp_root=Path("/tmp"), timeout=125, shutdown_grace=4,
        owner=False, prepare=None, owner_wait=150):
    if os.path.lexists(report_path):
        raise FileExistsError(report_path)
    require(report_path.parent.is_dir(), "Report parent must exist")
    report = {"schema": 1, "presentation": "owner-visible" if owner else "hidden",
              "physicalRefreshQualified": False,
              "frameBudget": {"status": "unqualified"} if owner else "pending-owner-visible",
              "startedAt": datetime.now(timezone.utc).isoformat(), "bundle": provenance, "status": "failed"}
    refresh = {"status": "pending", "samples": {}}
    if owner:
        report["refreshRate"] = refresh
    child = None
    home = None
    cleanup = {"exited": True, "homeRemoved": False}
    endpoint = None
    stage = "private-home"
    end = time.monotonic() + timeout + (owner_wait if owner else 0)

    def budget(deadline=None):
        remaining = min(end, deadline if deadline is not None else end) - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"Timed out during {stage}")
        if child.poll() is not None:
            raise RuntimeError(f"QA launcher exited early ({child.returncode}) during {stage}")
        return min(12, remaining)

    def call(script=None, *, roll=None, deadline=None):
        try:
            return endpoint.call(budget(deadline), script=script, roll=roll)
        except subprocess.TimeoutExpired as error:
            raise TimeoutError(f"Driver timed out during {stage}") from error

    def poll(script, terminal, *, view_readiness=False, deadline=None):
        nonlocal stage
        retry_until = min(end, time.monotonic() + 8)
        while True:
            try:
                result = call(script, deadline=deadline)
            except RuntimeError as error:
                # The socket can listen before WebKit can deliver an evaluation callback.
                if (not view_readiness or time.monotonic() >= retry_until
                        or str(error) != "QA driver: channel is empty and sending half is closed"):
                    raise
                report["viewReadinessRetries"] = report.get("viewReadinessRetries", 0) + 1
                time.sleep(0.15)
                continue
            state = result["state"]
            if state == "failed":
                report["probeFailure"] = result
                raise RuntimeError(result["reason"])
            if state == terminal:
                return result
            require(state == "running", f"Unexpected probe state {state!r}")
            stage = result.get("stage", stage)
            time.sleep(0.75 if owner and terminal == "done" and not view_readiness else 0.15)

    def display_check():
        result = call(roll={"action": "state"})
        result["savedHighRefresh"] = saved_high_refresh(home)
        require(result["silent"] is True, "App log did not confirm the null audio backend")
        if result.get("placementError"):
            raise HandUnqualified(result["placementError"])
        apply = result["apply"]
        if apply and apply["outcome"] == "unavailable":
            refresh["unavailable"] = result
            raise HandUnqualified(apply["message"])
        return result

    def wait_for_default(deadline):
        previous = None
        while time.monotonic() < deadline:
            state = display_check()
            refresh["defaultReadback"] = state
            if (state["checked"] or state["configuredOn"] or state["savedHighRefresh"] is True
                    or state["apply"] is not None):
                raise HandUnqualified("High Refresh Rate changed before the prompt to enable it")
            # A focused window on an ordinary 60 Hz display cannot identify the intended screen.
            if (state["visible"] and state["focused"] and display_id(state)
                    and (state.get("displayMaxHz") or 0) >= 120):
                if previous is not None and all(state[k] == previous[k] for k in ("windowEpoch", "placement", "pid")):
                    return state
                previous = state
            else:
                previous = None
            time.sleep(0.5)
        raise HandUnqualified("No stable, visible, focused 120 Hz capable display before the deadline")

    def wait_for_apply(on, previous, deadline, *, startup=False, prompted_at_ns=None):
        previous_apply = previous["apply"] or {}
        previous_id = previous_apply.get("id", 0)
        ordinal = 1 if startup else previous_apply.get("ordinal", 0) + 1
        source = "startup" if startup else "menu"
        while time.monotonic() < deadline:
            state = display_check()
            refresh["lastTransitionReadback"] = state
            if startup and state["pid"] == previous["pid"]:
                raise HandUnqualified("Relaunch did not produce a new native process")
            if not startup and (state["pid"] != previous["pid"] or display_id(state) != display_id(previous)):
                raise HandUnqualified("The QA Roll window changed display or process during the refresh transition")
            apply = state["apply"]
            if apply and apply["id"] > (0 if startup else previous_id):
                if prompted_at_ns is not None and (apply.get("requestedAtNs") or 0) <= prompted_at_ns:
                    raise HandUnqualified("High Refresh Rate changed before the prompt to enable it")
                if (apply["ordinal"] != ordinal or apply["source"] != source
                        or apply["outcome"] != ("on" if on else "off")):
                    raise HandUnqualified(f"Unexpected {source} refresh apply event")
                if (state["checked"] is on and state["configuredOn"] is on and state["savedHighRefresh"] is on
                        and state["visible"] and state["focused"] and display_id(state) == display_id(previous)):
                    return state
            time.sleep(0.25)
        if startup:
            raise HandUnqualified("Relaunch did not confirm a fresh startup apply, saved-on, and focus on the selected display")
        raise HandUnqualified(f"No fresh applied-{'on' if on else 'off'} on the focused QA Roll window before the deadline")

    def cadence(name, hz, before):
        observation = {"targetHz": hz, "before": before, "status": "pending"}
        refresh["samples"][name] = observation
        deadline = time.monotonic() + 7
        require(call(CADENCE_PROBE, deadline=deadline)["state"] == "armed", "Cadence probe did not arm")
        evidence = poll("return window.__qaRollCadence;", "done", deadline=deadline)
        observation.update(evidence)
        after = display_check()
        observation["after"] = after
        try:
            same_window(before, after)
            qualify_cadence(observation, hz)
        except HandUnqualified as error:
            observation.update(status="unqualified", reason=str(error))
            raise
        observation["status"] = "pass"
        return after

    def measure_roll(seed, *, before=None):
        config = json.dumps({"stage": "measure", "seed": seed, **({"owner": True} if owner else {})})
        require(call(f"const config = {config};\n" + probe)["state"] == "armed", "Measurement did not arm")
        evidence = poll('return window.__qaRoll?.snapshot("measure");', "done")
        report["evidence"] = evidence
        status = summarize(evidence, seed)
        if not owner:
            return status
        require(evidence["mode"] != "timer-work", "Owner check received timer-driven evidence")
        frame_budget = hand_budget(evidence, status)
        after = display_check()
        report["displayAfter"] = after
        same_window(before, after)
        report["frameBudget"] = frame_budget
        return "measured" if frame_budget["status"] == "pass" else "unqualified"

    def wait_for_view(*, already_listening=False):
        deadline = time.monotonic() + 15 if owner else None
        if not already_listening:
            while not endpoint.available(starting=True):
                try:
                    budget(deadline)
                except TimeoutError:
                    # Report a socket still awaiting chmod as unsafe, not missing.
                    endpoint.available()
                    raise
                time.sleep(0.05)
        poll(view_ready, "ready", view_readiness=True, deadline=deadline)

    try:
        if prepare is not None:
            stage = "bundle-build"
            prepare()
            end = time.monotonic() + timeout + (owner_wait if owner else 0)
        home = Path(tempfile.mkdtemp(prefix="gqr.", dir=temp_root.resolve(strict=True)))
        home.chmod(0o700)
        endpoint = PrivateEndpoint(home)
        require(not endpoint.path.parent.exists() and len(os.fsencode(endpoint.path)) < 104,
                "New QA home has a stale or overlong socket path")
        stage = "launch"
        child = launch(home)
        view_ready = ('return {state:!window.__qaRoll && document.readyState === "complete" '
                      '&& typeof window.__TAURI_INTERNALS__?.invoke === "function" '
                      '&& document.querySelector(".rack") ? "ready" : "running"};')
        stage = "webview-ready"
        wait_for_view()
        probe = (SCRIPTS / "qa-roll-probe.js").read_text()
        stage = "seed"
        require(call('const config = {"stage":"seed"};\n' + probe)["state"] == "armed",
                "Seed did not arm")
        seed = poll('return window.__qaRoll?.snapshot("seed");', "seeded")["seed"]
        validate_seed(seed)
        report["seed"] = seed
        stage = "reload"
        require(call('setTimeout(() => location.reload(), 100); return {state:"reloading"};')["state"] == "reloading",
                "Reload did not arm")
        wait_for_view(already_listening=True)
        if not owner:
            stage = "measure"
            report["status"] = measure_roll(seed)
        else:
            stage = "default-off"
            owner_deadline = min(end, time.monotonic() + owner_wait)
            print("Move Grooviq QA Roll to your ProMotion display and click its window. Leave High Refresh Rate off.",
                  flush=True)
            print("Keep the QA window visible and focused. It will quit automatically when finished.", flush=True)
            default_off = wait_for_default(owner_deadline)
            capped = cadence("defaultOff", 60, default_off)
            stage = "owner-on"
            print("Turn on View > High Refresh Rate. Keep the QA window visible and focused.", flush=True)
            prompted_at_ns = time.clock_gettime_ns(time.CLOCK_MONOTONIC)
            refresh["promptedAtNs"] = prompted_at_ns
            on = wait_for_apply(True, capped, owner_deadline, prompted_at_ns=prompted_at_ns)
            report["displayBefore"] = on
            try:
                cadence("ownerOn", 120, on)
            except HandUnqualified as error:
                refresh.update(status="unqualified", reason=str(error), stage=stage)

            stage = "roll-workload"
            try:
                report["rollStatus"] = measure_roll(seed, before=on)
            except (HandUnqualified, ValueError, RuntimeError, KeyError, TypeError) as error:
                report["rollStatus"] = "unqualified"
                report["frameBudget"].update(status="unqualified", reason=str(error))

            stage = "restored-off"
            call(roll={"action": "toggle", "on": False, "displayId": display_id(on),
                       "afterApplyId": on["apply"]["id"]})
            off = wait_for_apply(False, on, min(end, time.monotonic() + 6))
            off = cadence("restoredOff", 60, off)

            stage = "save-on"
            call(roll={"action": "toggle", "on": True, "displayId": display_id(off),
                       "afterApplyId": off["apply"]["id"]})
            saved = wait_for_apply(True, off, min(end, time.monotonic() + 6))
            refresh["savedOn"] = saved

            stage = "shutdown-for-relaunch"
            first_exit = stop(child, endpoint, shutdown_grace)
            first_exit["endpointRetired"] = not os.path.lexists(endpoint.path.parent)
            refresh["firstShutdown"] = first_exit
            if first_exit["exited"]:
                child = None
            else:
                raise RuntimeError("Could not confirm the first QA process group exited after shutdown")
            if first_exit.get("error") or not first_exit.get("shutdownRequested"):
                raise HandUnqualified("The first QA process did not complete a clean shutdown")
            if not first_exit["endpointRetired"]:
                raise HandUnqualified("The old private QA endpoint was not retired")
            endpoint.check_home()
            require(saved_high_refresh(home) is True, "The on preference did not survive shutdown")

            stage = "relaunch"
            if time.monotonic() >= end:
                raise TimeoutError("No time remained to relaunch the QA Roll window")
            endpoint.identity = None
            child = launch(home, placement=saved["placement"])
            wait_for_view()
            stage = "startup-on"
            startup = wait_for_apply(True, saved, min(end, time.monotonic() + 8), startup=True)
            cadence("startupOn", 120, startup)
            if refresh["status"] == "pending":
                refresh["status"] = "pass"
            report["status"] = ("measured" if report["rollStatus"] == "measured" and refresh["status"] == "pass"
                                else "unqualified")
    except HandUnqualified as error:
        report["status"] = "unqualified"
        refresh.setdefault("reason", str(error))
        refresh.setdefault("stage", stage)
        refresh["status"] = "unqualified"
        if "rollStatus" not in report:
            report["frameBudget"].setdefault("reason", str(error))
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, AttributeError,
            subprocess.SubprocessError, KeyboardInterrupt) as error:
        report["error"] = str(error) or "Interrupted"
        report["status"] = "failed"
        if owner and refresh["status"] == "pending":
            refresh.update(status="failed", stage=stage, reason=f"{stage}: {report['error']}")
    finally:
        if child is not None:
            try:
                cleanup = stop(child, endpoint, shutdown_grace)
            except KeyboardInterrupt:
                cleanup = stop(child, endpoint, shutdown_grace)
                report["error"] = "Interrupted during cleanup"
                report["status"] = "failed"
            except OSError as error:
                cleanup = {"exited": False, "homeRemoved": False, "error": str(error)}
        if owner and home is not None and (report["status"] == "failed" or cleanup.get("error")):
            for log, field in (("launcher.stderr", "launcherStderr"), ("launcher-relaunch.stderr", "relaunchStderr")):
                try:
                    with (home / log).open("rb") as stderr:
                        stderr.seek(max(0, os.fstat(stderr.fileno()).st_size - 4000))
                        report[field] = stderr.read(4000).decode(errors="replace").strip()
                except OSError:
                    pass
        if home is not None and cleanup["exited"]:
            try:
                if endpoint is not None:
                    endpoint.check_home()
                shutil.rmtree(home)
                cleanup["homeRemoved"] = True
            except (OSError, ValueError) as error:
                cleanup["error"] = str(error)
        if not cleanup["exited"]:
            cleanup["retainedHome"] = str(home)
        if cleanup.get("error"):
            report["status"] = "failed"
        if owner:
            report.setdefault("rollStatus", "unqualified")
            report["physicalRefreshQualified"] = report["rollStatus"] == "measured"
            if not report["physicalRefreshQualified"]:
                report["frameBudget"]["status"] = "unqualified"
                report["frameBudget"].setdefault("reason", report.get("error", "Roll qualification did not complete"))
        report["cleanup"] = cleanup
        publish(report_path, report)
    if owner and report.get("error"):
        print(report["error"], file=sys.stderr, flush=True)
    return {"measured": 0, "failed": 1, "blocked": 2, "partial": 2, "unqualified": 2}[report["status"]]


def source_snapshot():
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=SCRIPTS.parent, timeout=15)

    return {
        "sourceSha": git("rev-parse", "HEAD").decode().strip(),
        "sourceDirty": bool(git("status", "--porcelain", "--untracked-files=normal")),
        "trackedDiffSha256": hashlib.sha256(git("diff", "--binary", "HEAD", "--")).hexdigest(),
        "probeSha256": hashlib.sha256((SCRIPTS / "qa-roll-probe.js").read_bytes()).hexdigest(),
        "runnerSha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
    }


def build_hand_bundle(cache, log):
    env = os.environ.copy()
    for name in ("MAKEFLAGS", "MAKEOVERRIDES", "MFLAGS", "GNUMAKEFLAGS", "MAKEFILES",
                 "TAURI_CONFIG", "CARGO_BUILD_TARGET", *QA_MODE_ENV):
        env.pop(name, None)
    env.update(CARGO_TARGET_DIR=str(cache), CARGO_BUILD_JOBS="2")
    print(f"Preparing the silent QA bundle. Build log: {log}", flush=True)
    with log.open("xb") as output:
        child = subprocess.Popen(
            ["make", "--no-print-directory", "qa-roll-hand-build"], cwd=SCRIPTS.parent,
            env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            require(child.wait(timeout=1800) == 0, f"QA Roll build failed. See {log}")
        finally:
            if group_alive(child):
                for how in (signal.SIGTERM, signal.SIGKILL):
                    try:
                        os.killpg(child.pid, how)
                    except ProcessLookupError:
                        break
                    if wait_group(child, 3):
                        break
                require(not group_alive(child), f"QA Roll build processes have not exited. See {log}")
    return cache / "release/bundle/macos/Grooviq QA Roll.app"


def owner_preflight():
    load = os.getloadavg()[0]
    require(load <= 12, f"One-minute load is {load:.2f}. Run the QA hand check when it is 12 or lower.")
    installed = (r"^(grooviq|(/System/Volumes/Data)?/(Applications|Users/[^/]+/Applications)/"
                 r"Grooviq[.]app/Contents/MacOS/grooviq)( |$)")
    try:
        probe = subprocess.run(["/usr/bin/pgrep", "-f", installed], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=5)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ValueError("Could not check whether the installed Grooviq is running.") from error
    require(probe.returncode in (0, 1), "Could not check whether the installed Grooviq is running.")
    require(probe.returncode == 1, "The installed Grooviq is running. Quit it before starting the QA hand check.")


def owner_hand_check():
    import fcntl

    cache = SCRIPTS.parent / "target/qa-roll-hand"
    require(cache.resolve() == cache, "QA Roll build and reports require a local, non-symlink cache")
    reports = cache / "reports"
    require(reports.resolve() == reports, "QA Roll report directory must be local and non-symlinked")
    reports.mkdir(parents=True, exist_ok=True)
    report_path = Path(tempfile.mkdtemp(prefix="hand-", dir=reports)) / "report.json"
    log = report_path.with_name("build.log")
    provenance = {"audio": "null", "macOS": platform.mac_ver()[0], "buildLog": str(log)}
    with ExitStack() as resources:
        def prepare():
            require(sys.platform == "darwin" and sys.stdin.isatty() and sys.stdout.isatty(),
                    "Run make qa-roll-hand-check directly in a macOS terminal")
            owner_preflight()
            lock_path = cache / "hand.lock"
            fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            resources.callback(os.close, fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise RuntimeError("The owner hand check is already running") from error
            start = source_snapshot()
            provenance.update(start)
            candidate = build_hand_bundle(cache, log)
            require(source_snapshot() == start, "Checkout changed during QA build")
            app, digest = bundle_identity(candidate, owner=True)
            provenance.update(path=str(app), executableSha256=digest)

        def launch(home, *, placement=None):
            owner_preflight()
            app, digest = bundle_identity(Path(provenance["path"]), owner=True)
            require(digest == provenance["executableSha256"], "QA Roll bundle changed after build")
            return launch_qa_app(app, home, owner=True, placement=placement)

        try:
            return run(report_path, provenance, launch, owner=True, prepare=prepare, timeout=115)
        finally:
            print(f"QA Roll report: {report_path}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hand-check", action="store_true", help="Run the owner-visible check from a macOS terminal")
    parser.add_argument("--app", type=Path, default=os.environ.get("APP"))
    parser.add_argument("--app-sha256", default=os.environ.get("APP_SHA256"))
    parser.add_argument("--source-sha", default=os.environ.get("SOURCE_SHA"))
    parser.add_argument("--report", type=Path, default=os.environ.get("REPORT"))
    args = parser.parse_args()

    def interrupt(_signal, _frame):
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        raise KeyboardInterrupt

    signal.signal(signal.SIGINT, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    if args.hand_check:
        return owner_hand_check()
    require(sys.platform == "darwin", "Native QA requires macOS")
    require(args.report, "REPORT is required")
    report = args.report.parent.resolve() / args.report.name
    require("Applications" not in report.parts and not any(p.endswith(".app") for p in report.parts),
            "REPORT must be outside application bundles and Applications")
    provenance = {"sourceSha": args.source_sha, "executableSha256": args.app_sha256, "audio": "null"}

    def launch(home):
        require(args.app and re.fullmatch(r"[a-f0-9]{64}", args.app_sha256 or "") and
                re.fullmatch(r"[a-f0-9]{40}", args.source_sha or ""),
                "Provide APP and qualified APP_SHA256 and SOURCE_SHA")
        app = validate_bundle(args.app, args.app_sha256)
        return launch_qa_app(app, home)

    return run(report, provenance, launch)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
