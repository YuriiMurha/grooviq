from contextlib import chdir, redirect_stdout
from io import StringIO
from xml.etree import ElementTree as ET
from pathlib import Path
from tempfile import TemporaryDirectory
import tomllib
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
            with g.grouped(self.metadata) as layout:
                manifest = tomllib.loads(self.manifest.read_text())
                self.assertFalse(manifest["package"]["autotests"])
                self.assertCountEqual([t["name"] for t in manifest["test"]], ["meter", "ci_group"])
                self.assertEqual(group.read_text().count("mod part_new;"), 1)
                self.assertNotIn("meter", group.read_text())
                self.assertEqual(layout["music::meter"], ("music::meter", ""))
                profile = tomllib.loads(g.CONFIG.read_text())["profile"]["ci"]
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
            <testcase name="part_beat::nested::hits"><failure/></testcase></testsuite></testsuites>''')
        cases = [("music::beat", "nested::hits", False), ("music::beat", "skip", True)]
        with redirect_stdout(StringIO()) as out:
            g.check_report(report, cases)
            with self.assertRaises(ValueError):
                g.check_report(ET.fromstring("<testsuites/>"), cases)
        self.assertIn("-p music --all-features --test beat -E 'test(=nested::hits)'", out.getvalue())
