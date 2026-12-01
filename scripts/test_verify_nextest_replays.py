import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree as ET


VERIFIER = Path(__file__).with_name("verify_nextest_replays.py")
SESSION = "session_matches_shared_semantic_replay"
ARRANGEMENT = "arrangement_media_matches_shared_replay"
MIDI = "semantic_replay::hub_matches_shared_midi_replay"

# Reduced from the hosted Nextest report in artifact 15490165474.
REPORT = """<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="nextest-run" tests="4" skipped="0" failures="0" errors="0"
            uuid="5bc5e83f-4774-4217-97b1-5da3478f6800" timestamp="2026-12-01T12:39:46.974+00:00" time="141.257">
  <testsuite name="grooviq-app::midi" tests="2" skipped="0" errors="0" failures="0">
    <testcase name="semantic_replay::hub_matches_shared_midi_replay" classname="grooviq-app::midi"
              timestamp="2026-12-01T12:40:47.967+00:00" time="0.057" />
    <testcase name="another_midi_test" classname="grooviq-app::midi"
              timestamp="2026-12-01T12:40:47.967+00:00" time="0.001" />
  </testsuite>
  <testsuite name="grooviq-app::arrangement_media_replay" tests="1" skipped="0" errors="0" failures="0">
    <testcase name="arrangement_media_matches_shared_replay" classname="grooviq-app::arrangement_media_replay"
              timestamp="2026-12-01T12:40:24.883+00:00" time="22.168" />
  </testsuite>
  <testsuite name="grooviq-project::semantic_replay" tests="1" skipped="0" errors="0" failures="0">
    <testcase name="session_matches_shared_semantic_replay" classname="grooviq-project::semantic_replay"
              timestamp="2026-12-01T12:42:00.811+00:00" time="0.060" />
  </testsuite>
</testsuites>"""


class VerifyNextestReplaysTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.report = Path(directory.name) / "workspace report.xml"

    def run_verifier(self, xml):
        if xml is not None:
            self.report.write_text(xml, encoding="utf-8")
        return subprocess.run(
            [sys.executable, str(VERIFIER), str(self.report)],
            capture_output=True, text=True, check=False,
        )

    def assert_rejected(self, xml, diagnostic):
        result = self.run_verifier(xml)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn(diagnostic, result.stderr)
        self.assertEqual(result.stdout, "")

    def test_accepts_hosted_shape_and_reports_each_pair(self):
        root = ET.fromstring(REPORT)
        midi_suite = root.find("testsuite")
        ET.SubElement(midi_suite.find("testcase"), "system-out").text = "replay output"
        # A same-named test in another binary is unrelated to the required pair.
        other = ET.SubElement(root, "testsuite", name="another-binary")
        ET.SubElement(other, "testcase", name=MIDI, classname="another-binary")
        result = self.run_verifier(ET.tostring(root, encoding="unicode"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines(), [
            f"Verified replay: grooviq-project::semantic_replay / {SESSION}",
            f"Verified replay: grooviq-app::arrangement_media_replay / {ARRANGEMENT}",
            f"Verified replay: grooviq-app::midi / {MIDI}",
        ])

    def test_rejects_missing_and_malformed_reports(self):
        self.assert_rejected(None, "Cannot read Nextest JUnit report")
        for xml in ("", REPORT[:-10]):
            with self.subTest(xml_length=len(xml)):
                self.assert_rejected(xml, "Cannot read Nextest JUnit report")

    def test_rejects_wrong_report_identity(self):
        for xml in (
            REPORT.replace('name="nextest-run"', 'name="cargo-test"', 1),
            REPORT.replace("testsuites", "root"),
        ):
            with self.subTest(xml=xml[:100]):
                self.assert_rejected(xml, "Expected a nextest-run JUnit report")

    def test_rejects_a_missing_replay_even_with_successful_lookalikes(self):
        for name in (SESSION, ARRANGEMENT, MIDI):
            with self.subTest(name=name):
                self.assert_rejected(REPORT.replace(f'name="{name}"', f'name="{name}_other"'), name)
        self.assert_rejected('<testsuites name="nextest-run" />', SESSION)

    def test_rejects_mismatched_classname(self):
        xml = REPORT.replace('classname="grooviq-app::midi"', 'classname="other-binary"', 1)
        self.assert_rejected(xml, MIDI)

    def test_rejects_replay_nested_under_an_unrelated_element(self):
        root = ET.fromstring(REPORT)
        suite = root.find("testsuite")
        case = suite.find("testcase")
        suite.remove(case)
        ET.SubElement(suite, "wrapper").append(case)
        self.assert_rejected(ET.tostring(root, encoding="unicode"), MIDI)

    def test_rejects_suite_nested_under_an_unrelated_element(self):
        root = ET.fromstring(REPORT)
        suite = root.find("testsuite")
        root.remove(suite)
        ET.SubElement(root, "wrapper").append(suite)
        self.assert_rejected(ET.tostring(root, encoding="unicode"), MIDI)

    def test_rejects_duplicate_rows_and_duplicate_suites(self):
        for duplicate_suite in (False, True):
            with self.subTest(duplicate_suite=duplicate_suite):
                root = ET.fromstring(REPORT)
                suite = root.find("testsuite")
                if duplicate_suite:
                    root.append(ET.fromstring(ET.tostring(suite)))
                else:
                    case = suite.find("testcase")
                    suite.append(ET.fromstring(ET.tostring(case)))
                self.assert_rejected(ET.tostring(root, encoding="unicode"), MIDI)

    def test_rejects_unsuccessful_replays(self):
        for tag in ("skipped", "failure", "error", "flakyFailure", "flakyError", "rerunFailure", "rerunError"):
            with self.subTest(tag=tag):
                root = ET.fromstring(REPORT)
                ET.SubElement(root.find("testsuite/testcase"), tag)
                self.assert_rejected(ET.tostring(root, encoding="unicode"), MIDI)

    def test_rejects_status_hidden_inside_output_markup(self):
        root = ET.fromstring(REPORT)
        output = ET.SubElement(root.find("testsuite/testcase"), "system-out")
        ET.SubElement(output, "flakyFailure")
        self.assert_rejected(ET.tostring(root, encoding="unicode"), MIDI)

    def test_rejects_a_row_without_nextest_execution_fields(self):
        for field in ("timestamp", "time"):
            with self.subTest(field=field):
                root = ET.fromstring(REPORT)
                del root.find("testsuite/testcase").attrib[field]
                self.assert_rejected(ET.tostring(root, encoding="unicode"), MIDI)

    def test_rejects_empty_nextest_execution_fields(self):
        for field in ("timestamp", "time"):
            with self.subTest(field=field):
                root = ET.fromstring(REPORT)
                root.find("testsuite/testcase").set(field, "")
                self.assert_rejected(ET.tostring(root, encoding="unicode"), MIDI)

    def test_rejects_non_nextest_status_attributes(self):
        root = ET.fromstring(REPORT)
        root.find("testsuite/testcase").set("status", "notrun")
        self.assert_rejected(ET.tostring(root, encoding="unicode"), MIDI)


if __name__ == "__main__":
    unittest.main()
