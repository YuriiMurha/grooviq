#!/usr/bin/env python3
"""Schedule the protected Grooviq merge train from a local approved order."""
import argparse
from collections import deque
from contextlib import contextmanager
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time

from merge_train import Batch, GITHUB_READ_TIMEOUT_EXIT, INITIAL_REF_TIMEOUT_EXIT, MacRebuilds
from refresh_install import LockBusy, atomic_json, atomic_text, locked, safe_path

LABEL = "io.github.yuriimurha.grooviq.merge-train"
INTERVAL = 180
# 21 observations span 20 scheduled gaps (about an hour), allowing the
# automatic macOS runner retry. Missed ticks do not count as observations.
HOLD_OBSERVATIONS = 21
TICK_TIMEOUT = 600
TICK_GRACE = 120
LOG_LINES = 2000
DIAGNOSTIC_LINE_CHARS = 4096
TICK_HISTORY = 2000
TICK_LINE_BYTES = 65_536
LAUNCHD_LOG_BYTES = 65_536
REPO = "YuriiMurha/grooviq"
SNAPSHOT_FILES = ("merge_train_agent.py", "refresh_install.py", "merge_train.py")
HOMEBREW_OPT = (Path("/opt/homebrew/opt"), Path("/usr/local/opt"))
ORIGINS = (
    "https://github.com/YuriiMurha/grooviq.git",
    "https://github.com/YuriiMurha/grooviq",
    "git@github.com:YuriiMurha/grooviq.git",
)
MAIN = "refs/remotes/origin/main"
MAIN_REF = "refs/heads/main"
BATCH_BRANCH = "merge-train/batch"
BATCH_REF = f"refs/heads/{BATCH_BRANCH}"
SHA = re.compile(r"[a-f0-9]{40}")
ENTRY = re.compile(r"([1-9][0-9]*)=[a-f0-9]{40}")
BATCH = re.compile(r"batch=([1-9]|10)")
TESTED_BATCH = re.compile(r"Tested batch ([a-f0-9]{40})")
MERGED = re.compile(r"Merged #([1-9][0-9]*) at ([a-f0-9]{40})")
SQUASH_ATTEMPT = re.compile(r"Squash attempt #([1-9][0-9]*) ([a-f0-9]{40}) after ([a-f0-9]{40})")
REMOVED = re.compile(r"Removed #[1-9][0-9]* from the train\b")
BUSY_SKIP = "skipped: busy"
STOP_SKIP = "skipped: STOP file"
NETWORK_PROBE_PASSED = "network probe passed"
NETWORK_RESUMED = "resumed: network"
NO_APPROVED_HEAD = re.compile(r"Held #[1-9][0-9]*: no approved head\.")
MEMBER_LIST = r"#[1-9][0-9]*(?: #[1-9][0-9]*)*"
WAITING_BATCH = re.compile(
    rf"Waiting for batch ([a-f0-9]{{40}}) \({MEMBER_LIST}\)(?:: PR checks on {MEMBER_LIST})?\."
)
# The child prints a check name when the check has no URL.
HELD_BATCH = re.compile(r"Held batch ([a-f0-9]{40}): (?:re-run|unproven Mac skip:) \S.*\.")
HELD_BY_MAIN = re.compile(r"Held #[1-9][0-9]*: (?:main is red \(.+\)|Mac state of main unverified)"
                          r"(?:; dispatch ci-mac-full\.yml on main)?\.")
STOP_INSTRUCTIONS = "\n".join((
    "touch ~/.grooviq-train/STOP",
    "make merge-train-agent-disable",
    "launchctl disable gui/$(id -u)/" + LABEL,
    "launchctl bootout gui/$(id -u)/" + LABEL,
))
WRITE_OUTPUT = re.compile(r"^(?:Merged|Pushed|Removed|Stopped at|Squash attempt)\b")
WRITE_ERROR = re.compile(
    r"\b(?:Git push|GitHub (?:POST|PUT|PATCH|DELETE)|Stopped at|Merged so far)\b", re.IGNORECASE
)
FETCH = ("fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head")
GIT_COMMANDS = {
    ("remote", "get-url", "origin"),
    ("remote", "get-url", "--push", "--all", "origin"),
    (*FETCH, "origin", f"+{MAIN_REF}:{MAIN}"),
    ("rev-parse", "--verify", f"{MAIN}^{{commit}}"),
    ("rev-parse", "--path-format=absolute", "--git-common-dir"),
    ("ls-remote", "--refs", "origin", MAIN_REF, BATCH_REF),
    ("worktree", "list", "--porcelain", "-z"),
}
ADD_WORKTREE = ("worktree", "add", "--detach", "--no-checkout", "--quiet")
REMOVE_WORKTREE = ("worktree", "remove", "--force")
SCRIPT_OBJECT = re.compile(r"([a-f0-9]{40}):scripts/([^/]+)")
OBJECT_REF = re.compile(r"[a-f0-9]{40}\^(?:\{tree\})?")
CI_RUN_COMMAND = ("gh", "run", "list", "--repo", REPO, "--branch", BATCH_BRANCH,
                  "--workflow", "ci.yml", "--limit", "100", "--json", "databaseId,headSha")
NETWORK_FAILURE = re.compile(
    r"\bHTTP(?:/\d+(?:\.\d+)?)?\s+5\d\d\b|"
    r"failed to connect|error connecting|connection (?:error|refused|reset|timed out|closed|aborted)|"
    r"could not resolve host|network is unreachable|no such host|i/o timeout|TLS handshake timeout|"
    r"returned error: 5\d\d\b|operation timed out|ssl_error_syscall|ssl_connect|not closed cleanly|"
    r"early eof|unexpected disconnect|no route to host|host is down|"
    # gh can return the Go error from Client.Do or directly from reading the body.
    r'(?m:^(?:Merge train stopped: )?'
    r'(?:(?:Get "https://api\.github\.com/[^"\r\n]+": )?'
    r'(?:unexpected EOF|http: unexpected EOF reading trailer|'
    r'http2: client (?:connection lost|conn could not be established)|'
    r'http2: server sent GOAWAY and closed the connection; '
    r'LastStreamID=\d+, ErrCode=[^,\r\n]+, debug="[^\r\n]*")|'
    r'Get "https://api\.github\.com/[^"\r\n]+": '
    r'(?:EOF|net/http: HTTP/1\.x transport connection broken: unexpected EOF))\r?$)',
    re.IGNORECASE,
)

