"""Measure and verify a single same-runner Windows linker pair for Grooviq #984."""

import hashlib
import json
import os
import platform
import re
import shutil
import socket
import struct
import subprocess
import sys
import time
from pathlib import Path, PureWindowsPath
from xml.etree import ElementTree as ET

from windows_linker_proof import linked_by


NEXT = ["cargo", "nextest", "run", "--workspace", "--all-features", "--profile", "ci",
        "--cargo-message-format", "json"]
FMT = ["cargo", "fmt", "--all", "--check"]
CLIPPY = ["cargo", "clippy", "--workspace", "--all-targets", "--all-features", "--", "-D", "warnings"]
CLEAN = ["cargo", "clean", "--workspace", "--locked"]
TARGET = Path("target/debug")
JUNIT = Path("target/nextest/ci/junit.xml")
GOLDENS = (
    ("grooviq-golden::song_m3", "complete_song_bytes_roundtrip_and_full_callback_partitions"),
    ("grooviq-golden::character_delay", "character_delay_exact_references_and_partitions"),
    ("grooviq-dsp::character_delay", "rates_partitions_automation_reset_and_hostile_controls"),
)
EXPECTED_COUNTS = (1935, 121, 6)
# All six Windows arms from run 46837374183 have this case inventory at SOURCE_SHA.
EXPECTED_CASES_SHA256 = "3a698431127b279496e198e79541c123b011c4ee1c42ed3a3dbece3f63550c48"
SOURCE_SHA = "0278c44771a2c0e49ebe8682281f7fbcf3f2f8a4"
LLD_SHA256 = "9f3aa9de13df67e33628e552f0560d72923b45d7c9f81f9f3cd2b8191f3c8e62"
LLD_VERSION = "LLD 23.1.5 (https://github.com/rust-lang/llvm-project.git 0a5579eb649d3634a9c30ac873300cc2944fa070)"
CARGO_REASONS = {"compiler-artifact", "compiler-message", "build-script-executed", "build-finished"}
LINKER_ENV = "G984_LINKER_PATH"
WRAPPER_ENV = "RUSTC_WORKSPACE_WRAPPER"
CASE_DEBUG = "line-tables-only"
UPDATE_FLAGS = ("GOLDEN_UPDATE", "SONG_M3_UPDATE", "GROOVIQ_UPDATE_REPLAY", "FIXTURE_UPDATE")
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def safe_environment(env):
    updates = [name for name in UPDATE_FLAGS if name in env]
    require(not updates, f"Reference update flags are set: {updates}")
    overrides = [
        name for name in env
        if name.startswith(("CARGO_PROFILE_", "CARGO_TARGET_", "NEXTEST_"))
        and name not in {"CARGO_PROFILE_DEV_DEBUG", "CARGO_PROFILE_TEST_DEBUG"}
    ]
    overrides.extend(name for name in (
        "RUSTC", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "RUSTC_BOOTSTRAP",
        "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_BUILD_TARGET", "CARGO_BUILD_JOBS",
        "CARGO_BUILD_RUSTC", "CARGO_BUILD_RUSTC_WRAPPER", "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
        "CARGO_BUILD_RUSTFLAGS", "CARGO_TARGET_DIR", "LINK", "_LINK_", LINKER_ENV,
    ) if name in env)
    require(not overrides, f"Unexpected compiler or Nextest overrides: {overrides}")


def pair_order(os_name, slot):
    require(os_name == "Windows" and slot in (1, 2, 3), "Unexpected platform or pair slot")
    return "BA" if slot % 2 else "AB"


def test_environment(env, variant, wrapper, candidate):
    safe_environment(env)
    require(variant in ("A", "B"), f"Unexpected arm {variant}")
    result = {**env, WRAPPER_ENV: str(wrapper), "NEXTEST_STATUS_LEVEL": "skip"}
    if variant == "B":
        result[LINKER_ENV] = str(candidate)
    return result


def arm_provenance(pair, number):
    require(number in (1, 2), f"Unexpected arm number {number}")
    variant = pair_order(pair["platform"], pair["slot"])[number - 1]
    require(pair["order"][number - 1] == variant, "Unexpected pair order")
    return {**pair, "position": number, "variant": variant}


