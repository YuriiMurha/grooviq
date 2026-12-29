"""Test a batch of approved Grooviq PRs before squash-merging it into main."""

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import math
import os
from os import EX_TEMPFAIL
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlencode
from uuid import uuid4

REPO = "YuriiMurha/grooviq"
LABEL = "merge-train"
AUTO_MERGE = "BYPASS risk: GitHub auto-merge is enabled"
ACTIONS_APP = 15368
REPO_ID = 1459356589
CI_WORKFLOW_ID = 419584594  # Must match ci-mac-rust-shadow.cjs and ci-mac-guard.yml.
ACTIONS_RUN_URL = f"https://github.com/{REPO}/actions/runs/"
ACTIONS_JOB_LINK = re.compile(rf"{re.escape(ACTIONS_RUN_URL)}([1-9][0-9]*)(?:/job/([1-9][0-9]*))?")
RUST = ("rust (macos-latest)", "rust (windows-latest)")
REQUIRED = (*RUST, "ui")
PILOT_REQUIRED = (*REQUIRED, "e2e")
SELECTOR = "changes"
LINUX = "dsp-wasm32"
WASM_BUILD = "Run cargo build -p grooviq-dsp --target wasm32-unknown-unknown"
BUDGET_RUNNER = "Note-edit budget runner tests"
BUDGETS = ("Optimized 10,000-note edit budget", "Optimized 8-second export budget")
PENDING = {None, "queued", "in_progress", "pending", "requested", "waiting"}
FAILED = {"failure", "timed_out", "startup_failure", "action_required", "stale", "neutral", "skipped"}
SHA = re.compile(r"[a-f0-9]{40}")
ENTRY = re.compile(r"([1-9][0-9]*)=([a-f0-9]{40})")
MEMBER = re.compile(r"Train-(PR|Suspect): ([1-9][0-9]*) ([a-f0-9]{40})")
MAIN_REF = "refs/heads/main"
BATCH_BRANCH = "merge-train/batch"
BATCH_REF = f"refs/heads/{BATCH_BRANCH}"
INITIAL_REF_TIMEOUT_EXIT = 80
GITHUB_READ_TIMEOUT_EXIT = 81
AGENT_LABEL = "io.github.yuriimurha.grooviq.merge-train"
ATTENDED_TRAIN = ("Run make merge-train-agent-disable, then make merge-train ORDER=… with approved heads, "
                  "then make merge-train-order ORDER=… with the heads still approved, "
                  "make merge-train-agent-enable, and make merge-train-agent-resume.")
FAILED_TRAIN_GUIDANCE = (ATTENDED_TRAIN + " To drop suspects from the order, use make merge-train-order, "
                         "then make merge-train-agent-resume.")
E2E_READ_ERRORS = (OSError, subprocess.SubprocessError, ValueError)
E2E_HOLD_GUIDANCE = ("Review the archived evidence. Repair and requalify the affected heads, "
                     "or record a scoped infrastructure false alarm. "
                     f"Then use the attended hold workflow. {ATTENDED_TRAIN}")


class EvidenceRefused(RuntimeError):
    """Stable PR evidence that cannot authorize a merge."""


class TickDeadline(RuntimeError):
    """The unattended tick reached a safe stopping point after its deadline."""


class InitialRefTimeout(RuntimeError):
    """The initial read of main and batch refs expired before any train writes."""


class GitHubReadTimeout(subprocess.TimeoutExpired):
    """An explicit GitHub GET timed out."""


def check_deadline(deadline, operation):
    if deadline is not None and time.monotonic() >= deadline:
        raise TickDeadline(f"tick deadline reached before {operation}.")


@dataclass
class Batch:
    base: str
    members: list[tuple[int, str]]
    suspects: list[tuple[int, str]]
    mac_required: bool = False

    def message(self):
        return "\n".join([
            "Merge train batch", "",
            # Refresh qualification reads the final paragraph as membership only.
            *(["Train-Mac: required", ""] if self.mac_required else []),
            f"Train-Base: {self.base}",
            *(f"Train-PR: {number} {head}" for number, head in self.members),
            *(f"Train-Suspect: {number} {head}" for number, head in self.suspects),
        ])

    @classmethod
    def parse(cls, message):
        def malformed():
            return RuntimeError("Missing or malformed batch trailers.")

        *header, trailers = message.strip().split("\n\n")
        if header not in (["Merge train batch"], ["Merge train batch", "Train-Mac: required"]):
            raise malformed()
        first, *lines = trailers.split("\n")
        base = first.removeprefix("Train-Base: ")
        if first == base or not SHA.fullmatch(base):
            raise malformed()
        members, suspects, seen = [], [], set()
        for line in lines:
            match = MEMBER.fullmatch(line)
            if match is None:
                raise malformed()
            kind, number, head = match.groups()
            number = int(number)
            if number in seen or (kind == "PR" and suspects):
                raise malformed()
            seen.add(number)
            (members if kind == "PR" else suspects).append((number, head))
        if not members:
            raise malformed()
        return cls(base, members, suspects, mac_required=len(header) == 2)


def parse_order(entries):
    order = {}
    for entry in entries:
        match = ENTRY.fullmatch(entry)
        if match is None:
            raise ValueError(f"Expected PR=<full lowercase SHA>, got {entry!r}.")
        number, head = match.groups()
        number = int(number)
        if number in order:
            raise ValueError(f"PR #{number} is listed twice in ORDER.")
        order[number] = head
    return order


def labelled(pr):
    return any(label["name"] == LABEL for label in pr["labels"])


def hold_reason(pr, head, approved):
    if pr["state"] != "open" or not labelled(pr):
        return "PR closed or no longer enrolled"
    source = pr["head"]["repo"]
    if pr["draft"] or pr["base"]["ref"] != "main" or not source or source["full_name"] != REPO:
        return "expected a ready, same-repository PR into main"
    if pr["auto_merge"] is not None:
        return AUTO_MERGE
    if approved is None:
        return "no approved head"
    if pr["head"]["sha"] != head or head != approved:
        return "head moved; supply the new approved head"
    return None


def api_time(value):
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ")


def linux_budget_status(job):
    if job.get("status") and job["status"] in PENDING and job.get("conclusion") is None:
        return "pending"
    if (job.get("status") != "completed"
            or job.get("labels") != ["ubuntu-latest"] or job.get("runner_group_name") != "GitHub Actions"
            or type(job.get("runner_id")) is not int or job["runner_id"] <= 0
            or not isinstance(job.get("steps"), list)):
        return "unproven"
    # A runner/setup failure is not evidence against a batch member.
    if job.get("conclusion") == "failure" and any(
        step.get("name") in (WASM_BUILD, BUDGET_RUNNER, *BUDGETS) and step.get("status") == "completed"
        and step.get("conclusion") == "failure" for step in job["steps"]
    ):
        return "failure"
    if job.get("conclusion") != "success":
        return "unproven"
    results = []
    for name in BUDGETS:
        matches = [step for step in job["steps"] if step.get("name") == name]
        if len(matches) != 1 or matches[0].get("status") != "completed":
            return "unproven"
        results.append(matches[0].get("conclusion"))
    if results == ["success", "success"]:
        return "success"
    return "skipped" if results == ["skipped", "skipped"] else "unproven"


