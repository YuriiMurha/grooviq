"""Offline regression for a launcher that wedges without a control socket."""

from contextlib import redirect_stderr
import errno
import importlib.util
import io
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, call, patch

spec = importlib.util.spec_from_file_location('smoke', Path(__file__).with_name('qa-driver-smoke.py'))
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


class CleanupTests(unittest.TestCase):
    def test_smoke_reports_launcher_identity_and_denied_operations(self):
        for signals, cleanup_operation in (
            ((0, 0), 'before SIGTERM killpg(0)'),
            ((0, 0, signal.SIGTERM), 'send killpg(SIGTERM)'),
            ((0, 0, signal.SIGTERM, 0), 'SIGTERM wait killpg(0)'),
            ((0, 0, signal.SIGTERM, 0, 0, signal.SIGKILL), 'send killpg(SIGKILL)'),
        ):
            with self.subTest(cleanup_operation=cleanup_operation):
                self.check_denied_group_operation(signals, cleanup_operation)

    def check_denied_group_operation(self, signals, cleanup_operation):
        launcher = Mock(pid=12345, returncode=None)
        launcher.poll.return_value = None
        bundle = Path('/fake/Grooviq.app')
        exe = bundle / 'Contents/MacOS/grooviq'
        shutdown_denied = PermissionError(errno.EPERM, 'Operation not permitted')
        cleanup_denied = PermissionError(errno.EPERM, 'Operation not permitted')
        early_marker = b'Log marker outside the tail\n'
        final_marker = b'Final launcher log marker\n'
        tail = b'x' * (4096 - len(final_marker) - 1) + b'\n' + final_marker
        stderr = io.StringIO()
        with tempfile.TemporaryDirectory(dir=Path('/tmp').resolve()) as temp:
            home = Path(tempfile.mkdtemp(prefix='gq.', dir=temp))

            def launch(*args, stdout, **kwargs):
                receipt = f'Silent QA run: {bundle} (GROOVIQ_AUDIO=null), home {home}\n'
                stdout.write(os.fsencode(receipt))
                stdout.write(early_marker + tail)
                return launcher

            with (
                patch.object(smoke.sys, 'platform', 'darwin'),
                patch.object(smoke, 'local_bundle', return_value=(bundle, exe)),
                patch.object(smoke.tempfile, 'mkdtemp', return_value=str(home)),
                patch.object(smoke.signal, 'signal'),
                patch.object(smoke.subprocess, 'Popen', side_effect=launch),
                patch.object(smoke, 'exercise', side_effect=smoke.SmokeError('Exercise failed')),
                patch.object(smoke, 'driver', return_value={'ok': True}),
                patch.object(smoke.os, 'killpg', side_effect=[
                    shutdown_denied, *([None] * (len(signals) - 2)), cleanup_denied,
                ]) as killpg,
                # The last case exhausts the SIGTERM wait before attempting SIGKILL.
                patch.object(smoke.time, 'monotonic', side_effect=[0, 0, 5]),
                redirect_stderr(stderr),
            ):
                try:
                    status = smoke.main()
                except OSError as error:
                    self.fail(f'main() must return a failure status and report diagnostics; raised {error}')

            self.assertEqual(status, 1)
            self.assertTrue(home.is_dir())
            output = stderr.getvalue()
            issues = [
                'Exercise failed',
                f'Shutdown (launcher PID/PGID 12345): graceful exit probe killpg(0): {shutdown_denied}',
                f'Cleanup (launcher PID/PGID 12345): {cleanup_operation}: {cleanup_denied}',
                f'Could not confirm QA process group exit; preserving its home at {home}',
            ]
            self.assertNotIn(early_marker.decode(), output)
            lines = output.split('\n', len(issues))
            self.assertEqual(len(lines), len(issues) + 1)
            for actual, expected in zip(lines[:-1], issues):
                with self.subTest(diagnostic=expected):
                    self.assertEqual(actual, expected)
            self.assertEqual(lines[-1], tail.decode())
            self.assertEqual(killpg.call_args_list, [call(launcher.pid, sig) for sig in signals])

    def test_denied_probe_after_sigkill_waits_for_group_disappearance(self):
        launcher = Mock(pid=12345, returncode=0)
        denied = PermissionError(errno.EPERM, 'Operation not permitted')
        gone = ProcessLookupError(errno.ESRCH, 'No such process')
        for final_probe, expected in ((gone, True), (denied, False)):
            with self.subTest(group_disappeared=expected):
                with (
                    patch.object(smoke.os, 'killpg', side_effect=[
                        None, None, None, None, None, denied, final_probe,
                    ]) as killpg,
                    patch.object(smoke.time, 'monotonic', side_effect=[0, 2, 2, 2, 4]),
                    patch.object(smoke.time, 'sleep'),
                ):
                    self.assertIs(smoke.reap_launcher(launcher), expected)
                self.assertEqual(killpg.call_args_list, [
                    call(launcher.pid, sig) for sig in (0, signal.SIGTERM, 0, 0, signal.SIGKILL, 0, 0)
                ])

    def test_permission_error_before_successful_sigkill_stops_cleanup(self):
        launcher = Mock(pid=12345, returncode=0)
        denied = PermissionError(errno.EPERM, 'Operation not permitted')
        gone = ProcessLookupError(errno.ESRCH, 'No such process')
        for stage, signals in (
            ('initial probe', (0,)),
            ('term wait', (0, signal.SIGTERM, 0)),
            ('kill denied', (0, signal.SIGTERM, 0, 0, signal.SIGKILL)),
        ):
            with self.subTest(stage=stage):
                responses = [None] * (len(signals) - 1) + [denied, gone]
                with (
                    patch.object(smoke.os, 'killpg', side_effect=responses) as killpg,
                    patch.object(smoke.time, 'monotonic', side_effect=[0, 1 if stage == 'term wait' else 2]),
                    patch.object(smoke.time, 'sleep'),
                ):
                    with self.assertRaises(PermissionError) as error:
                        smoke.reap_launcher(launcher)
                self.assertIs(error.exception, denied)
                self.assertEqual(killpg.call_args_list, [call(launcher.pid, sig) for sig in signals])

    def test_wedged_child_is_killed_after_launcher_exits(self):
        code = r'''
import os
import signal
import socket
import sys

signal.signal(signal.SIGTERM, signal.SIG_IGN)
if os.fork() == 0:
    signal.alarm(10)
    with socket.socket(fileno=int(sys.argv[1])) as channel:
        while channel.recv(1) == b'?':
            identity = (os.getpid(), os.getpgid(0), os.getsid(0), os.getuid())
            channel.sendall((' '.join(map(str, identity)) + '\n').encode())
    os._exit(0)
'''
        local, remote = socket.socketpair()
        with local, remote, local.makefile('rb') as replies:
            local.settimeout(1)
            with subprocess.Popen([sys.executable, '-c', code, str(remote.fileno())],
                                  start_new_session=True, pass_fds=(remote.fileno(),),
                                  stdout=subprocess.DEVNULL) as launcher:
                remote.close()
                self.assertEqual(launcher.wait(timeout=3), 0)

                def child_identity():
                    local.sendall(b'?')
                    return tuple(map(int, replies.readline().split()))

                child = child_identity()
                self.assertEqual(child[1:], (launcher.pid, launcher.pid, os.getuid()))
                self.assertNotEqual(child[0], launcher.pid)
                kill_group = os.killpg

                def signal_owned_group(pgid, sig):
                    self.assertEqual(pgid, launcher.pid)
                    if sig:
                        # The dedicated session has one surviving fork. Its private socket
                        # proves it still owns the group before a signal can be sent.
                        self.assertEqual(child_identity(), child)
                    kill_group(pgid, sig)

                os.killpg(launcher.pid, 0)
                with patch.object(smoke.os, 'killpg', side_effect=signal_owned_group):
                    self.assertTrue(smoke.reap_launcher(launcher))
                with self.assertRaises(ProcessLookupError):
                    os.killpg(launcher.pid, 0)
                with self.assertRaises(ProcessLookupError):
                    os.kill(child[0], 0)


if __name__ == '__main__':
    unittest.main()