def save(path, data):
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def output(command):
    return subprocess.check_output(command, encoding="utf-8", timeout=60).strip()


def logged_run(directory, name, command, *, env=None, cargo_events=None):
    path = directory / f"{name}.log"
    print(f"{name}: {command}", flush=True)
    lines = []
    size = 0
    cargo_event_count = 0
    with path.open("xb") as log:
        started_epoch_ns = time.time_ns()
        start = time.perf_counter()
        with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
            for raw in proc.stdout:
                if cargo_events is not None and raw.startswith(b'{"reason":'):
                    # Cargo JSON can contain host paths. Retain only the structured checks below.
                    event = json.loads(raw)
                    if event["reason"] in CARGO_REASONS:
                        if event["reason"] in {"compiler-artifact", "build-finished"}:
                            cargo_event_count += 1
                            if cargo_event_count <= 4096:
                                cargo_events.append(event)
                        continue
                size += len(raw)
                if size <= 4 * 1024 * 1024:
                    log.write(raw)
                    log.flush()
                    sys.stdout.buffer.write(raw)
                    sys.stdout.buffer.flush()
                    lines.append(ANSI.sub("", raw.decode("utf-8", "replace")).strip())
            status = proc.wait()
        finished = time.perf_counter()
        finished_epoch_ns = time.time_ns()
    elapsed = finished - start
    save(directory / f"{name}.json", {
        "command": command, "wall_seconds": elapsed, "exit": status,
        "started_epoch_ns": started_epoch_ns, "finished_epoch_ns": finished_epoch_ns,
    })
    require(size <= 4 * 1024 * 1024 and cargo_event_count <= 4096, f"{name} exceeded the evidence log limit")
    return status, elapsed, lines, finished


def checked_run(directory, name, command):
    status, _, lines, _ = logged_run(directory, name, command)
    require(status == 0, f"{name} exited with {status}")
    return lines


def test_run(directory, env):
    JUNIT.unlink(missing_ok=True)
    events = []
    status, elapsed, lines, finished = logged_run(directory, "nextest", NEXT, env=env, cargo_events=events)
    report = directory / "junit.xml"
    if JUNIT.is_file():
        require(JUNIT.stat().st_size <= 4 * 1024 * 1024, "Nextest JUnit exceeded the evidence limit")
        shutil.copyfile(JUNIT, report)
    require(status == 0 and report.is_file(), f"Nextest exited with {status} or produced no JUnit")
    return elapsed, lines, report, finished, events


def one_match(lines, pattern):
    hits = [match for line in lines if (match := re.fullmatch(pattern, line))]
    require(len(hits) == 1, f"Expected one log record matching {pattern}, found {len(hits)}")
    return hits[0]


def junit_passes(path, run_id, count, witnesses):
    report = ET.parse(path).getroot()
    require(report.tag == "testsuites" and report.get("name") == "nextest-run"
            and report.get("uuid") == run_id, "JUnit report does not match this Nextest run")

    def check_counts(element, tests):
        require(element.get("tests") == str(tests) and all(
            element.get(key) == "0" for key in ("errors", "failures", "skipped")
        ), f"Unexpected JUnit counts for {element.get('name')}")

    check_counts(report, count)
    suites = set()
    passed = set()
    for suite in report:
        binary = suite.get("name")
        require(suite.tag == "testsuite" and binary and binary not in suites, f"Invalid JUnit suite {binary}")
        suites.add(binary)
        check_counts(suite, len(suite))
        for case in suite:
            name = case.get("name")
            require(
                case.tag == "testcase" and name and case.get("classname") == binary
                and set(case.attrib) == {"name", "classname", "timestamp", "time"}
                and case.get("timestamp") and case.get("time")
                and all(child.tag in {"system-out", "system-err"} and not len(child) for child in case)
                and (binary, name) not in passed,
                f"Expected one first-attempt pass for {binary} / {name}",
            )
            passed.add((binary, name))
    require(len(passed) == count, "JUnit case count disagrees with Nextest")
    require(set(witnesses) <= passed, "A named golden witness is missing from this report")
    return passed


