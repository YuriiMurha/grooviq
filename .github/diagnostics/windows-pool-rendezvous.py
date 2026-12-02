"""Run the pinned #1010 A/B comparison and retain raw and parsed Nextest results."""

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
from collections import Counter
from xml.etree import ElementTree

# Hosted Windows may redirect stdout through a legacy code page.
sys.stdout.reconfigure(encoding="utf-8")

BINARY = "grooviq-engine::mixer_workers"
CASE = "live_pool_matches_serial_across_partitions_and_reroutes"
FILTER = f"binary_id(={BINARY}) & test(={CASE})"
FIXTURE = "engine/tests/mixer_workers.rs"
REPORT = Path("target/nextest/ci/junit.xml")
COMMAND = [
    "cargo", "nextest", "run", "--locked", "--workspace", "--all-features",
    "--profile", "ci",
]
MARKERS = re.compile(r"GROOVIQ_DIAG_(RENDEZVOUS|PCM|WORKER_WITNESS|FAULT|HEALTH)\b")


def git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args], text=True, timeout=30).strip()


def run(args, cwd, log, timeout):
    print(f"{cwd.name}: {args} → {log.name}", flush=True)
    env = dict(os.environ, NO_COLOR="1")
    with log.open("wb") as stream:
        process = subprocess.Popen(
            args, cwd=cwd, env=env, stdout=stream, stderr=subprocess.STDOUT,
            start_new_session=os.name != "nt",
        )
        try:
            return process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            if os.name == "nt":
                # Terminate Cargo, Nextest and their children before the other arm runs.
                result = subprocess.run(
                    ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                    capture_output=True, timeout=20,
                )
                if result.returncode:
                    raise RuntimeError(f"Could not terminate the timed-out process tree: {result.stderr!r}")
            else:
                os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=20)
            return None


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_and_patch(path, sha, patch, receipt):
    actual = git(path, "rev-parse", "HEAD")
    receipt.update(expected_sha=sha, actual_sha=actual)
    print(f"{path.name}: expected={sha} actual={actual}", flush=True)
    require(actual == sha and not git(path, "status", "--porcelain"), f"Unexpected checkout: {path}")
    receipt["fixture_before"] = git(path, "rev-parse", f"HEAD:{FIXTURE}")
    # Apply to the index first so the same patch works regardless of runner Git's
    # checkout newline settings, then materialize exactly that staged file.
    git(path, "apply", "--cached", "--check", str(patch))
    git(path, "apply", "--cached", str(patch))
    git(path, "checkout-index", "-f", "--", FIXTURE)
    require(git(path, "status", "--porcelain") == f"M  {FIXTURE}", f"Unexpected patch scope: {path}")
    receipt["fixture_after"] = git(path, "rev-parse", f":{FIXTURE}")


def classify(code, stdout, junit, full_workspace):
    if code not in (0, 100):
        return "invalid", "timeout" if code is None else f"nextest-exit-{code}", []
    try:
        log = stdout.read_text(encoding="utf-8", errors="replace")
        run_ids = re.findall(r"Nextest run ID ([0-9a-f-]{36}) with nextest profile: ci", log)
        root = ElementTree.parse(junit).getroot()
        require(
            root.tag == "testsuites" and root.get("name") == "nextest-run"
            and len(run_ids) == 1 and root.get("uuid") == run_ids[0],
            "missing or mismatched Nextest run ID",
        )
        all_cases = root.findall("testsuite/testcase")
        cases = [
            case for case in all_cases
            if case.get("classname") == BINARY and case.get("name") == CASE
        ]
        require(len(cases) == 1, f"expected one completed target case, found {len(cases)}")
        require(full_workspace or len(all_cases) == 1, "isolated run contained other cases")

        case = cases[0]
        require(case.get("timestamp") and case.get("time"), "target case lacks execution evidence")
        tags = [child.tag for child in case if child.tag not in ("system-out", "system-err")]
        require(tags in ([], ["failure"], ["error"]), f"unexpected case status {tags}")

        if not full_workspace:
            require((code == 100) == bool(tags), "target status disagrees with Nextest exit code")
        elif code == 0:
            require(not tags, "target failed despite workspace success")

        # The unique diagnostic markers appear in final output even if the case
        # subsequently passes. On a failure prefer the case's captured output.
        # The JUnit failure element repeats the last panic before the captured
        # stderr in XML order. Use the actual stream to preserve panic order.
        case_log = "\n".join(case.findtext(tag, "") for tag in ("system-err", "system-out"))
        marked = case_log if MARKERS.search(case_log) else log
        markers = [line.strip() for line in marked.splitlines() if MARKERS.search(line)]
        signatures = list(dict.fromkeys(MARKERS.search(line)[1].lower() for line in markers))
        if tags:
            return "fail", " → ".join(signatures) or f"other-{tags[0]}", markers
        return "pass", " → ".join(signatures) if signatures else "clean", markers
    except (OSError, ElementTree.ParseError, ValueError) as error:
        return "invalid", str(error), []