AUTH_FAILURE = re.compile(
    r"permission denied|authentication failed|could not read username|terminal prompts disabled|"
    r"(?:returned error:\s*|\bHTTP(?:/\d+(?:\.\d+)?)?\s+)(?:401|403)\b",
    re.IGNORECASE,
)
SOURCE_CHANGED = "merge-train scripts changed on main since enable; re-run make merge-train-agent-enable"


# The wrapper needs a system interpreter to report the loss of its pinned Python.
# It shares the normal journal's directory lock and atomic replacement.
MISSING_PYTHON_JOURNAL = """
use strict;
use warnings;
use Fcntl qw(LOCK_EX);
use File::Temp qw(tempfile);
use JSON::PP qw(decode_json encode_json);
use POSIX qw(strftime);

my ($state, $limit) = @ARGV;
my $path = "$state/ticks.jsonl";
die "Refusing symlinked tick journal" if -l $state || -l $path;
open(my $dir, '<', $state) or die $!;
flock($dir, LOCK_EX) or die $!;
my @rows;
if (-e $path) {
    open(my $journal, '<', $path) or die $!;
    @rows = <$journal>;
    close($journal) or die $!;
    my $last = @rows ? eval { decode_json($rows[-1]) } : undef;
    exit 0 if $last && ($last->{status} // '') eq 'error'
        && ($last->{reason}[0] // '') eq 'pinned python missing';
}
my ($stream, $temp) = tempfile('.ticks-XXXXXX', DIR => $state, UNLINK => 1);
push @rows, encode_json({recorded_utc => strftime('%Y-%m-%dT%H:%M:%SZ', gmtime),
                         status => 'error', exit_code => 127, reason => ['pinned python missing']}) . "\n";
splice(@rows, 0, @rows - $limit) if @rows > $limit;
print {$stream} @rows or die $!;
close($stream) or die $!;
rename($temp, $path) or die $!;
"""


class FetchFailed(RuntimeError):
    """The agent's read-only fetch did not complete."""


class LandingLedgerFailed(RuntimeError):
    """The pending tick must retain its transcript for ledger recovery."""


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def require_runtime():
    if sys.version_info < (3, 12):
        raise RuntimeError("Grooviq merge-train agent requires Python 3.12+; set REFRESH_PYTHON.")


def parse_order(raw):
    entries, seen = [], set()
    batch = None
    for number, line in enumerate(raw.splitlines(), 1):
        entry = line.partition("#")[0].strip()
        if not entry:
            continue
        if entry.startswith("batch="):
            match = BATCH.fullmatch(entry)
            if match is None or batch is not None:
                raise ValueError(f"Order line {number}: expected at most one batch=<1..10>.")
            batch = int(match[1])
            continue
        match = ENTRY.fullmatch(entry)
        if match is None:
            raise ValueError(f"Order line {number}: expected PR=<full lowercase SHA>.")
        pr = match[1]
        if pr in seen:
            raise ValueError(f"Order line {number}: PR #{pr} is listed twice.")
        seen.add(pr)
        entries.append(entry)
    return entries, 4 if batch is None else batch


def read_text(path):
    try:
        return safe_path(path).read_bytes().decode("utf-8")
    except FileNotFoundError:
        return None


def optional_record(path):
    # Re-enabling can repair a broken registration. Source verification remains strict.
    try:
        record = json.loads(read_text(path) or "{}")
    except (OSError, RuntimeError, ValueError):
        return {}
    return record if isinstance(record, dict) else {}


def mac_budget(state):
    record = optional_record(state / "mac-rebuild.json")
    sha, count = record.get("sha"), record.get("count")
    if isinstance(sha, str) and SHA.fullmatch(sha) and type(count) is int and 0 <= count <= MacRebuilds.LIMIT:
        return {"sha": sha, "count": count}
    return None


def last_observation(lines):
    for distance, line in enumerate(reversed(lines), 1):
        row = json.loads(line)
        if row["status"] != BUSY_SKIP:
            return distance, row
    return 0, None


def ordinary_batch_hold(record):
    if record["status"] != "completed" or record.get("stderr"):
        return None
    tips = record.get("after")
    if not tips or tips != record.get("before") or not tips.get("main") or "batch" not in tips:
        return None
    lines = [line for line in record["stdout"] if line]
    if lines and lines[-1] == "No eligible PRs in the merge train." and tips["batch"] is None:
        # A red main can prevent the first batch from being built at all.
        held = [line for line in lines[:-1] if not NO_APPROVED_HEAD.fullmatch(line)]
        if held and all(HELD_BY_MAIN.fullmatch(line) for line in held):
            return held[0]
    if lines and tips["batch"]:
        hold = WAITING_BATCH.fullmatch(lines[-1]) or HELD_BATCH.fullmatch(lines[-1])
        if hold and hold[1] == tips["batch"] and all(NO_APPROVED_HEAD.fullmatch(line) for line in lines[:-1]):
            return lines[-1]
    return None


def read_tick_output(root):
    def read(name):
        try:
            return safe_path(root / name).read_text(encoding="utf-8", errors="replace")
        except FileNotFoundError:
            return ""

    return read("stdout"), read("stderr")


