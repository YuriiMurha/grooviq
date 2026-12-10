"""Admit one local benchmark command and record the host conditions around it."""
import argparse
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys


@dataclass
class Process:
    pid: int
    ppid: int
    status: str
    command: str


# ps flattens argv. Permit spaces inside path components, without consuming
# a later absolute-path argument such as "cat /tmp/ms-playwright/...".
PATH_PREFIX = r"(?:(?:[^\s/]+(?: +[^\s/-][^\s/]*)*)?/)*"
BENCH_HASH = r"-[0-9a-f]{16}"
RUST_BENCH = re.compile(
    rf"^{PATH_PREFIX}(?:(?:render|instructions|kernels){BENCH_HASH}|"
    rf"(?:song_export|song_resources|mixer_kernels|rt_workers)(?:{BENCH_HASH})?)(?:\s|$)"
)
BENCH_WITH_FLAG = re.compile(rf"^{PATH_PREFIX}deps/\S+\s+.*?(?<!\S)--bench(?:\s|$)")
PLAYWRIGHT_BROWSER = re.compile(rf"^{PATH_PREFIX}(?:ms-playwright|\.local-browsers)/\S+")
NODE_RUNNER = re.compile(
    rf"^{PATH_PREFIX}node_modules/"
    r"(?:\.bin/(?P<bin>playwright|vitest|cypress)|"
    r"(?P<playwright>@playwright/test|playwright(?:-core)?)/cli\.js|"
    r"(?P<worker>playwright/lib/(?:worker/(?:workerMain|workerProcessEntry)|"
    r"loader/loaderProcessEntry)\.js)|"
    r"(?P<vitest>vitest)/(?:vitest\.mjs|dist/cli\.js)|"
    r"(?P<cypress>cypress)/bin/cypress)(?=\s|$)"
)
# macOS framework Python reports its executable as "Python" in ps.
PYTHON = re.compile(r"python(?:[0-9.]+)?$", re.I)
PYTHON_BENCH = re.compile(
    rf"^(?:-[BEIsSu]+\s+)*{PATH_PREFIX}"
    r"(?:quiet_host|qa-roll-check|capture-instruction-profiles)\.py(?:\s|$)"
)
NODE_BENCH = re.compile(
    rf"^{PATH_PREFIX}(?:(?:grid|notes-edit|export)-budget\.mjs|roll-timing\.cjs)(?:\s|$)"
)


def is_test_runner(name, args):
    first = args.split(maxsplit=1)[0] if args else ""
    if name == "vitest":
        return first == "bench" or "src/roll/budgets.test.ts" in args.split()
    return (name, first) in {("playwright", "test"), ("cypress", "run")}


def is_relevant(command):
    executable, *remainder = command.split(maxsplit=1)
    name = Path(executable).name
    args = remainder[0] if remainder else ""
    if (name in {"cargo", "rustc", "gungraun-runner", "hyperfine"}
            or name.startswith("cargo-")):
        return True
    # Cargo runs hashed executables directly. Browsers from Playwright's cache
    # can also outlive their runner, unlike paths for a normal installed browser.
    if any(pattern.match(command) for pattern in (RUST_BENCH, BENCH_WITH_FLAG, PLAYWRIGHT_BROWSER)):
        return True
    if name in {"sh", "bash"} and PLAYWRIGHT_BROWSER.match(args):
        return True
    if name in {"make", "gmake"}:
        return any(arg == "bench" or arg.startswith("bench-") for arg in args.split())
    if name in {"npm", "npx"}:
        # npm often replaces argv with a process title such as "npm run e2e".
        return bool(re.match(
            r"(?:run (?:e2e|bench|test:e2e|test:browser)(?:\s|$)|"
            r"(?:exec (?:-- )?)?(?:playwright test|cypress run|vitest bench)(?:\s|$)|"
            r".*\bsrc/roll/budgets\.test\.ts(?:\s|$))", args,
        ))
    if name == "node":
        if NODE_BENCH.match(args):
            return True
        runner = NODE_RUNNER.match(args)
        if runner:
            return runner.lastgroup == "worker" or is_test_runner(
                runner.group("bin") or runner.lastgroup, args[runner.end():].lstrip(),
            )
    if name in {"playwright", "cypress", "vitest"}:
        return is_test_runner(name, args)
    if PYTHON.fullmatch(name):
        return bool(PYTHON_BENCH.match(args))
    return name in {"pytest", "uv"} and "pytest-playwright" in args


