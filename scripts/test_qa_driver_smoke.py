"""Offline regression for a launcher that wedges without a control socket."""

import importlib.util
import os
from pathlib import Path
import signal
import subprocess
import sys
import unittest

spec = importlib.util.spec_from_file_location('smoke', Path(__file__).with_name('qa-driver-smoke.py'))
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


class CleanupTests(unittest.TestCase):
    def test_wedged_child_is_killed_after_launcher_exits(self):
        code = '''
import os
import signal

signal.signal(signal.SIGTERM, signal.SIG_IGN)
if os.fork() == 0:
    while True:
        signal.pause()
'''
        with subprocess.Popen([sys.executable, '-c', code], start_new_session=True,
                              stdout=subprocess.DEVNULL) as launcher:
            try:
                self.assertEqual(launcher.wait(timeout=3), 0)
                os.killpg(launcher.pid, 0)
                self.assertTrue(smoke.reap_launcher(launcher))
                with self.assertRaises(ProcessLookupError):
                    os.killpg(launcher.pid, 0)
            finally:
                try:
                    os.killpg(launcher.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                else:
                    launcher.wait(timeout=3)


if __name__ == '__main__':
    unittest.main()
