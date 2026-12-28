#!/usr/bin/env python3
"""Optional merged-main refresh coordinator. Never runs from a commit hook."""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shlex
import shutil
import stat
import subprocess
import sys
import uuid

from refresh_install import (PRODUCT_CRATES, AppRunning, InstallerFetchDeferred, LockBusy, Refresh, SourceChanged,
                             atomic_json, atomic_text, fetch_main, full_sha, git_environment,
                             locked, safe_path)

LABEL = 'io.github.yuriimurha.grooviq.refresh'
PRODUCT_PREFIXES = tuple(crate + '/' for crate in PRODUCT_CRATES) + ('app/src-tauri/', 'app/ui/src/', 'app/ui/public/')
SNAPSHOT_FILES = ('refresh_agent.py', 'refresh_install.py')
TERMINAL = ('closed', 'withdrawn', 'expired_notrun', 'completed')
RECOVERY_RECEIPT = 'exact-main-qualification.json'
RUN_URL = 'https://github.com/YuriiMurha/grooviq/actions/runs/'
REPO = 'YuriiMurha/grooviq'
PERF_WORKFLOW = '.github/workflows/perf.yml'
# Keep these exact job and step names in sync with perf.yml's determinism job.
DETERMINISM_JOB = 'determinism (macOS vs Windows)'
DETERMINISM_STEP = 'Compare the render hashes'
EVIDENCE_ERRORS = (OSError, RuntimeError, ValueError, subprocess.SubprocessError)


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def require_runtime():
    if sys.version_info < (3, 12):
        raise RuntimeError('Grooviq refresh requires Python 3.12+; install Homebrew python and re-enable from the reviewed checkout. Python 3.9 cannot safely extract the source archive.')


def product_path(name):
    """Test/docs changes alone do not rebuild the installed application."""
    parts = Path(name).parts
    if any(p in ('tests', 'benches', 'e2e', '__tests__') for p in parts):
        return False
    if name.endswith(('.test.ts', '.spec.ts', '.md')):
        return False
    return (name in ('Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml')
            or name.startswith(PRODUCT_PREFIXES)
            or name in ('app/ui/package.json', 'app/ui/package-lock.json', 'app/ui/index.html')
            or (name.startswith('app/ui/vite') and name.endswith(('.ts', '.js', '.mjs')))
            or (name.startswith('app/ui/tsconfig') and name.endswith('.json')))


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError('Duplicate qualification field')
    return fields


def invalid_constant(value):
    raise ValueError(f'Invalid qualification constant: {value}')


