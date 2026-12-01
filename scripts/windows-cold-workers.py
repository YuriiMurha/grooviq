#!/usr/bin/env python3
"""Build the two #922 executables on hosted Windows, or verify downloaded evidence."""
import argparse
from collections import Counter, defaultdict
import csv
import difflib
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import time

BASE = "f01cb048d37469ad36a2707f49cb89e64a4764af"
REPOSITORY = "YuriiMurha/grooviq"
REF = "refs/heads/diagnostic/922-windows-cold-workers"
TARGET = "x86_64-pc-windows-msvc"
MODULE = "engine/src/rt_workers/mod.rs"
WORKER = "engine/src/rt_workers/worker.rs"
BENCH = "engine/benches/rt_workers.rs"
SUPPORT = "engine/benches/support/windows_cold_workers.rs"
FILES = {".github/workflows/perf.yml", BENCH, SUPPORT, "scripts/windows-cold-workers.py"}
PINNED = {
    MODULE: "832fd7578e3bc5a386ba89f4878353da592b9ed048da5fdad12021ed21b574d7",
    WORKER: "56e4d0356000f87603b9a7c4fdeca9bbf05e6f4d3d8bd21d77edb4c976ef9c9c",
}
DATASETS = ("timing", "trace")
TRACKS = 16
PERIOD = 2_666_667
COLD_AFTER = 8_000_000
KINDS = ("offers", "claims", "early_cancels", "timeout_cancels")


def replace(text, old, new, expected=1):
    if text.count(old) != expected:
        raise ValueError(f"instrumentation anchor count changed: {old!r}")
    return text.replace(old, new)


