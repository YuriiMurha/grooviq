"""Measure and verify a single same-runner pair for Grooviq #1187."""

import hashlib
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
import tomllib
from pathlib import Path
from xml.etree import ElementTree as ET


NEXT = ["cargo", "nextest", "run", "--workspace", "--all-features", "--profile", "ci"]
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
EXPECTED_COUNTS = {"macOS": (2140, 125, 6), "Windows": (2111, 125, 6)}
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
        if name.startswith(("CARGO_PROFILE_", "NEXTEST_"))
        and name not in {"CARGO_PROFILE_DEV_DEBUG", "CARGO_PROFILE_TEST_DEBUG"}
    ]
    overrides.extend(name for name in (
        "RUSTC", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "RUSTC_BOOTSTRAP",
        "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_BUILD_TARGET", "CARGO_BUILD_JOBS",
    ) if name in env)
    require(not overrides, f"Unexpected compiler or Nextest overrides: {overrides}")


def pair_order(os_name, slot):
    require(os_name in EXPECTED_COUNTS and slot in (1, 2, 3), "Unexpected platform or pair slot")
    return "AB" if (slot % 2 == 1) == (os_name == "macOS") else "BA"


def profile_flags(variant):
    require(variant in ("A", "B"), f"Unexpected arm {variant}")
    if variant == "A":
        return []
    return [
        "--config", "profile.test.package.grooviq-project.opt-level=1",
        "--config", "profile.test.package.grooviq-engine.opt-level=1",
    ]


def test_command(variant):
    return NEXT + profile_flags(variant)


def doc_command(variant):
    return ["cargo", "test", "--workspace", "--all-features", "--doc"] + profile_flags(variant)


def arm_provenance(pair, number):
    require(number in (1, 2), f"Unexpected arm number {number}")
    variant = pair_order(pair["platform"], pair["slot"])[number - 1]
    require(pair["order"][number - 1] == variant, "Unexpected pair order")
    return {**pair, "position": number, "variant": variant, "test_opt_level": 2 if variant == "A" else 1}


def save(path, data):
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def output(command):
    return subprocess.check_output(command, encoding="utf-8", timeout=60).strip()


def logged_run(directory, name, command, *, show_skips=False):
    path = directory / f"{name}.log"
    env = dict(os.environ)
    if show_skips:
        # JUnit omits ignored tests. This changes presentation only.
        env["NEXTEST_STATUS_LEVEL"] = "skip"
    print(f"{name}: {command}", flush=True)
    lines = []
    with path.open("xb") as log:
        start = time.perf_counter()
        with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
            for raw in proc.stdout:
                log.write(raw)
                log.flush()
                sys.stdout.buffer.write(raw)
                sys.stdout.buffer.flush()
                lines.append(ANSI.sub("", raw.decode("utf-8", "replace")).strip())
            status = proc.wait()
        finished = time.perf_counter()
    elapsed = finished - start
    save(directory / f"{name}.json", {"command": command, "wall_seconds": elapsed, "exit": status})
    return status, elapsed, lines, finished


def checked_run(directory, name, command):
    status, _, lines, _ = logged_run(directory, name, command)
    require(status == 0, f"{name} exited with {status}")
    return lines


def test_run(directory, command):
    JUNIT.unlink(missing_ok=True)
    status, elapsed, lines, finished = logged_run(directory, "nextest", command, show_skips=True)
    report = directory / "junit.xml"
    if JUNIT.is_file():
        shutil.copyfile(JUNIT, report)
    require(status == 0 and report.is_file(), f"Nextest exited with {status} or produced no JUnit")
    return elapsed, lines, report, finished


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
    result["cpu"] = (output(["sysctl", "-n", "machdep.cpu.brand_string"]) if result["platform"] == "macOS"
                     else os.environ["PROCESSOR_IDENTIFIER"])
    return result


