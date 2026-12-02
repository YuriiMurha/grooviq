import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


SCRIPT = Path(__file__).with_name("reclaim_caches.py")


class RuntimeTests(unittest.TestCase):
    def test_old_python_refuses_reclaim_before_probing_disk(self):
        import reclaim_caches

        error = io.StringIO()
        with (
            patch.object(sys, "version_info", (3, 10)),
            patch.object(sys, "argv", [str(SCRIPT), "reclaim-caches"]),
            patch.object(shutil, "disk_usage", side_effect=AssertionError("disk probe ran")),
            redirect_stderr(error),
        ):
            self.assertEqual(reclaim_caches.main(), 1)
        self.assertIn("requires Python 3.11", error.getvalue())

    @unittest.skipUnless(sys.platform == "darwin" and Path("/usr/bin/python3").is_file(),
                         "requires macOS system Python")
    def test_disk_check_runs_with_system_python_and_restricted_path(self):
        result = subprocess.run(
            ["/usr/bin/python3", "-B", str(SCRIPT), "disk-check", "--min-gib=0"],
            env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin"},
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("GiB free", result.stdout)


class DiskCheckTests(unittest.TestCase):
    def test_default_floor_accepts_exactly_twenty_gib(self):
        import reclaim_caches

        for free, status in ((20 * 1024**3 - 1, 1), (20 * 1024**3, 0), (21 * 1024**3, 0)):
            with (
                self.subTest(free=free),
                patch.object(sys, "argv", [str(SCRIPT), "disk-check"]),
                patch.object(shutil, "disk_usage", return_value=SimpleNamespace(free=free)),
                redirect_stdout(io.StringIO()),
                redirect_stderr(io.StringIO()),
            ):
                self.assertEqual(reclaim_caches.main(), status)

    def test_threshold_controls_exit_status(self):
        with tempfile.TemporaryDirectory() as repo:
            for minimum, status in (("0", 0), ("123456", 1)):
                with self.subTest(minimum=minimum):
                    result = subprocess.run(
                        [sys.executable, "-B", str(SCRIPT), "disk-check", "--min-gib", minimum],
                        cwd=repo,
                        capture_output=True,
                        text=True,
                    )
                    self.assertEqual(result.returncode, status, result.stderr)
                    self.assertIn("GiB free", result.stdout)
                    if status:
                        self.assertIn(str(Path(repo).resolve()), result.stdout)
                        self.assertIn("123456 GiB", result.stdout)
                        self.assertIn("make reclaim-caches", result.stdout)
                        self.assertIn("preview", result.stdout)
                        self.assertIn("make disk-check", result.stdout)
                        self.assertNotIn("RECLAIM_APPLY", result.stdout)


@unittest.skipUnless(os.name == "posix" and shutil.which("node") and shutil.which("make"),
                     "requires a POSIX shell, Node and Make")
class PreflightDispatchTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.node = shutil.which("node")
        self.make = shutil.which("make")
        (self.root / "scripts").mkdir()
        (self.root / "app" / "ui").mkdir(parents=True)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for path in ("Makefile", "scripts/check-changed.mjs", "scripts/reclaim_caches.py"):
            shutil.copyfile(SCRIPT.parents[1] / path, self.root / path)

        # Keep Make, the selector and the disk CLI real. Stub the filesystem reading
        # and every command that could compile, install, test or launch outside this fixture.
        (self.root / "sitecustomize.py").write_text(
            "import os, shutil\n"
            "from types import SimpleNamespace\n"
            "shutil.disk_usage = lambda path: SimpleNamespace(free=int(os.environ['FAKE_FREE_GIB']) * 1024**3)\n"
        )
        (self.bin / "python3").symlink_to(sys.executable)
        self.shim("git", 'case "$1" in\nmerge-base) echo fixture-base;;\n'
                  'ls-files) printf "%s\\n" "$CHANGED_PATH";;\nesac\n')
        metadata = json.dumps({"packages": [
            {"name": "grooviq-engine", "manifest_path": str(self.root / "engine/Cargo.toml"), "dependencies": []},
            {"name": "grooviq-golden", "manifest_path": str(self.root / "tests/golden/Cargo.toml"),
             "dependencies": [{"name": "grooviq-engine"}]},
        ]})
        self.shim("cargo", f'case "$1" in\nmetadata) printf "%s\\n" {shlex.quote(metadata)};;\n'
                  '--list) echo "    nextest";;\n*) echo "cargo $*" >> "$DISPATCH";;\nesac\n')
        self.shim("make", f'if [ "$*" = disk-check ]; then exec {shlex.quote(self.make)} "$@"; fi\n'
                  'echo "make $*" >> "$DISPATCH"\n')
        for tool in ("npm", "npx", "node"):
            self.shim(tool, f'echo "{tool} $*" >> "$DISPATCH"\n')
        (self.root / "scripts" / "qa-app.sh").write_text('echo qa-launcher >> "$DISPATCH"\n')
        self.dispatch = self.root / "dispatch"
        self.env = {
            "PATH": f"{self.bin}:/usr/bin:/bin",
            "HOME": str(self.root),
            "PYTHONPATH": str(self.root),
            "DISPATCH": str(self.dispatch),
        }

    def shim(self, name, body):
        script = self.bin / name
        script.write_text("#!/bin/sh\n" + body)
        script.chmod(0o755)

    def run_fixture(self, *args, free=19, path="", **env):
        self.dispatch.unlink(missing_ok=True)
        result = subprocess.run(
            args, cwd=self.root, capture_output=True, text=True, timeout=20,
            env=self.env | {"FAKE_FREE_GIB": str(free), "CHANGED_PATH": path} | env,
        )
        dispatched = self.dispatch.read_text().splitlines() if self.dispatch.exists() else []
        return result, dispatched

    def test_low_disk_blocks_qa_launcher_and_exact_default_allows_it(self):
        result, dispatched = self.run_fixture(self.make, "qa-app")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("19.00 GiB free", result.stdout)
        self.assertEqual(dispatched, [])
        result, dispatched = self.run_fixture(self.make, "qa-app", free=20)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(dispatched, ["qa-launcher"])
        result, dispatched = self.run_fixture(self.make, "qa-app", "MIN_GIB=19")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(dispatched, ["qa-launcher"])

    def test_low_disk_stops_every_heavy_plan_before_dispatch(self):
        for path, expected in (
            ("engine/src/lib.rs", ("cargo clippy", "node scripts/export-budget.mjs")),
            ("tests/golden/src/lib.rs", ("cargo clippy -p grooviq-golden", "cargo nextest run -p grooviq-golden")),
            ("app/ui/src/example.ts", ("npm ci", "npm run build", "npx playwright install")),
            ("scripts/export-budget.mjs", ("node scripts/export-budget.mjs",)),
            ("scripts/notes-edit-budget.mjs", ("node scripts/notes-edit-budget.mjs",
                                              "node scripts/semantic-replay.mjs")),
        ):
            with self.subTest(path=path):
                command = (self.node, "scripts/check-changed.mjs")
                result, dispatched = self.run_fixture(*command, path=path)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn("19.00 GiB free", result.stdout)
                self.assertEqual(dispatched, [])
                result, dispatched = self.run_fixture(*command, path=path, free=21)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("21.00 GiB free", result.stdout)
                for prefix in expected:
                    self.assertTrue(any(line.startswith(prefix) for line in dispatched), dispatched)

    def test_plan_noop_light_and_ci_skip_the_disk_probe(self):
        for path, args, env, expected in (
            ("app/ui/src/example.ts", ("--plan",), {}, ()),
            ("README.md", (), {}, ()),
            ("scripts/example.sh", (), {}, ("make test-instruction-profiles",)),
            ("app/ui/src/example.ts", (), {"CI": "true"}, ("npm ci",)),
            ("app/ui/src/example.ts", (), {"GITHUB_ACTIONS": "true"}, ("npm ci",)),
        ):
            with self.subTest(path=path, args=args, env=env):
                result, dispatched = self.run_fixture(
                    self.node, "scripts/check-changed.mjs", *args, path=path, **env,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("GiB free", result.stdout)
                if expected:
                    self.assertTrue(all(any(line.startswith(prefix) for line in dispatched)
                                        for prefix in expected), dispatched)
                else:
                    self.assertEqual(dispatched, [])


class ReclaimTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.main = self.root / "main"
        self.remote = self.root / "remote.git"
        self.release = self.root / "quality-release"
        self.prs = {}
        self.git(self.root, "init", "--bare", str(self.remote))
        self.git(self.root, "init", "-b", "main", str(self.main))
        self.git(self.main, "config", "user.name", "Cache Test")
        self.git(self.main, "config", "user.email", "cache-test@example.invalid")
        self.git(self.main, "config", "commit.gpgsign", "false")
        self.git(self.main, "config", "core.hooksPath", str(self.root / "no-hooks"))
        (self.main / ".gitignore").write_text("/target/\n/node_modules/\n")
        (self.main / "tracked").write_text("source")
        self.git(self.main, "add", ".gitignore", "tracked")
        self.git(self.main, "commit", "-m", "Initial")
        self.git(self.main, "remote", "add", "origin", str(self.remote))
        self.git(self.main, "push", "origin", "main")

    def git(self, cwd, *args):
        return subprocess.run(
            ["git", *args], cwd=cwd, check=True, capture_output=True, text=True
        ).stdout.strip()

    def worktree(self, name, *, detached=True):
        path = self.root / name
        options = ["--detach"] if detached else ["-b", name]
        self.git(self.main, "worktree", "add", *options, str(path), "main")
        return self.make_cache(path)

    def make_cache(self, worktree):
        target = worktree / "target"
        target.mkdir()
        (target / "artifact").write_text("binary")
        self.age(target / "artifact", target)
        return target

    def age(self, *paths):
        for path in paths:
            old = time.time() - 3600
            os.utime(path, (old, old))

    def merge_branch(self, target):
        branch = target.parent.name
        self.git(target.parent, "commit", "--allow-empty", "-m", "First commit title")
        head = self.git(target.parent, "rev-parse", "HEAD")
        self.git(target.parent, "push", "origin", branch)
        self.git(self.main, "commit", "--allow-empty", "-m", f"Squash title for {branch}")
        squash = self.git(self.main, "rev-parse", "HEAD")
        self.git(self.main, "push", "origin", "main")
        self.git(self.remote, "update-ref", "-d", f"refs/heads/{branch}")
        self.prs[branch] = [{
            "number": 1,
            "title": f"Squash title for {branch}",
            "headRefOid": head,
            "isCrossRepository": False,
            "mergeCommit": {"oid": squash},
        }]
        return self.prs[branch][0]

    def run_command(self, args, **kwargs):
        if args[0] == "gh":
            branch = args[args.index("--head") + 1]
            return subprocess.CompletedProcess(args, 0, json.dumps(self.prs.get(branch, [])), "")
        if args[0] == "ps":
            return subprocess.CompletedProcess(args, 0, "/usr/libexec/logd\n", "")
        if args[0] == "lsof":
            return self.lsof_record(args, "cwd", "/")
        return subprocess.run(args, capture_output=True, text=True, **kwargs)

    def lsof_record(self, args, descriptor, path):
        return subprocess.CompletedProcess(args, 0, f"p123\0\nf{descriptor}\0n{path}\0\n", "")

    def after_measurement(self, action):
        from reclaim_caches import measure_cache

        def measure_then_change(*args):
            result = measure_cache(*args)
            action()
            return result

        return patch("reclaim_caches.measure_cache", side_effect=measure_then_change)

    def reclaim(self, *, apply=True, runner=None, recent_minutes=45, expected_status=0):
        from reclaim_caches import reclaim_caches

        output = io.StringIO()
        with redirect_stdout(output):
            status = reclaim_caches(
                self.main,
                apply=apply,
                recent_minutes=recent_minutes,
                release_cache=self.release,
                run=runner or self.run_command,
            )
        self.assertEqual(status, expected_status, output.getvalue())
        return output.getvalue()

    def test_requires_deleted_remote_branch_and_squash_on_main(self):
        merged = self.worktree("landed", detached=False)
        self.merge_branch(merged)
        open_branch = self.worktree("open", detached=False)
        self.merge_branch(open_branch)
        self.git(open_branch.parent, "push", "origin", "open")
        absent = self.worktree("abandoned", detached=False)
        off_main = self.worktree("off-main", detached=False)
        evidence = self.merge_branch(off_main)
        evidence["mergeCommit"]["oid"] = evidence["headRefOid"]

        self.reclaim()
        self.assertFalse(merged.exists())
        for target in (open_branch, absent, off_main):
            self.assertTrue(target.is_dir(), target)

    def test_local_commits_after_squash_keep_the_cache(self):
        target = self.worktree("reused", detached=False)
        self.merge_branch(target)
        self.git(target.parent, "commit", "--allow-empty", "-m", "New local work")
        self.reclaim()
        self.assertTrue(target.is_dir())

    def test_dirty_detached_worktrees_keep_their_cache(self):
        clean = self.worktree("clean checkout")
        dirty = self.worktree("dirty")
        (dirty.parent / "tracked").write_text("edited")
        self.reclaim()
        self.assertFalse(clean.exists())
        self.assertTrue(dirty.is_dir())

    def test_main_checkout_keeps_its_cache_even_if_detached_and_clean(self):
        self.git(self.main, "switch", "--detach")
        target = self.make_cache(self.main)
        self.reclaim()
        self.assertTrue(target.is_dir())

    def test_release_cache_and_node_modules_are_preserved(self):
        shared = self.worktree("quality-release")
        candidate = self.worktree("candidate")
        nested_modules = candidate / "deep" / "in" / "the" / "tree" / "node_modules"
        nested_modules.mkdir(parents=True)
        nested_file = nested_modules / "dependency"
        nested_file.write_text("nested")
        self.age(nested_file, nested_modules, *nested_modules.parents[:5])
        outside_modules = shared.parent / "node_modules"
        outside_modules.mkdir()
        outside_file = outside_modules / "dependency"
        outside_file.write_text("outside")
        self.reclaim()
        self.assertTrue((shared / "artifact").is_file())
        self.assertEqual(nested_file.read_text(), "nested")
        self.assertEqual(outside_file.read_text(), "outside")

    def test_target_symlink_does_not_reach_another_directory(self):
        target = self.worktree("candidate")
        (target / "artifact").unlink()
        target.rmdir()
        outside = self.root / "elsewhere"
        outside.mkdir()
        protected = outside / "keep"
        protected.write_text("data")
        target.symlink_to(outside, target_is_directory=True)
        self.reclaim()
        self.assertTrue(target.is_symlink())
        self.assertEqual(protected.read_text(), "data")

    def test_recent_write_skips_cache(self):
        target = self.worktree("candidate")
        artifact = target / "debug" / "deps" / "x"
        artifact.parent.mkdir(parents=True)
        artifact.touch()
        self.age(target, target / "debug", artifact.parent)
        self.reclaim()
        self.assertTrue(target.is_dir())

    def test_recency_window_can_be_configured(self):
        target = self.worktree("candidate")
        self.reclaim(recent_minutes=90)
        self.assertTrue(target.is_dir())
        self.reclaim(recent_minutes=45)
        self.assertFalse(target.exists())

    def test_open_handle_skips_cache(self):
        target = self.worktree("candidate")

        def runner(args, **kwargs):
            if args[0] == "lsof":
                return self.lsof_record(args, "5", target / "artifact")
            return self.run_command(args, **kwargs)

        self.reclaim(runner=runner)
        self.assertTrue(target.is_dir())

    def test_lsof_failure_or_timeout_skips_cache(self):
        target = self.worktree("candidate")
        failures = (
            subprocess.CompletedProcess([], 0, "p1\0\nfcwd\0n/\0\n", "lsof: permission denied"),
            subprocess.CompletedProcess([], 2, "p1\0\nfcwd\0n/\0\n", ""),
            subprocess.TimeoutExpired("lsof", 1),
            FileNotFoundError("lsof"),
        )
        for failure in failures:
            with self.subTest(failure=failure):
                def runner(args, **kwargs):
                    if args[0] == "lsof":
                        if isinstance(failure, Exception):
                            raise failure
                        return failure
                    return self.run_command(args, **kwargs)

                self.assertIn("lsof snapshot", self.reclaim(runner=runner))
                self.assertTrue(target.is_dir())

    def test_process_command_referencing_worktree_skips_cache(self):
        target = self.worktree("candidate")

        def runner(args, **kwargs):
            if args[0] == "ps":
                return subprocess.CompletedProcess(args, 0, f"cargo --manifest-path {target.parent}/Cargo.toml\n", "")
            return self.run_command(args, **kwargs)

        self.reclaim(runner=runner)
        self.assertTrue(target.is_dir())

    def test_empty_process_snapshot_skips_cache(self):
        target = self.worktree("candidate")

        def runner(args, **kwargs):
            if args[0] == "ps":
                return subprocess.CompletedProcess(args, 0, "", "")
            return self.run_command(args, **kwargs)

        output = self.reclaim(runner=runner)
        self.assertTrue(target.is_dir())
        self.assertIn("process snapshot empty", output)

    def test_dry_run_and_apply_select_the_same_qualifying_targets(self):
        target = self.worktree("candidate")
        rejected = self.worktree("recent")
        (rejected / "artifact").touch()
        dependency = target.parent / "node_modules"
        dependency.mkdir()
        dry_output = self.reclaim(apply=False)
        self.assertIn(str(target), dry_output)
        self.assertIn(f"Skipped {rejected}: recent write", dry_output)
        self.assertTrue(target.is_dir())
        apply_output = self.reclaim()
        self.assertIn(str(target), apply_output)
        self.assertIn(f"Skipped {rejected}: recent write", apply_output)
        self.assertFalse(target.exists())
        self.assertTrue(rejected.is_dir())
        self.assertTrue(dependency.is_dir())
        self.assertTrue((target.parent / "tracked").is_file())

    def test_recheck_detects_recent_write_during_size_measurement(self):
        target = self.worktree("candidate")
        with self.after_measurement(lambda: (target / "artifact").touch()):
            self.reclaim()
        self.assertTrue(target.is_dir())

    def test_recheck_detects_open_handle_during_size_measurement(self):
        target = self.worktree("candidate")
        observed = []

        def runner(args, **kwargs):
            if args[0] == "lsof":
                observed.append(args)
                if len(observed) > 1:
                    return self.lsof_record(args, "5", target / "artifact")
            return self.run_command(args, **kwargs)

        self.assertIn("open handle", self.reclaim(runner=runner))
        self.assertTrue(target.is_dir())

    def test_cwd_and_executable_paths_are_component_matched_in_one_dry_run_snapshot(self):
        cwd = self.worktree("cwd")
        executable = self.worktree("executable")
        sibling = self.worktree("exe")
        observed = []

        def runner(args, **kwargs):
            if args[0] == "lsof":
                observed.append(args)
                cwd_record = self.lsof_record(args, "cwd", cwd.parent).stdout
                exe_record = self.lsof_record(args, "txt", executable.parent / "tool").stdout
                return subprocess.CompletedProcess(args, 0, cwd_record + exe_record, "")
            return self.run_command(args, **kwargs)

        output = self.reclaim(apply=False, runner=runner)
        self.assertEqual(len(observed), 1)
        self.assertIn(f"Skipped {cwd}: process cwd", output)
        self.assertIn(f"Skipped {executable}: open handle", output)
        self.assertIn("Would reclaim", output)
        self.assertNotIn(f"Skipped {sibling}:", output)
        self.assertIn("  1 process cwd", output)
        self.assertIn("  1 open handle", output)

    def test_recent_write_during_final_snapshot_keeps_cache(self):
        target = self.worktree("candidate")
        observed = []

        def runner(args, **kwargs):
            if args[0] == "lsof":
                observed.append(args)
                if len(observed) > 1:
                    (target / "artifact").touch()
            return self.run_command(args, **kwargs)

        self.assertIn("recent write", self.reclaim(runner=runner))
        self.assertTrue(target.is_dir())

    def test_cross_device_target_is_skipped(self):
        target = self.worktree("candidate")
        real_stat = Path.stat

        def parent_on_other_device(path, *args, **kwargs):
            info = real_stat(path, *args, **kwargs)
            if path == target.parent:
                fields = list(info)
                fields[2] = info.st_dev + 1
                return os.stat_result(fields)
            return info

        with patch.object(Path, "stat", parent_on_other_device):
            self.reclaim()
        self.assertTrue(target.is_dir())

    def test_merged_pr_includes_local_head_after_remote_merge(self):
        target = self.worktree("landed", detached=False)
        pr = self.merge_branch(target)
        local = self.git(target.parent, "rev-parse", "HEAD")
        self.git(self.remote, "update-ref", "refs/heads/server-side", local)
        server = self.root / "server"
        self.git(self.root, "clone", "-b", "server-side", str(self.remote), str(server))
        self.git(server, "config", "user.name", "Cache Test")
        self.git(server, "config", "user.email", "cache-test@example.invalid")
        self.git(server, "config", "commit.gpgsign", "false")
        self.git(server, "merge", "--no-ff", "-m", "Merge main at GitHub", "origin/main")
        pr["headRefOid"] = self.git(server, "rev-parse", "HEAD")
        pr["number"] = 42
        self.git(server, "push", "origin", "HEAD:refs/pull/42/head")
        self.git(self.remote, "update-ref", "-d", "refs/heads/server-side")
        self.assertNotEqual(pr["headRefOid"], local)
        absent = subprocess.run(
            ["git", "cat-file", "-t", pr["headRefOid"]], cwd=self.main, capture_output=True,
        )
        self.assertNotEqual(absent.returncode, 0)

        self.reclaim()
        self.assertFalse(target.exists())

    def test_fork_pr_does_not_prove_same_named_branch_merged(self):
        target = self.worktree("candidate", detached=False)
        self.merge_branch(target)["isCrossRepository"] = True
        self.reclaim()
        self.assertTrue(target.is_dir())

    def test_ancestry_command_error_keeps_cache(self):
        target = self.worktree("candidate", detached=False)
        self.merge_branch(target)

        def runner(args, **kwargs):
            if args[:3] == ["git", "merge-base", "--is-ancestor"]:
                return subprocess.CompletedProcess(args, 128, "", "fatal: bad object")
            return self.run_command(args, **kwargs)

        output = self.reclaim(runner=runner)
        self.assertIn(f"Skipped {target}: PR head ancestry unavailable", output)
        self.assertTrue(target.is_dir())

    def test_successful_but_empty_or_malformed_lsof_snapshot_keeps_cache(self):
        target = self.worktree("candidate")
        for snapshot in ("", "p123\0\nn/without-a-descriptor\0\n"):
            with self.subTest(snapshot=snapshot):
                def runner(args, **kwargs):
                    if args[0] == "lsof":
                        return subprocess.CompletedProcess(args, 0, snapshot, "")
                    return self.run_command(args, **kwargs)

                output = self.reclaim(runner=runner)
                self.assertIn(f"Skipped {target}: lsof snapshot empty or malformed", output)
                self.assertTrue(target.is_dir())

    def test_lsof_local_snapshot_can_include_unnamed_descriptors(self):
        target = self.worktree("candidate")

        def runner(args, **kwargs):
            if args[0] == "lsof":
                output = "p123\0\nfcwd\0n/\0\nf12\0n\0\n"
                return subprocess.CompletedProcess(args, 0, output, "")
            return self.run_command(args, **kwargs)

        output = self.reclaim(apply=False, runner=runner)
        self.assertIn("Would reclaim", output)
        self.assertIn(str(target), output)
        self.assertTrue(target.is_dir())

    def test_cross_device_entry_inside_target_is_skipped(self):
        target = self.worktree("candidate")
        real_scandir = os.scandir

        def stat_on_other_device(*, follow_symlinks):
            info = (target / "artifact").lstat()
            return SimpleNamespace(
                st_dev=info.st_dev + 1, st_mode=info.st_mode, st_ino=info.st_ino,
                st_nlink=info.st_nlink, st_blocks=info.st_blocks,
            )

        def scandir(path):
            if path != target:
                return real_scandir(path)
            return nullcontext([SimpleNamespace(name="artifact", stat=stat_on_other_device)])

        with patch("reclaim_caches.os.scandir", side_effect=scandir):
            output = self.reclaim()
        self.assertIn(f"Skipped {target}: contains a different filesystem", output)
        self.assertTrue(target.is_dir())

    def test_nested_worktrees_keep_both_caches(self):
        outer = self.worktree("outer")
        inner = self.worktree("outer/target/inner")
        self.age(outer, *outer.rglob("*"))
        self.reclaim()
        self.assertTrue(outer.is_dir())
        self.assertTrue(inner.is_dir())

    def test_worktree_below_node_modules_keeps_cache(self):
        target = self.worktree("vendor/node_modules/checkout")
        self.reclaim()
        self.assertTrue(target.is_dir())

    def test_apply_refuses_symlink_unsafe_rmtree(self):
        target = self.worktree("candidate")
        with patch.object(shutil.rmtree, "avoids_symlink_attacks", False):
            self.reclaim(expected_status=1)
        self.assertTrue(target.is_dir())

    def test_ref_switch_before_initial_check_keeps_cache(self):
        target = self.worktree("candidate")

        def runner(args, **kwargs):
            result = self.run_command(args, **kwargs)
            if args[:3] == ["git", "worktree", "list"]:
                self.git(target.parent, "switch", "-c", "local")
            return result

        self.reclaim(runner=runner)
        self.assertTrue(target.is_dir())

    def test_ref_switch_during_measurement_keeps_cache(self):
        target = self.worktree("candidate")
        with self.after_measurement(
            lambda: self.git(target.parent, "commit", "--allow-empty", "-m", "New detached HEAD"),
        ):
            self.reclaim()
        self.assertTrue(target.is_dir())

    def replace_cache(self, target):
        target.rename(self.root / "old-target")
        self.make_cache(target.parent)

    def test_dry_run_skips_target_replaced_during_measurement(self):
        target = self.worktree("candidate")
        with self.after_measurement(lambda: self.replace_cache(target)):
            output = self.reclaim(apply=False)
        self.assertIn(f"Skipped {target}: target changed", output)
        self.assertTrue(target.is_dir())

    def test_apply_skips_target_replaced_at_parent_open(self):
        target = self.worktree("candidate")
        real_open = os.open

        def open_path(path, *args, **kwargs):
            if path == target.parent and args[0] & os.O_NOFOLLOW:
                self.replace_cache(target)
            return real_open(path, *args, **kwargs)

        with patch("reclaim_caches.os.open", side_effect=open_path):
            self.reclaim()
        self.assertTrue(target.is_dir())
        self.assertTrue((self.root / "old-target").is_dir())

    def test_apply_removes_renamed_cache_and_preserves_recreated_target(self):
        target = self.worktree("candidate")
        real_rmtree = shutil.rmtree

        def recreate_then_delete(path, *, dir_fd=None):
            self.assertEqual(path, f".target-reclaim-{os.getpid()}")
            self.assertFalse(target.exists())
            self.make_cache(target.parent)
            return real_rmtree(path, dir_fd=dir_fd)

        recreate_then_delete.avoids_symlink_attacks = True
        with patch("reclaim_caches.shutil.rmtree", recreate_then_delete):
            self.reclaim()
        self.assertTrue(target.is_dir())
        self.assertFalse(target.with_name(f".target-reclaim-{os.getpid()}").exists())

    def test_failed_rename_removes_empty_reservation(self):
        target = self.worktree("candidate")
        with patch("reclaim_caches.os.rename", side_effect=OSError("rename failed")):
            output = self.reclaim(expected_status=1)
        self.assertIn("rename failed", output)
        self.assertTrue(target.is_dir())
        self.assertEqual(list(target.parent.glob(".target-reclaim-*")), [])

    def test_wrong_inode_after_rename_is_kept_and_reported(self):
        target = self.worktree("candidate")
        stash = target.with_name(f".target-reclaim-{os.getpid()}")
        real_stat = os.stat
        mismatch_reported = False

        def wrong_inode(path, *args, **kwargs):
            nonlocal mismatch_reported
            info = real_stat(path, *args, **kwargs)
            if not mismatch_reported and path == stash.name and kwargs.get("dir_fd") is not None:
                mismatch_reported = True
                fields = list(info)
                fields[1] = info.st_ino + 1
                return os.stat_result(fields)
            return info

        with patch("reclaim_caches.os.stat", side_effect=wrong_inode):
            output = self.reclaim(expected_status=1)
        self.assertIn("target changed during rename", output)
        self.assertIn(f"kept {stash}", output)
        self.assertFalse(target.exists())
        self.assertTrue((stash / "artifact").is_file())

    def test_partial_rmtree_failure_is_reported_and_recovered(self):
        target = self.worktree("candidate")
        stash = target.with_name(f".target-reclaim-{os.getpid()}")
        (target / "partial").touch()
        self.age(target, target / "partial")

        def fail_after_removing_one_file(path, *, dir_fd=None):
            (target.parent / path / "partial").unlink()
            raise OSError("partial removal")

        fail_after_removing_one_file.avoids_symlink_attacks = True
        with patch("reclaim_caches.shutil.rmtree", fail_after_removing_one_file):
            failed = self.reclaim(expected_status=1)
        self.assertIn(f"kept {stash}", failed)
        self.assertFalse(target.exists())
        self.assertTrue((stash / "artifact").is_file())
        # This checkout predates the ignore rule and partial removal updated the mtime.
        self.assertIn(stash.name, self.git(stash.parent, "status", "--porcelain"))
        preview = self.reclaim(apply=False)
        self.assertIn("Would reclaim", preview)
        self.assertIn(str(stash), preview)
        self.assertTrue(stash.is_dir())
        self.assertIn(str(stash), self.reclaim())
        self.assertFalse(stash.exists())

    def test_recovery_stash_with_node_modules_is_kept(self):
        target = self.worktree("candidate")
        stash = target.with_name(".target-reclaim-42")
        target.rename(stash)
        (stash / "node_modules").mkdir()
        output = self.reclaim()
        self.assertIn(f"Skipped {stash}: contains node_modules", output)
        self.assertTrue((stash / "node_modules").is_dir())

    def test_ignored_non_pid_directory_is_not_a_recovery_candidate(self):
        target = self.worktree("candidate")
        notes = target.with_name(".target-reclaim-notes")
        target.rename(notes)
        todo = notes / "todo.txt"
        todo.write_text("keep my notes")
        # Older checkouts can still have the broad ignore rule.
        with (self.main / ".git" / "info" / "exclude").open("a") as exclusions:
            exclusions.write("\n/.target-reclaim-*\n")
        self.assertEqual(self.git(notes.parent, "status", "--porcelain"), "")
        self.reclaim()
        self.assertTrue(todo.is_file())
        self.assertEqual(todo.read_text(), "keep my notes")

    def test_untracked_non_pid_directory_keeps_detached_cache(self):
        target = self.worktree("candidate")
        notes = target.with_name(".target-reclaim-42-notes")
        notes.mkdir()
        (notes / "todo.txt").touch()
        output = self.reclaim()
        self.assertIn(f"Skipped {target}: dirty detached worktree", output)
        self.assertTrue(target.is_dir())

    def test_recovery_stash_on_remote_branch_is_kept(self):
        target = self.worktree("candidate", detached=False)
        self.merge_branch(target)
        self.git(target.parent, "push", "origin", "candidate")
        stash = target.with_name(".target-reclaim-42")
        target.rename(stash)
        output = self.reclaim()
        self.assertIn(f"Skipped {stash}: remote branch still exists", output)
        self.assertTrue((stash / "artifact").is_file())

    def test_recovery_stash_busy_on_initial_snapshot_is_skipped_in_dry_run(self):
        target = self.worktree("candidate")
        stash = target.with_name(".target-reclaim-42")
        target.rename(stash)
        idle_output = self.reclaim(apply=False)
        self.assertRegex(idle_output, rf"(?m)^Would reclaim .*: {re.escape(str(stash))}$")

        def runner(args, **kwargs):
            if args[0] == "lsof":
                return self.lsof_record(args, "5", stash / "artifact")
            return self.run_command(args, **kwargs)

        output = self.reclaim(apply=False, runner=runner)
        self.assertIn(f"Skipped {stash}: open handle", output)
        self.assertNotIn("Would reclaim", output)
        self.assertEqual((stash / "artifact").read_text(), "binary")

    def test_recovery_stash_busy_on_second_snapshot_is_kept(self):
        target = self.worktree("candidate")
        stash = target.with_name(".target-reclaim-42")
        target.rename(stash)
        snapshots = 0

        def runner(args, **kwargs):
            nonlocal snapshots
            if args[0] == "lsof":
                snapshots += 1
                if snapshots == 2:
                    return self.lsof_record(args, "5", stash / "artifact")
            return self.run_command(args, **kwargs)

        output = self.reclaim(runner=runner)
        self.assertIn(f"Skipped {stash}: open handle", output)
        self.assertTrue((stash / "artifact").is_file())

    def test_untracked_file_keeps_detached_cache(self):
        target = self.worktree("candidate")
        (target.parent / "draft.txt").touch()
        output = self.reclaim()
        self.assertIn(f"Skipped {target}: dirty detached worktree", output)
        self.assertTrue((target / "artifact").is_file())

    def test_untracked_numbered_reclaim_file_keeps_detached_cache(self):
        target = self.worktree("candidate")
        clean_output = self.reclaim(apply=False)
        self.assertRegex(clean_output, rf"(?m)^Would reclaim .*: {re.escape(str(target))}$")
        notes = target.with_name(".target-reclaim-7")
        notes.write_text("keep my notes")

        output = self.reclaim(apply=False)
        self.assertIn(f"Skipped {target}: dirty detached worktree", output)
        self.assertNotIn("Would reclaim", output)
        self.assertEqual((target / "artifact").read_text(), "binary")
        self.assertEqual(notes.read_text(), "keep my notes")

    @unittest.skipUnless(sys.platform == "darwin", "requires macOS F_GETPATH")
    def test_wrong_case_registered_worktree_keeps_cache(self):
        target = self.worktree("MixedCase")
        wrong_case = self.root / "mixedcase"
        if not wrong_case.is_dir():
            self.skipTest("requires a case-insensitive volume")
        gitdir = Path(self.git(target.parent, "rev-parse", "--absolute-git-dir"))
        (gitdir / "gitdir").write_text(f"{wrong_case / '.git'}\n")
        self.assertIn(f"worktree {wrong_case}\n", self.git(self.main, "worktree", "list", "--porcelain"))
        output = self.reclaim()
        self.assertIn(f"Skipped {wrong_case / 'target'}: non-canonical path", output)
        self.assertTrue(target.is_dir())

    def test_cli_and_make_accept_only_explicit_apply(self):
        target = self.worktree("candidate")
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for name, body in {
            "lsof": "printf 'p1\\000\\nfcwd\\000n/\\000\\n'\n",
            "ps": "printf 'logd\\n'\n",
        }.items():
            shim = bin_dir / name
            shim.write_text("#!/bin/sh\n" + body)
            shim.chmod(0o755)
        env = dict(os.environ, PATH=f"{bin_dir}:{os.environ['PATH']}")

        def cli(*args, **overrides):
            return subprocess.run(
                args, cwd=self.main, env=env | overrides, text=True, capture_output=True, check=True,
            ).stdout

        for value in ("", "0", "yes"):
            with self.subTest(value=value):
                output = cli(sys.executable, "-B", str(SCRIPT), "reclaim-caches", f"--apply={value}")
                self.assertIn("Would reclaim", output)
                self.assertTrue(target.is_dir())

        (self.main / "scripts").mkdir()
        shutil.copyfile(SCRIPT, self.main / "scripts" / SCRIPT.name)
        shutil.copyfile(SCRIPT.parents[1] / "Makefile", self.main / "Makefile")
        output = cli("make", "reclaim-caches", RECLAIM_APPLY="1", APPLY="1")
        self.assertIn("Would reclaim", output)
        self.assertTrue(target.is_dir())
        output = cli("make", "reclaim-caches", 'RECLAIM_APPLY=yes" --apply=1 #')
        self.assertIn("Would reclaim", output)
        self.assertTrue(target.is_dir())
        for target_name, value in (
            ("reclaim-caches", 'RECENT_MINUTES=45" --apply="1'),
            ("disk-check", 'MIN_GIB=20" --min-gib="0'),
        ):
            with self.subTest(value=value):
                result = subprocess.run(
                    ["make", target_name, value], cwd=self.main, env=env,
                    text=True, capture_output=True,
                )
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertTrue(target.is_dir())
        cli("make", "reclaim-caches", "RECLAIM_APPLY=1")
        self.assertFalse(target.exists())


class CacheIdentityTests(unittest.TestCase):
    def test_measurement_counts_hard_linked_blocks_once(self):
        from reclaim_caches import measure_cache

        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory).resolve()
            artifact = target / "artifact"
            artifact.write_bytes(os.urandom(16384))
            os.link(artifact, target / "second-link")
            info = target.lstat()
            expected = (info.st_blocks + artifact.lstat().st_blocks) * 512
            self.assertEqual(measure_cache(target, info.st_dev), (expected, None))

    def test_measurement_sums_allocated_blocks_without_following_symlinks(self):
        from reclaim_caches import measure_cache

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            target = root / "target"
            target.mkdir()
            external = root / "external"
            external.mkdir()
            (external / "file").write_bytes(os.urandom(16384))
            artifact = target / "artifact"
            with artifact.open("wb") as file:
                file.truncate(2 * 1024**3)
            link = target / "link"
            link.symlink_to(external, target_is_directory=True)
            paths = (target, artifact, link)
            expected = sum(path.lstat().st_blocks for path in paths) * 512
            self.assertEqual(measure_cache(target, target.lstat().st_dev), (expected, None))

    def test_rejects_directory_under_symlinked_parent(self):
        from reclaim_caches import cache_identity

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            real = root / "real"
            (real / "target").mkdir(parents=True)
            alias = root / "alias"
            alias.symlink_to(real, target_is_directory=True)
            self.assertIsNone(cache_identity(alias / "target"))

    def test_rejects_canonical_non_directory(self):
        from reclaim_caches import cache_identity

        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory).resolve() / "target"
            target.touch()
            self.assertIsNone(cache_identity(target))
