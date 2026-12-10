"""Offline behavior checks for local benchmark admission and evidence."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import quiet_host


class ProcessTests(unittest.TestCase):
    def test_workloads_are_found_without_a_worktree_filter(self):
        found = quiet_host.relevant_processes("""
  10   1 S /usr/bin/cargo test -p elsewhere
  11   1 R+ /home/runner/.rustup/toolchains/stable/bin/rustc --crate-name different
  12   1 S /work/other lane/target/release/deps/rt_workers-c3b81c197a43dffd --wake-latency
  13   1 Sl /usr/bin/node /work/elsewhere/node_modules/.bin/playwright test
  14   1 S node /work/other lane/node_modules/playwright/lib/worker/workerMain.js
  15   1 S npm run e2e
  16   1 S npm exec playwright test --project=webkit
  17   1 Sl /usr/bin/node /work/elsewhere/node_modules/vitest/vitest.mjs --run src/roll/budgets.test.ts
  18   1 S /home/runner/.cache/ms-playwright/chromium_headless_shell-1234/chrome-linux/headless_shell
  19   1 S /Users/me/Library/Caches/ms-playwright/webkit-1234/Playwright.app/Contents/MacOS/Playwright
  20   1 S python3 -B /work/other lane/scripts/quiet_host.py --snapshot trace -- custom-runner
  21   1 S /usr/bin/cargo-nextest nextest run
  22   1 S /usr/bin/node /work/elsewhere/node_modules/.bin/vitest bench --run
  23   1 S make -C /work/elsewhere bench-mixer
  24   1 S /opt/homebrew/bin/uv run --with pytest-playwright pytest tests/browser
  25   1 S /usr/bin/node /work/elsewhere/node_modules/.bin/cypress run
  26   1 S /usr/bin/node /work/elsewhere/node_modules/playwright/lib/worker/workerProcessEntry.js
  27   1 S /usr/bin/node /work/elsewhere/node_modules/playwright/lib/loader/loaderProcessEntry.js
  28   1 S npm exec -- playwright test
  29   1 S /bin/sh /work/elsewhere/node_modules/playwright-core/.local-browsers/webkit-1234/pw_run.sh
  30   1 S node /work/elsewhere/scripts/grid-budget.mjs
  31   1 S python3 -B /work/elsewhere/scripts/qa-roll-check.py
  32   1 S /work/elsewhere/custom-cache/release/deps/future-bench-0123456789abcdef --bench
  33   1 S /opt/homebrew/Cellar/python@3.14/3.14.7/Frameworks/Python.framework/Versions/3.14/Resources/Python.app/Contents/MacOS/Python -B /work/other lane/scripts/quiet_host.py --snapshot t -- x
  34   1 S /Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python -B /work/elsewhere/scripts/qa-roll-check.py
  35   1 S /opt/homebrew/bin/Python3 -B /work/other lane/scripts/capture-instruction-profiles.py
  36   1 S /usr/bin/gungraun-runner
  37   1 S /opt/homebrew/bin/hyperfine --warmup 3
""", 100)
        self.assertEqual([process.pid for process in found], list(range(10, 38)))

    def test_only_active_relevant_processes_outside_own_ancestry_count(self):
        found = quiet_host.relevant_processes("""
  10   2 S python3 -B scripts/quiet_host.py --snapshot trace -- custom-runner
   2   3 S make bench-song
   3   1 S cargo run -p unrelated-parent
   4   1 Z /usr/bin/cargo build
   5   1 S /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-pipe
   6   1 S /usr/lib/chromium/chromium https://playwright.dev/
   7   1 S node /work/elsewhere/editor.js README-playwright.md
   8   1 S npm test
   9   1 S /usr/bin/python3 /work/elsewhere/logs.py npm run e2e
  11   1 S /usr/bin/node /work/elsewhere/node_modules/.bin/vitest --run src/utils.test.ts
  12   1 S /usr/bin/node /work/elsewhere/node_modules/.bin/playwright install chromium
  13   3 S /usr/bin/cargo build -p sibling
  14   1 S /usr/bin/cat /tmp/ms-playwright/chrome-linux/headless_shell
  15   1 S /usr/bin/ls /tmp/target/release/deps/render-c3b81c197a43dffd
  16   1 S node /tmp/editor.js /tmp/node_modules/.bin/playwright test
