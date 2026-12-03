#!/usr/bin/env python3
"""Collect #30 on a reviewed hosted dispatch, or analyze an unpacked artifact."""
import argparse
import difflib
import hashlib
import json
import math
import os
import platform
import re
import shutil
import signal
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path

REPO = "YuriiMurha/grooviq"
REF = "refs/heads/diagnostic/30-live-mixer-current-main-v2"
BASE = "4a7fe86f52ae2f2a3f7fe458ae8dfe1204f61a6a"
MAIN = "90ec14005ecdacf4925ef9a5c455b28f45ef7730"
FILES = {".github/workflows/perf.yml", "scripts/live-mixer-hosted.py"}
TARGETS = {
    ("macOS", "ARM64"): ("aarch64-apple-darwin", "macos", "aarch64", {"arm64", "aarch64"}),
    ("Windows", "X64"): ("x86_64-pc-windows-msvc", "windows", "x86_64", {"amd64", "x86_64"}),
}
RUST = "1.100.0"
ORDER = [(0, "serial"), (0, "pool"), (1, "pool"), (1, "serial")]
DESTINATION_LEVELS = [[1, 2, 3], [4], [0]]
INDEPENDENT_JOBS = len(DESTINATION_LEVELS[0])
JOBS_PER_BLOCK = sum(map(len, DESTINATION_LEVELS))
WARM, MEASURED = 128, 768
CALLBACKS = WARM + MEASURED
BLOCKS = CALLBACKS * 2
PERIOD_NUM, RATE = 128_000_000_000, 48_000
PERIOD_CEILING = (PERIOD_NUM + RATE - 1) // RATE
LOCAL_SHA = "83d8b0e64d7c01d41032d612b79822efb1f1fa499f84d4cd08ae30706e563e75"
LOCAL_FNV = "27ac1bd17b99386b"
BENCH = "tests/golden/benches/live_mixer.rs"
SCHED = "engine/src/rt_workers/mod.rs"
WORKER = "engine/src/rt_workers/worker.rs"
PROCESSOR = "engine/src/processor.rs"
TRACE_MODULE = "engine/src/rt_workers/hosted_trace.rs"
TRACE_FILES = {BENCH, SCHED, WORKER, PROCESSOR, TRACE_MODULE}
PATCH_INPUTS = TRACE_FILES - {TRACE_MODULE}
SAMPLES = ("kick.wav", "snare.wav", "hat.wav", "clap.wav")
COLUMNS = ("seen", "inline", "complete", "faulted", "recovered", "inactive",
           "refused_jobs", "late_claims", "offer_1", "offer_2", "claim_1", "claim_2",
           "early_1", "early_2", "timeout_1", "timeout_2", "return_1", "return_2")
STAGES = ("timing", "trace")
WITNESS = "witness"
WITNESS_REVERBS = 64
MACOS_LOAD_CEILING = 12


def stage_names(runner):
    return (*STAGES, WITNESS) if runner[0] == "Windows" else STAGES


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def dump(path, value):
    pending = path.with_suffix(path.suffix + ".tmp")
    pending.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    pending.replace(path)


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def command(*args, cwd=None):
    return subprocess.check_output(args, cwd=cwd, timeout=30).decode("utf-8").strip()


def identity(env):
    head = env.get("GITHUB_SHA", "")
    target = (env.get("RUNNER_OS"), env.get("RUNNER_ARCH"))
    require(re.fullmatch(r"[a-f0-9]{40}", head) and head == env.get("REVIEW_SHA")
            and env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_REF") == REF
            and env.get("GITHUB_EVENT_NAME") == "workflow_dispatch"
            and env.get("GITHUB_RUN_ATTEMPT") == "1"
            and re.fullmatch(r"[1-9][0-9]*", env.get("GITHUB_RUN_ID", ""))
            and env.get("RUNNER_ENVIRONMENT") == "github-hosted" and target in TARGETS,
            "invalid reviewed hosted run identity")
    return head, target


def source_gate(head, checked_out, parents, base_parents, changes, status):
    require(head == checked_out and parents == BASE and base_parents == MAIN
            and set(changes) == FILES and not status,
            "expected one clean diagnostic commit on the exact approved source with only the allowed files")


def replace(text, old, new):
    require(text.count(old) == 1, f"trace anchor changed: {old!r}")
    return text.replace(old, new)