def check_status(repo, head, *, scope, git=None, batch_base=None, checks=None):
    if checks is None:
        checks = repo.checks(head)
    selected = checks.get(SELECTOR, (None, ""))[0] == "success"
    failures, cancelled, pending = [], [], False
    mac_skipped = scope in ("batch", "main") and checks.get(RUST[0], (None,))[0] == "skipped"
    for name in repo.required:
        if mac_skipped and name == RUST[0]:
            continue
        if name not in checks and scope == "main":
            continue
        state, url = checks.get(name, (None, ""))
        if state == "skipped":
            if scope == "batch":
                state = "cancelled"
            elif scope == "pr" and name in (*RUST, "e2e"):
                state = "success" if selected else "cancelled"
        if state in FAILED:
            failures.append(f"{name} ({state})")
        elif state == "cancelled":
            if scope != "pr" or (url or name) not in cancelled:
                cancelled.append(url or name)
        elif state in PENDING:
            pending = True
        elif state != "success":
            raise RuntimeError(f"Unexpected required check state for {name} on {head}: {state}")
    # A failed peer is actionable independently of the Mac skip. Never allow
    # a missing selector or disputed skip to turn that failure into a retry.
    if scope == "batch" and not (failures or pending or cancelled):
        jobs = repo.batch_jobs(head, checks)
        budgets = linux_budget_status(jobs.get(LINUX, {}))
        if budgets == "pending":
            pending = True
        elif budgets == "failure":
            failures.append(f"{LINUX} (failure)")
        elif budgets == "unproven" or (budgets == "skipped" and not mac_skipped):
            cancelled.append(f"{LINUX} (unproven Linux budgets)")
        elif mac_skipped:
            decision = "CI evidence missing or inconsistent"
            if selected and git is not None and batch_base and repo.confirm_mac_skip(jobs):
                decision = git.mac_decision(head, batch_base, budgets=budgets == "skipped")
            if budgets == "skipped" and decision == "skip-mac":
                # Retrying the same run carries the selector's disputed exemption.
                cancelled.append("unproven Mac skip: unproven Linux budget skip")
            elif decision != ("skip-budgets" if budgets == "skipped" else "skip-mac"):
                cancelled.append(f"unproven Mac skip: {decision[:300]}")
    return ", ".join(failures), ", ".join(cancelled), pending


def batch_hold(active, reason):
    action = reason if reason.startswith("unproven Mac skip:") else f"re-run {reason}"
    return f"Held batch {active}: {action}."


def reject(repo, number, head, reason):
    if repo.reject(number, head, reason):
        print(f"Removed #{number} from the train: {reason}.")
    else:
        print(f"Held #{number}: the failed head {head} is no longer current.")


def main_check_hold(repo, git, base, failed_checks=""):
    checks = repo.checks(base)
    failures, _, pending = check_status(repo, base, scope="main", checks=checks)
    if failures:
        return f"main is red ({failures})"
    if LINUX in failed_checks and LINUX in checks:
        state = checks[LINUX][0]
        if state == "failure":
            return f"main is red ({LINUX})"
        pending |= state in PENDING
    if pending:
        return f"main is pending at {base}"
    if RUST[0] not in failed_checks or checks.get(RUST[0], (None,))[0] == "success":
        return None
    full_failure = repo.full_mac_failure(git, base)
    if full_failure:
        return f"{full_failure}; dispatch ci-mac-full.yml on main"
    return None


def eligible(repo, git, candidate, order, base, *, wait_for_checks=False, quiet=False):
    """Return None only for a pending member whose active batch should be preserved."""
    number, head = candidate
    reason = hold_reason(repo.pull(number), head, order.get(number))
    if reason:
        if not quiet:
            print(f"Held #{number}: {reason}.")
        return False
    try:
        failures, cancelled, pending = check_status(repo, head, scope="pr", checks=repo.pr_checks(number, head))
    except EvidenceRefused as error:
        if not quiet:
            print(f"Held #{number}: CI evidence refused: {error}.")
        return False
    if quiet:
        return not (failures or cancelled or pending)
    if failures:
        main_hold = main_check_hold(repo, git, base, failures)
        if main_hold:
            print(f"Held #{number}: {main_hold}.")
        else:
            reject(repo, number, head, failures)
        return False
    if cancelled:
        print(f"Held #{number}: re-run {cancelled}.")
    elif pending:
        if wait_for_checks:
            return None
        print(f"Held #{number}: waiting for required checks on {head}.")
    return not (cancelled or pending)


class MacRebuilds:
    """One optional replacement at the end of a locked supervisor tick."""
    LIMIT = 5

    def __init__(self, state, deadline, order_digest):
        self.state = state
        self.path = state / "mac-rebuild.json"
        self.deadline = deadline
        self.order_digest = order_digest

    def enabled(self):
        return (time.monotonic() + 100 < self.deadline
                and not os.path.lexists(Path.home() / ".grooviq-train/STOP")
                and not os.path.lexists(self.state / "disabled")
                and hashlib.sha256((self.state / "order").read_bytes()).hexdigest() == self.order_digest)

    def save(self, sha, count):
        tmp = self.path.with_suffix("." + uuid4().hex)
        with tmp.open("x") as f:
            json.dump({"sha": sha, "count": count}, f)
            f.flush()
            os.fsync(f.fileno())
        tmp.replace(self.path)

    @classmethod
    def action(cls, pair, count):
        if not pair:
            return None
        mac, windows = pair
        now = time.time()
        if now - api_time(mac["created_at"]).replace(tzinfo=timezone.utc).timestamp() < 70:
            return None
        if count == cls.LIMIT or windows["status"] == "completed":
            return "switch"
        age = now - api_time(windows["started_at"]).replace(tzinfo=timezone.utc).timestamp()
        if age < 0:
            return None
        return "rebuild" if age < 300 else "switch"

    def replace(self, repo, git, head, batch, *, order=None, limit=4):
        try:
            if not batch.mac_required or not self.enabled():
                return False
            saved = json.loads(self.path.read_text())
            count = saved["count"]
            if saved["sha"] != head or type(count) is not int or not 0 <= count <= self.LIMIT:
                return False
            pair = repo.batch_native_jobs(head)
            action = self.action(pair, count)
            if not action:
                return False
            next_batch = batch
            if action == "switch":
                # Never displace a bisection. The native pins stay in the approved
                # order and get a new budget on the next base after the free batch.
                if batch.suspects or not order:
                    return False
                other = [item for item in order.items() if item not in batch.members]
                plan = plan_batch(repo, git, batch.base, order, other, limit, overtake=head)
                if not plan:
                    return False
                replacement, next_batch, _ = plan
            else:
                if not repo.mac_capacity(self.enabled):
                    return False
                replacement = git.commit(git.tree(head), git.parent(head), batch.message())
            pins = batch.members + next_batch.members if action == "switch" else batch.members
            for number, approved in pins:
                if not self.enabled() or hold_reason(repo.pull(number), approved, approved):
                    return False
            if replacement == head or git.refs() != (batch.base, head) or not self.enabled():
                return False
            fresh = repo.batch_native_jobs(head)
            if self.action(fresh, count) != action or not self.enabled():
                return False
            if fresh[0]["run_id"] != pair[0]["run_id"] or [j["id"] for j in fresh] != [j["id"] for j in pair]:
                return False
            # Reserve the attempt before the leased push. On a lost response,
            # only the proposed tip may continue under this budget.
            if action == "rebuild":
                self.save(replacement, count + 1)
        except (OSError, KeyError, TypeError, ValueError, RuntimeError, subprocess.SubprocessError):
            return False

        if action == "switch":
            publish_batch(repo, git, replacement, head, next_batch, f" ahead of {head} after Mac rebuild window closed")
        else:
            git.publish(replacement, head)
            print(f"Pushed batch {replacement} ({numbers(batch.members)}) replacing {head} "
                  f"for unassigned Mac {fresh[0]['id']} in run {fresh[0]['run_id']} ({count+1}/{self.LIMIT}).", flush=True)
            if count + 1 == self.LIMIT:
                print(f"Mac rebuild limit reached for {replacement}. Leaving it waiting.")
        repo.cancel_replaced_batch(fresh[0]["run_id"], head, replacement, self.enabled)
        return True


def publish_batch(repo, git, head, active, batch, suffix=""):
    git.publish(head, active)
    print(f"Pushed batch {head} ({numbers(batch.members)}){suffix}.", flush=True)
    if repo.mac_rebuilds and batch.mac_required:
        try:
            repo.mac_rebuilds.save(head, 0)
        except OSError:
            print("Mac rebuild budget unavailable. Leaving this batch waiting.")


