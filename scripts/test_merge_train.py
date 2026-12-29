from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import merge_train as train
from merge_train import ACTIONS_APP, GitHub, REQUIRED


def sha(number):
    return f"{number:040x}"


BASE, ACTIVE = sha(100), sha(200)
GREEN = {name: ("success", "") for name in REQUIRED}
E2E_BATCH = "6b3f47e5b984f573de7c8477daab5a31d7455d20"
E2E_RUN = "https://github.com/YuriiMurha/grooviq/actions/runs/45872387560"
E2E_JOB = {
    "id": 140094920735, "name": "e2e", "head_sha": E2E_BATCH, "run_id": 45872387560,
    "run_attempt": 1, "status": "completed", "conclusion": "failure",
}
E2E_CHECK = {
    "id": 140094920735, "name": "e2e", "head_sha": E2E_BATCH, "app": {"id": 15368},
    "check_suite": {"id": 124108886071}, "status": "completed", "conclusion": "failure",
    "details_url": f"{E2E_RUN}/job/140094920735",
}
E2E_WORKFLOW = {
    "id": 45872387560, "check_suite_id": 124108886071, "run_attempt": 1,
    "workflow_id": 419584594, "repository": {"id": 1459356589}, "head_repository": {"id": 1459356589},
    "path": ".github/workflows/ci.yml", "head_sha": E2E_BATCH, "head_branch": "merge-train/batch",
    "event": "push", "html_url": E2E_RUN,
}
E2E_CHECKS_PATH = f"commits/{E2E_BATCH}/check-runs?filter=latest&per_page=100"
E2E_WORKFLOW_PATH = (
    "actions/workflows/ci.yml/runs?branch=merge-train%2Fbatch&event=push"
    f"&head_sha={E2E_BATCH}&per_page=1"
)
E2E_JOBS_PATH = "actions/runs/45872387560/jobs?filter=latest&per_page=100"


def linux_job():
    return {**E2E_JOB, "id": 95, "name": "dsp-wasm32", "conclusion": "success",
            "runner_id": 321, "labels": ["ubuntu-latest"], "runner_group_name": "GitHub Actions",
            "steps": [{"name": name, "status": "completed", "conclusion": "success"} for name in
                      ("Optimized 10,000-note edit budget", "Optimized 8-second export budget")]}


class Repo:
    mac_rebuilds = None
    required = REQUIRED

    def __init__(self):
        self.prs = {
            n: {
                "state": "open", "merged": False, "draft": False, "auto_merge": None,
                "head": {"sha": sha(n), "repo": {"full_name": "YuriiMurha/grooviq"}},
                "base": {"ref": "main"}, "labels": [{"name": "merge-train"}],
            }
            for n in (10, 20, 30, 40, 50, 60)
        }
        self.states = {}
        self.rejected = []
        self.merged = []
        self.merge_error = None
        self.merge_exception = RuntimeError("merge refused")
        self.policy_error = False

    def verify_policy(self):
        if self.policy_error:
            raise RuntimeError("policy changed")

    def enrolled(self):
        return [n for n, pr in self.prs.items() if pr["state"] == "open" and pr["labels"]]

    def pull(self, number):
        return deepcopy(self.prs[number])

    def pr_checks(self, number, head):
        return self.checks(head)

    def checks(self, head):
        return self.states.get(head, GREEN)

    def full_mac_failure(self, git, base):
        return None

    def batch_runs_complete(self, head):
        return True

    def batch_jobs(self, head, checks):
        return {"dsp-wasm32": linux_job()}

    def confirm_mac_skip(self, jobs):
        return False

    def failed_e2e_run(self, head):
        return None

    def reject(self, number, head, reason):
        self.rejected.append((number, head, reason))
        self.prs[number]["labels"] = []
        return True

    def merge(self, number, head):
        if number == self.merge_error:
            raise self.merge_exception
        self.merged.append((number, head))
        landed = sha(number + 300)
        self.prs[number].update(state="closed", merged=True, merge_commit_sha=landed)
        return landed


class FakeGit:
    def __init__(self, repo):
        self.repo = repo
        self.base = BASE
        self.active = ""
        self.description = ""
        self.commits = {}
        self.writes = []
        self.conflicts = set()
        self.ref_moved = set()
        self.landed_tree = sha(900)
        self.tested_tree = sha(900)
        self.validated = True
        self.history = {}
        self.trees = {}

    def refs(self):
        return ((sha(300 + self.repo.merged[-1][0]) if self.repo.merged else self.base),
                self.active)

    def fetch(self, head):
        pass

    def fetch_pull(self, number, head):
        return number not in self.ref_moved

    def message(self, head):
        return self.description

    def mac_decision(self, head, base):
        return "skip-mac"

    def classify(self, native, *, last_native=False, combined="skip-mac"):
        def decision(head, base):
            if base is not None:
                return combined
            if head not in self.commits:
                return "run-mac" if last_native else "skip-mac"
            _, parent, message = self.commits[head]
            if parent != self.trusted_main:
                raise AssertionError("individual squash did not use main as its parent")
            return "run-mac" if int(message.split("#")[1]) in native else "skip-mac"
        self.mac_decision = decision

    def merge_tree(self, parent, head):
        if (parent, head) in self.conflicts:
            return None
        return self.tested_tree

    def commit(self, tree, parent, message):
        if tree is None:
            raise TypeError("commit needs a tree")
        result = sha(500 + len(self.commits))
        self.commits[result] = (tree, parent, message)
        return result

    def verify_chain(self, head, batch):
        if not self.validated:
            raise RuntimeError("tested commit does not match its trailers")

    def first_parent_chain(self, base, head):
        return self.history.get((base, head), [])

    def parent(self, head):
        return self.history.get((self.base, head), [self.base, head])[-2]

    def tree(self, head):
        if head in self.trees:
            return self.trees[head]
        return self.tested_tree if head == self.active else self.landed_tree

    def publish(self, head, expected):
        self.writes.append((head, expected))

    def batch(self, members, suspects=()):
        self.active = ACTIVE
        self.description = "\n".join([
            "Merge train batch", "", f"Train-Base: {self.base}",
            *(f"Train-PR: {n} {sha(n)}" for n in members),
            *(f"Train-Suspect: {n} {sha(n)}" for n in suspects),
        ])


class MacRebuildTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.now = 1800000000
        self.repo = Repo()
        self.git = FakeGit(self.repo)
        self.git.batch([10])
        self.batch = train.Batch(BASE, [(10, sha(10))], [], True)
        self.git.description = self.batch.message()
        (self.root / "order").write_text("order")
        self.mac = self.controller()
        self.mac.save(ACTIVE, 0)
        self.repo.mac_rebuilds = self.mac
        self.repo.states[ACTIVE] = {**GREEN, REQUIRED[0]: ("queued", "")}
        self.repo.batch_native_jobs = Mock(return_value=self.jobs())
        self.repo.mac_capacity = Mock(return_value=True)
        self.repo.cancel_replaced_batch = Mock()
        self.enterContext(patch.object(Path, "home", return_value=self.root))
        self.enterContext(patch.object(train.time, "time", side_effect=lambda: self.now))
        self.enterContext(patch.object(train.time, "monotonic", side_effect=lambda: self.now))
        self.enterContext(patch.object(train.time, "sleep", side_effect=AssertionError("unexpected wait")))

    def controller(self):
        return train.MacRebuilds(self.root, self.now + 600, train.hashlib.sha256(b"order").hexdigest())

    def jobs(self, mac=70, windows=90):
        def stamp(age):
            return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(self.now-age))
        return dict(id=11, run_id=44, created_at=stamp(mac)), dict(id=12, status="in_progress", started_at=stamp(windows))

    def tick(self):
        with redirect_stdout(io.StringIO()) as out:
            train.tick(self.repo, self.git, {10: sha(10)}, agent_deadline=self.mac.deadline)
        return out.getvalue()

    def test_one_replacement_per_tick_preserves_batch_and_budget_across_restart(self):
        for count in range(1, 6):
            old = self.git.active
            output = self.tick()
            self.assertEqual(len(self.git.writes), count)
            new, lease = self.git.writes[-1]
            self.assertEqual(lease, old)
            self.assertEqual(self.git.commits[new], (self.git.tested_tree, BASE, self.batch.message()))
            self.assertEqual(json.loads(self.mac.path.read_text()), {"sha": new, "count": count})
            self.assertEqual("limit reached" in output, count == 5)
            self.git.active = new
            self.repo.states[new] = self.repo.states[ACTIVE]
            self.repo.mac_rebuilds = self.controller()
        self.assertIn("Waiting for batch", self.tick())
        self.assertEqual(len(self.git.writes), 5)
        self.assertFalse(self.repo.rejected or self.repo.merged)

    def test_missing_damaged_or_stale_state_defers_without_reset(self):
        self.mac.path.unlink()
        self.assertIn("Waiting for batch", self.tick())
        for data in ("{", "null", "[]", "{}", json.dumps(dict(sha=BASE, count=0)),
                     json.dumps(dict(sha=ACTIVE, count=-1)), json.dumps(dict(sha=ACTIVE, count=True))):
            self.mac.path.write_text(data)
            self.assertIn("Waiting for batch", self.tick())
            self.assertEqual(self.mac.path.read_text(), data)
        self.assertFalse(self.git.writes)

    def test_exhaustion_yields_to_free_heads_then_restarts_native_budget(self):
        self.mac.save(ACTIVE, self.mac.LIMIT)
        self.git.classify({10, 30})
        # Windows is already green. Only the Mac is still waiting for a runner.
        self.repo.batch_native_jobs.return_value[1].update(status="completed", conclusion="success")
        order = {n: sha(n) for n in (10, 20, 30, 40, 50)}
        with redirect_stdout(io.StringIO()):
            train.tick(self.repo, self.git, order, limit=2, agent_deadline=self.mac.deadline)
        [(free, lease)] = self.git.writes
        self.assertEqual(lease, ACTIVE)
        self.repo.cancel_replaced_batch.assert_called_once_with(44, ACTIVE, free, self.mac.enabled)
        self.git.active, self.git.description = free, self.git.commits[free][2]
        self.assertEqual(train.Batch.parse(self.git.description),
                         train.Batch(BASE, [(20, sha(20)), (40, sha(40))], []))
        self.repo.mac_rebuilds = self.controller()
        with redirect_stdout(io.StringIO()):
            train.tick(self.repo, self.git, order, limit=2, agent_deadline=self.mac.deadline)
        self.assertEqual(self.repo.merged, [(20, sha(20)), (40, sha(40))])
        [(native, lease)] = self.git.writes[1:]
        self.assertEqual(lease, free)
        self.assertEqual(train.Batch.parse(self.git.commits[native][2]),
                         train.Batch(sha(340), [(10, sha(10)), (30, sha(30))], [], True))
        self.assertEqual(json.loads(self.mac.path.read_text()), {"sha": native, "count": 0})

    def test_switch_on_expired_windows_or_exhaustion_gives_every_mac_70_seconds(self):
        for count, windows, done, age, fresh_age, switch in (
            (1, 300, False, 70, 70, True),
            (0, 120, True, 70, 70, True),
            (4, 600, False, 69, 70, False),
            (5, 120, False, 69, 70, False),
            (5, 120, False, 70, 69, False),
            (5, 120, False, 70, 70, True),
        ):
            with self.subTest(count=count, windows=windows, done=done, age=age, fresh=fresh_age):
                self.git.writes.clear()
                self.mac.save(ACTIVE, count)
                self.git.classify({10})
                pairs = [self.jobs(mac=seconds, windows=windows) for seconds in (age, fresh_age)]
                for _, win in pairs:
                    win.update(status="completed" if done else "in_progress", conclusion="success" if done else None)
                self.repo.batch_native_jobs.side_effect = pairs
                with redirect_stdout(io.StringIO()):
                    train.tick(self.repo, self.git, {10: sha(10), 20: sha(20)}, agent_deadline=self.mac.deadline)
                self.assertEqual(len(self.git.writes), int(switch))
                if switch:
                    [(head, lease)] = self.git.writes
                    self.assertEqual(lease, ACTIVE)
                    self.assertEqual(train.Batch.parse(self.git.commits[head][2]), train.Batch(BASE, [(20, sha(20))], []))
                self.assertEqual(json.loads(self.mac.path.read_text()), {"sha": ACTIVE, "count": count})

    def test_switch_after_300_seconds_skips_cancelled_pr_even_with_all_macs_busy(self):
        self.repo.batch_native_jobs.return_value = self.jobs(windows=300)
        self.repo.mac_capacity.return_value = False
        self.repo.states[sha(20)] = {**GREEN, "ui": ("cancelled", E2E_RUN)}
        self.git.classify({10})
        with redirect_stdout(io.StringIO()):
            train.tick(self.repo, self.git, {n: sha(n) for n in (10, 20, 30)}, agent_deadline=self.mac.deadline)
        self.assertEqual(len(self.git.writes), 1)
        [(head, lease)] = self.git.writes
        self.assertEqual(lease, ACTIVE)
        self.assertEqual(train.Batch.parse(self.git.commits[head][2]), train.Batch(BASE, [(30, sha(30))], []))
        self.assertEqual(json.loads(self.mac.path.read_text()), {"sha": ACTIVE, "count": 0})

    def test_switch_rechecks_native_pin_and_preserves_a_quiet_wait_after_candidate_conflicts(self):
        from merge_train_agent import ordinary_batch_hold

        self.mac.save(ACTIVE, self.mac.LIMIT)
        self.git.classify({10})
        self.git.ref_moved.add(20)
        self.git.conflicts.add((sha(500), sha(40)))  # #40 conflicts with the first free squash, #30.
        fetch = self.git.fetch_pull

        def move_native(number, head):
            if number == 50:
                self.repo.prs[10]["head"]["sha"] = sha(99)
            return fetch(number, head)

        self.git.fetch_pull = move_native
        with redirect_stdout(io.StringIO()) as output:
            train.tick(self.repo, self.git, {n: sha(n) for n in self.repo.prs}, agent_deadline=self.mac.deadline)
        self.assertFalse(self.git.writes or self.repo.rejected or self.repo.merged)
        self.repo.cancel_replaced_batch.assert_not_called()
        waiting = f"Waiting for batch {ACTIVE} (#10)."
        self.assertEqual(output.getvalue(), waiting + "\n")
        tips = {"main": BASE, "batch": ACTIVE}
        self.assertEqual(ordinary_batch_hold(dict(status="completed", before=tips, after=tips,
                                                  stdout=output.getvalue().splitlines())), waiting)

    def test_switch_ignores_held_refused_and_conflicting_heads_without_rejecting(self):
        self.mac.save(ACTIVE, self.mac.LIMIT)
        self.git.classify({10})
        self.repo.prs[20]["draft"] = True
        def checks(n, h):
            if n == 30:
                raise train.EvidenceRefused("ambiguous")
            return self.repo.checks(h)

        self.repo.pr_checks = checks
        self.git.conflicts.update({(BASE, sha(40)), (ACTIVE, sha(50))})
        with redirect_stdout(io.StringIO()) as output:
            train.tick(self.repo, self.git, {n: sha(n) for n in self.repo.prs}, agent_deadline=self.mac.deadline)
        [(head, lease)] = self.git.writes
        self.assertEqual(lease, ACTIVE)
        self.assertEqual(train.Batch.parse(self.git.commits[head][2]), train.Batch(BASE, [(60, sha(60))], []))
        self.assertFalse(self.repo.rejected)
        self.assertNotIn("Held", output.getvalue())

    def test_switch_checks_combined_free_changes_against_displaced_tree(self):
        self.mac.save(ACTIVE, self.mac.LIMIT)
        self.git.classify({10})
        merge = self.git.merge_tree

        def combined_conflict(parent, head):
            if parent == ACTIVE and head in self.git.commits and self.git.commits[head][1] != BASE:
                return None
            return merge(parent, head)

        self.git.merge_tree = combined_conflict
        with redirect_stdout(io.StringIO()):
            train.tick(self.repo, self.git, {n: sha(n) for n in (10, 20, 30)}, agent_deadline=self.mac.deadline)
        [(head, _)] = self.git.writes
        self.assertEqual(train.Batch.parse(self.git.commits[head][2]).members, [(20, sha(20))])

    def test_exhaustion_keeps_active_if_no_proven_free_batch_or_late_change(self):
        for case in ("all native", "combined needs Mac", "pending", "assignment", "other job", "other run",
                     "stop", "disabled", "deadline", "moved main", "moved pin", "moved order", "bisection"):
            with self.subTest(case=case):
                self.mac.save(ACTIVE, self.mac.LIMIT)
                self.git.classify({10, 20} if case == "all native" else {10},
                                  combined="run-mac" if case == "combined needs Mac" else "skip-mac")
                if case == "pending":
                    self.repo.states[sha(20)] = {}
                if case == "bisection":
                    self.batch.suspects = [(20, sha(20))]
                    self.git.description = self.batch.message()

                def refresh(head, **kwargs):
                    pair = self.jobs()
                    if self.repo.batch_native_jobs.call_count == 2:
                        if case == "assignment":
                            return None
                        if case == "other job":
                            pair[0]["id"] += 1
                        if case == "other run":
                            pair[0]["run_id"] += 1
                        if case == "disabled":
                            (self.root / "disabled").touch()
                        if case == "deadline":
                            self.mac.deadline = self.now + 1
                        if case == "stop":
                            (self.root / ".grooviq-train").mkdir()
                            (self.root / ".grooviq-train/STOP").touch()
                        if case == "moved order":
                            (self.root / "order").write_text("changed")
                    return pair

                self.repo.batch_native_jobs.side_effect = refresh
                if case == "moved main":
                    self.git.refs = Mock(side_effect=[(BASE, ACTIVE), (sha(321), ACTIVE)])
                if case == "moved pin":
                    self.git.fetch_pull = Mock(side_effect=lambda n, h: self.repo.prs[n].update(labels=[]) or True)
                with redirect_stdout(io.StringIO()):
                    train.tick(self.repo, self.git, {10: sha(10), 20: sha(20)}, agent_deadline=self.mac.deadline)
                self.assertFalse(self.git.writes or self.repo.rejected or self.repo.merged)
                self.assertEqual(json.loads(self.mac.path.read_text()), {"sha": ACTIVE, "count": self.mac.LIMIT})
                self.doCleanups()
                self.setUp()

    def test_deferred_read_keeps_the_ordinary_batch_streak(self):
        from merge_train_agent import ordinary_batch_hold

        tips = {"main": BASE, "batch": ACTIVE}
        for error in (OSError("no evidence"), subprocess.CalledProcessError(1, "gh"),
                      train.GitHubReadTimeout("gh", 45), RuntimeError("unavailable")):
            with self.subTest(error=error):
                self.repo.batch_native_jobs.side_effect = error
                record = dict(before=tips, after=tips, status="completed", stdout=self.tick().splitlines())
                self.assertIn("Waiting for batch", ordinary_batch_hold(record))
        self.repo.batch_native_jobs.side_effect = None
        with patch.object(self.mac, "save", side_effect=OSError("read only")):
            self.assertIn("Waiting for batch", self.tick())
        self.assertFalse(self.git.writes)

    def test_budget_failure_after_publication_leaves_the_new_batch_waiting(self):
        self.git.active = ""
        self.git.mac_decision = Mock(return_value="run-mac")
        argv = ["train", "--order", f"10={sha(10)}", "--agent-deadline", str(self.mac.deadline)]
        with (patch.object(self.mac, "save", side_effect=OSError("read only")),
              patch.object(sys, "argv", argv), patch.object(train.subprocess, "check_output", return_value=str(self.root)),
              patch.object(train, "Git", return_value=self.git), patch.object(train, "GitHub", return_value=self.repo),
              redirect_stdout(io.StringIO()) as out):
            self.assertEqual(train.main(), 0)
        self.assertIn("budget unavailable", out.getvalue())
        self.assertEqual(len(self.git.writes), 1)
        self.repo.batch_native_jobs.assert_not_called()

    def test_final_enable_check_after_members_and_job_refresh(self):
        for where in ("refs", "jobs"):
            for action in ("stop", "disabled", "order", "deadline"):
                with self.subTest(where=where, action=action), TemporaryDirectory(dir=self.root) as tmp:
                    state = Path(tmp)
                    (state / "order").write_text("order")
                    budget = train.MacRebuilds(state, self.now + 600, self.mac.order_digest)
                    budget.save(ACTIVE, 0)
                    def interrupt():
                        if action == "stop":
                            (state / ".grooviq-train").mkdir()
                            (state / ".grooviq-train/STOP").touch()
                        elif action == "deadline":
                            budget.deadline = self.now - 1
                        else:
                            (state / action).write_text("changed")

                    def jobs(head):
                        if where == "jobs" and self.repo.batch_native_jobs.call_count == 2:
                            interrupt()
                        return self.jobs()

                    def refs():
                        if where == "refs":
                            interrupt()
                        return BASE, ACTIVE

                    with (patch.object(Path, "home", return_value=state),
                          patch.object(self.git, "refs", side_effect=refs) as read_refs,
                          patch.object(self.repo, "batch_native_jobs", side_effect=jobs)):
                        self.assertFalse(budget.replace(self.repo, self.git, ACTIVE, self.batch))
                        read_refs.assert_called_once()
                        self.assertFalse(self.git.writes)

    # Capture sleep before setUp patches it. subprocess.wait may use it while Git exits.
    @patch.object(train.time, "sleep", time.sleep)
    def test_three_real_replacements_keep_the_original_commit_message(self):
        git = train.Git(self.root)
        git.run("init", "--quiet", "--template=")
        git.run("config", "user.name", "CI fixture")
        git.run("config", "user.email", "ci@example.invalid")
        tree = git.run("write-tree").stdout.strip()
        base = git.run("commit-tree", tree, "-m", "base").stdout.strip()
        batch = train.Batch(base, [(10, sha(10))], [], True)
        head = git.commit(tree, base, batch.message())
        original = git.message(head)
        self.mac.save(head, 0)
        git.publish = Mock()
        for i in range(3):
            git.refs = Mock(return_value=(base, head))
            with patch.dict(os.environ, {"GIT_COMMITTER_DATE": f"@{self.now+i} +0000"}), redirect_stdout(io.StringIO()):
                self.assertTrue(self.mac.replace(self.repo, git, head, train.Batch.parse(git.message(head))))
            head, lease = git.publish.call_args.args
            self.assertNotEqual(head, lease)
            self.assertEqual(git.message(head), original)
            self.assertEqual((git.tree(head), git.parent(head)), (tree, base))

    def test_utc_job_age_is_independent_of_supervisor_time_zone(self):
        try:
            for zone in ("UTC", "UTC-2"):
                with self.subTest(zone=zone), patch.dict(os.environ, {"TZ": zone}):
                    time.tzset()
                    self.assertEqual(self.mac.action(self.jobs(), 0), "rebuild")
                    self.assertIsNone(self.mac.action(self.jobs(mac=69), 0))
                    self.assertEqual(self.mac.action(self.jobs(windows=300), 0), "switch")
        finally:
            time.tzset()

    def test_fresh_age_capacity_and_deadline_limits(self):
        for pair in (None, self.jobs(mac=69), self.jobs(windows=-1), self.jobs(windows=300)):
            self.repo.batch_native_jobs.return_value = pair
            self.tick()
        self.repo.batch_native_jobs.return_value = self.jobs()
        self.repo.mac_capacity.return_value = False
        self.tick()
        self.repo.mac_capacity.return_value = True
        self.mac.deadline = self.now + 99
        self.tick()
        self.assertFalse(self.git.writes)

    def test_last_checks_stop_a_push_after_eligibility(self):
        def touch_stop():
            marker = self.root / ".grooviq-train/STOP"
            marker.parent.mkdir(exist_ok=True)
            marker.touch()

        for change in (touch_stop, lambda: (self.root / "disabled").touch(),
                       lambda: (self.root / "order").write_text("changed"),
                       lambda: (self.root / "order").unlink(),
                       lambda: self.repo.prs[10].update(labels=[]),
                       lambda: self.repo.prs[10]["head"].update(sha=sha(11)),
                       lambda: setattr(self.git, "base", sha(12)),
                       lambda: setattr(self.git, "active", sha(13)),
                       lambda: setattr(self.git, "refs", Mock(side_effect=OSError("lost ref"))),
                       lambda: setattr(self.repo.batch_native_jobs, "return_value", None),
                       lambda: self.repo.batch_native_jobs.return_value[0].update(id=42),
                       lambda: setattr(self.repo.batch_native_jobs, "return_value", self.jobs(mac=1)),
                       lambda: setattr(self.git, "commit", Mock(return_value=ACTIVE)),
                       lambda: setattr(self.repo.batch_native_jobs, "return_value", self.jobs(windows=301))):
            with self.subTest(change=change):
                def lose_capacity(enabled):
                    change()
                    return True

                self.repo.mac_capacity.side_effect = lose_capacity
                self.repo.batch_native_jobs.side_effect = lambda _: deepcopy(self.repo.batch_native_jobs.return_value)
                self.assertIn("Waiting for batch", self.tick())
                self.repo.mac_capacity.assert_called_once()
                self.assertFalse(self.git.writes)
                self.doCleanups()
                self.setUp()

    def test_ambiguous_push_reserves_the_new_head_before_the_write(self):
        self.git.publish = Mock(side_effect=OSError("lost response"))
        with self.assertRaises(OSError):
            self.tick()
        new, old = self.git.publish.call_args.args
        self.assertEqual(json.loads(self.mac.path.read_text()), {"sha": new, "count": 1})
        self.assertEqual(old, ACTIVE)
        self.repo.mac_rebuilds = self.controller()
        self.tick()
        self.git.publish.assert_called_once()
        self.repo.cancel_replaced_batch.assert_not_called()

    def test_force_cancel_is_after_publication_and_failure_keeps_the_replacement(self):
        events = []
        github = GitHub()
        self.repo.cancel_replaced_batch = github.cancel_replaced_batch

        def api(path, *, method="GET"):
            [(new, old)] = self.git.writes
            events.append((method, path))
            if path == "actions/runs/44":
                return {**E2E_WORKFLOW, "id": 44, "head_sha": old, "workflow_id": 419584594,
                        "repository": {"id": train.REPO_ID}, "head_repository": {"id": train.REPO_ID},
                        "status": "in_progress", "conclusion": None}
            if path == "git/ref/heads/merge-train/batch":
                return {"ref": train.BATCH_REF, "object": {"type": "commit", "sha": new}}
            raise subprocess.CalledProcessError(1, "gh", stderr="HTTP 409")

        github.api = api
        output = self.tick()
        self.assertIn("Pushed batch", output)
        self.assertIn("HTTP 409", output)
        self.assertEqual(events, [("GET", "actions/runs/44"), ("GET", "git/ref/heads/merge-train/batch"),
                                  ("POST", "actions/runs/44/force-cancel")])
        [(new, old)] = self.git.writes
        self.assertEqual(old, ACTIVE)
        self.assertEqual(json.loads(self.mac.path.read_text()), {"sha": new, "count": 1})
        self.assertFalse(self.repo.rejected or self.repo.merged)

    def test_force_cancel_rechecks_stop_and_time_after_the_push(self):
        github = GitHub()
        github.api = Mock(return_value={})
        self.repo.cancel_replaced_batch = github.cancel_replaced_batch
        publish = self.git.publish
        for case in ("deadline", "STOP"):
            with self.subTest(case=case):
                self.mac.save(ACTIVE, 0)
                self.mac.deadline = self.now + 600

                def interrupt(new, old):
                    publish(new, old)
                    if case == "deadline":
                        self.mac.deadline = self.now + 99
                    else:
                        (self.root / ".grooviq-train").mkdir()
                        (self.root / ".grooviq-train/STOP").touch()

                self.git.publish = interrupt
                self.assertIn("Pushed batch", self.tick())
                github.api.assert_not_called()
                self.assertEqual(json.loads(self.mac.path.read_text()), {"sha": self.git.writes[-1][0], "count": 1})

    def test_bad_force_cancel_response_cannot_undo_publication_or_stop_the_tick(self):
        github = GitHub()
        self.repo.cancel_replaced_batch = github.cancel_replaced_batch
        for reply in (json.JSONDecodeError("bad response", "{", 0), []):
            with self.subTest(reply=reply):
                self.mac.save(ACTIVE, 0)
                github.api = Mock(side_effect=[reply])
                self.assertIn("Pushed batch", self.tick())
                github.api.assert_called_once_with("actions/runs/44")
                self.assertEqual(json.loads(self.mac.path.read_text()), {"sha": self.git.writes[-1][0], "count": 1})

    def test_only_a_required_batch_arms_the_budget(self):
        self.repo.mac_rebuilds = Mock()
        self.git.active = ""
        self.tick()
        self.repo.mac_rebuilds.save.assert_not_called()
        self.git.mac_decision = Mock(return_value="run-mac")
        self.tick()
        self.repo.mac_rebuilds.save.assert_called_once_with(self.git.writes[-1][0], 0)
        self.repo.mac_rebuilds.replace.assert_not_called()