def read_evidence(path, *, jsonl=False):
    path = safe_path(path)

    def open_regular(name, flags):
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            return os.open(Path(name).name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        finally:
            os.close(directory)

    parse = dict(object_pairs_hook=unique_fields, parse_constant=invalid_constant)
    with open(path, encoding='utf-8', opener=open_regular) as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError('Qualification evidence must be a regular file')
        if not jsonl:
            row = json.load(stream, **parse)
            if not isinstance(row, dict):
                raise ValueError('Invalid exact-main qualification receipt')
            return row
        rows = []
        for line in stream:
            if not line.endswith('\n'):
                raise ValueError('Incomplete train ledger row')
            row = json.loads(line, **parse)
            if not isinstance(row, dict):
                raise ValueError('Invalid train ledger row')
            rows.append(row)
        return rows


def qualification_status(path, qualifies, *, jsonl=False):
    # Status is safe to persist: use fixed categories, never evidence or exception text.
    try:
        evidence = read_evidence(path, jsonl=jsonl)
    except FileNotFoundError:
        return 'missing'
    except (ValueError, RuntimeError):
        return 'malformed'
    except OSError:
        return 'unavailable'
    try:
        return None if qualifies(evidence) else 'mismatched'
    except EVIDENCE_ERRORS:
        return 'unavailable'


def positive_int(value):
    return type(value) is int and value > 0


def action_rows(response, key):
    rows = response.get(key) if isinstance(response, dict) else None
    if (not isinstance(rows, list) or type(response.get('total_count')) is not int
            or response['total_count'] != len(rows) or any(not isinstance(row, dict) for row in rows)):
        raise ValueError('Incomplete Actions response')
    return rows


def successful_action(row):
    return row.get('status') == 'completed' and row.get('conclusion') == 'success'


def exact_main_perf_run(run, source):
    return (isinstance(run, dict) and run.get('head_sha') == source
            and run.get('head_branch') == 'main' and run.get('event') == 'push'
            and run.get('path') == PERF_WORKFLOW and positive_int(run.get('id'))
            and positive_int(run.get('run_attempt'))
            and all(isinstance(run.get(key), dict) and run[key].get('full_name') == REPO
                    for key in ('repository', 'head_repository')))


class Agent:
    def __init__(self, repo, home=None, refresh_type=Refresh):
        self.repo = safe_path(repo)
        self.home = safe_path(home or Path.home())
        self.ops = safe_path(self.home / 'Library/Application Support/Grooviq Ops')
        self.state = safe_path(self.ops / 'automation')
        self.cache = safe_path(self.home / 'Library/Caches/Grooviq/quality-release')
        self.app = Path('/Applications/Grooviq.app')
        self.queue = self.state / 'pending.json'
        self.refresh_type = refresh_type
        self.env = git_environment(os.environ)
        self.env.update(DEVELOPER_DIR='/Library/Developer/CommandLineTools',
                        PATH=str(self.home / '.cargo/bin') + ':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin')

    def git(self, *args):
        result = subprocess.run(['git', '--no-replace-objects', '-C', str(self.repo), *args], env=self.env,
                                check=True, capture_output=True, timeout=30)
        return result.stdout if args[0] == 'show' else result.stdout.decode().strip()

    def github_api(self, path):
        result = subprocess.run(['gh', 'api', '--hostname', 'github.com', '--method', 'GET',
                                 f'repos/{REPO}/{path}'], cwd=self.repo, env=self.env,
                                check=True, capture_output=True, timeout=30)
        return json.loads(result.stdout, object_pairs_hook=unique_fields, parse_constant=invalid_constant)

    def refresher(self):
        refresh = self.refresh_type(self.repo, self.cache, self.ops, self.app)
        # Refresh strips private signing settings. Do not merge the unfiltered
        # parent environment back over that deliberate boundary.
        refresh.env.update(PATH=self.env['PATH'], DEVELOPER_DIR=self.env['DEVELOPER_DIR'])
        refresh.env.update(CARGO_TARGET_DIR=str(self.cache / 'target'), CARGO_BUILD_JOBS='2',
                           CARGO_INCREMENTAL='0', CI='1')
        return refresh

    def toolchain(self):
        for tool in ('cargo', 'node', 'npm'):
            if shutil.which(tool, path=self.env['PATH']) is None:
                raise RuntimeError('Missing ' + tool + '; install the toolchain before enabling refresh. Rust PATH is ~/.cargo/bin; Node/npm use Homebrew or /usr/local/bin.')

    def verify_origin(self):
        origin = self.git('remote', 'get-url', 'origin')
        if origin not in ('https://github.com/YuriiMurha/grooviq.git',
                          'https://github.com/YuriiMurha/grooviq',
                          'git@github.com:YuriiMurha/grooviq.git'):
            raise RuntimeError('Automatic refresh requires the canonical Grooviq origin; no foreign repository was fetched or installed')

    def read(self, path, default=None):
        safe_path(path)
        return json.loads(path.read_text()) if path.exists() else default

    def commit_tree(self, sha):
        if self.git('rev-parse', '--verify', sha + '^{commit}') != sha:
            raise ValueError('Qualification must name a commit object')
        tree = self.git('rev-parse', '--verify', sha + '^{tree}')
        if not full_sha(tree):
            raise ValueError('Could not resolve qualification tree')
        return tree

    def train_qualifies(self, row, latest, tree):
        tested = row.get('tested_batch')
        prefix = row.get('landed_prefix')
        if (row.get('status') != 'complete' or row.get('match') is not True
                or row.get('landed_tip') != latest or not full_sha(tested) or tested == latest
                or row.get('landed_tree') != tree or row.get('tested_tree') != tree
                or not positive_int(row.get('ci_run_id'))
                or not isinstance(prefix, list) or not prefix):
            return False
        if any(not isinstance(member, list) or len(member) != 2
               or not positive_int(member[0]) or not full_sha(member[1]) for member in prefix):
            return False
        numbers = [number for number, _ in prefix]
        if prefix[-1][1] != latest or len(set(numbers)) != len(numbers):
            return False
        if self.commit_tree(tested) != tree:
            return False
        # Complete is the supervisor's attestation of the tested members. Check
        # their order and the actual first-parent landings against that batch.
        message = self.git('show', '--no-patch', '--format=%B', tested, '--').decode('utf-8')
        first, *trailers = message.strip().split('\n\n')[-1].split('\n')
        base = re.fullmatch(r'Train-Base: ([0-9a-f]{40})', first)
        if base is None:
            return False
        members = []
        for line in trailers:
            if match := re.fullmatch(r'Train-PR: ([1-9][0-9]*) [0-9a-f]{40}', line):
                members.append(match[1])
            elif not re.fullmatch(r'Train-Suspect: [1-9][0-9]* [0-9a-f]{40}', line):
                return False
        if members != [str(number) for number in numbers]:
            return False
        ancestry = self.git('rev-list', '--first-parent', f'--max-count={len(prefix) + 1}', latest)
        return ancestry.splitlines() == [sha for _, sha in reversed(prefix)] + [base[1]]

    def recovery_qualifies(self, row, latest, tree):
        # After independently reviewing the exact main composition and required
        # CI evidence, Quality atomically publishes automation/exact-main-qualification.json.
        # Use the qualified EXACT_MAIN_RECOVERY record's source_sha, tree and
        # main_ci run identity below. Archived review evidence may accompany it.
        if (row.get('status') != 'qualified'
                or row.get('kind') != 'EXACT_MAIN_RECOVERY'
                or row.get('source_sha') != latest or row.get('tree') != tree):
            return False
        ci = row.get('main_ci')
        return (isinstance(ci, dict) and ci.get('status') == 'completed'
                and ci.get('conclusion') == 'success' and ci.get('event') == 'push'
                and ci.get('head_branch') == 'main' and ci.get('head_sha') == latest
                and positive_int(ci.get('id')) and positive_int(ci.get('run_attempt'))
                and ci.get('html_url') == RUN_URL + str(ci['id']))

    def qualification_deferrals(self, latest):
        try:
            tree = self.commit_tree(latest)
        except EVIDENCE_ERRORS:
            return {'main_tree': 'unavailable'}
        train = qualification_status(self.ops / 'merge-train/ledger.jsonl',
                                     lambda rows: any(self.train_qualifies(row, latest, tree) for row in rows),
                                     jsonl=True)
        if train is None:
            return {}
        recovery = qualification_status(self.state / RECOVERY_RECEIPT,
                                        lambda row: self.recovery_qualifies(row, latest, tree))
        if recovery is None:
            return {}
        return {'train_ledger': train, 'exact_main_recovery': recovery}

    def perf_deferral(self, latest):
        try:
            runs = action_rows(self.github_api('actions/workflows/perf.yml/runs?branch=main&event=push'
                                               f'&head_sha={latest}&per_page=2'), 'workflow_runs')
            if len(runs) != 1 or not exact_main_perf_run(runs[0], latest):
                return 'no unique exact-main perf run'
            run = runs[0]
            if run.get('status') != 'completed':
                return 'exact-main perf pending'
            if not successful_action(run):
                return 'exact-main perf unsuccessful'
            run_path = f"actions/runs/{run['id']}"
            jobs = action_rows(self.github_api(run_path + '/jobs?filter=latest&per_page=100'), 'jobs')
            comparison = [job for job in jobs if job.get('name') == DETERMINISM_JOB]
            if len(comparison) != 1:
                return 'no unique determinism job'
            job = comparison[0]
            if (not successful_action(job) or not positive_int(job.get('id'))
                    or job.get('run_id') != run['id'] or job.get('head_sha') != latest
                    or not positive_int(job.get('run_attempt')) or job['run_attempt'] > run['run_attempt']):
                return 'determinism unsuccessful or mismatched'
            steps = job.get('steps')
            if not isinstance(steps, list) or any(not isinstance(step, dict) for step in steps):
                return 'determinism steps unavailable'
            renders = [step for step in steps if step.get('name') == DETERMINISM_STEP]
            if len(renders) != 1 or not successful_action(renders[0]):
                return 'render comparison did not succeed'
            # A rerun may have started while reading the effective job list.
            current = self.github_api(run_path)
            if (not exact_main_perf_run(current, latest) or not successful_action(current)
                    or current['id'] != run['id'] or current['run_attempt'] != run['run_attempt']):
                return 'exact-main perf changed during verification'
        except FileNotFoundError:
            return 'GitHub CLI (gh) unavailable for exact-main perf qualification'
        except EVIDENCE_ERRORS:
            return 'exact-main perf evidence unavailable'
        return None

    def leases(self):
        # A physical exclusive operation file is an owner obligation, even after
        # a deadline. This agent never deletes or expires another actor's lease.
        for name in ('validation-lease.json', 'browser-lease.json', 'refresh-paused'):
            if os.path.lexists(self.ops / name):
                return name
        for name in ('resource-leases', 'browser-leases'):
            root = safe_path(self.ops / name)
            if not root.exists():
                continue
            for path in root.glob('*.json'):
                try:
                    status = self.read(path).get('status', '').lower()
                    if not status.startswith(TERMINAL):
                        return str(path)
                except (OSError, ValueError, AttributeError):
                    return str(path)
        return None

    def status(self):
        return {'enabled': (self.state / 'registration.json').exists()
                and not (self.state / 'disabled').exists(),
                'installed': self.read(self.ops / 'installed.json', {}),
                'pending': self.read(self.queue, None),
                'last_tick': self.read(self.state / 'last-tick.json', None),
                'blocking_lease': self.leases()}

    def record(self, value):
        value = dict(value, recorded_utc=stamp())
        atomic_json(self.state / 'last-tick.json', value)
        return value

    def perform_refresh(self, source):
        return self.refresher().refresh(_admitted_source=source)

    def tick(self):
        require_runtime()
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        if (self.state / 'disabled').exists():
            return self.record({'status': 'disabled'})
        try:
            with locked(self.state / 'tick.lock'):
                if (self.state / 'disabled').exists():
                    return self.record({'status': 'disabled'})
                return self._tick()
        except BlockingIOError:
            return {'status': 'deferred', 'reason': 'another refresh coordinator is active'}

    def _tick(self):
        lease_path = self.ops / 'validation-lease.json'
        nonce, owned = uuid.uuid4().hex, None
        try:
            self.verify_origin()
            latest = fetch_main(self.git)
            installed = self.read(self.ops / 'installed.json', {}).get('source_sha')
            if not full_sha(installed):
                raise RuntimeError('verified initial installation required')
            if installed == latest:
                if self.queue.exists():
                    self.queue.unlink()  # Only this coordinator's pending metadata.
                return self.record({'status': 'unchanged', 'source_sha': installed})
            paths = self.git('diff', '--name-only', installed, latest, '--').splitlines()
            if not any(product_path(path) for path in paths):
                return self.record({'status': 'no product changes', 'observed_main': latest,
                                    'installed_source': installed})
            atomic_json(self.queue, {'source_sha': latest, 'observed_utc': stamp()})
            reason = self.leases()
            if reason:
                return self.record({'status': 'deferred', 'reason': 'active or unresolved lease: ' + reason})
            if qualification := self.qualification_deferrals(latest):
                return self.record({'status': 'deferred', 'reason': 'no valid qualification for exact origin/main',
                                    'observed_main': latest, 'qualification': qualification})
            if perf := self.perf_deferral(latest):
                return self.record({'status': 'deferred', 'reason': perf, 'observed_main': latest})
            self.refresher().idle()
            self.toolchain()
            self.cache.mkdir(parents=True, exist_ok=True)
            with locked(self.cache / 'install.lock'):
                pass  # Refresh itself re-acquires this same nonblocking lock.
            try:
                fd = os.open(lease_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            except FileExistsError:
                return self.record({'status': 'deferred', 'reason': 'operation lease acquired by another owner'})
            owned = os.fstat(fd)
            with os.fdopen(fd, 'w') as stream:
                json.dump({'nonce': nonce, 'status': 'ACTIVE_STANDARD_REFRESH',
                           'pid': os.getpid(), 'source_sha': latest, 'started_utc': stamp()}, stream)
                stream.flush()
                os.fsync(stream.fileno())
            result = self.perform_refresh(latest)
            current = lease_path.lstat()
            if ((current.st_dev, current.st_ino) != (owned.st_dev, owned.st_ino)
                    or self.read(lease_path).get('nonce') != nonce):
                raise RuntimeError('operation lease changed; preserve foreign owner')
            lease_path.unlink()
            owned = None
            if self.queue.exists():
                self.queue.unlink()
            return self.record(result)
        except Exception as error:
            if owned is not None:
                try:
                    current = lease_path.lstat()
                    if ((current.st_dev, current.st_ino) == (owned.st_dev, owned.st_ino)
                            and self.read(lease_path).get('nonce') == nonce):
                        if isinstance(error, LockBusy) and error.path == self.cache / 'install.lock':
                            # This type is raised only before locked() yields;
                            # no installer body/transaction has been entered.
                            lease_path.unlink()
                            return self.record({'status': 'deferred', 'reason': str(error)})
                        if (isinstance(error, (AppRunning, SourceChanged, InstallerFetchDeferred))
                                and not os.path.lexists(self.ops / 'install-intent.json')):
                            # Source movement and recognized fetch failures precede reconciliation.
                            # An idle refusal can follow staging, so preserve unresolved journals
                            # and cleanup failures.
                            lease_path.unlink()
                            return self.record({'status': 'deferred', 'reason': str(error)})
                        value = self.read(lease_path)
                        value.update(status='FAILED_PROTECTED_REFRESH', error=str(error))
                        atomic_json(lease_path, value)
                except (OSError, ValueError):
                    pass
                return self.record({'status': 'failed protected', 'reason': str(error)})
            if isinstance(error, (AppRunning, BlockingIOError)):
                return self.record({'status': 'deferred', 'reason': str(error)})
            return self.record({'status': 'failed', 'reason': str(error)})

    def _owned_existing(self, path, field, registration):
        safe_path(path)
        if path.exists():
            expected = registration.get(field)
            if expected is None or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
                raise RuntimeError('foreign frontdoor/LaunchAgent preserved: ' + str(path))

    def enable(self):
        """Provision only bytes already present on fetched, protected origin/main."""
        require_runtime()
        control = self.state / 'control.json'
        previous_request = self.read(control, None)
        self.verify_origin()
        revision = fetch_main(self.git)
        payloads = {}
        for name in SNAPSHOT_FILES:
            path = Path(__file__).with_name(name)
            merged = self.git('show', revision + ':scripts/' + name)
            if path.is_symlink() or path.read_bytes() != merged:
                raise RuntimeError('enable requires exact reviewed merged source: ' + name)
            payloads[name] = merged
        common = Path(self.git('rev-parse', '--git-common-dir'))
        if not common.is_absolute():
            common = self.repo / common
        common = safe_path(common.resolve())
        if common.name != '.git' or not common.is_dir():
            raise RuntimeError('A stable shared repository is required for automatic refresh')
        stable_repo = common.parent
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        with locked(self.state / 'tick.lock'):
            registration = self.read(self.state / 'registration.json', {})
            wrapper = safe_path(self.home / 'bin/grooviq-refresh')
            plist = safe_path(self.home / 'Library/LaunchAgents' / (LABEL + '.plist'))
            self._owned_existing(wrapper, 'wrapper_sha256', registration)
            self._owned_existing(plist, 'plist_sha256', registration)
            version = safe_path(self.state / 'versions' / revision)
            version.mkdir(parents=True, exist_ok=True, mode=0o700)
            for name, raw in payloads.items():
                target = safe_path(version / name)
                if target.exists():
                    if target.read_bytes() != raw:
                        raise RuntimeError('provisioned snapshot changed')
                else:
                    with target.open('xb') as stream:
                        stream.write(raw)
            python = str(Path(sys.executable).resolve())
            script = str(version / 'refresh_agent.py')
            # A prepared review/feature checkout may be removed after merge.
            # Only Git objects are needed; no physical root Makefile is used.
            prefix = [python, '-S', '-B', script, '--repo', str(stable_repo)]
            wrapper.parent.mkdir(parents=True, exist_ok=True)
            plist.parent.mkdir(parents=True, exist_ok=True)
            text = ('#!/bin/sh\n# Grooviq verified merged refresh frontdoor\n'
                    + 'if [ ! -x ' + shlex.quote(python) + ' ]; then\n'
                    + '  echo "Grooviq refresh needs its pinned Python 3.12+; reinstall Homebrew python and re-enable from the reviewed checkout." >&2\n'
                    + '  exit 127\nfi\nexec ' + shlex.join(prefix) + ' "$@"\n')
            data = plistlib.dumps({'Label': LABEL, 'ProgramArguments': prefix + ['tick'],
                'StartInterval': 300, 'RunAtLoad': False,
                'StandardOutPath': str(self.state / 'launchd.stdout.log'),
                'StandardErrorPath': str(self.state / 'launchd.stderr.log')})
            # Mark disabled before changing registration; a failed bootstrap never
            # leaves a partially updated agent permitted to build.
            token = uuid.uuid4().hex
            with locked(self.state / 'control.lock'):
                if self.read(control, None) != previous_request:
                    return {'status': 'disabled', 'reason': 'newer control request superseded enable'}
                atomic_json(control, {'request': 'enable', 'token': token})
                atomic_text(self.state / 'disabled', 'registration in progress\n')
            if registration:
                subprocess.run(['/bin/launchctl', 'bootout', 'gui/' + str(os.getuid()) + '/' + LABEL],
                               check=False, capture_output=True, timeout=15)
            atomic_text(wrapper, text)
            wrapper.chmod(0o755)
            atomic_text(plist, data.decode())
            atomic_json(self.state / 'registration.json', {'source_sha': revision,
                'wrapper_sha256': hashlib.sha256(wrapper.read_bytes()).hexdigest(),
                'plist_sha256': hashlib.sha256(plist.read_bytes()).hexdigest(),
                'snapshot': str(version), 'repo': str(stable_repo), 'python': python})
            subprocess.run(['/bin/launchctl', 'bootstrap', 'gui/' + str(os.getuid()), str(plist)],
                           check=True, capture_output=True, timeout=15)
            with locked(self.state / 'control.lock'):
                enabled = self.read(control, {}).get('token') == token
                if enabled:
                    (self.state / 'disabled').unlink()
        return {'status': 'enabled' if enabled else 'disabled', 'interval_seconds': 300, 'frontdoor': str(wrapper),
                'source_sha': revision, 'launched_app': False}

    def disable(self):
        self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
        token = uuid.uuid4().hex
        with locked(self.state / 'control.lock'):
            atomic_json(self.state / 'control.json', {'request': 'disable', 'token': token})
            atomic_text(self.state / 'disabled', 'disabled by coordinator\n')
        try:
            with locked(self.state / 'tick.lock'):
                with locked(self.state / 'control.lock'):
                    if self.read(self.state / 'control.json', {}).get('token') != token:
                        return {'status': 'superseded', 'reason': 'newer control request superseded disable'}
                if (self.state / 'registration.json').exists():
                    subprocess.run(['/bin/launchctl', 'bootout', 'gui/' + str(os.getuid()) + '/' + LABEL],
                                   check=False, capture_output=True, timeout=15)
        except BlockingIOError:
            # An active tick keeps its original installer/children. Future ticks
            # see disabled and do no work; never bootout that retaining owner.
            return {'status': 'disabled', 'unload': 'deferred until active refresh settles'}
        return {'status': 'disabled', 'cache_and_branches_retained': True}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('command', choices=('tick', 'enable', 'status', 'disable'))
    args = parser.parse_args()
    if sys.platform != 'darwin':
        parser.error('local refresh agent requires macOS')
    value = getattr(Agent(args.repo), args.command)()
    print(json.dumps(value, indent=2))
    return 1 if value.get('status', '').startswith('failed') else 0


if __name__ == '__main__':
    sys.exit(main())