def instrument(original):
    """Add bounded trace records to verified archived bytes. This source builds only the trace."""
    require(set(original) == PATCH_INPUTS, "unexpected trace input set")
    src = {path: data.decode("utf-8") for path, data in original.items()}
    src[TRACE_MODULE] = TRACE_RUST
    src[PROCESSOR] = replace(src[PROCESSOR], "        let start = self.clock;\n        let end = start + BLOCK as u64;",
                             """        let start = self.clock;
        crate::rt_workers::hosted_trace::begin_block(start / BLOCK as u64);
        let end = start + BLOCK as u64;""")
    src[BENCH] = replace(src[BENCH], "        let captures = modes.map(|mode| run_batch(&reference.scene, mode, run));",
                         """        let mut order = 0;
        let captures = modes.map(|mode| {
            grooviq_engine::rt_workers::hosted_trace::begin_batch(pair * 2 + order);
            order += 1;
            run_batch(&reference.scene, mode, run)
        });""")
    src[BENCH] = replace(src[BENCH], "    Ok(success)\n",
                         """    // Each run_batch has returned and the fake device and pool have been dropped.
    let trace = grooviq_engine::rt_workers::hosted_trace::snapshot();
    println!("{}", json!({"type": "worker_trace", "schema": 1, "rows": trace.0, "overflow": trace.1}));
    Ok(success)
""")
    sched = replace(src[SCHED], "mod worker;\n", "mod worker;\n#[doc(hidden)]\npub mod hosted_trace;\n")
    sched = replace(sched, "        execute_block(&self.pin, self.assigned, self.report, mode, wait_budget)",
                    """        let outcome = execute_block(&self.pin, self.assigned, self.report, mode, wait_budget);
        let row = hosted_trace::row();
        match &outcome {
            BlockOutcome::Complete => hosted_trace::add(row, hosted_trace::COMPLETE, 1),
            BlockOutcome::Faulted { not_run, .. } => {
                hosted_trace::add(row, hosted_trace::FAULTED, 1);
                hosted_trace::add(row, hosted_trace::REFUSED_JOBS, not_run.iter().count() as u32);
            }
            BlockOutcome::Recovered { .. } => hosted_trace::add(row, hosted_trace::RECOVERED, 1),
            BlockOutcome::Inactive => hosted_trace::add(row, hosted_trace::INACTIVE, 1),
        }
        outcome""")
    sched = replace(sched, "    unsafe { &*admitted.jobs.get() }.run(job, slot);",
                    """    unsafe { &*admitted.jobs.get() }.run(job, slot);
    if slot == 0 {
        hosted_trace::add(hosted_trace::row(), hosted_trace::INLINE, 1);
    }""")
    sched = replace(sched, "        generation: ptr::from_ref(admitted),\n        job,",
                    "        generation: ptr::from_ref(admitted),\n        job,\n        trace_row: hosted_trace::row(),")
    sched = replace(sched, "cancel_offer(worker, admitted) {\n                    // No callback",
                    "cancel_offer(worker, admitted, false) {\n                    // No callback")
    sched = replace(sched, "if cancel_offer(worker, admitted) {", "if cancel_offer(worker, admitted, true) {")
    sched = replace(sched, "    for (worker, assignment) in shared.workers.iter().zip(assigned.iter_mut()) {",
                    """    for (index, (worker, assignment)) in shared.workers.iter().zip(assigned.iter_mut()).enumerate() {
            let slot = index + 1;""")
    sched = replace(sched, "cancel_offer(worker, admitted, false)", "cancel_offer(worker, admitted, false, slot)")
    sched = replace(sched, "offer_job(worker, admitted, job);", "offer_job(worker, admitted, job, slot);")
    sched = replace(sched, "fn offer_job<J: Jobs>(worker: &Worker<J>, admitted: &GenerationState<J>, job: JobId) {",
                    """fn offer_job<J: Jobs>(worker: &Worker<J>, admitted: &GenerationState<J>, job: JobId, slot: usize) {
    hosted_trace::slot_event(hosted_trace::row(), hosted_trace::OFFER_1, slot);""")
    sched = replace(sched, """fn cancel_offer<J: Jobs>(worker: &Worker<J>, admitted: &GenerationState<J>) -> bool {
    if !worker.cancel() {
        return false;
    }
""", """fn cancel_offer<J: Jobs>(
    worker: &Worker<J>, admitted: &GenerationState<J>, timeout: bool, slot: usize,
) -> bool {
    if !worker.cancel() {
        return false;
    }
    let kind = if timeout { hosted_trace::TIMEOUT_1 } else { hosted_trace::EARLY_1 };
    hosted_trace::slot_event(hosted_trace::row(), kind, slot);
""")
    sched = replace(sched, "    for (worker, assignment) in shared.workers.iter().zip(assigned) {",
                    "    for (index, (worker, assignment)) in shared.workers.iter().zip(assigned).enumerate() {")
    sched = replace(sched, "cancel_offer(worker, admitted, true)", "cancel_offer(worker, admitted, true, index + 1)")
    sched = replace(sched, "                block.late.push(job);",
                    """                block.late.push(job);
                hosted_trace::add(hosted_trace::row(), hosted_trace::LATE_CLAIMS, 1);""")
    src[SCHED] = sched
    worker = replace(src[WORKER], "    pub(super) job: super::JobId,",
                     "    pub(super) job: super::JobId,\n    pub(super) trace_row: usize,")
    worker = replace(worker, "        let admitted = unsafe { &*command.generation };",
                     """        let admitted = unsafe { &*command.generation };
        super::hosted_trace::slot_event(command.trace_row, super::hosted_trace::CLAIM_1, slot);""")
    worker = replace(worker, "        admitted.done[command.job as usize].store(true, Ordering::Release);",
                     """        super::hosted_trace::slot_event(command.trace_row, super::hosted_trace::RETURN_1, slot);
        admitted.done[command.job as usize].store(true, Ordering::Release);""")
    worker = replace(worker, "        if ready.send(Ok(())).is_ok() {",
                     "        if ready.send(Ok(priority.is_some())).is_ok() {")
    worker = replace(worker, """    })?;
    match initialized.recv() {
        Ok(Ok(())) => Ok(thread),""", """    });
    let thread = thread.inspect_err(|error| {
        super::hosted_trace::setup(slot, "spawn_error", &error.to_string());
    })?;
    match initialized.recv() {
        Ok(Ok(promoted)) => {
            super::hosted_trace::setup(slot, if promoted { "promoted" } else { "normal" }, "");
            Ok(thread)
        }""")
    worker = replace(worker, """            Err(match result {
                Ok(Err(error)) => error,
                _ => io::Error::other("worker exited during startup"),
            })""", """            let error = match result {
                Ok(Err(error)) => error,
                _ => io::Error::other("worker exited during startup"),
            };
            super::hosted_trace::setup(slot, "setup_error", &error.to_string());
            Err(error)""")
    src[WORKER] = worker
    return {path: data.encode("utf-8") for path, data in src.items()}


TRACE_RUST = """// Scratch-only recorder for the #30 harness. No formatting or I/O in render paths.
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering::Relaxed};

""" + "".join(f"pub(crate) const {key.upper()}: usize = {i};\n" for i, key in enumerate(COLUMNS)
              if not key.endswith("_2")) + f"""
const COLUMNS: usize = {len(COLUMNS)};
const BLOCKS: usize = {BLOCKS};
const LIMIT: usize = {len(ORDER)} * BLOCKS;
static BATCH: AtomicUsize = AtomicUsize::new(LIMIT);
static ROW: AtomicUsize = AtomicUsize::new(LIMIT);
static OVERFLOW: AtomicU32 = AtomicU32::new(0);
static ROWS: [[AtomicU32; COLUMNS]; LIMIT] =
    [const {{ [const {{ AtomicU32::new(0) }}; COLUMNS] }}; LIMIT];

pub fn begin_batch(batch: usize) {{
    BATCH.store(batch, Relaxed);
    ROW.store(LIMIT, Relaxed);
}}

pub(crate) fn begin_block(block: u64) {{
    let batch = BATCH.load(Relaxed);
    let row = if batch < {len(ORDER)} && block < BLOCKS as u64 {{
        batch * BLOCKS + block as usize
    }} else {{
        LIMIT
    }};
    ROW.store(row, Relaxed);
    add(row, SEEN, 1);
}}

pub(crate) fn row() -> usize {{
    ROW.load(Relaxed)
}}

pub(crate) fn add(row: usize, column: usize, n: u32) {{
    if let Some(record) = ROWS.get(row) {{
        record[column].fetch_add(n, Relaxed);
    }} else {{
        OVERFLOW.fetch_add(1, Relaxed);
    }}
}}

pub(crate) fn slot_event(row: usize, first: usize, slot: usize) {{
    if matches!(slot, 1 | 2) {{
        add(row, first + slot - 1, 1);
    }} else {{
        OVERFLOW.fetch_add(1, Relaxed);
    }}
}}

pub(crate) fn setup(slot: usize, status: &str, detail: &str) {{
    // spawn()'s caller logs startup results, after the worker's setup handshake.
    eprintln!("TRACE_SETUP {{}} {{slot}} {{status}} {{detail:?}}", BATCH.load(Relaxed));
}}

pub fn snapshot() -> (Vec<[u32; COLUMNS]>, u32) {{
    let rows = ROWS.iter().map(|record| std::array::from_fn(|i| record[i].load(Relaxed))).collect();
    (rows, OVERFLOW.load(Relaxed))
}}
"""


def archive_source(scratch):
    expected = {}
    for entry in subprocess.check_output(
        ["git", "ls-tree", "-r", "-z", BASE], timeout=30
    ).decode("utf-8").split("\0"):
        if not entry:
            continue
        spec, name = entry.split("\t", 1)
        mode, kind, blob = spec.split()
        require(kind == "blob" and mode in ("100644", "100755"), f"unexpected tree entry: {name}")
        expected[name] = blob
    archive = scratch / "approved.tar"
    subprocess.run(["git", "archive", "-o", str(archive), BASE], check=True, timeout=30)
    source = scratch / "source"
    with tarfile.open(archive) as tar:
        tar.extractall(source, filter="data")
    archive.unlink()
    files = {path.relative_to(source).as_posix() for path in source.rglob("*") if path.is_file()}
    require(files == set(expected), "archive file set differs from approved tree")
    baseline = {}
    for name, blob in expected.items():
        data = (source / name).read_bytes()
        git_blob = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
        require(git_blob == blob, f"archive blob differs from approved tree: {name}")
        baseline[name] = sha(data)
    return source, baseline


