#!/usr/bin/env python3
"""Manually smoke-test the hidden macOS app built by make qa-driver-build."""

import errno
import json
import os
from pathlib import Path
import plistlib
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
ENDPOINT = Path('.qa-driver/control.sock')
STARTUP_SECONDS = 20
TRANSPORT_SECONDS = 8
CLIENT_SECONDS = 10
POLL_SECONDS = 0.15

SNAPSHOT = """
const play = document.querySelector('button[aria-label="Play"]');
const stop = document.querySelector('button[aria-label="Stop"]');
return {
    ready: Boolean(play && stop && window.__TAURI_INTERNALS__?.invoke),
    playing: play?.getAttribute("aria-pressed"),
    visibility: document.visibilityState,
    focused: document.hasFocus(),
    native: window.__grooviqSmoke ?? null,
};
"""

OBSERVE = """
const state = window.__grooviqSmoke = {};
const invoke = window.__TAURI_INTERNALS__.invoke;
(async () => {
    const log = await invoke("audio_log");
    state.silent = log.some(e =>
        e.message.startsWith("Silent QA mode (GROOVIQ_AUDIO=null): no audio device is opened"));
    const { port, token } = await invoke("live_endpoint");
    const ws = new WebSocket("ws://127.0.0.1:" + port + "/live?token=" + encodeURIComponent(token));
    ws.binaryType = "arraybuffer";
    ws.onclose = () => { state.error = "native live stream closed"; };
    ws.onmessage = ({ data }) => {
        // Match live/decode.ts. The transport tick is independent of the rAF readout.
        if (data.byteLength !== 40 && data.byteLength !== 48) {
            state.error = "unexpected native live frame length";
            return;
        }
        const frame = new DataView(data);
        if (frame.getUint8(0) !== (frame.byteLength === 40 ? 2 : 3)) {
            state.error = "unexpected native live frame format";
            return;
        }
        state.playing = Boolean(frame.getUint8(1) & 1);
        state.frames = frame.getBigUint64(12, true).toString();
        state.ticks = frame.getBigUint64(32, true).toString();
    };
})().catch(() => { state.error = "native audio log or live endpoint unavailable"; });
return true;
"""

FRONTMOST = """
ObjC.import('AppKit');
$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
"""


class SmokeError(RuntimeError):
    pass


class ClientError(SmokeError):
    pass


def require(condition, message):
    if not condition:
        raise SmokeError(message)


def local_bundle():
    # Allow a custom build cache only inside this checkout. Ignore APP overrides.
    target = Path(os.environ.get('CARGO_TARGET_DIR', ROOT / 'target'))
    require(target.is_absolute(), 'Use an absolute CARGO_TARGET_DIR for both build and smoke')
    bundle = target / 'release/bundle/macos/Grooviq.app'
    plist = bundle / 'Contents/Info.plist'
    exe = bundle / 'Contents/MacOS/grooviq'
    require(plist.is_file() and exe.is_file(),
            f'No local bundle at {bundle}. Run make qa-driver-build first.')
    for path in (bundle, plist, exe):
        require(path.resolve() == path and ROOT in path.parents and path.stat().st_uid == os.getuid(),
                f'Refusing bundle path outside the owned checkout: {path}')
    with plist.open('rb') as stream:
        info = plistlib.load(stream)
    require(info.get('CFBundleIdentifier') == 'io.github.yuriimurha.grooviq'
            and info.get('CFBundleExecutable') == exe.name and os.access(exe, os.X_OK),
            f'Expected a local Grooviq release executable in {bundle}')
    return bundle, exe


def socket_ready(home):
    path = home / ENDPOINT
    try:
        folder = path.parent.lstat()
        endpoint = path.lstat()
    except FileNotFoundError:
        return False
    require(stat.S_ISDIR(folder.st_mode) and stat.S_IMODE(folder.st_mode) == 0o700
            and folder.st_uid == os.getuid(), 'QA socket directory is not owned and private')
    require(stat.S_ISSOCK(endpoint.st_mode) and endpoint.st_uid == os.getuid(),
            'QA endpoint is not an owned socket')
    # bind() makes the path visible just before the driver chmods it.
    return stat.S_IMODE(endpoint.st_mode) == 0o600