def plan_batch(repo, git, base, order, candidates, limit, *, suspects=None, overtake=None):
    """Classify independent squashes on main, then verify the exact combined tree."""
    prefer_mac = False if overtake else None
    groups = {False: [], True: []}
    deferred = []
    for candidate in candidates:
        number, head = candidate
        if overtake and not repo.mac_rebuilds.enabled():
            return None
        # Looking beyond the original batch limit must not reject a later head or latch the supervisor.
        quiet = overtake is not None or len(groups[True]) + len(groups[False]) >= limit
        if not eligible(repo, git, candidate, order, base, quiet=quiet):
            continue
        if not git.fetch_pull(number, head):
            if not quiet:
                print(f"Held #{number}: fetched head moved; supply the new approved head.")
            continue
        tree = git.merge_tree(base, head)
        if tree is None:
            if not quiet:
                reject(repo, number, head, "conflicts with main; refresh and re-enrol")
            continue
        if overtake and git.merge_tree(overtake, head) is None:
            continue
        message = f"Train squash of #{number}"
        trial = git.commit(tree, base, message)
        needs_mac = git.mac_decision(trial, None) != "skip-mac"
        # The last squash on main survives restarts. Prefer the opposite kind.
        if prefer_mac is None:
            prefer_mac = git.mac_decision(base, None) == "skip-mac"
        group = groups[needs_mac]
        if len(group) == limit:
            continue
        parent = base
        if group:
            parent = group[-1][1]
            tree = git.merge_tree(parent, head)
            if tree is None:
                if not quiet:
                    print(f"Deferred #{number}: conflicts with an earlier batch member.")
                deferred.append(candidate)
                continue
            trial = git.commit(tree, parent, message)
            if overtake and git.merge_tree(overtake, trial) is None:
                continue
        group.append((candidate, trial, tree, parent))
        if len(groups[prefer_mac]) == limit:
            break
    if not any(groups.values()):
        return None
    selected = prefer_mac if groups[prefer_mac] else not prefer_mac
    group = groups[selected]
    carried = []
    if suspects is not None:
        # A partial landing or a bisection can leave both kinds among the remaining pins.
        skipped = {item[0] for item in groups[not selected]} | set(deferred)
        carried = [item for item in candidates if item in skipped] + suspects
    batch = Batch(base, [item[0] for item in group], carried)
    _, _, tree, parent = group[-1]
    head = git.commit(tree, parent, batch.message())
    decision = git.mac_decision(head, base) or "run-mac (selector unavailable)"
    if selected and decision == "skip-mac":
        decision = "run-mac (individual squash requires Mac)"
    if decision != "skip-mac":
        if overtake:
            return None
        batch.mac_required = True
        head = git.commit(tree, parent, batch.message())
    return head, batch, decision