def suite_evidence(lines, report, expected_counts, witnesses=()):
    build = one_match(lines, r"Finished `test` profile .+ in (?:(\d+)m )?(\d+(?:\.\d+)?)s")
    run = one_match(lines, r"Nextest run ID ([0-9a-f-]{36}) with nextest profile: ci")
    start = one_match(lines, r"Starting (\d+) tests? across (\d+) binar(?:y|ies)(?: \((\d+) tests? skipped\))?")
    summary = one_match(
        lines, r"Summary\s+\[\s*(\d+(?:\.\d+)?)s\]\s+(\d+) tests? run: "
        r"(\d+) passed(?: \((\d+) slow\))?, (\d+) skipped",
    )
    count, binaries, skipped = (int(value or 0) for value in start.groups())
    ran, passed_count, slow, skipped_count = (int(value or 0) for value in summary.groups()[1:])
    require((count, binaries, skipped) == expected_counts
            and (ran, passed_count, skipped_count) == (count, count, skipped) and slow <= passed_count,
            f"Unexpected workspace coverage: {start[0]} / {summary[0]}")
    passes = junit_passes(report, run[1], count, witnesses)
    skip_lines = [line for line in lines if line.startswith("SKIP ")]
    skips = set()
    for line in skip_lines:
        match = re.fullmatch(r"SKIP\s+\[\s*\]\s+(?:\([^)]*\)\s+)?(\S+)\s+(.+)", line)
        require(match, f"Unrecognized skipped-test record: {line}")
        skips.add(match.groups())
    require(len(skip_lines) == len(skips) == skipped and not (passes & skips),
            "Skip lines do not account for every distinct skipped test")
    cases = sorted([binary, name, "pass"] for binary, name in passes)
    cases.extend(sorted([binary, name, "skip"] for binary, name in skips))
    return {
        "counts": [count, binaries, skipped], "cases": cases, "run_uuid": run[1],
        "compile_seconds": 60 * int(build[1] or 0) + float(build[2]),
        "test_seconds": float(summary[1]), "cargo_finished": build[0], "nextest_summary": summary[0],
        "goldens": list(witnesses),
    }


def provenance():
    fields = {
        "repository": "GITHUB_REPOSITORY", "ref": "GITHUB_REF", "workflow_sha": "GITHUB_WORKFLOW_SHA",
        "reviewed_sha": "REVIEWED_SHA", "source_sha": "SOURCE_SHA", "run_id": "GITHUB_RUN_ID",
        "attempt": "GITHUB_RUN_ATTEMPT", "runner": "RUNNER_NAME", "platform": "RUNNER_OS",
        "arch": "RUNNER_ARCH", "runner_environment": "RUNNER_ENVIRONMENT", "image_label": "EXPECTED_IMAGE",
        "image_os": "ImageOS", "image_version": "ImageVersion", "rust_host": "EXPECTED_HOST",
        "root_manifest_hash": "RUST_CACHE_ROOT_MANIFEST",
    }
    result = {key: os.environ[name] for key, name in fields.items()}
    require(all(result.values()), "Incomplete provenance")
    result["slot"] = int(os.environ["PAIR_SLOT"])
    result["order"] = pair_order(result["platform"], result["slot"])
    result["hostname"] = socket.gethostname()
    result["logical_cpus"] = os.cpu_count()
    result["os_version"] = platform.platform()
    result["cpu"] = os.environ["PROCESSOR_IDENTIFIER"]
    return result


def frozen_source(sha):
    require(sha == SOURCE_SHA and output(["git", "rev-parse", "HEAD"]) == sha
            and not output(["git", "status", "--porcelain", "--untracked-files=all"]),
            "Frozen source is no longer clean")


def fingerprints():
    entries = {}
    # Cargo 1.100 supports both the older centralized and package-specific build layouts.
    for path in (TARGET / ".fingerprint").glob("*"):
        if path.is_dir() and (match := re.fullmatch(r"(.+)-[0-9a-f]{16}", path.name)):
            entries[path.as_posix()] = match[1]
    for path in (TARGET / "build").glob("*/*/fingerprint"):
        if path.is_dir():
            entries[path.as_posix()] = path.parent.parent.name
    return entries


def rlibs(package):
    name = f"lib{package.replace('-', '_')}-*.rlib"
    return sorted([*(TARGET / "deps").glob(name), *(TARGET / "build" / package).glob(f"*/out/{name}")])