class Agent:
    def __init__(self, repo, home=None, *, launchctl=subprocess.run, origins=ORIGINS):
        self.repo = safe_path(repo)
        self.home = safe_path(home or Path.home())
        self.state = safe_path(self.home / "Library/Application Support/Grooviq Ops/merge-train")
        self.plist = safe_path(self.home / "Library/LaunchAgents" / (LABEL + ".plist"))
        self.order = self.state / "order"
        self.kill_switch = self.home / ".grooviq-train" / "STOP"
        self.stopped = self.state / "stopped"
        self.log = self.state / "tick.log"
        self.ticks = self.state / "ticks.jsonl"
        self.landings = self.state / "ledger.jsonl"
        self.launchd_log = self.state / "launchd.stderr.log"
        self.registration = self.state / "registration.json"
        self.disabled = self.state / "disabled"
        self.tick_lock = self.state / "tick.lock"
        self.control_lock = self.state / "control.lock"
        self.launchctl = launchctl
        self.origins = origins
        self.domain = f"gui/{os.getuid()}"
        executable = Path(sys.executable)
        self.python = str(executable if any(executable.is_relative_to(root) for root in HOMEBREW_OPT)
                          else executable.resolve())
        self.env = {name: value for name, value in os.environ.items()
                    if name in ("TMPDIR", "LANG", "USER", "SSH_AUTH_SOCK") or name.startswith("GH_")}
        self.env.update(HOME=str(self.home), DEVELOPER_DIR="/Library/Developer/CommandLineTools",
                        PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
                        GIT_TERMINAL_PROMPT="0")

    def git_allowed(self, args):
        # Validate caller arguments before adding trusted global Git options.
        if args in GIT_COMMANDS:
            return True
        if len(args) == 2 and args[0] in ("show", "rev-parse"):
            script = SCRIPT_OBJECT.fullmatch(args[1])
            return script is not None and script[2] in SNAPSHOT_FILES
        if len(args) == 3 and args[:2] == ("rev-parse", "--verify"):
            return OBJECT_REF.fullmatch(args[2]) is not None
        if len(args) == 5 and args[:3] == ("show", "--no-patch", "--format=%B"):
            return SHA.fullmatch(args[3]) is not None and args[4] == "--"
        if len(args) == len(FETCH) + 3 and args[:-1] == (*FETCH, "--refmap=", "origin"):
            return SHA.fullmatch(args[-1]) is not None
        if len(args) == len(ADD_WORKTREE) + 2 and args[:-2] == ADD_WORKTREE and SHA.fullmatch(args[-1]):
            path = Path(args[-2])
        elif len(args) == len(REMOVE_WORKTREE) + 1 and args[:-1] == REMOVE_WORKTREE:
            path = Path(args[-1])
        else:
            return False
        return (path.name == "checkout" and path.parent.name.startswith("tick-")
                and path.parent.parent == self.state)

    def git(self, *args):
        if not self.git_allowed(args):
            raise RuntimeError("Git command is not allowed in the merge-train agent.")
        command = ["git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-C", str(self.repo)]
        return subprocess.run([*command, *args], env=self.env, check=True, capture_output=True, timeout=90).stdout

    def verify_origin(self):
        fetch = self.git("remote", "get-url", "origin").decode().strip()
        push = self.git("remote", "get-url", "--push", "--all", "origin").decode().splitlines()
        if fetch not in self.origins or not push or any(url not in self.origins for url in push):
            raise RuntimeError("Automatic merge train requires the canonical Grooviq origin.")

    def refresh_main(self):
        self.verify_origin()
        try:
            self.git(*FETCH, "origin", f"+{MAIN_REF}:{MAIN}")
        except (OSError, subprocess.SubprocessError) as error:
            raise FetchFailed(f"Pre-train fetch failed: {error}") from error
        revision = self.git("rev-parse", "--verify", f"{MAIN}^{{commit}}").decode().strip()
        if not SHA.fullmatch(revision):
            raise RuntimeError("Invalid fetched origin/main SHA.")
        return revision

    def prune_checkouts(self):
        for field in self.git("worktree", "list", "--porcelain", "-z").split(b"\0"):
            if field.startswith(b"worktree "):
                path = Path(os.fsdecode(field.removeprefix(b"worktree ")))
                if (path.name == "checkout" and path.parent.name.startswith("tick-")
                        and path.parent.parent == self.state):
                    self.git(*REMOVE_WORKTREE, str(safe_path(path)))
        for root in self.state.glob("tick-*"):
            shutil.rmtree(safe_path(root))

    @contextmanager
    def checkout(self, revision):
        # The tick's flock and mismatch file live in the shared Git directory.
        root = Path(tempfile.mkdtemp(prefix="tick-", dir=self.state))
        script, worktree = root / "merge_train.py", root / "checkout"
        keep_scratch = False
        added = False
        try:
            source = f"{revision}:scripts/merge_train.py"
            blob = self.git("rev-parse", source).decode().strip()
            raw = self.git("show", source)
            # Git hashes a blob's type and byte count along with its contents.
            digest = hashlib.sha1(f"blob {len(raw)}\0".encode("ascii") + raw).hexdigest()
            if digest != blob:
                raise RuntimeError("Train script bytes do not match the verified blob.")
            script.write_bytes(raw)
            self.git(*ADD_WORKTREE, str(worktree), revision)
            added = True
            yield worktree, script
        except (KeyboardInterrupt, LandingLedgerFailed):
            # An interrupted child or an unsettled ledger still needs the scratch files.
            keep_scratch = True
            raise
        finally:
            if not keep_scratch:
                if added:
                    # An empty index from --no-checkout looks dirty to Git.
                    self.git(*REMOVE_WORKTREE, str(worktree))
                shutil.rmtree(root)

    def run_tick(self, worktree, script, entries, batch, *, lock_fd=None):
        deadline = time.monotonic() + TICK_TIMEOUT
        args = [self.python, "-I", "-u", "-S", "-B", str(script), "--order", *entries, "--batch", str(batch),
                "--agent-deadline", str(deadline)]
        if json.loads(read_text(self.registration) or "{}").get("mac_rebuilds") is True:
            try:
                raw = read_text(self.order) or ""
                if parse_order(raw) == (entries, batch):
                    args.extend(["--mac-rebuild-order", hashlib.sha256(raw.encode()).hexdigest()])
            except (OSError, RuntimeError, ValueError):
                pass  # The optional replacement needs a fresh order. Normal checks can proceed.
        root = script.parent
        timed_out = False
        # The train can keep writing even if the supervisor exits between squashes.
        with (root / "stdout").open("xb") as stdout_file, (root / "stderr").open("xb") as stderr_file:
            with subprocess.Popen(args, cwd=worktree, env=self.env, stdin=subprocess.DEVNULL,
                                  stdout=stdout_file, stderr=stderr_file, start_new_session=True,
                                  pass_fds=() if lock_fd is None else (lock_fd,)) as process:
                try:
                    process.wait(timeout=TICK_TIMEOUT + TICK_GRACE)
                except subprocess.TimeoutExpired:
                    timed_out = True
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    process.wait()
        stdout, stderr = read_tick_output(root)
        if timed_out:
            raise subprocess.TimeoutExpired(args, TICK_TIMEOUT + TICK_GRACE, output=stdout, stderr=stderr)
        result = process.returncode
        if result >= 0 and time.monotonic() >= deadline:
            result = 124
        return subprocess.CompletedProcess(args, result, stdout, stderr)

    def set_order(self, raw):
        entries, batch = parse_order(raw)
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        with locked(self.control_lock):
            atomic_text(safe_path(self.order), raw)
        return {"status": "order saved", "entries": len(entries), "batch": batch}

    def status(self):
        stop = read_text(self.stopped)
        service = self.launch("print", f"{self.domain}/{LABEL}", check=False)
        disabled = self.launch("print-disabled", self.domain, check=False)
        disabled_match = re.search(rf'"{re.escape(LABEL)}"\s*=>\s*(disabled|enabled|true|false)\b',
                                   os.fsdecode(disabled.stdout or b""))
        plist = safe_path(self.plist)
        registration = optional_record(self.registration)
        python = registration.get("python")
        ticks = (read_text(self.ticks) or "").splitlines()
        _, last_tick = last_observation(ticks)
        age = None
        if last_tick:
            recorded = datetime.datetime.fromisoformat(last_tick["recorded_utc"])
            age = int((datetime.datetime.now(datetime.timezone.utc) - recorded).total_seconds())
        return {"enabled": plist.is_file() and not self.disabled.exists(),
                "stop_file_present": os.path.lexists(self.kill_switch),
                "launchd": {"loaded": service.returncode == 0,
                            "disabled": (disabled_match[1] in ("disabled", "true") if disabled_match
                                         else False if disabled.returncode == 0 else None),
                            "print": os.fsdecode(service.stdout or service.stderr or b""),
                            "print_disabled_exit": disabled.returncode},
                "source_sha": registration.get("source_sha"),
                "mac_rebuilds": registration.get("mac_rebuilds") is True,
                "mac_rebuild_budget": mac_budget(self.state),
                "pinned_python": python, "pinned_python_exists": bool(python and Path(python).is_file() and os.access(python, os.X_OK)),
                "last_tick": last_tick, "last_tick_age_seconds": age,
                "last_tick_stale": age is not None and age > 2 * INTERVAL,
                "order": read_text(self.order), "stopped": json.loads(stop) if stop else None,
                "log": str(self.log), "launchd_log": str(self.launchd_log)}

    def resume(self):
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        with locked(self.tick_lock):
            stop = read_text(self.stopped)
            if stop is not None and json.loads(stop).get("pending"):
                raise RuntimeError("Previous tick is pending; run a tick to latch it first.")
            safe_path(self.stopped).unlink(missing_ok=True)
        return {"status": "resumed"}

    def log_output(self, message, output=""):
        # launchd holds its own descriptors open. Rotate the captured file here.
        log = safe_path(self.log)
        lines = deque(maxlen=LOG_LINES)
        if log.exists():
            with log.open(encoding="utf-8") as stream:
                lines.extend(line.rstrip("\n") for line in stream)
        lines.append(f"{stamp()} {message}")
        lines.extend(line[:DIAGNOSTIC_LINE_CHARS] for line in output.splitlines())
        atomic_text(log, "\n".join(lines) + "\n")

    def remote_tips(self):
        lines = self.git("ls-remote", "--refs", "origin", MAIN_REF, BATCH_REF).decode().splitlines()
        refs = {ref: sha for sha, ref in map(str.split, lines)}
        main, batch = refs.get(MAIN_REF), refs.get(BATCH_REF)
        if not SHA.fullmatch(main or "") or (batch is not None and not SHA.fullmatch(batch)):
            raise RuntimeError("Invalid remote merge-train refs.")
        return {"main": main, "batch": batch}

    def commit_tree(self, sha):
        return self.commit_object(sha, "^{tree}")

    def commit_message(self, sha):
        return self.git("show", "--no-patch", "--format=%B", sha, "--").decode("utf-8")

    def commit_object(self, sha, suffix):
        args = ("rev-parse", "--verify", sha + suffix)
        try:
            return self.git(*args).decode().strip()
        except subprocess.CalledProcessError:
            self.git(*FETCH, "--refmap=", "origin", sha)
            return self.git(*args).decode().strip()

    def ci_run_id(self, sha):
        result = subprocess.run(
            CI_RUN_COMMAND,
            cwd=self.repo, env=self.env, check=True, capture_output=True, timeout=30,
        )
        for run in json.loads(result.stdout):
            if run["headSha"] == sha:
                return run["databaseId"]
        raise RuntimeError(f"No ci run found for tested batch {sha}.")

    def record_tips(self, record, phase):
        record[phase] = None
        try:
            record[phase] = self.remote_tips()
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            record[f"{phase}_error"] = str(error)

    def reconcile_landing(self, stdout, stderr):
        # The last announced PUT may have reached GitHub even if its response was lost.
        lines = stdout.splitlines()
        attempt = next((match for line in reversed(lines) if (match := SQUASH_ATTEMPT.fullmatch(line))), None)
        if attempt is None or any(match[1] == attempt[1] for line in lines
                                  if (match := MERGED.fullmatch(line))):
            return stdout, stderr
        number, approved, parent = attempt.groups()
        definite_rejection = re.search(
            rf"(?m)^Merge train stopped: Stopped at #{number}: "
            rf"(?:[^\n]*\bHTTP (?:405|409|422)\b|GitHub rejected the merge of #{number}:)",
            stderr,
        )
        try:
            result = subprocess.run(["gh", "api", "--method", "GET", f"repos/{REPO}/pulls/{number}"],
                                    cwd=self.repo, env=self.env, check=True, capture_output=True, timeout=30)
            pull = json.loads(result.stdout)
            landed = pull["merge_commit_sha"]
            if (pull["merged"] is True and SHA.fullmatch(landed or "") and pull["head"]["sha"] == approved
                    and pull["base"]["ref"] == "main" and self.commit_object(landed, "^") == parent):
                return "\n".join((*lines, f"Merged #{number} at {landed}", "")), stderr
            raise RuntimeError("GitHub did not yet confirm the approved squash and parent")
        except (OSError, RuntimeError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
            if definite_rejection:
                return stdout, stderr
            return stdout, f"{stderr.rstrip()}\nUnconfirmed squash of #{number}: {error}.\n".lstrip()

    def reconcile_tick_output(self, scratch, stdout, stderr):
        confirmed, stderr = self.reconcile_landing(stdout, stderr)
        if confirmed != stdout:
            # Keep the confirmed squash available even if the next GitHub read fails.
            try:
                atomic_text(safe_path(scratch / "stdout"), confirmed)
            except (OSError, RuntimeError) as error:
                raise LandingLedgerFailed(f"Could not persist confirmed squash: {error}") from error
        return confirmed, stderr

    def record_landing(self, record):
        try:
            self._record_landing(record)
        except (OSError, RuntimeError, ValueError) as error:
            raise LandingLedgerFailed(f"Could not persist landing ledger: {error}") from error

    def _record_landing(self, record):
        tested, merges = None, []
        for line in record["stdout"]:
            if batch := TESTED_BATCH.fullmatch(line):
                tested, merges = batch[1], []
            elif match := MERGED.fullmatch(line):
                merges.append([int(match[1]), match[2]])
        if not merges:
            return

        landed = merges[-1][1]
        path = safe_path(self.landings)
        lines = (read_text(path) or "").splitlines(keepends=True)
        for index, line in enumerate(lines):
            previous = json.loads(line)
            if (previous["tested_batch"], previous["landed_tip"]) == (tested, landed):
                if previous["landed_prefix"] != merges:
                    return
                row = previous.copy()
                break
        else:
            index, previous = len(lines), None
            row = dict(recorded_utc=record["recorded_utc"], tested_batch=tested, landed_tip=landed,
                       landed_prefix=merges,
                       landed_tree=None, tested_tree=None, match=None, ci_run_id=None, status="partial")
        # Git objects are immutable. Only retry evidence the previous read could not verify.
        for key, sha in (("landed_tree", landed), ("tested_tree", tested)):
            if sha is not None and row[key] is None:
                try:
                    row[key] = self.commit_tree(sha)
                except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                    row[f"{key}_error"] = str(error)
                else:
                    row.pop(f"{key}_error", None)
        if tested is not None and row["ci_run_id"] is None:
            try:
                row["ci_run_id"] = self.ci_run_id(tested)
            except (OSError, RuntimeError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
                row["ci_error"] = str(error)
            else:
                row.pop("ci_error", None)
        # Older partial rows could record matching trees without verifying membership.
        if row["status"] == "partial" and row["landed_tree"] and row["tested_tree"]:
            row["match"] = row["landed_tree"] == row["tested_tree"]
            try:
                members = Batch.parse(self.commit_message(tested)).members
            except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                row["tested_members_error"] = str(error)
            else:
                row.pop("tested_members_error", None)
                if [number for number, _ in merges] == [number for number, _ in members]:
                    row["status"] = "complete" if row["match"] else "mismatch"
        if row != previous:
            lines[index:index + 1] = [json.dumps(row) + "\n"]
        elif not record.get("recovered_pending"):
            return
        # An interrupted write may be visible even if the directory sync did not complete.
        atomic_text(path, "".join(lines))

    def append_tick(self, record, *, only_if_held=False, nonblocking=False):
        path = safe_path(self.ticks)
        # STOP and busy skips do not own the tick lock.
        directory = os.open(self.state, os.O_RDONLY)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0))
            lines = deque(maxlen=TICK_HISTORY)
            if path.exists():
                with path.open(encoding="utf-8") as stream:
                    lines.extend(stream)
            distance, previous = last_observation(lines)
            prior_streak = previous.get("hold_streak", 0) if previous else 0
            if only_if_held and not prior_streak:
                return None
            if record["status"] == STOP_SKIP and previous and previous["status"] == STOP_SKIP:
                return None
            if record["status"] == BUSY_SKIP and len(lines) == TICK_HISTORY:
                # Busy skips must not erase the freshness or retry observation.
                retry_distance = next((offset for offset, line in enumerate(reversed(lines), 1)
                                       if "network_streak" in json.loads(line)), 0)
                for offset in range(len(lines), 0, -1):
                    if offset not in (distance, retry_distance):
                        del lines[-offset]
                        break
            alert = None
            hold = ordinary_batch_hold(record)
            if hold and not os.path.lexists(self.kill_switch):
                if not prior_streak or record["after"] != previous["after"]:
                    prior_streak = 0
                record = {**record, "hold_streak": min(prior_streak + 1, HOLD_OBSERVATIONS)}
                if record["hold_streak"] == HOLD_OBSERVATIONS:
                    record.update(status="held-stuck", reason=[hold])
                    if prior_streak < HOLD_OBSERVATIONS:
                        alert = (f"HELD-STUCK after {HOLD_OBSERVATIONS} confirmed observations. {hold} "
                                 "Inspect the indicated PR or batch checks.")
            line = json.dumps(record) + "\n"
            if len(line.encode("utf-8")) > TICK_LINE_BYTES:
                bounded = {key: record[key] for key in ("recorded_utc", "status", "exit_code",
                           "network_streak", "network_only", "hold_streak", "order_sha256",
                           "timed_out", "recovered_pending",
                           "before", "after") if key in record}
                if "reason" in record:
                    bounded["reason"] = [line[:384] for line in record["reason"][:20]]
                if "agent_error" in record:
                    bounded["agent_error"] = record["agent_error"][:1024]
                bounded["output_truncated"] = True
                line = json.dumps(bounded) + "\n"
                while len(line.encode("utf-8")) > TICK_LINE_BYTES and bounded.get("reason"):
                    bounded["reason"].pop()
                    line = json.dumps(bounded) + "\n"
            lines.append(line)
            atomic_text(path, "".join(lines))
            return alert
        finally:
            os.close(directory)

    def last_network_tick(self):
        for line in reversed((read_text(self.ticks) or "").splitlines()):
            previous = json.loads(line)
            if "network_streak" in previous:
                return previous if previous["status"] != "stopped" else {}
        return {}

    def latch(self, record, output, reason, *, pending=False, scratch=None, network_only=False):
        tail = "".join(output.splitlines(keepends=True)[-200:]).encode("utf-8")[-65_536:]
        stop = {"recorded_utc": stamp(), "output": tail.decode("utf-8", errors="ignore"),
                "order_sha256": record.get("order_sha256"),
                "reason": [line[:DIAGNOSTIC_LINE_CHARS] for line in reason], "pending": pending}
        if scratch is not None:
            stop["scratch"] = scratch
        if network_only:
            stop["network_only"] = True
        atomic_json(safe_path(self.stopped), stop)

    def probe_network(self):
        self.verify_origin()
        main = self.remote_tips()["main"]
        result = subprocess.run(
            ["gh", "api", "--hostname", "github.com", "--method", "GET",
             f"repos/{REPO}/git/ref/heads/main", "--jq", ".object.sha"],
            cwd=self.repo, env=self.env, check=True, capture_output=True, timeout=30,
        )
        if result.stdout.decode().strip() != main:
            raise RuntimeError("Git and GitHub API probes disagree on main.")

    def recovery_pause(self):
        if os.path.lexists(self.kill_switch):
            return STOP_SKIP
        if os.path.lexists(self.disabled):
            return "disabled"
        return None

    def recover_network(self, record, stopped_at):
        latched = {"status": "latched"}
        record.update(recorded_utc=stamp(), network_probe_for=stopped_at, exit_code=0)
        if pause := self.recovery_pause():
            record["status"] = pause
            return latched
        _, previous = last_observation((read_text(self.ticks) or "").splitlines())
        try:
            self.probe_network()
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            record.update(status="network probe failed", reason=[str(error)[:384]])
            return latched
        if pause := self.recovery_pause():
            record["status"] = pause
            return latched
        if (previous and previous["status"] == NETWORK_PROBE_PASSED
                and previous.get("network_probe_for") == stopped_at):
            record.update(status=NETWORK_RESUMED, network_streak=0)
            return {"status": NETWORK_RESUMED, "exit_code": 0,
                    "alert": "Git and GitHub API recovered on two consecutive ticks. Network stop cleared."}
        record["status"] = NETWORK_PROBE_PASSED
        return latched

    def ledger(self):
        rows = []
        for line in (read_text(self.landings) or "").splitlines():
            row = json.loads(line)
            run = row["ci_run_id"]
            url = f"https://github.com/{REPO}/actions/runs/{run}" if run else "—"
            match = {True: "yes", False: "no", None: "—"}[row["match"]]
            rows.append(f"| {row['tested_batch'] or '—'} | {url} | {row['landed_tip']} | "
                        f"{row['landed_tree'] or '—'} | {row['tested_tree'] or '—'} | "
                        f"{match} | {row['status']} |")
        return rows

    def tick(self, *, show_output=False):
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        if os.path.lexists(self.kill_switch):
            self.append_tick({"recorded_utc": stamp(), "exit_code": 0, "status": STOP_SKIP})
            return {"status": STOP_SKIP, "exit_code": 0}
        require_runtime()
        try:
            with locked(self.tick_lock) as lock:
                record = {}
                try:
                    outcome = self._tick(record, show_output, lock.fileno())
                    alert = self.append_tick(
                        record or {"recorded_utc": stamp(), **outcome}, only_if_held=not record,
                    )
                    if outcome["status"] == "stopped":
                        outcome["reason"] = [line[:384] for line in record["reason"][:20]]
                    if outcome["status"] in ("completed", BUSY_SKIP, "retry: network", STOP_SKIP):
                        safe_path(self.stopped).unlink(missing_ok=True)
                    if outcome["status"] == NETWORK_RESUMED:
                        if pause := self.recovery_pause():
                            self.append_tick({"recorded_utc": stamp(), "exit_code": 0, "status": pause})
                            return {"status": "latched"}
                        safe_path(self.stopped).unlink()
                    if alert:
                        outcome["alert"] = alert
                    return outcome
                except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                    detail = getattr(error, "stderr", None)
                    if isinstance(detail, bytes):
                        detail = detail.decode("utf-8", "replace")
                    reason = (detail or str(error)).splitlines()[-20:]
                    stop = read_text(self.stopped)
                    saved = json.loads(stop) if stop is not None else {}
                    if (stop is None or saved.get("network_only") is True
                            or (saved.get("pending") and not isinstance(error, LandingLedgerFailed))):
                        self.latch(record, detail or str(error), reason)
                    record.setdefault("recorded_utc", stamp())
                    record.setdefault("exit_code", getattr(error, "returncode", 1))
                    record.setdefault("reason", reason)
                    record.update(status="error", agent_error=str(error), network_streak=0)
                    self.log_output(f"agent error: {error}", detail or "")
                    self.append_tick(record)
                    return {"status": "error", "error": str(error)}
        except LockBusy:
            outcome = {"status": "busy"}
            try:
                self.append_tick({"recorded_utc": stamp(), "exit_code": os.EX_TEMPFAIL, "status": BUSY_SKIP},
                                 nonblocking=True)
            except (OSError, RuntimeError, ValueError) as error:
                outcome["warning"] = f"Could not journal busy tick: {str(error)[:256]}"
            return outcome

    def _tick(self, record, show_output, lock_fd):
        stop = read_text(self.stopped)
        if stop is not None:
            saved = json.loads(stop)
            if saved.get("pending"):
                stdout, stderr = "", ""
                scratch = saved.get("scratch")
                if scratch and scratch.startswith("tick-") and Path(scratch).name == scratch:
                    root = self.state / scratch
                    stdout, stderr = self.reconcile_tick_output(root, *read_tick_output(root))
                reason = ["previous tick did not finish"]
                record.update(recorded_utc=stamp(), exit_code=1, status="stopped", network_streak=0,
                              reason=reason, recovered_pending=True,
                              stdout=stdout.splitlines(), stderr=stderr.splitlines())
                self.record_landing(record)
                self.latch(saved, saved["output"] + stdout + stderr, reason)
                self.log_output("orphaned tick output", stdout + stderr)
            elif (saved.get("pending") is False and saved.get("network_only") is True
                  and isinstance(saved.get("recorded_utc"), str)):
                return self.recover_network(record, saved["recorded_utc"])
            self.prune_checkouts()
            return {"status": "latched"}
        self.prune_checkouts()
        if safe_path(self.disabled).exists():
            return {"status": "disabled"}
        raw = read_text(self.order)
        entries, batch = parse_order(raw or "")
        if not entries:
            return {"status": "no order"}
        record.update(recorded_utc=stamp(), order_sha256=hashlib.sha256(raw.encode("utf-8")).hexdigest())
        try:
            revision = self.refresh_main()
        except FetchFailed as error:
            cause = error.__cause__
            detail = os.fsdecode(getattr(cause, "stderr", "") or str(error))
            # This fetch has made no train writes. Bound retries for unknown transport errors too.
            network = not AUTH_FAILURE.search(detail)
            confirmed = isinstance(cause, subprocess.TimeoutExpired) or NETWORK_FAILURE.search(detail)
            status = self.record_result(record, "pre-train fetch", 1, "", detail,
                                        network=network, recoverable=bool(confirmed))
            return {"status": status, "exit_code": 1, "log": str(self.log)}
        try:
            self.verify_sources(revision)
        except RuntimeError as error:
            status = self.record_result(record, f"source {revision}", 1, "", str(error))
            return {"status": status, "exit_code": 1, "log": str(self.log)}
        self.record_tips(record, "before")
        with self.checkout(revision) as (worktree, script):
            if os.path.lexists(self.kill_switch):
                record.update(status=STOP_SKIP, exit_code=0)
                return {"status": STOP_SKIP, "exit_code": 0}
            self.latch(record, "", ["tick in progress"], pending=True, scratch=script.parent.name)
            if os.path.lexists(self.kill_switch):
                record.update(status=STOP_SKIP, exit_code=0)
                return {"status": STOP_SKIP, "exit_code": 0}
            try:
                # Keep the scheduler lock held until an orphaned train exits.
                result = self.run_tick(worktree, script, entries, batch, lock_fd=lock_fd)
            except subprocess.TimeoutExpired as error:
                result = subprocess.CompletedProcess(error.cmd, 124, error.stdout, error.stderr)
            stdout, stderr = self.reconcile_tick_output(script.parent, result.stdout or "", result.stderr or "")
            if show_output:
                print(stdout, end="", flush=True)
                print(stderr, end="", file=sys.stderr, flush=True)
            code = result.returncode
            stdout_lines, stderr_lines = stdout.splitlines(), stderr.splitlines()
            output = stdout + "\n" + stderr
            network = ((code == INITIAL_REF_TIMEOUT_EXIT
                        or (code == GITHUB_READ_TIMEOUT_EXIT and not AUTH_FAILURE.search(stderr))
                        or (code == 1 and NETWORK_FAILURE.search(output)))
                       and not any(WRITE_OUTPUT.match(line) for line in stdout_lines + stderr_lines)
                       and not WRITE_ERROR.search(stderr)
                       and "BYPASS" not in output)
            # Keep the pending scratch recoverable until the landing is in the ledger.
            record["stdout"] = stdout_lines
            self.record_landing(record)
            confirmed = (not AUTH_FAILURE.search(output)
                         and (code in (INITIAL_REF_TIMEOUT_EXIT, GITHUB_READ_TIMEOUT_EXIT)
                              or NETWORK_FAILURE.search(stderr)))
            status = self.record_result(record, f"source {revision}", code, stdout, stderr,
                                        network=network, recoverable=bool(confirmed), timed_out=code == 124)
            self.record_tips(record, "after")
        return {"status": status, "exit_code": record["exit_code"], "log": str(self.log)}

    def record_result(self, record, source, code, stdout, stderr, *,
                      network=False, recoverable=False, timed_out=False):
        stdout_lines, stderr_lines = stdout.splitlines(), stderr.splitlines()
        previous = self.last_network_tick() if network else {}
        prior_streak = previous.get("network_streak", 0)
        streak = prior_streak + 1 if network else 0
        # A healthy probe may miss a broken endpoint. An ordinary tick must pass before recovering again.
        first_failure = prior_streak == 0 and previous.get("status") != NETWORK_RESUMED
        network_only = network and recoverable and (first_failure or previous.get("network_only") is True)
        if network_only:
            record["network_only"] = True
        status = {0: "completed", os.EX_TEMPFAIL: BUSY_SKIP}.get(code, "stopped")
        reason = (stderr_lines or stdout_lines)[-20:]
        if code == 0:
            anomalies = [line for line in stdout_lines + stderr_lines if "BYPASS" in line]
            anomalies.extend(line for line in stdout_lines if REMOVED.match(line))
            if anomalies:
                status, code, reason = "stopped", 1, anomalies[-20:]
        if timed_out:
            reason.insert(0, f"Tick exceeded the {TICK_TIMEOUT}-second wall-clock limit.")
        if 0 < streak < 3:
            status = "retry: network"
        if streak >= 3:
            reason.insert(0, "Three consecutive ticks reported a network or HTTP 5xx failure.")
        if status == "stopped":
            reason = reason or [f"Train exited {code}."]
            self.latch(record, stdout + stderr, reason, network_only=network_only)
            record["reason"] = reason
        record.update(exit_code=code, status=status, timed_out=timed_out, stdout=stdout_lines, stderr=stderr_lines)
        if code != os.EX_TEMPFAIL:
            record["network_streak"] = streak
        self.log_output(f"{source}, tick exit {code} ({status})", stdout + stderr)
        return status

    def launch(self, *args, check=True):
        return self.launchctl(["/bin/launchctl", *args], check=check, capture_output=True, timeout=15)

    def unload(self):
        service = f"{self.domain}/{LABEL}"
        result = self.launch("bootout", service, check=False)
        if result.returncode and self.launch("print", service, check=False).returncode == 0:
            result.check_returncode()

    def script_blobs(self, revision):
        return {name: self.git("rev-parse", f"{revision}:scripts/{name}").decode().strip()
                for name in SNAPSHOT_FILES}

    def verify_sources(self, revision):
        registration = json.loads(read_text(self.registration) or "{}")
        registered = self.plist.is_file() or bool(registration)
        if registered:
            try:
                blobs = self.script_blobs(revision)
            except subprocess.CalledProcessError as error:
                raise RuntimeError(SOURCE_CHANGED) from error
            if blobs != registration.get("script_blobs"):
                raise RuntimeError(SOURCE_CHANGED)
        for name in SNAPSHOT_FILES[:2] if registered else SNAPSHOT_FILES:
            raw = self.git("show", f"{revision}:scripts/{name}")
            if Path(__file__).with_name(name).read_bytes() != raw:
                raise RuntimeError(f"Tick requires exact reviewed merged source: {name}")

    def enable(self, mac_rebuilds=None):
        require_runtime()
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        common = Path(self.git("rev-parse", "--path-format=absolute", "--git-common-dir").decode().strip())
        if common.name != ".git" or not common.is_dir():
            raise RuntimeError("Automatic merge train requires a stable shared repository.")
        stable_repo = safe_path(common.parent)
        with locked(self.control_lock), locked(self.tick_lock), locked(common / "merge-train.lock"):
            stop = read_text(self.stopped)
            entries, _ = parse_order(read_text(self.order) or "")
            revision = self.refresh_main()
            # Opt in for the supervised evening and retain that choice across re-pins.
            if mac_rebuilds is None:
                mac_rebuilds = optional_record(self.registration).get("mac_rebuilds") is True
            outcome = {"status": "enabled", "interval_seconds": INTERVAL, "source_sha": revision,
                       "mac_rebuilds": mac_rebuilds,
                       "order_entries": entries}
            if stop is not None:
                if json.loads(stop).get("pending"):
                    outcome["next_step"] = ("Run make merge-train-agent-tick to recover the pending tick. "
                                            "Investigate the stop, then run make merge-train-agent-resume.")
                else:
                    outcome["next_step"] = ("The agent is still latched. Investigate the stop, "
                                            "then run make merge-train-agent-resume.")
            payloads = {}
            for name in SNAPSHOT_FILES:
                path = safe_path(Path(__file__).with_name(name))
                raw = self.git("show", f"{revision}:scripts/{name}")
                if path.read_bytes() != raw:
                    raise RuntimeError(f"Enable requires exact reviewed merged source: {name}")
                payloads[name] = raw.decode("utf-8")
            blobs = self.script_blobs(revision)
            version = safe_path(self.state / "versions" / revision)
            version.mkdir(parents=True, exist_ok=True, mode=0o700)
            for name, source in payloads.items():
                atomic_text(safe_path(version / name), source)
            (self.home / ".grooviq-train").mkdir(parents=True, exist_ok=True, mode=0o700)
            wrapper = safe_path(version / "launchd-tick")
            log = safe_path(self.launchd_log)
            args = [self.python, "-E", "-s", "-S", "-B", str(version / SNAPSHOT_FILES[0]),
                    "--repo", str(stable_repo), "tick", "--quiet"]
            script = ("#!/bin/sh\n"
                      f"log={shlex.quote(str(log))}\n"
                      'if [ -L "$log" ]; then echo "Refusing symlinked launchd log." >&2; exit 1; fi\n'
                      'size=$(/usr/bin/wc -c 2>/dev/null < "$log") || size=0\n'
                      f'if [ "$size" -ge {LAUNCHD_LOG_BYTES} ]; then : > "$log"; fi\n'
                      f"if [ ! -f {shlex.quote(self.python)} ] || [ ! -x {shlex.quote(self.python)} ]; then\n"
                      '  echo "Grooviq merge train needs its pinned Python 3.12+; reinstall Python and re-enable." >&2\n'
                      f"  /usr/bin/env -i /usr/bin/perl -f - {shlex.quote(str(self.state))} {TICK_HISTORY}"
                      " <<'GROOVIQ_MISSING_PYTHON'\n"
                      f"{MISSING_PYTHON_JOURNAL}GROOVIQ_MISSING_PYTHON\n"
                      "  exit 127\nfi\n"
                      f"exec {shlex.join(args)}\n")
            atomic_text(wrapper, script)
            wrapper.chmod(0o755)
            plist = plistlib.dumps({"Label": LABEL, "ProgramArguments": [str(wrapper)],
                                    "StartInterval": INTERVAL,
                                    "RunAtLoad": False, "StandardOutPath": str(log),
                                    "StandardErrorPath": str(log)}).decode("utf-8")
            atomic_text(safe_path(self.disabled), "registration in progress\n")
            self.plist.parent.mkdir(parents=True, exist_ok=True)
            if self.plist.exists():
                self.unload()
            atomic_text(safe_path(self.plist), plist)
            atomic_json(safe_path(self.registration),
                        {"python": self.python, "source_sha": revision, "script_blobs": blobs,
                         "mac_rebuilds": mac_rebuilds})
            self.launch("enable", f"{self.domain}/{LABEL}")
            self.launch("bootstrap", self.domain, str(self.plist))
            self.disabled.unlink()
        return outcome

    def disable(self):
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        with locked(self.control_lock):
            atomic_text(safe_path(self.disabled), "disabled by operator\n")
            try:
                with locked(self.tick_lock):
                    if self.plist.exists():
                        self.unload()
                        self.plist.unlink()
            except LockBusy:
                # Bootout interrupts the supervisor. Let the in-flight train finish.
                return {"status": "unload deferred",
                        "reason": "Disable recorded; re-run make merge-train-agent-disable after the active tick ends."}
        return {"status": "disabled"}


