import importlib.util
import pathlib
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('refresh', pathlib.Path(__file__).with_name('refresh_install.py'))
m = importlib.util.module_from_spec(spec)
if spec.loader and pathlib.Path(spec.origin).exists():
    spec.loader.exec_module(m)


def suite_passed(result):
    return (result.testsRun > 0 and result.wasSuccessful()
            and not result.skipped and not result.expectedFailures)


class RunnerAccountingTests(unittest.TestCase):
    def test_expected_failure_is_not_a_passing_safety_guard(self):
        class ExpectedFailure(unittest.TestCase):
            @unittest.expectedFailure
            def runTest(self):
                self.fail("regression intentionally marked expected")
        result = unittest.TestResult()
        unittest.TestSuite([ExpectedFailure()]).run(result)
        self.assertTrue(result.wasSuccessful())
        self.assertEqual(len(result.expectedFailures), 1)
        self.assertFalse(suite_passed(result))


class InstallTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name).resolve()
        self.old = self.root / 'Grooviq.app'
        self.stage = self.root / 'stage.app'
        self.backup = self.root / 'prior.app'
        for p, content in [(self.old, b'old'), (self.stage, b'new')]:
            p.mkdir()
            (p / 'binary').write_bytes(content)

    def test_failed_placement_restores_prior_app(self):
        def verify(p):
            if p == self.old:
                raise RuntimeError('installed verification failed')
        with self.assertRaises(RuntimeError):
            m.place(self.stage, self.old, self.backup, verify)
        self.assertEqual((self.old / 'binary').read_bytes(), b'old')

    def test_symlink_guard_preserves_external_data(self):
        external = self.root / 'external'
        external.mkdir()
        (external / 'precious').write_text('keep')
        link = self.root / 'link'
        link.symlink_to(external)
        with self.assertRaises(RuntimeError):
            m.safe_tree(link)
        self.assertEqual((external / 'precious').read_text(), 'keep')

    def test_manifest_detects_corruption_and_modes(self):
        first = m.manifest(self.stage)
        (self.stage / 'binary').write_bytes(b'corrupt')
        self.assertNotEqual(first, m.manifest(self.stage))

    def test_lock_contention(self):
        with m.locked(self.root / 'lock'):
            with self.assertRaises(BlockingIOError):
                with m.locked(self.root / 'lock'):
                    self.fail('second coordinator entered')




class TransactionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = pathlib.Path(self.tmp.name).resolve()
        self.app = root / 'Applications/Grooviq.app'
        self.app.parent.mkdir()
        self.cache, self.ops = root / 'cache', root / 'ops'
        self.ops.mkdir()
        self.cache.mkdir()
        self.fixture = root / 'fixture.app'
        self.make_app(self.app, b'old')
        self.make_app(self.fixture, b'new')
        self.calls = []
        owner = self

        class Fake(m.Refresh):
            def git(self, *args):
                owner.calls.append(('git', args))
                return 'engine/src/lib.rs' if args[0] == 'diff' else 'b' * 40

            def run(self, args, **kwargs):
                owner.calls.append(tuple(args))
                if args[0] == 'ditto':
                    m.shutil.copytree(args[1], args[2])
                return type('Result', (), {'stdout': ''})()

            def build(self, revision, log):
                owner.calls.append(('build', revision))
                return owner.fixture

        self.refresh = Fake(root, self.cache, self.ops, self.app)
        m.atomic_json(self.ops / 'installed.json', {
            'source_sha': 'a' * 40,
            'installed_executable_sha256': m.digest(self.app / 'Contents/MacOS/grooviq')})

    def make_app(self, p, value):
        (p / 'Contents/MacOS').mkdir(parents=True)
        (p / 'Contents/MacOS/grooviq').write_bytes(value)
        (p / 'Contents/Info.plist').write_bytes(m.plistlib.dumps({
            'CFBundleIdentifier': 'io.github.yuriimurha.grooviq',
            'CFBundleExecutable': 'grooviq'}))

    def old_preserved(self):
        self.assertEqual((self.app / 'Contents/MacOS/grooviq').read_bytes(), b'old')

    def test_missing_app_rebuilds_after_unrelated_main_change_with_receipt(self):
        self.app.rename(self.app.with_name('removed.app'))
        with patch.object(self.refresh, 'changed_inputs', return_value=''):
            result = self.refresh.refresh()
        self.assertEqual(result['status'], 'installed')
        self.assertIn(('build', 'b' * 40), self.calls)
        self.assertEqual((self.app / 'Contents/MacOS/grooviq').read_bytes(), b'new')

    def test_main_movement_does_not_reconcile_unsettled_transaction(self):
        receipt = self.ops / 'installed.json'
        prior = receipt.read_bytes()
        intent = self.ops / 'install-intent.json'
        intent.write_text('unsettled')
        with self.assertRaises(m.SourceChanged):
            self.refresh.refresh(_admitted_source='c' * 40)
        self.old_preserved()
        self.assertEqual(receipt.read_bytes(), prior)
        self.assertEqual(intent.read_text(), 'unsettled')
        self.assertFalse(any(call[0] in ('build', 'ditto') for call in self.calls))

    def test_build_failure_preserves_old(self):
        with patch.object(self.refresh, 'build', side_effect=RuntimeError('build failed')):
            with self.assertRaisesRegex(RuntimeError, 'build failed'):
                self.refresh.refresh()
        self.old_preserved()

    def test_running_app_refuses_before_build(self):
        with patch.object(self.refresh, 'idle', side_effect=RuntimeError('running')):
            with self.assertRaisesRegex(RuntimeError, 'running'):
                self.refresh.refresh()
        self.assertFalse(any(x[0] == 'build' for x in self.calls))
        self.old_preserved()

    def test_corrupt_copy_preserves_old(self):
        run = self.refresh.run
        def corrupt(args, **kwargs):
            result = run(args, **kwargs)
            if args[0] == 'ditto':
                (pathlib.Path(args[2]) / 'Contents/MacOS/grooviq').write_bytes(b'bad')
            return result
        with patch.object(self.refresh, 'run', side_effect=corrupt):
            with self.assertRaisesRegex(RuntimeError, 'manifest mismatch'):
                self.refresh.refresh()
        self.old_preserved()

    def test_receipt_failure_rolls_back(self):
        atomic = m.atomic_json
        def fail_receipt(path, value):
            if path == self.ops / 'installed.json':
                raise OSError('disk full')
            return atomic(path, value)
        with patch.object(m, 'atomic_json', side_effect=fail_receipt):
            with self.assertRaisesRegex(OSError, 'disk full'):
                self.refresh.refresh()
        self.old_preserved()

    def test_success_records_exact_hash_and_no_launch(self):
        record = self.refresh.refresh()
        installed = self.app / 'Contents/MacOS/grooviq'
        self.assertEqual(record['installed_executable_sha256'], m.digest(installed))
        self.assertEqual(installed.read_bytes(), b'new')
        self.assertEqual((pathlib.Path(record['previous_app']) / 'Contents/MacOS/grooviq').read_bytes(), b'old')
        self.assertFalse(any(x[0] in ('open', 'osascript', 'kill', 'sudo') for x in self.calls))
        self.assertIn(('build', 'b' * 40), self.calls)
        self.assertEqual(self.refresh.refresh()['status'], 'unchanged')
        self.assertEqual(len([x for x in self.calls if x[0] == 'build']), 1)

    def test_keeps_tauri_signature_and_verifies_it_strictly(self):
        # A plain ad-hoc re-sign drops the hardened runtime Tauri applies (#645).
        # A rejected signature is covered by test_signature_failures_preserve_app_and_receipt.
        self.refresh.refresh()
        self.assertFalse(any(x[0] == 'codesign' and '--verify' not in x for x in self.calls))
        self.assertIn(('codesign', '--verify', '--deep', '--strict', str(self.fixture)), self.calls)

    def test_unverifiable_prior_backup_does_not_fail_completed_install(self):
        legacy = self.ops / 'previous/legacy-Grooviq.app'
        self.make_app(legacy, b'legacy')
        receipt = self.ops / 'installed.json'
        prior = m.json.loads(receipt.read_text())
        prior['previous_app'] = str(legacy)
        m.atomic_json(receipt, prior)
        verify = self.refresh.verify
        def reject_legacy(path):
            if path == legacy:
                raise RuntimeError('unsealed legacy signature')
            return verify(path)
        with patch.object(self.refresh, 'verify', side_effect=reject_legacy):
            record = self.refresh.refresh()
        self.assertEqual(record['status'], 'installed')
        self.assertEqual((self.app / 'Contents/MacOS/grooviq').read_bytes(), b'new')
        self.assertEqual((legacy / 'Contents/MacOS/grooviq').read_bytes(), b'legacy')
        self.assertIn('unsealed legacy signature', record['cleanup_warning'])
        self.assertEqual(record['retained_previous_app'], str(legacy))
        saved = m.json.loads(receipt.read_text())
        self.assertEqual(saved['installed_executable_sha256'], m.digest(self.app / 'Contents/MacOS/grooviq'))
        self.assertEqual(saved['source_sha'], 'b' * 40)

    def test_signature_failures_preserve_app_and_receipt(self):
        for boundary in ('source', 'stage', 'installed'):
            with self.subTest(boundary=boundary):
                receipt = (self.ops / 'installed.json').read_bytes()
                run = self.refresh.run
                def reject(args, **kwargs):
                    if args[:2] == ['codesign', '--verify']:
                        path = pathlib.Path(args[-1])
                        new_installed = path == self.app and (path / 'Contents/MacOS/grooviq').read_bytes() == b'new'
                        if ((boundary == 'source' and path == self.fixture)
                                or (boundary == 'stage' and path.name.startswith('.Grooviq-quality-stage-'))
                                or (boundary == 'installed' and new_installed)):
                            raise m.subprocess.CalledProcessError(1, args)
                    return run(args, **kwargs)
                with patch.object(self.refresh, 'run', side_effect=reject):
                    with self.assertRaises(m.subprocess.CalledProcessError):
                        self.refresh.refresh()
                self.old_preserved()
                self.assertEqual((self.ops / 'installed.json').read_bytes(), receipt)

    def stop_during_placement(self, window):
        pid = m.os.fork()
        if pid == 0:
            def interrupt(stage, app, previous, verify):
                app.rename(previous)
                if window in ('new-placed', 'receipt-written'):
                    stage.rename(app)
                if window == 'receipt-written':
                    verify(app)
                m.os._exit(74)
            with patch.object(m, 'place', side_effect=interrupt):
                self.refresh.refresh()
            m.os._exit(75)
        _, status = m.os.waitpid(pid, 0)
        self.assertEqual(m.os.waitstatus_to_exitcode(status), 74)

    def test_receipt_directory_sync_failure_retains_coherent_install(self):
        import stat
        receipt = self.ops / 'installed.json'
        fsync = m.os.fsync
        def fail_directory(fd):
            if (stat.S_ISDIR(m.os.fstat(fd).st_mode)
                    and m.json.loads(receipt.read_text())['source_sha'] == 'b' * 40):
                raise OSError('receipt directory sync failed')
            return fsync(fd)
        with patch.object(m.os, 'fsync', side_effect=fail_directory):
            record = self.refresh.refresh()
        self.assertEqual(record['status'], 'installed')
        self.assertEqual(m.json.loads(receipt.read_text())['installed_executable_sha256'],
                         m.digest(self.app / 'Contents/MacOS/grooviq'))
        self.assertEqual(self.refresh.refresh()['status'], 'unchanged')

    def test_receipt_directory_open_failure_is_coherent(self):
        receipt = self.ops / 'installed.json'
        original = m.os.open
        def fail_open(path, *args, **kwargs):
            if pathlib.Path(path) == self.ops and m.json.loads(receipt.read_text())['source_sha'] == 'b' * 40:
                raise OSError('directory open failed')
            return original(path, *args, **kwargs)
        with patch.object(m.os, 'open', side_effect=fail_open):
            record = self.refresh.refresh()
        self.assertIn('publication_warning', record)
        self.assertEqual(self.refresh.refresh()['status'], 'unchanged')

    def test_exit_immediately_after_receipt_replace_recovers(self):
        pid = m.os.fork()
        if pid == 0:
            replace = pathlib.Path.replace
            def stop(path, target):
                result = replace(path, target)
                if target == self.ops / 'installed.json':
                    m.os._exit(74)
                return result
            with patch.object(pathlib.Path, 'replace', stop):
                self.refresh.refresh()
            m.os._exit(75)
        _, status = m.os.waitpid(pid, 0)
        self.assertEqual(m.os.waitstatus_to_exitcode(status), 74)
        self.assertEqual(self.refresh.refresh()['status'], 'unchanged')

    def test_legacy_postpublication_rollback_is_reconcilable(self):
        receipt = self.ops / 'installed.json'
        old_receipt = receipt.read_bytes()
        self.stop_during_placement('new-placed')
        intent = m.json.loads((self.ops / 'install-intent.json').read_text())
        self.app.rename(pathlib.Path(intent['stage']))
        pathlib.Path(intent['previous']).rename(self.app)
        m.atomic_json(receipt, intent['record'])
        self.refresh.reconcile()
        self.old_preserved()
        self.assertEqual(receipt.read_bytes(), old_receipt)

    def test_recovery_failure_boundaries_are_retryable(self):
        for boundary in ('first-move', 'second-move', 'cleanup-start', 'partial-cleanup', 'journal-unlink'):
            with self.subTest(boundary=boundary):
                self.stop_during_placement('new-placed')
                pid = m.os.fork()
                if pid == 0:
                    rename, rmtree, unlink = pathlib.Path.rename, m.shutil.rmtree, pathlib.Path.unlink
                    count = 0
                    def move(path, target):
                        nonlocal count
                        result = rename(path, target)
                        count += 1
                        if (boundary == 'first-move' and count == 1) or (boundary == 'second-move' and count == 2):
                            m.os._exit(74)
                        return result
                    def remove(path, *args, **kwargs):
                        if boundary == 'cleanup-start':
                            m.os._exit(74)
                        if boundary == 'partial-cleanup':
                            unlink(path / 'Contents/MacOS/grooviq')
                            m.os._exit(74)
                        return rmtree(path, *args, **kwargs)
                    def drop(path, *args, **kwargs):
                        if boundary == 'journal-unlink' and path.name == 'install-intent.json':
                            m.os._exit(74)
                        return unlink(path, *args, **kwargs)
                    with patch.object(pathlib.Path, 'rename', move), patch.object(m.shutil, 'rmtree', remove), patch.object(pathlib.Path, 'unlink', drop):
                        self.refresh.reconcile()
                    m.os._exit(75)
                _, status = m.os.waitpid(pid, 0)
                self.assertEqual(m.os.waitstatus_to_exitcode(status), 74)
                self.refresh.reconcile()
                self.old_preserved()
                self.assertFalse((self.ops / 'install-intent.json').exists())

    def test_partial_recovery_cleanup_is_retryable_and_strict(self):
        self.stop_during_placement('new-placed')
        rmtree = m.shutil.rmtree
        def partial(path, *args, **kwargs):
            (path / 'Contents/MacOS/grooviq').unlink()
            raise OSError('partial cleanup')
        with patch.object(m.shutil, 'rmtree', side_effect=partial):
            with self.assertRaisesRegex(OSError, 'partial cleanup'):
                self.refresh.reconcile()
        self.old_preserved()
        intent = m.json.loads((self.ops / 'install-intent.json').read_text())
        stage = pathlib.Path(intent['stage'])
        foreign = stage / 'unknown'
        foreign.write_bytes(b'precious')
        with self.assertRaisesRegex(RuntimeError, 'cleanup'):
            self.refresh.reconcile()
        self.assertEqual(foreign.read_bytes(), b'precious')
        foreign.unlink()
        info = stage / 'Contents/Info.plist'
        original = info.read_bytes()
        info.write_bytes(b'tampered')
        with self.assertRaisesRegex(RuntimeError, 'cleanup'):
            self.refresh.reconcile()
        self.assertEqual(info.read_bytes(), b'tampered')
        info.write_bytes(original)
        self.refresh.reconcile()
        self.old_preserved()
        self.assertFalse(stage.exists())
        self.assertFalse((self.ops / 'install-intent.json').exists())

    def test_interrupted_committed_receipt_finishes_without_rebuild(self):
        self.stop_during_placement('receipt-written')
        self.assertEqual(self.refresh.refresh()['status'], 'unchanged')
        self.assertEqual((self.app / 'Contents/MacOS/grooviq').read_bytes(), b'new')
        self.assertFalse((self.ops / 'install-intent.json').exists())

    def test_recovery_refuses_foreign_artifact_and_path(self):
        self.stop_during_placement('new-placed')
        intent_path = self.ops / 'install-intent.json'
        intent = m.json.loads(intent_path.read_text())
        prior = pathlib.Path(intent['previous'])
        binary = prior / 'Contents/MacOS/grooviq'
        binary.write_bytes(b'foreign')
        receipt = (self.ops / 'installed.json').read_bytes()
        with self.assertRaisesRegex(RuntimeError, 'Foreign transaction artifact'):
            self.refresh.refresh()
        self.assertEqual(binary.read_bytes(), b'foreign')
        self.assertEqual((self.ops / 'installed.json').read_bytes(), receipt)
        intent['previous'] = str(self.fixture)
        m.atomic_json(intent_path, intent)
        with self.assertRaisesRegex(RuntimeError, 'Foreign transaction paths'):
            self.refresh.refresh()
        self.assertTrue(self.fixture.exists())

    def test_interrupted_placement_recovers_both_windows(self):
        for window in ('old-moved', 'new-placed'):
            with self.subTest(window=window):
                receipt = (self.ops / 'installed.json').read_bytes()
                self.stop_during_placement(window)
                # Recovery executes before a subsequent build; refuse that build to inspect it.
                with patch.object(self.refresh, 'build', side_effect=RuntimeError('after recovery')):
                    with self.assertRaisesRegex(RuntimeError, 'after recovery'):
                        self.refresh.refresh()
                self.old_preserved()
                self.assertEqual((self.ops / 'installed.json').read_bytes(), receipt)
                self.assertFalse((self.ops / 'install-intent.json').exists())

    def test_malformed_legacy_and_metadata_failure_are_warnings(self):
        legacy = self.ops / 'previous/legacy-Grooviq.app'
        self.make_app(legacy, b'legacy')
        (legacy / 'Contents/Info.plist').write_bytes(b'invalid plist')
        receipt = self.ops / 'installed.json'
        prior = m.json.loads(receipt.read_text())
        prior['previous_app'] = str(legacy)
        m.atomic_json(receipt, prior)
        git = self.refresh.git
        calls = 0
        def fail_final(*args):
            nonlocal calls
            if args[0] == 'rev-parse':
                calls += 1
                if calls == 2:
                    raise m.subprocess.CalledProcessError(1, args)
            return git(*args)
        with patch.object(self.refresh, 'git', side_effect=fail_final):
            record = self.refresh.refresh()
        self.assertEqual(record['status'], 'installed')
        self.assertIn('cleanup_warning', record)
        self.assertIn('metadata_warning', record)
        self.assertTrue(legacy.exists())
        self.assertEqual(m.json.loads(receipt.read_text())['installed_executable_sha256'],
                         m.digest(self.app / 'Contents/MacOS/grooviq'))

    def test_unmanaged_app_refusal(self):
        (self.ops / 'installed.json').unlink()
        with self.assertRaisesRegex(RuntimeError, 'Unmanaged'):
            self.refresh.refresh()
        self.old_preserved()

    def idle_with_process(self, executable):
        def ps(args, **kwargs):
            output = '123\n' if args[-1] == 'pid=' else f'123 {executable}\n'
            return m.subprocess.CompletedProcess(args, 0, stdout=output)

        def proc_pidpath(pid, buffer, length):
            self.assertEqual(pid, 123)
            buffer.value = m.os.fsencode(executable)
            return len(buffer.value)

        with patch.object(self.refresh, 'run', side_effect=ps), \
                patch('ctypes.CDLL', return_value=SimpleNamespace(proc_pidpath=proc_pidpath)):
            self.refresh.idle()

    def test_actual_process_probe_refuses_running_app(self):
        with self.assertRaisesRegex(m.AppRunning, 'running'):
            self.idle_with_process(self.app / 'Contents/MacOS/grooviq')

    def test_actual_process_probe_allows_private_qa_bundle(self):
        self.idle_with_process('/private/tmp/gq-song.fixture/Grooviq QA Song.app/Contents/MacOS/grooviq')

    def test_actual_process_probe_distinguishes_bundle_name_prefix(self):
        peer = self.app.with_name(self.app.name + '.copy')
        self.idle_with_process(peer / 'Contents/MacOS/grooviq')

    def test_actual_process_probe_resolves_alias_to_installed_executable(self):
        alias = self.fixture.parent / 'local-launcher'
        alias.symlink_to(self.app / 'Contents/MacOS/grooviq')
        with self.assertRaisesRegex(m.AppRunning, 'running'):
            self.idle_with_process(alias)

    def test_no_relevant_change_coalesces_without_advancing_receipt(self):
        git = self.refresh.git
        with patch.object(self.refresh, 'git', side_effect=lambda *a: '' if a[0] == 'diff' else git(*a)):
            result = self.refresh.refresh()
        self.assertEqual(result['status'], 'no app-relevant changes')
        self.assertEqual(result['source_sha'], 'a' * 40)
        self.assertFalse(any(x[0] == 'build' for x in self.calls))
        self.old_preserved()

    def test_cache_symlink_refusal(self):
        self.cache.rmdir()
        external = self.cache.parent / 'external'
        external.mkdir()
        self.cache.symlink_to(external)
        with self.assertRaisesRegex(RuntimeError, 'symlink'):
            self.refresh.refresh()
        self.assertEqual(list(external.iterdir()), [])


