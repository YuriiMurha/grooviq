"""Group only the all-features workspace run in a disposable CI checkout."""
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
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
                         "(duplicate target or file with no tests on this platform). "
                         "Use one tests/<name>.rs per target or extend group_tests.py.")


def plan(metadata):
    layout, changes = {}, {}
    for package in metadata:
        manifest = Path(package["manifest_path"])
        folder = manifest.parent / "tests"
        files = sorted(folder.glob("*.rs"))
        targets = [(t["name"], Path(t["src_path"])) for t in package["targets"] if t["kind"] == ["test"]]
        check(targets, [(f.stem, f) for f in files])
        for helper in folder.glob("*/**/*.rs"):
            if re.search(r"\bglobal_allocator\b", helper.read_text(encoding="utf-8")):
                raise ValueError(f"Move global_allocator from {helper} to its top-level test file.")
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


def rewrite(expression, layout):
    binary = r"binary_id\(=([\w:-]+)\)"
    case = r"test\(=[\w:]+\)"
    cases = rf"(?:{case}|\(\s*{case}(?:\s*\|\s*{case})*\s*\))"
    pair = rf"{binary}\s*&\s*{cases}"
    term = rf"(?:\({pair}\)|{pair}|{binary})"
    if not re.fullmatch(rf"\s*{term}(?:\s*\|\s*{term})*\s*", expression):
        raise ValueError(f"Unsupported Nextest filter {expression!r}, extend group_tests.py")

    def replace(match):
        key = next(group for group in match.groups() if group)
        if "::" not in key:
            return match[0]
        if key not in layout:
            raise ValueError(f"Unknown test binary {key}, extend group_tests.py")
        target, prefix = layout[key]
        if not prefix:
            return match[0]
        selector = f"(binary_id(={target}) & test(/^{prefix}/))"
        return re.sub(binary, selector, match[0]).replace("test(=", f"test(={prefix}")

    return re.sub(term, replace, expression)


def filters(config, layout):
    expected = tomllib.loads(config)
    for profile in expected["profile"].values():
        for override in profile.get("overrides", []):
            if "filter" in override:
                old = override["filter"]
                override["filter"] = rewrite(old, layout)
                config = config.replace(old, override["filter"])
    # Literal TOML strings only. Refuse escapes or overlapping replacements.
    parsed = tomllib.loads(config)
    if parsed != expected:
        raise ValueError("Cannot rewrite Nextest filters independently, extend group_tests.py")
    # Other Nextest settings (including setup scripts) can also select binaries.
    pending = [parsed]
    while pending:
        value = pending.pop()
        if isinstance(value, dict):
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)
        elif isinstance(value, str):
            for key in re.findall(r"binary_id\(=([^)]+)\)", value):
                if key in layout and layout[key][1]:
                    raise ValueError(f"Unmapped Nextest binary {key}, extend group_tests.py")
    return config


@contextmanager
def grouped(metadata):
    layout, changes = plan(metadata)
    with ExitStack() as cleanup:
        config = Path(cleanup.enter_context(TemporaryDirectory())) / "nextest.toml"
        config.write_text(filters(CONFIG.read_text(encoding="utf-8"), layout), encoding="utf-8")
        for path, content in changes.items():
            if path.suffix == ".rs":
                path.touch(exist_ok=False)
                cleanup.callback(path.unlink)
            else:
                cleanup.callback(path.write_bytes, path.read_bytes())
            path.write_text(content, encoding="utf-8")
        yield layout, ["--config-file", str(config)]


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


def listing(layout, config=()):
    data = subprocess.check_output(["cargo", "nextest", "list", *OPTIONS, *config, "--message-format", "json"])
    return inventory(json.loads(data)["rust-suites"], layout)


def execute(cases, config):
    REPORT.unlink(missing_ok=True)
    result = subprocess.run(["cargo", "nextest", "run", *OPTIONS, *config])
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
            if failed:
                print(f'Rerun: cargo nextest run {" ".join(OPTIONS)} -E "binary_id(={key}) & test(={name})"')
    check(actual, [(b, n) for b, n, ignored in cases if not ignored])


def check_copy():
    with grouped(packages()):
        subprocess.run(["cargo", "check", "--workspace", "--all-features", "--tests"], check=True)


def run(event, compare_only):
    metadata = packages()
    with grouped(metadata) as (layout, config):
        cases = listing(layout, config)
        if not compare_only:
            execute(cases, config)
    if event in ("schedule", "workflow_dispatch") or compare_only:
        check(cases, listing({key: (key, "") for key in layout}))


if __name__ == "__main__":
    if os.environ.get("GITHUB_ACTIONS") != "true":
        sys.exit("Run make check-test-groups to check the grouped layout in a disposable copy of HEAD.")
    run(os.environ["GITHUB_EVENT_NAME"], "--compare" in sys.argv)