class MacAcquisitionApiTests(unittest.TestCase):
    def test_cancel_only_the_displaced_ci_push_while_its_replacement_is_current(self):
        repo = GitHub()
        run = {**E2E_WORKFLOW, "workflow_id": 419584594, "repository": {"id": train.REPO_ID},
               "head_repository": {"id": train.REPO_ID}, "status": "queued", "conclusion": None}
        ref = {"ref": train.BATCH_REF, "object": {"type": "commit", "sha": ACTIVE}}

        def posts(old=run, current=ref, enabled=lambda: True, replacement=ACTIVE):
            repo.api = Mock(side_effect=[old, current, None])
            repo.cancel_replaced_batch(run["id"], E2E_BATCH, replacement, enabled)
            return [call.args[0] for call in repo.api.call_args_list if call.kwargs.get("method") == "POST"]

        self.assertEqual(posts(), ["actions/runs/45872387560/force-cancel"])
        for change in (dict(id=11), dict(head_branch="main"), dict(event="pull_request"),
                       dict(head_sha=ACTIVE), dict(head_sha=BASE), dict(run_attempt=2),
                       dict(workflow_id=7), dict(path=".github/workflows/perf.yml"),
                       dict(repository={"id": 2}), dict(head_repository=None),
                       dict(status="completed"), dict(conclusion="cancelled")):
            with self.subTest(change=change):
                self.assertFalse(posts(old={**run, **change}))
        for current in (None, {}, dict(ref=train.MAIN_REF, object=ref["object"]),
                        {**ref, "object": {"type": "tag", "sha": ACTIVE}},
                        {**ref, "object": {"type": "commit", "sha": E2E_BATCH}},
                        {**ref, "object": {"type": "commit", "sha": BASE}},
                        subprocess.TimeoutExpired("gh", 45)):
            with self.subTest(current=current):
                self.assertFalse(posts(current=current))
        self.assertFalse(posts(replacement=E2E_BATCH, current={**ref, "object": {"type": "commit", "sha": E2E_BATCH}}))
        self.assertFalse(posts(enabled=lambda: repo.api.call_count < 2))
        self.assertFalse(posts(old=OSError("network")))

    def test_only_the_current_unassigned_batch_with_healthy_peers_qualifies(self):
        repo = GitHub()
        repo.required = train.PILOT_REQUIRED
        run = {**E2E_WORKFLOW, "status": "in_progress", "workflow_id": 419584594}
        jobs = [{**E2E_JOB, "id": i, "name": name, "status": "queued", "conclusion": None,
                 "runner_id": None, "steps": []} for i, name in enumerate((*train.PILOT_REQUIRED, "changes"), 1)]
        jobs[-1].update(status="completed", conclusion="success")
        jobs.insert(-1, linux_job())

        def pair(rows, count=1, **changes):
            repo.api = Mock(side_effect=[{"total_count": count, "workflow_runs": [{**run, **changes}]},
                                         {"total_count": len(rows), "jobs": rows}])
            result = repo.batch_native_jobs(E2E_BATCH)
            self.assertEqual(repo.api.call_args_list[0].args[0], E2E_WORKFLOW_PATH)
            return result

        self.assertEqual(pair(jobs), tuple(jobs[:2]))
        self.assertIsNone(pair([j for j in jobs if j["name"] != "dsp-wasm32"]))
        self.assertIsNone(pair([*jobs[:-2], {**linux_job(), "conclusion": "failure"}, jobs[-1]]))
        bad = deepcopy(jobs)
        bad[-2]["steps"][1]["conclusion"] = "skipped"
        self.assertIsNone(pair(bad))
        bad[-2]["steps"][0]["conclusion"] = "skipped"
        self.assertIsNone(pair(bad))
        waiting = deepcopy(jobs)
        waiting[-2].update(status="queued", conclusion=None, runner_id=None, steps=[])
        self.assertEqual(pair(waiting), tuple(jobs[:2]))
        finished = deepcopy(jobs)
        finished[1].update(status="completed", conclusion="success")
        self.assertEqual(pair(finished), tuple(finished[:2]))
        finished[1]["conclusion"] = "failure"
        self.assertIsNone(pair(finished))
        self.assertFalse(pair(jobs, count=2))
        for changes in (dict(head_sha=BASE), dict(event="pull_request"), dict(head_branch="main"),
                        dict(run_attempt=2), dict(status="completed")):
            self.assertFalse(pair(jobs, **changes))
        for index, change in [(0, dict(status="in_progress")), (0, dict(runner_id=81)),
                              (0, dict(runner_name="assigned")), (0, dict(runner_id=False)),
                              (0, dict(run_id=77)), (2, dict(conclusion="failure")),
                              (-1, dict(status="queued", conclusion=None)),
                              (1, dict(status="completed", conclusion=None)), (1, dict(id=0)),
                              (0, dict(steps=[{}])), (0, dict(head_sha=BASE)), (1, dict(run_attempt=2)),
                              (2, dict(status="completed", conclusion="failure")),
                              (3, dict(status="completed", conclusion="failure"))]:
            rows = deepcopy(jobs)
            rows[index].update(change)
            with self.subTest(index=index, change=change):
                self.assertFalse(pair(rows))
        self.assertFalse(pair([*jobs, {**jobs[1], "name": "e2e-browser (webkit, 1, 3)",
                                      "status": "completed", "conclusion": "failure"}]))
        self.assertFalse(pair([*jobs, jobs[0]]))
        self.assertFalse(pair(jobs[1:]))

    def test_capacity_checks_both_lists_and_all_macos_labels(self):
        repo = GitHub()
        def capacity(queued, running, *, truncated=None, duplicate=False, labels=None):
            calls = []
            def api(path):
                for status, rid in (("queued", 10), ("in_progress", 10 if duplicate else 20)):
                    if path == f"actions/runs?status={status}&per_page=100":
                        calls.append(status)
                        return {"total_count": 2 if truncated == status else 1, "workflow_runs": [{"id": rid}]}
                for rid, count in ((10, queued), (20, running)):
                    if path == f"actions/runs/{rid}/jobs?filter=latest&per_page=100":
                        jobs = [dict(id=rid+i, status="in_progress", runner_id=9+i,
                                     labels=["self-hosted", "macos-15"]) for i in range(count)]
                        jobs.append(dict(id=rid+6, status="queued", labels=["macos-latest"], runner_id=None))
                        jobs.append(dict(id=rid+7, status="completed", labels=["macos-latest"], runner_id=41))
                        jobs.append(dict(id=rid+8, status="in_progress", labels=["ubuntu-latest"], runner_id=42))
                        if labels is not None:
                            jobs[0]["labels"] = labels
                        return {"total_count": len(jobs) + (truncated == "jobs"), "jobs": jobs}
                raise AssertionError(path)
            repo.api = api
            ok = repo.mac_capacity(lambda: True)
            self.assertEqual(calls[0], "queued")
            return ok

        self.assertTrue(capacity(2, 2))
        self.assertFalse(capacity(2, 3))
        self.assertFalse(capacity(5, 0))
        self.assertFalse(capacity(0, 5))
        self.assertTrue(capacity(2, 2, duplicate=True))
        for labels in ("macos-latest", [None]):
            self.assertFalse(capacity(1, 1, labels=labels))
        for page in ("queued", "in_progress", "jobs"):
            self.assertFalse(capacity(0, 0, truncated=page))