def relevant_processes(rows, own_pid):
    processes = {}
    for row in rows.splitlines():
        if not row.strip():
            continue
        pid, ppid, status, command = row.split(maxsplit=3)
        process = Process(int(pid), int(ppid), status, command)
        processes[process.pid] = process
    if not processes:
        raise ValueError("empty process table")

    ancestors = {own_pid}
    pid = own_pid
    while pid in processes and processes[pid].ppid not in ancestors:
        pid = processes[pid].ppid
        ancestors.add(pid)

    return [process for process in processes.values()
            if process.pid not in ancestors and process.status[0] not in "ZX"
            and is_relevant(process.command)]


def load_value(value):
    load = float(value)
    if not math.isfinite(load) or load < 0:
        raise ValueError("expected a finite nonnegative number")
    return load


def observe(phase):
    snapshot = {
        "phase": phase,
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "load_1m": None,
        "processes": None,
    }
    errors = []
    try:
        snapshot["load_1m"] = load_value(os.getloadavg()[0])
    except (OSError, ValueError) as error:
        errors.append(f"cannot read one-minute load: {error}")
    try:
        # Both BSD and procps support wide args as the last column. Do not
        # depend on comm, which may be truncated or contain spaces.
        rows = subprocess.check_output(
            ["ps", "-ww", "-axo", "pid=,ppid=,stat=,args="],
            encoding="utf-8", errors="replace",
        )
        snapshot["processes"] = [asdict(process) for process in relevant_processes(rows, os.getpid())]
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        errors.append(f"cannot read process table: {error}")
    if errors:
        snapshot["error"] = ", ".join(errors)
    return snapshot


def contention(snapshot, max_load):
    reasons = []
    if snapshot["load_1m"] is not None and snapshot["load_1m"] > max_load:
        reasons.append(f'one-minute load {snapshot["load_1m"]:g} exceeds {max_load:g}')
    for process in snapshot["processes"] or []:
        reasons.append(f'PID {process["pid"]}: {process["command"]}')
    return reasons


def diagnostic(message):
    print(f"quiet-host: {message}", file=sys.stderr)


def run_guarded(command, path, max_load):
    start = observe("start")
    reasons = contention(start, max_load)
    if "error" in start:
        reasons.append(start["error"])
    if reasons:
        diagnostic("refusing to start:\n  " + "\n  ".join(reasons))
        return 2

    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        start["max_load_1m"] = max_load
        path.write_text(json.dumps(start) + "\n", encoding="utf-8")
    except OSError as error:
        diagnostic(f"cannot write start snapshot: {error}")
        return 2

    try:
        status = subprocess.run(command).returncode
        if status < 0:
            status = 128 - status
    except OSError as error:
        diagnostic(f"cannot launch {command[0]}: {error}")
        status = 127 if isinstance(error, FileNotFoundError) else 126
    except KeyboardInterrupt:
        status = 130

    end = observe("end")
    end["child_status"] = status
    if "error" in end:
        diagnostic(end["error"])
    try:
        with path.open("a", encoding="utf-8") as file:
            file.write(json.dumps(end) + "\n")
    except OSError as error:
        diagnostic(f"cannot write end snapshot: {error}")
    return status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", required=True, type=Path)
    parser.add_argument("command", nargs=argparse.REMAINDER, metavar="-- COMMAND [ARG ...]")
    options = parser.parse_args()
    if len(options.command) < 2 or options.command[0] != "--":
        parser.error("pass the command and its arguments after --")
    try:
        max_load = load_value(os.environ.get("QUIET_HOST_MAX_LOAD", "4"))
    except ValueError as error:
        parser.error(f"invalid QUIET_HOST_MAX_LOAD: {error}")
    return run_guarded(options.command[1:], options.snapshot, max_load)


if __name__ == "__main__":
    sys.exit(main())