def dependency_state(members, witness):
    outside = sorted(path for path, package in fingerprints().items() if package not in members)
    require(outside, "No warm dependency fingerprints")
    return {
        "fingerprints": outside,
        "witness": witness.as_posix(),
        "sha256": sha256(witness),
        "mtime_ns": witness.stat().st_mtime_ns,
    }


def pinned_lld():
    sysroot = Path(output(["rustc", "--print", "sysroot"])).resolve()
    # Rust 1.100 infers Msvc(Lld::Yes) from the rust-lld stem and passes -flavor link.
    # This is the direct linker in the official Windows x64 rustc distribution.
    candidate = sysroot / "lib/rustlib/x86_64-pc-windows-msvc/bin/rust-lld.exe"
    require(candidate.is_file() and sha256(candidate) == LLD_SHA256,
            "The pinned Windows x64 rust-lld executable is absent or has the wrong hash")
    version = output([str(candidate), "-flavor", "link", "--version"])
    require(version == LLD_VERSION, "The pinned rust-lld did not identify itself as the expected COFF linker")
    return {"path": str(candidate), "sha256": LLD_SHA256, "version": version}


def same_path(a, b):
    return PureWindowsPath(a) == PureWindowsPath(b)


def require_linker(proof, variant, tool_path):
    label = {"A": "Microsoft (R) LINK", "B": "LLVM Linker"}[variant]
    require(proof["linker"] == label and same_path(proof["path"], tool_path),
            f"Wrong linker in arm {variant} PDB: {proof['linker']} / {proof['path']}")


def panic_trace(stdout, returncode, *, line_info):
    text = stdout.decode("utf-8", "replace")
    require(returncode == 101 and "grooviq-linker-line-table" in text and "stack backtrace:" in text,
            "Expected the line-table witness to panic with a backtrace")
    frames = text.split("stack backtrace:", 1)[1]
    matches = re.findall(r"^\s*at .*\bwitness\.rs:3(?::\d+)?\s*$", frames, re.MULTILINE)
    require(bool(matches) == line_info, "Unexpected source line in the witness backtrace")
    return {"exit": returncode, "panic": True, "backtrace": True, "source_line_3": line_info}


def line_witness(work, variant, candidate):
    group = work / f"witness-{variant}"
    group.mkdir()
    source = group / "witness.rs"
    source.write_text(
        '#[inline(never)]\nfn line_table_witness() {\n    panic!("grooviq-linker-line-table");\n'
        '}\nfn main() { line_table_witness(); }\n', encoding="utf-8",
    )
    flags = [] if variant == "A" else ["-C", f"linker={candidate['path']}"]
    results = {}
    tool = candidate
    for debug in (CASE_DEBUG, "none"):
        binary = group / f"{debug}.exe"
        output(["rustc", "--edition", "2024", "-C", f"debuginfo={debug}", *flags, str(source), "-o", str(binary)])
        child = subprocess.run([str(binary)], env={**os.environ, "RUST_BACKTRACE": "1"}, capture_output=True, timeout=20)
        results[debug] = panic_trace(child.stdout + child.stderr, child.returncode, line_info=debug == CASE_DEBUG)
        # MSVC targets may emit a PDB even without line tables for our source.
        proof = linked_by(binary, pdb_root=group)
        if variant == "A" and debug == CASE_DEBUG:
            path = Path(proof["path"]).resolve()
            require(re.search(r"/VC/Tools/MSVC/[^/]+/bin/Host(?:x64|x86)/x64/link\.exe$",
                              path.as_posix(), re.IGNORECASE), "Default linker is outside the MSVC toolset")
            banner = subprocess.run([str(path), "/?"], capture_output=True, timeout=20)
            version = re.search(rb"Microsoft .*? Linker Version (\d+(?:\.\d+)+)", banner.stdout + banner.stderr)
            require(version, "Could not read the default MSVC linker version")
            tool = {"path": str(path), "sha256": sha256(path), "version": version[1].decode("ascii")}
        require_linker(proof, variant, tool["path"])
        results[debug]["pdb"] = proof
    return {"tool": tool, "witness": results}


def normalized_manifest(path):
    return os.path.normcase(str(Path(path).resolve()))