def driver(home, script=None, timeout=CLIENT_SECONDS):
    require(socket_ready(home), 'Owned 0600 QA socket unavailable')
    args = [sys.executable, '-I', str(ROOT / 'scripts/qa-driver.py'), '--home', str(home)]
    if script is None:
        args.append('--shutdown')
    else:
        source = home / 'smoke.js'
        source.write_text(script, encoding='utf-8')
        args.extend(('--script', str(source)))
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired as error:
        raise ClientError('QA client timed out') from error
    if result.returncode:
        # Keep the actual client or in-page error, without dumping a traceback.
        lines = (result.stderr or result.stdout).strip().splitlines()
        detail = lines[-1][:400] if lines else f'exit {result.returncode}'
        raise ClientError(f'QA client: {detail}')
    try:
        return json.loads(result.stdout)
    except ValueError as error:
        raise ClientError(f'Invalid QA client JSON: {error}') from error


def signal_group(pgid, sig, operation):
    try:
        os.killpg(pgid, sig)
    except OSError as error:
        error.qa_group_operation = f'{operation} killpg({sig.name if sig else 0})'
        raise


def group_exists(launcher, *, operation='group probe'):
    launcher.poll()  # Reap the group leader before checking for surviving children.
    try:
        signal_group(launcher.pid, 0, operation)
    except ProcessLookupError:
        return False
    return True


def wait_for_exit(launcher, seconds, *, after_sigkill=False, operation='exit wait'):
    deadline = time.monotonic() + seconds
    while True:
        try:
            if not group_exists(launcher, operation=operation):
                return True
        except PermissionError as error:
            # macOS can briefly return EPERM after SIGKILL. Keep polling for ESRCH.
            if not after_sigkill or error.errno != errno.EPERM:
                raise
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)


def reap_launcher(launcher):
    # The group was created by this invocation. It includes make, the shell and its app child.
    for sig in (signal.SIGTERM, signal.SIGKILL):
        sigkill_sent = False
        try:
            if group_exists(launcher, operation=f'before {sig.name}'):
                signal_group(launcher.pid, sig, 'send')
                sigkill_sent = sig == signal.SIGKILL
        except ProcessLookupError:
            pass
        if wait_for_exit(launcher, 2, after_sigkill=sigkill_sent, operation=f'{sig.name} wait'):
            return True
    return False


def app_pid(launcher, exe):
    result = subprocess.run(['/bin/ps', '-axww', '-o', 'pid=,pgid=,comm='],
                            check=True, capture_output=True, text=True, timeout=2)
    pids = []
    for line in result.stdout.splitlines():
        fields = line.split(maxsplit=2)
        if len(fields) == 3 and fields[1] == str(launcher.pid) and fields[2] == str(exe):
            pids.append(int(fields[0]))
    require(len(pids) == 1, 'Expected one exact QA executable in the launcher process group')
    return pids[0]


def check_foreground(pid, phase):
    try:
        result = subprocess.run(['/usr/bin/osascript', '-l', 'JavaScript', '-e', FRONTMOST],
                                check=True, capture_output=True, text=True, timeout=2)
        foreground = int(result.stdout.strip())
        if foreground <= 0:
            raise ValueError('no frontmost application')
    except (OSError, ValueError, subprocess.SubprocessError):
        print(f'{phase}: macOS foreground PID unavailable', file=sys.stderr)
        return False
    require(foreground != pid, f'{phase}: QA process became frontmost')
    return True


def snapshot(home, timeout):
    value = driver(home, SNAPSHOT, timeout)['value']
    require(value['visibility'] == 'hidden' and value['focused'] is False,
            f'Expected a hidden, unfocused webview: {value}')
    native = value['native']
    if native is not None:
        require('error' not in native, native.get('error'))
        require(native.get('silent') is not False, 'Native audio log did not confirm null audio')
    return value