class AgentHelp(argparse.ArgumentParser):
    def format_help(self):
        return f"{STOP_INSTRUCTIONS}\n\n{super().format_help()}"


def main():
    parser = AgentHelp(description=__doc__,
                                    formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[1])
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("enable").add_argument("--mac-rebuilds", choices=("on", "off"))
    for command in ("disable", "status", "resume", "ledger"):
        commands.add_parser(command)
    commands.add_parser("tick").add_argument("--quiet", action="store_true")
    order = commands.add_parser("set-order", help="read approved PR heads from stdin, one per line")
    order.add_argument("--make-order", help="read the whitespace-separated Make ORDER value instead")
    order.add_argument("--batch", help="write the Make BATCH value with --make-order")
    args = parser.parse_args()
    if args.command == "status":
        print(STOP_INSTRUCTIONS, flush=True)
    if sys.platform != "darwin":
        parser.error("local merge-train agent requires macOS")
    try:
        require_runtime()
        agent = Agent(args.repo)
        if args.command == "set-order":
            if args.make_order is None:
                raw = sys.stdin.read()
            else:
                if args.batch is not None and not BATCH.fullmatch(f"batch={args.batch}"):
                    raise ValueError("Expected BATCH in 1..10.")
                raw = f"batch={args.batch}\n" if args.batch is not None else ""
                raw += "".join(entry + "\n" for entry in args.make_order.split())
            value = agent.set_order(raw)
        elif args.command == "enable":
            option = args.mac_rebuilds if args.mac_rebuilds is not None else os.environ.get("MAC_REBUILDS")
            if option not in (None, "on", "off"):
                parser.error("MAC_REBUILDS must be on or off")
            value = agent.enable(None if option is None else option == "on")
        elif args.command == "tick":
            value = agent.tick(show_output=not args.quiet)
        else:
            value = getattr(agent, args.command)()
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Merge-train agent: {str(error)[:2048]}\n")
    if args.command == "ledger":
        for row in value:
            print(row)
        return 0
    if (args.command != "tick" or not args.quiet or value.get("alert") or value.get("warning")
            or value["status"] in ("stopped", "error")):
        print(json.dumps(value, indent=2)[:4096] if args.command == "tick" and args.quiet
              else json.dumps(value, indent=2))
    return int(value.get("status") in ("stopped", "error"))


if __name__ == "__main__":
    sys.exit(main())
