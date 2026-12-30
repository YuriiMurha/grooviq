"""Group only the all-features workspace run in a disposable CI checkout."""
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tomllib
from xml.etree import ElementTree as ET

CONFIG = Path(".config/nextest.toml")
REPORT = Path("target/nextest/ci/junit.xml")
OPTIONS = ["--workspace", "--all-features", "--locked", "--profile", "ci",
           "--config", "profile.test.package.grooviq-project.opt-level=1",
           "--config", "profile.test.package.grooviq-engine.opt-level=1"]


def packages():
    return json.loads(subprocess.check_output(
        ["cargo", "metadata", "--locked", "--no-deps", "--format-version", "1"]))["packages"]


def check(actual, expected):
    if sorted(actual) != sorted(expected):
        raise ValueError(f"Test inventory changed: {set(actual) ^ set(expected)} "
                         "(or duplicate target). Use one tests/<name>.rs per target or extend group_tests.py.")


def plan(metadata):
    layout, changes = {}, {}
    for package in metadata:
        manifest = Path(package["manifest_path"])
        folder = manifest.parent / "tests"
        files = sorted(folder.glob("*.rs"))
        targets = [(t["name"], Path(t["src_path"])) for t in package["targets"] if t["kind"] == ["test"]]
        check(targets, [(f.stem, f) for f in files])
        if not files:
            continue
        text = manifest.read_text(encoding="utf-8")
        declared = tomllib.loads(text).get("test", [])
        if (any(t.keys() - {"name", "required-features"} for t in declared)
                or len({t["name"] for t in declared}) != len(declared) or list(folder.glob("*/main.rs"))):
            raise ValueError(f"Unexpected test declaration in {manifest}. Extend group_tests.py first.")
        # Required features are all enabled here. Restore the original tables before default-feature tests.
        text = re.sub(r"(?ms)^\[\[test\]\].*?(?=^\[|\Z)", "", text)
        text = text.replace("[package]", "[package]\nautotests = false", 1)
        modules = []
        for source in files:
            name = source.stem
            if name == "ci_group" or not re.fullmatch(r"[a-zA-Z0-9_]+", name):
                raise ValueError(f"Rename {source} to an identifier other than ci_group.")
            key = package["name"] + "::" + name
            if re.search(r"\bglobal_allocator\b", source.read_text(encoding="utf-8")):
                layout[key] = (key, "")
                text += f'\n[[test]]\nname = "{name}"\npath = "tests/{name}.rs"\n'
            else:
                modules.append(f'#[path = "{name}.rs"] mod part_{name};\n')
                layout[key] = (package["name"] + "::ci_group", f"part_{name}::")
        if modules:
            changes[folder / "ci_group.rs"] = "".join(modules)
            changes[manifest] = text + '\n[[test]]\nname = "ci_group"\npath = "tests/ci_group.rs"\n'
    if not layout:
        raise ValueError("No integration targets in workspace metadata.")
    return layout, changes


def mapped(layout, key, name):
    binary, prefix = layout[key]
    return binary, prefix + name


def filters(config, layout):
    # Each exact binary selector owns the exact case selectors up to the next binary.
    def replace(match):
        key, tail = match.groups()
        if "::" not in key:
            return match[0]
        binary, prefix = mapped(layout, key, "")
        if not prefix:
            return match[0]
        return f"(binary_id(={binary}) & test(/^{prefix}/))" + tail.replace("test(=", f"test(={prefix}")
    return re.sub(r"binary_id\(=([^)]+)\)(.*?)(?=binary_id\(|\Z)", replace, config, flags=re.S)


@contextmanager
def grouped(metadata):
    layout, changes = plan(metadata)
    changes[CONFIG] = filters(CONFIG.read_text(encoding="utf-8"), layout)
    with ExitStack() as cleanup:
        for path, content in changes.items():
            if path.suffix == ".rs":
                path.touch(exist_ok=False)
                cleanup.callback(path.unlink)
            else:
                cleanup.callback(path.write_bytes, path.read_bytes())
            path.write_text(content, encoding="utf-8")
        yield layout


def original(binary, name):
    if binary.endswith("::ci_group"):
        module, _, name = name.partition("::")
        if not module.startswith("part_") or not name:
            raise ValueError(f"Unknown grouped test {binary} {module}")
        binary = binary.removesuffix("ci_group") + module.removeprefix("part_")
    return binary, name


def inventory(suites, layout):
    cases, seen = [], set()
    check([b for b, suite in suites.items() if suite["kind"] == "test"], {b for b, _ in layout.values()})
    for binary, suite in suites.items():
        for name, case in suite["testcases"].items():
            key, local = original(binary, name)
            if suite["kind"] == "test":
                if key not in layout or mapped(layout, key, local) != (binary, name):
                    raise ValueError(f"Unexpected test {binary} {name}. Check group_tests.py.")
                seen.add(key)
            cases.append((key, local, case["ignored"]))
    check(seen, layout)
    return sorted(cases)


def listing(layout):
    data = subprocess.check_output(["cargo", "nextest", "list", *OPTIONS, "--message-format", "json"])
    return inventory(json.loads(data)["rust-suites"], layout)


def execute(cases):
    REPORT.unlink(missing_ok=True)
    result = subprocess.run(["cargo", "nextest", "run", *OPTIONS])
    if not REPORT.exists():
        result.check_returncode()
        raise ValueError("Nextest did not write the workspace report")
    check_report(ET.parse(REPORT), cases)
    result.check_returncode()


def check_report(report, cases):
    actual = []
    for suite in report.findall("testsuite"):
        for case in suite.findall("testcase"):
            key, name = original(suite.attrib["name"], case.attrib["name"])
            actual.append((key, name))
            failed = case.find("failure") is not None or case.find("error") is not None
            if failed and suite.attrib["name"].endswith("::ci_group"):
                package, target = key.split("::")
                print(f"Rerun: cargo nextest run -p {package} --all-features --test {target} -E 'test(={name})'")
    check(actual, [(b, n) for b, n, ignored in cases if not ignored])


if __name__ == "__main__":
    if os.environ.get("GITHUB_ACTIONS") != "true":
        sys.exit("Use a disposable CI checkout. Locally run cargo nextest run --test <name>.")
    metadata = packages()
    with grouped(metadata) as layout:
        cases = listing(layout)
        if "--compare" not in sys.argv:
            execute(cases)
    if os.environ["GITHUB_EVENT_NAME"] in ("schedule", "workflow_dispatch") or "--compare" in sys.argv:
        check(cases, listing({key: (key, "") for key in layout}))