class MergeTrainTests(unittest.TestCase):
    def setUp(self):
        self.repo = Repo()
        self.git = FakeGit(self.repo)

    def run_tick(self, order=(10, 20, 30, 40, 50, 60), limit=4, **kwargs):
        if not isinstance(order, dict):
            order = {n: sha(n) for n in order}
        self.output = io.StringIO()
        with redirect_stdout(self.output):
            train.tick(self.repo, self.git, order, limit, **kwargs)
        return self.output.getvalue()

    def written(self, members, suspects=(), expected="", base=BASE):
        [(head, lease)] = self.git.writes
        self.assertEqual(lease, expected)
        _, parent, message = self.git.commits[head]
        for _ in members[:0:-1]:
            _, parent, intermediate = self.git.commits[parent]
            self.assertTrue(intermediate)
        self.assertEqual(parent, base)
        self.assertEqual(message.splitlines()[2:], [
            f"Train-Base: {base}",
            *(f"Train-PR: {n} {sha(n)}" for n in members),
            *(f"Train-Suspect: {n} {sha(n)}" for n in suspects),
        ])

    def test_batch_is_bounded_and_follows_approved_priority(self):
        self.run_tick((30, 10, 20, 40), limit=2)
        self.written([30, 10])
        self.assertFalse(self.repo.merged)

    def test_unattended_lookahead_cannot_latch_on_late_conflicts_or_failures(self):
        self.git.classify({10, 50, 60})
        self.repo.reject = GitHub(hold_rejections=True).reject
        self.git.conflicts.add((BASE, sha(30)))
        self.repo.states[sha(40)] = {**GREEN, "ui": ("failure", "")}
        self.repo.states[sha(50)] = {**GREEN, "ui": ("cancelled", E2E_RUN)}
        out = self.run_tick((10, 20, 30, 40, 50, 60), limit=2, agent_deadline=float("inf"))
        self.assertNotIn("Held", out)
        [(head, _)] = self.git.writes
        self.assertEqual(train.Batch.parse(self.git.commits[head][2]).members, [(10, sha(10)), (60, sha(60))])
        with self.assertRaisesRegex(RuntimeError, "conflicts with main"):
            self.run_tick((10, 30), limit=2, agent_deadline=float("inf"))

    def test_three_free_members_keep_the_complete_chain_in_priority_order(self):
        self.git.classify({10, 30}, last_native=True)
        self.run_tick((40, 10, 20, 30, 50), limit=3)
        self.written([40, 20, 50])
        [(tip, _)] = self.git.writes
        _, second, _ = self.git.commits[tip]
        _, first, message = self.git.commits[second]
        self.assertEqual(message, "Train squash of #20")
        self.assertEqual(self.git.commits[first][1:], (BASE, "Train squash of #40"))

    def test_independent_squashes_alternate_kinds_and_keep_order_within_each_kind(self):
        for last_native in (False, True):
            self.setUp()
            self.git.classify({10, 40}, last_native=last_native)
            self.run_tick((20, 40, 30, 10))
            [(head, _)] = self.git.writes
            batch = train.Batch.parse(self.git.commits[head][2])
            self.assertEqual(batch.members, [(20, sha(20)), (30, sha(30))] if last_native else
                             [(40, sha(40)), (10, sha(10))])
            self.assertEqual(batch.mac_required, not last_native)

    def test_unavailable_individual_selector_forces_mac_even_if_final_tree_skips(self):
        self.git.mac_decision = lambda head, base: "skip-mac" if head == BASE or base else "run-mac (selector unavailable)"
        self.run_tick((10, 20))
        [(head, _)] = self.git.writes
        self.assertTrue(train.Batch.parse(self.git.commits[head][2]).mac_required)

    def test_combined_tree_can_require_mac_despite_portable_members(self):
        self.git.classify(set(), combined="run-mac")
        self.run_tick((10, 30))
        [(head, _)] = self.git.writes
        self.assertTrue(train.Batch.parse(self.git.commits[head][2]).mac_required)

    def test_bisection_retains_the_other_kind_ahead_of_older_suspects(self):
        self.git.classify({20})
        self.git.batch([10, 20, 30], [40])
        self.repo.states[ACTIVE] = {**GREEN, "ui": ("failure", "")}
        self.run_tick()
        [(head, lease)] = self.git.writes
        self.assertEqual(lease, ACTIVE)
        self.assertEqual(train.Batch.parse(self.git.commits[head][2]),
                         train.Batch(BASE, [(20, sha(20))], [(10, sha(10)), (30, sha(30)), (40, sha(40))], True))

    def test_bad_policy_blocks_even_a_green_batch(self):
        self.git.batch([10])
        self.repo.policy_error = True
        with self.assertRaisesRegex(RuntimeError, "policy changed"):
            self.run_tick()
        self.assertFalse(self.repo.merged or self.git.writes)

    def test_only_eligible_pulls_join_the_batch(self):
        self.repo.prs[10]["labels"] = []
        self.repo.prs[20]["draft"] = True
        self.repo.prs[30]["base"]["ref"] = "side"
        self.repo.prs[40]["head"]["repo"]["full_name"] = "fork/grooviq"
        self.repo.prs[50]["state"] = "closed"
        self.run_tick()
        self.written([60])

    def test_moved_head_auto_merge_and_missing_approval_are_held(self):
        self.repo.prs[10]["head"]["sha"] = sha(99)
        self.repo.prs[20]["auto_merge"] = {}
        output = self.run_tick((10, 20, 30))
        self.written([30])
        self.assertIn("head moved; supply the new approved head", output)
        self.assertIn("bypass", output.lower())
        self.assertIn("#40", output)
        self.assertIn("no approved head", output)
        self.assertFalse(self.repo.rejected)

    def test_auto_merge_is_reported_even_without_an_approved_head(self):
        self.repo.prs[20]["auto_merge"] = {}
        output = self.run_tick((10,))
        self.written([10])
        self.assertRegex(output.lower(), r"#20:[^\n]*bypass")

    def test_pending_missing_and_cancelled_head_checks_allow_later_candidates(self):
        self.repo.states[sha(10)] = {**GREEN, "ui": ("in_progress", "")}
        self.repo.states[sha(20)] = {}
        self.repo.states[sha(30)] = {**GREEN, "ui": ("cancelled", "https://run/30")}
        self.assertIn("re-run", self.run_tick((10, 20, 30, 40)))
        self.written([40])
        self.assertFalse(self.repo.rejected)

    def test_each_required_failure_conclusion_rejects_the_head(self):
        for conclusion in ("failure", "timed_out", "startup_failure", "action_required",
                           "stale", "neutral", "skipped"):
            with self.subTest(conclusion=conclusion):
                self.setUp()
                self.repo.states[sha(10)] = {**GREEN, "ui": (conclusion, "")}
                self.run_tick((10, 20))
                self.written([20])
                [(number, head, reason)] = self.repo.rejected
                self.assertEqual((number, head), (10, sha(10)))
                self.assertIn(f"ui ({conclusion})", reason)

    def test_pilot_pr_selector_skip_never_excuses_a_batch_skip(self):
        self.repo.required = train.PILOT_REQUIRED
        run = E2E_RUN
        for selector in ("success", "failure", "cancelled", None):
            with self.subTest(selector=selector):
                self.git.writes.clear()
                checks = {**GREEN, "e2e": ("skipped", run), "ui": ("success", run)}
                if selector:
                    checks["changes"] = (selector, run)
                self.repo.states[sha(10)] = checks
                self.run_tick((10,))
                self.assertEqual(bool(self.git.writes), selector == "success")
                self.assertFalse(self.repo.rejected)
        self.git.writes.clear()
        self.git.batch([10])
        self.repo.states[sha(10)] = {**GREEN, "e2e": ("success", run)}
        self.repo.states[ACTIVE] = {**GREEN, "e2e": ("skipped", run), "changes": ("success", run)}
        self.assertIn("re-run", self.run_tick((10,)))
        self.assertFalse(self.git.writes or self.repo.merged)

    def test_pilot_requires_both_pr_and_batch_aggregate_before_squash(self):
        for target in (sha(10), ACTIVE):
            for state in (None, "in_progress", "failure", "cancelled", "neutral", "success"):
                with self.subTest(target=target, state=state):
                    self.setUp()
                    self.repo.required = train.PILOT_REQUIRED
                    self.git.batch([10])
                    for head in (sha(10), ACTIVE):
                        self.repo.states[head] = {**GREEN, "e2e": ("success", E2E_RUN)}
                    self.repo.states[target] = dict(GREEN)
                    if state:
                        self.repo.states[target]["e2e"] = state, E2E_RUN
                    if state in ("failure", "neutral") and target == ACTIVE:
                        with self.assertRaisesRegex(RuntimeError, "e2e"):
                            self.run_tick((10,), agent_deadline=float("inf"))
                    else:
                        self.run_tick((10,), agent_deadline=float("inf"))
                    self.assertEqual(bool(self.repo.merged), state == "success")
                    if target == ACTIVE or state in (None, "in_progress", "success"):
                        self.assertEqual(bool(self.git.writes), state == "success")

    def test_pilot_pending_member_counts_as_a_supervisor_hold(self):
        from merge_train_agent import ordinary_batch_hold

        self.repo.required = train.PILOT_REQUIRED
        self.git.batch([10])
        self.repo.states[sha(10)] = {**GREEN, "e2e": ("in_progress", E2E_RUN)}
        output = self.run_tick((10,), agent_deadline=float("inf"))
        tips = {"main": BASE, "batch": ACTIVE}
        self.assertTrue(ordinary_batch_hold({"before": tips, "after": tips, "status": "completed",
                                            "stdout": output.splitlines()}))
        self.assertFalse(self.git.writes or self.repo.merged)

    def test_pilot_wait_names_only_pending_members_and_counts_the_hold(self):
        from merge_train_agent import ordinary_batch_hold

        self.repo.required = train.PILOT_REQUIRED
        self.git.batch([10, 20, 30])
        for number, state in ((10, "pending"), (20, "success"), (30, "queued")):
            self.repo.states[sha(number)] = {**GREEN, "e2e": (state, E2E_RUN)}
        output = self.run_tick((10, 20, 30), agent_deadline=float("inf"))
        tips = {"main": BASE, "batch": ACTIVE}
        hold = ordinary_batch_hold({"before": tips, "after": tips, "status": "completed",
                                    "stdout": output.splitlines()})
        self.assertIn("PR checks on #10 #30", hold)
        self.assertFalse(self.git.writes or self.repo.merged)

    def test_pilot_cancellation_beats_pending_member_in_either_order(self):
        for states in (("cancelled", "pending"), ("pending", "cancelled")):
            with self.subTest(states=states):
                self.setUp()
                self.repo.required = train.PILOT_REQUIRED
                self.git.batch([10, 20])
                for n, state in zip((10, 20, 30), (*states, "success")):
                    self.repo.states[sha(n)] = {**GREEN, "e2e": (state, E2E_RUN)}
                output = self.run_tick((10, 20, 30), agent_deadline=float("inf"))
                self.assertNotIn("Waiting for batch", output)
                self.written([30], expected=ACTIVE)
                self.assertFalse(self.repo.merged or self.repo.rejected)

    def test_pilot_pending_member_cannot_hide_a_later_failure(self):
        self.repo.required = train.PILOT_REQUIRED
        self.git.batch([10, 20])
        self.repo.states[sha(10)] = {**GREEN, "e2e": ("queued", E2E_RUN)}
        self.repo.states[sha(20)] = {**GREEN, "e2e": ("failure", E2E_RUN)}
        self.repo.reject = GitHub(hold_rejections=True).reject
        with self.assertRaisesRegex(RuntimeError, r"Held #20: e2e"):
            self.run_tick((10, 20), agent_deadline=float("inf"))
        self.assertFalse(self.git.writes or self.repo.merged)

    def test_pilot_prefix_does_not_wait_on_foreign_advance_or_failure(self):
        for foreign, state in ((True, "pending"), (False, "failure")):
            with self.subTest(foreign=foreign, state=state):
                self.setUp()
                self.repo.required = train.PILOT_REQUIRED
                self.git.batch([10, 20])
                landed = self.repo.merge(10, sha(10))
                main = sha(499) if foreign else landed
                self.git.refs = lambda: (main, ACTIVE)
                self.git.history[BASE, main] = [landed, main] if foreign else [landed]
                self.repo.states[ACTIVE] = {**GREEN, "e2e": (state, E2E_RUN)}
                self.repo.states[sha(20)] = {**GREEN, "e2e": ("success", E2E_RUN)}
                output = self.run_tick((10, 20), agent_deadline=float("inf"))
                self.assertIn("Abandoned batch", output)
                self.assertNotIn("Waiting for batch", output)
                self.assertNotIn("Tested batch", output)
                self.assertEqual(self.repo.merged, [(10, sha(10))])
                self.written([20], expected=ACTIVE, base=main)

    def test_unattended_rebuilds_on_cancel_or_after_pilot_rollback(self):
        for required, name, state in ((REQUIRED, "ui", "in_progress"), (REQUIRED, "ui", "cancelled"),
                                      (train.PILOT_REQUIRED, "e2e", "cancelled"),
                                      (train.PILOT_REQUIRED, "e2e", "skipped")):
            with self.subTest(required=required, state=state):
                self.setUp()
                self.repo.required = required
                self.git.batch([10, 20])
                self.repo.states[sha(10)] = {**GREEN, name: (state, E2E_RUN)}
                self.repo.states[sha(20)] = {**GREEN, "e2e": ("success", E2E_RUN)}
                self.run_tick((10, 20), agent_deadline=float("inf"))
                self.written([20], expected=ACTIVE)
                self.assertFalse(self.repo.merged or self.repo.rejected)

    def test_refused_evidence_holds_only_that_candidate_and_stops_a_late_squash(self):
        self.repo.required = train.PILOT_REQUIRED
        green = {name: ("success", E2E_RUN) for name in self.repo.required}
        refused = train.EvidenceRefused("CI runs created in the same second")
        self.repo.pr_checks = Mock(side_effect=[refused, green])
        self.assertIn("Held #10: CI evidence refused: CI runs created in the same second.", self.run_tick((10, 20)))
        self.written([20])
        self.git.batch([10])
        self.repo.pr_checks = Mock(side_effect=refused)
        with self.assertRaisesRegex(RuntimeError, "Held #10: CI evidence refused: CI runs created in the same second$"):
            train.squash(self.repo, self.git, ACTIVE, 10, sha(10), BASE, batch_base=BASE)
        self.assertFalse(self.repo.rejected or self.repo.merged)

    def test_unattended_refusal_rebuilds_an_active_batch_with_the_other_member(self):
        self.repo.required = train.PILOT_REQUIRED
        self.git.batch([10, 20])
        green = {name: ("success", E2E_RUN) for name in self.repo.required}

        def checks(number, head):
            if number == 10:
                raise train.EvidenceRefused("ambiguous suite")
            return green

        self.repo.pr_checks = checks
        self.run_tick((10, 20), agent_deadline=float("inf"))
        self.written([20], expected=ACTIVE)
        self.assertFalse(self.repo.rejected or self.repo.merged)

    def test_baseline_squash_does_not_read_pr_checks_again(self):
        self.repo.required = REQUIRED
        self.git.batch([10])
        self.repo.pr_checks = Mock()
        train.squash(self.repo, self.git, ACTIVE, 10, sha(10), BASE, batch_base=BASE)
        self.repo.pr_checks.assert_not_called()
        self.assertEqual(self.repo.merged, [(10, sha(10))])

    def test_pilot_rechecks_pr_before_retrying_405(self):
        self.repo.required = train.PILOT_REQUIRED
        self.git.batch([10])
        green = {name: ("success", E2E_RUN) for name in self.repo.required}
        self.repo.states[ACTIVE] = green
        self.repo.pr_checks = Mock(side_effect=[green, green, {}])
        self.repo.merge = Mock(side_effect=subprocess.CalledProcessError(
            1, "gh", stderr="Base branch was modified (HTTP 405)"))
        with patch("time.sleep"), self.assertRaisesRegex(RuntimeError, "required checks changed"):
            self.run_tick((10,))
        self.repo.merge.assert_called_once_with(10, sha(10))
        self.repo.pr_checks.assert_called_with(10, sha(10))

    def test_pilot_rechecks_second_head_after_first_squash(self):
        self.repo.required = train.PILOT_REQUIRED
        self.git.batch([10, 20])
        green = {**GREEN, "e2e": ("success", E2E_RUN)}

        def checks(head):
            if self.repo.merged and head == sha(20):
                return {**GREEN, "e2e": ("skipped", E2E_RUN)}
            return green

        self.repo.checks = checks
        self.repo.merge = Mock(wraps=self.repo.merge)
        with self.assertRaisesRegex(RuntimeError, "Merged so far: #10"):
            self.run_tick((10, 20), agent_deadline=float("inf"))
        self.repo.merge.assert_called_once_with(10, sha(10))
        self.assertFalse(self.git.writes)

    def test_pilot_rechecks_batch_before_retrying_405(self):
        self.repo.required = train.PILOT_REQUIRED
        self.git.batch([10])
        green = {**GREEN, "e2e": ("success", E2E_RUN)}
        self.repo.states = {sha(10): green, ACTIVE: green}

        def refuse(number, head):
            self.repo.states[ACTIVE] = {**GREEN, "e2e": ("in_progress", E2E_RUN)}
            raise subprocess.CalledProcessError(1, "gh", stderr="Base branch was modified (HTTP 405)")

        self.repo.merge = Mock(side_effect=refuse)
        with patch("time.sleep"), self.assertRaisesRegex(RuntimeError, "Held batch"):
            self.run_tick((10,), agent_deadline=float("inf"))
        self.repo.merge.assert_called_once_with(10, sha(10))
        self.assertFalse(self.git.writes)

    def test_pilot_preserves_visible_prefix_until_batch_can_be_verified(self):
        self.repo.required = train.PILOT_REQUIRED
        self.git.batch([10, 20])
        landed = self.repo.merge(10, sha(10))
        self.git.history[BASE, landed] = [landed]
        self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
        self.git.trees[sha(490)] = sha(901)
        green = {**GREEN, "e2e": ("success", E2E_RUN)}
        self.repo.states[sha(20)] = green
        for state, notice in (("pending", "Waiting for batch"), ("cancelled", "re-run")):
            self.repo.states[ACTIVE] = {**GREEN, "e2e": (state, E2E_RUN)}
            output = self.run_tick((10, 20), agent_deadline=float("inf"))
            self.assertIn(notice, output)
            self.assertNotIn("BYPASS", output)
            self.assertNotIn("Tested batch", output)
            self.assertFalse(self.git.writes)
        self.repo.states[ACTIVE] = green
        with self.assertRaisesRegex(RuntimeError, "tested tree"):
            self.run_tick((10, 20), agent_deadline=float("inf"))
        self.assertFalse(self.git.writes)

    def test_pilot_stops_if_batch_green_disappears_before_squash(self):
        self.repo.required = train.PILOT_REQUIRED
        self.git.batch([10])
        green = {**GREEN, "e2e": ("success", E2E_RUN)}
        responses = iter([green, GREEN])
        self.repo.checks = lambda head: next(responses) if head == ACTIVE else green
        with self.assertRaisesRegex(RuntimeError, "batch"):
            self.run_tick((10,), agent_deadline=float("inf"))
        self.assertFalse(self.git.writes or self.repo.merged)

    def test_ui_only_pr_with_successful_selector_can_skip_both_rust_checks(self):
        self.repo.states[sha(10)] = {**GREEN, **{n: ("skipped", "") for n in REQUIRED[:2]},
                                    "changes": ("success", "")}
        self.run_tick((10,))
        self.written([10])
        self.assertFalse(self.repo.rejected)

    def test_skipped_pr_rust_requires_a_successful_selector(self):
        for selector in (None, "cancelled", "in_progress", "failure"):
            with self.subTest(selector=selector):
                self.setUp()
                states = {**GREEN, **{n: ("skipped", "https://run/10") for n in REQUIRED[:2]}}
                if selector is not None:
                    states["changes"] = (selector, "")
                self.repo.states[sha(10)] = states
                self.assertIn("re-run", self.run_tick((10, 20)))
                self.written([20])
                self.assertFalse(self.repo.rejected)
                self.assertTrue(self.repo.prs[10]["labels"])

    def test_successful_selector_does_not_excuse_skipped_pr_ui(self):
        self.repo.states[sha(10)] = {**GREEN, "ui": ("skipped", ""),
                                    "changes": ("success", "")}
        self.run_tick((10, 20))
        self.written([20])
        self.assertEqual(self.repo.rejected, [(10, sha(10), "ui (skipped)")])

    def test_own_head_failure_keeps_enrollment_while_main_is_red_or_pending(self):
        for status, message in (("failure", "main is red"), ("queued", "main is pending")):
            with self.subTest(status=status):
                self.setUp()
                self.repo.states[BASE] = {"ui": (status, "")}
                self.repo.states[sha(10)] = {"ui": ("failure", "")}
                self.assertIn(message, self.run_tick((10, 20)))
                self.assertFalse(self.repo.rejected or self.repo.merged)
                self.assertTrue(self.repo.prs[10]["labels"])
                self.written([20])

    def test_fetched_pr_head_must_match_the_approved_sha(self):
        self.git.ref_moved.add(10)
        self.run_tick((10, 20))
        self.written([20])
        self.assertFalse(self.repo.rejected)

    def test_conflicts_with_main_are_rejected_and_batch_only_conflicts_deferred(self):
        self.git.conflicts.update({(sha(500), sha(20)), (BASE, sha(20)),
                                   (sha(500), sha(30))})
        self.run_tick((10, 20, 30, 40))
        self.written([10, 40])
        [(number, head, reason)] = self.repo.rejected
        self.assertEqual((number, head), (20, sha(20)))
        self.assertIn("refresh and re-enrol", reason)

    def test_pr_trailer_after_a_suspect_is_rejected(self):
        self.git.batch([10], [20])
        self.git.description += f"\nTrain-PR: 30 {sha(30)}"
        with self.assertRaisesRegex(RuntimeError, "trailers"):
            self.run_tick((10, 20, 30))
        self.assertFalse(self.repo.merged or self.git.writes)

    def test_incomplete_or_malformed_trailers_stop_before_writes(self):
        for trailers in ("", f"Train-Base: {BASE}", "Train-PR: 10 invalid",
                         f"Train-Base: {BASE}\nTrain-PR: 10 {sha(10)}\nTrain-Suspect: 10 {sha(10)}"):
            with self.subTest(trailers=trailers):
                self.git.active = ACTIVE
                self.git.description = f"Merge train batch\n\n{trailers}"
                with self.assertRaisesRegex(RuntimeError, "trailers"):
                    self.run_tick()
                self.assertFalse(self.repo.merged or self.git.writes)

    def test_main_advance_abandons_and_rebuilds_with_a_lease(self):
        self.git.batch([10])
        self.git.base = sha(101)
        self.assertIn("main moved", self.run_tick((10, 20)))
        self.written([10, 20], expected=ACTIVE, base=sha(101))

    def test_outside_merge_logs_bypass_and_rebuilds(self):
        self.git.batch([10, 20])
        self.repo.prs[10].update(state="closed", merged=True)
        self.git.base = sha(101)
        self.assertIn("bypass", self.run_tick((10, 20)).lower())
        self.written([20], expected=ACTIVE, base=sha(101))

    def test_changed_head_label_or_open_state_abandons(self):
        for fields in ({"head": {"sha": sha(99), "repo": {"full_name": "YuriiMurha/grooviq"}}},
                       {"labels": []}, {"state": "closed"}):
            with self.subTest(fields=fields):
                self.setUp()
                self.git.batch([10])
                self.repo.prs[10].update(fields)
                self.run_tick((10, 20))
                self.written([20], expected=ACTIVE)
                self.assertFalse(self.repo.merged)

    def test_green_batch_cannot_merge_a_member_without_current_approval(self):
        self.git.batch([10])
        self.assertIn("no approved head", self.run_tick((20,)))
        self.written([20], expected=ACTIVE)
        self.assertFalse(self.repo.merged)

    def test_green_batch_cannot_merge_a_member_with_auto_merge_enabled(self):
        self.git.batch([10])
        self.repo.prs[10]["auto_merge"] = {}
        self.assertIn("bypass", self.run_tick((10, 20)).lower())
        self.written([20], expected=ACTIVE)
        self.assertFalse(self.repo.merged)

    def test_green_batch_rejects_a_member_whose_own_head_failed(self):
        self.git.batch([10])
        self.repo.states[sha(10)] = {**GREEN, "ui": ("failure", "")}
        self.run_tick((10, 20))
        self.assertEqual(self.repo.rejected, [(10, sha(10), "ui (failure)")])
        self.assertFalse(self.repo.merged)
        self.written([20], expected=ACTIVE)

    def test_new_approval_for_a_different_head_abandons_green_batch(self):
        self.git.batch([10])
        output = self.run_tick({10: sha(99), 20: sha(20)})
        self.assertIn("Abandoned batch", output)
        self.assertFalse(self.repo.merged)
        self.written([20], expected=ACTIVE)

    def test_red_or_pending_main_holds_failing_batch(self):
        for members in ([10], [10, 20]):
            for status, message in (("failure", "main is red"), ("queued", "Waiting")):
                with self.subTest(members=members, status=status):
                    self.setUp()
                    self.git.batch(members)
                    self.repo.states[BASE] = {"ui": (status, "")}
                    self.repo.states[ACTIVE] = {"ui": ("failure", "")}
                    self.assertIn(message, self.run_tick())
                    self.assertFalse(self.repo.merged or self.repo.rejected or self.git.writes)

    def test_missing_or_cancelled_main_checks_allow_bisection(self):
        for states in ({}, {"ui": ("cancelled", "https://run")}, GREEN):
            with self.subTest(states=states):
                self.setUp()
                self.git.batch([10, 20])
                self.repo.states[BASE] = states
                self.repo.states[ACTIVE] = {"ui": ("failure", "")}
                self.run_tick()
                self.written([10], [20], expected=ACTIVE)

    def test_bisection_respects_a_reduced_batch_limit(self):
        self.git.batch([10, 20, 30, 40, 50], [60])
        self.repo.states[ACTIVE] = {"ui": ("failure", "")}
        self.run_tick(limit=2)
        self.written([10, 20], [30, 40, 50, 60], expected=ACTIVE)

    def test_empty_order_stops_without_deleting_in_flight_batch(self):
        self.git.batch([10])
        with self.assertRaisesRegex(RuntimeError, "ORDER"):
            self.run_tick(())
        self.assertFalse(self.repo.merged or self.git.writes)

    def test_unrecognized_required_check_state_stops_without_writes(self):
        self.git.batch([10])
        self.repo.states[ACTIVE] = {**GREEN, "ui": ("future_state", "")}
        with self.assertRaisesRegex(RuntimeError, "Unexpected required check state.*future_state"):
            self.run_tick((10,))
        self.assertFalse(self.repo.merged or self.repo.rejected or self.git.writes)

    def test_missing_batch_check_waits(self):
        self.git.batch([10, 20])
        self.repo.states[ACTIVE] = {}
        self.assertIn(f"Waiting for batch {ACTIVE} (#10 #20)", self.run_tick())
        self.assertFalse(self.repo.merged or self.git.writes)

    def mac_skip(self, required):
        self.repo.required = required
        green = {n: ("success", E2E_RUN) for n in required}
        self.repo.states[sha(10)] = self.repo.states[sha(20)] = green
        self.repo.states[ACTIVE] = {**green, REQUIRED[0]: ("skipped", E2E_RUN),
                                    "changes": ("success", E2E_RUN)}
        self.repo.confirm_mac_skip = Mock(return_value=True)
        self.git.mac_decision = Mock(return_value="skip-mac")
        self.git.batch([10, 20])

    def test_batch_mac_skip_requires_independent_agreement_at_every_squash(self):
        for policy in (REQUIRED, train.PILOT_REQUIRED):
            for decision in ("skip-mac", "run-mac", "run-mac (selector unavailable)"):
                self.setUp()
                self.mac_skip(policy)
                self.git.mac_decision.return_value = decision
                self.run_tick((10, 20))
                if decision == "skip-mac":
                    self.assertEqual(self.repo.merged, [(10, sha(10)), (20, sha(20))])
                    self.assertEqual(self.git.mac_decision.call_count, 3)
                    for args, _ in self.git.mac_decision.call_args_list:
                        self.assertEqual(args, (ACTIVE, BASE))
                else:
                    self.assertFalse(self.repo.merged or self.repo.rejected)
                    [(replacement, lease)] = self.git.writes
                    self.assertEqual(lease, ACTIVE)
                    self.assertTrue(train.Batch.parse(self.git.commits[replacement][2]).mac_required)

    def test_disputed_linux_skip_rebuilds_once_instead_of_repeating_the_selector(self):
        self.mac_skip(train.PILOT_REQUIRED)
        job = linux_job()
        for step in job["steps"]:
            step["conclusion"] = "skipped"
        self.repo.batch_jobs = Mock(return_value={"dsp-wasm32": job})
        self.assertIn("unproven Linux budget skip", self.run_tick((10, 20)))
        self.git.mac_decision.assert_called_once_with(ACTIVE, BASE, budgets=True)
        [(new, lease)] = self.git.writes
        self.assertEqual(lease, ACTIVE)
        self.git.active, self.git.description = new, self.git.commits[new][2]
        self.assertTrue(train.Batch.parse(self.git.description).mac_required)
        self.repo.states[new] = self.repo.states[ACTIVE]
        self.assertIn(f"Held batch {new}: unproven Mac skip: unproven Linux budget skip", self.run_tick((10, 20)))
        self.assertEqual(len(self.git.writes), 1)
        self.assertFalse(self.repo.rejected or self.repo.merged)

    def test_linux_product_failure_checks_main_before_bisection_and_rejection(self):
        for step in ("Run cargo build -p grooviq-dsp --target wasm32-unknown-unknown",
                     "Note-edit budget runner tests",
                     "Optimized 10,000-note edit budget", "Optimized 8-second export budget"):
            self.setUp()
            self.git.batch([10, 20])
            job = dict(linux_job(), conclusion="failure",
                       steps=[{"name": step, "status": "completed", "conclusion": "failure"}])
            self.repo.batch_jobs = Mock(return_value={"dsp-wasm32": job})
            self.repo.states[BASE] = {**GREEN, "dsp-wasm32": ("failure", "")}
            self.assertIn("main is red (dsp-wasm32)", self.run_tick((10, 20)), step)
            self.assertFalse(self.git.writes or self.repo.rejected)
            self.repo.states[BASE] = {**GREEN, "dsp-wasm32": ("skipped", "")}
            self.assertIn("Bisecting batch", self.run_tick((10, 20)))
            self.written([10], [20], expected=ACTIVE)
            self.git.batch([10])
            self.repo.states[BASE] = GREEN
            self.run_tick((10,))
            self.assertIn("dsp-wasm32 (failure)", self.repo.rejected[0][2])
            self.assertFalse(self.repo.merged)

    def test_linux_pending_and_infrastructure_failure_never_blame_a_member(self):
        job = linux_job()
        self.repo.batch_jobs = Mock(return_value={"dsp-wasm32": job})
        job.update(status="queued", conclusion=None)
        self.assertEqual(train.check_status(self.repo, ACTIVE, scope="batch"), ("", "", True))
        job.update(status="completed", conclusion="failure")
        for name in ("Run actions/checkout@v5", "Run Swatinem/rust-cache@v2", "Run rustup toolchain install"):
            job["steps"] = [{"name": name, "status": "completed", "conclusion": "failure"}]
            job["steps"].extend({"name": step, "status": "completed", "conclusion": "skipped"}
                                for step in (train.WASM_BUILD, "Note-edit budget runner tests", *train.BUDGETS))
            failures, hold, pending = train.check_status(self.repo, ACTIVE, scope="batch")
            self.assertEqual((failures, pending), ("", False))
            self.assertIn("unproven Linux budgets", hold)
        job["steps"][0]["name"] = "Optimized 8-second export budget"
        for conclusion in ("cancelled", "timed_out"):
            job["conclusion"] = conclusion
            self.assertEqual(train.linux_budget_status(job), "unproven")

    def test_batch_skip_never_excuses_missing_or_unsuccessful_peers(self):
        for name in ("changes", REQUIRED[1], "ui", "e2e"):
            for state in (None, "cancelled", "skipped", "in_progress"):
                self.setUp()
                self.mac_skip(train.PILOT_REQUIRED)
                if state:
                    self.repo.states[ACTIVE][name] = state, E2E_RUN
                else:
                    del self.repo.states[ACTIVE][name]
                self.git.description = train.Batch(BASE, [(10, sha(10)), (20, sha(20))], [], True).message()
                self.run_tick((10, 20))
                self.assertFalse(self.repo.merged or self.git.writes or self.repo.rejected)

    def test_failed_peer_with_mac_skipped_bisects_or_rejects_and_names_main_failure(self):
        for policy in (REQUIRED, train.PILOT_REQUIRED):
            for peer in policy[1:]:
                self.setUp()
                self.mac_skip(policy)
                self.repo.states[ACTIVE][peer] = "failure", E2E_RUN
                self.repo.states[BASE] = self.repo.states[ACTIVE]
                output = self.run_tick((10, 20))
                self.assertIn(f"main is red ({peer} (failure))", output)
                self.assertFalse(self.git.writes or self.repo.rejected)
                self.repo.states[BASE] = GREEN
                self.assertIn(f"Bisecting batch {ACTIVE}: {peer} (failure)", self.run_tick((10, 20)))
                self.written([10], [20], expected=ACTIVE)
                self.git.batch([10])
                self.run_tick((10,))
                self.assertIn(f"{peer} (failure)", self.repo.rejected[0][2])
                self.assertFalse(self.repo.merged)

    def test_mac_required_at_build_survives_parsing_and_keeps_refresh_membership(self):
        self.git.mac_decision = Mock(return_value="run-mac (selector unavailable)")
        self.run_tick((10, 20))
        [(head, _)] = self.git.writes
        _, _, message = self.git.commits[head]
        self.assertIn("\n\nTrain-Mac: required\n\nTrain-Base:", message)
        batch = train.Batch.parse(message)
        self.assertTrue(batch.mac_required)
        self.assertEqual(batch.message(), message)
        self.assertEqual(message.split("\n\n")[-1], train.Batch(BASE, batch.members, []).message().split("\n\n")[-1])
        with self.assertRaisesRegex(RuntimeError, "trailers"):
            train.Batch.parse(message.replace("required", "skip"))

    def test_mac_disagreement_reports_the_selector_reason_before_squashing(self):
        self.mac_skip(REQUIRED)
        self.git.description = train.Batch(BASE, [(10, sha(10)), (20, sha(20))], [], True).message()
        self.git.mac_decision.side_effect = ["run-mac (selector unavailable)", "skip-mac", 'run-mac "engine/unix.rs"']
        output = self.run_tick((10, 20))
        self.assertIn(f"Held batch {ACTIVE}: unproven Mac skip: run-mac (selector unavailable).", output)
        self.assertNotIn("re-run", output)
        with self.assertRaisesRegex(RuntimeError, "unproven Mac skip: run-mac .*engine/unix.rs"):
            self.run_tick((10, 20))
        self.assertFalse(self.repo.merged or self.git.writes or self.repo.rejected)

    def test_failed_mac_backstop_protects_innocent_members_from_bisection(self):
        self.git.batch([10, 20])
        self.repo.states[ACTIVE] = {**GREEN, REQUIRED[0]: ("failure", "")}
        self.repo.states[BASE] = {**GREEN, REQUIRED[0]: ("cancelled", "")}
        self.repo.full_mac_failure = Mock(return_value="main is red (full Mac verification failed)")
        output = self.run_tick((10, 20))
        self.assertIn("main is red (full Mac verification failed)", output)
        self.assertIn("dispatch ci-mac-full.yml on main.", output)
        self.assertNotIn("main..", output)
        self.assertFalse(self.repo.merged or self.git.writes or self.repo.rejected)

    def test_rebuild_once_preserves_tree_parent_and_suspects_then_holds(self):
        for policy in (REQUIRED, train.PILOT_REQUIRED):
            self.setUp()
            self.mac_skip(policy)
            self.git.batch([10, 20], [30])
            self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
            self.git.mac_decision.return_value = "run-mac (selector unavailable)"
            self.run_tick((10, 20, 30))
            [(new, lease)] = self.git.writes
            tree, parent, message = self.git.commits[new]
            self.assertEqual((lease, tree, parent), (ACTIVE, self.git.tested_tree, sha(490)))
            expected = train.Batch(BASE, [(10, sha(10)), (20, sha(20))], [(30, sha(30))], True)
            self.assertEqual(train.Batch.parse(message), expected)
            self.git.active, self.git.description = new, message
            self.repo.states[new] = self.repo.states[ACTIVE]
            self.assertIn(f"Held batch {new}: unproven Mac skip:", self.run_tick((10, 20, 30)))
            self.assertEqual(len(self.git.writes), 1)
            self.assertFalse(self.repo.rejected or self.repo.merged)

    def test_disputed_skip_cannot_rebuild_an_unverified_or_moved_batch(self):
        for changed in ("chain", "base", "batch"):
            self.setUp()
            self.mac_skip(REQUIRED)
            self.git.mac_decision.return_value = "run-mac"
            self.git.validated = changed != "chain"
            refs = {"chain": (BASE, ACTIVE), "base": (sha(42), ACTIVE), "batch": (BASE, sha(42))}
            self.git.refs = Mock(side_effect=[(BASE, ACTIVE), refs[changed]])
            with self.assertRaises(RuntimeError):
                self.run_tick((10, 20))
            self.assertFalse(self.git.writes or self.repo.merged or self.repo.rejected)

    def test_rebuild_waits_for_all_push_runs_on_the_current_batch(self):
        from merge_train_agent import ordinary_batch_hold

        self.mac_skip(REQUIRED)
        self.git.mac_decision.return_value = "run-mac"
        self.repo.batch_runs_complete = Mock(return_value=False)
        output = self.run_tick((10, 20))
        self.repo.batch_runs_complete.assert_called_once_with(ACTIVE)
        self.assertFalse(self.git.writes or self.repo.merged or self.repo.rejected)
        tips = {"main": BASE, "batch": ACTIVE}
        self.assertIn("waiting for this batch's push runs to finish", ordinary_batch_hold(
            {"before": tips, "after": tips, "status": "completed", "stdout": output.splitlines()}))
        self.repo.batch_runs_complete.return_value = True
        self.run_tick((10, 20))
        self.assertEqual(len(self.git.writes), 1)

    def test_mac_pr_failure_cannot_reject_on_an_unverified_main_tip(self):
        for state in (None, "skipped", "cancelled", "success"):
            self.setUp()
            self.mac_skip(REQUIRED)
            self.git.active = ""
            self.repo.states[sha(10)] = {**GREEN, REQUIRED[0]: ("failure", "")}
            checks = {**GREEN, "changes": ("success", E2E_RUN)}
            if state is None:
                del checks[REQUIRED[0]]
            else:
                checks[REQUIRED[0]] = state, E2E_RUN
            self.repo.states[BASE] = checks
            self.repo.full_mac_failure = Mock(return_value="Mac state of main unverified")
            output = self.run_tick((10,))
            if state == "success":
                self.repo.full_mac_failure.assert_not_called()
                self.assertEqual(len(self.repo.rejected), 1)
            else:
                self.assertIn("Mac state of main unverified; dispatch ci-mac-full.yml on main.", output)
                self.assertFalse(self.repo.rejected or self.repo.merged)
                self.repo.full_mac_failure.return_value = None
                self.run_tick((10,))
                self.assertEqual(len(self.repo.rejected), 1)

    def test_non_mac_failures_ignore_old_canary_for_batch_and_pr(self):
        for name in (REQUIRED[1], "ui"):
            self.setUp()
            self.repo.states[BASE] = {**GREEN, REQUIRED[0]: ("skipped", "")}
            self.repo.full_mac_failure = Mock(return_value="old failure")
            self.git.batch([10, 20])
            self.repo.states[ACTIVE] = {**GREEN, name: ("failure", "")}
            self.assertIn("Bisecting batch", self.run_tick((10, 20)))
            self.repo.states[sha(10)] = self.repo.states[ACTIVE]
            self.run_tick((10, 20))
            self.assertEqual(self.repo.rejected[0][:2], (10, sha(10)))
            self.repo.full_mac_failure.assert_not_called()

    def test_batch_skip_proof_can_be_withdrawn_on_a_405_retry(self):
        for policy in (REQUIRED, train.PILOT_REQUIRED):
            self.setUp()
            self.mac_skip(policy)
            self.repo.confirm_mac_skip.side_effect = [True, True, False]
            self.repo.merge = Mock(side_effect=subprocess.CalledProcessError(
                1, "gh", stderr="Base branch was modified (HTTP 405)"))
            with patch("time.sleep"), self.assertRaisesRegex(RuntimeError, "Held batch"):
                self.run_tick((10, 20))
            self.repo.merge.assert_called_once_with(10, sha(10))
            self.assertFalse(self.git.writes)

    def test_linux_proof_is_rechecked_before_each_squash(self):
        self.git.batch([10, 20])
        good = self.repo.batch_jobs(ACTIVE, GREEN)
        self.repo.batch_jobs = Mock(side_effect=[good, good, {}])
        with self.assertRaisesRegex(RuntimeError, "unproven Linux budgets"):
            self.run_tick((10, 20))
        self.assertEqual(self.repo.merged, [(10, sha(10))])

    def test_prefix_recovery_rechecks_skip_against_original_base_with_trusted_main(self):
        for policy in (REQUIRED, train.PILOT_REQUIRED):
            self.setUp()
            self.mac_skip(policy)
            landed = self.repo.merge(10, sha(10))
            self.git.history[BASE, landed] = [landed]
            self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
            self.git.mac_decision.return_value = "run-mac"
            output = self.run_tick((10, 20))
            self.assertIn(f"Held batch {ACTIVE}: unproven Mac skip: run-mac.", output)
            self.assertNotIn("re-run", output)
            self.git.mac_decision.assert_called_once_with(ACTIVE, BASE, budgets=False)
            self.assertEqual(self.git.trusted_main, landed)
            self.assertFalse(self.git.writes)
            self.git.mac_decision.return_value = "skip-mac"
            self.assertIn("Recovered landed prefix", self.run_tick((10, 20)))

    def test_main_mac_skip_neither_proves_health_nor_blocks_an_exact_full_pass(self):
        self.mac_skip(REQUIRED)
        self.repo.states[BASE] = self.repo.states[ACTIVE]
        self.repo.confirm_mac_skip.return_value = False
        self.git.mac_decision.return_value = "run-mac"
        self.repo.full_mac_failure = Mock(side_effect=["Mac state of main unverified", None])
        self.assertEqual(train.check_status(self.repo, BASE, scope="main"), ("", "", False))
        self.assertIn("Mac state of main unverified", train.main_check_hold(self.repo, self.git, BASE, REQUIRED[0]))
        self.assertIsNone(train.main_check_hold(self.repo, self.git, BASE, REQUIRED[0]))
        self.repo.confirm_mac_skip.assert_not_called()
        self.git.mac_decision.assert_not_called()

    def test_any_skipped_required_batch_check_holds_even_with_successful_selector(self):
        for name in REQUIRED:
            with self.subTest(name=name):
                self.setUp()
                self.git.batch([10, 20])
                self.git.description = train.Batch(BASE, [(10, sha(10)), (20, sha(20))], [], True).message()
                self.repo.states[ACTIVE] = {**GREEN, name: ("skipped", "https://run/batch"),
                                            "changes": ("success", "")}
                reason = "unproven Mac skip" if name == REQUIRED[0] else "re-run https://run/batch"
                self.assertIn(reason, self.run_tick((10, 20)))
                self.assertFalse(self.repo.merged or self.repo.rejected or self.git.writes)

    def test_cancelled_batch_gives_run_url_without_bisection(self):
        self.git.batch([10, 20])
        self.repo.states[ACTIVE] = {"ui": ("cancelled", "https://run/123")}
        self.assertIn("https://run/123", self.run_tick())
        self.assertFalse(self.repo.merged or self.repo.rejected or self.git.writes)

    def test_failed_batch_bisects_first_rounded_half_before_old_suspects(self):
        self.git.batch([10, 20, 30], [40, 50])
        self.repo.states[ACTIVE] = {**GREEN, "ui": ("failure", ""),
                                    REQUIRED[0]: ("cancelled", "https://run/123")}
        self.run_tick()
        self.written([10, 20], [30, 40, 50], expected=ACTIVE)
        self.assertFalse(self.repo.merged or self.repo.rejected)

    def test_unattended_failure_stops_before_bisection_or_rejection(self):
        for members in ([10, 20], [10]):
            with self.subTest(members=members):
                self.setUp()
                self.git.batch(members)
                self.repo.states[ACTIVE] = {
                    **GREEN, "ui": ("failure", ""), REQUIRED[0]: ("in_progress", ""),
                }
                with self.assertRaisesRegex(
                    RuntimeError, "failed required checks.*ui.*make merge-train ORDER=.*make merge-train-agent-resume"
                    ".*make merge-train-order.*make merge-train-agent-resume",
                ):
                    self.run_tick(agent_deadline=float("inf"))
                self.assertFalse(self.git.writes)
                self.assertFalse(self.repo.rejected)
                self.assertFalse(self.repo.merged)

    def test_failed_singleton_is_rejected_and_suspects_revalidated(self):
        self.git.batch([10], [20, 30, 40])
        self.repo.prs[20]["draft"] = True
        self.repo.states[ACTIVE] = {**GREEN, "ui": ("failure", "")}
        self.assertIn("#20", self.run_tick())
        [(number, head, reason)] = self.repo.rejected
        self.assertEqual((number, head), (10, sha(10)))
        self.assertIn(ACTIVE, reason)
        self.assertIn("ui (failure)", reason)
        self.written([30], [40], expected=ACTIVE)

    def test_green_batch_squashes_in_order_and_builds_half_the_suspects(self):
        self.git.batch([20, 10], [30, 40, 50])
        output = self.run_tick()
        self.assertEqual(self.repo.merged, [(20, sha(20)), (10, sha(10))])
        self.assertIn(f"Tested batch {ACTIVE}", output.splitlines())
        self.assertIn(f"Merged #20 at {sha(320)}", output)
        self.assertIn(f"Merged #10 at {sha(310)}", output)
        self.written([30, 40], [50], expected=ACTIVE, base=sha(310))

    def test_green_batch_merges_only_after_rechecking_main(self):
        self.git.batch([10])
        snapshots = iter([(BASE, ACTIVE), (sha(101), ACTIVE)])
        read_refs = self.git.refs
        self.git.refs = lambda: next(snapshots, read_refs())
        with self.assertRaisesRegex(RuntimeError, "main moved"):
            self.run_tick()
        self.assertFalse(self.repo.merged or self.git.writes)

    def test_green_batch_rechecks_member_head_after_checks(self):
        self.git.batch([10])
        original = self.repo.checks

        def checks(head):
            if head == ACTIVE:
                self.repo.prs[10]["head"]["sha"] = sha(99)
            return original(head)

        self.repo.checks = checks
        with self.assertRaisesRegex(RuntimeError, "head moved"):
            self.run_tick()
        self.assertFalse(self.repo.merged or self.git.writes)

    def test_unrelated_green_batch_commit_cannot_authorize_merges(self):
        self.git.batch([10])
        self.git.validated = False
        with self.assertRaisesRegex(RuntimeError, "does not match its trailers"):
            self.run_tick()
        self.assertFalse(self.repo.merged or self.git.writes)

    def test_outside_main_advance_stops_before_the_next_squash(self):
        self.git.batch([10, 20])
        snapshots = iter([(BASE, ACTIVE), (BASE, ACTIVE), (sha(101), ACTIVE)])
        read_refs = self.git.refs
        self.git.refs = lambda: next(snapshots, read_refs())
        with self.assertRaisesRegex(RuntimeError, "Merged so far: #10"):
            self.run_tick()
        self.assertEqual(self.repo.merged, [(10, sha(10))])
        self.assertFalse(self.git.writes)

    def test_partial_merge_stops_with_the_committed_prefix(self):
        self.git.batch([20, 10, 30])
        self.repo.merge_error = 10
        with self.assertRaisesRegex(RuntimeError, "Merged so far: #20"):
            self.run_tick()
        self.assertEqual(self.repo.merged, [(20, sha(20))])
        self.assertFalse(self.git.writes)

    def test_train_announces_parseable_squash_attempt_before_merge(self):
        from merge_train_agent import SQUASH_ATTEMPT

        self.git.batch([10, 20])
        merge = self.repo.merge
        before_merges = []

        def inspect_attempt(number, head):
            before_merges.append(self.output.getvalue().splitlines()[-1])
            return merge(number, head)

        self.repo.merge = inspect_attempt
        self.run_tick((10, 20), agent_deadline=time.monotonic() + 60)
        self.assertEqual(self.repo.merged, [(10, sha(10)), (20, sha(20))])
        attempts = [SQUASH_ATTEMPT.fullmatch(line) for line in before_merges]
        self.assertTrue(all(attempts), before_merges)
        self.assertEqual([attempt.groups() for attempt in attempts],
                         [("10", sha(10), BASE), ("20", sha(20), sha(310))])

    def test_agent_deadline_stops_between_squashes_after_reporting_the_prefix(self):
        self.git.batch([10, 20])
        merge = self.repo.merge
        now = 1

        def squash_after_deadline(number, head):
            nonlocal now
            result = merge(number, head)
            self.assertNotIn(f"Merged #{number}", self.output.getvalue())
            now = 3
            return result

        self.repo.merge = squash_after_deadline
        with patch.object(train.time, "monotonic", side_effect=lambda: now):
            with self.assertRaisesRegex(train.TickDeadline, "before squash of #20"):
                self.run_tick(agent_deadline=2)
        self.assertEqual(self.repo.merged, [(10, sha(10))])
        self.assertEqual(self.output.getvalue().count(f"Merged #10 at {sha(310)}"), 1)
        self.assertFalse(self.git.writes)

    def test_agent_deadline_stops_rebuild_after_final_squash(self):
        self.git.batch([10])
        merge = self.repo.merge
        now = 1

        def squash_before_expiry(number, head):
            nonlocal now
            result = merge(number, head)
            now = 3
            return result

        self.repo.merge = squash_before_expiry
        with patch.object(train.time, "monotonic", side_effect=lambda: now):
            with self.assertRaisesRegex(train.TickDeadline, "before rebuilding the batch after landing"):
                self.run_tick((10, 20), agent_deadline=2)
        self.assertEqual(self.repo.merged, [(10, sha(10))])
        self.assertIn(f"Merged #10 at {sha(310)}", self.output.getvalue())
        self.assertFalse(self.git.writes)

    def test_ambiguous_merge_errors_recover_the_landed_squash_and_continue(self):
        for error in (subprocess.TimeoutExpired("gh", 45),
                      subprocess.CalledProcessError(1, "gh", stderr="gh: unavailable (HTTP 503)"),
                      ValueError("invalid JSON response")):
            with self.subTest(error=error):
                self.setUp()
                self.git.batch([10, 20])
                merge = self.repo.merge

                def accepted_then_error(number, head):
                    landed = merge(number, head)
                    if number == 10:
                        self.git.history[BASE, landed] = [landed]
                        raise error
                    return landed

                self.repo.merge = accepted_then_error
                output = self.run_tick((10, 20))
                self.assertIn(f"Merged #10 at {sha(310)}", output)
                self.assertIn(f"Merged #20 at {sha(320)}", output)
                self.assertEqual(self.repo.merged, [(10, sha(10)), (20, sha(20))])

    def test_ambiguous_merge_stops_if_readback_has_a_different_pr_head(self):
        self.git.batch([10, 20])
        merge = self.repo.merge

        def accepted_different_head(number, head):
            landed = merge(number, head)
            self.repo.prs[number]["head"]["sha"] = sha(99)
            self.git.history[BASE, landed] = [landed]
            raise subprocess.TimeoutExpired("gh", 45)

        self.repo.merge = accepted_different_head
        with self.assertRaisesRegex(RuntimeError, "approved head.*Merged so far: #10"):
            self.run_tick((10, 20))
        self.assertEqual(self.repo.merged, [(10, sha(10))])
        self.assertFalse(self.git.writes)

    def test_ambiguous_merge_stops_when_github_squash_has_unexpected_parent(self):
        self.git.batch([10, 20])
        merge = self.repo.merge

        def accepted_on_changed_main(number, head):
            merge(number, head)
            raise subprocess.TimeoutExpired("gh", 45)

        self.repo.merge = accepted_on_changed_main
        with self.assertRaisesRegex(RuntimeError, "unexpected parent.*Merged so far: #10"):
            self.run_tick((10, 20))
        self.assertIn(f"Merged #10 at {sha(310)}", self.output.getvalue())
        self.assertEqual(self.repo.merged, [(10, sha(10))])
        self.assertFalse(self.git.writes)

    def test_base_modified_retries_with_backoff_and_rechecks_refs(self):
        self.git.batch([10])
        merge = self.repo.merge
        attempts = []

        def retryable_merge(number, head):
            attempts.append(number)
            if len(attempts) <= 3:
                raise subprocess.CalledProcessError(
                    1, "gh", stderr="gh: Base branch was modified. (HTTP 405)")
            return merge(number, head)

        self.repo.merge = retryable_merge
        read_refs = self.git.refs
        snapshots = []

        def refs():
            snapshot = read_refs()
            snapshots.append(snapshot)
            return snapshot

        self.git.refs = refs
        with patch("time.sleep") as sleep:
            self.run_tick((10,))
        self.assertEqual(attempts, [10] * 4)
        self.assertEqual(sleep.call_count, 3)
        self.assertEqual(snapshots.count((BASE, ACTIVE)), 5)

    def test_retries_stop_on_ref_move_or_after_three_retries(self):
        for move in (False, True):
            with self.subTest(move=move):
                self.setUp()
                self.git.batch([10])
                attempts = []

                def refuse(number, head):
                    attempts.append(number)
                    if move:
                        self.git.base = sha(101)
                    raise subprocess.CalledProcessError(
                        1, "gh", stderr="gh: Base branch was modified. (HTTP 405)")

                self.repo.merge = refuse
                with patch("time.sleep"), self.assertRaisesRegex(
                        RuntimeError, "main moved" if move else "Base branch was modified"):
                    self.run_tick((10,))
                self.assertEqual(attempts, [10] * (1 if move else 4))
                self.assertFalse(self.repo.merged or self.git.writes)

    def test_other_405_is_reported_once(self):
        self.git.batch([10])
        attempts = []

        def refuse(number, head):
            attempts.append(number)
            raise subprocess.CalledProcessError(1, "gh", stderr="gh: method refused (HTTP 405)")

        self.repo.merge = refuse
        with patch("time.sleep") as sleep, self.assertRaisesRegex(RuntimeError, "method refused"):
            self.run_tick((10,))
        self.assertEqual(attempts, [10])
        sleep.assert_not_called()

    def test_batch_branch_moves_before_or_during_squash(self):
        for during in (False, True):
            with self.subTest(during=during):
                self.setUp()
                self.git.batch([10])
                snapshots = iter([(BASE, ACTIVE), (BASE, ACTIVE if during else sha(201)),
                                  (sha(310), sha(201))])
                self.git.refs = lambda: next(snapshots, (sha(310), sha(201)))
                with self.assertRaisesRegex(RuntimeError, "batch branch moved during" if during
                                            else "batch branch moved before"):
                    self.run_tick((10,))
                self.assertEqual(self.repo.merged, [(10, sha(10))] if during else [])
                self.assertFalse(self.git.writes)

    def test_non_green_batch_with_matching_squash_is_a_bypass(self):
        for states in ({}, {"ui": ("cancelled", "https://run")}, {"ui": ("failure", "")}):
            with self.subTest(states=states), TemporaryDirectory() as tmp:
                self.setUp()
                self.git.batch([10, 20])
                landed = self.repo.merge(10, sha(10))
                self.repo.states[ACTIVE] = states
                self.git.history[BASE, landed] = [landed]
                self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
                self.git.trees[sha(490)] = sha(901)
                latch = Path(tmp) / "mismatch"
                output = self.run_tick((10, 20), mismatch_file=latch)
                self.assertIn("#10 BYPASS", output)
                self.assertNotIn("Recovered landed prefix", output)
                self.assertFalse(latch.exists())
                self.written([20], expected=ACTIVE, base=landed)

    def test_main_advance_after_a_recovered_squash_still_checks_its_tree(self):
        self.git.batch([10, 20])
        first = self.repo.merge(10, sha(10))
        outside = sha(499)
        self.git.refs = lambda: (outside, ACTIVE)
        self.git.history[BASE, outside] = [first, outside]
        self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
        self.git.trees[outside] = self.git.trees[sha(490)] = sha(901)
        self.git.trees[first] = sha(902)
        with TemporaryDirectory() as tmp:
            latch = Path(tmp) / "mismatch"
            with self.assertRaisesRegex(RuntimeError, "tested tree"):
                self.run_tick((10, 20), mismatch_file=latch)
            self.assertEqual(latch.read_text().strip(), ACTIVE)
            self.assertFalse(self.git.writes)

    def test_main_advance_retests_after_verified_prefix_and_reports_outside_member(self):
        self.git.batch([10, 20, 30])
        first = self.repo.merge(10, sha(10))
        second = self.repo.merge(20, sha(20))
        outside = sha(499)
        self.git.refs = lambda: (second, ACTIVE)
        self.git.history[BASE, second] = [first, outside, second]
        self.git.history[BASE, ACTIVE] = [sha(490), sha(491), ACTIVE]
        self.git.trees[first] = self.git.trees[sha(490)] = sha(901)
        self.git.trees[second] = sha(902)
        output = self.run_tick((10, 20, 30))
        self.assertIn(f"Merged #10 at {first}", output)
        self.assertIn("main moved", output)
        self.assertIn("#20 BYPASS", output)
        self.assertNotIn("#10 BYPASS", output)
        self.written([30], expected=ACTIVE, base=second)

    def test_foreign_commit_cannot_recover_a_reported_member_squash(self):
        self.git.batch([10, 20])
        self.repo.merge(10, sha(10))
        outside = sha(499)
        self.git.refs = lambda: (outside, ACTIVE)
        self.git.history[BASE, outside] = [outside]
        self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
        self.git.trees[sha(490)] = self.git.landed_tree
        output = self.run_tick((10, 20))
        self.assertIn("#10 BYPASS", output)
        self.assertNotIn("Recovered landed prefix", output)
        self.written([20], expected=ACTIVE, base=outside)

    def test_member_squashed_at_a_different_head_is_a_bypass(self):
        self.git.batch([10, 20])
        self.repo.prs[10]["head"]["sha"] = sha(99)
        landed = self.repo.merge(10, sha(99))
        self.git.history[BASE, landed] = [landed]
        self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
        self.git.trees[sha(490)] = self.git.landed_tree
        output = self.run_tick((10, 20))
        self.assertIn("#10 BYPASS", output)
        self.assertNotIn("Recovered landed prefix", output)
        self.written([20], expected=ACTIVE, base=landed)

    def test_recovery_rejects_a_tested_chain_shorter_than_its_trailers(self):
        self.git.batch([10, 20])
        landed = self.repo.merge(10, sha(10))
        self.git.history[BASE, landed] = [landed]
        self.git.history[BASE, ACTIVE] = [ACTIVE]
        with self.assertRaisesRegex(RuntimeError, "trailers"):
            self.run_tick((10, 20))
        self.assertFalse(self.git.writes)

    def test_next_tick_recovers_own_squash_prefix_and_retests_the_suffix(self):
        self.git.batch([10, 20], [30])
        landed = self.repo.merge(10, sha(10))
        self.git.history[BASE, landed] = [landed]
        self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
        self.git.trees[sha(490)] = self.git.landed_tree
        output = self.run_tick((10, 20, 30))
        self.assertIn(f"Tested batch {ACTIVE}", output.splitlines())
        self.assertIn(f"Merged #10 at {landed}", output)
        self.assertIn("prefix", output)
        self.assertNotIn("BYPASS", output)
        self.written([20], [30], expected=ACTIVE, base=landed)

    def test_visible_prefix_is_verified_while_a_reported_squash_propagates(self):
        self.git.batch([10, 20])
        first = self.repo.merge(10, sha(10))
        second = self.repo.merge(20, sha(20))
        visible_main = first
        self.git.refs = lambda: (visible_main, ACTIVE)
        self.git.history[BASE, first] = [first]
        self.git.history[BASE, second] = [first, second]
        self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
        self.git.trees[sha(490)] = self.git.landed_tree

        output = self.run_tick((10, 20))
        self.assertIn(f"Merged #10 at {first}", output)
        self.assertIn("prefix", output)
        self.assertNotIn("BYPASS", output)
        self.assertFalse(self.git.writes)

        visible_main = second
        self.assertIn(f"Merged #20 at {second}", self.run_tick((10, 20)))
        self.assertEqual(self.git.writes, [("", ACTIVE)])

    def test_later_tick_latches_mismatched_squash_prefix(self):
        self.git.batch([10, 20])
        landed = self.repo.merge(10, sha(10))
        self.git.history[BASE, landed] = [landed]
        self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
        self.git.trees[sha(490)] = sha(901)
        with TemporaryDirectory() as tmp:
            latch = Path(tmp) / "mismatch"
            for ack in (None, sha(201)):
                with self.assertRaisesRegex(RuntimeError, "mismatch|tested tree"):
                    self.run_tick((10, 20), mismatch_file=latch, ack_mismatch=ack)
                self.assertEqual(latch.read_text().strip(), ACTIVE)
                self.assertFalse(self.git.writes)
            self.assertIn("Acknowledged", self.run_tick((10, 20), mismatch_file=latch,
                                                        ack_mismatch=ACTIVE))
            self.assertFalse(latch.exists())
            self.written([20], expected=ACTIVE, base=landed)

    def test_acknowledgement_for_an_unrelated_batch_stops_before_writes(self):
        self.git.batch([10])
        unrelated = sha(201)
        with self.assertRaisesRegex(RuntimeError, "must name the blocked or active batch SHA"):
            self.run_tick((10, 20), ack_mismatch=unrelated)
        self.assertFalse(self.git.writes or self.repo.merged)

    def test_acknowledgement_targets_the_latched_batch_not_the_current_batch(self):
        self.git.batch([10, 20])
        landed = self.repo.merge(10, sha(10))
        self.git.history[BASE, landed] = [landed]
        self.git.history[BASE, ACTIVE] = [sha(490), ACTIVE]
        self.git.trees[sha(490)] = sha(901)
        older_batch = sha(201)
        with TemporaryDirectory() as tmp:
            latch = Path(tmp) / "mismatch"
            latch.write_text(f"{older_batch}\n")
            with self.assertRaisesRegex(RuntimeError, older_batch):
                self.run_tick((10, 20), mismatch_file=latch, ack_mismatch=ACTIVE)
            self.assertEqual(latch.read_text().strip(), older_batch)
            with self.assertRaisesRegex(RuntimeError, "tested tree"):
                self.run_tick((10, 20), mismatch_file=latch, ack_mismatch=older_batch)
            self.assertEqual(latch.read_text().strip(), ACTIVE)
            self.assertFalse(self.git.writes)

    def test_malformed_merge_response_reports_the_committed_prefix(self):
        self.git.batch([20, 10])
        self.repo.merge_error = 10
        self.repo.merge_exception = ValueError("invalid JSON response")
        with self.assertRaisesRegex(RuntimeError, "Merged so far: #20"):
            self.run_tick()
        self.assertEqual(self.repo.merged, [(20, sha(20))])
        self.assertFalse(self.git.writes)

    def test_post_squash_stop_confirms_landed_members_with_github(self):
        self.git.batch([10])
        reads_after_tree_check = []
        pull = self.repo.pull
        tree = self.git.tree

        def record_verification(head):
            self.repo.pull = lambda number: (reads_after_tree_check.append(number), pull(number))[1]
            return tree(head)

        self.git.tree = record_verification
        self.git.landed_tree = sha(901)
        with self.assertRaisesRegex(RuntimeError, "Merged so far: #10"):
            self.run_tick((10,))
        self.assertEqual(reads_after_tree_check, [10])

    def test_tree_mismatch_stops_the_tick(self):
        self.git.batch([10])
        self.git.landed_tree = sha(901)
        with TemporaryDirectory() as tmp:
            latch = Path(tmp) / "mismatch"
            with self.assertRaisesRegex(RuntimeError, f"main tree {sha(901)} != tested tree {sha(900)}"):
                self.run_tick(mismatch_file=latch)
            self.assertIn(f"Merged #10 at {sha(310)}", self.output.getvalue())
            self.assertEqual(latch.read_text().strip(), ACTIVE)
            self.git.active = ""
            with self.assertRaisesRegex(RuntimeError, "mismatch"):
                self.run_tick(mismatch_file=latch)
        self.assertFalse(self.git.writes)

    def test_green_batch_deletes_the_branch_when_queue_is_empty(self):
        self.git.batch([10])
        self.run_tick((10,))
        self.assertEqual(self.git.writes, [("", ACTIVE)])

    def test_order_rejects_bad_entries_duplicate_prs_and_nonpositive_limit(self):
        self.assertEqual(train.parse_order([f"20={sha(20)}", f"10={sha(10)}"]),
                         {20: sha(20), 10: sha(10)})
        for entries in (["20"], ["20=123"], [f"0={sha(20)}"],
                        [f"20={sha(10)}", f"20={sha(20)}"]):
            with self.subTest(entries=entries), self.assertRaises(ValueError):
                train.parse_order(entries)
        with self.assertRaises(RuntimeError):
            self.run_tick(limit=0)
        self.assertFalse(self.git.writes)