def context(target):
    cpu_model = command("sysctl", "-n", "machdep.cpu.brand_string") if target[0] == "macOS" else command(
        "pwsh", "-NoProfile", "-Command", "(Get-CimInstance Win32_Processor).Name"
    )
    return {"machine": platform.machine(), "platform": platform.platform(),
            "logical_cpus_python": os.cpu_count(), "cpu_model": cpu_model,
            "python": sys.version, "image": {k: os.getenv(k) for k in ("ImageOS", "ImageVersion")}}


def load_context(target):
    try:
        if target[0] == "macOS":
            return {"load_average_1_5_15_min": os.getloadavg()}
        return {"cpu_load_pct": command("pwsh", "-NoProfile", "-Command",
                                        "(Get-CimInstance Win32_Processor).LoadPercentage")}
    except (OSError, subprocess.SubprocessError) as error:
        return {"probe_error": str(error)}


def quiet_macos(snapshot):
    values = snapshot.get("load_average_1_5_15_min")
    return (isinstance(values, (tuple, list)) and len(values) == 3
            and all(type(value) in (int, float) and 0 <= value < math.inf for value in values)
            and values[0] <= MACOS_LOAD_CEILING)


def load_before_capture(runner):
    samples = [load_context(runner)]
    if runner[0] == "macOS":
        # A locked build can leave load high as the next capture starts. Give
        # the one-minute sample a bounded time to settle without running audio.
        for _ in range(9):
            if quiet_macos(samples[-1]) or "probe_error" in samples[-1]:
                break
            time.sleep(5)
            samples.append(load_context(runner))
    return samples