def build_batch(repo, git, base, active, order, limit, members=(), suspects=()):
    git.fetch(base)
    git.trusted_main = base
    suspects = [candidate for candidate in suspects if eligible(repo, git, candidate, order, base)]
    queue = dict(order)
    while members or suspects or queue:
        bisecting = bool(members or suspects)
        if not members:
            if suspects:
                split = min(limit, (len(suspects) + 1) // 2)
                members, suspects = suspects[:split], suspects[split:]
            else:
                members = list(queue.items())
        for number, _ in members:
            queue.pop(number, None)
        plan = plan_batch(repo, git, base, order, members, limit, suspects=suspects if bisecting else None)
        if plan:
            head, batch, decision = plan
            print(f"Batch {head} Mac decision: {decision[:300]}")
            publish_batch(repo, git, head, active, batch)
            return
        members = ()
    if active:
        git.publish("", active)
    print("No eligible PRs in the merge train.")


def numbers(candidates):
    return " ".join(f"#{number}" for number, _ in candidates)


def error_detail(error):
    detail = getattr(error, "stderr", None)
    if isinstance(detail, bytes):
        detail = detail.decode(errors="replace")
    return detail.strip() if detail else str(error)


def landed_sha(pr):
    head = pr.get("merge_commit_sha")
    if pr["merged"] and isinstance(head, str) and SHA.fullmatch(head):
        return head
    return None


def print_landed(members):
    for number, head in members:
        print(f"Merged #{number} at {head}")


def report_landed(repo, members, *, confirmed=(), show_merges=True):
    landed, unknown = list(confirmed), []
    for number, _ in members:
        try:
            pr = repo.pull(number)
            head = landed_sha(pr)
            if head:
                landed.append((number, head))
            elif pr["merged"]:
                unknown.append(number)
        except Exception as error:
            print(f"Could not verify #{number}: {error_detail(error)}.")
            unknown.append(number)
    if show_merges:
        print_landed(landed[len(confirmed):])
    prefix = ", ".join(f"#{number} at {head}" for number, head in landed)
    unconfirmed = ", ".join(f"#{number}" for number in unknown)
    return f"Merged so far: {prefix or 'none confirmed'}." + (
        f" Unconfirmed: {unconfirmed}." if unknown else ""
    )


def squash(repo, git, active, number, head, expected_main, *, batch_base, agent_deadline=None):
    for attempt in range(4):
        # A retry can supersede the Mac decision between members or on a 405.
        if "e2e" in repo.required:
            try:
                checks = repo.pr_checks(number, head)
            except EvidenceRefused as error:
                raise RuntimeError(f"Held #{number}: CI evidence refused: {error}") from error
            if any(check_status(repo, head, scope="pr", checks=checks)):
                raise RuntimeError(f"Held pr {head}: required checks changed before squash")
        failures, cancelled, pending = check_status(repo, active, scope="batch", git=git, batch_base=batch_base)
        if cancelled:
            raise RuntimeError(batch_hold(active, cancelled))
        if failures or pending:
            raise RuntimeError(f"Held batch {active}: required checks changed before squash")
        main, current = git.refs()
        if main != expected_main:
            raise RuntimeError("main moved before squash")
        if current != active:
            raise RuntimeError("batch branch moved before squash")
        check_deadline(agent_deadline, f"squash of #{number}")
        if agent_deadline is not None:
            print(f"Squash attempt #{number} {head} after {expected_main}")
        try:
            return repo.merge(number, head)
        except Exception as error:
            pr = repo.pull(number)
            if pr["merged"]:
                landed = landed_sha(pr)
                main, current = git.refs()
                if not landed or pr["head"]["sha"] != head or main != landed:
                    raise RuntimeError("GitHub's reported squash does not match the approved head and main tip") from error
                if current != active:
                    raise RuntimeError("batch branch moved during squash; leaving it in place") from error
                git.fetch(main)
                if git.first_parent_chain(expected_main, main) != [landed]:
                    raise RuntimeError("GitHub's reported squash has an unexpected parent") from error
                return landed
            detail = error_detail(error).lower()
            if (attempt == 3 or not isinstance(error, subprocess.CalledProcessError)
                    or "http 405" not in detail or "base branch was modified" not in detail):
                raise
            time.sleep(0.25 * (attempt + 1))


def verify_landed_tree(git, active, main, tested_head, mismatch_file, ack_mismatch=None):
    git.fetch(main)
    landed, tested = git.tree(main), git.tree(tested_head)
    if landed != tested:
        if ack_mismatch == active:
            print(f"Acknowledged tree mismatch for batch {active}.")
            return
        if mismatch_file is not None:
            temp = mismatch_file.with_suffix(".tmp")
            temp.write_text(f"{active}\n")
            temp.replace(mismatch_file)
        raise RuntimeError(f"main tree {landed} != tested tree {tested}; "
                           f"investigate before passing --ack-mismatch {active}")


def recover_prefix(repo, git, active, batch, main, pulls, mismatch_file, ack_mismatch):
    if main == batch.base:
        return 0, []
    landed = []
    for (number, head), pr in zip(batch.members, pulls):
        squash_head = landed_sha(pr)
        if not squash_head or pr["head"]["sha"] != head:
            break
        landed.append((number, squash_head))
    if not landed:
        return 0, []
    git.fetch(main)
    visible = git.first_parent_chain(batch.base, main)
    matched = 0
    for actual, (_, expected) in zip(visible, landed):
        if actual != expected:
            break
        matched += 1
    if not matched:
        return 0, []
    checks = repo.checks(active)
    failures, cancelled, pending = check_status(
        repo, active, scope="batch", git=git, batch_base=batch.base, checks=checks)
    if failures or cancelled or pending:
        # A retry between squashes can temporarily hide the proof for our own prefix.
        # Preserve its ref for tree verification, without hiding an outside advance.
        recheck = "e2e" in repo.required or checks.get(RUST[0], (None,))[0] == "skipped"
        if recheck and matched == len(visible) and not failures:
            if cancelled:
                print(batch_hold(active, cancelled))
            else:
                print(f"Waiting for batch {active} ({numbers(batch.members)}).")
            return None, []
        return 0, []
    prefix = landed[:matched]
    print(f"Tested batch {active}")
    print_landed(prefix)
    tested = git.first_parent_chain(batch.base, active)
    if len(tested) != len(batch.members):
        raise RuntimeError("Tested commit does not match its trailers.")
    verify_landed_tree(git, active, prefix[-1][1], tested[matched - 1], mismatch_file, ack_mismatch)
    print(f"Recovered landed prefix of batch {active} ({numbers(prefix)}).")
    return matched, visible[matched:]


def merge_batch(repo, git, active, batch, order, mismatch_file, *, agent_deadline=None):
    for number, head in batch.members:
        reason = hold_reason(repo.pull(number), head, order.get(number))
        if reason:
            raise RuntimeError(f"Held #{number} before merge: {reason}.")
    git.verify_chain(active, batch)
    print(f"Tested batch {active}")
    if agent_deadline is not None and "e2e" not in repo.required:
        check_deadline(agent_deadline, "checking aggregate e2e")
        # This is a snapshot. Failures published after the lookup can escape detection.
        try:
            failed_run = repo.failed_e2e_run(active)
        except GitHubReadTimeout:
            raise
        except E2E_READ_ERRORS:
            print(f"Could not read advisory aggregate e2e evidence for batch {active}.", file=sys.stderr)
            failed_run = None
        if failed_run:
            raise RuntimeError(f"Held batch {active}: aggregate e2e reported failure at {failed_run}\n"
                               f"{E2E_HOLD_GUIDANCE}")
    merged = []
    expected_main = batch.base
    try:
        for number, head in batch.members:
            check_deadline(agent_deadline, f"squash of #{number}")
            expected_main = squash(repo, git, active, number, head, expected_main, batch_base=batch.base,
                                   agent_deadline=agent_deadline)
            merged.append((number, expected_main))
            print_landed(merged[-1:])
        main, current = git.refs()
    except TickDeadline:
        raise
    except (Exception, KeyboardInterrupt) as error:
        report = report_landed(repo, batch.members[len(merged):], confirmed=merged)
        raise RuntimeError(f"Stopped at #{number}: {error_detail(error)}. {report}") from error

    try:
        verify_landed_tree(git, active, main, active, mismatch_file)
        if current != active:
            raise RuntimeError("batch branch moved during squash; leaving it in place.")
    except (Exception, KeyboardInterrupt) as error:
        report = report_landed(repo, batch.members, show_merges=False)
        raise RuntimeError(f"{error_detail(error)}. {report}") from error
    return main


def tick(repo, git, order, limit=4, *, mismatch_file=None, ack_mismatch=None, agent_deadline=None):
    if not order:
        raise RuntimeError("ORDER requires at least one approved PR head.")
    if limit < 1:
        raise RuntimeError("Batch size must be positive.")
    repo.verify_policy()
    try:
        base, active = git.refs()
        git.trusted_main = base
    except subprocess.TimeoutExpired as error:
        raise InitialRefTimeout(error_detail(error)) from error
    blocked = mismatch_file.read_text().strip() if mismatch_file is not None and mismatch_file.exists() else ""
    if blocked and ack_mismatch != blocked:
        raise RuntimeError(f"Tree mismatch is blocked; investigate before passing --ack-mismatch {blocked}.")
    if ack_mismatch and ack_mismatch != (blocked or active):
        raise RuntimeError("The mismatch acknowledgement must name the blocked or active batch SHA.")
    if blocked:
        mismatch_file.unlink()
        print(f"Acknowledged recorded mismatch for batch {blocked}.")
    for number in sorted(set(repo.enrolled()) - order.keys()):
        warning = f"; {AUTO_MERGE}" if repo.pull(number)["auto_merge"] is not None else ""
        print(f"Held #{number}: no approved head{warning}.")
    if active:
        git.fetch(active)
        batch = Batch.parse(git.message(active))
        pulls = [repo.pull(number) for number, _ in batch.members]
        recovered, outside = recover_prefix(
            repo, git, active, batch, base, pulls, mismatch_file, ack_mismatch,
        )
        if recovered is None:
            return
        if recovered:
            if outside:
                print(f"Batch {active}: main moved beyond the recovered prefix to {base}.")
                outside = set(outside)
                for (number, _), pr in zip(batch.members[recovered:], pulls[recovered:]):
                    head = landed_sha(pr)
                    if head in outside:
                        print(f"#{number} BYPASS: member landed outside the recovered prefix at {head}.")
            elif any(pr["merged"] for pr in pulls[recovered:]):
                print(f"Held batch {active}: waiting for reported squashes to appear on main.")
                return
            landed = {number for number, _ in batch.members[:recovered]}
            remaining = {number: head for number, head in order.items() if number not in landed}
            build_batch(repo, git, base, active, remaining, limit,
                        batch.members[recovered:recovered + limit],
                        batch.members[recovered + limit:] + batch.suspects)
            return
        changed = base != batch.base
        if changed:
            print(f"Abandoned batch {active}: main moved from {batch.base} to {base}.")
        for (number, head), pr in zip(batch.members, pulls):
            reason = hold_reason(pr, head, order.get(number))
            if pr["merged"]:
                reason = "BYPASS: member already merged outside this tick"
            if reason:
                print(f"Abandoned batch {active}: #{number} {reason}.")
                changed = True
        if not changed:
            wait = "e2e" in repo.required and agent_deadline is not None
            pending_members = []
            for candidate in batch.members:
                ready = eligible(repo, git, candidate, order, base, wait_for_checks=wait)
                if ready is None:
                    pending_members.append(candidate)
                elif not ready:
                    changed = True
                    if not wait:
                        break
            # A definite rejection or rebuild takes precedence over a pending peer.
            if pending_members and not changed:
                print(f"Waiting for batch {active} ({numbers(batch.members)}): "
                      f"PR checks on {numbers(pending_members)}.")
                return
        if not changed:
            failures, cancelled, pending = check_status(repo, active, scope="batch", git=git, batch_base=batch.base)
            if failures:
                if agent_deadline is not None:
                    raise RuntimeError(f"Held batch {active}: failed required checks ({failures}). "
                                       f"{FAILED_TRAIN_GUIDANCE}")
                main_hold = main_check_hold(repo, git, base, failures)
                if main_hold:
                    print(f"Waiting on batch {active}: {main_hold}.")
                    return
                if len(batch.members) > 1:
                    split = min(limit, (len(batch.members) + 1) // 2)
                    print(f"Bisecting batch {active}: {failures}.")
                    build_batch(repo, git, base, active, order, limit,
                                batch.members[:split], batch.members[split:] + batch.suspects)
                    return
                number, head = batch.members[0]
                reject(repo, number, head, f"batch {active}: {failures}")
                order = {n: sha for n, sha in order.items() if n != number}
            elif cancelled:
                if cancelled.startswith("unproven Mac skip:") and not batch.mac_required:
                    # No squash has landed. Reissue the exact verified tree once,
                    # preserving the prefix commits, member order and suspects.
                    git.verify_chain(active, batch)
                    batch.mac_required = True
                    head = git.commit(git.tree(active), git.parent(active), batch.message())
                    if not repo.batch_runs_complete(active):
                        print(batch_hold(active, "unproven Mac skip: waiting for this batch's push runs to finish"))
                        return
                    if git.refs() != (base, active):
                        raise RuntimeError("Train refs moved before the required Mac rebuild")
                    publish_batch(repo, git, head, active, batch, f" with Mac required: {cancelled}")
                else:
                    print(batch_hold(active, cancelled))
                return
            elif pending:
                if repo.mac_rebuilds and repo.mac_rebuilds.replace(repo, git, active, batch, order=order, limit=limit):
                    return
                print(f"Waiting for batch {active} ({numbers(batch.members)}).")
                return
            else:
                base = merge_batch(repo, git, active, batch, order, mismatch_file,
                                   agent_deadline=agent_deadline)
                check_deadline(agent_deadline, "rebuilding the batch after landing")
                order = {n: sha for n, sha in order.items() if (n, sha) not in batch.members}
            build_batch(repo, git, base, active, order, limit, suspects=batch.suspects)
            return
    build_batch(repo, git, base, active, order, limit)


class Checks(dict):
    def __init__(self):
        super().__init__()
        self.sources = {}


class GitHub:
    mac_rebuilds = None

    def __init__(self, *, hold_rejections=False):
        self.hold_rejections = hold_rejections
        self.required = REQUIRED

    def api(self, path, *, method="GET", body=None, paginate=False):
        argv = ["gh", "api", "--method", method, f"repos/{REPO}/{path}"]
        if paginate:
            argv += ["--paginate", "--slurp"]
        payload = "" if body is None else json.dumps(body)
        if body is not None:
            argv += ["--input", "-"]
        if method != "GET":
            print(f"Attempting GitHub {method} {path}", file=sys.stderr, flush=True)
        # The caller reconciles remote state before retrying a failed write.
        try:
            result = subprocess.run(
                argv, input=payload, text=True, capture_output=True, check=True, timeout=45,
            )
        except subprocess.TimeoutExpired as error:
            if method == "GET":
                raise GitHubReadTimeout(error.cmd, error.timeout, error.output, error.stderr) from error
            raise
        return json.loads(result.stdout) if result.stdout else None

    def enrolled(self):
        pages = self.api(f"issues?state=open&labels={LABEL}&per_page=100", paginate=True)
        return [item["number"] for page in pages for item in page if "pull_request" in item]

    def pull(self, number):
        return self.api(f"pulls/{number}")

    def verify_policy(self):
        policy = self.api("branches/main/protection/required_status_checks")
        contexts = [(check["context"], check["app_id"]) for check in policy["checks"]]
        if policy["strict"] is not False:
            raise RuntimeError("Main's required-check policy must have strict=false.")
        # Select the entire live policy on each tick, including after pilot rollback.
        for required in (REQUIRED, PILOT_REQUIRED):
            if len(contexts) == len(required) and set(contexts) == {(name, ACTIONS_APP) for name in required}:
                self.required = required
                return
        raise RuntimeError("Main's required-check policy must match the baseline or e2e pilot exactly.")

    def check_runs(self, sha):
        pages = self.api(f"commits/{sha}/check-runs?filter=latest&per_page=100", paginate=True)
        for page in pages:
            yield from page["check_runs"]

    def complete_rows(self, path, key):
        pages = self.api(path, paginate=True)
        rows = [row for page in pages for row in page[key]]
        if (not pages or any(page["total_count"] != len(rows) for page in pages)
                or len({row["id"] for row in rows}) != len(rows)):
            raise ValueError("Incomplete or overlapping GitHub pages")
        return rows

    def pr_checks(self, number, sha):
        # Only the newest suite supplies checks. Older attempts can change
        # while we read, but cannot supersede a later pull_request event.
        def snapshot(runs):
            if not runs:
                return None
            newest = max(runs, key=lambda row: api_time(row["created_at"]))
            return (frozenset((r["id"], r["created_at"]) for r in runs),
                    newest["id"], newest["run_attempt"], newest["status"], newest["conclusion"])

        try:
            path = f"actions/workflows/ci.yml/runs?head_sha={sha}&per_page=100"
            runs = self.complete_rows(path, "workflow_runs")
            if not runs:
                return {}
            suites = {}
            for run in runs:
                if run["event"] != "pull_request" or run["head_sha"] != sha:
                    raise EvidenceRefused("another event or head appears in CI history")
                if len(run["pull_requests"]) != 1 or run["pull_requests"][0]["number"] != number:
                    raise EvidenceRefused("CI run is not tied to this PR alone")
                pr = run["pull_requests"][0]
                if (pr["head"]["sha"] != sha or pr["base"]["ref"] != "main" or run["head_branch"] != pr["head"]["ref"]
                        or any(source["id"] != REPO_ID for source in
                               (run["repository"], run["head_repository"], pr["head"]["repo"], pr["base"]["repo"]))):
                    raise EvidenceRefused("CI run has a different repository, branch or PR head")
                suite = run["check_suite_id"]
                if suite in suites or not all(type(n) is int and n > 0 for n in (run["id"], suite, run["run_attempt"])):
                    raise EvidenceRefused("invalid or duplicate CI suite identity")
                suites[suite] = run["id"]
            if len({api_time(r["created_at"]) for r in runs}) != len(runs):
                raise EvidenceRefused("CI runs created in the same second")
            first = snapshot(runs)
            _, rid, _, status, result = first
            if status in PENDING and status is not None:
                return {}
            if status != "completed":
                raise EvidenceRefused("unknown CI status, inspect the latest run")
            expected = {*self.required, SELECTOR}
            rows = self.complete_rows(f"commits/{sha}/check-runs?filter=latest&per_page=100", "check_runs")
            if snapshot(self.complete_rows(path, "workflow_runs")) != first:
                return {}
            selected = []
            for check in rows:
                if check["name"] not in expected:
                    continue
                link = ACTIONS_JOB_LINK.fullmatch(check.get("details_url") or "")
                if ((check.get("app") or {}).get("id") != ACTIONS_APP or check["head_sha"] != sha or not link
                        or link[2] != str(check["id"]) or suites.get(check["check_suite"]["id"]) != int(link[1])):
                    raise EvidenceRefused("same-name check from another workflow, app or suite")
                if int(link[1]) == rid:
                    selected.append(check)
            if result == "cancelled":
                return {name: ("cancelled", f"{ACTIONS_RUN_URL}{rid}") for name in expected}
            if result not in ("success", "failure"):
                raise EvidenceRefused("unexpected CI conclusion, inspect the latest run")
            if (len(selected) != len(expected) or {c["name"] for c in selected} != expected
                    or any(c["status"] != "completed" or c["conclusion"] not in FAILED | {"success", "cancelled"}
                           for c in selected)):
                raise EvidenceRefused("missing, duplicate or incomplete required check in completed CI")
            return self.checks(sha, rows=selected)
        except (KeyError, TypeError, ValueError) as error:
            raise EvidenceRefused("malformed or incomplete GitHub response") from error

    def checks(self, sha, *, rows=None):
        checks = Checks()
        sources = checks.sources
        for check in self.check_runs(sha) if rows is None else rows:
            name = check["name"]
            if ((name in self.required or name in (SELECTOR, LINUX)) and check["head_sha"] == sha
                    and (check.get("app") or {}).get("id") == ACTIONS_APP):
                if name in checks:
                    if name != SELECTOR:
                        raise RuntimeError(f"Ambiguous required check {name} on {sha}.")
                    checks[name] = None, ""
                    continue
                if check["status"] != "completed" and check["status"] not in PENDING:
                    raise RuntimeError(f"Unexpected check status for {name} on {sha}.")
                state = check["conclusion"] if check["status"] == "completed" else check["status"]
                if state is None and name != SELECTOR:
                    raise RuntimeError(f"Missing conclusion for completed check {name} on {sha}.")
                url = check.get("details_url") or check.get("html_url") or ""
                checks[name] = state, url.split("/job/", 1)[0]
                link = ACTIONS_JOB_LINK.fullmatch(url)
                suite = (check.get("check_suite") or {}).get("id")
                if (link and link[2] == str(check.get("id")) and type(suite) is int and suite > 0):
                    sources[name] = (suite, int(link[1]), check["id"])

        # Never combine an unrelated workflow's aggregate with CI's UI or selector.
        state, run = checks.get("e2e", (None, ""))
        if state in ("success", "skipped"):
            peers = ("ui", SELECTOR) if state == "skipped" else ("ui",)
            if "e2e" not in sources or any(sources.get(name, ())[:2] != sources["e2e"][:2] for name in peers):
                checks["e2e"] = "cancelled", run
        return checks

    def full_mac_failure(self, git, base):
        # Only a full pass at the exact tip can clear an otherwise unverified Mac.
        unknown = "Mac state of main unverified"
        try:
            page = self.api("actions/workflows/ci-mac-full.yml/runs?branch=main&status=completed&per_page=1")
            run, = page["workflow_runs"]
            run_id, attempt, revision = run["id"], run["run_attempt"], run["head_sha"]
            if (not all(type(n) is int and n > 0 for n in (run_id, attempt)) or not SHA.fullmatch(revision)
                    or run["path"] != ".github/workflows/ci-mac-full.yml" or run["head_branch"] != "main"
                    or run["event"] not in ("schedule", "workflow_dispatch") or run["status"] != "completed"
                    or run["conclusion"] not in ("success", "failure", "timed_out")):
                return unknown
            if revision != base and (run["conclusion"] == "success" or not git.is_ancestor(revision, base)):
                return unknown
            page = self.api(f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")
            job, = page["jobs"]
            if (page["total_count"] != 1 or job["run_id"] != run_id or job["run_attempt"] != attempt
                    or job["head_sha"] != revision or job["name"] != RUST[0] + " (full verification)"
                    or job["status"] != "completed" or (job["runner_id"] in (None, 0) and job["steps"] == [])):
                return unknown
            if job["conclusion"] in ("failure", "timed_out"):
                return f"main is red (full Mac verification {job['conclusion']} at {ACTIONS_RUN_URL}{run_id}/attempts/{attempt})"
            if (run["conclusion"] == job["conclusion"] == "success"
                    and type(job["runner_id"]) is int and job["runner_id"] > 0
                    and all([s["conclusion"] for s in job["steps"] if s["name"] == name] == ["success"]
                            for name in ("Run workspace tests", "Run workspace doctests"))):
                return None
        except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError):
            return unknown
        return unknown

    def batch_native_jobs(self, sha):
        query = urlencode({"branch": BATCH_BRANCH, "event": "push", "head_sha": sha, "per_page": 1})
        page = self.api(f"actions/workflows/ci.yml/runs?{query}")
        if page["total_count"] != 1 or len(page["workflow_runs"]) != 1:
            return None
        run, = page["workflow_runs"]
        if (run["head_sha"] != sha or run["head_branch"] != BATCH_BRANCH or run["event"] != "push"
                or run["run_attempt"] != 1 or run["status"] not in ("queued", "in_progress")
                or type(run["id"]) is not int or run["id"] <= 0):
            return None
        page = self.api(f"actions/runs/{run['id']}/jobs?filter=latest&per_page=100")
        jobs = page["jobs"]
        if page["total_count"] != len(jobs):
            return None
        seen = {}
        for job in jobs:
            name = job["name"]
            if not isinstance(name, str):
                return None
            if name not in (*self.required, SELECTOR, LINUX) and not name.startswith("e2e-browser ("):
                continue
            if (name in seen or job["run_id"] != run["id"] or job["head_sha"] != sha
                    or job["run_attempt"] != 1 or type(job["id"]) is not int or job["id"] <= 0
                    or (job["status"] == "completed" and job["conclusion"] != "success")
                    or (job["status"] != "completed" and (not job["status"] or job["status"] not in PENDING
                                                          or job["conclusion"] is not None))):
                return None
            seen[name] = job
        if not {*REQUIRED, SELECTOR} <= seen.keys() or seen[SELECTOR]["conclusion"] != "success":
            return None
        # A replacement must not discard a failed budget while waiting for the Mac.
        if linux_budget_status(seen.get(LINUX, {})) not in ("success", "pending"):
            return None
        mac, windows = (seen[name] for name in RUST)
        runner = mac["runner_id"]
        if (mac["status"] != "queued" or (runner is not None and (type(runner) is not int or runner != 0))
                or mac.get("runner_name") not in (None, "") or mac["steps"] != []
                or windows["status"] not in ("queued", "in_progress", "completed")):
            return None
        return mac, windows

    def cancel_replaced_batch(self, run_id, old, replacement, enabled):
        # A normal cancellation still schedules the always() browser summary,
        # keeping the replacement pending in the same concurrency group.
        try:
            if (type(run_id) is not int or run_id <= 0 or old == replacement
                    or not SHA.fullmatch(old) or not SHA.fullmatch(replacement) or not enabled()):
                print("Skipped force-cancel: invalid replacement or supervisor no longer enabled.")
                return
            run = self.api(f"actions/runs/{run_id}")
            if (run["id"] != run_id or run["head_sha"] != old or run["head_branch"] != BATCH_BRANCH
                    or run["repository"]["id"] != REPO_ID or run["head_repository"]["id"] != REPO_ID
                    or run["workflow_id"] != CI_WORKFLOW_ID or run["path"] != ".github/workflows/ci.yml"
                    or run["event"] != "push" or run["run_attempt"] != 1
                    or run["status"] not in ("queued", "in_progress") or run["conclusion"] is not None
                    or not enabled()):
                print(f"Skipped force-cancel of run {run_id}: live batch run or supervisor check declined.")
                return
            ref = self.api(f"git/ref/heads/{BATCH_BRANCH}")
            if (ref["ref"] != BATCH_REF or ref["object"]["type"] != "commit"
                    or ref["object"]["sha"] != replacement or not enabled()):
                print(f"Skipped force-cancel of run {run_id}: replacement ref or supervisor check declined.")
                return
            self.api(f"actions/runs/{run_id}/force-cancel", method="POST")
        except (OSError, KeyError, TypeError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
            # The leased push already succeeded. Never retry a write on an ambiguous response.
            detail = " ".join(error_detail(error).splitlines())[:200]
            print(f"Could not confirm cancellation of replaced run {run_id}: {detail}")

    def mac_capacity(self, enabled):
        # A run can still be queued while some of its jobs already have runners.
        busy, seen = set(), set()
        for status in ("queued", "in_progress"):
            if not enabled():
                return False
            page = self.api(f"actions/runs?status={status}&per_page=100")
            if page["total_count"] != len(page["workflow_runs"]):
                return False
            for run in page["workflow_runs"]:
                rid = run["id"]
                if not enabled() or type(rid) is not int or rid <= 0:
                    return False
                if rid in seen:  # Queued work can start between the two listings.
                    continue
                seen.add(rid)
                jobs = self.api(f"actions/runs/{rid}/jobs?filter=latest&per_page=100")
                if jobs["total_count"] != len(jobs["jobs"]):
                    return False
                for job in jobs["jobs"]:
                    if not isinstance(job["labels"], list) or not all(isinstance(v, str) for v in job["labels"]):
                        return False
                    if job["status"] != "completed" and any(v.lower().startswith("macos") for v in job["labels"]):
                        if job["runner_id"] or job["status"] == "in_progress":
                            busy.add(job["id"])
                            if len(busy) >= 5:
                                return False
        return True

    def batch_runs_complete(self, sha):
        # The workflows triggered by a push depend on the batch revision.
        query = urlencode({"branch": BATCH_BRANCH, "event": "push", "head_sha": sha, "per_page": 100})
        try:
            page = self.api(f"actions/runs?{query}")
            runs = page["workflow_runs"]
            if page["total_count"] != len(runs) or len({run["id"] for run in runs}) != len(runs):
                return False
            if any(run["head_sha"] != sha or run["head_branch"] != BATCH_BRANCH or run["event"] != "push"
                   or run["status"] != "completed" or not run["conclusion"] for run in runs):
                return False
            return any(run["path"] == ".github/workflows/ci.yml" for run in runs)
        except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError):
            return False

    def batch_jobs(self, sha, checks):
        # A same-name GitHub Actions check from another workflow is not evidence.
        query = urlencode({"branch": BATCH_BRANCH, "event": "push", "head_sha": sha, "per_page": 1})
        page = self.api(f"actions/workflows/ci.yml/runs?{query}")
        if page["total_count"] != 1 or len(page["workflow_runs"]) != 1:
            return {}
        run = page["workflow_runs"][0]
        if (run.get("head_sha") != sha or run.get("head_branch") != BATCH_BRANCH
                or run.get("event") != "push" or run.get("path") != ".github/workflows/ci.yml"
                or run.get("workflow_id") != CI_WORKFLOW_ID or run.get("repository", {}).get("id") != REPO_ID
                or run.get("head_repository", {}).get("id") != REPO_ID):
            return {}
        run_id, suite, attempt = run["id"], run["check_suite_id"], run["run_attempt"]
        if not all(type(n) is int and n > 0 for n in (run_id, suite, attempt)):
            return {}
        page = self.api(f"actions/runs/{run_id}/jobs?filter=latest&per_page=100")
        if (page["total_count"] != len(page["jobs"])
                or len({job["id"] for job in page["jobs"]}) != len(page["jobs"])):
            return {}
        matched = {}
        for name in (SELECTOR, *self.required, LINUX):
            jobs = [job for job in page["jobs"] if job["name"] == name]
            if len(jobs) != 1:
                return {}
            job = jobs[0]
            if (type(job["id"]) is not int or job["id"] <= 0 or job.get("head_sha") != sha
                    or job.get("run_id") != run_id or type(job.get("run_attempt")) is not int
                    or job["run_attempt"] != attempt):
                return {}
            if name != LINUX and (checks.sources.get(name) != (suite, run_id, job["id"])
                                  or job.get("status") != "completed"
                                  or job.get("conclusion") != checks[name][0]):
                return {}
            matched[name] = job
        return matched

    def confirm_mac_skip(self, jobs):
        return all([s.get("conclusion") for s in jobs[RUST[1]]["steps"] if s.get("name") == step] == ["success"]
                   for step in ("Default-feature engine test lint", "Default-feature no_alloc run"))

    def failed_e2e_run(self, sha):
        candidates = set()
        for check in self.check_runs(sha):
            if (check.get("name") != "e2e" or check.get("head_sha") != sha
                    or (check.get("app") or {}).get("id") != ACTIONS_APP
                    or check.get("status") != "completed" or check.get("conclusion") != "failure"):
                continue
            link = ACTIONS_JOB_LINK.fullmatch(check.get("details_url") or "")
            if link and (link[2] is None or int(link[2]) == check.get("id")):
                candidates.add((int(link[1]), (check.get("check_suite") or {}).get("id"), check.get("id")))
        if not candidates:
            return None

        def read_confirmation(path, run_ids, key):
            try:
                payload = self.api(path)
                count, records = payload["total_count"], payload[key]
                if not isinstance(count, int) or not isinstance(records, list):
                    raise ValueError("Invalid aggregate e2e confirmation response")
                return count, records
            except E2E_READ_ERRORS + (KeyError, TypeError) as error:
                # Keep the observed failure in the stop record. Raw transport errors
                # would send the agent through its transient-network retry path.
                links = ", ".join(f"{ACTIONS_RUN_URL}{run_id}" for run_id in sorted(run_ids))
                raise RuntimeError(
                    f"Held batch {sha}: aggregate e2e reported failure at {links}; "
                    f"current-attempt verification unavailable.\n{E2E_HOLD_GUIDANCE}"
                ) from error

        # The Checks API can expose history for the same SHA. Confirm the suite and latest job
        # against the batch push's CI workflow. An ambiguous push or job is insufficient evidence.
        query = urlencode({"branch": BATCH_BRANCH, "event": "push", "head_sha": sha, "per_page": 1})
        run_count, runs = read_confirmation(f"actions/workflows/ci.yml/runs?{query}",
                                            {run_id for run_id, _, _ in candidates}, "workflow_runs")
        if run_count != 1 or len(runs) != 1:
            return None
        run = runs[0]
        if (run.get("head_sha") != sha or run.get("head_branch") != BATCH_BRANCH
                or run.get("event") != "push" or run.get("path") != ".github/workflows/ci.yml"):
            return None
        run_id, suite_id, attempt = run["id"], run["check_suite_id"], run["run_attempt"]
        if not any(candidate[:2] == (run_id, suite_id) for candidate in candidates):
            return None

        job_count, jobs = read_confirmation(f"actions/runs/{run_id}/jobs?filter=latest&per_page=100",
                                            (run_id,), "jobs")
        if job_count != len(jobs):
            return None
        aggregate = [job for job in jobs if job.get("name") == "e2e"]
        if len(aggregate) != 1:
            return None
        job = aggregate[0]
        if ((run_id, suite_id, job.get("id")) in candidates and job.get("head_sha") == sha
                and job.get("run_id") == run_id and job.get("run_attempt") == attempt
                and job.get("status") == "completed" and job.get("conclusion") == "failure"):
            return f"{ACTIONS_RUN_URL}{run_id}"
        return None

    def reject(self, number, sha, reason):
        if self.hold_rejections:
            raise RuntimeError(f"Held #{number}: {reason}. {FAILED_TRAIN_GUIDANCE}")

        def still_current():
            pr = self.pull(number)
            return pr["state"] == "open" and pr["head"]["sha"] == sha and labelled(pr)

        if not still_current():
            return False
        self.api(f"issues/{number}/comments", method="POST",
                 body={"body": f"Merge train rejected `{sha}`: {reason}. "
                               "The train will remove that head from enrollment."})
        if not still_current():
            return False
        # Label removal has no expected-head parameter, unlike merge.
        self.api(f"issues/{number}/labels/{LABEL}", method="DELETE")
        return True

    def merge(self, number, sha):
        result = self.api(f"pulls/{number}/merge", method="PUT",
                          body={"sha": sha, "merge_method": "squash"})
        if not isinstance(result, dict):
            raise RuntimeError(f"Invalid merge response for #{number}.")
        if result.get("merged") is not True:
            raise RuntimeError(f"GitHub rejected the merge of #{number}: {result.get('message')}")
        head = result.get("sha")
        if not isinstance(head, str) or not SHA.fullmatch(head):
            raise RuntimeError(f"GitHub did not return a squash SHA for #{number}.")
        return head


def git_command(hooks):
    return ["git"] if hooks else ["git", "-c", "core.hooksPath=/dev/null"]


class Git:
    def __init__(self, cwd=None, *, hooks=True, agent_deadline=None):
        self.cwd = cwd
        self.agent_deadline = agent_deadline
        self.command = git_command(hooks)
        self.trusted_main = ""

    def run(self, *args, check=True):
        return subprocess.run([*self.command, *args], cwd=self.cwd, check=check,
                              capture_output=True, text=True, timeout=90)

    def remote_refs(self, *refs):
        result = self.run("ls-remote", "--refs", "origin", *refs)
        return {ref: head for head, ref in map(str.split, result.stdout.splitlines())}

    def refs(self):
        refs = self.remote_refs(MAIN_REF, BATCH_REF)
        if MAIN_REF not in refs:
            raise RuntimeError("origin has no main branch.")
        return refs[MAIN_REF], refs.get(BATCH_REF, "")

    def fetch(self, head):
        self.run("fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules",
                 "--refmap=", "origin", head)

    def fetch_pull(self, number, head):
        ref = f"refs/pull/{number}/head"
        # Read the fetched ref through a private name so another fetch cannot replace it.
        local = f"refs/grooviq/merge-train/{uuid4().hex}"
        try:
            result = self.run("fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules",
                              "--refmap=", "origin", f"{ref}:{local}", check=False)
            if result.returncode and self.remote_refs(ref).get(ref) != head:
                return False
            result.check_returncode()
            return self.run("rev-parse", "--verify", local).stdout.strip() == head
        finally:
            self.run("update-ref", "-d", local)

    def parent(self, head):
        return self.run("--no-replace-objects", "rev-parse", "--verify", head + "^").stdout.strip()

    def is_ancestor(self, revision, base):
        result = self.run("--no-replace-objects", "merge-base", "--is-ancestor", revision, base, check=False)
        if result.returncode == 1:
            return False
        result.check_returncode()
        return True

    def mac_decision(self, head, batch_base, *, budgets=False):
        # The agent has no checkout. Never execute the candidate's selector or
        # resolve the policy through a mutable ref or an unverified batch trailer.
        try:
            if not SHA.fullmatch(self.trusted_main) or not SHA.fullmatch(head):
                return "run-mac (invalid commit)"
            ref = BATCH_REF if batch_base is not None else MAIN_REF
            if batch_base is None:
                batch_base = self.parent(head)
            if not SHA.fullmatch(batch_base):
                return "run-mac (invalid base)"
            source = self.run("--no-replace-objects", "cat-file", "blob",
                              f"{self.trusted_main}:scripts/ci-paths.cjs").stdout
            result = subprocess.run(
                ["node", "--input-type=commonjs", "-", ref, head, batch_base, "budgets" if budgets else "mac"],
                cwd=self.cwd,
                input=source, text=True, capture_output=True, check=True, timeout=20,
                env={"PATH": os.environ.get("PATH", os.defpath), "GIT_NO_REPLACE_OBJECTS": "1"},
            )
            if budgets and result.stdout == "skip-budgets\n":
                return "skip-budgets"
            if result.stdout == "skip-mac\n":
                return "skip-mac"
            if result.stdout.startswith("run-mac ") and len(result.stdout.splitlines()) == 1:
                return result.stdout.strip()
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        return "run-mac (selector unavailable)"

    def merge_tree(self, parent, head):
        result = self.run("merge-tree", "--write-tree", parent, head, check=False)
        if result.returncode == 1:
            return None
        result.check_returncode()
        return result.stdout.strip()

    def commit(self, tree, parent, message):
        return self.run("commit-tree", tree, "-p", parent, "-m", message).stdout.strip()

    def message(self, head):
        return self.run("show", "-s", "--format=%B", head).stdout

    def tree(self, head):
        return self.run("rev-parse", f"{head}^{{tree}}").stdout.strip()

    def first_parent_chain(self, base, head):
        commits = self.run("rev-list", "--first-parent", "--parents", "--reverse",
                           f"{base}..{head}").stdout.splitlines()
        if not commits or commits[0].split()[1:2] != [base]:
            return []
        return [line.split()[0] for line in commits]

    def verify_chain(self, head, batch):
        commits = self.run("rev-list", "--first-parent", "--parents", "--reverse",
                           f"{batch.base}..{head}").stdout.splitlines()
        parent = batch.base
        if len(commits) != len(batch.members):
            raise RuntimeError("Tested commit does not match its trailers.")
        for line, (number, approved) in zip(commits, batch.members):
            commit, *parents = line.split()
            if not self.fetch_pull(number, approved):
                raise RuntimeError(f"Held #{number}: fetched head moved; supply the new approved head.")
            if parents != [parent] or self.merge_tree(parent, approved) != self.tree(commit):
                raise RuntimeError("Tested commit does not match its trailers.")
            parent = commit

    def publish(self, head, expected):
        check_deadline(self.agent_deadline, "publishing the batch")
        print(f"Attempting Git push {BATCH_REF}", file=sys.stderr, flush=True)
        self.run("push", "origin", f"{head}:{BATCH_REF}", f"--force-with-lease={BATCH_REF}:{expected}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--order", nargs="*", default=[], metavar="PR=SHA",
                        help="priority PR numbers and exact approved heads")
    parser.add_argument("--batch", type=int, default=4, help="maximum members per batch")
    parser.add_argument("--ack-mismatch", metavar="SHA", help="acknowledge an investigated tree mismatch")
    parser.add_argument("--mac-rebuild-order", help=argparse.SUPPRESS)
    parser.add_argument("--agent-deadline", type=float, help=argparse.SUPPRESS)
    try:
        args = parser.parse_args()
    except SystemExit as error:
        return int(bool(error.code))
    unattended = args.agent_deadline is not None
    try:
        if unattended and not math.isfinite(args.agent_deadline):
            raise ValueError("The agent deadline must be finite.")
        order = parse_order(args.order)
        if not order:
            raise ValueError("ORDER requires at least one approved PR head.")
        if args.ack_mismatch and not SHA.fullmatch(args.ack_mismatch):
            raise ValueError("--ack-mismatch requires a full lowercase commit SHA.")
    except ValueError as error:
        print(f"Merge train stopped: {error}", file=sys.stderr)
        return 1

    try:
        common_dir = subprocess.check_output(
            [*git_command(not unattended), "rev-parse", "--path-format=absolute", "--git-common-dir"], text=True,
        ).strip()
        with (Path(common_dir) / "merge-train.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                print("Merge train busy: another tick holds the lock.")
                return EX_TEMPFAIL
            if not unattended:
                home = Path.home()
                plist = home / "Library/LaunchAgents" / f"{AGENT_LABEL}.plist"
                disabled = home / "Library/Application Support/Grooviq Ops/merge-train/disabled"
                if plist.is_file() and not disabled.exists():
                    raise RuntimeError("The merge-train agent owns the approved order. "
                                       "Use make merge-train-order and make merge-train-agent-tick. "
                                       f"For an attended run: {ATTENDED_TRAIN}")
            git = Git(hooks=not unattended, agent_deadline=args.agent_deadline)
            repo = GitHub(hold_rejections=unattended)
            if unattended and args.mac_rebuild_order:
                state = Path.home() / "Library/Application Support/Grooviq Ops/merge-train"
                repo.mac_rebuilds = MacRebuilds(state, args.agent_deadline, args.mac_rebuild_order)
            tick(repo, git, order, args.batch,
                 mismatch_file=Path(common_dir) / "merge-train-mismatch",
                 ack_mismatch=args.ack_mismatch, agent_deadline=args.agent_deadline)
    except TickDeadline as error:
        print(f"Merge train stopped: {error}", file=sys.stderr)
        return 124
    except InitialRefTimeout as error:
        print(f"Merge train stopped: {error}", file=sys.stderr)
        return INITIAL_REF_TIMEOUT_EXIT if unattended else 1
    except GitHubReadTimeout as error:
        print(f"Merge train stopped: {error_detail(error)}", file=sys.stderr)
        return GITHUB_READ_TIMEOUT_EXIT if unattended else 1
    except (OSError, subprocess.SubprocessError, RuntimeError, ValueError, KeyError) as error:
        print(f"Merge train stopped: {error_detail(error)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