class SourceTests(unittest.TestCase):
    def test_refresh_diff_includes_workspace_product_crates(self):
        import tomllib
        with (pathlib.Path(__file__).resolve().parents[1] / 'Cargo.toml').open('rb') as manifest:
            members = set(tomllib.load(manifest)['workspace']['members'])
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve()
            refresh = m.Refresh(root, root / 'cache', root / 'ops', root / 'app')
            refresh.git('init', '--quiet', '--template=')
            empty = refresh.git('write-tree')
            for crate in members | {'sound-index', 'tools/starter-sounds', 'offline-docs'}:
                with self.subTest(crate=crate):
                    source = root / crate / 'src/lib.rs'
                    source.parent.mkdir(parents=True)
                    source.write_text('pub fn example() {}')
                    refresh.git('read-tree', empty)
                    refresh.git('add', '--', str(source.relative_to(root)))
                    changed = refresh.changed_inputs(empty, refresh.git('write-tree'))
                    product = crate not in {'tests/golden', 'tools/qa-fixture', 'tools/starter-sounds', 'offline-docs'}
                    self.assertEqual(bool(changed), product)

    def test_immutable_archive_and_dependency_reuse(self):
        import io
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve()
            repo = root / 'repo'
            repo.mkdir()

            def git(*args):
                return m.subprocess.check_output(
                    ['git', '-C', str(repo), '-c', 'core.hooksPath=/dev/null',
                     '-c', 'user.name=Refresh Fixture', '-c', 'user.email=fixture@example.invalid',
                     '-c', 'commit.gpgsign=false', *args],
                    env=m.git_environment(m.os.environ), text=True).strip()

            git('init', '--quiet', '--template=')
            ui = repo / 'app/ui'
            ui.mkdir(parents=True)
            package = b'{"name":"fixture"}'
            for name in ('package.json', 'package-lock.json'):
                (ui / name).write_bytes(package)
            git('add', 'app/ui')
            git('commit', '--quiet', '-m', 'Admitted tree')
            revision, tree = git('rev-parse', 'HEAD'), git('rev-parse', 'HEAD^{tree}')
            (ui / 'package.json').write_bytes(b'{"name":"unqualified"}')
            git('commit', '--quiet', '-am', 'Replacement tree')
            git('replace', revision, 'HEAD')
            self.assertNotEqual(git('rev-parse', revision + '^{tree}'), tree)

            cache = root / 'cache'
            cache.mkdir()
            deps = cache / 'ui-dependencies'
            (deps / 'node_modules/.bin').mkdir(parents=True)
            (deps / 'node_modules/.bin/tauri').write_text('fake')
            (deps / 'lock.sha256').write_text(m.hashlib.sha256(package + package).hexdigest())
            with patch.dict(m.os.environ, {'GIT_DIR': str(root / 'wrong.git'),
                                           'GIT_OBJECT_DIRECTORY': str(root / 'wrong-objects')}):
                refresh = m.Refresh(repo, cache, root / 'ops', root / 'app')
            self.assertEqual(refresh.git('rev-parse', revision + '^{tree}'), tree)
            commands = []
            run_real = refresh.run

            def run(args, **kwargs):
                commands.append(args)
                if args[0] == 'git':
                    return run_real(args, **kwargs)

            with patch.object(refresh, 'run', side_effect=run):
                refresh.build(revision, io.StringIO())
            self.assertEqual(commands[0][-1], revision)
            self.assertEqual((cache / 'source/app/ui/package.json').read_bytes(), package)
            self.assertFalse(any(x[:2] == ['npm', 'ci'] for x in commands))
            self.assertEqual(commands[-1][-3:], ['--locked', '--jobs', '2'])
            self.assertEqual(refresh.env['CARGO_TARGET_DIR'], str(cache / 'target'))

    def test_source_symlink_never_unlinks_external_dependency(self):
        import io
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve()
            cache = root / 'cache'
            cache.mkdir()
            external = root / 'external'
            (external / 'app/ui').mkdir(parents=True)
            link = external / 'app/ui/node_modules'
            link.symlink_to(cache / 'ui-dependencies/node_modules')
            (cache / 'source').symlink_to(external)
            m.atomic_json(cache / 'source-owned.json', {})
            refresh = m.Refresh(root, cache, root / 'ops', root / 'app')
            with self.assertRaisesRegex(RuntimeError, 'symlink'):
                refresh.build('b' * 40, io.StringIO())
            self.assertTrue(link.is_symlink())
            self.assertEqual(m.os.readlink(link), str(cache / 'ui-dependencies/node_modules'))

    def test_archive_failure_retry_remains_owned(self):
        import io
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve()
            cache = root / 'cache'
            cache.mkdir()
            refresh = m.Refresh(root, cache, root / 'ops', root / 'app')
            with patch.object(refresh, 'run', side_effect=RuntimeError('archive failed')):
                for _ in range(2):
                    with self.assertRaisesRegex(RuntimeError, 'archive failed'):
                        refresh.build('b' * 40, io.StringIO())

    def test_archive_link_rejected(self):
        import io
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp).resolve()
            cache = root / 'cache'
            cache.mkdir()
            refresh = m.Refresh(root, cache, root / 'ops', root / 'app')
            def run(args, **kwargs):
                with m.tarfile.open(cache / 'source.tar', 'w') as archive:
                    member = m.tarfile.TarInfo('outside')
                    member.type = m.tarfile.SYMTYPE
                    member.linkname = str(root)
                    archive.addfile(member)
            with patch.object(refresh, 'run', side_effect=run):
                with self.assertRaisesRegex(RuntimeError, 'links or special'):
                    refresh.build('b' * 40, io.StringIO())
            self.assertFalse((root / 'outside').exists())


if __name__ == '__main__':
    import sys
    suite = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(0 if suite_passed(result) else 1)
