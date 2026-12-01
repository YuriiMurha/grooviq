import importlib.util
import json
import io
import shutil
import os
from pathlib import Path
import select
import subprocess
import signal
import sys
import time
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('capture', Path(__file__).with_name('capture-instruction-profiles.py'))
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)


class ProcessSettlementTests(unittest.TestCase):
    def test_killpg_permission_error_allows_zombie_only_group(self):
        process = Mock(pid=123)
        with patch.object(c.sys, 'platform', 'darwin'), \
                patch.object(c.os, 'killpg', side_effect=[None, PermissionError(1, 'Operation not permitted')]), \
                patch.object(c.os, 'waitpid', side_effect=ChildProcessError), \
                patch.object(c.subprocess, 'check_output', return_value=' 123 Z+\n 456 S\n'):
            c.reap_group(process)
        process.wait.assert_called_with(timeout=2)

    def test_killpg_permission_error_waits_for_exiting_group(self):
        process = Mock(pid=123)
        with patch.object(c.sys, 'platform', 'darwin'), \
                patch.object(c.os, 'killpg', side_effect=[None, PermissionError(1, 'Operation not permitted')]), \
                patch.object(c.os, 'waitpid', side_effect=ChildProcessError), \
                patch.object(c.subprocess, 'check_output', side_effect=[' 123 ?E\n', ' 123 Z\n']) as ps:
            c.reap_group(process)
        self.assertEqual(ps.call_count, 2)

    def test_killpg_permission_error_rejects_exiting_group_at_deadline(self):
        process = Mock(pid=123)
        denied = PermissionError(1, 'Operation not permitted')
        with patch.object(c.sys, 'platform', 'darwin'), \
                patch.object(c.os, 'killpg', side_effect=[None, denied]), \
                patch.object(c.os, 'waitpid', side_effect=ChildProcessError), \
                patch.object(c.time, 'monotonic', side_effect=[0, .5, 2, 2]), \
                patch.object(c.time, 'sleep'), \
                patch.object(c.subprocess, 'check_output', return_value=' 123 ?E\n') as ps:
            with self.assertRaises(PermissionError) as raised:
                c.reap_group(process)
        self.assertIs(raised.exception, denied)
        ps.assert_called_once()

    def test_killpg_permission_error_rejects_live_group_member(self):
        process = Mock(pid=123)
        denied = PermissionError(1, 'Operation not permitted')
        with patch.object(c.sys, 'platform', 'darwin'), \
                patch.object(c.os, 'killpg', side_effect=[None, denied]), \
                patch.object(c.time, 'monotonic', side_effect=[0, .5, 1, 2]), \
                patch.object(c.time, 'sleep'), \
                patch.object(c.subprocess, 'check_output', return_value=' 123 Z\n 123 S\n') as ps:
            with self.assertRaises(PermissionError) as raised:
                c.reap_group(process)
        self.assertIs(raised.exception, denied)
        ps.assert_called_once()


class CaptureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        self.git('init', '-q')
        self.git('config', 'user.email', 'fixture@example.invalid')
        self.git('config', 'user.name', 'Fixture')
        (self.repo / 'workload').write_text('fixed workload')
        (self.repo / 'Cargo.lock').write_text('base lock')
        (self.repo / 'tests/golden/samples').mkdir(parents=True)
        (self.repo / 'tests/golden/samples/sample').write_text('owned fixture')
        self.git('add', '.')
        self.git('commit', '-qm', 'base')
        self.base = self.git('rev-parse', 'HEAD')
        (self.repo / 'Cargo.lock').write_text('head lock')
        self.git('add', 'Cargo.lock')
        self.git('commit', '-qm', 'head')
        self.head = self.git('rev-parse', 'HEAD')
        self.branch = self.git('branch', '--show-current')
        for name, value in [('BASE', self.base), ('HEAD', self.head), ('PINS', {'workload': self.git('rev-parse', 'HEAD:workload')})]:
            p = patch.object(c, name, value)
            p.start()
            self.addCleanup(p.stop)
        for name, value in [('system', 'Linux'), ('machine', 'x86_64')]:
            p = patch.object(c.platform, name, return_value=value)
            p.start()
            self.addCleanup(p.stop)
        self.out = self.root / 'evidence'
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.mode = self.root / 'mode'
        self.mode.write_text('regress')
        # Every measurement/build boundary is an actual native child process, never Cargo.
        runner = '''#!/usr/bin/env python3
import json, os, pathlib, sys, time
root = pathlib.Path(__file__).resolve().parent.parent
mode = (root / 'mode').read_text()
if mode == 'tracking' and os.environ.get('RUNNER_TRACKING_ID') != 'fixture-tracking': sys.exit(98)
name = pathlib.Path(sys.argv[0]).name
target = pathlib.Path(os.environ.get('CARGO_TARGET_DIR', root / 'unused'))
if name == 'rustc': print('rustc 1.100.0 0ef1bc386059596dada8fb65b50425aab2ea637a')
elif name == 'gungraun-runner': print('gungraun-runner 0.20.0')
elif name == 'valgrind':
 if mode == 'tool-failure':
  print('fixture tool diagnostic', file=sys.stderr)
  sys.exit(23)
 print('valgrind-3.22.0')
elif name == 'cargo':
 if '-V' in sys.argv: print('cargo 1.100.0')
 else:
  if mode == 'compile': sys.exit(101)
  exe = target / 'harness'
  exe.write_bytes(pathlib.Path(__file__).read_bytes()); exe.chmod(0o700)
  print(json.dumps({'reason':'compiler-artifact','target':{'name':'instructions'},'executable':str(exe)}))
elif name == 'harness':
 # Gungraun 0.20 defaults direct launches without Cargo's --bench marker to
 # successful test mode: no Valgrind, metrics or output files (runner/meta.rs).
 if '--bench' not in sys.argv or mode == 'no-measurements': sys.exit(0)
 head = '--baseline=base' in sys.argv
 # Verify BASE evidence was saved before HEAD can overwrite its binary.
 evidence = root / 'evidence/base/binary-0'
 if head and not evidence.exists(): sys.exit(77)
 if head and mode == 'crash': sys.exit(101)
 binary = target / 'build/pkg/out/exact-binary'
 binary.parent.mkdir(parents=True, exist_ok=True)
 binary.write_bytes(b'\\x7fELF' + (b'HEAD' if head else b'BASE'))
 for case in ('voices_16','init_4','dark_pad_4','drums_4ch','beat_16ch'):
  if head and mode == 'missing' and case == 'beat_16ch': continue
  p = target / case / ('callgrind.case.out' if head else 'callgrind.case.out.base@base')
  p.parent.mkdir(exist_ok=True)
  cmd = binary if mode != 'wrongbinary' else root / 'outside'
  p.write_text(f'cmd: {cmd}\\nevents: Ir\\nsummary: {0 if mode == "zero" else 42}\\n')
  if mode == 'stale': os.utime(p, ns=(1,1))
 sys.exit(3 if head else 0)
else: print('annotation / symbols')
'''
        # harness resolves root through a symlink-free target location, so embed fixture root.
        runner = runner.replace("root = pathlib.Path(__file__).resolve().parent.parent", f"root = pathlib.Path({str(self.root)!r})")
        for tool in ('cargo', 'rustc', 'gungraun-runner', 'valgrind', 'dpkg-query', 'nm', 'objdump', 'callgrind_annotate'):
            p = self.bin / tool
            p.write_text(runner)
            p.chmod(0o700)
        p = patch.dict(os.environ, {'PATH': str(self.bin) + os.pathsep + os.environ['PATH']})
        p.start()
        self.addCleanup(p.stop)

    def git(self, *args):
        return subprocess.check_output(['git', *args], cwd=self.repo).decode().strip()

    def capture(self):
        return c.capture(self.repo, self.base, self.head, self.out)

    def test_invalid_options_execute_nothing(self):
        with patch.object(c, 'run', side_effect=AssertionError('process invoked')):
            for value in (';touch /tmp/no', 'a'*39, '--help'):
                with self.assertRaises(c.CaptureError):
                    c.validate(self.repo, value, self.head, self.out)
        self.assertFalse(self.out.exists())

    def test_dirty_and_workload_guard(self):
        (self.repo / 'stray').write_text('preserve')
        with self.assertRaises(c.CaptureError): self.capture()
        self.assertEqual((self.repo / 'stray').read_text(), 'preserve')
        (self.repo / 'stray').unlink()
        with patch.object(c, 'PINS', {'workload': '0'*40}):
            with self.assertRaises(c.CaptureError): self.capture()
        self.assertFalse(self.out.exists())

    def test_regression_preserves_base_hashes_and_ref(self):
        report = self.capture()
        self.assertEqual(report['status'], 'completed_with_regression_unmatched_kit')
        self.assertEqual([r['exit'] for r in report['runs']], [0, 3])
        self.assertNotEqual(report['runs'][0]['lock_blob'], report['runs'][1]['lock_blob'])
        self.assertEqual((self.out / 'base/binary-0').read_bytes(), b'\x7fELFBASE')
        self.assertEqual((self.out / 'head/binary-0').read_bytes(), b'\x7fELFHEAD')
        for path, item in report['files'].items():
            self.assertEqual(c.sha(self.out / path), item['sha256'])
        self.assertEqual(self.git('branch', '--show-current'), self.branch)
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.head)
        self.assertEqual(self.git('status', '--porcelain'), '')

    def test_failures_restore_ref_and_remain_failed(self):
        errors = {
            'compile': r'^cargo exited 101:',
            'crash': r'^.*/harness exited 101$',
            'missing': r'^expected five fresh profiles, got \[.+\]$',
            'zero': r'^zero Ir$',
            'stale': r'^stale profile$',
            'wrongbinary': r'^unsafe evidence path: .*\/outside$',
            'no-measurements': r'^expected five fresh profiles, got \[\]$',
        }
        for mode, error in errors.items():
            with self.subTest(mode=mode):
                self.mode.write_text(mode)
                with self.assertRaisesRegex(c.CaptureError, error) as rejected:
                    self.capture()
                manifest = self.out / 'manifest.json'
                self.assertTrue(manifest.is_file(), f'no manifest after {rejected.exception}')
                self.assertEqual(json.loads(manifest.read_text())['status'], 'failed')
                self.assertEqual(self.git('branch', '--show-current'), self.branch)
                shutil.rmtree(self.out)

    def test_tool_probe_failure_records_failed_manifest_before_checkout(self):
        self.mode.write_text('tool-failure')
        with patch.object(c, 'run', wraps=c.run) as run:
            with self.assertRaisesRegex(c.CaptureError, r'valgrind exited 23: fixture tool diagnostic'):
                self.capture()
        self.assertFalse(any(call.args[0][:2] == ['git', 'checkout'] for call in run.call_args_list),
                         'a failed tool probe must not check out a revision')
        manifest = self.out / 'manifest.json'
        self.assertTrue(manifest.is_file(), 'validated output should record the failed tool probe')
        raw = manifest.read_text()
        report = json.loads(raw)
        self.assertEqual(report['status'], 'failed')
        self.assertEqual(report['failure'], {'phase': 'tool_preflight', 'tool': 'valgrind'})
        self.assertFalse(report['restoration']['required'])
        self.assertEqual(report['runs'], [])
        self.assertNotIn('target', report)
        self.assertNotIn('fixture tool diagnostic', raw)
        self.assertEqual(self.git('branch', '--show-current'), self.branch)
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.head)
        self.assertEqual(self.git('status', '--porcelain'), '')

    def test_disk_failure_restores_ref(self):
        with patch.object(c, 'copy_evidence', side_effect=OSError('disk full')):
            with self.assertRaises(OSError): self.capture()
        self.assertEqual(self.git('branch', '--show-current'), self.branch)
        self.assertEqual(json.loads((self.out / 'manifest.json').read_text())['status'], 'failed')

    def test_platform_guard_executes_nothing(self):
        with patch.object(c.platform, 'system', return_value='Darwin'), patch.object(c, 'run', side_effect=AssertionError('process invoked')):
            with self.assertRaises(c.CaptureError): self.capture()

    def test_runner_tracking_retained_without_metadata_dump(self):
        self.mode.write_text('tracking')
        with patch.dict(os.environ, {'RUNNER_TRACKING_ID': 'fixture-tracking', 'CAPTURE_FAKE_TOKEN': 'never-copy-this'}):
            report = self.capture()
        self.assertTrue(report['restoration']['succeeded'])
        manifest = (self.out / 'manifest.json').read_text()
        self.assertNotIn('fixture-tracking', manifest)
        self.assertNotIn('never-copy-this', manifest)

    def test_restore_lock_reports_failed_settlement(self):
        report = self.capture_with_restore_lock()
        self.assertEqual(report['settled_ref'], {'branch': 'HEAD', 'commit': self.head})
        self.assertNotIn('readback_error', report['restoration'])

    def test_restore_lock_with_failed_branch_readback(self):
        self.assert_failed_restore_readback('--abbrev-ref', 'HEAD')

    def test_restore_lock_with_failed_commit_readback(self):
        self.assert_failed_restore_readback('HEAD')

    def assert_failed_restore_readback(self, *rev_parse):
        readback_error = c.CaptureError(f'fixture readback failure: git rev-parse {" ".join(rev_parse)}')
        report = self.capture_with_restore_lock(['git', 'rev-parse', *rev_parse], readback_error)
        self.assertNotIn('settled_ref', report)
        self.assertEqual(report['restoration']['readback_error'], str(readback_error))

    def capture_with_restore_lock(self, fail_readback=None, readback_error=None):
        original_run = c.run
        checkout_error = None
        index_lock = self.repo / '.git/index.lock'
        evidence = {}

        def locked(args, *a, **kw):
            nonlocal checkout_error
            if args == ['git', 'checkout', '--quiet', self.branch]:
                index_lock.write_bytes(b'owned test lock')
                evidence.update({str(path.relative_to(self.out)): path.read_bytes()
                                 for path in self.out.rglob('*') if path.is_file()})
                try:
                    return original_run(args, *a, **kw)
                except c.CaptureError as error:
                    checkout_error = error
                    raise
            if checkout_error is not None and args == fail_readback:
                raise readback_error
            return original_run(args, *a, **kw)

        with patch.object(c, 'run', side_effect=locked):
            with self.assertRaises(c.CaptureError) as raised:
                self.capture()
        report = json.loads((self.out / 'manifest.json').read_text())
        self.assertIsNotNone(checkout_error)
        self.assertIn('index.lock', str(checkout_error))
        self.assertEqual(report['status'], 'failed_restore')
        self.assertEqual(report['capture_result'], 'completed_with_regression_unmatched_kit')
        self.assertEqual(report['original_ref'], {'branch': self.branch, 'commit': self.head})
        self.assertIs(report['restoration']['succeeded'], False)
        self.assertEqual(report['restoration']['error'], str(checkout_error))
        self.assertEqual(index_lock.read_bytes(), b'owned test lock')
        self.assertEqual(self.git('rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD')
        self.assertEqual(self.git('rev-parse', 'HEAD'), self.head)
        self.assertEqual(self.git('status', '--porcelain'), '')
        self.assertEqual(evidence['base/binary-0'], b'\x7fELFBASE')
        self.assertEqual(evidence['head/binary-0'], b'\x7fELFHEAD')
        self.assertEqual(set(report['files']), set(evidence))
        for path, data in evidence.items():
            self.assertEqual((self.out / path).read_bytes(), data, path)
            self.assertEqual(report['files'][path], {'sha256': c.sha(self.out / path), 'bytes': len(data)}, path)
        self.assertIs(raised.exception, checkout_error)
        return report

    def test_restore_validation_failure_keeps_observed_ref(self):
        original_run = c.run
        validation_error = c.CaptureError('fixture restore status failure')
        restore_commands = []

        def fail_status(args, *a, **kw):
            if restore_commands or args == ['git', 'checkout', '--quiet', self.branch]:
                restore_commands.append(args[1:])
                if args[1] == 'status':
                    raise validation_error
            return original_run(args, *a, **kw)

        with patch.object(c, 'run', side_effect=fail_status):
            with self.assertRaises(c.CaptureError) as raised:
                self.capture()
        report = json.loads((self.out / 'manifest.json').read_text())
        self.assertIs(raised.exception, validation_error)
        self.assertEqual(report['status'], 'failed_restore')
        self.assertEqual(report['restoration'], {'succeeded': False, 'error': str(validation_error)})
        self.assertEqual(report['settled_ref'], report['original_ref'])
        self.assertEqual(restore_commands, [['checkout', '--quiet', self.branch], ['rev-parse', '--abbrev-ref', 'HEAD'],
                                           ['rev-parse', 'HEAD'], ['status', '--porcelain', '--untracked-files=all']])

    def native_descendant_probe(self, mode):
        pidfile = self.root / 'descendant.pid'
        marker = self.root / 'late-marker'
        cleanup_finished = self.root / 'cleanup-finished'
        timed = mode in ('timeout', 'deadline')
        ready_signal = int(mode) if mode in (signal.SIGINT, signal.SIGTERM) else None
        child = f"""
import os, pathlib, signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
pathlib.Path({str(pidfile)!r}).write_text(str(os.getpid()))
if {timed!r}:
    os.write(1, b'R')
else:
    os.kill({os.getpid()}, {ready_signal!r})
# Try the late write after cleanup has had its chance to stop us.
finished = pathlib.Path({str(cleanup_finished)!r})
watchdog = time.monotonic() + 10
while not finished.exists() and time.monotonic() < watchdog:
    time.sleep(.01)
pathlib.Path({str(marker)!r}).write_text('late')
"""
        parent = f"import subprocess,sys; subprocess.Popen([sys.executable,'-c',{child!r}]).wait()"
        command = [sys.executable, '-c', parent]
        communicate = subprocess.Popen.communicate

        def communicate_after_ready(process, *args, **kwargs):
            if process.args == command:
                # Only the readiness watchdog runs before the child's ready byte.
                self.assertTrue(select.select([process.stdout], [], [], 10)[0],
                                'native descendant must actually start')
                self.assertEqual(os.read(process.stdout.fileno(), 1), b'R',
                                 'native descendant must actually start')
                if mode == 'deadline':
                    with c.cancellation(.3):
                        return communicate(process, *args, **kwargs)
            return communicate(process, *args, **kwargs)

        settled = False
        try:
            if timed:
                with patch.object(subprocess.Popen, 'communicate', communicate_after_ready):
                    if mode == 'timeout':
                        with self.assertRaises(subprocess.TimeoutExpired):
                            c.run(command, self.root, timeout=.3)
                    else:
                        with self.assertRaisesRegex(c.CaptureError, f'^capture cancelled by signal {signal.SIGALRM}$'):
                            c.run(command, self.root, timeout=2)
            else:
                with c.cancellation(3):
                    with self.assertRaisesRegex(c.CaptureError, f'^capture cancelled by signal {mode}$'):
                        if mode == signal.SIGTERM:
                            with (self.root / 'child.log').open('xb') as log:
                                c.save_command(command, self.root, None, log, self.root, timeout=2)
                        else:
                            c.run(command, self.root, timeout=2)
            self.assertTrue(pidfile.exists(), 'native descendant must actually start')
            pid = int(pidfile.read_text())
            cleanup_finished.touch()
            deadline = time.monotonic() + 2
            while True:
                sample = subprocess.run(['/bin/ps', '-p', str(pid), '-o', 'stat='],
                                        capture_output=True, text=True, timeout=2)
                state = sample.stdout.strip()
                if not state:
                    self.assertEqual((sample.returncode, sample.stderr), (1, ''), 'ps failed to inspect descendant')
                    break
                self.assertEqual(sample.returncode, 0, sample.stderr)
                if state.startswith('Z'):
                    break
                self.assertLess(time.monotonic(), deadline, f'descendant remains live: {state}')
                time.sleep(.01)
            settled = True
            self.assertFalse(marker.exists())
        finally:
            if not settled and pidfile.exists():
                try: os.kill(int(pidfile.read_text()), signal.SIGKILL)
                except ProcessLookupError: pass

    def test_unsettled_process_preserves_target_and_checkout(self):
        try:
            with patch.object(c, 'save_command', side_effect=c.ProcessSettlementError('owned test settlement failure')):
                with self.assertRaises(c.ProcessSettlementError): self.capture()
            report = json.loads((self.out / 'manifest.json').read_text())
            self.assertEqual(report['status'], 'failed_process_cleanup')
            self.assertFalse(report['restoration']['succeeded'])
            self.assertEqual(self.git('rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD')
            self.assertTrue(Path(report['target']).is_dir())
        finally:
            if (self.out / 'manifest.json').exists():
                report = json.loads((self.out / 'manifest.json').read_text())
                shutil.rmtree(report['target'])

    def test_timeout_stops_native_descendant(self):
        self.native_descendant_probe('timeout')

    def test_deadline_stops_native_descendant(self):
        self.native_descendant_probe('deadline')

    def test_sigterm_stops_native_descendant(self):
        self.native_descendant_probe(signal.SIGTERM)

    def test_sigint_stops_native_descendant(self):
        self.native_descendant_probe(signal.SIGINT)

    def test_tooling_change_plans_safety_gate_without_builds(self):
        scripts = self.repo / 'scripts'
        scripts.mkdir()
        shutil.copyfile(Path(__file__).with_name('check-changed.mjs'), scripts / 'check-changed.mjs')
        (self.repo / 'Makefile').write_text('all:\n\ttrue\n')
        self.git('add', 'scripts/check-changed.mjs', 'Makefile')
        self.git('commit', '-qm', 'selector fixture')
        (self.repo / 'Makefile').write_text('all:\n\tfalse\n')
        home = self.root / 'home'
        cargo = home / '.cargo/bin/cargo'
        cargo.parent.mkdir(parents=True)
        cargo.write_text('#!/usr/bin/env python3\nprint(\'{"packages":[]}\')\n')
        cargo.chmod(0o700)
        result = subprocess.run(['node', str(scripts / 'check-changed.mjs'), '--plan', '--base', 'HEAD'],
                                cwd=self.repo, env={**os.environ, 'HOME': str(home)}, text=True, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('instruction capture safety tests: make test-instruction-profiles', result.stdout)
        self.assertNotIn('cargo clippy', result.stdout)
        self.assertNotIn('npm ci', result.stdout)

    def test_output_ownership_and_budget(self):
        outside = self.root / 'outside'
        outside.mkdir()
        (outside / 'keep').write_text('external')
        self.out.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(c.CaptureError): self.capture()
        self.assertEqual((outside / 'keep').read_text(), 'external')
        self.out.unlink()
        self.out.mkdir()
        source = self.root / 'source'
        source.write_bytes(b'12345')
        with patch.object(c, 'LIMIT', 4):
            with self.assertRaises(c.CaptureError): c.copy_evidence(source, self.out / 'copy', self.root, self.out)
        self.assertFalse((self.out / 'copy').exists())
        source.unlink()
        source.symlink_to(outside / 'keep')
        with self.assertRaises(c.CaptureError): c.copy_evidence(source, self.out / 'copy', self.root, self.out)


def run_safety_suite(suite, stream=None):
    expected = suite.countTestCases()
    result = unittest.TextTestRunner(stream=stream, verbosity=2).run(suite)
    return (expected > 0 and result.testsRun == expected and result.wasSuccessful()
            and not result.skipped and not result.expectedFailures and not result.unexpectedSuccesses)


class SafetyGateTests(unittest.TestCase):
    def test_empty_skipped_expected_failure_and_failed_suites_rejected(self):
        class Cases(unittest.TestCase):
            def test_ok(self): pass
            @unittest.skip('must reject')
            def test_skip(self): pass
            @unittest.expectedFailure
            def test_expected(self): self.fail('must reject')
            def test_fail(self): self.fail('must reject')
        for name in ('test_skip', 'test_expected', 'test_fail'):
            self.assertFalse(run_safety_suite(unittest.TestSuite([Cases(name)]), io.StringIO()))
        self.assertFalse(run_safety_suite(unittest.TestSuite(), io.StringIO()))
        self.assertTrue(run_safety_suite(unittest.TestSuite([Cases('test_ok')]), io.StringIO()))


if __name__ == '__main__':
    suite = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    sys.exit(0 if run_safety_suite(suite) else 1)
