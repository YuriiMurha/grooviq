"""Owned temporary fixtures only: no build, launchd registration or app launch."""
import importlib.util
import contextlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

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
        self.paths = ['app/src-tauri/src/lib.rs']
        self.calls, self.fail_build, self.running = [], False, False
        self.start_app_during_build = False
        self.candidate = self.home / 'candidate.app'

        class Refresh(m.Refresh):
            def run(self, args, **kwargs):
                owner.calls.append(tuple(args))
                if args[0] == 'ditto':
                    m.shutil.copytree(args[1], args[2])
                stdout = '123 grooviq\n' if args[0] == 'ps' and owner.running else ''
                return m.subprocess.CompletedProcess(args, 0, stdout=stdout)

            def git(self, *args):
                return owner.agent.git(*args)

            def build(self, revision, log):
                owner.calls.append(('build', revision))
                owner.running = owner.start_app_during_build
                return owner.candidate

            def refresh(self):
                owner.calls.append(('refresh', owner.latest))
                if owner.fail_build:
                    raise RuntimeError('build failed')
                m.atomic_json(self.ops / 'installed.json', {'source_sha': owner.latest})
                return {'status': 'installed', 'source_sha': owner.latest, 'launched': False}

        class Fake(m.Agent):
            def toolchain(self):
                pass  # Fixture never discovers or invokes the host toolchain.

            def git(self, *args):
                owner.calls.append(('git', args))
                if args[:2] == ('remote', 'get-url'):
                    return 'https://github.com/YuriiMurha/grooviq.git'
                if args[0] == 'rev-parse':
                    return str(owner.common_repo / '.git') if args[1] == '--git-common-dir' else owner.latest
                if args[0] == 'diff': return '\n'.join(owner.paths)
                if args[0] == 'show': return b'merged source\n'
                return ''

        self.agent = Fake(self.repo, self.home, refresh_type=Refresh)
        self.agent.ops.mkdir(parents=True)
        self.agent.app = self.home / 'Applications/Grooviq.app'
        self.agent.app.parent.mkdir()
        m.atomic_json(self.agent.ops / 'installed.json', {'source_sha': self.installed})

    def test_latest_main_installs_once_and_next_tick_skips(self):
        self.assertEqual(self.agent.tick()['status'], 'installed')
        self.assertEqual(self.agent.tick()['status'], 'unchanged')
        self.assertEqual([c for c in self.calls if c[0] == 'refresh'], [('refresh', self.latest)])
        self.assertFalse((self.agent.ops / 'validation-lease.json').exists())

    def test_foreign_origin_refuses_before_fetch_or_build(self):
        original = self.agent.git
        def foreign(*args):
            if args[:2] == ('remote', 'get-url'):
                return 'https://example.invalid/another/project.git'
            return original(*args)
        with patch.object(self.agent, 'git', side_effect=foreign):
            self.assertEqual(self.agent.tick()['status'], 'failed')
        self.assertFalse(any(c[0] == 'refresh' or c == ('git', ('fetch', 'origin', '--prune')) for c in self.calls))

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
        self.paths = ['README.md', 'app/ui/e2e/bpm-save.e2e.ts', 'engine/tests/safety.rs']
        self.assertEqual(self.agent.tick()['status'], 'no product changes')
        self.assertFalse(any(c[0] == 'refresh' for c in self.calls))
        self.assertEqual(json.loads((self.agent.ops / 'installed.json').read_text())['source_sha'], self.installed)

    def test_product_inputs_are_conservative(self):
        for path in ['app/ui/src/app.css', 'app/ui/package-lock.json', 'app/src-tauri/tauri.conf.json',
                     'engine/src/lib.rs', 'dsp/Cargo.toml', 'Cargo.lock', 'app/ui/vite.config.ts',
                     'app/ui/public/icon.svg', 'app/ui/tsconfig.app.json']:
            self.assertTrue(m.product_path(path), path)
        self.assertFalse(m.product_path('docs/research.md'))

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
        self.running = True
        self.agent.tick()
        self.latest = 'c' * 40
        self.agent.tick()
        self.assertEqual(json.loads(self.agent.queue.read_text())['source_sha'], self.latest)
        self.running = False
        self.assertEqual(self.agent.tick()['source_sha'], self.latest)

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
        def contender():
            with m.locked(self.agent.cache / 'install.lock'):
                refresh = self.agent.refresher()
                refresh.app = self.home / 'fake-app'
                return m.Refresh.refresh(refresh)
        with patch.object(self.agent, 'perform_refresh', side_effect=contender):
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
        def changed():
            (self.agent.ops / 'validation-lease.json').write_text('{"nonce":"foreign"}')
            return {'status': 'installed'}
        with patch.object(self.agent, 'perform_refresh', side_effect=changed):
            self.assertEqual(self.agent.tick()['status'], 'failed protected')
        self.assertEqual(json.loads((self.agent.ops / 'validation-lease.json').read_text())['nonce'], 'foreign')


if __name__ == '__main__':
    unittest.main(verbosity=2)