def run_logged(args, cwd, out, err, timeout, env=None):
    """Record both pipes to files, including partial output from a timed-out run."""
    with out.open("wb") as stdout, err.open("wb") as stderr:
        with subprocess.Popen(args, cwd=cwd, stdout=stdout, stderr=stderr, env=env,
                              start_new_session=os.name != "nt") as child:
            try:
                return child.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                if os.name == "nt":
                    try:
                        subprocess.run(["taskkill", "/F", "/T", "/PID", str(child.pid)],
                                       stdout=stderr, stderr=stderr, check=True, timeout=10)
                    except (OSError, subprocess.SubprocessError):
                        child.kill()
                else:
                    try:
                        os.killpg(child.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                child.wait(timeout=10)
                raise


def retain_log(src, dest, limit=96_000):
    with src.open("rb") as stream:
        initial = stream.read(limit // 2)
        size = src.stat().st_size
        if size <= limit:
            dest.write_bytes(initial + stream.read())
        else:
            stream.seek(-limit // 2, os.SEEK_END)
            dest.write_bytes(initial + b"\n[middle of build log omitted]\n" + stream.read())


def build_command(target):
    return ["cargo", f"+{RUST}", "bench", "--locked", "--offline", "--target", target,
            "-p", "grooviq-golden", "--bench", "live_mixer", "--no-run",
            "--message-format=json-render-diagnostics"]


def build(source, scratch, evidence, dataset, target, stage, save):
    target_dir = scratch / f"target-{dataset}"
    args = build_command(target)
    raw_stdout = scratch / f"{dataset}.cargo.jsonl"
    raw_stderr = scratch / f"{dataset}.cargo.stderr"
    stage["build"] = {"argv": args, "timeout_seconds": 540}
    save()
    try:
        rc = run_logged(args, source, raw_stdout, raw_stderr, 540, {
            **os.environ, "CARGO_TARGET_DIR": str(target_dir),
            "CARGO_BUILD_JOBS": "2", "CARGO_NET_OFFLINE": "true", "CARGO_INCREMENTAL": "0",
        })
        stage["build"]["exit"] = rc
    finally:
        retain_log(raw_stdout, evidence / f"{dataset}.cargo.jsonl")
        retain_log(raw_stderr, evidence / f"{dataset}.cargo.stderr")
        save()
    require(rc == 0, f"{dataset} build exited {rc}")
    executables = []
    engine_features = set()
    with raw_stdout.open(encoding="utf-8") as stream:
        for line in stream:
            if not line.startswith("{"):
                continue
            record = json.loads(line)
            if record.get("reason") == "compiler-artifact":
                name = record["target"]["name"]
                if name == "live_mixer" and record["target"]["kind"] == ["bench"] and record.get("executable"):
                    executables.append(Path(record["executable"]).resolve(strict=True))
                if name == "grooviq_engine" and record["target"]["kind"] == ["lib"]:
                    engine_features.add(tuple(sorted(record["features"])))
    require(len(executables) == 1 and executables[0].is_relative_to(target_dir.resolve()),
            "expected one live_mixer benchmark executable in the dedicated target directory")
    require(len(engine_features) == 1 and not (set(next(iter(engine_features))) & {"test-hooks", "profiling"}),
            "expected one unprofiled production engine feature set")
    stage["build"]["engine_features"] = list(next(iter(engine_features)))
    # Keep the original directory layout for platform linker dependencies.
    exe = executables[0]
    stage["exe_sha256"] = file_sha(exe)
    stage["exe_name"] = exe.name
    save()
    return exe


def collect(evidence):
    evidence.mkdir()
    manifest = {"schema": 1, "approved_source": BASE, "pinned_main": MAIN, "stages": {},
                "callback_clock": "Rust Instant"}
    save = lambda: dump(evidence / "manifest.json", manifest)
    save()
    try:
        head, runner = identity(os.environ)
        target, _, _, machines = TARGETS[runner]
        manifest["identity"] = {
            "head": head, "review_sha": os.environ["REVIEW_SHA"], "repository": REPO, "ref": REF,
            "run_id": os.environ["GITHUB_RUN_ID"], "run_attempt": 1, "event": "workflow_dispatch",
            "runner": list(runner), "runner_environment": "github-hosted", "target": target,
        }
        save()
        source_gate(head, command("git", "rev-parse", "HEAD"), command("git", "show", "-s", "--format=%P", head),
                    command("git", "show", "-s", "--format=%P", BASE),
                    command("git", "diff", "--name-only", BASE, head).splitlines(),
                    command("git", "status", "--porcelain", "--untracked-files=all"))
        manifest["checkout_file_allowlist"] = sorted(FILES)
        manifest["machine"] = context(runner)
        require(platform.machine().lower() in machines, "Python is not running on the expected native architecture")
        save()
        with tempfile.TemporaryDirectory(prefix="lm30-", dir=evidence.parent) as tmp:
            scratch = Path(tmp)
            source, baseline = archive_source(scratch)
            manifest["archive_tree_sha256"] = sha(json.dumps(baseline, sort_keys=True).encode())
            manifest["kit_sha256"] = {name: baseline[f"tests/golden/samples/{name}"] for name in SAMPLES}
            manifest["trace_inputs_sha256"] = {name: baseline[name] for name in sorted(PATCH_INPUTS)}
            save()
            install = ["rustup", "toolchain", "install", RUST, "--profile", "minimal", "--target", target]
            rc = run_logged(install, source, evidence / "rustup.stdout", evidence / "rustup.stderr", 180)
            require(rc == 0, f"toolchain setup exited {rc}")
            require((source / "rust-toolchain.toml").read_text(encoding="utf-8").splitlines()[1]
                    == f'channel = "{RUST}"', "repo toolchain does not match the requested toolchain")
            manifest["rustc"] = command("rustc", f"+{RUST}", "-vV", cwd=source)
            manifest["cargo"] = command("cargo", f"+{RUST}", "-V", cwd=source)
            require(f"host: {target}" in manifest["rustc"].splitlines()
                    and f"release: {RUST}" in manifest["rustc"].splitlines(), "unexpected rustc host or release")
            save()
            fetch_env = {**os.environ, "RUSTUP_TOOLCHAIN": RUST}
            rc = run_logged([sys.executable, "scripts/perf-fetch.py"], source,
                            evidence / "fetch.stdout", evidence / "fetch.stderr", 190, fetch_env)
            require(rc == 0, f"bounded locked fetch exited {rc}")
            trace_exe = None
            updates = {}
            for dataset in stage_names(runner):
                stage = manifest["stages"][dataset] = {}
                try:
                    if dataset == "trace":
                        originals = {name: (source / name).read_bytes() for name in sorted(PATCH_INPUTS)}
                        require(all(sha(data) == baseline[name] for name, data in originals.items()),
                                "trace inputs changed after the clean build")
                        updates = instrument(originals)
                        require(set(updates) == TRACE_FILES, "unexpected generated trace files")
                        patch = "".join("".join(difflib.unified_diff(
                            originals.get(name, b"").decode().splitlines(keepends=True),
                            updates[name].decode().splitlines(keepends=True),
                            f"a/{name}" if name in originals else "/dev/null", f"b/{name}",
                        )) for name in sorted(updates)).encode()
                        (evidence / "scratch.patch").write_bytes(patch)
                        stage["patch_sha256"] = sha(patch)
                        for name, data in updates.items():
                            (source / name).write_bytes(data)
                    source_files = {p.relative_to(source).as_posix(): file_sha(p)
                                    for p in source.rglob("*") if p.is_file()}
                    delta = {name: digest for name, digest in source_files.items() if digest != baseline.get(name)}
                    require(set(baseline) <= set(source_files)
                            and delta == ({name: sha(data) for name, data in updates.items()}
                                          if dataset != "timing" else {}),
                            f"unexpected source files or bytes for {dataset}")
                    stage["changed_source_sha256"] = delta
                    stage["tree_sha256"] = sha(json.dumps(source_files, sort_keys=True).encode())
                    save()
                    if dataset == WITNESS:
                        require(trace_exe is not None, "Windows witness requires a trace executable")
                        trace_stage = manifest["stages"]["trace"]
                        for key in ("build", "exe_sha256", "exe_name", "patch_sha256"):
                            stage[key] = trace_stage[key]
                        exe = trace_exe
                    else:
                        exe = build(source, scratch, evidence, dataset, target, stage, save)
                        if dataset == "trace":
                            trace_exe = exe
                    if dataset == "trace" and "exe_sha256" in manifest["stages"]["timing"]:
                        require(stage["exe_sha256"] != manifest["stages"]["timing"]["exe_sha256"],
                                "trace executable matches the timing executable")
                    require(file_sha(exe) == stage["exe_sha256"], "executable changed before capture")
                    flag = "--paced-witness" if dataset == WITNESS else "--paced"
                    args = [str(exe), flag, "--artifacts", str(evidence / dataset)]
                    samples = load_before_capture(runner)
                    stage["run"] = {"argv": args, "timeout_seconds": 65,
                                    "load_before": samples[-1], "preflight_samples": samples}
                    save()
                    if runner[0] == "macOS":
                        require(quiet_macos(stage["run"]["load_before"]), "macOS load preflight exceeds 12 or is unavailable")
                    rc = run_logged(args, source, evidence / f"{dataset}.stdout.jsonl",
                                    evidence / f"{dataset}.stderr", 65)
                    stage["run"]["exit"] = rc
                    stage["run"]["load_after"] = load_context(runner)
                    if runner[0] == "macOS":
                        require(quiet_macos(stage["run"]["load_after"]), "macOS load after capture exceeds 12 or is unavailable")
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    stage["error"] = str(error)
                    print(f"{dataset}: {error}", file=sys.stderr)
                finally:
                    save()
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        manifest["setup_error"] = str(error)
        print(error, file=sys.stderr)
        save()
    return int("setup_error" in manifest or any("error" in stage for stage in manifest["stages"].values()))


def quantiles(values):
    rows = sorted(values)
    return {f"p{q}": rows[(len(rows) * q + 99) // 100 - 1] for q in (50, 99)} | {"max": rows[-1]}


def timing(rows):
    require(len(rows) == CALLBACKS, "incorrect callback row count")
    entries = []
    prev_end = None
    for i, row in enumerate(rows):
        nominal_start = i * PERIOD_NUM // RATE
        nominal_end = (i + 1) * PERIOD_NUM // RATE
        require(set(row) == {"intended_start_ns", "intended_end_ns", "actual_start_ns", "actual_end_ns"}
                and all(type(n) is int for n in row.values()), f"invalid timing row {i}")
        start, end = row["actual_start_ns"], row["actual_end_ns"]
        require(row["intended_start_ns"] == nominal_start and row["intended_end_ns"] == nominal_end
                and nominal_start <= start <= end and (prev_end is None or prev_end <= start),
                f"invalid callback chronology {i}")
        entries.append((end - start, end > nominal_end, start - nominal_start,
                        prev_end is not None and prev_end > nominal_start))
        prev_end = end

    def summarize(window):
        return {
            "callbacks": len(window),
            "process_ns": quantiles([row[0] for row in window]),
            "elapsed_ge_period": sum(row[0] >= PERIOD_CEILING for row in window),
            "completed_after_nominal_endpoint": sum(row[1] for row in window),
            "start_lateness_ns": quantiles([row[2] for row in window]),
            "backlogged_starts": sum(row[3] for row in window),
            "other_late_starts": sum(row[2] > 0 and not row[3] for row in window),
        }

    return {"first": summarize(entries[:1]), "warmup": summarize(entries[:WARM]),
            "measured": summarize(entries[WARM:]), "elapsed_ns": prev_end}


def fnv(raw):
    value = 0xcbf29ce484222325
    for byte in raw:
        value = ((value ^ byte) * 0x100000001b3) & 0xffffffffffffffff
    return f"{value:016x}"


def pcm_summary(raw):
    require(len(raw) == CALLBACKS * 128 * 2 * 4, "incorrect PCM byte count")
    values = struct.unpack(f"<{len(raw) // 4}f", raw)
    windows = (values[:WARM * 256], *(values[i * 256:(i + MEASURED // 4) * 256]
                                    for i in range(WARM, CALLBACKS, MEASURED // 4)))
    zeros = [i for i in range(BLOCKS) if not any(values[i * 128:(i + 1) * 128])]
    return {"sha256": sha(raw), "fnv1a64": fnv(raw),
            "nonfinite_samples": sum(not math.isfinite(x) for x in values),
            "all_zero_block_indices": zeros,
            "stereo_response": all(any(math.isfinite(x) and abs(x) > 0.000001 for x in w[c::2])
                                   for w in windows for c in range(2))}


def check_batch(directory, record, pair, mode, dataset):
    if "setup_error" in record:
        require(isinstance(record["setup_error"], str) and record["setup_error"], "invalid setup error")
        return {"setup_error": record["setup_error"]}, None
    prefix = directory / f"{pair}-{mode}"
    pcm = prefix.with_suffix(".stereo.f32le").read_bytes()
    facts = pcm_summary(pcm)
    rows_file = prefix.with_suffix(".callbacks.json")
    rows = load(rows_file)
    require((rows.get("type"), rows.get("pair"), rows.get("mode")) == ("callbacks", pair, mode),
            "wrong callback artifact identity")
    stats = timing(rows["rows"])
    for phase in ("warmup", "measured"):
        derived = {key: stats[phase][key] for key in ("callbacks", "process_ns", "elapsed_ge_period",
                                                   "completed_after_nominal_endpoint")}
        derived["start_jitter_ns"] = stats[phase]["start_lateness_ns"]
        require(derived == record[f"{phase}_timing"], f"{phase} timing summary differs from raw rows")
    require(record["callbacks_attempted"] == CALLBACKS and record["paced_elapsed_ns"] == stats["elapsed_ns"]
            and record["pcm_fnv1a64"] == facts["fnv1a64"]
            and record["all_zero_engine_blocks"] == len(facts["all_zero_block_indices"]),
            "batch summary differs from raw rows or PCM")
    require(type(record["callback_realtime_priority"]) is bool, "missing promotion outcome")
    promoted = record["callback_realtime_priority"]
    error = record["callback_priority_error"]
    require((error is None if promoted else isinstance(error, str) and bool(error))
            and (record["callback_demotion_error"] is None
                 or (promoted and isinstance(record["callback_demotion_error"], str))),
            "invalid callback priority evidence")
    require(all(type(record[key]) is int and record[key] >= 0 for key in
                ("frames_before", "frames_after_warmup", "frames_after_batch", "engine_faults", "guard_hits"))
            and type(record["playing_after_batch"]) is bool
            and all(isinstance(record[key], list) and all(isinstance(s, str) for s in record[key])
                    for key in ("health", "problems")), "invalid engine outcome evidence")
    observed_problems = {
        "unexpected engine frame advancement": (record["frames_before"], record["frames_after_warmup"],
                                                 record["frames_after_batch"]) != (0, WARM * 128, CALLBACKS * 128),
        "engine fault": record["engine_faults"] != 0 or bool(record["health"]),
        "engine finite guard hit": record["guard_hits"] != 0,
        "non-finite or unwritten PCM": facts["nonfinite_samples"] != 0,
        "missing warm or sustained stereo response": not facts["stereo_response"],
    }
    problems = record["problems"]
    require(all((p in problems) == present for p, present in observed_problems.items())
            and set(problems) <= set(observed_problems) | {"unexpected transport state"}
            and len(problems) == len(set(problems))
            and (record["playing_after_batch"] or "unexpected transport state" in problems),
            "batch validity differs from recorded state or PCM")
    result = {
        "pcm": facts, "matches_local_pcm": (facts["sha256"], facts["fnv1a64"]) == (LOCAL_SHA, LOCAL_FNV),
        "callbacks_sha256": file_sha(rows_file),
        "valid": not problems, "problems": problems, "engine_faults": record["engine_faults"],
        "health": record["health"], "guard_hits": record["guard_hits"],
        "callback_priority": {"promoted": promoted, "error": error, "demotion_error": record["callback_demotion_error"]},
        # Both production worker startup handshakes must succeed for a Pool batch to run.
        "production_worker_priority_required_at_setup": mode == "pool",
    }
    if dataset in ("timing", WITNESS):
        result["timing"] = stats
    return result, pcm


def check_pair(record, serial, pool, a, b):
    if a is None or b is None:
        require(record.get("passed") is False and record.get("error") == "missing batch capture",
                "wrong pair summary for a missing batch")
        return {"complete": False, "harness_pair_passed": False, "priority_regime": "incomplete"}
    differing = [i for i in range(BLOCKS) if a[i * 512:(i + 1) * 512] != b[i * 512:(i + 1) * 512]]
    silent = sorted(set(pool["pcm"]["all_zero_block_indices"]) - set(serial["pcm"]["all_zero_block_indices"]))
    promotions = (serial["callback_priority"]["promoted"], pool["callback_priority"]["promoted"])
    matched = promotions[0] == promotions[1]
    passed = serial["valid"] and pool["valid"] and not differing and matched
    expected = {"passed": passed, "serial_valid": serial["valid"], "pool_valid": pool["valid"],
                "callback_priority_matched": matched, "bit_identical": not differing,
                "engine_blocks_compared": BLOCKS, "different_engine_blocks": len(differing),
                "pool_silent_serial_active_engine_blocks": len(silent),
                "pool_silent_serial_active_block_indices": silent,
                "first_different_engine_block": differing[0] if differing else None}
    require(all(key in record and record[key] == value for key, value in expected.items())
            and (isinstance(record["pcm_error"], str) if differing else record["pcm_error"] is None),
            "pair summary differs from recorded priority, validity or PCM")
    regime = "both-promoted" if all(promotions) else "matched-normal" if matched else "mismatched"
    return {"complete": True, "harness_pair_passed": passed, "priority_regime": regime,
            "exact_pcm": not differing, "different_engine_blocks": len(differing),
            "pool_silent_serial_active_indices": silent,
            "matches_local_pcm": serial["matches_local_pcm"] and pool["matches_local_pcm"]}


def read_records(path, errors):
    records = []
    with path.open(encoding="utf-8") as stream:
        for i, line in enumerate(stream, 1):
            try:
                record = json.loads(line)
                key = record_key(record)
                hash(key)
                records.append((key, record))
            except EVIDENCE_ERRORS as error:
                errors.append(f"stdout line {i}: {error}")
    return records


def check_run(record, manifest, os_name, arch, dataset):
    witness = dataset == WITNESS
    expected = {
        "type": "run", "schema": 1, "regimen": "paced",
        "scene": "live_routed_beat_16ch_worker_witness" if witness else "live_routed_beat_16ch",
        "callback_track_extra_reverbs": WITNESS_REVERBS if witness else 0,
        "os": os_name, "arch": arch, "sample_rate": RATE, "channels": 2, "callback_frames": 128,
        "engine_block_frames": 64, "sampler_channels": 16, "warmup_callbacks": WARM,
        "measured_callbacks": MEASURED, "pairs": 2, "period_ns_numerator": PERIOD_NUM,
        "period_ns_denominator": RATE, "kit_sha256": manifest["kit_sha256"],
        "destination_levels": DESTINATION_LEVELS,
        "pool_worker_policy": "production default; worker priority requested at startup",
    }
    require(all(record.get(k) == v for k, v in expected.items()), "wrong paced workload metadata")
    cpus = record["available_logical_cpus"]
    require(cpus is None or (type(cpus) is int and cpus > 0), "invalid available CPU count")
    ready = cpus is not None and cpus >= 3
    require(record["two_worker_configuration_available"] is ready, "CPU admission disagrees with count")
    return ready


def trace_rows(record, batches, stderr):
    require(record["type"] == "worker_trace" and record["schema"] == 1 and record["overflow"] == 0,
            "invalid trace schema or recorder overflow")
    rows = record["rows"]
    require(len(rows) == len(ORDER) * BLOCKS, "incorrect trace engine block count")
    setups = {}
    pattern = r"TRACE_SETUP ([0-3]) ([12]) (promoted|normal|spawn_error|setup_error) (.+)"
    for line in stderr.splitlines():
        if line.startswith("TRACE_SETUP"):
            match = re.fullmatch(pattern, line)
            require(match, f"invalid worker setup record: {line}")
            batch, slot, status, detail = match.groups()
            setups.setdefault(int(batch), []).append({"slot": int(slot), "status": status, "detail": detail})
    results = {}
    for batch_id, (pair, mode) in enumerate(ORDER):
        slug = f"{pair}-{mode}"
        batch = batches[slug]
        setup = setups.get(batch_id, [])
        require(mode == "pool" or not setup, "Serial unexpectedly started a worker")
        if "setup_error" not in batch and mode == "pool":
            initial = [(r["slot"], r["status"]) for r in setup[:2]]
            require(initial == [(1, "promoted"), (2, "promoted")]
                    and (len(setup) == 2 or batch["engine_faults"] > 0),
                    f"{slug} did not record two successful worker priority handshakes")
        block_rows = []
        for i, values in enumerate(rows[batch_id * BLOCKS:(batch_id + 1) * BLOCKS]):
            require(len(values) == len(COLUMNS) and all(type(n) is int and 0 <= n <= JOBS_PER_BLOCK for n in values),
                    f"invalid trace counters in {slug} block {i}")
            row = dict(zip(COLUMNS, values))
            seen = "setup_error" not in batch
            require(row["seen"] == int(seen), f"missing or repeated engine block {slug} {i}")
            require((seen and mode == "pool") or sum(values[1:]) == 0, f"out-of-regime worker data in {slug} {i}")
            outcomes = sum(row[name] for name in ("complete", "faulted", "recovered", "inactive"))
            require(outcomes <= 1,
                    f"contradictory scheduler outcomes in {slug} {i}")
            for slot in (1, 2):
                # Only the three-wide first level makes offers. It reserves one job
                # for inline execution and can offer at most one to each worker.
                require(row[f"offer_{slot}"] <= 1, f"repeated offer in {slug} {i} slot {slot}")
                require(row[f"offer_{slot}"] == sum(row[f"{kind}_{slot}"] for kind in ("claim", "early", "timeout"))
                        and row[f"claim_{slot}"] == row[f"return_{slot}"],
                        f"unaccounted mailbox transitions after shutdown in {slug} {i} slot {slot}")
            offers = row["offer_1"] + row["offer_2"]
            returns = row["return_1"] + row["return_2"]
            inline, late, refused = row["inline"], row["late_claims"], row["refused_jobs"]
            if row["complete"]:
                accounted = late == refused == 0 and inline + returns == JOBS_PER_BLOCK
            elif row["faulted"] and late:
                # All independent jobs execute, including late returns. Master
                # is blocked, and Return is also blocked if both workers are late.
                executed = inline + returns
                max_executed = INDEPENDENT_JOBS if late == 2 else JOBS_PER_BLOCK - 1
                accounted = (late <= returns and INDEPENDENT_JOBS <= executed <= max_executed
                             and executed + refused - late == JOBS_PER_BLOCK)
            elif row["faulted"]:
                # The scheduler refuses all jobs if a claim from an older block is still held.
                accounted = offers == inline == 0 and refused == JOBS_PER_BLOCK
            else:
                accounted = offers == inline == late == refused == 0
            require(accounted and offers - returns <= inline,
                    f"unaccounted scheduled jobs in {slug} {i}")
            block_rows.append(row)

        def totals(window):
            sums = {name: sum(row[name] for row in window) for name in COLUMNS}
            offers = sums["offer_1"] + sums["offer_2"]
            claims = sums["claim_1"] + sums["claim_2"]
            return sums | {"offers": offers, "claims": claims,
                           "claim_rate": claims / offers if offers else None,
                           "early_cancellations": sums["early_1"] + sums["early_2"],
                           "timeout_cancellations": sums["timeout_1"] + sums["timeout_2"],
                           "blocks_with_slot_1": sum(row["return_1"] > 0 for row in window),
                           "blocks_with_slot_2": sum(row["return_2"] > 0 for row in window),
                           "blocks_with_both_slots": sum(row["return_1"] > 0 and row["return_2"] > 0 for row in window),
                           "blocks_without_scheduler_outcome": sums["seen"] - sum(
                               sums[key] for key in ("complete", "faulted", "recovered", "inactive"))}

        results[slug] = {"worker_setup": setup, "all": totals(block_rows),
                         "after_warmup": totals(block_rows[WARM * 2:])}
        if mode == "pool" and batch.get("valid"):
            require(results[slug]["all"]["complete"] > 0, f"{slug} never completed a Pool schedule")
    return results


def hash_string(value):
    return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value)


def check_manifest(manifest, expect_head, expect_run):
    require((manifest.get("schema"), manifest.get("approved_source"), manifest.get("pinned_main"))
            == (1, BASE, MAIN), "wrong manifest schema or approved source")
    run = manifest["identity"]
    runner = tuple(run["runner"])
    require(runner in TARGETS and run["target"] == TARGETS[runner][0] and run["run_attempt"] == 1,
            "wrong manifest runner or attempt")
    identity({
        "GITHUB_SHA": run["head"], "REVIEW_SHA": run["review_sha"], "GITHUB_REPOSITORY": run["repository"],
        "GITHUB_REF": run["ref"], "GITHUB_EVENT_NAME": run["event"], "GITHUB_RUN_ATTEMPT": str(run["run_attempt"]),
        "GITHUB_RUN_ID": run["run_id"], "RUNNER_ENVIRONMENT": run["runner_environment"],
        "RUNNER_OS": runner[0], "RUNNER_ARCH": runner[1],
    })
    require((expect_head is None or run["head"] == expect_head)
            and (expect_run is None or run["run_id"] == expect_run), "artifact is from another dispatch")
    if os.getenv("GITHUB_ACTIONS") == "true":
        require((run["head"], runner) == identity(os.environ) and run["run_id"] == os.environ["GITHUB_RUN_ID"],
                "artifact identity differs from this job")
    return runner


def stage_provenance(root, dataset, stage, manifest, target):
    require(manifest["checkout_file_allowlist"] == sorted(FILES)
            and hash_string(manifest["archive_tree_sha256"])
            and set(manifest["kit_sha256"]) == set(SAMPLES)
            and all(hash_string(h) for h in manifest["kit_sha256"].values())
            and set(manifest["trace_inputs_sha256"]) == PATCH_INPUTS
            and all(hash_string(h) for h in manifest["trace_inputs_sha256"].values()),
            "missing or invalid archive provenance")
    require(f"host: {target}" in manifest["rustc"].splitlines()
            and f"release: {RUST}" in manifest["rustc"].splitlines()
            and manifest["cargo"].startswith(f"cargo {RUST} "), "wrong toolchain")
    require(stage["build"]["argv"] == build_command(target)
            and isinstance(stage["build"]["engine_features"], list)
            and not (set(stage["build"]["engine_features"]) & {"test-hooks", "profiling"})
            and stage["build"]["exit"] == 0 and hash_string(stage["exe_sha256"])
            and hash_string(stage["tree_sha256"]), "missing successful locked native build")
    delta = stage["changed_source_sha256"]
    if dataset == "timing":
        require(not delta and stage["tree_sha256"] == manifest["archive_tree_sha256"],
                "timing source differs from the approved archive")
    else:
        require(set(delta) == TRACE_FILES and all(hash_string(digest) for digest in delta.values())
                and stage["tree_sha256"] != manifest["archive_tree_sha256"]
                and all(delta[name] != manifest["trace_inputs_sha256"][name] for name in PATCH_INPUTS)
                and file_sha(root / "scratch.patch") == stage["patch_sha256"], "invalid trace source delta")
        timing_sha = manifest["stages"].get("timing", {}).get("exe_sha256")
        require(stage["exe_sha256"] != timing_sha, "timing and trace executable hashes match")
    build_dataset = "trace" if dataset == WITNESS else dataset
    if dataset == WITNESS:
        trace_stage = manifest["stages"]["trace"]
        require(all(stage[key] == trace_stage[key] for key in (
            "build", "exe_sha256", "exe_name", "patch_sha256", "tree_sha256", "changed_source_sha256"
        )), "Windows witness was not run with the recorded trace executable")
    argv = stage["run"]["argv"]
    # Preserve the original invocation from either platform when analyzing a downloaded artifact.
    executable, flag, artifacts, output = (value.replace("\\", "/") for value in argv)
    expected_flag = "--paced-witness" if dataset == WITNESS else "--paced"
    require((flag, artifacts) == (expected_flag, "--artifacts")
            and executable.endswith("/" + stage["exe_name"]) and f"/target-{build_dataset}/" in executable
            and output.rsplit("/", 1)[-1] == dataset, "missing explicit paced executable invocation")
    if manifest["identity"]["runner"][0] == "macOS":
        run = stage["run"]
        samples = run["preflight_samples"]
        require(isinstance(samples, list) and 1 <= len(samples) <= 10
                and samples[-1] == run["load_before"] and not any(map(quiet_macos, samples[:-1])),
                "inconsistent macOS preflight samples")
        require(all(quiet_macos(run[f"load_{bound}"]) for bound in ("before", "after")),
                "macOS load exceeded 12 or was unavailable at a capture boundary")
    rc = stage["run"]["exit"]
    require(type(rc) is int and rc in (0, 1), f"harness failed to exit normally: {rc}")
    return rc


def record_key(record):
    kind = record["type"]
    if kind == "batch":
        return kind, record["pair"], record["mode"], record["order"]
    if kind == "pair":
        return kind, record["pair"]
    return (kind,)


def expected_records(dataset):
    keys = [("run",)]
    for i, (pair, mode) in enumerate(ORDER):
        keys.append(("batch", pair, mode, i % 2))
        if i % 2:
            keys.append(("pair", pair))
    if dataset != "timing":
        keys.append(("worker_trace",))
    return keys


def has_worker_witness(worker_trace):
    pool_batches = [f"{pair}-pool" for pair, mode in ORDER if mode == "pool"]
    return all(slug in worker_trace and worker_trace[slug]["after_warmup"]["blocks_with_both_slots"] > 0
               for slug in pool_batches)


def claim_report(stage):
    fields = ("offers", "claims", "claim_rate", "early_cancellations", "timeout_cancellations",
              "claim_1", "claim_2", "blocks_with_slot_1", "blocks_with_slot_2", "blocks_with_both_slots")
    return {slug: {field: batch["after_warmup"][field] for field in fields}
            for slug, batch in stage.get("worker_trace", {}).items() if slug.endswith("-pool")}


EVIDENCE_ERRORS = (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError)


def analyze_stage(root, dataset, stage, manifest, runner):
    result = {"errors": [], "batches": {}, "pairs": {}, "integrity": False}
    errors = result["errors"]
    target, os_name, arch, _ = TARGETS[runner]
    rc = None
    try:
        rc = stage_provenance(root, dataset, stage, manifest, target)
    except EVIDENCE_ERRORS as error:
        errors.append(f"provenance: {error}")
    if stage.get("error"):
        errors.append(f"collection: {stage['error']}")
    directory = root / dataset
    stdout = root / f"{dataset}.stdout.jsonl"
    try:
        items = read_records(stdout, errors)
        keys = [key for key, _ in items]
        records = [record for _, record in items]
        require(keys and keys[0] == ("run",), "missing initial run record")
        admitted = check_run(records[0], manifest, os_name, arch, dataset)
        result["run"] = records[0]
        if not admitted:
            require(keys == [("run",)] and rc == 1 and not directory.exists(),
                    "unavailable runner emitted inconsistent evidence")
            result["integrity"] = not errors
            result["qualification"] = "unavailable"
            return result
        if keys != expected_records(dataset):
            errors.append("missing, duplicate, reordered or unexpected paced records")
        require(load(directory / "run.json") == records[0], "artifact run record differs from stdout")
    except EVIDENCE_ERRORS as error:
        errors.append(f"run: {error}")
        return result

    indexes = {}
    for key, record in items:
        indexes.setdefault(key, []).append(record)

    def unique(key):
        matches = indexes.get(key, [])
        require(len(matches) == 1, f"expected one record for {key}")
        return matches[0]

    captures = {}
    expected_files = {"run.json"}
    for i, (pair, mode) in enumerate(ORDER):
        slug = f"{pair}-{mode}"
        try:
            record = unique(("batch", pair, mode, i % 2))
            if "setup_error" not in record:
                expected_files.update({f"{slug}.callbacks.json", f"{slug}.stereo.f32le"})
            result["batches"][slug], captures[slug] = check_batch(directory, record, pair, mode, dataset)
        except EVIDENCE_ERRORS as error:
            errors.append(f"{slug}: {error}")
    actual_files = {p.name for p in directory.iterdir()}
    if expected_files != actual_files:
        errors.append(f"raw artifact set mismatch, missing {sorted(expected_files - actual_files)}, "
                      f"unexpected {sorted(actual_files - expected_files)}")

    for pair in range(2):
        serial, pool = f"{pair}-serial", f"{pair}-pool"
        try:
            value = check_pair(unique(("pair", pair)), result["batches"][serial], result["batches"][pool],
                               captures[serial], captures[pool])
            if dataset == "timing" and value["complete"]:
                value["measured_deadlines_met"] = all(
                    not result["batches"][slug]["timing"]["measured"][metric] for slug in (serial, pool)
                    for metric in ("elapsed_ge_period", "completed_after_nominal_endpoint"))
            result["pairs"][pair] = value
        except EVIDENCE_ERRORS as error:
            errors.append(f"pair {pair}: {error}")
    pairs = list(result["pairs"].values())
    if rc is not None and len(pairs) == 2 and (rc == 0) != all(p["harness_pair_passed"] for p in pairs):
        errors.append("harness exit disagrees with independently checked pair results")
    if dataset != "timing":
        try:
            result["worker_trace"] = trace_rows(unique(("worker_trace",)), result["batches"],
                                                (root / f"{dataset}.stderr").read_text(encoding="utf-8"))
        except EVIDENCE_ERRORS as error:
            errors.append(f"trace: {error}")
    if dataset == WITNESS:
        result["worker_witness_met"] = has_worker_witness(result.get("worker_trace", {}))
    result["integrity"] = not errors
    if errors:
        result["qualification"] = "invalid-evidence"
    elif (not all(p["harness_pair_passed"] and (dataset == WITNESS or p["matches_local_pcm"])
                  and p.get("measured_deadlines_met", True) for p in pairs)
          or not result.get("worker_witness_met", True)):
        result["qualification"] = "criteria-failed"
    elif all(p["priority_regime"] == "both-promoted" for p in pairs):
        result["qualification"] = "matched-promoted"
    elif all(p["priority_regime"] == "matched-normal" for p in pairs):
        result["qualification"] = "matched-normal-only"
    else:
        result["qualification"] = "mixed-priority-regimes"
    return result


def summarize(root, expect_head=None, expect_run=None):
    out = {
        "schema": 1, "errors": [], "stages": {},
        "local_untimed_pcm": {"sha256": LOCAL_SHA, "fnv1a64": LOCAL_FNV},
        "interpretation": {
            "timing": "Synthetic fake callback only. Completion is tested against the nominal endpoint. "
                      "Duration uses the full rational period. Backlog uses previous end > intended start, "
                      "including across the warm-up boundary; other lateness has no sleep witness. "
                      "The first callback is reported separately and is included in warm-up. "
                      "Only measured callbacks gate this diagnostic; the product budget is unchanged.",
            "pcm": "Raw f32 bit comparison and synthetic silence checks do not observe a hardware dropout.",
            "load": "macOS requires a finite one-minute load no higher than 12 before launch and after capture.",
            "witness": "The Windows witness adds reverbs to the callback job and uses the trace executable. "
                       "Both worker slots must return in a measured block in each Pool batch. The longer "
                       "callback job can exceed the worker wait budget and reach timeout fallback. Witness "
                       "timings are advisory. Read macOS participation from its reference trace.",
            "trace": "Independent perturbed process. Each offer carries its original block row, even across a "
                     "late return. Fixed in-memory atomic counters add work to scheduling and job completion. "
                     "Rows are read after teardown. Return means the scheduler job returned, including DSP "
                     "failures caught by the mixer. Refused jobs are scheduler not-run reports; blocks with no "
                     "scheduler outcome may include recovery or mixer-level bypass and are not classified further. "
                     "Serial bypasses the scheduler, so its inline renders are outside these counters. "
                     "Worker demotion results are not exposed by the production scheduler.",
        },
    }
    expected_stages = ()
    try:
        manifest = load(root / "manifest.json")
        out["identity"] = manifest.get("identity")
        out["machine"] = manifest.get("machine")
        if "setup_error" in manifest:
            out["errors"].append(manifest["setup_error"])
        runner = check_manifest(manifest, expect_head, expect_run)
        expected_stages = stage_names(runner)
        require(not (set(manifest["stages"]) - set(expected_stages)), "unexpected stage in manifest")
        for dataset in expected_stages:
            out["stages"][dataset] = analyze_stage(root, dataset, manifest["stages"].get(dataset, {}),
                                                   manifest, runner)
    except EVIDENCE_ERRORS as error:
        out["errors"].append(str(error))
    stages = out["stages"]
    if set(STAGES) <= set(stages):
        priority = [{slug: batch["callback_priority"]["promoted"] for slug, batch in stages[name]["batches"].items()
                     if "callback_priority" in batch} for name in STAGES]
        out["trace_matches_timing_callback_priority_flags"] = (
            priority[0] == priority[1] if all(len(x) == len(ORDER) for x in priority) else None)
    out["measurement_integrity"] = not out["errors"] and bool(expected_stages) and set(stages) == set(expected_stages) and all(
        stage["integrity"] for stage in stages.values())
    return out


def compare(first, second, head, run):
    captures = [summarize(path, head, run) for path in (first, second)]
    require(all(x["measurement_integrity"] for x in captures), "comparison requires two validated artifacts")
    a, b = [x["identity"] for x in captures]
    require(a["head"] == b["head"] and a["run_id"] == b["run_id"]
            and {tuple(x["runner"]) for x in (a, b)} == set(TARGETS), "artifacts are from different dispatches or runners")
    clean = [x["stages"]["timing"] for x in captures]
    batches = [x["batches"] for x in clean]
    comparison = {}
    for pair, mode in ORDER:
        slug = f"{pair}-{mode}"
        pcm = [batches_by_runner.get(slug, {}).get("pcm", {}) for batches_by_runner in batches]
        if all(pcm):
            comparison[slug] = {
                "cross_platform_pcm_exact": pcm[0]["sha256"] == pcm[1]["sha256"],
                "matches_local_untimed_pcm": [p["sha256"] == LOCAL_SHA for p in pcm],
                "sha256": [p["sha256"] for p in pcm],
            }
    windows_witness = next(x["stages"][WITNESS] for x in captures if WITNESS in x["stages"])
    print(json.dumps({"head": a["head"], "run_id": a["run_id"], "runners": [a["runner"], b["runner"]],
                      "timing_qualification": [x["qualification"] for x in clean], "clean_pcm": comparison,
                      "reference_worker_claims": {x["identity"]["runner"][0]: claim_report(x["stages"]["trace"])
                                                  for x in captures},
                      "windows_worker_witness": windows_witness.get("worker_witness_met", False),
                      "windows_witness_claims": claim_report(windows_witness)}, indent=2))
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    modes.add_parser("collect").add_argument("evidence", type=Path)
    for mode in ("analyze", "compare"):
        sub = modes.add_parser(mode)
        sub.add_argument("evidence", type=Path)
        if mode == "compare":
            sub.add_argument("other_evidence", type=Path)
        sub.add_argument("--expect-head")
        sub.add_argument("--expect-run")
    args = parser.parse_args()
    evidence = args.evidence.resolve()
    if args.mode == "collect":
        return collect(evidence)
    if args.mode == "compare":
        return compare(evidence, args.other_evidence.resolve(), args.expect_head, args.expect_run)
    report = summarize(evidence, args.expect_head, args.expect_run)
    if evidence.is_dir():
        dump(evidence / "summary.json", report)
    print(json.dumps({"measurement_integrity": report["measurement_integrity"], "errors": report["errors"],
                      "stages": {name: {"errors": stage["errors"], "qualification": stage.get("qualification"),
                                        "worker_claims": claim_report(stage),
                                        "worker_witness_met": stage.get("worker_witness_met")}
                                 for name, stage in report["stages"].items()}}, indent=2))
    return int(not report["measurement_integrity"] or any(
        stage.get("qualification") in ("unavailable", "criteria-failed", "invalid-evidence",
                                       "mixed-priority-regimes") for stage in report["stages"].values()))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except EVIDENCE_ERRORS as error:
        print(error, file=sys.stderr)
        sys.exit(1)