class CliTests(unittest.TestCase):
    def run_cli(self, *, unattended=True):
        with (TemporaryDirectory() as tmp,
              patch.object(sys, "argv", ["merge_train.py", "--order", f"10={sha(10)}"] +
                           (["--agent-deadline", str(time.monotonic() + 60)] if unattended else [])),
              patch.object(train.subprocess, "check_output", return_value=tmp),
              patch.object(train.Path, "home", return_value=Path(tmp)),
              redirect_stdout(io.StringIO()) as stdout, redirect_stderr(io.StringIO()) as stderr):
            code = train.main()
        return code, stdout.getvalue(), stderr.getvalue()

    def test_only_unattended_initial_ref_timeout_has_a_distinct_exit(self):
        for unattended in (True, False):
            with self.subTest(unattended=unattended):
                policy = ["gh", "api", "--method", "GET",
                          "repos/YuriiMurha/grooviq/branches/main/protection/required_status_checks"]
                refs = (["git", "-c", "core.hooksPath=/dev/null"] if unattended else ["git"]) + [
                    "ls-remote", "--refs", "origin", "refs/heads/main", "refs/heads/merge-train/batch",
                ]
                commands = iter((policy, refs))

                def run(command, *, timeout, **kwargs):
                    self.assertEqual(command, next(commands, None))
                    if command == policy:
                        return subprocess.CompletedProcess(command, 0, json.dumps({
                            "strict": False,
                            "checks": [{"context": name, "app_id": ACTIONS_APP} for name in REQUIRED],
                        }))
                    self.assertEqual(timeout, 90)
                    raise subprocess.TimeoutExpired(command, timeout)

                with patch.object(train.subprocess, "run", side_effect=run):
                    code, stdout, stderr = self.run_cli(unattended=unattended)
                self.assertIsNone(next(commands, None))
                self.assertEqual(stdout, "")
                self.assertIn("timed out after 90 seconds", stderr)
                if unattended:
                    self.assertNotEqual(code, 1)
                    self.assertEqual(code, train.INITIAL_REF_TIMEOUT_EXIT)
                else:
                    self.assertEqual(code, 1)

    def test_other_subprocess_failures_keep_the_generic_exit(self):
        refs = ["git", "ls-remote", "--refs", "origin", train.MAIN_REF, train.BATCH_REF]
        for phase in ("policy", "initial non-timeout", "fetch", "later refs", "push", "squash"):
            with self.subTest(phase=phase):
                repo = Repo()
                git = FakeGit(repo)
                if phase in ("later refs", "squash"):
                    git.batch([10])
                marker = ""

                def expire(command, *, timeout, **kwargs):
                    if phase == "push":
                        self.assertEqual(command[1:3], ["push", "origin"])
                    else:
                        self.assertEqual(command[1:4], ["api", "--method", "PUT"])
                    raise subprocess.TimeoutExpired(command, timeout, stderr=b"HTTP 502")

                if phase == "policy":
                    repo.verify_policy = Mock(side_effect=subprocess.TimeoutExpired(["gh", "api"], 45))
                elif phase == "initial non-timeout":
                    git.refs = Mock(side_effect=subprocess.SubprocessError("unknown ref lookup failure"))
                elif phase == "fetch":
                    git.fetch = Mock(side_effect=subprocess.TimeoutExpired(["git", "fetch"], 90))
                elif phase == "later refs":
                    git.refs = Mock(side_effect=[(BASE, ACTIVE), subprocess.TimeoutExpired(refs, 90)])
                    marker = "Stopped at #10"
                elif phase == "push":
                    git.publish = train.Git().publish
                    marker = "Attempting Git push"
                else:
                    repo.merge = GitHub().merge
                    marker = "Attempting GitHub PUT"

                with (patch.object(train, "GitHub", return_value=repo),
                      patch.object(train, "Git", return_value=git),
                      patch.object(train.subprocess, "run", side_effect=expire) as run):
                    code, _, stderr = self.run_cli()
                self.assertEqual(code, 1, stderr)
                if marker:
                    self.assertIn(marker, stderr)
                self.assertEqual(run.call_count, int(phase in ("push", "squash")))
                self.assertEqual(repo.merged, [])
                self.assertEqual(git.writes, [])

    def test_invalid_initial_refs_keep_the_generic_exit(self):
        for output, diagnostic in (
            ("", "origin has no main branch."),
            ("malformed remote ref output\n", "too many values to unpack"),
        ):
            with self.subTest(output=output):
                repo = Repo()
                git = FakeGit(repo)
                git.refs = train.Git(hooks=False).refs
                result = subprocess.CompletedProcess([], 0, stdout=output)
                with (patch.object(train, "GitHub", return_value=repo),
                      patch.object(train, "Git", return_value=git),
                      patch.object(train.subprocess, "run", return_value=result) as run):
                    code, stdout, stderr = self.run_cli()
                self.assertEqual(code, 1, stderr)
                self.assertIn(diagnostic, stderr)
                self.assertEqual(stdout, "")
                run.assert_called_once()
                self.assertEqual(run.call_args.args[0][-5:],
                                 ["ls-remote", "--refs", "origin", train.MAIN_REF, train.BATCH_REF])
                self.assertEqual(repo.merged, [])
                self.assertEqual(git.writes, [])

    def test_current_aggregate_failure_latches_unattended_before_any_squash(self):
        self.exercise_aggregate_failure(unattended=True, holds=True)

    def test_attended_merge_does_not_read_the_aggregate_guard(self):
        self.exercise_aggregate_failure(unattended=False)

    def test_unattended_merge_does_not_wait_for_a_later_aggregate_result(self):
        self.exercise_aggregate_failure(unattended=True, reported_late=True)

    def test_initial_advisory_get_timeout_stops_before_squash_for_retry(self):
        self.exercise_aggregate_failure(unattended=True, unavailable=E2E_CHECKS_PATH,
                                        read_error=subprocess.TimeoutExpired("gh", 45), retry=True)

    def test_other_initial_advisory_read_failure_still_allows_squash(self):
        self.exercise_aggregate_failure(unattended=True, unavailable=E2E_CHECKS_PATH,
                                        read_error=subprocess.CalledProcessError(1, "gh", stderr="HTTP 503"))

    def test_unavailable_confirmation_preserves_failure_evidence_without_squash(self):
        for path in (E2E_WORKFLOW_PATH, E2E_JOBS_PATH):
            for error in (subprocess.CalledProcessError(1, "gh", stderr="HTTP 503"),
                          subprocess.TimeoutExpired("gh", 45), None):
                with self.subTest(path=path, error=type(error).__name__):
                    self.exercise_aggregate_failure(unattended=True, holds=True,
                                                    unavailable=path, read_error=error)

    def test_malformed_confirmation_preserves_failure_evidence_without_squash(self):
        for path, key, record in ((E2E_WORKFLOW_PATH, "workflow_runs", E2E_WORKFLOW),
                                  (E2E_JOBS_PATH, "jobs", E2E_JOB)):
            for response in ({"total_count": "1", key: [record]},
                             {"total_count": 1, key: {}}):
                with self.subTest(path=path, response=response):
                    self.exercise_aggregate_failure(unattended=True, holds=True,
                                                    unavailable=path, read_response=response)

    def test_get_timeout_after_uncertain_squash_reports_unconfirmed_landing(self):
        self.exercise_aggregate_failure(unattended=True, reported_late=True, squash_timeout=True)

    def exercise_aggregate_failure(self, *, unattended, holds=False, reported_late=False,
                                   unavailable=None, read_error=None, read_response=None,
                                   retry=False, squash_timeout=False):
        fixture = Repo()
        git = FakeGit(fixture)
        git.batch([10])
        git.active = E2E_BATCH
        writes, batch_reads, aggregate_reads = [], [], []
        evidence = PrEvidence()
        evidence.add_run(1, "2026-12-28T10:00:00Z")

        def api(path, method, body):
            if method != "GET":
                writes.append((method, path))
                if (method, path) == ("PUT", "pulls/10/merge"):
                    if squash_timeout:
                        raise subprocess.TimeoutExpired("gh", 45)
                    return {"merged": True, "sha": fixture.merge(10, body["sha"])}
                raise AssertionError((method, path))
            if path == "branches/main/protection/required_status_checks":
                return {"strict": False, "checks": [
                    {"context": name, "app_id": ACTIONS_APP} for name in REQUIRED
                ]}
            if path.startswith("issues?"):
                return [[{"number": 10, "pull_request": {}}]]
            if path == "pulls/10":
                if squash_timeout and writes:
                    raise subprocess.TimeoutExpired("gh", 45)
                return fixture.pull(10)
            if path.startswith((f"commits/{sha(10)}/", "actions/workflows/ci.yml/runs?head_sha=")):
                return evidence.api(path, paginate=True)
            if path.startswith("commits/"):
                head = path.split("/")[1]
                checks = [{"name": name, "head_sha": head, "app": {"id": ACTIONS_APP},
                           "status": "completed", "conclusion": "success"} for name in REQUIRED]
                if head == E2E_BATCH:
                    batch_reads.append(path)
                    if unavailable == path and len(batch_reads) == 2:
                        raise read_error
                    if not reported_late or len(batch_reads) > 2:
                        checks.append(E2E_CHECK)
                return [{"check_runs": checks}]
            aggregate_reads.append(path)
            if unavailable == path:
                if read_error is not None:
                    raise read_error
                return read_response
            if path == E2E_WORKFLOW_PATH:
                return {"total_count": 1, "workflow_runs": [E2E_WORKFLOW]}
            if path == E2E_JOBS_PATH:
                return {"total_count": 1, "jobs": [E2E_JOB]}
            raise AssertionError(path)

        def run(command, *, input, timeout, **kwargs):
            self.assertEqual(command[:3], ["gh", "api", "--method"])
            self.assertEqual(timeout, 45)
            path = command[4].removeprefix(f"repos/{train.REPO}/")
            response = api(path, command[3], json.loads(input) if input else None)
            return subprocess.CompletedProcess(command, 0, "" if response is None else json.dumps(response))

        # Keep injected API failures specific to the advisory browser read.
        with (patch.object(train.GitHub, "batch_jobs", side_effect=fixture.batch_jobs),
              patch.object(train, "Git", return_value=git),
              patch.object(train.subprocess, "run", side_effect=run)):
            code, stdout, stderr = self.run_cli(unattended=unattended)

        if retry:
            self.assertEqual(code, 81, stderr)
            self.assertIn("timed out after 45 seconds", stderr)
            self.assertEqual(writes, [])
            self.assertEqual(git.writes, [])
            self.assertEqual(aggregate_reads, [])
        elif holds:
            self.assertEqual(writes, [])
            self.assertEqual(git.writes, [])
            self.assertEqual(code, 1)
            self.assertNotIn("Squash attempt", stdout)
            message = stderr
            for evidence in (E2E_BATCH, E2E_RUN, "aggregate e2e", "archived evidence",
                             "requalify", "infrastructure false alarm", "make merge-train-agent-disable"):
                self.assertIn(evidence, message)
            if unavailable:
                self.assertIn("current-attempt verification unavailable", message)
                self.assertNotIn("HTTP 503", message)
                expected_reads = [E2E_WORKFLOW_PATH, E2E_JOBS_PATH]
                self.assertEqual(aggregate_reads, expected_reads[:expected_reads.index(unavailable) + 1])
        elif squash_timeout:
            self.assertEqual(code, 1, stderr)
            self.assertEqual(writes, [("PUT", "pulls/10/merge")])
            self.assertFalse(git.writes)
            self.assertIn("Attempting GitHub PUT pulls/10/merge", stderr)
            self.assertIn("Stopped at #10", stderr)
            self.assertIn("Merged so far: none confirmed. Unconfirmed: #10.", stderr)
            self.assertIn("Could not verify #10", stdout)
        else:
            self.assertEqual(code, 0, stderr)
            self.assertEqual(writes, [("PUT", "pulls/10/merge")])
            self.assertEqual(aggregate_reads, [])
            self.assertEqual(batch_reads, [E2E_CHECKS_PATH] * (3 if unattended else 2))
            if unavailable:
                self.assertIn(E2E_BATCH, stderr)

    def test_pull_get_timeout_uses_typed_exit_only_unattended(self):
        for unattended in (True, False):
            fixture = Repo()
            git = FakeGit(fixture)
            git.batch([10])
            seen = []

            def run(command, *, timeout, **kwargs):
                self.assertEqual(command[:4], ["gh", "api", "--method", "GET"])
                path = command[4].removeprefix(f"repos/{train.REPO}/")
                seen.append(path)
                if path == "branches/main/protection/required_status_checks":
                    response = {"strict": False, "checks": [
                        {"context": name, "app_id": ACTIONS_APP} for name in REQUIRED
                    ]}
                elif path.startswith("issues?"):
                    response = [[{"number": 10, "pull_request": {}}]]
                else:
                    self.assertEqual(path, "pulls/10")
                    raise subprocess.TimeoutExpired(command, timeout)
                return subprocess.CompletedProcess(command, 0, json.dumps(response))

            with (self.subTest(unattended=unattended), patch.object(train, "Git", return_value=git),
                  patch.object(train.subprocess, "run", side_effect=run)):
                code, stdout, stderr = self.run_cli(unattended=unattended)
                self.assertEqual(code, 81 if unattended else 1, stderr)
                self.assertEqual(seen[-1], "pulls/10")
                self.assertIn("pulls/10", stderr)
                self.assertIn("timed out after 45 seconds", stderr)
                self.assertEqual(stdout, "")
                self.assertEqual(git.writes, [])

    def test_write_transport_timeout_is_generic_but_later_get_keeps_write_evidence(self):
        repo, git = GitHub(), train.Git(hooks=False)
        gh = ["gh", "api", "--method"]
        endpoint = f"repos/{train.REPO}"
        scenarios = (
            ("GitHub PUT", lambda: repo.merge(10, sha(10)),
             [*gh, "PUT", f"{endpoint}/pulls/10/merge", "--input", "-"]),
            ("GitHub POST", lambda: repo.api("issues/10/comments", method="POST", body={"body": "fixture"}),
             [*gh, "POST", f"{endpoint}/issues/10/comments", "--input", "-"]),
            ("GitHub DELETE", lambda: repo.api("issues/10/labels/merge-train", method="DELETE"),
             [*gh, "DELETE", f"{endpoint}/issues/10/labels/merge-train"]),
            ("Git push", lambda: git.publish(ACTIVE, BASE),
             [*git.command, "push", "origin", f"{ACTIVE}:{train.BATCH_REF}",
              f"--force-with-lease={train.BATCH_REF}:{BASE}"]),
        )
        for marker, write, write_command in scenarios:
            for timeout_after_write in (False, True):
                with self.subTest(operation=marker, timeout_after_write=timeout_after_write):
                    commands = [write_command]
                    if timeout_after_write:
                        commands.append([*gh, "GET", f"{endpoint}/pulls/10"])

                    def run(command, *, timeout, **kwargs):
                        self.assertEqual(command, commands.pop(0))
                        self.assertIn(f"Attempting {marker}", sys.stderr.getvalue())
                        if not commands:
                            raise subprocess.TimeoutExpired(command, timeout)
                        return subprocess.CompletedProcess(command, 0, json.dumps({"merged": True, "sha": ACTIVE}))

                    def perform_tick(*args, **kwargs):
                        write()
                        repo.pull(10)

                    with (patch.object(train, "tick", side_effect=perform_tick),
                          patch.object(train.subprocess, "run", side_effect=run)):
                        code, _, stderr = self.run_cli()
                    self.assertEqual(code, 81 if timeout_after_write else 1, stderr)
                    self.assertFalse(commands)
                    self.assertIn("timed out", stderr)

    def test_make_treats_a_busy_lock_as_success_and_keeps_real_stops_fatal(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(["git", "init", "-q"], cwd=root, check=True)
            scripts = root / "scripts"
            scripts.mkdir()
            shutil.copyfile(train.__file__, scripts / "merge_train.py")
            gh = root / "gh"
            gh.write_text("#!/bin/sh\ntouch gh-called\nexit 99\n")
            gh.chmod(0o755)
            env = {**os.environ, "HOME": str(root), "PATH": f"{root}{os.pathsep}{os.environ['PATH']}"}
            makefile = Path(__file__).resolve().parents[1] / "Makefile"
            make = ["make", "-f", str(makefile), "merge-train", "BATCH=4", "ACK_MISMATCH="]

            with (root / ".git" / "merge-train.lock").open("a") as held:
                train.fcntl.flock(held, train.fcntl.LOCK_EX | train.fcntl.LOCK_NB)
                busy = subprocess.run([*make, f"ORDER=10={sha(10)}"], cwd=root, env=env,
                                      capture_output=True, text=True)
                stopped = subprocess.run([*make, "ORDER="], cwd=root, env=env,
                                         capture_output=True, text=True)

            self.assertIn("another tick holds the lock", busy.stdout)
            self.assertEqual(busy.returncode, 0, busy.stderr)
            self.assertEqual(stopped.returncode, 2)
            self.assertIn("ORDER requires", stopped.stderr)
            self.assertFalse((root / "gh-called").exists())

    def test_manual_train_refuses_registered_agent_order_before_creating_clients(self):
        with TemporaryDirectory() as tmp:
            home = Path(tmp)
            plist = home / "Library/LaunchAgents/io.github.yuriimurha.grooviq.merge-train.plist"
            plist.parent.mkdir(parents=True)
            plist.touch()
            disabled = home / "Library/Application Support/Grooviq Ops/merge-train/disabled"
            disabled.parent.mkdir(parents=True)
            with (patch.object(train.Path, "home", return_value=home),
                  patch.object(sys, "argv", ["merge_train.py", "--order", f"10={sha(10)}"]),
                  patch.object(train.subprocess, "check_output", return_value=tmp),
                  patch.object(train, "tick") as tick,
                  redirect_stderr(io.StringIO()) as stderr):
                self.assertEqual(train.main(), 1)
                self.assertIn("make merge-train-order", stderr.getvalue())
                self.assertIn("make merge-train-agent-disable", stderr.getvalue())
                self.assertIn("make merge-train ORDER=", stderr.getvalue())
                self.assertRegex(
                    stderr.getvalue(),
                    "make merge-train ORDER=.*make merge-train-order ORDER=.*heads still approved"
                    ".*make merge-train-agent-enable.*make merge-train-agent-resume",
                )
                tick.assert_not_called()
                disabled.touch()
                self.assertEqual(train.main(), 0)
                tick.assert_called_once()

    def test_unattended_cli_holds_failed_pr_and_disables_all_git_hooks(self):
        with TemporaryDirectory() as tmp:
            fixture = Repo()
            pr = fixture.prs[10]
            git_calls, api_calls = [], []
            evidence = PrEvidence()
            run = evidence.add_run(1, "2026-12-28T10:00:00Z")
            run["conclusion"] = "failure"
            for row in evidence.checks:
                if row["name"] == "ui":
                    row["conclusion"] = "failure"

            def git(argv, **kwargs):
                git_calls.append(argv)
                if "--git-common-dir" in argv:
                    stdout = tmp
                elif "ls-remote" in argv:
                    stdout = f"{BASE} {train.MAIN_REF}\n"
                elif "fetch" in argv:
                    stdout = ""
                else:
                    raise AssertionError(argv)
                return subprocess.CompletedProcess(argv, 0, stdout, "")

            def api(_self, path, *, method="GET", **kwargs):
                api_calls.append(method)
                if method != "GET":
                    return None
                if path == "branches/main/protection/required_status_checks":
                    return {"strict": False, "checks": [
                        {"context": name, "app_id": ACTIONS_APP} for name in REQUIRED
                    ]}
                if path.startswith("actions/workflows/ci-mac-full.yml/runs?"):
                    return {"workflow_runs": []}
                if path.startswith("issues?"):
                    return [[{"number": 10, "pull_request": {}}]]
                if path == "pulls/10":
                    return pr if "DELETE" not in api_calls else {**pr, "labels": []}
                if path.startswith((f"commits/{sha(10)}/", "actions/workflows/ci.yml/runs?head_sha=")):
                    return evidence.api(path, **kwargs)
                if path.startswith("commits/"):
                    head = path.split("/")[1]
                    return [{"check_runs": [
                        {"name": name, "head_sha": head, "app": {"id": ACTIONS_APP},
                         "status": "completed", "conclusion": "failure"
                         if name == "ui" and head == sha(10) else "success"}
                        for name in REQUIRED
                    ]}]
                raise AssertionError(path)

            argv = ["merge_train.py", "--order", f"10={sha(10)}",
                    "--agent-deadline", str(time.monotonic() + 60)]
            with (patch.object(sys, "argv", argv), patch.object(train.subprocess, "run", side_effect=git),
                  patch.object(train.GitHub, "api", api),
                  redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()) as stderr):
                code = train.main()
            self.assertIn("Held #10", stderr.getvalue())
            self.assertIn("make merge-train ORDER=", stderr.getvalue())
            self.assertRegex(stderr.getvalue(), "make merge-train-order.*make merge-train-agent-resume")
            self.assertEqual(code, 1)
            self.assertTrue(api_calls)
            self.assertEqual(set(api_calls), {"GET"})
            self.assertGreaterEqual(len(git_calls), 3)
            for argv in git_calls:
                self.assertEqual(argv[:3], ["git", "-c", "core.hooksPath=/dev/null"])

    def test_only_the_supervised_child_can_use_the_local_mac_budget(self):
        with TemporaryDirectory() as tmp, patch.object(Path, "home", return_value=Path(tmp)), \
                patch.object(train.subprocess, "check_output", return_value=tmp):
            for args, armed in (([], False), (["--mac-rebuild-order", sha(11)], False),
                                (["--agent-deadline", "999999999"], False),
                                (["--agent-deadline", "999999999", "--mac-rebuild-order", sha(11)], True)):
                argv = ["train", "--order", f"10={sha(10)}", *args]
                with patch.object(sys, "argv", argv), patch.object(train, "tick") as tick:
                    self.assertEqual(train.main(), 0)
                    budget = tick.call_args.args[0].mac_rebuilds
                    self.assertEqual(bool(budget), armed)
                    if armed:
                        self.assertEqual(budget.deadline, 999999999)
                        self.assertEqual(budget.path, Path(tmp) / "Library/Application Support/Grooviq Ops/merge-train/mac-rebuild.json")

    def test_busy_flock_returns_tempfail_before_creating_clients(self):
        with TemporaryDirectory() as tmp:
            with (Path(tmp) / "merge-train.lock").open("a") as held:
                train.fcntl.flock(held, train.fcntl.LOCK_EX | train.fcntl.LOCK_NB)
                with (patch.object(sys, "argv", ["merge_train.py", "--order", f"10={sha(10)}"]),
                      patch.object(train.subprocess, "check_output", return_value=tmp) as discover,
                      patch.object(train.subprocess, "run") as command,
                      patch.object(train, "GitHub") as github,
                      patch.object(train, "Git") as git,
                      redirect_stdout(io.StringIO()) as stdout,
                      redirect_stderr(io.StringIO()) as stderr):
                    self.assertEqual(train.main(), 75)
                discover.assert_called_once_with(
                    ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], text=True,
                )
                command.assert_not_called()
                github.assert_not_called()
                git.assert_not_called()
                self.assertEqual(stdout.getvalue(), "Merge train busy: another tick holds the lock.\n")
                self.assertEqual(stderr.getvalue(), "")

    def test_blocking_io_error_after_acquiring_lock_is_a_failure(self):
        with (TemporaryDirectory() as tmp,
              patch.object(sys, "argv", ["merge_train.py", "--order", f"10={sha(10)}"]),
              patch.object(train.subprocess, "check_output", return_value=tmp),
              patch.object(train.Path, "home", return_value=Path(tmp)),
              patch.object(train, "tick", side_effect=BlockingIOError("tick failed")),
              redirect_stderr(io.StringIO()) as stderr):
            self.assertEqual(train.main(), 1)
        self.assertIn("Merge train stopped: tick failed", stderr.getvalue())

    def test_invalid_cli_arguments_exit_one(self):
        script = Path(__file__).with_name("merge_train.py")
        result = subprocess.run([sys.executable, "-B", str(script), "--batch", "many"],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertIn("--batch", result.stderr)


    def test_empty_order_exits_before_reading_a_checkout(self):
        with (patch.object(sys, "argv", ["merge_train.py"]),
              patch.object(train.subprocess, "check_output") as git,
              redirect_stderr(io.StringIO()) as stderr):
            self.assertEqual(train.main(), 1)
        git.assert_not_called()
        self.assertIn("ORDER", stderr.getvalue())


class PrEvidence:
    def __init__(self):
        self.runs, self.checks = [], []

    def add_run(self, rid, created, result="success", attempt=1):
        repo = {"id": 1459356589}
        head = {"sha": sha(10), "ref": "topic", "repo": repo}
        pr = {"number": 10, "head": head, "base": {"ref": "main", "repo": repo}}
        run = dict(id=rid, check_suite_id=rid+100, created_at=created, run_started_at=created,
                   run_attempt=attempt, status="completed", conclusion=result, event="pull_request",
                   head_sha=sha(10), head_branch="topic", repository=repo, head_repository=repo, pull_requests=[pr])
        self.runs.append(run)
        for i, name in enumerate((*train.PILOT_REQUIRED, "changes")):
            job = 100*rid+i
            self.checks.append(dict(id=job, name=name, head_sha=sha(10), check_suite={"id": rid+100},
                                    app={"id": ACTIONS_APP}, status="completed",
                                    conclusion=result if i == 0 else "success",
                                    details_url=f"{train.ACTIONS_RUN_URL}{rid}/job/{job}"))
        return run

    def api(self, path, *, paginate=False):
        assert paginate
        if path == f"actions/workflows/ci.yml/runs?head_sha={sha(10)}&per_page=100":
            return ([{"total_count": len(self.runs), "workflow_runs": [deepcopy(run)]} for run in self.runs]
                    or [{"total_count": 0, "workflow_runs": []}])
        if path == f"commits/{sha(10)}/check-runs?filter=latest&per_page=100":
            return [{"total_count": len(self.checks), "check_runs": deepcopy(self.checks)}]
        raise AssertionError(path)


class PrRunTests(unittest.TestCase):
    def setUp(self):
        self.data = PrEvidence()
        self.repo = GitHub()
        self.repo.required = train.PILOT_REQUIRED
        self.repo.api = self.data.api
        self.latest = self.data.add_run(1, "2026-12-28T10:01:00Z")
        self.old = self.data.add_run(2, "2026-12-28T10:00:00Z", "cancelled", attempt=2)

    def evidence(self):
        return self.repo.pr_checks(10, sha(10))

    def test_newest_original_event_wins_even_after_a_later_retry_of_the_old_run(self):
        self.old["run_started_at"] = "2026-12-28T10:02:00Z"
        self.latest["run_attempt"] = 2
        checks = self.evidence()
        self.assertEqual(set(checks), {*train.PILOT_REQUIRED, "changes"})
        self.assertEqual(set(checks.values()), {("success", train.ACTIONS_RUN_URL+"1")})

    def test_green_then_cancelled_or_running_never_falls_back_to_green(self):
        self.old["conclusion"] = "success"
        self.data.checks[5]["conclusion"] = "success"
        self.latest["conclusion"] = "cancelled"
        self.assertEqual(set(self.evidence().values()), {("cancelled", train.ACTIONS_RUN_URL+"1")})
        self.latest.update(status="queued", conclusion=None)
        self.assertEqual(self.evidence(), {})

    def test_cancelled_latest_means_one_rerun_link_even_with_a_failed_aggregate(self):
        self.latest["conclusion"] = "cancelled"
        self.data.checks[3]["conclusion"] = "failure"
        self.repo.pull = Repo().pull
        with redirect_stdout(io.StringIO()) as out:
            self.assertFalse(train.eligible(self.repo, None, (10, sha(10)), {10: sha(10)}, BASE))
        self.assertEqual(out.getvalue(), f"Held #10: re-run {train.ACTIONS_RUN_URL}1.\n")

    def test_missing_and_unfinished_runs_wait(self):
        self.latest.update(status="in_progress", conclusion=None)
        self.assertEqual(self.evidence(), {})
        self.data.runs.clear()
        self.assertEqual(self.evidence(), {})

    def test_stable_refusals_name_the_problem(self):
        for reason, change in (
            ("same second", lambda: self.latest.update(created_at=self.old["created_at"])),
            ("another event", lambda: self.latest.update(event="workflow_dispatch")),
            ("another event", lambda: self.old.update(head_sha=BASE)),
            ("this PR alone", lambda: self.old["pull_requests"][0].update(number=11)),
            ("this PR alone", lambda: self.latest.update(pull_requests=[])),
            ("different repository", lambda: self.latest.update(head_repository={"id": 5})),
            ("duplicate CI suite", lambda: self.latest.update(check_suite_id=102)),
            ("another workflow", lambda: self.data.checks[0].update(check_suite={"id": 77})),
            ("another workflow", lambda: self.data.checks[0].update(app={"id": 12})),
            ("another workflow", lambda: self.data.checks[-1].update(details_url=train.ACTIONS_RUN_URL+"12/job/204")),
            ("incomplete required", lambda: self.data.checks.pop(0)),
            ("incomplete required", lambda: self.data.checks[1].update(name=REQUIRED[0])),
            ("incomplete required", lambda: self.data.checks[0].update(status="queued")),
            ("incomplete required", lambda: self.data.checks[0].update(conclusion="unknown")),
            ("unexpected CI conclusion", lambda: self.latest.update(conclusion="timed_out")),
            ("unknown CI status", lambda: self.latest.update(status="unknown")),
            ("incomplete GitHub", lambda: self.data.checks.append(self.data.checks[-1])),
        ):
            with self.subTest(reason=reason):
                self.setUp()
                change()
                with self.assertRaisesRegex(train.EvidenceRefused, reason):
                    self.evidence()

    def test_changed_run_set_or_latest_attempt_waits_but_older_retry_is_irrelevant(self):
        for row, changes, ready in (("old", {"run_attempt": 3, "status": "in_progress"}, True),
                                    ("latest", {"run_attempt": 2}, False),
                                    ("latest", {"status": "in_progress"}, False),
                                    ("latest", {"conclusion": "cancelled"}, False),
                                    ("old", {"created_at": "2026-12-28T09:00:00Z"}, False)):
            with self.subTest(row=row, changes=changes):
                self.setUp()
                def race(path, **kwargs):
                    result = self.data.api(path, **kwargs)
                    if "/check-runs?" in path:
                        getattr(self, row).update(changes)
                    return result

                self.repo.api = race
                self.assertEqual(bool(self.evidence()), ready)

    def test_reopening_while_reading_checks_waits_for_the_next_tick(self):
        def reopen(path, **kwargs):
            result = self.data.api(path, **kwargs)
            if "/check-runs?" in path:
                self.data.add_run(3, "2026-12-28T10:05:00Z")
            return result

        self.repo.api = reopen
        self.assertEqual(self.evidence(), {})

    def test_partial_history_cannot_hide_a_later_run(self):
        def partial(path, **kwargs):
            result = self.data.api(path, **kwargs)
            return result[:1] if path.startswith("actions/workflows/") else result

        self.repo.api = partial
        with self.assertRaisesRegex(train.EvidenceRefused, "incomplete GitHub"):
            self.evidence()


class GitHubTests(unittest.TestCase):
    def test_batch_needs_both_linux_budgets_on_the_selected_attempt(self):
        repo, git = GitHub(), Mock()
        repo.required = train.PILOT_REQUIRED
        git.mac_decision.return_value = "skip-mac"
        checks, jobs = [], []
        for i, name in enumerate((*repo.required, "changes"), 1):
            checks.append({**E2E_CHECK, "id": i, "name": name, "conclusion": "success",
                           "details_url": f"{E2E_RUN}/job/{i}"})
            jobs.append({**E2E_JOB, "id": i, "name": name, "conclusion": "success"})

        def accepted(*linux, run=E2E_WORKFLOW):
            repo.api = Mock(side_effect=[[{"check_runs": checks}],
                                         {"total_count": 1, "workflow_runs": [run]},
                                         {"total_count": len(jobs) + len(linux), "jobs": jobs + list(linux)}])
            return not any(train.check_status(repo, E2E_BATCH, scope="batch", git=git, batch_base=BASE))

        good = linux_job()
        self.assertTrue(accepted(good))
        jobs[1]["conclusion"] = "failure"
        self.assertFalse(accepted(good), "a green check cannot override the job's failure")
        jobs[1]["conclusion"] = "success"
        browser = next(job for job in jobs if job["name"] == "e2e")
        browser["run_attempt"] = 2
        self.assertFalse(accepted(good), "the required browser job belongs to another attempt")
        browser["run_attempt"] = 1
        for fields in ({"workflow_id": 1}, {"repository": {"id": 1}}, {"head_repository": {"id": 1}},
                       {"check_suite_id": 1}, {"run_attempt": 2}):
            self.assertFalse(accepted(good, run={**E2E_WORKFLOW, **fields}), fields)
        self.assertFalse(accepted())
        self.assertFalse(accepted(good, {**good, "id": 96}))
        for fields in ({"head_sha": BASE}, {"run_id": 1}, {"run_attempt": 2}, {"id": 1},
                       {"status": "queued"}, {"runner_id": 0}, {"labels": ["macos-latest"]},
                       {"steps": None}, {"runner_group_name": "self-hosted"}, {"run_attempt": True},
                       {"conclusion": "skipped"}, {"conclusion": "failure"}, {"conclusion": "cancelled"}):
            self.assertFalse(accepted({**good, **fields}), fields)
        for i in [0, 1]:
            for change in ({"conclusion": "skipped"}, {"conclusion": "failure"}, {"conclusion": "cancelled"},
                           {"status": "in_progress"}, {"name": "other"}):
                bad = deepcopy(good)
                bad["steps"][i].update(change)
                self.assertFalse(accepted(bad), (i, change))
            self.assertFalse(accepted({**good, "steps": [*good["steps"], good["steps"][i]]}))
        skipped = deepcopy(good)
        for step in skipped["steps"]:
            step["conclusion"] = "skipped"
        self.assertFalse(accepted(skipped))
        checks[0]["conclusion"] = jobs[0]["conclusion"] = "skipped"
        jobs[1]["steps"] = [{"name": name, "conclusion": "success"} for name in
                            ("Default-feature engine test lint", "Default-feature no_alloc run")]
        self.assertFalse(accepted(skipped), "a Mac skip alone cannot excuse either budget")
        git.mac_decision.return_value = "skip-budgets"
        self.assertTrue(accepted(skipped))
        for result in ("success", "failure"):
            mixed = deepcopy(skipped)
            mixed["steps"][1]["conclusion"] = result
            self.assertFalse(accepted(mixed), "a partial skip is never an exemption")
        self.assertFalse(accepted({**skipped, "steps": skipped["steps"][:1]}))

    def e2e_api(self, *, checks=(E2E_CHECK,), workflow=E2E_WORKFLOW, count=1, jobs=(E2E_JOB,)):
        def api(path, **kwargs):
            if path == E2E_CHECKS_PATH:
                self.assertEqual(kwargs, {"paginate": True})
                return [{"check_runs": [check]} for check in checks] or [{"check_runs": []}]
            if path == E2E_WORKFLOW_PATH:
                return {"total_count": count, "workflow_runs": [workflow]}
            if path == E2E_JOBS_PATH:
                return {"total_count": len(jobs), "jobs": list(jobs)}
            raise AssertionError(path)
        return api

    def test_reads_current_aggregate_failure_with_canonical_run_evidence(self):
        repo = GitHub()
        for details in (E2E_CHECK["details_url"], E2E_RUN):
            with self.subTest(details=details):
                repo.api = self.e2e_api(checks=({**E2E_CHECK, "details_url": details},))
                self.assertEqual(repo.failed_e2e_run(E2E_BATCH), E2E_RUN)

    def test_only_completed_exact_head_actions_aggregate_can_hold(self):
        repo = GitHub()
        # Includes an unreported/late failure and a no-runner job cancellation.
        for fields in (None, {"head_sha": sha(20)}, {"name": "e2e-browser (chromium, 1)"},
                       {"app": {"id": 9}}, {"app": None}, {"status": "in_progress"},
                       {"status": "queued", "conclusion": None}, {"conclusion": "cancelled"},
                       {"conclusion": "skipped"}, {"conclusion": "success"},
                       {"conclusion": "neutral"}, {"conclusion": None}):
            with self.subTest(fields=fields):
                checks = () if fields is None else ({**E2E_CHECK, **fields},)
                repo.api = self.e2e_api(checks=checks)
                self.assertIsNone(repo.failed_e2e_run(E2E_BATCH))

    def test_untrusted_links_and_suite_or_job_ids_cannot_hold(self):
        repo = GitHub()
        for fields in (
            {"details_url": E2E_RUN.replace("github.com", "github.com.evil.example")},
            {"details_url": E2E_RUN.replace("grooviq", "other")},
            {"details_url": f"{E2E_RUN}/job/123"},
            {"details_url": f"{E2E_RUN}/job/140094920735?redirect=1"},
            {"details_url": "https://github.com/YuriiMurha/grooviq/actions/runs/123"},
            {"details_url": None}, {"id": 123}, {"check_suite": {"id": 123}},
        ):
            with self.subTest(fields=fields):
                repo.api = self.e2e_api(checks=({**E2E_CHECK, **fields},))
                self.assertIsNone(repo.failed_e2e_run(E2E_BATCH))

    def test_foreign_workflow_or_ambiguous_same_sha_runs_cannot_hold(self):
        repo = GitHub()
        for fields, count in (
            ({"id": 123}, 1), ({"path": ".github/workflows/perf.yml"}, 1),
            ({"head_sha": sha(20)}, 1), ({"head_branch": "main"}, 1),
            ({"event": "pull_request"}, 1), ({}, 2),
        ):
            with self.subTest(fields=fields, count=count):
                repo.api = self.e2e_api(workflow={**E2E_WORKFLOW, **fields}, count=count)
                self.assertIsNone(repo.failed_e2e_run(E2E_BATCH))

    def test_historical_attempt_or_unconfirmed_job_cannot_hold(self):
        repo = GitHub()
        for jobs in ((), ({**E2E_JOB, "id": 123, "run_attempt": 2},),
                     ({**E2E_JOB, "name": "e2e-browser"},),
                     ({**E2E_JOB, "head_sha": sha(20)},), ({**E2E_JOB, "run_id": 123},),
                     ({**E2E_JOB, "status": "in_progress"},),
                     ({**E2E_JOB, "conclusion": "cancelled"},),
                     (E2E_JOB, {**E2E_JOB, "id": 123})):
            with self.subTest(jobs=jobs):
                repo.api = self.e2e_api(jobs=jobs)
                self.assertIsNone(repo.failed_e2e_run(E2E_BATCH))
        repo.api = self.e2e_api(workflow={**E2E_WORKFLOW, "run_attempt": 2}, jobs=(E2E_JOB,))
        self.assertIsNone(repo.failed_e2e_run(E2E_BATCH))

    def test_duplicate_history_does_not_shadow_a_proven_current_failure(self):
        repo = GitHub()
        old = {**E2E_CHECK, "id": 123, "details_url": f"{E2E_RUN}/job/123"}
        repo.api = self.e2e_api(
            checks=(old, E2E_CHECK),
            workflow={**E2E_WORKFLOW, "run_attempt": 2},
            jobs=({**E2E_JOB, "run_attempt": 2},),
        )
        self.assertEqual(repo.failed_e2e_run(E2E_BATCH), E2E_RUN)

    def test_api_exposes_http_error_text_to_retry_logic(self):
        def gh(argv, **kwargs):
            self.assertTrue(kwargs["capture_output"])
            raise subprocess.CalledProcessError(
                1, argv, stderr="gh: Base branch was modified. (HTTP 405)")

        with patch.object(train.subprocess, "run", side_effect=gh):
            with self.assertRaisesRegex(subprocess.CalledProcessError, "non-zero") as caught:
                GitHub().merge(10, sha(10))
        self.assertIn("Base branch was modified", caught.exception.stderr)

    def test_policy_requires_exact_contexts_and_apps_and_strict_false(self):
        repo = GitHub()
        expected = [{"context": name, "app_id": ACTIONS_APP} for name in REQUIRED]
        for strict, checks in ((True, expected), (None, expected), (False, expected[:-1]),
                               (False, expected + [expected[0]]),
                               (False, [*expected[:-1], {"context": "ui", "app_id": None}])):
            with self.subTest(strict=strict, checks=checks):
                repo.api = lambda path: {"strict": strict, "checks": checks}
                with self.assertRaisesRegex(RuntimeError, "policy"):
                    repo.verify_policy()
        repo.api = lambda path: {"strict": False, "checks": expected}
        repo.verify_policy()

    def test_pilot_policy_and_rollback_select_exact_actions_checks(self):
        repo = GitHub()
        baseline = [{"context": name, "app_id": ACTIONS_APP} for name in REQUIRED]
        pilot = [*baseline, {"context": "e2e", "app_id": ACTIONS_APP}]
        for checks in (baseline, pilot[::-1], baseline):
            repo.api = Mock(return_value={"strict": False, "checks": checks})
            repo.verify_policy()
            self.assertEqual(set(repo.required), {c["context"] for c in checks})
        for checks in (pilot + [pilot[-1]], pilot[1:], pilot + [{"context": "other", "app_id": ACTIONS_APP}],
                       *([*baseline, {"context": "e2e", "app_id": app}] for app in (None, -1, 123))):
            with self.subTest(checks=checks), self.assertRaisesRegex(RuntimeError, "policy"):
                repo.api = Mock(return_value={"strict": False, "checks": checks})
                repo.verify_policy()

    def test_pilot_skip_needs_unique_matching_selector_and_ci_run(self):
        repo = GitHub()
        repo.required = train.PILOT_REQUIRED

        def check(name, job, conclusion):
            return {**E2E_CHECK, "id": job, "name": name, "conclusion": conclusion,
                    "details_url": f"{E2E_RUN}/job/{job}"}

        selector = check("changes", 1, "success")
        ui = check("ui", 2, "success")
        browser = check("e2e", 3, "skipped")
        rust = [check(name, i, "skipped") for i, name in enumerate(REQUIRED[:2], 4)]
        for changes in ([selector], [], [selector, selector], [{**selector, "head_sha": BASE}],
                        [{**selector, "app": {"id": 9}}], [{**selector, "check_suite": {"id": 9}}],
                        [{**selector, "details_url": f"{train.ACTIONS_RUN_URL}9/job/1"}]):
            with self.subTest(changes=changes):
                repo.api = Mock(return_value=[{"check_runs": [ui, browser, *rust, *changes]}])
                result = train.check_status(repo, E2E_BATCH, scope="pr")
                self.assertEqual(not any(result), changes == [selector])
        for extra in ([browser, browser], [{**browser, "app": None}], [{**browser, "head_sha": BASE}],
                      [{**browser, "status": "in_progress", "conclusion": None}]):
            with self.subTest(extra=extra):
                repo.api = Mock(return_value=[{"check_runs": [ui, selector, *rust, *extra]}])
                if len(extra) > 1:
                    with self.assertRaisesRegex(RuntimeError, "Ambiguous"):
                        train.check_status(repo, E2E_BATCH, scope="pr")
                else:
                    self.assertTrue(any(train.check_status(repo, E2E_BATCH, scope="pr")))

    def test_full_mac_evidence_requires_a_success_on_the_exact_tip(self):
        repo, git = GitHub(), Mock()
        run = dict(id=19, head_branch="main", event="schedule", status="completed", conclusion="success",
                   path=".github/workflows/ci-mac-full.yml", run_attempt=2, head_sha=BASE)
        job = dict(run_id=19, run_attempt=2, head_sha=BASE, status="completed", runner_id=9,
                   conclusion="success", name="rust (macos-latest) (full verification)",
                   steps=[{"name": name, "conclusion": "success"}
                          for name in ("Run workspace tests", "Run workspace doctests")])

        def check(run_patch, job_patch, count=1):
            repo.api = Mock(side_effect=[{"workflow_runs": [{**run, **run_patch}]},
                                         {"total_count": count, "jobs": [{**job, **job_patch}]}])
            return repo.full_mac_failure(git, BASE)

        self.assertIsNone(check({}, {}))
        self.assertIsNone(check({"event": "workflow_dispatch"}, {}))
        self.assertEqual(check({}, {}, count=2), "Mac state of main unverified")
        for run_patch, job_patch in [
            ({"head_sha": sha(90)}, {"head_sha": sha(90)}), ({"event": "pull_request"}, {}),
            ({"head_sha": "bad", "conclusion": "failure"}, {"head_sha": "bad", "conclusion": "failure"}),
            ({"id": 0}, {"run_id": 0}), ({"run_attempt": True}, {"run_attempt": True}),
            ({"head_branch": "other"}, {}), ({"path": ".github/workflows/ci.yml"}, {}),
            ({"status": "in_progress"}, {}), ({"conclusion": "failure"}, {}),
            ({}, {"status": "queued"}), ({}, {"run_id": 20}), ({}, {"runner_id": True}),
            ({"conclusion": "cancelled"}, {"conclusion": "failure"}),
            ({}, {"runner_id": 0}), ({}, {"steps": []}), ({}, {"head_sha": sha(90)}),
            ({}, {"steps": job["steps"][:1]}), ({}, {"steps": [*job["steps"], job["steps"][0]]}),
            ({}, {"steps": [job["steps"][0], {**job["steps"][1], "conclusion": "skipped"}]}),
            ({}, {"name": "other"}), ({}, {"run_attempt": 1}), ({}, {"conclusion": "unknown"}),
            ({"conclusion": "failure"}, {"conclusion": "cancelled"}),
            ({"conclusion": "failure"}, {"conclusion": "failure", "runner_id": 0, "steps": []}),
            ({"conclusion": "failure"}, {"conclusion": "unknown"}),
        ]:
            with self.subTest(run=run_patch, job=job_patch):
                self.assertEqual(check(run_patch, job_patch), "Mac state of main unverified")
        self.assertEqual(check({"conclusion": "cancelled"}, {}), "Mac state of main unverified")
        repo.api.assert_called_once_with("actions/workflows/ci-mac-full.yml/runs?branch=main&status=completed&per_page=1")

    def test_backstop_failure_on_main_or_ancestor_is_red_and_unknown_evidence_holds(self):
        repo, git = GitHub(), Mock()
        run = dict(id=19, head_branch="main", event="workflow_dispatch", status="completed", conclusion="failure",
                   path=".github/workflows/ci-mac-full.yml", run_attempt=2, head_sha=sha(90))
        job = dict(run_id=19, run_attempt=2, head_sha=sha(90), status="completed", runner_id=9,
                   conclusion="failure", name="rust (macos-latest) (full verification)", steps=[{}])
        page = {"workflow_runs": [run]}
        git.is_ancestor.return_value = False
        repo.api = Mock(side_effect=[page, {"total_count": 1, "jobs": [job]}])
        self.assertEqual(repo.full_mac_failure(git, BASE), "Mac state of main unverified")
        git.is_ancestor.assert_called_once_with(sha(90), BASE)
        git.is_ancestor.return_value = True
        for patch_job in [{}, {"steps": []}, {"runner_id": 0}, {"conclusion": "timed_out"}]:
            repo.api = Mock(side_effect=[page, {"total_count": 1, "jobs": [{**job, **patch_job}]}])
            self.assertIn("main is red (full Mac verification " + patch_job.get("conclusion", "failure"),
                          repo.full_mac_failure(git, BASE))
        layer = train.Git()
        layer.run = Mock(return_value=subprocess.CompletedProcess(["git"], 128))
        with self.assertRaises(subprocess.CalledProcessError):
            layer.is_ancestor(sha(90), BASE)
        repo.api = Mock(side_effect=[page, {"total_count": 1, "jobs": [job]}])
        self.assertEqual(repo.full_mac_failure(layer, BASE), "Mac state of main unverified")
        for bad in (None, {}, {"workflow_runs": []}, {"workflow_runs": [None]}, {"workflow_runs": [run, run]},
                    {"workflow_runs": [{**run, "event": "pull_request"}]}):
            repo.api = Mock(side_effect=[bad, {"total_count": 1, "jobs": [job]}])
            self.assertEqual(repo.full_mac_failure(git, BASE), "Mac state of main unverified")
        for bad in (None, {}, {"total_count": 0, "jobs": []}, {"total_count": 2, "jobs": [job, job]},
                    {"total_count": 1, "jobs": [{**job, "head_sha": BASE}]},
                    {"total_count": 1, "jobs": [{**job, "name": "other"}]}):
            repo.api = Mock(side_effect=[page, bad])
            self.assertEqual(repo.full_mac_failure(git, BASE), "Mac state of main unverified")

    def test_replacement_waits_for_every_batch_push_and_requires_ci(self):
        repo = GitHub()
        ci = {**E2E_WORKFLOW, "status": "completed", "conclusion": "success"}
        other = {**ci, "id": 777, "path": ".github/workflows/extra.yml", "conclusion": "cancelled"}

        def ready(runs, count=None):
            repo.api = Mock(return_value={"total_count": len(runs) if count is None else count, "workflow_runs": runs})
            complete = repo.batch_runs_complete(E2E_BATCH)
            repo.api.assert_called_once_with("actions/runs?branch=merge-train%2Fbatch&event=push"
                                             f"&head_sha={E2E_BATCH}&per_page=100")
            return complete

        self.assertTrue(ready([ci]))
        self.assertTrue(ready([other, ci]))
        self.assertTrue(ready([other, ci, {**other, "id": 778, "path": ".github/workflows/third.yml"}]))
        self.assertFalse(ready([ci, other], 3))
        for rows in ([], [other], [ci, ci], [ci, None]):
            self.assertFalse(ready(rows))
        for patch_run in ({"head_sha": BASE}, {"head_branch": "main"}, {"event": "pull_request"},
                          {"status": "queued"}, {"status": "in_progress"}, {"conclusion": None}):
            self.assertFalse(ready([{**ci, **patch_run}, other]))
            self.assertFalse(ready([ci, {**other, **patch_run}]))
        repo.api = Mock(side_effect=OSError("unavailable"))
        self.assertFalse(repo.batch_runs_complete(E2E_BATCH))

    def test_mac_skip_is_bound_to_the_ci_push_attempt_and_windows_default_checks(self):
        repo = GitHub()
        git = Mock()
        git.mac_decision.return_value = "skip-mac"
        checks, jobs = [], []
        for i, name in enumerate((*REQUIRED, "changes"), 1):
            state = "skipped" if name == REQUIRED[0] else "success"
            checks.append({**E2E_CHECK, "id": i, "name": name, "conclusion": state,
                           "details_url": f"{E2E_RUN}/job/{i}"})
            jobs.append({**E2E_JOB, "id": i, "name": name, "conclusion": state})
        jobs[1]["steps"] = [{"name": step, "conclusion": "success"}
                            for step in ("Default-feature engine test lint", "Default-feature no_alloc run")]
        jobs.append(linux_job())

        def accepted(change, count=1):
            answers = deepcopy([[{"check_runs": checks}], {"total_count": count, "workflow_runs": [E2E_WORKFLOW]},
                                {"total_count": len(jobs), "jobs": jobs}])
            change(answers[0][0]["check_runs"], answers[1]["workflow_runs"][0], answers[2])
            repo.api = Mock(side_effect=answers)
            return not any(train.check_status(repo, E2E_BATCH, scope="batch", git=git, batch_base=BASE))

        self.assertTrue(accepted(lambda c, r, p: None))
        self.assertFalse(accepted(lambda c, r, p: None, count=2))
        for change in (
            lambda c, r, p: c[0].update(check_suite={"id": 9}),
            lambda c, r, p: c[3].update(details_url=f"{train.ACTIONS_RUN_URL}99/job/4"),
            lambda c, r, p: r.update(event="pull_request"),
            lambda c, r, p: r.update(head_branch="main"),
            lambda c, r, p: r.update(head_sha=BASE),
            lambda c, r, p: r.update(path=".github/workflows/perf.yml"),
            lambda c, r, p: r.update(run_attempt=2),
            lambda c, r, p: p.update(total_count=100),
            lambda c, r, p: p["jobs"][0].update(id=77),
            lambda c, r, p: p["jobs"][1]["steps"].pop(),
            lambda c, r, p: p["jobs"][1]["steps"][0].update(conclusion="skipped"),
        ):
            self.assertFalse(accepted(change))

    def test_policy_drives_real_reader_for_batch_and_advisory_rollback(self):
        repo = GitHub()
        repo.batch_jobs = Mock(return_value={"dsp-wasm32": linux_job()})
        checks = [{**E2E_CHECK, "id": i, "name": name, "conclusion": "success",
                   "details_url": f"{E2E_RUN}/job/{i}"} for i, name in enumerate(REQUIRED, 1)]
        for fields, passes in (({}, True), ({"conclusion": "skipped"}, False),
                               ({"check_suite": {"id": 9}}, False),
                               ({"details_url": f"{E2E_RUN}/job/123"}, False),
                               ({"details_url": f"{train.ACTIONS_RUN_URL}9/job/{E2E_JOB['id']}"}, False),
                               ({"app": {"id": 42}}, False), ({"head_sha": BASE}, False)):
            for required in (train.PILOT_REQUIRED, REQUIRED):
                with self.subTest(required=required, fields=fields):
                    policy = {"strict": False, "checks": [
                        {"context": name, "app_id": ACTIONS_APP} for name in required]}
                    browser = {**E2E_CHECK, "conclusion": "success", **fields}
                    repo.api = Mock(side_effect=[policy, [{"check_runs": [*checks, browser]}]])
                    repo.verify_policy()
                    result = train.check_status(repo, E2E_BATCH, scope="batch")
                    self.assertEqual(not any(result), passes or required == REQUIRED)

    def test_check_reader_uses_latest_and_filters_check_app_and_commit(self):
        repo = GitHub()
        head = sha(10)
        check = {"name": "ui", "head_sha": head, "status": "completed",
                 "conclusion": "cancelled", "app": {"id": ACTIONS_APP},
                 "details_url": "https://github.com/owner/repo/actions/runs/10/job/20"}

        def api(path, **kwargs):
            self.assertEqual(path, f"commits/{head}/check-runs?filter=latest&per_page=100")
            self.assertEqual(kwargs, {"paginate": True})
            return [{"check_runs": [{**check, "head_sha": sha(20)},
                                    {**check, "app": {"id": 9}},
                                    {**check, "app": None}, check]}]

        repo.api = api
        self.assertEqual(repo.checks(head), {
            "ui": ("cancelled", "https://github.com/owner/repo/actions/runs/10"),
        })

    def test_main_linux_failure_protects_only_a_matching_batch_failure(self):
        repo = GitHub()
        check = {**E2E_CHECK, "head_sha": BASE, "name": "dsp-wasm32"}
        repo.api = Mock(return_value=[{"check_runs": [check]}])
        self.assertEqual(train.main_check_hold(repo, None, BASE, "dsp-wasm32 (failure)"), "main is red (dsp-wasm32)")
        self.assertIsNone(train.main_check_hold(repo, None, BASE, "ui (failure)"))
        check.update(status="in_progress", conclusion=None)
        self.assertEqual(train.main_check_hold(repo, None, BASE, "dsp-wasm32 (failure)"), f"main is pending at {BASE}")

    def test_selector_uses_the_same_latest_check_response_and_verified_app_and_head(self):
        repo = GitHub()
        head = sha(10)
        rust = {"name": REQUIRED[0], "head_sha": head, "status": "completed",
                "conclusion": "skipped", "app": {"id": ACTIONS_APP}}
        selector = {**rust, "name": "changes", "conclusion": "success"}
        pages = [{"check_runs": [rust, {**selector, "head_sha": sha(20)},
                                  {**selector, "app": {"id": 9}}, selector]}]
        with patch.object(repo, "api", return_value=pages) as api:
            self.assertEqual(repo.checks(head), {REQUIRED[0]: ("skipped", ""),
                                                "changes": ("success", "")})
        api.assert_called_once_with(f"commits/{head}/check-runs?filter=latest&per_page=100",
                                    paginate=True)

    def test_ambiguous_optional_selector_never_authorizes_skips(self):
        repo = GitHub()
        head = sha(10)
        selector = {"name": "changes", "head_sha": head, "status": "completed",
                    "conclusion": "success", "app": {"id": ACTIONS_APP}}
        repo.api = lambda *args, **kwargs: [{"check_runs": [
            {**selector, "conclusion": "cancelled"}, selector,
        ]}]
        self.assertEqual(repo.checks(head), {"changes": (None, "")})

    def test_duplicate_or_incomplete_required_check_is_ambiguous(self):
        repo = GitHub()
        check = {"name": "ui", "head_sha": sha(10), "status": "completed",
                 "conclusion": "success", "app": {"id": ACTIONS_APP}}
        for checks in ([check, check], [{**check, "conclusion": None}]):
            with self.subTest(checks=checks):
                repo.api = lambda *args, **kwargs: [{"check_runs": checks}]
                with self.assertRaises(RuntimeError):
                    repo.checks(sha(10))

    def test_remote_write_attempts_are_visible_before_ambiguous_failures(self):
        for layer, operation, marker in (
            (train.Git(), lambda layer: layer.publish(sha(10), ""), "Git push"),
            (GitHub(), lambda layer: layer.api("issues/10/comments", method="POST"), "GitHub POST"),
        ):
            with self.subTest(marker=marker), patch.object(train.subprocess, "run") as run, \
                    patch("sys.stderr", new_callable=io.StringIO) as errors:
                def fail(*args, **kwargs):
                    self.assertIn(marker, errors.getvalue())
                    raise subprocess.CalledProcessError(1, args[0], stderr="HTTP 502")
                run.side_effect = fail
                with self.assertRaises(subprocess.CalledProcessError):
                    operation(layer)

    def test_unattended_rejection_holds_before_any_public_write(self):
        repo = GitHub(hold_rejections=True)
        with patch.object(repo, "api") as api:
            with self.assertRaisesRegex(RuntimeError, "Held #10.*failed check"):
                repo.reject(10, sha(10), "failed check")
            api.assert_not_called()

    def test_changed_head_after_comment_keeps_label(self):
        repo = GitHub()
        calls = []
        heads = iter([sha(10), sha(20)])
        repo.api = lambda *args, **kwargs: calls.append((args, kwargs))
        repo.pull = lambda n: {"state": "open", "head": {"sha": next(heads)},
                               "labels": [{"name": "merge-train"}]}
        self.assertFalse(repo.reject(10, sha(10), "ui (failure)"))
        self.assertEqual([kwargs["method"] for _, kwargs in calls], ["POST"])
        self.assertIn(sha(10), calls[0][1]["body"]["body"])

    def test_unchanged_head_is_unlabelled_after_comment(self):
        repo = GitHub()
        calls = []
        repo.api = lambda *args, **kwargs: calls.append((args, kwargs))
        repo.pull = lambda n: {"state": "open", "head": {"sha": sha(10)},
                               "labels": [{"name": "merge-train"}]}
        self.assertTrue(repo.reject(10, sha(10), "ui (failure)"))
        self.assertEqual(calls[-1], (("issues/10/labels/merge-train",), {"method": "DELETE"}))

    def test_merge_pins_head_uses_squash_and_returns_committed_sha(self):
        repo = GitHub()

        def api(path, **kwargs):
            self.assertEqual((path, kwargs), (
                "pulls/10/merge",
                {"method": "PUT", "body": {"sha": sha(10), "merge_method": "squash"}},
            ))
            return {"merged": True, "sha": sha(310)}

        repo.api = api
        self.assertEqual(repo.merge(10, sha(10)), sha(310))
        repo.api = lambda *args, **kwargs: {"merged": False, "message": "Main advanced"}
        with self.assertRaisesRegex(RuntimeError, "Main advanced"):
            repo.merge(10, sha(10))

    def test_missing_squash_sha_stops_the_tick(self):
        repo = GitHub()
        repo.api = lambda *args, **kwargs: {"merged": True}
        with self.assertRaisesRegex(RuntimeError, "squash SHA"):
            repo.merge(10, sha(10))


class GitTests(unittest.TestCase):
    def test_publish_does_not_push_after_deadline(self):
        git = train.Git(agent_deadline=2)
        with (patch.object(train.time, "monotonic", return_value=2),
              patch.object(train.subprocess, "run") as run,
              redirect_stderr(io.StringIO()) as stderr):
            with self.assertRaisesRegex(train.TickDeadline, "before publishing the batch"):
                git.publish(sha(10), ACTIVE)
        run.assert_not_called()
        self.assertEqual(stderr.getvalue(), "")


class GitIntegrationTest(unittest.TestCase):
    def test_restart_reads_last_squash_kind_and_builds_only_matching_independent_heads(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            git = train.Git(root)
            git.run("init", "--quiet", "--template=")
            git.run("config", "user.name", "CI fixture")
            git.run("config", "user.email", "ci@example.invalid")
            (root / "scripts").mkdir()
            shutil.copyfile(Path(__file__).with_name("ci-paths.cjs"), root / "scripts/ci-paths.cjs")
            git.run("add", "scripts/ci-paths.cjs")
            base = git.run("commit-tree", git.run("write-tree").stdout.strip(), "-m", "base").stdout.strip()

            def edit(path):
                git.run("read-tree", base)
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_text("portable")
                git.run("add", path)
                return git.commit(git.run("write-tree").stdout.strip(), base, path)

            repo = Repo()
            order = {10: edit("app/ui/a.ts"), 20: edit("engine/macos.rs"),
                     30: edit("app/ui/b.ts"), 40: edit("engine/unix.rs"),
                     50: edit("app/ui/c.ts"), 60: edit("engine/darwin.rs")}
            for number, head in order.items():
                repo.prs[number]["head"]["sha"] = head
            for last, expected, mac in (("app/ui/previous.ts", [20, 40, 60], True),
                                        ("engine/apple.rs", [10, 30, 50], False)):
                tip = edit(last)
                # Only the main commit is available to this fresh instance.
                layer = train.Git(root)
                layer.fetch = Mock()
                layer.fetch_pull = lambda n, h: order[n] == h
                layer.publish = Mock()
                with redirect_stdout(io.StringIO()):
                    train.build_batch(repo, layer, tip, "", order, 3)
                published, lease = layer.publish.call_args.args
                self.assertEqual(lease, "")
                batch = train.Batch.parse(layer.message(published))
                self.assertEqual(batch, train.Batch(tip, [(n, order[n]) for n in expected], [], mac))
                layer.verify_chain(published, batch)
                self.assertEqual(layer.mac_decision(published, tip) == "skip-mac", not mac)

    def test_skip_requires_exact_line_even_when_a_path_contains_skip_mac(self):
        layer = train.Git()
        layer.trusted_main = BASE
        layer.run = Mock(return_value=Mock(stdout="selector"))
        with patch.dict(os.environ, {}, clear=True), patch.object(subprocess, "run") as run:
            for output in ('run-mac ".github/skip-mac"\n', "skip-mac", "skip-mac\nextra\n", " skip-mac\n"):
                run.return_value.stdout = output
                self.assertNotEqual(layer.mac_decision(ACTIVE, BASE), "skip-mac")
            self.assertEqual(run.call_args.kwargs["env"]["PATH"], os.defpath)
            run.return_value.stdout = "skip-mac\n"
            self.assertEqual(layer.mac_decision(ACTIVE, BASE), "skip-mac")

    def test_no_checkout_uses_only_the_trusted_main_selector(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, text=True, timeout=10).strip()
            git("init", "-q")
            git("config", "user.name", "CI")
            git("config", "user.email", "ci@example.invalid")
            (root / "scripts").mkdir()
            script = root / "scripts/ci-paths.cjs"
            shutil.copyfile(Path(__file__).with_name("ci-paths.cjs"), script)
            git("add", "scripts/ci-paths.cjs")
            layer = train.Git(root)
            base = git("commit-tree", git("write-tree"), "-m", "base")
            layer.trusted_main = base
            message = train.Batch(base, [(10, sha(10))], []).message()
            (root / "app/ui").mkdir(parents=True)
            (root / "app/ui/view.ts").write_text("ui")
            git("add", "app/ui/view.ts")
            safe = layer.commit(git("write-tree"), base, message)
            script.write_text('require("node:fs").writeFileSync("executed", "yes"); console.log("skip-mac");')
            git("add", "scripts/ci-paths.cjs")
            unsafe = layer.commit(git("write-tree"), base, message)
            script.unlink()
            self.assertEqual(layer.mac_decision(safe, base), "skip-mac")
            self.assertEqual(layer.mac_decision(safe, base, budgets=True), "skip-budgets")
            self.assertNotEqual(layer.mac_decision(unsafe, base, budgets=True), "skip-budgets")
            self.assertEqual(layer.mac_decision(safe, None), "skip-mac")
            self.assertIn("scripts/ci-paths.cjs", layer.mac_decision(unsafe, base))
            self.assertFalse((root / "executed").exists())
            self.assertNotEqual(layer.mac_decision(safe, unsafe), "skip-mac")
            with patch.object(layer, "run", side_effect=subprocess.TimeoutExpired("git", 1)):
                self.assertNotEqual(layer.mac_decision(safe, base), "skip-mac")

    def test_trailing_conflict_keeps_the_last_accepted_tree(self):
        for conflict_with_main in (False, True):
            with self.subTest(conflict_with_main=conflict_with_main), TemporaryDirectory() as root:
                root = Path(root)
                remote = root / "remote.git"

                def git(*args, cwd=root):
                    return subprocess.check_output(["git", *args], cwd=cwd, text=True,
                                                   stderr=subprocess.PIPE).strip()

                git("init", "-b", "main", ".")
                git("init", "--bare", str(remote))
                git("config", "user.name", "Test")
                git("config", "user.email", "train@example.invalid")
                git("remote", "add", "origin", str(remote))

                def commit(file, content):
                    (root / file).write_text(content)
                    git("add", file)
                    git("commit", "-m", content)
                    return git("rev-parse", "HEAD")

                base = commit("shared", "original")
                if conflict_with_main:
                    commit("shared", "main change")
                main = git("rev-parse", "HEAD")
                git("push", "origin", "main")
                head10 = commit("independent" if conflict_with_main else "shared", "first change")
                git("push", "origin", "HEAD:refs/pull/10/head")
                git("switch", "--detach", base)
                head20 = commit("shared", "second change")
                git("push", "origin", "HEAD:refs/pull/20/head")

                order = {10: head10, 20: head20}
                repo = Repo()
                for n, head in order.items():
                    repo.prs[n]["head"]["sha"] = head
                layer = train.Git(root)
                with redirect_stdout(io.StringIO()):
                    train.build_batch(repo, layer, main, "", order, 4)
                _, active = layer.refs()
                self.assertTrue(active)
                self.assertEqual(layer.tree(active), layer.tree(head10))
                self.assertEqual(train.Batch.parse(layer.message(active)).members, [(10, head10)])
                self.assertEqual([item[0] for item in repo.rejected], [20] if conflict_with_main else [])

    def test_local_origin_push_compare_and_lease(self):
        with TemporaryDirectory() as root:
            src = Path(root) / "source"
            remote = Path(root) / "remote.git"

            def git(*args, cwd=src):
                return subprocess.check_output(["git", *args], cwd=cwd, text=True,
                                               stderr=subprocess.PIPE).strip()

            git("init", "--bare", str(remote), cwd=root)
            git("init", "-b", "main", str(src), cwd=root)
            git("config", "user.name", "Test")
            git("config", "user.email", "train@example.invalid")
            git("remote", "add", "origin", str(remote))
            git("commit", "--allow-empty", "-m", "base")
            base = git("rev-parse", "HEAD")
            heads = []
            for n in (10, 20):
                git("switch", "--detach", base)
                (src / str(n)).write_text(f"PR {n}\n")
                git("add", str(n))
                git("commit", "-m", f"PR {n}")
                heads.append(git("rev-parse", "HEAD"))
                git("push", "origin", f"HEAD:refs/pull/{n}/head")
            git("push", "origin", "main")
            observer = Path(root) / "observer"
            git("clone", "-b", "main", str(remote), str(observer), cwd=root)
            git("config", "user.name", "Test", cwd=observer)
            git("config", "user.email", "train@example.invalid", cwd=observer)
            git_layer = train.Git(observer)
            self.assertEqual(git_layer.refs(), (base, ""))
            self.assertFalse(git_layer.fetch_pull(10, heads[1]))
            for n, head in zip((10, 20), heads):
                self.assertTrue(git_layer.fetch_pull(n, head))
            batch = train.Batch(base, list(zip((10, 20), heads)), [(30, sha(30))])
            first = git_layer.commit(git_layer.merge_tree(base, heads[0]), base, "Train squash of #10")
            active = git_layer.commit(git_layer.merge_tree(first, heads[1]), first, batch.message())
            self.assertEqual(train.Batch.parse(git_layer.message(active)), batch)
            self.assertEqual(git_layer.first_parent_chain(base, active), [first, active])
            self.assertEqual(git_layer.first_parent_chain(heads[0], active), [])
            git_layer.verify_chain(active, batch)
            short = git_layer.commit(git_layer.tree(first), base, batch.message())
            with self.assertRaisesRegex(RuntimeError, "trailers"):
                git_layer.verify_chain(short, batch)
            two_parent = git("commit-tree", git_layer.tree(first), "-p", base, "-p", heads[0],
                             "-m", "forged parents", cwd=observer)
            with self.assertRaisesRegex(RuntimeError, "trailers"):
                git_layer.verify_chain(two_parent, train.Batch(base, [(10, heads[0])], []))
            forged = git_layer.commit(git_layer.tree(base), first, batch.message())
            with self.assertRaisesRegex(RuntimeError, "trailers"):
                git_layer.verify_chain(forged, batch)
            git_layer.publish(active, "")
            self.assertEqual(git_layer.refs(), (base, active))
            with self.assertRaises(subprocess.CalledProcessError):
                git_layer.publish(first, "")
            with self.assertRaises(subprocess.CalledProcessError):
                git_layer.publish("", first)
            self.assertEqual(git_layer.refs(), (base, active))

            git("switch", "main")
            for head in heads:
                git("merge", "--squash", head)
                git("commit", "-m", "server squash")
            git("push", "origin", "main")
            landed, _ = git_layer.refs()
            self.assertNotEqual(landed, active)
            git_layer.fetch(landed)
            self.assertEqual(git_layer.tree(landed), git_layer.tree(active))
            git_layer.publish("", active)
            self.assertEqual(git_layer.refs(), (landed, ""))

            class MovingRefGit(train.Git):
                def run(self, *args, **kwargs):
                    if args[0] == "fetch":
                        git("push", "--force", "origin", f"{heads[1]}:refs/pull/10/head")
                    return super().run(*args, **kwargs)

            self.assertFalse(MovingRefGit(observer).fetch_pull(10, heads[0]))
            with self.assertRaisesRegex(RuntimeError, "fetched head moved"):
                git_layer.verify_chain(active, batch)


if __name__ == "__main__":
    unittest.main()
