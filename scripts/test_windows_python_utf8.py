"""Verify Python text output over pipes, as used by redirected CI diagnostics."""

import os
import subprocess
import sys


EMIT = r"""
import sys
sys.stdout.write("\u2192\u2500")
sys.stderr.write("\u2192\u2500")
if sys.flags.utf8_mode != 1:
    raise SystemExit("Expected Python UTF-8 mode")
"""
EXPECTED = bytes.fromhex("e2 86 92 e2 94 80")


def verify(label, *options, env=None):
    child = subprocess.run(
        [sys.executable, *options, "-c", EMIT], capture_output=True, env=env
    )
    if child.returncode or child.stdout != EXPECTED or child.stderr != EXPECTED:
        raise SystemExit(
            f"{label}: exit={child.returncode}, stdout={child.stdout!r}, "
            f"stderr={child.stderr!r}, expected both streams={EXPECTED!r}"
        )
    print(f"{label}: UTF-8 mode, stdout and stderr {EXPECTED.hex(' ')}")


if __name__ == "__main__":
    verify("workflow environment")
    # -I and -E ignore these values. The explicit flag must work on its own.
    legacy_env = dict(os.environ, PYTHONUTF8="0", PYTHONIOENCODING="cp1252")
    verify("isolated interpreter", "-I", "-X", "utf8", env=legacy_env)
    verify("ignore-environment interpreter", "-E", "-X", "utf8", env=legacy_env)