def workspace_members(metadata):
    ids = set(metadata["workspace_members"])
    members = {normalized_manifest(pkg["manifest_path"]): pkg["name"]
               for pkg in metadata["packages"] if pkg["id"] in ids}
    require(len(members) == len(set(members.values())) == len(ids) > 0
            and Path(metadata["target_directory"]).resolve() == TARGET.parent.resolve(),
            "Invalid workspace members or target directory")
    return members


def setup(evidence):
    pair = provenance()
    frozen_source(pair["source_sha"])
    require(os.environ["CACHE_HIT"] == "true", "No exact Rust cache match")
    require(all(os.environ.get(key) == "line-tables-only" for key in
                ("CARGO_PROFILE_DEV_DEBUG", "CARGO_PROFILE_TEST_DEBUG"))
            and os.environ.get("CARGO_INCREMENTAL") == "0", "Unexpected CI profile settings")
    tool_commands = {"rustc": ["rustc", "-vV"], "cargo": ["cargo", "-vV"],
                     "nextest": ["cargo", "nextest", "--version"]}
    tools = {name: output(command) for name, command in tool_commands.items()}
    for name, version in (("rustc", "1.100.0"), ("cargo", "1.100.0"), ("nextest", "0.9.151")):
        require(tools[name].splitlines()[0].split()[1] == version
                and f"host: {pair['rust_host']}" in tools[name].splitlines(),
                f"Unexpected {name} toolchain: {tools[name]}")
    metadata = json.loads(output(["cargo", "metadata", "--locked", "--format-version", "1", "--no-deps"]))
    manifests = workspace_members(metadata)
    members = sorted(manifests.values())
    witnesses = rlibs("memchr")
    require(witnesses, "Exact Rust cache did not provide a memchr rlib")
    dependencies = dependency_state(members, witnesses[0])
    work = evidence.parent
    wrapper = work / "workspace-rustc.exe"
    output(["rustc", "--edition", "2024", "-C", "opt-level=2", str(work / "linker-workspace-rustc.rs"),
            "-o", str(wrapper)])
    candidate = pinned_lld()
    linkers = {variant: line_witness(work, variant, candidate) for variant in "AB"}
    save(evidence / "pair.json", {
        "provenance": pair, "tools": tools, "members": members, "manifests": manifests,
        "rust_cache_exact_match": True, "dependencies": dependencies, "linkers": linkers,
        "wrapper_sha256": sha256(wrapper),
    })
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as outputs:
        print(f"first_arm={pair['order'][0]}\nsecond_arm={pair['order'][1]}", file=outputs)


def checked_dependencies(pair, *, workspace_clean=False):
    members = pair["members"]
    expected = pair["dependencies"]
    actual = dependency_state(members, Path(expected["witness"]))
    require(actual == expected, "Warm external dependency fingerprints or memchr rlib changed")
    if workspace_clean:
        left = sorted(path for path, package in fingerprints().items() if package in members)
        require(not left and not rlibs("grooviq-dsp"),
                f"Workspace artifacts survived cargo clean: {left}")


def cargo_work(lines, members):
    work = []
    for line in lines:
        match = re.match(r"(Compiling|Checking) (\S+) v\d", line)
        if match:
            operation, name = match.groups()
            require(name in members, f"Unexpected external Cargo work: {line}")
            work.append(f"{operation} {name}")
    require({item.split()[1] for item in work} == set(members), "Cargo did not rebuild the full workspace")
    return sorted(work)


def case_digest(cases):
    return hashlib.sha256(json.dumps(cases, separators=(",", ":")).encode("ascii")).hexdigest()


def binary_id(package, target):
    kinds = target["kind"]
    if {"lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro"}.intersection(kinds):
        return package
    kind = kinds[0]
    if kind == "test":
        return f"{package}::{target['name']}"
    return f"{package}::{kind}/{target['name']}"