def poll(launcher, phase, seconds, read, matches, interrupted, startup_home=None, interval=POLL_SECONDS):
    deadline = time.monotonic() + seconds
    last = None
    startup_error = None
    while (remaining := deadline - time.monotonic()) > 0:
        require(not interrupted(), 'Smoke interrupted')
        require(launcher.poll() is None, f'{phase}: launcher exited {launcher.returncode}')
        if startup_home is None or socket_ready(startup_home):
            timeout = min(CLIENT_SECONDS, remaining)
            try:
                last = read(timeout)
            except ClientError as error:
                if startup_home is None:
                    raise
                if str(error) != startup_error:
                    startup_error = str(error)
                    print(f'Startup probe: {startup_error}', file=sys.stderr)
            else:
                if matches(last):
                    return last
        time.sleep(min(interval, max(0, deadline - time.monotonic())))
    raise SmokeError(f'{phase} timed out. Last snapshot: {last}. Client error: {startup_error}')


def matches_transport(value, playing, after_ticks=0, after_frames=0):
    native = value['native']
    if not native or native.get('silent') is not True or 'frames' not in native:
        return False
    ticks = int(native['ticks'])
    return (value['playing'] == str(playing).lower() and native['playing'] is playing
            and int(native['frames']) > after_frames and (ticks > after_ticks if playing else ticks == 0))


def exercise(launcher, home, exe, interrupted, started=None):
    def read(timeout):
        return snapshot(home, timeout)

    poll(launcher, 'driver startup', STARTUP_SECONDS, read, lambda value: value['ready'],
         interrupted, startup_home=home, interval=0.01 if started is not None else POLL_SECONDS)
    ready = time.perf_counter()
    pid = app_pid(launcher, exe)
    foreground = [check_foreground(pid, 'ready')]
    require(driver(home, OBSERVE)['value'] is True, 'Could not start native observation')
    idle = poll(launcher, 'native idle', TRANSPORT_SECONDS, read,
                lambda value: matches_transport(value, False), interrupted)

    if started is not None:
        # Validate null audio and a live native stream above, outside the measured interval.
        return (ready - started) * 1000

    def click(label):
        require(not interrupted(), 'Smoke interrupted')
        action = f"""
        if (document.visibilityState !== "hidden" || document.hasFocus())
            throw new Error("transport requires a hidden and unfocused webview");
        const button = document.querySelector('button[aria-label="{label}"]');
        if (!button || button.disabled) throw new Error("{label} is unavailable");
        button.click();
        return true;
        """
        require(driver(home, action)['value'] is True, f'{label} click was not acknowledged')

    click('Play')
    play = poll(launcher, 'Play', TRANSPORT_SECONDS, read,
                lambda value: matches_transport(value, True, after_frames=int(idle['native']['frames'])),
                interrupted)
    foreground.append(check_foreground(pid, 'playing'))
    ticks = int(play['native']['ticks'])
    frames = int(play['native']['frames'])
    advanced = poll(launcher, 'native transport advance', TRANSPORT_SECONDS, read,
                    lambda value: matches_transport(value, True, ticks, frames), interrupted)
    click('Stop')
    stopped = poll(launcher, 'Stop and rewind', TRANSPORT_SECONDS, read,
                   lambda value: matches_transport(value, False,
                                                   after_frames=int(advanced['native']['frames'])),
                   interrupted)
    foreground.append(check_foreground(pid, 'stopped'))
    print(f"Hidden and unfocused, null audio, native ticks {ticks} → {advanced['native']['ticks']}"
          f" → {stopped['native']['ticks']}. Foreground samples available: {sum(foreground)}/3.")