def instrument(sources):
    """Count the three successful mailbox transitions in disposable source only."""
    for name, expected in PINNED.items():
        if sha(sources[name].encode()) != expected:
            raise ValueError(f"baseline scheduler hash changed: {name}")
    worker = sources[WORKER]
    worker = replace(worker, "    acknowledged: AtomicU64,\n", """    acknowledged: AtomicU64,
    // One writer per counter. Snapshot only after callback/worker settlement.
    diagnostic_callback: [AtomicU64; 3],
    diagnostic_claims: AtomicU64,
""")
    worker = replace(worker, "            acknowledged: AtomicU64::new(0),\n", """            acknowledged: AtomicU64::new(0),
            diagnostic_callback: std::array::from_fn(|_| AtomicU64::new(0)),
            diagnostic_claims: AtomicU64::new(0),
""")
    worker = replace(worker, "        self.state.store(OFFERED, Ordering::Release);\n",
                     """        self.state.store(OFFERED, Ordering::Release);
        diagnostic_increment(&self.diagnostic_callback[0]);
""")
    worker = replace(worker, """    pub(super) fn cancel(&self) -> bool {
        self.state
            .compare_exchange(OFFERED, IDLE, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok()
    }
""", """    pub(super) fn cancel(&self, timeout: bool) -> bool {
        let cancelled = self.state
            .compare_exchange(OFFERED, IDLE, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok();
        if cancelled {
            diagnostic_increment(&self.diagnostic_callback[if timeout { 2 } else { 1 }]);
        }
        cancelled
    }

    pub(super) fn diagnostic_counts(&self) -> [u64; 4] {
        [
            self.diagnostic_callback[0].load(Ordering::Relaxed),
            self.diagnostic_claims.load(Ordering::Relaxed),
            self.diagnostic_callback[1].load(Ordering::Relaxed),
            self.diagnostic_callback[2].load(Ordering::Relaxed),
        ]
    }
""")
    worker = replace(worker, "        // SAFETY: Acquiring the offer", """        diagnostic_increment(&self.diagnostic_claims);
        // SAFETY: Acquiring the offer""")
    worker = replace(worker, "pub(super) fn spawn<J:", """fn diagnostic_increment(counter: &AtomicU64) {
    counter.store(counter.load(Ordering::Relaxed) + 1, Ordering::Relaxed);
}

pub(super) fn spawn<J:""")
    module = replace(sources[MODULE], "impl<J: Jobs> BlockRunner<J> {\n",
                     """impl<J: Jobs> BlockRunner<J> {
    #[doc(hidden)]
    pub fn diagnostic_mailboxes(&self) -> [[u64; 4]; 4] {
        let mut counts = [[0; 4]; 4];
        for (row, worker) in counts.iter_mut().zip(&self.shared.workers) {
            *row = worker.diagnostic_counts();
        }
        counts
    }

""")
    module = replace(module, "callback.is_none() && cancel_offer(worker, admitted)",
                     "callback.is_none() && cancel_offer(worker, admitted, false)")
    module = replace(module, "if cancel_offer(worker, admitted) {",
                     "if cancel_offer(worker, admitted, true) {")
    module = replace(module,
                     """fn cancel_offer<J: Jobs>(worker: &Worker<J>, admitted: &GenerationState<J>) -> bool {
    if !worker.cancel() {""",
                     """fn cancel_offer<J: Jobs>(worker: &Worker<J>, admitted: &GenerationState<J>, timeout: bool) -> bool {
    if !worker.cancel(timeout) {""")
    support = replace(sources[SUPPORT], """fn mailbox_snapshot(_: &BlockRunner<Render>) -> Option<Mailbox> {
    None
}""", """fn mailbox_snapshot(runner: &BlockRunner<Render>) -> Option<Mailbox> {
    Some(runner.diagnostic_mailboxes())
}""")
    return {MODULE: module, WORKER: worker, SUPPORT: support}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_sha(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def output(*args, cwd=None):
    return subprocess.check_output(args, cwd=cwd, text=True, timeout=30).strip()


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def build(source, target_dir, dst, timeout):
    command = [
        "cargo", "bench", "--locked", "--offline", "--target", TARGET, "-p", "grooviq-engine",
        "--bench", "rt_workers", "--no-run", "--message-format=json-render-diagnostics",
    ]
    result = subprocess.run(
        command, cwd=source, stdout=subprocess.PIPE, text=True, encoding="utf-8", timeout=timeout,
        env={**os.environ, "CARGO_TARGET_DIR": str(target_dir)},
    )
    artifacts = []
    for line in result.stdout.splitlines():
        if not line.startswith("{"):
            print(line, flush=True)
            continue
        message = json.loads(line)
        if message["reason"] == "compiler-message" and message["message"]["rendered"]:
            print(message["message"]["rendered"], flush=True)
        if (message["reason"] == "compiler-artifact" and message["target"]["name"] == "rt_workers"
                and "bench" in message["target"]["kind"] and message["executable"]):
            artifacts.append(Path(message["executable"]))
    result.check_returncode()
    if len(artifacts) != 1:
        raise ValueError(f"expected one benchmark executable, got {len(artifacts)}")
    digest = file_sha(artifacts[0])
    shutil.copyfile(artifacts[0], dst)
    if file_sha(dst) != digest:
        raise ValueError(f"copy of {dst.name} changed its SHA-256")
    return digest


def hosted(evidence, scratch):
    # The workflow has already checked the dispatch before checkout. Fail closed if
    # someone invokes this entry point outside that exact hosted job.
    expected = {
        "GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted",
        "RUNNER_OS": "Windows", "RUNNER_ARCH": "X64", "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_RUN_ATTEMPT": "1", "GITHUB_REPOSITORY": REPOSITORY, "GITHUB_REF": REF,
    }
    if os.name != "nt" or any(os.environ.get(k) != v for k, v in expected.items()):
        raise ValueError("the measurement entry point requires the trusted hosted Windows job")
    head = output("git", "rev-parse", "HEAD")
    if head != os.environ["GITHUB_SHA"] or head != os.environ["REVIEW_SHA"]:
        raise ValueError("checkout does not match the reviewed SHA")
    parents = output("git", "show", "-s", "--format=%P", head)
    changed = set(output("git", "diff", "--name-only", BASE, head).splitlines())
    if parents != BASE or changed != FILES or output("git", "status", "--porcelain"):
        raise ValueError("expected one clean diagnostic commit with only the four allowlisted paths")

    manifest = {
        "commit": head, "parent": BASE, "review_sha": os.environ["REVIEW_SHA"],
        "repository": REPOSITORY, "ref": REF, "target": TARGET,
        "run_id": os.environ["GITHUB_RUN_ID"], "run_attempt": 1,
        "image": {k: os.environ.get(k) for k in ("ImageOS", "ImageVersion")},
        "machine": json.loads(output(
            "pwsh", "-NoProfile", "-Command",
            "$cpu = Get-CimInstance Win32_Processor; $os = Get-CimInstance Win32_OperatingSystem;"
            " @{cpu=@($cpu.Name | Sort-Object -Unique); logical=[Environment]::ProcessorCount;"
            " os=$os.Caption; version=$os.Version; build=$os.BuildNumber} | ConvertTo-Json -Compress",
        )),
        "arch": platform.machine(), "rustc": output("rustc", "-vV"), "cargo": output("cargo", "-V"),
        "python": sys.version, "qpc_clock": "Rust Instant",
        "builds": {}, "sessions": {},
    }
    evidence.mkdir(parents=True, exist_ok=True)
    write_json(evidence / "manifest.json", manifest)
    scratch.mkdir()
    source = scratch / "source"
    archive = scratch / "source.tar"
    subprocess.run(["git", "archive", "--format=tar", "-o", str(archive), head],
                   timeout=30, check=True)
    with tarfile.open(archive) as tar:
        tar.extractall(source, filter="data")
    archive.unlink()
    original = {name: (source / name).read_bytes().decode("utf-8")
                for name in (MODULE, WORKER, SUPPORT)}
    patched = instrument(original)
    patch = "".join(
        "".join(difflib.unified_diff(original[name].splitlines(keepends=True),
                                     updated.splitlines(keepends=True),
                                     f"a/{name}", f"b/{name}"))
        for name, updated in patched.items()
    )
    (evidence / "scratch.patch").write_bytes(patch.encode())
    manifest["scratch_patch_sha256"] = sha(patch.encode())
    relevant = (*original, BENCH, "Cargo.toml", "engine/Cargo.toml", "Cargo.lock",
                "rust-toolchain.toml", ".github/workflows/perf.yml", "scripts/windows-cold-workers.py")
    build_dir = scratch / "target"
    for dataset in DATASETS:
        if dataset == "trace":
            subprocess.run(["git", "apply", "--check", str(evidence / "scratch.patch")],
                           cwd=source, check=True, timeout=30)
            subprocess.run(["git", "apply", str(evidence / "scratch.patch")],
                           cwd=source, check=True, timeout=30)
            if any((source / name).read_bytes() != content.encode()
                   for name, content in patched.items()):
                raise ValueError("scratch patch output did not match the verified bytes")
        exe = scratch / f"{dataset}.exe"
        hashes = {name: file_sha(source / name) for name in relevant}
        if dataset == "trace":
            changed_sources = {
                name for name, digest in hashes.items()
                if digest != manifest["builds"]["timing"]["source_sha256"][name]
            }
            if changed_sources != set(patched):
                raise ValueError(f"unexpected instrumentation files: {changed_sources}")
        manifest["builds"][dataset] = {"source_sha256": hashes}
        write_json(evidence / "manifest.json", manifest)
        manifest["builds"][dataset]["exe_sha256"] = build(
            source, build_dir, exe, timeout=420 if dataset == "timing" else 180,
        )
        write_json(evidence / "manifest.json", manifest)

    for dataset in DATASETS:
        exe = scratch / f"{dataset}.exe"
        if file_sha(exe) != manifest["builds"][dataset]["exe_sha256"]:
            raise ValueError(f"copied {dataset} binary changed before run")
        directory = evidence / dataset
        directory.mkdir()
        # Separate the process measurements from compiler activity and each other.
        time.sleep(2)
        session = manifest["sessions"][dataset] = {
            "utc_start": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        write_json(evidence / "manifest.json", manifest)
        begin = time.monotonic()
        try:
            with (directory / "process.log").open("wb") as log:
                result = subprocess.run(
                    [exe, "--windows-cold-workers", directory],
                    stdout=log, stderr=subprocess.STDOUT, timeout=250,
                )
            session["exit_code"] = result.returncode
        except subprocess.TimeoutExpired:
            session["timeout_seconds"] = 250
        finally:
            session["wall_seconds"] = round(time.monotonic() - begin, 3)
            write_json(evidence / "manifest.json", manifest)


def rows(path):
    if not path.exists():
        return []
    with path.open(newline="", encoding="utf-8") as source:
        return list(csv.DictReader(source))


def numbers(value):
    return tuple(map(int, value.split(":"))) if value else ()


def percentiles(values):
    if not values:
        return {"n": 0, "p50": None, "p99": None, "max": None}
    values = sorted(values)
    return {
        "n": len(values),
        "p50": values[(len(values) * 50 + 99) // 100 - 1],
        "p99": values[(len(values) * 99 + 99) // 100 - 1],
        "max": values[-1],
    }


def guest_load(ticks):
    idle, kernel, user = numbers(ticks)
    total = kernel + user
    return round(100 * (total - idle) / total, 4) if total else None


def inspect_row(row, batch, dataset):
    """Return invariant failures. Fault rows may resolve after callback return."""
    issues = []
    slots = numbers(row["slot_jobs"])
    events = numbers(row["mailboxes"])
    workers = int(batch["workers"])
    outcome = row["outcome"]
    if outcome not in ("complete", "faulted", "faulted_refusal", "recovered", "inactive"):
        issues.append("invalid outcome")
    if len(slots) != 5 or any(v < 0 for v in slots) or any(slots[workers + 1:]):
        issues.append("missing, invalid or inactive slot counts")
    if outcome == "complete":
        if sum(slots) != TRACKS:
            issues.append("complete job count")
        if row["serial_equal"] != "true" or row["digest"] != batch["reference_digest"]:
            issues.append("complete PCM differs from canonical Serial")
    elif row["serial_equal"] or row["digest"]:
        issues.append("non-complete row emitted PCM")
    elif outcome == "faulted" and sum(slots) != TRACKS:
        # Faults in this dependency-free schedule leave only late claims. Once
        # released, every job should have executed exactly once including them.
        issues.append("settled initial fault job count")
    elif outcome != "faulted" and any(slots):
        issues.append("unexpected jobs on refusal, recovery or inactive callback")
    if dataset == "timing":
        if events:
            issues.append("timing contains instrumented mailbox counts")
    elif len(events) != 16 or len(slots) != 5 or any(v < 0 for v in events):
        issues.append("missing or invalid trace counters")
    else:
        for index in range(4):
            offers, claims, early, timeout = events[4 * index:4 * index + 4]
            if offers != claims + early + timeout:
                issues.append(f"slot {index + 1} offers != claims + early + timeout")
            if claims != slots[index + 1]:
                issues.append(f"slot {index + 1} claims != settled executed jobs")
        if sum(events[2::4]) + sum(events[3::4]) > slots[0]:
            issues.append("successful cancels exceed executed callback jobs")
        if any(events[4 * workers:]):
            issues.append("trace counted an unused slot")
        if outcome not in ("complete", "faulted") and any(events):
            issues.append("mailbox activity on refusal, recovery or inactive callback")
    return issues


def expected_rows(spacing):
    setup = [("setup", i) for i in range(8)]
    if not spacing.startswith("cold"):
        return setup + [("target", i) for i in range(64)]
    return setup + [
        (phase, i) for i in range(32) for phase in ["prime"] * 6 + ["target"]
    ]


def summaries(dataset, directory, errors):
    batches = rows(directory / "batches.csv")
    samples = rows(directory / "samples.csv")
    grouped = defaultdict(list)
    for row in samples:
        grouped[row["batch"]].append(row)
    expected = {
        (workload, str(pair), str(workers), str(repeat), spacing, str(order))
        for workload in ("control", "stereo") for pair in (2, 4)
        for repeat in range(4) for spacing in ("warm", "paced", "cold12", "cold24", "cold60")
        for order, workers in enumerate((0, pair) if repeat % 2 == 0 else (pair, 0))
    }
    observed = {
        tuple(batch[k] for k in ("workload", "pair_workers", "workers", "repeat", "spacing", "order"))
        for batch in batches
    }
    if len(batches) != len(expected) or observed != expected:
        errors.append(f"{dataset}: incomplete, duplicate or unpaired batches ({len(batches)}/{len(expected)})")
    if set(grouped) != {batch["batch"] for batch in batches} or len(grouped) != len(batches):
        errors.append(f"{dataset}: sample/batch identifiers differ or duplicate")
    by_condition = defaultdict(list)
    derived = []
    references = defaultdict(set)
    guest = []
    paired = defaultdict(dict)
    for batch in batches:
        batch_id = batch["batch"]
        spacing = batch["spacing"]
        workers = int(batch["workers"])
        references[batch["workload"]].add(batch["reference_digest"])
        guest.append({"batch": batch_id, "busy_pct": guest_load(batch["guest_ticks"])})
        if int(batch["promoted_mask"]) != (1 << (workers + 1)) - 2:
            errors.append(f"{dataset}: batch {batch_id} did not witness all worker promotions")
        attempts = grouped[batch_id]
        if [(r["phase"], int(r["cycle"])) for r in attempts] != expected_rows(spacing):
            errors.append(f"{dataset}: batch {batch_id} missing or reordered attempts")
        batch_elapsed = []
        prior_start = prior_return = None
        last_worker_start = {}
        prime_slots = 0
        for index, row in enumerate(attempts):
            label = f"{dataset} batch {batch_id} attempt {row['attempt']}"
            errors.extend(f"{label}: {error}" for error in inspect_row(row, batch, dataset))
            start, returned = int(row["start_ns"]), int(row["return_ns"])
            if int(row["attempt"]) != index or returned < start or (prior_return is not None and
                                                                     start < prior_return):
                errors.append(f"{label}: invalid attempt timestamps or order")
            start_gap = None if prior_start is None else start - prior_start
            return_gap = None if prior_return is None else start - prior_return
            hot_slots = sum(1 << slot for slot, previous_start in last_worker_start.items()
                            if start - previous_start < PERIOD)
            if row["phase"] == "target":
                batch_elapsed.append(returned - start)
                if spacing.startswith("cold"):
                    if return_gap is None or return_gap <= COLD_AFTER:
                        gap_class = "cold_gap_unconfirmed"
                    elif workers and not prime_slots:
                        gap_class = "cold_no_prime_claim"
                    else:
                        gap_class = "cold_after_prime_claim" if workers else "cold_serial"
                elif workers and hot_slots:
                    gap_class = "hot_claim_witness"
                else:
                    gap_class = f"{spacing}_target_only" if workers else f"{spacing}_serial"
            else:
                gap_class = row["phase"]
            derived.append({
                "batch": batch_id, "attempt": row["attempt"], "elapsed_ns": returned - start,
                "start_gap_ns": start_gap, "return_gap_ns": return_gap, "gap_class": gap_class,
                "recent_complete_worker_mask": hot_slots, "prior_prime_worker_mask": prime_slots,
            })
            key = (batch["workload"], batch["pair_workers"], batch["workers"], spacing)
            by_condition[key].append((row, derived[-1]))
            prior_start, prior_return = start, returned
            if row["outcome"] == "complete":
                for slot, count in enumerate(numbers(row["slot_jobs"])):
                    if slot and count:
                        last_worker_start[slot] = start
                        if row["phase"] == "prime":
                            prime_slots |= 1 << slot
            elif row["outcome"].startswith("faulted"):
                last_worker_start.clear()
                # A late claim during priming can outlive the recorded return.
                prime_slots = 0
            if row["phase"] == "target":
                prime_slots = 0
        pair_key = tuple(batch[k] for k in ("workload", "pair_workers", "spacing", "repeat"))
        paired[pair_key][workers] = percentiles(batch_elapsed)
    contrasts = []
    for key, modes in sorted(paired.items()):
        serial, pool = modes.get(0), modes.get(int(key[1]))
        if serial and pool and serial["n"] and pool["n"]:
            contrasts.append({
                **dict(zip(("workload", "pair_workers", "spacing", "repeat"), key)),
                "serial_ns": serial, "pool_ns": pool,
                "pool_minus_serial_ns": {key: pool[key] - serial[key] for key in ("p50", "p99", "max")},
            })
    if len(derived) != len(samples):
        errors.append(f"{dataset}: preserved {len(samples) - len(derived)} unmatched raw sample rows")
    if derived:
        with (directory / "derived.csv").open("w", newline="", encoding="utf-8") as report:
            writer = csv.DictWriter(report, fieldnames=derived[0])
            writer.writeheader()
            writer.writerows(derived)
    if any(len(values) != 1 for values in references.values()):
        errors.append(f"{dataset}: reference digest changed within a workload")

    conditions = []
    for key, all_attempts in sorted(by_condition.items()):
        targets = [(row, extra) for row, extra in all_attempts if row["phase"] == "target"]
        elapsed = [extra["elapsed_ns"] for _, extra in targets]
        outcomes = Counter(row["outcome"] for row, _ in targets)
        slot_rows = [numbers(row["slot_jobs"]) for row, _ in targets if row["slot_jobs"]]
        event_rows = [numbers(row["mailboxes"]) for row, _ in targets if row["mailboxes"]]
        event_totals = [sum(events) for events in zip(*event_rows)]
        totals = dict(zip(KINDS, (sum(event_totals[i::4]) for i in range(4)))) if event_rows else {}
        gap_outcomes = {}
        for gap_class in sorted({extra["gap_class"] for _, extra in targets}):
            matched = [(row, extra) for row, extra in targets if extra["gap_class"] == gap_class]
            gap_outcomes[gap_class] = {
                "elapsed_ns": percentiles([extra["elapsed_ns"] for _, extra in matched]),
                "deadline_misses": sum(extra["elapsed_ns"] >= PERIOD for _, extra in matched),
                "outcomes": dict(Counter(row["outcome"] for row, _ in matched)),
                "worker_participation": sum(any(numbers(row["slot_jobs"])[1:]) for row, _ in matched),
            }
        conditions.append({
            **dict(zip(("workload", "pair_workers", "workers", "spacing"), key)),
            "all_attempts": len(all_attempts),
            "all_outcomes": dict(Counter(row["outcome"] for row, _ in all_attempts)),
            "target_outcomes": dict(outcomes),
            "elapsed_ns": percentiles(elapsed),
            "complete_elapsed_ns": percentiles([extra["elapsed_ns"] for row, extra in targets
                                                 if row["outcome"] == "complete"]),
            "deadline_misses": sum(ns >= PERIOD for ns in elapsed),
            "start_gap_ns": percentiles([extra["start_gap_ns"] for _, extra in targets
                                         if extra["start_gap_ns"] is not None]),
            "return_gap_ns": percentiles([extra["return_gap_ns"] for _, extra in targets
                                          if extra["return_gap_ns"] is not None]),
            "sleep_error_ns": percentiles([int(row["sleep_actual_ns"]) - int(row["sleep_requested_ns"])
                                           for row, _ in targets if int(row["sleep_requested_ns"])]),
            "no_sleep": sum(not int(row["sleep_requested_ns"]) for row, _ in targets),
            "gap_outcomes": gap_outcomes,
            "slot_jobs": [sum(slot) for slot in zip(*slot_rows)],
            "unsettled_targets": len(targets) - len(slot_rows),
            "complete_parity_failures": sum(row["outcome"] == "complete" and row["serial_equal"] != "true"
                                            for row, _ in targets),
            "mailboxes": totals,
            "mailboxes_by_slot": [dict(zip(KINDS, event_totals[i:i + 4]))
                                  for i in range(0, len(event_totals), 4)],
            "claim_pct_of_offers": (round(100 * totals["claims"] / totals["offers"], 4)
                                    if totals.get("offers") else None),
        })
    idle = rows(directory / "idle.csv")
    expected_idle = {(str(pair), str(workers), str(repeat), str(order))
                     for repeat in range(3) for pair in (2, 4)
                     for order, workers in enumerate((0, pair) if repeat % 2 == 0 else (pair, 0))}
    observed_idle = {tuple(row[k] for k in ("pair_workers", "workers", "repeat", "order")) for row in idle}
    if len(idle) != len(expected_idle) or observed_idle != expected_idle:
        errors.append(f"{dataset}: incomplete or duplicate idle observations ({len(idle)}/{len(expected_idle)})")
    for row in idle:
        workers = int(row["workers"])
        if int(row["promoted_mask"]) != (1 << (workers + 1)) - 2:
            errors.append(f"{dataset}: idle workers={workers} did not witness all worker promotions")
        wall = int(row["wall_ns"])
        row["process_cpu_pct_one_core"] = round(
            100 * 100 * (int(row["kernel_ticks"]) + int(row["user_ticks"])) / wall, 4
        )
        row["guest_busy_pct"] = guest_load(row["guest_ticks"])
    return {
        "references": {key: sorted(value) for key, value in references.items()},
        "conditions": conditions, "paired_batches": contrasts, "guest_batch_load": guest, "idle": idle,
    }


def analyze(evidence):
    errors = []
    results = {}
    manifest_path = evidence / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}
    for kind in DATASETS:
        directory = evidence / kind
        if directory.is_dir():
            results[kind] = summaries(kind, directory, errors)
        if manifest.get("sessions", {}).get(kind, {}).get("exit_code") != 0:
            errors.append(f"{kind}: missing or unsuccessful process exit")
    if all(kind in results for kind in DATASETS) and results["timing"]["references"] != results["trace"]["references"]:
        errors.append("reference digest differs between timing and trace binaries")
    patch = evidence / "scratch.patch"
    if not patch.exists() or file_sha(patch) != manifest.get("scratch_patch_sha256"):
        errors.append("scratch patch missing or different from recorded SHA-256")
    builds = manifest.get("builds", {})
    for kind in DATASETS:
        digest = builds.get(kind, {}).get("exe_sha256", "")
        if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
            errors.append(f"{kind}: missing or malformed executable SHA-256")
    if all(kind in builds for kind in DATASETS):
        if builds["timing"].get("exe_sha256") == builds["trace"].get("exe_sha256"):
            errors.append("timing and trace executable hashes match")
        baseline = builds["timing"]["source_sha256"]
        if any(baseline.get(name) != expected for name, expected in PINNED.items()):
            errors.append("timing scheduler hashes differ from the pinned parent")
        traced = builds["trace"]["source_sha256"]
        if set(baseline) != set(traced) or {n for n in baseline if baseline[n] != traced[n]} != {
            MODULE, WORKER, SUPPORT,
        }:
            errors.append("trace sources differ outside the three instrumented files")
    write_json(evidence / "summary.json", {"results": results, "integrity_errors": errors})
    lines = [
        "# #922 Windows worker observations",
        "",
        "**Timing** uses the unchanged scheduler. **Trace** changes mailbox cache traffic "
        "and scheduling. It independently counts exact events and cannot be joined to timing rows.",
        "",
        "16 independent generated stereo jobs at 128/48 kHz, with canonical gather. "
        "The control runs the same scheduler width with one stereo frame of work per job. "
        "The 667 µs scheduler budget reserves roughly one quarter of the 2.667 ms callback period. "
        "Elapsed time includes admission, scheduler work, fallback and gather on complete blocks. "
        "Misses start at the nominal period rounded up to 2,666,667 ns.",
        "",
        "All percentiles use nearest rank. Callback percentiles and misses include incomplete "
        "attempts. A short fault/refusal return has no complete PCM. Setup and cold primes "
        "are in raw data and all-attempt counts. The table covers target attempts. "
        "Matched batch differences and complete-only timing are also in summary.json.",
        "",
        "Warm runs back-to-back. Paced targets 2.667 ms between starts with ordinary "
        "Windows sleep. Cold targets 12/24/60 ms after the preceding return (six preceding "
        "prime attempts). See derived.csv for both actual gaps, completed prime slots "
        "and recent completed worker slots. A completed worker job witnesses a claim. "
        "It cannot timestamp the scheduler's subsequent transition into its idle policy. "
        "No prime claim leaves cold worker history unconfirmed. Recent complete worker "
        "work during the hot-period bound is evidence for only those slots.",
        "",
        "Idle values use only quiescent GetProcessTimes windows, kernel + user FILETIME "
        "ticks (100 ns), divided by wall time and normalized to one logical core. "
        "The interval excludes setup and teardown. FILETIME units can be finer than "
        "Windows accounting resolution. Guest GetSystemTimes includes the benchmark "
        "and other processes in the Windows guest. Physical host load is unavailable. "
        "Instant uses Windows monotonic performance-counter time. Callback thread did "
        "not request MMCSS, and the worker-promotion mask records API successes. "
        "No live audio or WASAPI acceptance was exercised.",
    ]
    for kind, data in results.items():
        lines.extend([
            "", f"## {kind}", "",
            "| Load | Pair | Workers | Gap | Targets | p50/p99/max (µs) | Misses | "
            "Fault/refusal/recovered/inactive | Jobs per slot | Offers/claims/early/timeout |",
            "|---|---:|---:|---|---:|---|---:|---|---|---|",
        ])
        for condition in data["conditions"]:
            elapsed = condition["elapsed_ns"]
            values = "/".join(f"{elapsed[k] / 1000:.1f}" if elapsed[k] is not None else "–"
                              for k in ("p50", "p99", "max"))
            outcomes = "/".join(str(condition["target_outcomes"].get(k, 0)) for k in
                                ("faulted", "faulted_refusal", "recovered", "inactive"))
            events = "/".join(str(condition["mailboxes"][key]) for key in KINDS) if condition["mailboxes"] else "–"
            slots = "/".join(map(str, condition["slot_jobs"]))
            lines.append(f"| {condition['workload']} | {condition['pair_workers']} | {condition['workers']} | "
                         f"{condition['spacing']} | {elapsed['n']} | {values} | {condition['deadline_misses']} | "
                         f"{outcomes} | {slots} | {events} |")
        lines.extend(["", "Idle process CPU (% of one logical core), in repetition order.", ""])
        idle_groups = defaultdict(list)
        for row in data["idle"]:
            idle_groups[(row["pair_workers"], row["workers"])].append(row["process_cpu_pct_one_core"])
        for (pair, workers), values in sorted(idle_groups.items()):
            lines.append(f"- Pair {pair}, {workers} workers: {', '.join(map(str, values))}")
    lines.extend(["", f"Integrity failures: {len(errors)} (details in summary.json).", ""])
    markdown = "\n".join(lines)
    (evidence / "summary.md").write_text(markdown, encoding="utf-8")
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
            summary.write(markdown)
    if errors:
        raise SystemExit(f"{len(errors)} evidence integrity failures; see summary.json")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--hosted", type=Path, metavar="SCRATCH")
    action.add_argument("--analyze", action="store_true")
    args = parser.parse_args()
    evidence = args.evidence.resolve()
    if args.hosted:
        hosted(evidence, args.hosted.resolve())
    else:
        analyze(evidence)


if __name__ == "__main__":
    main()
