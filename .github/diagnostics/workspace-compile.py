"""Collect compact evidence from one diagnostic workspace Nextest invocation."""

from collections import Counter
import json
import os
from pathlib import Path
import platform
import re
import shutil
from statistics import median
import subprocess
import sys
import time
from xml.etree import ElementTree as ET


ROOT = Path(os.environ["G1187_DIR"])
EVIDENCE = ROOT / "evidence"
JUNIT = Path("target/nextest/ci/junit.xml")
TIMINGS = Path("target/cargo-timings/cargo-timing.html")
PHASES = EVIDENCE / "rustc"
COMMAND = ["cargo", "nextest", "run", "--workspace", "--all-features", "--profile", "ci", "--timings"]
GOLDENS = {
    "grooviq-golden::song_m3": "complete_song_bytes_roundtrip_and_full_callback_partitions",
    "grooviq-golden::character_delay": "character_delay_exact_references_and_partitions",
    "grooviq-dsp::character_delay": "rates_partitions_automation_reset_and_hostile_controls",
}
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def save(name, value):
    (EVIDENCE / name).write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def output(command):
    return subprocess.check_output(command, encoding="utf-8", timeout=120).strip()


def measure():
    rust = output(["rustc", "-vV"])
    cargo = output(["cargo", "-vV"])
    nextest = output(["cargo", "nextest", "--version"])
    host = os.environ["EXPECTED_HOST"]
    if any(f"host: {host}" not in tool.splitlines() for tool in (rust, cargo, nextest)):
        raise ValueError(f"Rust toolchain is not native to {host}")
    if not rust.startswith("rustc 1.100.0 ") or not nextest.startswith("cargo-nextest 0.9.151 "):
        raise ValueError("Unexpected rustc or Nextest version")
    if any(os.environ.get(key) for key in ("RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "RUSTC_BOOTSTRAP")):
        raise ValueError("Expected the ordinary stable compiler environment")
    if any(key in os.environ for key in ("GOLDEN_UPDATE", "SONG_M3_UPDATE", "GROOVIQ_UPDATE_REPLAY", "FIXTURE_UPDATE")):
        raise ValueError("Expected golden comparison without reference updates")

    wrapper = ROOT / ("workspace-rustc.exe" if os.name == "nt" else "workspace-rustc")
    subprocess.run(["rustc", "--edition=2024", "-Dwarnings",
                    str(ROOT / "workspace-compile-rustc.rs"), "-o", str(wrapper)], check=True)
    env = {
        **os.environ,
        "RUSTC_WRAPPER": str(wrapper),
        "G1187_PHASE_DIR": str(PHASES),
    }
    result = {
        "command": COMMAND,
        "rustc": rust,
        "cargo": cargo,
        "nextest": nextest,
        "host": host,
        "os_version": platform.platform(),
        "logical_cpus": os.cpu_count(),
        "cache_hit": os.environ["CACHE_HIT"],
        "baseline_build_seconds_issue_1187": int(os.environ["BASELINE_SECONDS"]),
        "allowlisted_env": {
            name: env.get(name)
            for name in (
                "CARGO_PROFILE_DEV_DEBUG", "CARGO_PROFILE_TEST_DEBUG", "CARGO_INCREMENTAL",
                "CARGO_BUILD_JOBS", "RUST_BACKTRACE", "NEXTEST_TEST_THREADS", "NEXTEST_RETRIES",
                "GOLDEN_UPDATE", "SONG_M3_UPDATE", "GROOVIQ_UPDATE_REPLAY", "FIXTURE_UPDATE",
            )
        },
    }
    PHASES.mkdir()
    JUNIT.unlink(missing_ok=True)
    TIMINGS.unlink(missing_ok=True)
    result["nextest_start_epoch_ns"] = time.time_ns()
    save("nextest.json", result)
    start = time.perf_counter()
    with subprocess.Popen(COMMAND, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
        for raw in proc.stdout:
            sys.stdout.buffer.write(raw)
            sys.stdout.buffer.flush()
            plain = ANSI.sub("", raw.decode("utf-8", "replace")).strip()
            if re.match(r"Finished .+ profile .+ in ", plain):
                result["cargo_finished"] = plain
            elif re.match(r"Summary\s+\[", plain):
                result["nextest_summary"] = plain
        result["exit"] = proc.wait()
    result["wall_seconds"] = time.perf_counter() - start
    save("nextest.json", result)
    return result["exit"]


def dependency_evidence():
    host = os.environ["EXPECTED_HOST"]
    tree = output(["cargo", "tree", "-d", "--workspace", "--all-features", "--locked", "--target", host])
    if len(tree.encode()) > 2 * 1024 * 1024:
        raise ValueError("duplicate tree exceeded 2 MiB")
    (EVIDENCE / "duplicates.txt").write_text(tree + "\n", encoding="utf-8")
    metadata = json.loads(output(["cargo", "metadata", "--format-version", "1", "--all-features",
                                  "--locked", "--filter-platform", host]))
    nodes = metadata["resolve"]["nodes"]
    resolved = {node["id"] for node in nodes}
    packages = [
        {
            **{key: pkg[key] for key in ("id", "name", "version", "source")},
            "targets": [
                {key: target[key] for key in ("name", "kind", "crate_types")}
                for target in pkg["targets"]
            ],
        }
        for pkg in metadata["packages"] if pkg["id"] in resolved
    ]
    save("metadata.json", {
        "host": host,
        "workspace_members": metadata["workspace_members"],
        "packages": packages,
        "resolve_nodes": nodes,
        "proc_macro_targets": [
            {"package_id": pkg["id"], "target": target["name"]}
            for pkg in packages for target in pkg["targets"] if "proc-macro" in target["kind"]
        ],
    })


def inventory():
    root = ET.parse(JUNIT).getroot()
    if root.tag != "testsuites" or root.get("name") != "nextest-run":
        raise ValueError("Expected the workspace nextest-run report")
    counts = Counter()
    suites = Counter()
    witnesses = {binary: [] for binary in GOLDENS}
    for suite in root.findall("testsuite"):
        binary = suite.attrib["name"]
        suites[binary] += 1
        for case in suite.findall("testcase"):
            if case.get("classname") != binary:
                raise ValueError(f"Unexpected Nextest classname for {binary}")
            counts[binary] += 1
            if case.get("name") == GOLDENS.get(binary):
                valid = (
                    set(case.attrib) == {"name", "classname", "timestamp", "time"}
                    and bool(case.get("timestamp")) and bool(case.get("time"))
                    and all(child.tag in {"system-out", "system-err"} and not len(child) for child in case)
                )
                witnesses[binary].append(valid)
    passed = {binary: suites[binary] == 1 and rows == [True] for binary, rows in witnesses.items()}
    save("tests.json", {
        "nextest_seconds": root.get("time"),
        "summary": {key: root.get(key) for key in ("tests", "skipped", "failures", "errors")},
        "reported_binary_test_counts": dict(sorted(counts.items())),
        "native_replay_verification": os.environ["REPLAY_OUTCOME"],
        "goldens": [
            {"binary": binary, "name": name, "pass": passed[binary]}
            for binary, name in GOLDENS.items()
        ],
    })
    if (root.get("tests") != "2111" or sum(counts.values()) != 2111
            or any(root.get(field) != "0" for field in ("failures", "errors", "skipped"))):
        raise ValueError("Unexpected Windows workspace test inventory")
    if not all(passed.values()):
        raise ValueError("Expected exactly one successful result for every named golden witness")


def compiler_evidence():
    if not TIMINGS.is_file() or TIMINGS.stat().st_size > 4 * 1024 * 1024:
        raise ValueError("Missing or oversized Cargo timing report")
    copied = EVIDENCE / "cargo-timing.html"
    shutil.copyfile(TIMINGS, copied)
    match = re.search(r"^const UNIT_DATA = (\[.*?\]);$", copied.read_text(encoding="utf-8"), re.M | re.S)
    if not match:
        raise ValueError("Cargo timing report has no UNIT_DATA")
    units = json.loads(match[1])
    expected = Counter(
        (unit["name"], unit["version"], unit["target"].endswith(" (test)"))
        for unit in units if unit["mode"] != "run-custom-build"
    )
    seen = Counter()
    missing = []
    overhead = []
    for path in sorted(PHASES.glob("*.tsv")):
        fields = {}
        phases = {}
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.startswith("time: "):
                phase = json.loads(line[6:])
                phases[phase["pass"]] = phase["time"]
            else:
                key, value = line.split("\t", 1)
                fields[key] = value
        is_test = {"yes": True, "no": False}[fields["test"]]
        seen[fields["package"], fields["version"], is_test] += 1
        required = {"total", "expand_crate"}
        if "link" in fields.get("emit", "").split(","):
            required.update(("codegen_crate", "finish_ongoing_codegen"))
            crate_types = set(fields.get("crate_type", "").split(","))
            if is_test or crate_types & {"bin", "cdylib", "dylib", "proc-macro"}:
                required.update(("link_binary", "run_linker"))
        if fields.get("exit") != "0" or required - phases.keys():
            missing.append({
                "file": path.name,
                "exit": fields.get("exit"),
                "missing_phases": sorted(required - phases.keys()),
            })
        if "total" in phases and "compiler_elapsed_seconds" in fields:
            overhead.append(float(fields["compiler_elapsed_seconds"]) - phases["total"])
    save("phase-coverage.json", {
        "cargo_compiler_units": sum(expected.values()),
        "timed_compiler_processes": sum(seen.values()),
        "cargo_units_without_a_record_by_package_version_test_mode": [
            [*key, count] for key, count in (expected - seen).items()
        ],
        "records_without_a_cargo_unit_by_package_version_test_mode": [
            [*key, count] for key, count in (seen - expected).items()
        ],
        "incomplete_phase_files": missing,
        "median_process_elapsed_minus_rustc_total_seconds": (
            median(overhead) if overhead else None
        ),
    })
    if not expected or seen != expected:
        print("::error::Compiler units do not match phase records by package, version and test mode")
    if not expected or seen != expected or missing:
        raise ValueError("Incomplete compiler phase capture")


def collect():
    errors = []
    for name, capture in (("compiler phases", compiler_evidence), ("test inventory", inventory),
                          ("dependency graph", dependency_evidence)):
        try:
            capture()
        except (OSError, ValueError, KeyError, ET.ParseError, subprocess.SubprocessError) as error:
            errors.append(name)
            print(f"::error::{name}: {error}")
    receipt = EVIDENCE / "nextest.json"
    run = json.loads(receipt.read_text(encoding="utf-8")) if receipt.is_file() else {}
    if not run.get("cargo_finished") or not run.get("nextest_summary") or run.get("exit") != 0:
        errors.append("workspace Nextest")
    if os.environ["REPLAY_OUTCOME"] != "success":
        errors.append("native replay verification")
    if subprocess.run(["git", "diff", "--quiet", "HEAD", "--"]).returncode != 0:
        errors.append("frozen source changed or could not be verified")
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
        summary.write(f"\n- #1187 warm build median: {os.environ['BASELINE_SECONDS']} s\n")
        summary.write(f"- Cargo: {run.get('cargo_finished', 'missing')}\n")
        summary.write(f"- Nextest: {run.get('nextest_summary', 'missing')}\n")
        summary.write(f"- Observed full invocation wall: {run.get('wall_seconds', 'missing')} s\n")
        summary.write(f"- Incomplete evidence: {', '.join(errors) or 'none'}\n")
        summary.write("\nPhase times can nest and overlap across rustc processes. "
                      "Process elapsed minus rustc total includes startup and teardown as well as observer work. "
                      "An absent codegen-units flag is an implicit setting. The duplicate tree and metadata "
                      "are resolve evidence. Cargo timing units and rustc records show observed compilation.\n")
    return bool(errors)


if __name__ == "__main__":
    sys.exit({"run": measure, "collect": collect}[sys.argv[1]]())