""", 10)
        self.assertEqual([process.pid for process in found], [13])


class CommandTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = root = Path(temporary.name)
        repo = Path(__file__).resolve().parents[1]
        (root / "scripts").mkdir()
        (root / "app/ui").mkdir(parents=True)
        for source in ("Makefile", "scripts/quiet_host.py"):
            shutil.copyfile(repo / source, root / source)

        fake_bin = root / "bin"
        fake_bin.mkdir()
        (root / ".cargo/bin").mkdir(parents=True)
        self.executable(fake_bin / "ps", 'cat "$FIXTURE_PROCESSES"\n')
        self.executable(fake_bin / "npm", '''
printf '%s\n' "$GROOVIQ_ROLL_PERF" "$@" >> "$FIXTURE_CALLS"
cd app/ui
for arg do
    case "$arg" in
        --outputFile.json=*)
            report=${arg#--outputFile.json=}
            mkdir -p "$(dirname "$report")"
            printf '%s\n' '{"fake":true}' > "$report"
            ;;
    esac
done
''')
        self.executable(root / ".cargo/bin/cargo", 'printf "%s\\n" "$@" >> "$FIXTURE_CALLS"\n')
        # Replace the OS load query in subprocesses while the real wrapper runs.
        (fake_bin / "sitecustomize.py").write_text("""
import os
loads = iter(os.environ['FIXTURE_LOADS'].split(','))
def fake_load():
    value = next(loads)
    if value == 'error':
        raise OSError('fixture load unavailable')
    return (float(value), 0.0, 0.0)