def executable_evidence(events, manifests, variant, tool_path, cases, binary_count):
    assets = {}
    seen_paths = set()
    target = TARGET.resolve()
    finished = [event for event in events if event["reason"] == "build-finished"]
    require(len(finished) == 1 and finished[0]["success"] is True, "Missing successful Cargo build receipt")
    external = 0
    workspace = set()
    for event in events:
        if event["reason"] != "compiler-artifact":
            continue
        member = manifests.get(normalized_manifest(event["manifest_path"]))
        if member is None:
            require(event["fresh"] is True, f"Cargo rebuilt an external artifact: {event['target']['name']}")
            external += 1
            continue
        workspace.add(member)
        if not (event["profile"]["test"] and event["executable"]):
            continue
        require(event["fresh"] is False and event["profile"]["debuginfo"] == CASE_DEBUG,
                f"Expected a newly compiled test with line tables: {event['target']['name']}")
        executable = Path(event["executable"]).resolve()
        name = binary_id(member, event["target"])
        require(executable.is_relative_to(target) and executable.suffix.lower() == ".exe"
                and executable not in seen_paths and name not in assets,
                f"Duplicate or non-native executable receipt: {name}")
        seen_paths.add(executable)
        proof = linked_by(executable, pdb_root=target)
        require_linker(proof, variant, tool_path)
        assets[name] = {"executable": executable.relative_to(target).as_posix(), "profile": event["profile"], **proof}
    require(external > 0 and workspace == set(manifests.values()), "Incomplete Cargo artifact accounting")
    require(len(assets) == binary_count and {case[0] for case in cases} <= assets.keys(),
            "Native Cargo executables do not cover the fresh Nextest inventory")
    return {"external_fresh_artifacts": external, "executables": assets}


def arm(evidence, pair, number):
    identity = arm_provenance(pair["provenance"], number)
    variant = identity["variant"]
    directory = evidence / variant
    directory.mkdir()
    wrapper = evidence.parent / "workspace-rustc.exe"
    tools = {arm: data["tool"] for arm, data in pair["linkers"].items()}
    tool = tools[variant]
    require(sha256(wrapper) == pair["wrapper_sha256"] and sha256(Path(tool["path"])) == tool["sha256"],
            "A linker or wrapper changed after setup")
    env = test_environment(os.environ, variant, wrapper, tools["B"]["path"])
    overrides = {name: env[name] for name in (WRAPPER_ENV, LINKER_ENV) if name in env}
    save(directory / "start.json", {"provenance": identity, "command": NEXT, "linker": tool, "overrides": overrides})
    frozen_source(identity["source_sha"])
    checked_run(directory, "clean", CLEAN)
    checked_dependencies(pair, workspace_clean=True)

    start = time.perf_counter()
    checked_run(directory, "fmt", FMT)
    clippy = checked_run(directory, "clippy", CLIPPY)
    wall, lines, report, finished, events = test_run(directory, env)
    arm_wall = finished - start

    checked_dependencies(pair)
    frozen_source(identity["source_sha"])
    suite = suite_evidence(lines, report, EXPECTED_COUNTS, GOLDENS)
    require(case_digest(suite["cases"]) == EXPECTED_CASES_SHA256, "Nextest case identities differ from the frozen baseline")
    require(0 < suite["compile_seconds"] <= wall and 0 < suite["test_seconds"] <= wall,
            "Reported compile or test duration exceeds combined elapsed time")
    checked_run(directory, "replays", [sys.executable, "-B", "scripts/verify_nextest_replays.py", str(report)])
    proof = executable_evidence(events, pair["manifests"], variant, tool["path"], suite["cases"], suite["counts"][1])
    save(directory / "linker-proof.json", proof)
    files = ("junit.xml", "nextest.log", "replays.json", "replays.log", "linker-proof.json")
    save(directory / "receipt.json", {
        "provenance": identity, "command": NEXT, "suite": suite, "linker": tool, "overrides": overrides,
        "wall_seconds": wall, "arm_wall_seconds": arm_wall,
        "clippy_work": cargo_work(clippy, pair["members"]),
        "nextest_work": cargo_work(lines, pair["members"]),
        "checksums": {name: sha256(directory / name) for name in files},
    })


