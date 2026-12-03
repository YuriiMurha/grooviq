"""Exercise the public QA CLI against a private disposable protocol peer."""
from pathlib import Path
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import unittest

DRIVER = Path(__file__).with_name("qa-driver.py")


class DriverTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="gq", dir="/tmp")
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        (self.home / ".qa-driver").mkdir()
        self.sentinel = self.home / "caller-data"
        self.sentinel.write_text("keep")

    def exchange(self, *args):
        received = []
        with socket.socket(socket.AF_UNIX) as listener:
            listener.bind(str(self.home / ".qa-driver/control.sock"))
            listener.listen(1)
            listener.settimeout(5)

            def serve():
                with listener.accept()[0] as peer:
                    peer.settimeout(5)
                    data = bytearray()
                    while chunk := peer.recv(4096):
                        data.extend(chunk)
                    received.append(json.loads(data))
                    peer.sendall(b'{"ok":true}')

            worker = threading.Thread(target=serve)
            worker.start()
            try:
                result = subprocess.run(
                    [sys.executable, str(DRIVER), "--home", str(self.home), *args],
                    capture_output=True, text=True, timeout=8,
                )
            finally:
                worker.join(timeout=6)
            self.assertFalse(worker.is_alive())
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"ok": True})
        self.assertEqual(self.sentinel.read_text(), "keep")
        return received

    def test_guarded_quit_is_distinct_from_forced_shutdown(self):
        self.assertEqual(self.exchange("--quit"), [{"quit": True}])

    def test_forced_shutdown_remains_available(self):
        self.assertEqual(self.exchange("--shutdown"), [{"shutdown": True}])

    def test_roll_action_has_its_own_request_envelope(self):
        action = {"action": "toggle", "on": False, "displayId": 123, "afterApplyId": 5}
        self.assertEqual(self.exchange("--roll", json.dumps(action)), [{"roll": action}])

    def test_a_null_roll_action_does_not_run_the_default_script(self):
        result = subprocess.run(
            [sys.executable, str(DRIVER), "--home", str(self.home), "--roll", "null"],
            capture_output=True, text=True, timeout=5,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("expected a QA Roll action object", result.stderr)
        self.assertNotIn("Traceback", result.stderr)

    def test_frame_stepping_refuses_regular_and_presented_launches(self):
        launcher = DRIVER.with_name("qa-app.sh")
        for automation, present in [("0", "0"), ("1", "1")]:
            with self.subTest(automation=automation, present=present):
                env = dict(os.environ, QA_STEP_FRAMES="1", QA_AUTOMATION=automation,
                           QA_PRESENT=present, APP=str(self.home / "missing.app"))
                result = subprocess.run(["sh", str(launcher)], env=env,
                                        capture_output=True, text=True, timeout=5)
                self.assertEqual(result.returncode, 2)
                self.assertIn("requires hidden QA automation", result.stderr)
                self.assertEqual(self.sentinel.read_text(), "keep")

    def test_conflicting_operations_fail_before_connecting(self):
        result = subprocess.run(
            [sys.executable, str(DRIVER), "--home", str(self.home), "--quit", "--shutdown"],
            capture_output=True, text=True, timeout=5,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("not allowed", result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertEqual(self.sentinel.read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