def shutdown(launcher, home):
    require(launcher.poll() is None, f'Launcher exited before shutdown ({launcher.returncode})')
    require(driver(home) == {'ok': True}, 'Driver did not acknowledge shutdown')
    require(wait_for_exit(launcher, 4, operation='graceful exit probe'),
            'Launcher or a child did not exit after shutdown')
    require(launcher.returncode == 0, f'Launcher exited {launcher.returncode} after shutdown')
    require(not (home / ENDPOINT).exists(), 'QA socket remained after shutdown')


def describe_group_failure(phase, launcher, error):
    # start_new_session=True gives the launcher a process group with its PID.
    operation = getattr(error, 'qa_group_operation', None)
    detail = f'{operation}: {error}' if operation else str(error)
    return f'{phase} (launcher PID/PGID {launcher.pid}): {detail}'


def main(startup=False):
    require(sys.platform == 'darwin', 'Native hidden driver smoke requires macOS')
    bundle, exe = local_bundle()
    temp = Path('/tmp').resolve(strict=True)
    home = Path(tempfile.mkdtemp(prefix='gq.', dir=temp))
    launcher = None
    issues = []
    received = None

    def interrupt(sig, _frame):
        nonlocal received
        received = sig

    # Defer INT/TERM until the next bounded checkpoint so cleanup cannot be interrupted.
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, interrupt)
    with tempfile.TemporaryFile() as log:
        exit_confirmed = False
        try:
            require(stat.S_IMODE(home.stat().st_mode) == 0o700 and home.stat().st_uid == os.getuid(),
                    'Expected an owned 0700 QA home')
            require(len(os.fsencode(home / ENDPOINT)) < 104, 'QA socket path is too long')
            require(received is None, 'Smoke interrupted')
            # Do not inherit visible QA options, recursive make flags, or the owner's HOME.
            env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'TMPDIR': str(temp), 'HOME': str(home),
                   'APP': str(bundle), 'QA_HOME': str(home), 'QA_AUTOMATION': '1'}
            started = time.perf_counter() if startup else None
            launcher = subprocess.Popen(['/usr/bin/make', '--silent', '--no-print-directory', 'qa-app'],
                                        cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                        stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            elapsed = exercise(launcher, home, exe, lambda: received is not None, started)
        except (SmokeError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
            issues.append(str(error))
        finally:
            if launcher is not None:
                try:
                    shutdown(launcher, home)
                    exit_confirmed = True
                except (SmokeError, OSError, ValueError) as error:
                    issues.append(describe_group_failure('Shutdown', launcher, error))
                    try:
                        exit_confirmed = reap_launcher(launcher)
                    except OSError as cleanup_error:
                        issues.append(describe_group_failure('Cleanup', launcher, cleanup_error))
            if launcher is None or exit_confirmed:
                shutil.rmtree(home)
            else:
                issues.append(f'Could not confirm QA process group exit; preserving its home at {home}')
        if launcher is not None:
            receipt = f'Silent QA run: {bundle} (GROOVIQ_AUDIO=null), home {home}'
            log.seek(0)
            if os.fsencode(receipt) not in log.read(4096).splitlines():
                issues.append('Launcher did not confirm the intended bundle, null audio and QA home')
        if received is not None:
            issues.append(f'Interrupted by {signal.Signals(received).name}')
        if issues:
            log.seek(max(0, log.seek(0, os.SEEK_END) - 4096))
            for issue in issues:
                print(issue, file=sys.stderr)
            print(log.read().decode(errors='replace'), end='', file=sys.stderr)
            return 128 + received if received is not None else 1
    if startup:
        print(f'Hidden launch to ready: {elapsed:.3f} ms')
    print('QA process exited cleanly and its socket and home were removed.')
    return 0


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['--startup']:
            print('Five fresh QA homes. Upper bound from make qa-app launch to hidden transport '
                  'and IPC observed, including disk check, client and 10 ms poll interval.')
            for _ in range(5):
                status = main(startup=True)
                if status:
                    sys.exit(status)
        else:
            sys.exit(main())
    except (SmokeError, OSError, ValueError, plistlib.InvalidFileException) as error:
        sys.exit(str(error))