def verify_pair(pair, receipts, proofs, linkers, wrapper):
    for number, (receipt, proof) in enumerate(zip(receipts, proofs, strict=True), 1):
        identity = arm_provenance(pair, number)
        variant = identity["variant"]
        require(receipt["provenance"] == identity, f"Incorrect artifact provenance for arm {number}")
        require(receipt["command"] == NEXT and receipt["linker"] == linkers[variant],
                f"Unexpected Cargo flags or linker in arm {number}")
        expected = {WRAPPER_ENV: str(wrapper)}
        if variant == "B":
            expected[LINKER_ENV] = linkers["B"]["path"]
        require(receipt["overrides"] == expected, f"Unexpected Cargo environment in arm {number}")
        require(case_digest(receipt["suite"]["cases"]) == EXPECTED_CASES_SHA256,
                f"Unexpected case identities in arm {number}")
        for record in proof["executables"].values():
            require_linker(record, variant, linkers[variant]["path"])
    a, b = receipts
    for field in ("counts", "cases"):
        require(a["suite"][field] == b["suite"][field], f"Unequal Nextest {field} between arms")
    for field in ("clippy_work", "nextest_work"):
        require(a[field] == b[field], f"Unequal {field} between arms")
    require(proofs[0]["external_fresh_artifacts"] == proofs[1]["external_fresh_artifacts"] > 0,
            "External artifact coverage differs between arms")
    profiles = [{name: unit["profile"] for name, unit in proof["executables"].items()} for proof in proofs]
    require(profiles[0] == profiles[1] and len(profiles[0]) == EXPECTED_COUNTS[1],
            "Executable identities or profiles differ between arms")


def verified_checksums(directory, checksums):
    files = {"junit.xml", "nextest.log", "replays.json", "replays.log", "linker-proof.json"}
    require(checksums.keys() == files and all(sha256(directory / name) == digest
            for name, digest in checksums.items()), "Mismatched or missing arm evidence")


def compare(evidence, setup_record):
    pair = setup_record["provenance"]
    receipts = []
    proofs = []
    for variant in pair["order"]:
        directory = evidence / variant
        receipt = load(directory / "receipt.json")
        verified_checksums(directory, receipt["checksums"])
        require(load(directory / "replays.json")["exit"] == 0, f"Invalid replay receipt for {variant}")
        receipts.append(receipt)
        proofs.append(load(directory / "linker-proof.json"))
    linkers = {variant: data["tool"] for variant, data in setup_record["linkers"].items()}
    verify_pair(pair, receipts, proofs, linkers, evidence.parent / "workspace-rustc.exe")
    require(receipts[0]["suite"]["run_uuid"] != receipts[1]["suite"]["run_uuid"],
            "Both reports came from the same Nextest run")
    timings = {}
    for receipt in receipts:
        variant = receipt["provenance"]["variant"]
        timings[variant] = {key: receipt[key] for key in ("wall_seconds", "arm_wall_seconds")}
        timings[variant].update({key: receipt["suite"][key] for key in ("compile_seconds", "test_seconds")})
    delta = {key: timings["B"][key] - timings["A"][key] for key in timings["A"]}
    result = {
        "provenance": pair, "timings": timings, "B_minus_A_seconds": delta,
        "decision_rule": "Require three qualified pairs. Nextest wall wins only if median(B-A) < 0 "
                         "and abs(median(B-A)) > max(B-A) - min(B-A).",
    }
    save(evidence / "comparison.json", result)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
        print(f"Pair {pair['slot']} on {pair['platform']} ({pair['order']})", file=summary)
        print("| Arm | Compile (s) | Test (s) | Nextest wall (s) | Fmt + Clippy + Nextest (s) |", file=summary)
        print("| --- | ---: | ---: | ---: | ---: |", file=summary)
        for label, values in (*timings.items(), ("B minus A", delta)):
            print("| " + label + " | " + " | ".join(
                f"{values[key]:.3f}" for key in ("compile_seconds", "test_seconds", "wall_seconds", "arm_wall_seconds")
            ) + " |", file=summary)


def main(args):
    safe_environment(os.environ)
    evidence = Path(os.environ["G984_DIR"]) / "evidence"
    if args == ["setup"]:
        setup(evidence)
        return
    pair = load(evidence / "pair.json")
    require(pair["provenance"] == provenance(), "Provenance changed after runner setup")
    if args in (["arm", "1"], ["arm", "2"]):
        arm(evidence, pair, int(args[1]))
    elif args == ["compare"]:
        compare(evidence, pair)
    else:
        raise ValueError(f"Unexpected arguments: {args}")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (ValueError, KeyError, OSError, ET.ParseError, subprocess.SubprocessError, struct.error) as error:
        sys.exit(f"Paired diagnostic failed: {error}")
