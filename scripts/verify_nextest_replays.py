"""Verify the required native replay results in a workspace Nextest JUnit report."""

import argparse
import sys
from pathlib import Path
from xml.etree import ElementTree as ET


REPLAYS = (
    ("grooviq-project::semantic_replay", "session_matches_shared_semantic_replay"),
    ("grooviq-app::arrangement_media_replay", "arrangement_media_matches_shared_replay"),
    ("grooviq-app::midi", "semantic_replay::hub_matches_shared_midi_replay"),
)


def verify_replays(report: Path, pairs=REPLAYS) -> None:
    try:
        root = ET.parse(report).getroot()
    except (OSError, ET.ParseError) as error:
        raise ValueError(f"Cannot read Nextest JUnit report {report}: {error}") from error

    if root.tag != "testsuites" or root.get("name") != "nextest-run":
        raise ValueError(f"Expected a nextest-run JUnit report at {report}")

    for binary, name in pairs:
        pair = f"{binary} / {name}"
        suites = root.findall(f"testsuite[@name='{binary}']")
        if len(suites) != 1:
            raise ValueError(f"{pair}: expected one suite, found {len(suites)}")

        cases = suites[0].findall(f"testcase[@name='{name}']")
        if len(cases) != 1:
            raise ValueError(f"{pair}: expected one testcase, found {len(cases)}")

        case = cases[0]
        if case.get("classname") != binary:
            raise ValueError(f"{pair}: unexpected classname {case.get('classname')!r}")

        # Finished cases carry a timestamp and duration. A plain pass may also include
        # captured output. Skips, failures and retries add their own child elements.
        if (
            set(case.attrib) != {"name", "classname", "timestamp", "time"}
            or not case.get("timestamp")
            or not case.get("time")
        ):
            raise ValueError(f"{pair}: unexpected testcase attributes {case.attrib}")
        statuses = [
            child.tag for child in case
            if child.tag not in {"system-out", "system-err"} or len(child)
        ]
        if statuses:
            raise ValueError(f"{pair}: expected a first-attempt pass, found {', '.join(statuses)}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("--grouped", action="store_true")
    args = parser.parse_args()
    pairs = REPLAYS
    if args.grouped:
        from group_tests import mapped, packages, plan
        layout, _ = plan(packages())
        pairs = [mapped(layout, *pair) for pair in REPLAYS]
    try:
        verify_replays(args.report, pairs)
    except ValueError as error:
        print(error, file=sys.stderr)
        return 1

    for binary, name in pairs:
        print(f"Verified replay: {binary} / {name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