def frozen_source(sha):
    require(output(["git", "rev-parse", "HEAD"]) == sha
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


def workspace_hashes():
    result = {}
    for package in ("grooviq-engine", "grooviq-project", "grooviq-dsp"):
        libraries = rlibs(package)
        require(len(libraries) == 1, f"Expected one test library for {package}")
        result[package] = sha256(libraries[0])
    return result


def dependency_state(members, witness):
    outside = sorted(path for path, package in fingerprints().items() if package not in members)
    require(outside, "No warm dependency fingerprints")
    return {
        "fingerprints": outside,
        "witness": witness.as_posix(),
        "sha256": sha256(witness),
        "mtime_ns": witness.stat().st_mtime_ns,
    }


def setup(evidence):
    pair = provenance()
    frozen_source(pair["source_sha"])
    profiles = tomllib.loads(Path("Cargo.toml").read_text(encoding="utf-8"))["profile"]
    require("test" not in profiles and all(profiles["dev"]["package"][name]["opt-level"] == 2
            for name in ("grooviq-project", "grooviq-engine")), "Unexpected baseline optimization levels")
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
    members = sorted(pkg["name"] for pkg in metadata["packages"] if pkg["id"] in metadata["workspace_members"])
    require(len(members) == len(metadata["workspace_members"]) > 0
            and Path(metadata["target_directory"]).resolve() == TARGET.parent.resolve(),
            "Invalid workspace members or target directory")
    witnesses = rlibs("memchr")
    require(witnesses, "Exact Rust cache did not provide a memchr rlib")
    save(evidence / "pair.json", {
        "provenance": pair, "tools": tools, "members": members, "rust_cache_exact_match": True,
        "dependencies": dependency_state(members, witnesses[0]),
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


def arm(evidence, pair, number):
    identity = arm_provenance(pair["provenance"], number)
    variant = identity["variant"]
    directory = evidence / variant
    directory.mkdir()
    command = test_command(variant)
    save(directory / "start.json", {"provenance": identity, "command": command})
    frozen_source(identity["source_sha"])
    checked_run(directory, "clean", CLEAN)
    checked_dependencies(pair, workspace_clean=True)

    start = time.perf_counter()
    checked_run(directory, "fmt", FMT)
    clippy = checked_run(directory, "clippy", CLIPPY)
    wall, lines, report, _ = test_run(directory, command)
    hashes = workspace_hashes()
    docs = doc_command(variant)
    status, doc_wall, _, finished = logged_run(directory, "doctests", docs)
    require(status == 0, f"Doctests exited with {status}")
    require(workspace_hashes() == hashes, "Doctests changed native test libraries")
    arm_wall = finished - start

    checked_dependencies(pair)
    frozen_source(identity["source_sha"])
    suite = suite_evidence(lines, report, EXPECTED_COUNTS[identity["platform"]], GOLDENS)
    require(0 < suite["compile_seconds"] <= wall and 0 < suite["test_seconds"] <= wall,
            "Reported compile or test duration exceeds combined elapsed time")
    checked_run(directory, "replays", [sys.executable, "-B", "scripts/verify_nextest_replays.py", str(report)])
    save(directory / "receipt.json", {
        "provenance": identity, "command": command, "suite": suite,
        "doctest_command": docs, "library_sha256": hashes,
        "nextest_seconds": wall, "doctest_seconds": doc_wall,
        "wall_seconds": wall + doc_wall, "arm_wall_seconds": arm_wall,
        "clippy_work": cargo_work(clippy, pair["members"]),
        "nextest_work": cargo_work(lines, pair["members"]),
        "replay_exit": load(directory / "replays.json")["exit"],
        "junit_sha256": sha256(report), "nextest_log_sha256": sha256(directory / "nextest.log"),
    })


def verify_pair(pair, receipts):
    for number, receipt in enumerate(receipts, 1):
        identity = arm_provenance(pair, number)
        require(receipt["provenance"] == identity, f"Incorrect artifact provenance for arm {number}")
        require(receipt["command"] == test_command(identity["variant"]), f"Unexpected Cargo flags in arm {number}")
        require(receipt["doctest_command"] == doc_command(identity["variant"]), "Unexpected doctest flags")
    a, b = receipts
    for package in ("grooviq-engine", "grooviq-project", "grooviq-dsp"):
        same = a["library_sha256"][package] == b["library_sha256"][package]
        require(same == (package == "grooviq-dsp"), f"Unexpected library hash comparison for {package}")
    for field in ("counts", "cases"):
        require(a["suite"][field] == b["suite"][field], f"Unequal Nextest {field} between arms")
    for field in ("clippy_work", "nextest_work"):
        require(a[field] == b[field], f"Unequal {field} between arms")


def compare(evidence, pair):
    receipts = []
    for variant in pair["order"]:
        directory = evidence / variant
        receipt = load(directory / "receipt.json")
        require(receipt["replay_exit"] == load(directory / "replays.json")["exit"] == 0
                and receipt["junit_sha256"] == sha256(directory / "junit.xml")
                and receipt["nextest_log_sha256"] == sha256(directory / "nextest.log"),
                f"Invalid replay receipt or mismatched evidence for {variant}")
        receipts.append(receipt)
    verify_pair(pair, receipts)
    require(receipts[0]["suite"]["run_uuid"] != receipts[1]["suite"]["run_uuid"],
            "Both reports came from the same Nextest run")
    timings = {}
    for receipt in receipts:
        variant = receipt["provenance"]["variant"]
        timings[variant] = {key: receipt[key] for key in ("nextest_seconds", "doctest_seconds", "wall_seconds")}
        timings[variant].update({key: receipt["suite"][key] for key in ("compile_seconds", "test_seconds")})
    delta = {key: timings["B"][key] - timings["A"][key] for key in timings["A"]}
    result = {"provenance": pair, "timings": timings, "B_minus_A_seconds": delta}
    save(evidence / "comparison.json", result)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
        print(f"Pair {pair['slot']} on {pair['platform']} ({pair['order']})", file=summary)
        print("| Arm | Compile (s) | Test (s) | Nextest wall (s) | Doctests (s) | Combined wall (s) |", file=summary)
        print("| --- | ---: | ---: | ---: | ---: | ---: |", file=summary)
        for label, values in (*timings.items(), ("B minus A", delta)):
            print("| " + label + " | " + " | ".join(
                f"{values[key]:.3f}" for key in ("compile_seconds", "test_seconds", "nextest_seconds", "doctest_seconds", "wall_seconds")
            ) + " |", file=summary)


def no_alloc(evidence, pair):
    require(pair["provenance"]["platform"] == "macOS", "Expected macOS default-feature coverage")
    directory = evidence / "default-no-alloc"
    directory.mkdir()
    checked_run(directory, "clean", CLEAN)
    checked_run(directory, "clippy", ["cargo", "clippy", "-p", "grooviq-engine", "--tests", "--locked", "--",
                                     "-D", "warnings"])
    command = ["cargo", "nextest", "run", "-p", "grooviq-engine", "--locked", "--test", "no_alloc", "--profile", "ci"]
    wall, lines, report, _ = test_run(directory, command)
    suite = suite_evidence(lines, report, (53, 1, 0))
    require(all(binary == "grooviq-engine::no_alloc" for binary, _, _ in suite["cases"]), "Wrong no_alloc suite")
    frozen_source(pair["provenance"]["source_sha"])
    save(directory / "receipt.json", {
        "provenance": pair["provenance"], "command": command, "wall_seconds": wall, "suite": suite,
    })


def main(args):
    safe_environment(os.environ)
    evidence = Path(os.environ["G1187_DIR"]) / "evidence"
    if args == ["setup"]:
        setup(evidence)
        return
    pair = load(evidence / "pair.json")
    require(pair["provenance"] == provenance(), "Provenance changed after runner setup")
    if args in (["arm", "1"], ["arm", "2"]):
        arm(evidence, pair, int(args[1]))
    elif args == ["compare"]:
        compare(evidence, pair["provenance"])
    elif args == ["no-alloc"]:
        no_alloc(evidence, pair)
    else:
        raise ValueError(f"Unexpected arguments: {args}")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (ValueError, KeyError, OSError, ET.ParseError, subprocess.SubprocessError) as error:
        sys.exit(f"Paired diagnostic failed: {error}")