def attempt(path, evidence, index, full_workspace):
    prefix = evidence / f"{index:02d}-{path.name}"
    stdout = prefix.with_suffix(".stdout.txt")
    junit = prefix.with_suffix(".junit.xml")
    source_report = path / REPORT
    source_report.unlink(missing_ok=True)
    args = [*COMMAND, "--no-tests", "fail", "--success-output", "final", "--color", "never"]
    if not full_workspace:
        args += ["-E", FILTER]
    code = run(args, path, stdout, timeout=720 if full_workspace else 450)
    if source_report.is_file():
        shutil.copyfile(source_report, junit)
    status, signature, markers = classify(code, stdout, junit, full_workspace)
    result = {
        "arm": path.name, "round": index, "exit_code": code, "result": status,
        "signature": signature, "markers": markers, "stdout": stdout.name,
        "junit": junit.name if junit.is_file() else None,
    }
    prefix.with_suffix(".status.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(f"{path.name} round {index}: {status}, {signature}", flush=True)
    return result


def summarize(evidence, provenance, results, requested):
    lines = [
        "## Windows Pool parity diagnostic (#1010)",
        "",
        f"Mode: {provenance['mode']}. Hosted runner image: "
        f"{provenance['ImageOS']} {provenance['ImageVersion']}.",
        "",
        "| Arm | SHA | Requested | Recorded | Pass | Fail | Invalid | Signatures |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ]
    complete = True
    for name in ("main", "base"):
        arm = [result for result in results if result["arm"] == name]
        counts = Counter(result["result"] for result in arm)
        signatures = Counter(f"{result['result']}/{result['signature']}" for result in arm)
        details = "; ".join(f"{key} × {count}" for key, count in sorted(signatures.items()))
        sha = provenance["arms"][name]["expected_sha"]
        lines.append(
            f"| {name} | `{sha}` | {requested} | {len(arm)} | "
            f"{counts['pass']} | {counts['fail']} | {counts['invalid']} | "
            f"{details.replace('|', '/').replace(chr(10), ' ') or '—'} |"
        )
        complete &= counts["pass"] + counts["fail"] == requested
    if "setup_error" in provenance:
        lines += ["", f"Setup or harness error: {provenance['setup_error']}"]
    if any(result["exit_code"] == 100 for result in results) and requested == 1:
        lines += ["", "A workspace test failed in at least one arm. See the per-arm JUnit for non-target failures."]
    if not complete:
        lines += ["", "Incomplete series. Missing or invalid trials carry no comparison evidence."]
    output = "\n".join(lines) + "\n"
    (evidence / "summary.md").write_text(output, encoding="utf-8")
    (evidence / "provenance.json").write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as summary:
        summary.write(output)
    print(output, flush=True)
    return complete


def main():
    workspace = Path(os.environ["GITHUB_WORKSPACE"])
    evidence = Path(os.environ["RUNNER_TEMP"]) / "grooviq-1010"
    evidence.mkdir()
    full_workspace = os.environ.get("DIAGNOSTIC_FULL_WORKSPACE") == "true"
    requested = 1 if full_workspace else 20
    patch = Path(__file__).with_suffix(".patch").resolve()
    provenance = {
        field: os.environ.get(field, "")
        for field in ("GITHUB_REF", "GITHUB_SHA", "GITHUB_WORKFLOW_REF", "GITHUB_WORKFLOW_SHA",
                      "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT",
                      "RUNNER_NAME", "RUNNER_OS", "RUNNER_ARCH", "RUNNER_ENVIRONMENT",
                      "ImageOS", "ImageVersion")
    }
    provenance.update(
        mode="unfiltered workspace" if full_workspace else "isolated case, lower contention",
        cache="disabled; both workspace targets start cold",
        order="main/base on odd rounds; base/main on even rounds",
        patch_sha256=hashlib.sha256(patch.read_bytes()).hexdigest(),
        arms={name: {"expected_sha": os.environ[f"{name.upper()}_SHA"]} for name in ("main", "base")},
    )
    results = []
    try:
        require(
            provenance["RUNNER_ENVIRONMENT"] == "github-hosted"
            and provenance["RUNNER_OS"] == "Windows" and provenance["RUNNER_ARCH"] == "X64",
            "expected one hosted Windows x64 runner",
        )
        require(
            git(workspace / "diagnostic", "rev-parse", "HEAD")
            == provenance["GITHUB_SHA"] == provenance["GITHUB_WORKFLOW_SHA"],
            "diagnostic checkout did not match the dispatch and workflow SHA",
        )
        for name, receipt in provenance["arms"].items():
            verify_and_patch(workspace / name, receipt["expected_sha"], patch, receipt)
        for version in ("before", "after"):
            require(
                len({arm[f"fixture_{version}"] for arm in provenance["arms"].values()}) == 1,
                f"fixture blobs differ {version} applying the patch",
            )
        # Cargo's profile and feature graph match the failed workspace run. Build
        # both arms first so no measured attempt includes the initial compilation.
        for name in provenance["arms"]:
            path = workspace / name
            ui = path / "app" / "ui"
            provenance["arms"][name]["free_bytes_before_build"] = shutil.disk_usage(path).free
            for label, args, cwd, timeout in [
                ("rustup", ["rustup", "toolchain", "install"], path, 180),
                ("rust", ["rustc", "-vV"], path, 30),
                ("nextest", ["cargo", "nextest", "--version"], path, 30),
                ("npm-ci", ["cmd.exe", "/d", "/c", "npm", "ci"], ui, 300),
                ("ui-build", ["cmd.exe", "/d", "/c", "npm", "run", "build"], ui, 300),
                ("build", [*COMMAND, "--no-run"], path, 2100),
            ]:
                log = evidence / f"{name}-{label}.txt"
                require(run(args, cwd, log, timeout) == 0, f"{name} {label} failed; see {log.name}")
                if label == "rust":
                    require("release: 1.100.0" in log.read_text(), f"{name} unexpected Rust version")
                if label == "nextest":
                    require("cargo-nextest 0.9.151" in log.read_text(), f"{name} unexpected Nextest version")
        for index in range(1, requested + 1):
            order = ("main", "base") if index % 2 else ("base", "main")
            for name in order:
                results.append(attempt(workspace / name, evidence, index, full_workspace))
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError) as error:
        provenance["setup_error"] = str(error)
    return 0 if summarize(evidence, provenance, results, requested) else 1


if __name__ == "__main__":
    raise SystemExit(main())
