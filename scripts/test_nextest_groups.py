from contextlib import chdir, redirect_stdout
from io import StringIO
from xml.etree import ElementTree as ET
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
import tomllib
from unittest.mock import patch
import unittest

import group_tests as g


class Groups(unittest.TestCase):
    def setUp(self):
        self.enterContext(chdir(self.enterContext(TemporaryDirectory())))
        g.CONFIG.parent.mkdir()
        g.CONFIG.write_text("""[profile.ci]
retries = 0
[[profile.ci.overrides]]
filter = 'binary_id(=music::beat) & test(=nested::hits) | binary_id(=music::meter)'
threads-required = "num-test-threads"
test-group = "wall-clock"
priority = 100
""")
        self.manifest = Path("Cargo.toml")
        self.manifest.write_bytes(b'[package]\r\nname="music"\r\n[[test]]\r\nname="beat"\r\n')
        Path("tests").mkdir()
        self.targets = []
        self.metadata = [dict(name="music", manifest_path=self.manifest, targets=self.targets)]
        self.add("beat")
        self.add("meter", "# [ global_allocator ] static M: M = M;")

    def add(self, name, source=""):
        path = Path(f"tests/{name}.rs")
        path.write_text(source)
        self.targets.append(dict(kind=["test"], name=name, src_path=path))

    def test_auto_discovery_allocator_and_cleanup_after_failure(self):
        self.add("new")
        before = self.manifest.read_bytes(), g.CONFIG.read_bytes()
        group = Path("tests/ci_group.rs")
        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            with g.grouped(self.metadata) as (layout, config):
                manifest = tomllib.loads(self.manifest.read_text())
                self.assertFalse(manifest["package"]["autotests"])
                self.assertCountEqual([t["name"] for t in manifest["test"]], ["meter", "ci_group"])
                self.assertEqual(group.read_text().count("mod part_new;"), 1)
                self.assertNotIn("meter", group.read_text())
                self.assertEqual(layout["music::meter"], ("music::meter", ""))
                self.assertEqual(g.CONFIG.read_bytes(), before[1])
                profile = tomllib.loads(Path(config[1]).read_text())["profile"]["ci"]
                self.assertEqual(profile["retries"], 0)
                rule, = profile["overrides"]
                self.assertEqual(rule.pop("filter"), "(binary_id(=music::ci_group) & test(/^part_beat::/)) "
                                 "& test(=part_beat::nested::hits) | binary_id(=music::meter)")
                self.assertEqual(rule, {"threads-required": "num-test-threads", "test-group": "wall-clock", "priority": 100})
                raise RuntimeError("interrupted")
        self.assertFalse(group.exists())
        self.assertEqual(before, (self.manifest.read_bytes(), g.CONFIG.read_bytes()))

    def test_missing_doubled_or_unknown_target(self):
        for targets in [self.targets[1:], self.targets * 2, self.targets + [dict(self.targets[0], name="other")],
                        [dict(self.targets[0], src_path="other.rs"), self.targets[1]]]:
            with self.subTest(targets=targets), self.assertRaisesRegex(ValueError, "group_tests"):
                g.plan([dict(self.metadata[0], targets=targets)])

    def test_independent_inventory_and_nested_case(self):
        layout, _ = g.plan(self.metadata)
        def suite(name, ignored=False):
            return {"kind": "test", "testcases": {name: {"ignored": ignored}}}
        meter = suite("levels")
        separate = g.inventory({"music::beat": suite("nested::hits"), "music::meter": meter},
                               {key: (key, "") for key in layout})
        def compare(**extra):
            g.check(g.inventory({"music::meter": meter, **extra}, layout), separate)
        compare(**{"music::ci_group": suite("part_beat::nested::hits")})
        for change in [{}, {"music::ci_group": {"kind": "test", "testcases": {}}},
                       {"music::beat": suite("nested::hits")},
                       {"music::ci_group": suite("part_other::nested::hits")},
                       {"music::ci_group": suite("part_beat::nested::miss")},
                       {"music::ci_group": suite("part_beat::nested::hits", True)}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                compare(**change)

    def test_failed_grouped_case_has_a_local_command_and_missing_execution_is_red(self):
        report = ET.fromstring('''<testsuites><testsuite name="music::ci_group">
            <testcase name="part_beat::nested::hits"><failure/></testcase></testsuite>
            <testsuite name="music::meter"><testcase name="peak"><error/></testcase></testsuite>
            <testsuite name="music"><testcase name="unit"><failure/></testcase></testsuite></testsuites>''')
        cases = [("music::beat", "nested::hits", False), ("music::beat", "skip", True),
                 ("music::meter", "peak", False), ("music", "unit", False)]
        with redirect_stdout(StringIO()) as out:
            g.check_report(report, cases)
            with self.assertRaises(ValueError):
                g.check_report(ET.fromstring("<testsuites/>"), cases)
        for command, (binary, name, _) in zip(out.getvalue().splitlines(), [cases[0], *cases[2:]], strict=True):
            self.assertIn("--workspace --all-features", command)
            self.assertEqual(command.count("opt-level=1"), 2)
            self.assertIn(f'-E "binary_id(={binary}) & test(={name})"', command)

    def test_refuse_nested_allocator(self):
        Path("tests/helpers").mkdir()
        Path("tests/helpers/probe.rs").write_text("#[global_allocator] static M: M = M;")
        with self.assertRaisesRegex(ValueError, "global_allocator"):
            g.plan(self.metadata)

    def test_filters_never_cross_overrides(self):
        self.add("drum")
        layout, _ = g.plan(self.metadata)
        for expression in ["test(=other)", "not binary_id(=music::beat)", "binary(beat)", "binary_id(music::beat)",
                           "binary_id(=music::beat) & test(/^hits/)", "binary_id(=music::beat) | test(=any)"]:
            with self.subTest(expression=expression), self.assertRaisesRegex(ValueError, "extend group_tests.py"):
                g.filters(g.CONFIG.read_text() + f"[[profile.ci.overrides]]\nfilter = '{expression}'", layout)
        mapped = g.rewrite("(binary_id(=music::beat) & (test(=a) | test(=b))) | binary_id(=music)", layout)
        self.assertIn("(test(=part_beat::a) | test(=part_beat::b))", mapped)

        overlapping = """[[profile.ci.overrides]]
filter = 'binary_id(=music::beat)'
[[profile.ci.overrides]]
filter = 'binary_id(=music::beat) | binary_id(=music::drum)'
"""
        with self.assertRaisesRegex(ValueError, "independently"):
            g.filters(overlapping, layout)

    def test_unmapped_default_filter(self):
        layout, _ = g.plan(self.metadata)
        with self.assertRaisesRegex(ValueError, "extend group_tests.py"):
            g.filters("[profile.ci]\ndefault-filter = 'binary_id(=music::beat)'", layout)

    def test_unmapped_script_filter(self):
        layout, _ = g.plan(self.metadata)
        with self.assertRaisesRegex(ValueError, "extend group_tests.py"):
            g.filters("[[profile.ci.scripts]]\nfilter = 'binary_id(=music::beat)'", layout)

    def test_compile_failure_reaches_make(self):
        def fail(command, *, check=False):
            if check:
                raise subprocess.CalledProcessError(1, command)
            return subprocess.CompletedProcess(command, 1)
        with patch.object(g, "packages", return_value=self.metadata), patch.object(subprocess, "run", fail):
            with self.assertRaises(subprocess.CalledProcessError):
                g.check_copy()

    def test_failed_process_with_complete_report(self):
        def fail(command):
            self.assertEqual(command[-2:], ["--config-file", "x"])
            g.REPORT.parent.mkdir(parents=True)
            g.REPORT.write_text('<testsuites><testsuite name="music"><testcase name="a"/></testsuite></testsuites>')
            return subprocess.CompletedProcess(command, 1)
        with patch.object(subprocess, "run", fail), self.assertRaises(subprocess.CalledProcessError):
            g.execute([("music", "a", False)], ["--config-file", "x"])

    def test_success_without_fresh_report(self):
        g.REPORT.parent.mkdir(parents=True)
        g.REPORT.write_text("<testsuites/>")
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0)), self.assertRaisesRegex(ValueError, "report"):
            g.execute([], [])

    def test_schedule_compares_after_restoring(self):
        def listing(layout, config=()):
            self.assertEqual(bool(config), Path("tests/ci_group.rs").exists())
            return [("music::beat", "a", bool(config))]
        with patch.object(g, "packages", return_value=self.metadata), patch.object(g, "listing", listing), patch.object(g, "execute") as execute:
            with self.assertRaisesRegex(ValueError, "inventory"):
                g.run("schedule", False)
            execute.assert_called_once()