os.getloadavg = fake_load
""", encoding="utf-8")
        self.processes = root / "processes"
        self.processes.write_text("21 1 S /usr/bin/unrelated\n", encoding="utf-8")
        self.calls = root / "calls"
        self.env = os.environ.copy()
        for name in ("CI", "GITHUB_ACTIONS", "MAKEFLAGS", "MAKEOVERRIDES", "ROLL_TIMING_REPORT",
                     "QUIET_HOST_SNAPSHOT", "QUIET_HOST_MAX_LOAD", "PYTHONSAFEPATH"):
            self.env.pop(name, None)
        self.env.update(HOME=str(root), PATH=f"{fake_bin}{os.pathsep}{os.environ['PATH']}",
                        PYTHONPATH=str(fake_bin), PYTHONDONTWRITEBYTECODE="1",
                        FIXTURE_PROCESSES=str(self.processes), FIXTURE_CALLS=str(self.calls),
                        FIXTURE_LOADS="4,4")

    @staticmethod
    def executable(path, command):
        path.write_text("#!/bin/sh\nset -eu\n" + command, encoding="utf-8")
        path.chmod(0o700)

    def invoke(self, *args, **env):
        return subprocess.run(args, cwd=self.root, env={**self.env, **env},
                              capture_output=True, text=True, timeout=10)

    def guard(self, snapshot, *child, **env):
        return self.invoke(sys.executable, "-B", "scripts/quiet_host.py",
                           "--snapshot", str(snapshot), "--", *child, **env)

    def test_rejected_new_report_creates_no_output_directories(self):
        report = self.root / "new directory/report.json"
        snapshot = self.root / "separate directory/host.jsonl"
        result = self.invoke("make", "bench-roll-operations", ROLL_TIMING_REPORT=str(report),
                             QUIET_HOST_SNAPSHOT=str(snapshot), FIXTURE_LOADS="4.01")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("load", result.stderr)
        self.assertFalse(report.parent.exists())
        self.assertFalse(snapshot.parent.exists())
        self.assertFalse(self.calls.exists())

    def test_rejected_process_preserves_existing_report_and_snapshot(self):
        report = self.root / "last report.json"
        snapshot = self.root / "last report.json.quiet-host.jsonl"
        report.write_bytes(b"previous report\n")
        snapshot.write_bytes(b"previous snapshot\n")
        self.processes.write_text("42 1 S node /other-lane/node_modules/.bin/playwright test\n",
                                  encoding="utf-8")
        result = self.invoke("make", "bench-roll-operations", ROLL_TIMING_REPORT=str(report))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("42", result.stderr)
        self.assertIn("playwright", result.stderr)
        self.assertEqual(report.read_bytes(), b"previous report\n")
        self.assertEqual(snapshot.read_bytes(), b"previous snapshot\n")
        self.assertFalse(self.calls.exists())

    def test_invalid_load_or_process_input_refuses_without_side_effects(self):
        snapshot = self.root / "new output/host.jsonl"
        bad_inputs = (
            {"QUIET_HOST_MAX_LOAD": ""},
            {"QUIET_HOST_MAX_LOAD": "bad"},
            {"QUIET_HOST_MAX_LOAD": "nan"},
            {"QUIET_HOST_MAX_LOAD": "inf"},
            {"QUIET_HOST_MAX_LOAD": "-1"},
            {"FIXTURE_LOADS": "nan"},
            {"FIXTURE_LOADS": "-1"},
            {"FIXTURE_LOADS": "error"},
        )
        for env in bad_inputs:
            with self.subTest(env=env):
                result = self.guard(snapshot, "true", **env)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("load", result.stderr.lower())
                self.assertFalse(snapshot.parent.exists())
        self.processes.write_text("broken process fixture\n", encoding="utf-8")
        result = self.guard(snapshot, "true")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("process", result.stderr)
        self.assertFalse(snapshot.parent.exists())

    def test_start_at_threshold_then_records_later_contention_and_keeps_child_status(self):
        snapshot = self.root / "capture trace/host.jsonl"
        child = '''
test -f "$1" || exit 99
printf '%s' "$2"
printf 'child error\n' >&2
printf 'called\n' >> "$FIXTURE_CALLS"
printf '55 1 S /other-lane/target/release/deps/song_export-c3b81c197a43dffd --bench\n' > "$FIXTURE_PROCESSES"
exit 19
'''
        result = self.guard(snapshot, "sh", "-ec", child, "fixture", str(snapshot),
                            "spaces ; literal", FIXTURE_LOADS="4,9")
        self.assertEqual(result.returncode, 19, result.stderr)
        self.assertEqual(result.stdout, "spaces ; literal")
        self.assertIn("child error\n", result.stderr)
        self.assertEqual(self.calls.read_text(), "called\n")
        start, end = [json.loads(line) for line in snapshot.read_text().splitlines()]
        self.assertEqual((start["phase"], start["load_1m"], start["processes"]), ("start", 4, []))
        self.assertEqual((end["phase"], end["load_1m"], end["child_status"]), ("end", 9, 19))
        self.assertEqual([process["pid"] for process in end["processes"]], [55])

    def test_end_observation_failure_is_advisory_for_successful_child(self):
        snapshot = self.root / "host.jsonl"
        result = self.guard(snapshot, "true", FIXTURE_LOADS="4,error")
        self.assertEqual(result.returncode, 0, result.stderr)
        start, end = [json.loads(line) for line in snapshot.read_text().splitlines()]
        self.assertEqual((start["phase"], end["phase"], end["child_status"]), ("start", "end", 0))
        self.assertIn("fixture load unavailable", end["error"])

    def test_missing_child_gets_an_end_record(self):
        snapshot = self.root / "host.jsonl"
        result = self.guard(snapshot, "./missing-command")
        self.assertEqual(result.returncode, 127, result.stderr)
        start, end = [json.loads(line) for line in snapshot.read_text().splitlines()]
        self.assertEqual((start["phase"], end["phase"], end["child_status"]), ("start", "end", 127))

    def test_signaled_child_gets_an_end_record_with_shell_status(self):
        snapshot = self.root / "host.jsonl"
        result = self.guard(snapshot, "sh", "-c", 'kill -TERM "$$"')
        self.assertEqual(result.returncode, 143, result.stderr)
        end = json.loads(snapshot.read_text().splitlines()[1])
        self.assertEqual(end["child_status"], 143)

    def test_interrupted_child_still_gets_an_end_record(self):
        snapshot = self.root / "host.jsonl"
        with (
            patch.object(quiet_host, "observe", side_effect=[
                {"phase": "start", "load_1m": 3, "processes": []},
                {"phase": "end", "load_1m": 5, "processes": []},
            ]),
            patch.object(quiet_host.subprocess, "run", side_effect=KeyboardInterrupt),
        ):
            self.assertEqual(quiet_host.run_guarded(["true"], snapshot, 4), 130)
        start, end = [json.loads(line) for line in snapshot.read_text().splitlines()]
        self.assertEqual((start["phase"], end["phase"], end["child_status"]), ("start", "end", 130))

    def test_all_bench_recipes_admit_once_and_store_expected_sidecars(self):
        report = self.root / "roll results/report.json"
        for target, path, extra_args, env, expected in (
            ("bench-song", self.root / "target/bench-song.quiet-host.jsonl", (), {},
             ["bench", "-p", "grooviq-golden", "--bench", "song_export"]),
            ("bench-rt-workers", self.root / "target/bench-rt-workers.quiet-host.jsonl",
             ("ARGS=--idle-cpu=2",), {},
             ["bench", "-p", "grooviq-engine", "--bench", "rt_workers", "--", "--idle-cpu=2"]),
            ("bench-roll-operations", Path(f"{report}.quiet-host.jsonl"), (),
             {"ROLL_TIMING_REPORT": str(report)},
             ["1", "--prefix", "app/ui", "test", "--", "--run", "src/roll/budgets.test.ts",
              "--maxWorkers=1", "--disableConsoleIntercept", "--reporter=default",
              "--reporter=json", f"--outputFile.json={report}"]),
        ):
            with self.subTest(target=target):
                result = self.invoke("make", "--silent", target, *extra_args, **env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.calls.read_text().splitlines(), expected)
                self.calls.unlink()
                self.assertEqual([json.loads(line)["phase"] for line in path.read_text().splitlines()],
                                 ["start", "end"])
        self.assertEqual(json.loads(report.read_text()), {"fake": True})

    def test_roll_relative_report_gets_a_snapshot_in_the_report_directory(self):
        relative = "roll results/report.json"
        result = self.invoke("make", "--silent", "bench-roll-operations", ROLL_TIMING_REPORT=relative)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / "app/ui" / relative).is_file())
        self.assertTrue((self.root / "app/ui" / f"{relative}.quiet-host.jsonl").is_file())

    def test_make_quiet_host_exercises_custom_limit_and_command(self):
        result = self.invoke("make", "--silent", "quiet-host", "ARGS=printf '%s' 'custom command'",
                             QUIET_HOST_MAX_LOAD="5", FIXTURE_LOADS="5,5")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "custom command")
        self.assertTrue((self.root / "target/quiet-host.jsonl").is_file())

    def test_hosted_make_recipes_bypass_guard_and_keep_existing_outputs(self):
        report = self.root / "existing roll report.json"
        for target, env in (
            ("bench-song", {}),
            ("bench-rt-workers", {}),
            ("bench-roll-operations", {"ROLL_TIMING_REPORT": str(report)}),
        ):
            with self.subTest(target=target):
                result = self.invoke("make", "--silent", target, CI="true", GITHUB_ACTIONS="true",
                                     FIXTURE_LOADS="error", **env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(self.calls.is_file())
                self.calls.unlink()
                self.assertFalse(list(self.root.rglob("*.jsonl")))
                if target == "bench-roll-operations":
                    self.assertEqual(json.loads(report.read_text()), {"fake": True})


if __name__ == "__main__":
    unittest.main()
