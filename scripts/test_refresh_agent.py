"""Owned temporary fixtures only: no build, launchd registration or app launch."""
import importlib.util
import contextlib
import json
from pathlib import Path
import subprocess
import tempfile
import tomllib
import unittest
from unittest.mock import Mock, patch
from refresh_install import place

MODULE = Path(__file__).with_name('refresh_agent.py')
spec = importlib.util.spec_from_file_location('refresh_agent', MODULE) if MODULE.exists() else None
m = importlib.util.module_from_spec(spec) if spec else None
if spec:
    spec.loader.exec_module(m)


class AgentTests(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(m, 'verified merged-main agent feature is not implemented')
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name).resolve()
        self.repo = self.home / 'repo'
        self.repo.mkdir()
        (self.repo / '.git').mkdir()
        self.common_repo = self.repo
        owner = self
        self.latest, self.installed = 'b' * 40, 'a' * 40
        self.tested, self.tree = 'd' * 40, 'e' * 40
        self.trees = {self.latest: self.tree, self.tested: self.tree}
        self.known_commits = {self.latest, self.tested}
        self.train_base = self.installed
        self.first_parents = {self.latest: self.installed}
        self.paths = ['app/src-tauri/src/lib.rs']
        self.calls, self.fail_build, self.running = [], False, False
        self.perf_status = 'completed'
        self.perf_conclusion = 'success'
        self.comparison_status = 'completed'
        self.comparison_conclusion = 'success'
        self.start_app_during_build = False
        self.installer_fetch_fault = None
        self.installer_fetch_timeouts = []
        self.candidate = self.home / 'candidate.app'

        class Refresh(m.Refresh):
            def run(self, args, **kwargs):
                if args[:4] == ['git', '--no-replace-objects', '-C', str(owner.repo)]:
                    if args[4] == 'fetch':
                        owner.installer_fetch_timeouts.append(kwargs.get('timeout'))
                        if owner.installer_fetch_fault is not None:
                            owner.installer_fetch_fault(args)
                    return m.subprocess.CompletedProcess(args, 0, stdout=owner.agent.git(*args[4:]))
                owner.calls.append(tuple(args))
                if args[0] == 'ditto':
                    m.shutil.copytree(args[1], args[2])
                return m.subprocess.CompletedProcess(args, 0, stdout='')

            def running_executables(self):
                if owner.running:
                    yield self.app / 'Contents/MacOS/grooviq'

            def build(self, revision, log):
                owner.calls.append(('build', revision))
                owner.running = owner.start_app_during_build
                return owner.candidate

            def refresh(self, *, _admitted_source):
                owner.calls.append(('refresh', _admitted_source))
                if owner.fail_build:
                    raise RuntimeError('build failed')
                m.atomic_json(self.ops / 'installed.json', {'source_sha': _admitted_source})
                return {'status': 'installed', 'source_sha': _admitted_source, 'launched': False}

        class Fake(m.Agent):
            def toolchain(self):
                pass  # Fixture never discovers or invokes the host toolchain.

            def github_api(self, path):
                run = dict(id=789, run_attempt=1, status=owner.perf_status,
                           conclusion=owner.perf_conclusion, head_sha=owner.latest,
                           event='push', head_branch='main', path='.github/workflows/perf.yml',
                           repository={'full_name': 'YuriiMurha/grooviq'},
                           head_repository={'full_name': 'YuriiMurha/grooviq'})
                if path == ('actions/workflows/perf.yml/runs?branch=main&event=push'
                            f'&head_sha={owner.latest}&per_page=2'):
                    return dict(total_count=1, workflow_runs=[run])
                if path == 'actions/runs/789/jobs?filter=latest&per_page=100':
                    job = dict(id=100, run_id=789, run_attempt=1, head_sha=owner.latest,
                               name='determinism (macOS vs Windows)', status=owner.comparison_status,
                               conclusion=owner.comparison_conclusion,
                               steps=[dict(name='Compare the render hashes', status='completed',
                                           conclusion='success')])
                    return dict(total_count=1, jobs=[job])
                if path == 'actions/runs/789':
                    return run
                raise AssertionError(f'Unexpected GitHub request: {path}')

            def git(self, *args):
                owner.calls.append(('git', args))
                if args[:2] == ('remote', 'get-url'):
                    return 'https://github.com/YuriiMurha/grooviq.git'
                if args[0] == 'rev-parse':
                    if len(args) == 3 and args[2][:40] in owner.known_commits:
                        sha, suffix = args[2][:40], args[2][40:]
                        return owner.trees[sha] if suffix == '^{tree}' else sha
                    if len(args) == 3 and not args[2].startswith('refs/'):
                        raise subprocess.CalledProcessError(128, args)
                    return str(owner.common_repo / '.git') if args[1] == '--git-common-dir' else owner.latest
                if args[0] == 'diff': return '\n'.join(owner.paths)
                if args[:2] == ('show', '--no-patch'):
                    return (f'Merge train batch\n\nTrain-Base: {owner.train_base}\n'
                            f'Train-PR: 12 {"f" * 40}\n').encode()
                if args[0] == 'rev-list':
                    _, traversal, limit, commit = args
                    owner.assertEqual(traversal, '--first-parent')
                    owner.assertTrue(limit.startswith('--max-count='))
                    history = []
                    for _ in range(int(limit.removeprefix('--max-count='))):
                        if commit is None:
                            break
                        history.append(commit)
                        commit = owner.first_parents.get(commit)
                    return '\n'.join(history)
                if args[0] == 'show': return b'merged source\n'
                return ''

        self.agent = Fake(self.repo, self.home, refresh_type=Refresh)
        self.agent.ops.mkdir(parents=True)
        self.agent.app = self.home / 'Applications/Grooviq.app'
        self.agent.app.parent.mkdir()
        m.atomic_json(self.agent.ops / 'installed.json', {'source_sha': self.installed})
        self.ledger = self.agent.ops / 'merge-train/ledger.jsonl'
        self.ledger.parent.mkdir()
        self.recovery = self.agent.state / 'exact-main-qualification.json'
        self.write_train()

    def train_row(self):
        return dict(recorded_utc='2026-11-30T08:00:00+00:00', tested_batch=self.tested,
                    landed_tip=self.latest, landed_prefix=[[12, self.latest]],
                    landed_tree=self.tree, tested_tree=self.tree, match=True,
                    ci_run_id=123, status='complete')

    def write_train(self):
        self.known_commits.add(self.latest)
        self.trees[self.latest] = self.tree
        self.ledger.write_text(json.dumps(self.train_row()) + '\n')

    def recovery_row(self):
        return dict(status='qualified', kind='EXACT_MAIN_RECOVERY', source_sha=self.latest,
                    tree=self.tree, main_ci=dict(status='completed', conclusion='success',
                    event='push', head_branch='main', head_sha=self.latest, id=456,
                    run_attempt=1, html_url='https://github.com/YuriiMurha/grooviq/actions/runs/456'))

    def test_latest_main_installs_once_and_next_tick_skips(self):
        receipt = self.prepared_bundles()
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh):
            self.assertEqual(self.agent.tick()['status'], 'installed')
        self.assertEqual(json.loads(receipt.read_text())['source_sha'], self.latest)
        self.assertEqual((self.agent.app / 'Contents/MacOS/grooviq').read_bytes(), b'new')
        self.assertEqual(self.agent.tick()['status'], 'unchanged')
        self.assertEqual([c for c in self.calls if c[0] == 'build'], [('build', self.latest)])
        self.assertFalse((self.agent.ops / 'validation-lease.json').exists())

    def test_completed_train_defers_before_lease_until_exact_main_perf_and_comparison_pass(self):
        receipt = self.prepared_bundles()
        prior = receipt.read_bytes()
        lease = self.agent.ops / 'validation-lease.json'
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh):
            self.perf_status, self.perf_conclusion = 'in_progress', None
            self.assertEqual(self.agent.tick()['status'], 'deferred')
            self.perf_status, self.perf_conclusion = 'completed', 'success'
            self.comparison_conclusion = 'skipped'
            self.assertEqual(self.agent.tick()['status'], 'deferred')
            self.assertFalse(lease.exists())
            self.assertEqual(receipt.read_bytes(), prior)
            self.assertEqual(json.loads(self.agent.queue.read_text())['source_sha'], self.latest)
            self.assertFalse(any(call[0] in ('build', 'ditto') for call in self.calls))
            self.comparison_conclusion = 'success'
            self.assertEqual(self.agent.tick()['status'], 'installed')
        self.assertEqual([call for call in self.calls if call[0] == 'build'], [('build', self.latest)])

    def test_exact_main_perf_rejects_malformed_or_mismatched_action_evidence(self):
        read = self.agent.github_api
        runs = ('actions/workflows/perf.yml/runs?branch=main&event=push'
                f'&head_sha={self.latest}&per_page=2')
        jobs = 'actions/runs/789/jobs?filter=latest&per_page=100'
        current = 'actions/runs/789'
        cases = (
            (runs, lambda row: row['workflow_runs'][0].update(head_sha=self.installed)),
            (runs, lambda row: row['workflow_runs'][0].update(head_branch='not-main')),
            (runs, lambda row: row['workflow_runs'][0].update(event='workflow_dispatch')),
            (runs, lambda row: row['workflow_runs'][0].update(path='.github/workflows/ci.yml')),
            (runs, lambda row: row['workflow_runs'][0].update(repository={'full_name': 'fork/grooviq'})),
            (runs, lambda row: row['workflow_runs'][0].update(head_repository={'full_name': 'fork/grooviq'})),
            (runs, lambda row: row['workflow_runs'][0].update(run_attempt=True)),
            (runs, lambda row: row['workflow_runs'][0].update(conclusion='failure')),
            (runs, lambda row: row.update(total_count=2, workflow_runs=row['workflow_runs'] * 2)),
            (runs, lambda row: row.update(total_count=2)),
            (jobs, lambda row: row.update(total_count=2, jobs=row['jobs'] * 2)),
            (jobs, lambda row: row.update(jobs=['unexpected evidence'])),
            (jobs, lambda row: row['jobs'][0].update(head_sha=self.installed)),
            (jobs, lambda row: row['jobs'][0].update(id=0)),
            (jobs, lambda row: row['jobs'][0].update(run_id=780)),
            (jobs, lambda row: row['jobs'][0].update(run_attempt=2)),
            # A superseded main run can be green with no render comparison.
            (jobs, lambda row: row['jobs'][0].update(conclusion='skipped', runner_id=None, steps=[])),
            (jobs, lambda row: row['jobs'][0].update(steps=[])),
            (jobs, lambda row: row['jobs'][0].update(steps='unexpected evidence')),
            (jobs, lambda row: row['jobs'][0]['steps'].extend(row['jobs'][0]['steps'][:])),
            (jobs, lambda row: row['jobs'][0]['steps'][0].update(conclusion='skipped')),
            (current, lambda row: row.update(run_attempt=2)),
            (current, lambda row: row.update(head_sha=self.installed)),
            (current, lambda row: row.update(status='queued', conclusion=None)),
        )
        for path, alter in cases:
            with self.subTest(path=path, alter=alter):
                def read_changed(request):
                    result = read(request)
                    if request == path:
                        alter(result)
                    return result

                with patch.object(self.agent, 'github_api', side_effect=read_changed):
                    self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertFalse(any(call[0] == 'refresh' for call in self.calls))

    def test_missing_github_cli_reports_why_exact_main_perf_cannot_be_checked(self):
        with patch.object(self.agent, 'github_api', side_effect=FileNotFoundError('gh')):
            tick = self.agent.tick()
        self.assertEqual(tick['status'], 'deferred')
        self.assertEqual(tick['reason'], 'GitHub CLI (gh) unavailable for exact-main perf qualification')
        self.assertFalse(any(call[0] == 'refresh' for call in self.calls))

    def test_perf_outage_defers_a_qualified_exact_main_recovery(self):
        self.ledger.unlink()
        self.recovery.parent.mkdir(parents=True, exist_ok=True)
        m.atomic_json(self.recovery, self.recovery_row())
        with patch.object(self.agent, 'github_api', side_effect=subprocess.TimeoutExpired(['gh'], 30)):
            tick = self.agent.tick()
        self.assertEqual((tick['status'], tick['reason']), ('deferred', 'exact-main perf evidence unavailable'))
        self.assertFalse((self.agent.ops / 'validation-lease.json').exists())
        self.assertFalse(any(call[0] == 'refresh' for call in self.calls))

    def test_successful_rerun_can_retain_an_earlier_effective_comparison(self):
        read = self.agent.github_api

        def reattempt(path):
            result = read(path)
            if '/workflows/' in path:
                result['workflow_runs'][0]['run_attempt'] = 2
            elif path == 'actions/runs/789':
                result['run_attempt'] = 2
            return result

        with patch.object(self.agent, 'github_api', side_effect=reattempt):
            self.assertEqual(self.agent.tick()['status'], 'installed')

    def test_perf_evidence_uses_only_bounded_canonical_github_reads(self):
        path = 'actions/runs/789'
        args = ['gh', 'api', '--hostname', 'github.com', '--method', 'GET', 'repos/YuriiMurha/grooviq/' + path]
        response = subprocess.CompletedProcess(args, 0, stdout=b'{"id":789}')
        with patch.object(m.subprocess, 'run', return_value=response) as run:
            self.assertEqual(m.Agent.github_api(self.agent, path), {'id': 789})
        run.assert_called_once_with(args, cwd=self.agent.repo, env=self.agent.env,
                                    check=True, capture_output=True, timeout=30)

    def test_perf_evidence_refuses_duplicate_json_fields(self):
        response = subprocess.CompletedProcess(['gh'], 0, stdout=b'{"id":788,"id":789}')
        with patch.object(m.subprocess, 'run', return_value=response), self.assertRaises(ValueError):
            m.Agent.github_api(self.agent, 'actions/runs/789')

    def test_unqualified_product_main_preserves_app_and_receipt(self):
        self.ledger.unlink()
        self.assert_evidence_denied(self.prepared_bundles())

    def assert_evidence_denied(self, receipt):
        prior = receipt.read_bytes()
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh):
            result = self.agent.tick()
        self.assertEqual(result['status'], 'deferred', (self.calls, receipt.read_text()))
        self.assertFalse(any(call[0] in ('build', 'ditto') for call in self.calls))
        self.assertEqual(receipt.read_bytes(), prior)
        self.assertEqual((self.agent.app / 'Contents/MacOS/grooviq').read_bytes(), b'old')
        self.assertEqual(json.loads(self.agent.queue.read_text())['source_sha'], self.latest)
        self.assertFalse((self.agent.ops / 'validation-lease.json').exists())
        return result

    def test_deferral_reports_missing_qualification_sources(self):
        self.ledger.unlink()
        result = self.assert_evidence_denied(self.prepared_bundles())
        self.assertEqual(result.get('qualification'), {
            'train_ledger': 'missing', 'exact_main_recovery': 'missing',
        })

    def test_deferral_reports_bad_qualification_without_recording_evidence_bytes(self):
        self.ledger.write_text('{private fixture bytes')
        self.recovery.parent.mkdir()
        m.atomic_json(self.recovery, dict(self.recovery_row(), tree='f' * 40, private='private fixture bytes'))
        result = self.assert_evidence_denied(self.prepared_bundles())
        self.assertEqual(result.get('qualification'), {
            'train_ledger': 'malformed', 'exact_main_recovery': 'mismatched',
        })
        self.assertNotIn('private fixture bytes', (self.agent.state / 'last-tick.json').read_text())

    def test_deferral_reports_mismatched_train_and_malformed_recovery(self):
        self.ledger.write_text(json.dumps(dict(self.train_row(), landed_tree='f' * 40)) + '\n')
        self.recovery.parent.mkdir()
        self.recovery.write_text('[]')
        result = self.assert_evidence_denied(self.prepared_bundles())
        self.assertEqual(result.get('qualification'), {
            'train_ledger': 'mismatched', 'exact_main_recovery': 'malformed',
        })

    def test_invalid_train_evidence_preserves_app_and_receipt(self):
        receipt = self.prepared_bundles()
        row = self.train_row()
        for label, text in {
            'partial': json.dumps(dict(row, status='partial')),
            'failed': json.dumps(dict(row, status='failed')),
            'mismatch': json.dumps(dict(row, match=False)),
            'wrong recorded trees': json.dumps(dict(row, landed_tree='1' * 40, tested_tree='1' * 40)),
            'wrong member': json.dumps(dict(row, landed_prefix=[[99, self.latest]])),
            'wrong landing': json.dumps(dict(row, landed_prefix=[[12, self.installed]])),
            'unavailable tested object': json.dumps(dict(row, tested_batch='1' * 40)),
            'missing run': json.dumps(dict(row, ci_run_id=None)),
            'malformed prefix': json.dumps(dict(row, landed_prefix=[None])),
            'stale tip': json.dumps(dict(row, landed_tip=self.installed)),
            'abbreviated batch': json.dumps(dict(row, tested_batch=self.tested[:8])),
            'invalid JSON': '{',
            'duplicate key': json.dumps(row)[:-1] + ', "status": "complete"}',
        }.items():
            with self.subTest(label=label):
                self.ledger.write_text(text + '\n')
                self.assert_evidence_denied(receipt)

    def test_train_checks_the_tested_objects_tree_independently(self):
        self.trees[self.tested] = '1' * 40
        self.assert_evidence_denied(self.prepared_bundles())

    def test_train_checks_the_landed_objects_tree_independently(self):
        self.trees[self.latest] = '1' * 40
        self.assert_evidence_denied(self.prepared_bundles())

    def test_train_rejects_a_base_outside_the_recorded_first_parent_history(self):
        self.train_base = '1' * 40
        self.assert_evidence_denied(self.prepared_bundles())

    def test_train_rejects_an_extra_commit_between_the_base_and_landing(self):
        extra = '1' * 40
        self.first_parents[self.latest] = extra
        self.first_parents[extra] = self.train_base
        self.assert_evidence_denied(self.prepared_bundles())

    def test_train_evidence_symlinks_are_refused(self):
        receipt = self.prepared_bundles()
        external = self.home / 'external'
        external.mkdir()
        self.ledger.rename(external / 'ledger.jsonl')
        self.ledger.symlink_to(external / 'ledger.jsonl')
        self.assert_evidence_denied(receipt)
        self.ledger.unlink()
        self.ledger.parent.rmdir()
        self.ledger.parent.symlink_to(external)
        self.assert_evidence_denied(receipt)

    def test_exact_main_recovery_installs_with_its_own_evidence(self):
        self.ledger.write_text('{')
        self.recovery.parent.mkdir()
        m.atomic_json(self.recovery, self.recovery_row())
        receipt = self.prepared_bundles()
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh):
            self.assertEqual(self.agent.tick()['status'], 'installed')
        self.assertEqual(json.loads(receipt.read_text())['source_sha'], self.latest)
        self.assertEqual((self.agent.app / 'Contents/MacOS/grooviq').read_bytes(), b'new')
        self.assertEqual([call for call in self.calls if call[0] == 'build'], [('build', self.latest)])

    def test_invalid_exact_main_recovery_is_denied(self):
        self.ledger.unlink()
        self.recovery.parent.mkdir()
        receipt = self.prepared_bundles()
        row = self.recovery_row()
        main_ci = row['main_ci']
        for changes in (
            dict(status='pending'), dict(kind='TRAIN'), dict(tree='1' * 40),
            dict(source_sha=self.installed), dict(main_ci=[]),
            dict(main_ci=dict(main_ci, conclusion='failure')),
            dict(main_ci=dict(main_ci, status='in_progress')),
            dict(main_ci=dict(main_ci, event='pull_request')),
            dict(main_ci=dict(main_ci, head_branch='merge-train/batch')),
            dict(main_ci=dict(main_ci, head_sha=self.installed)),
            dict(main_ci=dict(main_ci, run_attempt=True)),
            dict(main_ci=dict(main_ci, html_url='https://github.com/other/repo/actions/runs/456')),
        ):
            with self.subTest(changes=changes):
                m.atomic_json(self.recovery, dict(row, **changes))
                self.assert_evidence_denied(receipt)
        self.recovery.write_bytes(b'\xff')
        self.assert_evidence_denied(receipt)
        self.recovery.unlink()
        elsewhere = self.home / 'elsewhere.json'
        m.atomic_json(elsewhere, row)
        self.recovery.symlink_to(elsewhere)
        self.assert_evidence_denied(receipt)

    def test_main_advance_during_second_fetch_defers_and_preserves_queue(self):
        receipt = self.prepared_bundles()
        admitted = self.latest
        git = self.agent.git
        fetches = 0

        def advance(*args):
            nonlocal fetches
            if args[0] == 'fetch':
                fetches += 1
                if fetches == 2:
                    self.latest = 'c' * 40
            return git(*args)

        with patch.object(self.agent, 'git', side_effect=advance):
            prior = receipt.read_bytes()
            with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh):
                result = self.agent.tick()
            self.assertEqual(fetches, 2)
            self.assertEqual(result['status'], 'deferred')
            self.assertIn('main changed', result['reason'])
            self.assertFalse(any(call[0] in ('build', 'ditto') for call in self.calls))
            self.assertEqual(receipt.read_bytes(), prior)
            self.assertEqual((self.agent.app / 'Contents/MacOS/grooviq').read_bytes(), b'old')
            self.assertEqual(json.loads(self.agent.queue.read_text())['source_sha'], admitted)
            self.assertFalse((self.agent.ops / 'validation-lease.json').exists())
        self.assert_evidence_denied(receipt)

    def expect_second_fetch_fault(self, fault, status):
        receipt = self.prepared_bundles()
        prior = receipt.read_bytes()
        self.installer_fetch_fault = fault
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh), \
                patch.object(self.agent.refresh_type, 'reconcile', side_effect=AssertionError('entered reconciliation')):
            result = self.agent.tick()
        self.assertFalse(any(call[0] in ('build', 'ditto') for call in self.calls))
        self.assertEqual(receipt.read_bytes(), prior)
        self.assertEqual((self.agent.app / 'Contents/MacOS/grooviq').read_bytes(), b'old')
        self.assertEqual(json.loads(self.agent.queue.read_text())['source_sha'], self.latest)
        self.assertEqual(result['status'], status, result)
        self.assertEqual(self.installer_fetch_timeouts, [30])
        return result, receipt

    @staticmethod
    def disconnected_fetch(args, returncode=128):
        raise subprocess.CalledProcessError(returncode, args, stderr=(
            "fatal: unable to access 'https://github.com/YuriiMurha/grooviq.git/': "
            'Could not resolve host: github.com\n'))

    def assert_installer_fetch_allows_next_tick(self, fault, reason):
        lease = self.agent.ops / 'validation-lease.json'
        result, receipt = self.expect_second_fetch_fault(fault, 'deferred')
        self.assertIn(reason, result['reason'])
        self.assertFalse(lease.exists())
        self.installer_fetch_fault = None
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh):
            self.assertEqual(self.agent.tick()['status'], 'installed')
        self.assertEqual(self.installer_fetch_timeouts, [30, 30])
        self.assertEqual([call for call in self.calls if call[0] == 'build'], [('build', self.latest)])
        self.assertEqual(json.loads(receipt.read_text())['source_sha'], self.latest)

    def test_confirmed_installer_transport_failure_allows_next_tick(self):
        self.assert_installer_fetch_allows_next_tick(self.disconnected_fetch, 'transport')

    def test_confirmed_installer_ref_lock_failure_allows_next_tick(self):
        def lock(args):
            raise subprocess.CalledProcessError(1, args, stderr=(
                f"error: cannot lock ref 'refs/remotes/origin/main': is at {self.latest} "
                f"but expected {self.installed}\n"))

        self.assert_installer_fetch_allows_next_tick(lock, 'ref lock')

    def assert_installer_fetch_classification(self, diagnostic, reason):
        failure = subprocess.CalledProcessError(128, ('git', 'fetch'), stderr=diagnostic)
        git = Mock(side_effect=failure)
        with self.assertRaises((m.InstallerFetchDeferred, subprocess.CalledProcessError)) as caught:
            m.fetch_main(git, before_install=True)
        git.assert_called_once()
        self.assertEqual(git.call_args.args[0], 'fetch')
        if reason:
            self.assertIsInstance(caught.exception, m.InstallerFetchDeferred)
            self.assertIn(reason, str(caught.exception))
        else:
            self.assertIs(caught.exception, failure)

    def test_installer_fetch_classifier_accepts_confirmed_diagnostics(self):
        https = "fatal: unable to access 'https://github.com/YuriiMurha/grooviq.git/': "
        lock = "error: cannot lock ref 'refs/remotes/origin/main': "
        for label, diagnostic, reason in (
            ('HTTPS DNS', https + 'Could not resolve host: github.com', 'transport'),
            ('HTTPS connect', https + 'Failed to connect to github.com port 443: Could not connect to server',
             'transport'),
            ('HTTPS 5xx', https + 'The requested URL returned error: 503', 'transport'),
            ('SSH timeout', 'ssh: connect to host github.com port 22: Connection timed out', 'transport'),
            ('SSH refused', 'ssh: connect to host github.com port 22: Connection refused', 'transport'),
            ('SSH no route', 'ssh: connect to host github.com port 22: No route to host\r\n', 'transport'),
            ('SSH DNS', 'ssh: Could not resolve hostname github.com: Name or service not known', 'transport'),
            ('ref advanced', lock + f'is at {self.latest} but expected {self.installed}', 'ref lock'),
            ('lock exists', lock + "Unable to create '/fixture/.git/refs/remotes/origin/main.lock': File exists.",
             'ref lock'),
        ):
            with self.subTest(label=label):
                self.assert_installer_fetch_classification(diagnostic, reason)

    def test_installer_fetch_classifier_rejects_lookalikes(self):
        https = "fatal: unable to access 'https://github.com/YuriiMurha/grooviq.git/': "
        lock = "error: cannot lock ref 'refs/remotes/origin/main': "
        for label, diagnostic in (
            ('TLS certificate', https + 'SSL certificate problem: unable to get local issuer certificate'),
            ('HTTP 4xx', https + 'The requested URL returned error: 403'),
            ('wrong URL', https.replace('YuriiMurha', 'other') + 'Could not resolve host: github.com'),
            ('remote output', 'remote: ' + https + 'Could not resolve host: github.com'),
            ('wrong ref', lock.replace('/main', '/other') + f'is at {self.latest} but expected {self.installed}'),
            ('ref permission',
             lock + "Unable to create '/fixture/.git/refs/remotes/origin/main.lock': Permission denied."),
            ('SSH permission', 'git@github.com: Permission denied (publickey).'),
        ):
            with self.subTest(label=label):
                self.assert_installer_fetch_classification(diagnostic, None)

    def test_signalled_installer_fetch_preserves_protection(self):
        self.expect_second_fetch_fault(lambda args: self.disconnected_fetch(args, -9), 'failed protected')
        lease = self.agent.ops / 'validation-lease.json'
        self.assertEqual(json.loads(lease.read_text())['status'], 'FAILED_PROTECTED_REFRESH')
        self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertEqual(self.installer_fetch_timeouts, [30])

    def test_installer_fetch_timeout_preserves_protection(self):
        def timeout(args):
            raise subprocess.TimeoutExpired(args, 30)

        self.expect_second_fetch_fault(timeout, 'failed protected')
        lease = self.agent.ops / 'validation-lease.json'
        self.assertEqual(json.loads(lease.read_text())['status'], 'FAILED_PROTECTED_REFRESH')
        self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertEqual(self.installer_fetch_timeouts, [30])

    def test_unconfirmed_installer_fetch_failure_preserves_protection(self):
        def unknown(args):
            raise subprocess.CalledProcessError(128, args, stderr=(
                "fatal: Authentication failed for 'https://github.com/YuriiMurha/grooviq.git/'\n"
                'remote: Could not resolve host: github.com\n'))

        self.expect_second_fetch_fault(unknown, 'failed protected')
        lease = self.agent.ops / 'validation-lease.json'
        self.assertEqual(json.loads(lease.read_text())['status'], 'FAILED_PROTECTED_REFRESH')

    def test_installer_transport_failure_preserves_prior_intent(self):
        intent = self.agent.ops / 'install-intent.json'
        intent.write_bytes(b'prior unsettled fixture')
        self.expect_second_fetch_fault(self.disconnected_fetch, 'failed protected')
        self.assertEqual(intent.read_bytes(), b'prior unsettled fixture')
        lease = self.agent.ops / 'validation-lease.json'
        self.assertEqual(json.loads(lease.read_text())['status'], 'FAILED_PROTECTED_REFRESH')

    def test_installer_transport_failure_protects_dangling_intent_path(self):
        intent = self.agent.ops / 'install-intent.json'
        intent.symlink_to(self.home / 'missing-intent')
        self.expect_second_fetch_fault(self.disconnected_fetch, 'failed protected')
        self.assertTrue(intent.is_symlink())
        lease = self.agent.ops / 'validation-lease.json'
        self.assertEqual(json.loads(lease.read_text())['status'], 'FAILED_PROTECTED_REFRESH')

    def test_installer_transport_failure_preserves_replacement_lease(self):
        lease = self.agent.ops / 'validation-lease.json'
        foreign = self.agent.ops / 'foreign-lease.json'
        replacement = None

        def replace_lease(args):
            nonlocal replacement
            # Keep the nonce so this exercises inode identity independently.
            replacement = lease.read_bytes() + b'\n'
            foreign.write_bytes(replacement)
            foreign.replace(lease)
            self.disconnected_fetch(args)

        self.expect_second_fetch_fault(replace_lease, 'failed protected')
        self.assertEqual(lease.read_bytes(), replacement)

    def test_installer_transport_failure_preserves_changed_nonce_on_same_inode(self):
        lease = self.agent.ops / 'validation-lease.json'

        def change_nonce(args):
            inode = lease.stat().st_ino
            lease.write_bytes(b'{"nonce":"foreign"}')
            self.assertEqual(lease.stat().st_ino, inode)
            self.disconnected_fetch(args)

        self.expect_second_fetch_fault(change_nonce, 'failed protected')
        self.assertEqual(lease.read_bytes(), b'{"nonce":"foreign"}')

    def test_installer_transport_failure_keeps_lease_if_release_fails(self):
        lease = self.agent.ops / 'validation-lease.json'
        unlink = Path.unlink

        def fail_release(path, *args, **kwargs):
            if path == lease:
                raise OSError('fixture could not remove lease')
            return unlink(path, *args, **kwargs)

        with patch.object(Path, 'unlink', fail_release):
            self.expect_second_fetch_fault(self.disconnected_fetch, 'failed protected')
        self.assertTrue(lease.is_file())
        self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertEqual(self.installer_fetch_timeouts, [30])

    def test_transport_lookalike_during_build_preserves_protection(self):
        receipt = self.prepared_bundles()
        prior = receipt.read_bytes()
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh), \
                patch.object(self.agent.refresh_type, 'build', side_effect=lambda *args: self.disconnected_fetch(args)):
            result = self.agent.tick()
        self.assertEqual(result['status'], 'failed protected')
        lease = self.agent.ops / 'validation-lease.json'
        self.assertEqual(json.loads(lease.read_text())['status'], 'FAILED_PROTECTED_REFRESH')
        self.assertEqual(receipt.read_bytes(), prior)
        self.assertEqual(json.loads(self.agent.queue.read_text())['source_sha'], self.latest)

    def test_main_advance_after_second_check_keeps_admitted_build_and_receipt(self):
        receipt = self.prepared_bundles()
        admitted = self.latest
        newer = 'c' * 40
        intent = self.agent.ops / 'install-intent.json'
        build = self.agent.refresh_type.build
        staged_sources = []

        def advance(refresh):
            m.Refresh.reconcile(refresh)
            self.assertEqual(sum(call[0] == 'git' and call[1][0] == 'fetch' for call in self.calls), 2)
            self.latest = newer

        def build_with_revision(refresh, revision, log):
            bundle = build(refresh, revision, log)
            (bundle / 'Contents/MacOS/grooviq').write_text(revision)
            return bundle

        def observe_placement(stage, app, previous, verify):
            staged_sources.append((json.loads(intent.read_text())['record']['source_sha'],
                                   (stage / 'Contents/MacOS/grooviq').read_text()))
            place(stage, app, previous, verify)

        with patch.object(self.agent.refresh_type, 'reconcile', advance), \
                patch.object(self.agent.refresh_type, 'build', build_with_revision), \
                patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh), \
                patch('refresh_install.place', side_effect=observe_placement):
            result = self.agent.tick()
        self.assertEqual(result['status'], 'installed')
        self.assertEqual(result['main_after_install'], newer)
        self.assertEqual(result['source_sha'], admitted)
        self.assertEqual([call for call in self.calls if call[0] == 'build'], [('build', admitted)])
        self.assertEqual(json.loads(receipt.read_text())['source_sha'], admitted)
        self.assertEqual(staged_sources, [(admitted, admitted)])
        self.assertEqual((self.agent.app / 'Contents/MacOS/grooviq').read_text(), admitted)

    def test_foreign_origin_refuses_before_fetch_or_build(self):
        original = self.agent.git
        def foreign(*args):
            if args[:2] == ('remote', 'get-url'):
                return 'https://example.invalid/another/project.git'
            return original(*args)
        with patch.object(self.agent, 'git', side_effect=foreign):
            self.assertEqual(self.agent.tick()['status'], 'failed')
        self.assertFalse(any(c[0] == 'refresh' or c[:1] == ('git',) and c[1][0] == 'fetch'
                             for c in self.calls))

    def test_foreign_origin_cannot_register_a_scheduler(self):
        original = self.merged_sources()
        def foreign(*args):
            if args[:2] == ('remote', 'get-url'):
                return 'https://example.invalid/another/project.git'
            return original(*args)
        with patch.object(self.agent, 'git', side_effect=foreign), \
                patch.object(m.subprocess, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'canonical Grooviq origin'):
                self.agent.enable()
            run.assert_not_called()
        self.assertFalse((self.home / 'bin/grooviq-refresh').exists())

    def test_docs_and_test_only_do_not_build_or_change_installed_source(self):
        self.ledger.unlink()
        self.paths = ['README.md', 'app/ui/e2e/bpm-save.e2e.ts', 'engine/tests/safety.rs',
                      '.github/workflows/ci.yml']
        self.assertEqual(self.agent.tick()['status'], 'no product changes')
        self.assertFalse(any(c[0] == 'refresh' for c in self.calls))
        self.assertEqual(json.loads((self.agent.ops / 'installed.json').read_text())['source_sha'], self.installed)

    def test_product_inputs_are_conservative(self):
        for path in ['app/ui/src/app.css', 'app/ui/package-lock.json', 'app/src-tauri/tauri.conf.json',
                     'engine/src/lib.rs', 'dsp/Cargo.toml', 'Cargo.lock', 'app/ui/vite.config.ts',
                     'app/ui/public/icon.svg', 'app/ui/tsconfig.app.json']:
            self.assertTrue(m.product_path(path), path)
        self.assertFalse(m.product_path('docs/research.md'))

    def test_offline_only_change_reaches_qualified_refresh(self):
        self.paths = ['offline/src/lib.rs']
        self.assertEqual(self.agent.tick()['status'], 'installed')
        self.assertIn(('refresh', self.latest), self.calls)

    def test_workspace_crates_are_classified_for_refresh(self):
        with (MODULE.parent.parent / 'Cargo.toml').open('rb') as manifest:
            members = set(tomllib.load(manifest)['workspace']['members'])
        for crate in members | {'sound-index', 'tools/starter-sounds'}:
            with self.subTest(crate=crate):
                product = crate not in {'tests/golden', 'tools/qa-fixture', 'tools/starter-sounds'}
                self.assertEqual(m.product_path(f'{crate}/Cargo.toml'), product)
                self.assertEqual(m.product_path(f'{crate}/src/lib.rs'), product)
                self.assertFalse(m.product_path(f'{crate}/tests/check.rs'))
        self.assertFalse(m.product_path('offline-docs/src/lib.rs'))

    def test_validation_lease_defers_and_preserves_foreign_bytes(self):
        lease = self.agent.ops / 'validation-lease.json'
        lease.write_bytes(b'foreign actual owner')
        self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertEqual(lease.read_bytes(), b'foreign actual owner')
        self.assertFalse(any(c[0] == 'refresh' for c in self.calls))

    def test_active_or_unknown_resource_lease_defers_but_closed_does_not(self):
        directory = self.agent.ops / 'resource-leases'
        directory.mkdir()
        lease = directory / 'fixture.json'
        lease.write_text('{"status":"ACTIVE", "absolute_deadline_utc":"2000-01-01T00:00:00Z"}')
        self.assertEqual(self.agent.tick()['status'], 'deferred')
        lease.write_text('{')
        self.assertEqual(self.agent.tick()['status'], 'deferred')
        lease.write_text('{"status":"CLOSED_ACTUAL_HANDOFF"}')
        self.assertEqual(self.agent.tick()['status'], 'installed')

    def test_running_app_defers_without_build(self):
        self.running = True
        self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertFalse(any(c[0] == 'refresh' for c in self.calls))

    def prepared_bundles(self):
        for path, contents in [(self.agent.app, b'old'), (self.candidate, b'new')]:
            executable = path / 'Contents/MacOS/grooviq'
            executable.parent.mkdir(parents=True)
            executable.write_bytes(contents)
            (path / 'Contents/Info.plist').write_bytes(m.plistlib.dumps({
                'CFBundleIdentifier': 'io.github.yuriimurha.grooviq',
                'CFBundleExecutable': 'grooviq',
            }))
        receipt = self.agent.ops / 'installed.json'
        m.atomic_json(receipt, {
            'source_sha': self.installed,
            'installed_executable_sha256': m.hashlib.sha256(b'old').hexdigest(),
        })
        return receipt

    def test_app_started_during_build_defers_and_retries_after_exit(self):
        receipt = self.prepared_bundles()
        prior = receipt.read_bytes()
        self.start_app_during_build = True
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh):
            result = self.agent.tick()
            self.assertIn(('build', self.latest), self.calls)
            self.assertTrue(any(call[0] == 'ditto' for call in self.calls))
            self.assertEqual(receipt.read_bytes(), prior)
            self.assertEqual((self.agent.app / 'Contents/MacOS/grooviq').read_bytes(), b'old')
            self.assertFalse(list(self.agent.app.parent.glob('.Grooviq-quality-stage-*')))
            self.assertFalse((self.agent.ops / 'install-intent.json').exists())
            self.assertEqual(result['status'], 'deferred')
            self.assertFalse((self.agent.ops / 'validation-lease.json').exists())
            self.assertEqual(json.loads(self.agent.queue.read_text())['source_sha'], self.latest)
            self.running = self.start_app_during_build = False
            self.assertEqual(self.agent.tick()['status'], 'installed')

        landed = json.loads(receipt.read_text())
        self.assertEqual(landed['source_sha'], self.latest)
        self.assertEqual((self.agent.app / 'Contents/MacOS/grooviq').read_bytes(), b'new')
        self.assertEqual((Path(landed['previous_app']) / 'Contents/MacOS/grooviq').read_bytes(), b'old')
        self.assertFalse(self.agent.queue.exists())

    def test_failed_stage_cleanup_after_app_started_preserves_protection(self):
        receipt = self.prepared_bundles()
        prior = receipt.read_bytes()
        self.start_app_during_build = True
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh), \
                patch.object(m.shutil, 'rmtree', side_effect=OSError('staging cleanup failed')):
            result = self.agent.tick()
        self.assertEqual(result['status'], 'failed protected')
        self.assertEqual(result['reason'], 'staging cleanup failed')
        self.assertEqual(receipt.read_bytes(), prior)
        self.assertEqual((self.agent.app / 'Contents/MacOS/grooviq').read_bytes(), b'old')
        self.assertEqual(len(list(self.agent.app.parent.glob('.Grooviq-quality-stage-*'))), 1)
        lease = self.agent.ops / 'validation-lease.json'
        self.assertEqual(json.loads(lease.read_text())['status'], 'FAILED_PROTECTED_REFRESH')
        self.assertTrue(self.agent.queue.exists())
        self.running = False
        self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertEqual(self.calls.count(('build', self.latest)), 1)

    def test_app_started_during_build_preserves_unsettled_install_intent(self):
        receipt = self.prepared_bundles()
        prior = receipt.read_bytes()
        self.start_app_during_build = True
        intent = self.agent.ops / 'install-intent.json'
        build = self.agent.refresh_type.build

        def write_intent(refresh, revision, log):
            bundle = build(refresh, revision, log)
            intent.write_text('unsettled placement')
            return bundle

        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh), \
                patch.object(self.agent.refresh_type, 'build', write_intent):
            self.assertEqual(self.agent.tick()['status'], 'failed protected')
        self.assertEqual(intent.read_text(), 'unsettled placement')
        self.assertEqual(receipt.read_bytes(), prior)
        self.assertEqual(len(list(self.agent.app.parent.glob('.Grooviq-quality-stage-*'))), 1)
        lease = self.agent.ops / 'validation-lease.json'
        self.assertEqual(json.loads(lease.read_text())['status'], 'FAILED_PROTECTED_REFRESH')

    def test_foreign_lease_replacing_ours_during_deferral_is_preserved(self):
        self.prepared_bundles()
        self.start_app_during_build = True
        lease = self.agent.ops / 'validation-lease.json'
        foreign = self.agent.ops / 'foreign.json'
        foreign.write_text('{"nonce":"foreign"}')
        remove = m.shutil.rmtree

        def cleanup(path):
            remove(path)
            foreign.replace(lease)

        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh), \
                patch.object(m.shutil, 'rmtree', side_effect=cleanup):
            self.assertEqual(self.agent.tick()['status'], 'failed protected')
        self.assertEqual(lease.read_text(), '{"nonce":"foreign"}')
        self.assertTrue(self.agent.queue.exists())

    def test_busy_installer_lock_defers_without_build(self):
        self.agent.cache.mkdir(parents=True)
        with m.locked(self.agent.cache / 'install.lock'):
            self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertFalse(any(c[0] == 'refresh' for c in self.calls))

    def test_pending_queue_coalesces_to_newest_main(self):
        receipt = self.prepared_bundles()
        self.ledger.unlink()
        self.assert_evidence_denied(receipt)
        older = self.latest
        stale = self.train_row()
        self.latest = 'c' * 40
        self.train_base = older
        self.first_parents[self.latest] = older
        self.write_train()
        self.ledger.write_text(json.dumps(stale) + '\n' + self.ledger.read_text())
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh):
            self.assertEqual(self.agent.tick()['source_sha'], self.latest)
        self.assertEqual([call for call in self.calls if call[0] == 'build'], [('build', self.latest)])
        self.assertEqual(json.loads(receipt.read_text())['source_sha'], self.latest)
        self.assertFalse(self.agent.queue.exists())

    def test_build_failure_retains_queue_and_protected_lease(self):
        self.fail_build = True
        self.assertEqual(self.agent.tick()['status'], 'failed protected')
        self.assertEqual(json.loads(self.agent.queue.read_text())['source_sha'], self.latest)
        lease = json.loads((self.agent.ops / 'validation-lease.json').read_text())
        self.assertEqual(lease['status'], 'FAILED_PROTECTED_REFRESH')
        self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertEqual(len([c for c in self.calls if c[0] == 'refresh']), 1)

    def test_disabled_tick_never_fetches_or_builds(self):
        self.agent.state.mkdir(parents=True)
        (self.agent.state / 'disabled').write_text('disabled')
        self.assertEqual(self.agent.tick()['status'], 'disabled')
        self.assertEqual(self.calls, [])

    def test_disable_between_initial_check_and_tick_lock_prevents_admission(self):
        real_locked = m.locked
        pending = [True]
        @contextlib.contextmanager
        def interleaved(path):
            if path == self.agent.state / 'tick.lock' and pending[0]:
                pending[0] = False
                self.assertEqual(self.agent.disable()['status'], 'disabled')
            with real_locked(path):
                yield
        with patch.object(m, 'locked', side_effect=interleaved):
            self.assertEqual(self.agent.tick()['status'], 'disabled')
        self.assertFalse(any(c[0] == 'refresh' for c in self.calls))
        self.assertEqual(json.loads((self.agent.ops / 'installed.json').read_text())['source_sha'], self.installed)

    def test_disable_during_enable_bootstrap_wins_and_next_tick_does_no_work(self):
        def bootstrap(args, **_kwargs):
            if args[1] == 'bootstrap':
                self.assertEqual(self.agent.disable()['status'], 'disabled')
            return None
        with patch.object(self.agent, 'git', side_effect=self.merged_sources()), \
                patch.object(m.subprocess, 'run', side_effect=bootstrap):
            self.agent.enable()
        self.assertTrue((self.agent.state / 'disabled').exists())
        before = list(self.calls)
        self.assertEqual(self.agent.tick()['status'], 'disabled')
        self.assertEqual(self.calls, before)

    def test_old_disable_cannot_unload_a_newer_successful_enable(self):
        loaded, events = [False], []
        def launchctl(args, **_kwargs):
            events.append(args[1])
            if args[1] == 'bootstrap': loaded[0] = True
            elif args[1] == 'bootout': loaded[0] = False
        real_locked = m.locked
        pending = [True]
        @contextlib.contextmanager
        def interleaved(path):
            if path == self.agent.state / 'tick.lock' and pending[0]:
                pending[0] = False
                self.assertEqual(self.agent.enable()['status'], 'enabled')
            with real_locked(path):
                yield
        with patch.object(self.agent, 'git', side_effect=self.merged_sources()), \
                patch.object(m.subprocess, 'run', side_effect=launchctl):
            self.agent.enable()
            self.assertTrue(loaded[0])
            with patch.object(m, 'locked', side_effect=interleaved):
                self.agent.disable()
            self.assertTrue(loaded[0], 'stale disable unloaded the newer registration')
            self.assertTrue(self.agent.status()['enabled'])
            self.assertEqual(events, ['bootstrap', 'bootout', 'bootstrap'])
            self.assertEqual(json.loads((self.agent.state / 'control.json').read_text())['request'], 'enable')
            self.assertFalse((self.agent.state / 'disabled').exists())
            # A current ordinary disable must still unload the registered agent.
            self.assertEqual(self.agent.disable()['status'], 'disabled')
            self.assertFalse(loaded[0])
            self.assertFalse(self.agent.status()['enabled'])

    def test_install_lock_race_before_refresh_entry_is_retryable_busy(self):
        original = self.agent.perform_refresh
        def contender(source):
            with m.locked(self.agent.cache / 'install.lock'):
                return original(source)
        with patch.object(self.agent.refresh_type, 'refresh', m.Refresh.refresh), \
                patch.object(self.agent, 'perform_refresh', side_effect=contender):
            self.assertEqual(self.agent.tick()['status'], 'deferred')
        self.assertFalse((self.agent.ops / 'validation-lease.json').exists())
        self.assertTrue(self.agent.queue.exists())
        self.assertEqual(self.agent.tick()['status'], 'installed')

    def test_post_entry_blocking_io_is_protected_not_initial_lock_busy(self):
        with patch.object(self.agent, 'perform_refresh', side_effect=BlockingIOError('transaction write')):
            self.assertEqual(self.agent.tick()['status'], 'failed protected')
        lease = json.loads((self.agent.ops / 'validation-lease.json').read_text())
        self.assertEqual(lease['status'], 'FAILED_PROTECTED_REFRESH')
        self.assertTrue(self.agent.queue.exists())

    def test_lock_busy_type_is_only_acquisition_not_post_yield_body(self):
        path = self.agent.ops / 'fixture.lock'
        with m.locked(path):
            with self.assertRaises(m.LockBusy) as caught:
                with m.locked(path): self.fail('duplicate owner admitted')
        self.assertEqual(caught.exception.path, path)
        original = BlockingIOError('body IO')
        with self.assertRaises(BlockingIOError) as body:
            with m.locked(path): raise original
        self.assertIs(body.exception, original)
        self.assertNotIsInstance(body.exception, m.LockBusy)

    def test_environment_has_rust_path_and_clt(self):
        refresh = self.agent.refresher()
        self.assertEqual(refresh.env['DEVELOPER_DIR'], '/Library/Developer/CommandLineTools')
        self.assertEqual(refresh.env['CARGO_BUILD_JOBS'], '2')
        self.assertEqual(refresh.env['PATH'].split(':')[0], str(self.home / '.cargo/bin'))

    def test_missing_toolchain_reports_action_without_trying_a_build(self):
        agent = m.Agent(self.repo, self.home)
        with patch.object(m.shutil, 'which', return_value=None):
            with self.assertRaisesRegex(RuntimeError, 'Missing cargo'):
                agent.toolchain()

    def test_old_python_refuses_with_action_before_fetch_or_build(self):
        with patch.object(m.sys, 'version_info', (3, 9)):
            with self.assertRaisesRegex(RuntimeError, 'requires Python 3.12'):
                self.agent.tick()
        self.assertEqual(self.calls, [])

    def test_missing_pinned_python_frontdoor_has_actionable_error(self):
        with patch.object(self.agent, 'git', side_effect=self.merged_sources()), \
                patch.object(m.sys, 'version_info', (3, 14)), \
                patch.object(m.sys, 'executable', str(self.home / 'missing-python')), \
                patch.object(m.subprocess, 'run'):
            self.agent.enable()
        import subprocess
        result = subprocess.run(['/bin/sh', str(self.home / 'bin/grooviq-refresh'), 'status'],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 127)
        self.assertIn('pinned Python 3.12+', result.stderr)

    def test_refresh_environment_never_restores_private_signing_configuration(self):
        with patch.dict('os.environ', {'APPLE_PASSWORD': 'fake-test-value'}):
            agent = m.Agent(self.repo, self.home)
            self.assertTrue('APPLE_PASSWORD' not in agent.refresher().env,
                            'private signing configuration was restored')

    def test_disable_does_not_bootout_an_active_original_coordinator(self):
        self.agent.state.mkdir(parents=True)
        m.atomic_json(self.agent.state / 'registration.json', {'source_sha': self.latest})
        with m.locked(self.agent.state / 'tick.lock'), patch.object(m.subprocess, 'run') as run:
            self.assertEqual(self.agent.disable()['status'], 'disabled')
            run.assert_not_called()
        self.assertTrue((self.agent.state / 'disabled').exists())

    def test_registration_rejects_unmerged_current_script_before_writes(self):
        with patch.object(m.subprocess, 'run'), self.assertRaisesRegex(RuntimeError, 'merged'):
            self.agent.enable()
        self.assertFalse((self.home / 'Library/LaunchAgents' / (m.LABEL + '.plist')).exists())
        self.assertFalse((self.home / 'bin/grooviq-refresh').exists())

    def merged_sources(self):
        original = self.agent.git
        def git(*args):
            if args[0] == 'show':
                return MODULE.with_name(args[1].split('/')[-1]).read_bytes()
            return original(*args)
        return git

    def test_enable_snapshots_merged_bytes_and_exposes_status_disable_without_build(self):
        with patch.object(self.agent, 'git', side_effect=self.merged_sources()), \
                patch.object(m.sys, 'version_info', (3, 14)), \
                patch.object(m.subprocess, 'run') as run:
            result = self.agent.enable()
            self.assertEqual(result['status'], 'enabled')
            self.assertTrue(self.agent.status()['enabled'])
            plist = self.home / 'Library/LaunchAgents' / (m.LABEL + '.plist')
            data = m.plistlib.loads(plist.read_bytes())
            self.assertEqual(data['StartInterval'], 300)
            self.assertFalse(data['RunAtLoad'])
            self.assertNotIn('KeepAlive', data)
            self.assertEqual(data['ProgramArguments'][-1], 'tick')
            version = self.agent.state / 'versions' / self.latest
            self.assertEqual((version / 'refresh_agent.py').read_bytes(), MODULE.read_bytes())
            self.assertTrue((self.home / 'bin/grooviq-refresh').stat().st_mode & 0o100)
            self.assertEqual(self.agent.disable()['status'], 'disabled')
            self.assertFalse(self.agent.status()['enabled'])
            self.assertTrue(version.exists())
            self.assertEqual(run.call_count, 2)
        self.assertFalse(any(c[0] == 'refresh' for c in self.calls))

    def test_foreign_frontdoor_is_preserved_and_not_registered(self):
        front = self.home / 'bin/grooviq-refresh'
        front.parent.mkdir()
        front.write_text('foreign owner')
        with patch.object(self.agent, 'git', side_effect=self.merged_sources()), \
                patch.object(m.sys, 'version_info', (3, 14)), \
                patch.object(m.subprocess, 'run') as run:
            with self.assertRaisesRegex(RuntimeError, 'foreign'):
                self.agent.enable()
            run.assert_not_called()
        self.assertEqual(front.read_text(), 'foreign owner')

    def test_registered_frontdoor_uses_common_repo_not_disposable_worktree(self):
        self.common_repo = self.home / 'stable-common-repository'
        (self.common_repo / '.git').mkdir(parents=True)
        with patch.object(self.agent, 'git', side_effect=self.merged_sources()), \
                patch.object(m.subprocess, 'run'):
            self.agent.enable()
        registration = json.loads((self.agent.state / 'registration.json').read_text())
        self.assertEqual(registration['repo'], str(self.common_repo))
        plist = self.home / 'Library/LaunchAgents' / (m.LABEL + '.plist')
        argv = m.plistlib.loads(plist.read_bytes())['ProgramArguments']
        self.assertEqual(argv[argv.index('--repo') + 1], str(self.common_repo))

    def test_failed_registration_keeps_disabled_and_never_builds(self):
        with patch.object(self.agent, 'git', side_effect=self.merged_sources()), \
                patch.object(m.sys, 'version_info', (3, 14)), \
                patch.object(m.subprocess, 'run', side_effect=OSError('bootstrap unavailable')):
            with self.assertRaises(OSError): self.agent.enable()
        self.assertTrue((self.agent.state / 'disabled').exists())
        self.assertEqual(self.agent.tick()['status'], 'disabled')
        self.assertFalse(any(c[0] == 'refresh' for c in self.calls))

    def test_foreign_operation_replacement_is_not_unlinked(self):
        def changed(_source):
            (self.agent.ops / 'validation-lease.json').write_text('{"nonce":"foreign"}')
            return {'status': 'installed'}
        with patch.object(self.agent, 'perform_refresh', side_effect=changed):
            self.assertEqual(self.agent.tick()['status'], 'failed protected')
        self.assertEqual(json.loads((self.agent.ops / 'validation-lease.json').read_text())['nonce'], 'foreign')


if __name__ == '__main__':
    unittest.main(verbosity=2)
