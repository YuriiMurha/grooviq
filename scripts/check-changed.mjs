#!/usr/bin/env node
// Runs only the checks that the changes against origin/main need.
// `--plan` prints the plan and runs nothing. Any failed, skipped or interrupted check fails the run.
// Checks run on the working tree, so stage what you checked.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const usage = "Usage: node scripts/check-changed.mjs [--plan] [--base <ref>]";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cargoBin = join(homedir(), ".cargo", "bin");
const env = { ...process.env, PATH: `${cargoBin}:${process.env.PATH ?? ""}` };

let planOnly = false;
let base = "origin/main";
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--plan") planOnly = true;
  else if (argv[i] === "--base" && argv[i + 1]) base = argv[++i];
  else fail(usage);
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

function git(args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) fail(`git ${args.join(" ")} failed:\n${result.stderr.trim()}`);
  return result.stdout;
}

const lines = (text) => text.split("\n").filter(Boolean);

// Committed, staged, unstaged and untracked changes since the merge base with `base`, listed
// separately: a staged change that the working tree undoes is still in the next commit.
const mergeBase = git(["merge-base", base, "HEAD"]).trim();
const changed = [
  ...new Set([
    ...lines(git(["diff", "--name-only", "--no-renames", mergeBase, "HEAD"])),
    ...lines(git(["diff", "--name-only", "--no-renames", "--cached"])),
    ...lines(git(["diff", "--name-only", "--no-renames"])),
    ...lines(git(["ls-files", "--others", "--exclude-standard"])),
  ]),
].sort();

// Workspace crates by directory, and who depends on whom, from Cargo itself.
function workspaceCrates() {
  const result = spawnSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
    cwd: root,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) fail(`cargo metadata failed:\n${result.stderr}`);
  const packages = JSON.parse(result.stdout).packages;
  const names = new Set(packages.map((p) => p.name));
  return packages.map((p) => ({
    name: p.name,
    dir: relative(root, dirname(p.manifest_path)),
    deps: p.dependencies.map((d) => d.name).filter((d) => names.has(d)),
  }));
}

// Tooling-only changes do not need Cargo metadata.
let crates;

/** The crate plus every workspace crate that depends on it, directly or not. */
function withDependents(name) {
  crates ??= workspaceCrates();
  const found = new Set([name]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of crates)
      if (!found.has(c.name) && c.deps.some((d) => found.has(d))) {
        found.add(c.name);
        grew = true;
      }
  }
  return found;
}

const under = (path, dir) => path === dir || path.startsWith(`${dir}/`);
const RUST_WIDE = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "rustfmt.toml", "clippy.toml", ".config/nextest.toml"];
const CI = [".github/workflows/"];
// Read by people, never by a build, test or check.
const INERT = [/\.md$/, /^LICENSE$/, /^docs\//, /^\.github\/(ISSUE_TEMPLATE\/|pull_request_template\.md$)/, /^\.(gitignore|gitattributes|editorconfig)$/];
const TOOLING = [/^Makefile$/, /^scripts\//, /^\.githooks\//];
const IPC_UI = ["app/ui/src/api/ipc.ts", "app/ui/src/api/project.ts", "app/ui/src/api/samplerTrim.ts",
  "app/ui/e2e/mockTauri.ts", "app/ui/e2e/fixture.ts"];
const ipcUi = (path) => under(path, "app/ui/src/api/generated") || IPC_UI.includes(path);
const ipcContract = changed.some((path) => ipcUi(path) || under(path, "app/src-tauri/src") ||
  ["project/src/session.rs", "project/src/model.rs", "project/src/session/sampler_trim.rs"].includes(path));

let workspace = false;
const rustCrates = new Set();
let ui = false;
let tooling = false;
const reasons = [];
const inert = [];

for (const path of changed) {
  if (ipcUi(path)) {
    rustCrates.add("grooviq-app");
    ui = true;
    reasons.push(`${path}: IPC contract and UI`);
    continue;
  }
  if (path === "scripts/semantic-replay.mjs") {
    for (const name of withDependents("grooviq-project")) rustCrates.add(name);
    ui = true;
    tooling = true;
    reasons.push(`${path}: real Session and browser replay`);
    continue;
  }
  // The read-only reconciler only runs the receipt policy on hosted Linux.
  if (path === ".github/workflows/ci-mac-guard.yml") {
    tooling = true;
    reasons.push(`${path}: macOS receipt guard`);
    continue;
  }
  if (RUST_WIDE.includes(path) || CI.some((dir) => path.startsWith(dir))) {
    workspace = true;
    ui = true;
    reasons.push(`${path}: whole workspace`);
    continue;
  }
  // The engine writes this stream fixture and the UI decodes it.
  if (under(path, "tests/fixtures")) {
    for (const c of withDependents("grooviq-engine")) rustCrates.add(c);
    ui = true;
    reasons.push(`${path}: engine and UI share it`);
    continue;
  }
  if (under(path, "app/ui")) {
    ui = true;
    reasons.push(`${path}: UI`);
    continue;
  }
  if (TOOLING.some((re) => re.test(path))) {
    tooling = true;
    reasons.push(`${path}: tooling syntax`);
    continue;
  }
  const crate = (crates ??= workspaceCrates())
    .filter((c) => c.dir && under(path, c.dir))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  if (crate) {
    for (const c of withDependents(crate.name)) rustCrates.add(c);
    reasons.push(`${path}: ${crate.name} and its dependents`);
    continue;
  }
  if (INERT.some((re) => re.test(path))) {
    inert.push(path);
    continue;
  }
  // Unknown ground: check everything rather than guess.
  workspace = true;
  ui = true;
  reasons.push(`${path}: unmapped path, whole workspace`);
}

const steps = [];
const step = (name, cmd, args, cwd = root) => steps.push({ name, cmd, args, cwd });
if (tooling || workspace) step("instruction capture safety tests", "make", ["test-instruction-profiles"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "scripts/quiet_host.py", "scripts/test_quiet_host.py"].includes(path)))
  step("quiet-host guard tests", "make", ["test-quiet-host"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "scripts/group_tests.py", "scripts/test_nextest_groups.py",
    "scripts/verify_nextest_replays.py", "scripts/test_verify_nextest_replays.py"].includes(path)))
  step("Nextest grouping and replay tests", "make", ["test-verify-nextest-replays"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "scripts/windows_python_policy.rb", "scripts/test_windows_python_policy.rb",
    "scripts/test_windows_python_utf8.py"].includes(path)))
  step("Windows Python UTF-8 policy tests", "make", ["test-windows-python-policy"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "scripts/refresh_install.py", "scripts/test_refresh_install.py",
    "scripts/refresh_agent.py", "scripts/test_refresh_agent.py"].includes(path)))
  step("local refresh safety tests", "make", ["test-refresh-app"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "scripts/merge_train.py", "scripts/test_merge_train.py"].includes(path)))
  step("merge train safety tests", "make", ["test-merge-train"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "scripts/merge_train_agent.py", "scripts/test_merge_train_agent.py",
    "scripts/refresh_install.py", "scripts/merge_train.py"].includes(path)))
  step("merge train agent safety tests", "make", ["test-merge-train-agent"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    ".githooks/pre-commit", "scripts/test_pre_commit.py"].includes(path)))
  step("staged conflict safety tests", "make", ["test-pre-commit"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "app/src-tauri/src/qa_driver/frame_stepper.js", "scripts/qa-app.sh",
    "scripts/qa-driver.py", "scripts/test_qa_driver.py", "scripts/qa-driver-frame-stepper.test.cjs",
    "scripts/qa-driver-smoke.py", "scripts/test_qa_driver_smoke.py"].includes(path)))
  step("private QA command tests", "make", ["test-qa-driver"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "scripts/reclaim_caches.py", "scripts/test_reclaim_caches.py"].includes(path)))
  step("cache reclaim safety tests", "make", ["test-reclaim-caches"]);
if (workspace || changed.some((path) => ["Makefile", ".github/workflows/ci.yml", "scripts/check-changed.mjs",
    "app/src-tauri/src/lib.rs", "app/src-tauri/src/qa_driver.rs", "app/src-tauri/src/qa_driver/roll.rs",
    "app/src-tauri/src/display.rs", "app/src-tauri/src/menu.rs", "scripts/qa-app.sh", "scripts/qa-driver.py",
    "scripts/qa-roll-check.py", "scripts/qa-roll-probe.js", "scripts/test_qa_roll_check.py"].includes(path)))
  step("QA roll runner tests", "make", ["test-qa-roll"]);
if (process.platform !== "win32" && (workspace || changed.some((path) =>
    ["Makefile", "scripts/check-changed.mjs", "scripts/local-sccache.py", "scripts/test_local_sccache.py"].includes(path))))
  step("local compiler cache isolation tests", "make", ["test-local-sccache"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "scripts/optional-rust-checks.cjs", "scripts/optional-rust-checks.test.cjs",
    ".github/workflows/perf.yml", ".github/workflows/rtsan.yml"].includes(path)))
  step("optional Rust policy tests", "make", ["optional-rust-policy-test"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    "scripts/ci-paths.cjs", "scripts/ci-paths.test.cjs"].includes(path)))
  step("CI path selection tests", "make", ["ci-paths-test"]);
if (workspace || changed.some((path) => ["Makefile", "scripts/check-changed.mjs",
    ".github/workflows/ci-mac-guard.yml", "scripts/ci-mac-guard.cjs",
    "scripts/ci-mac-guard-fixture.cjs", "scripts/ci-mac-guard.test.cjs",
    "scripts/ci-mac-rust-shadow.cjs", "scripts/ci-mac-rust-shadow.test.cjs",
    ".github/actions/setup-ui-node/action.yml", ".github/workflows/ci.yml", ".github/workflows/ci-mac-full.yml", ".github/workflows/ci-windows-budgets.yml",
    ".github/workflows/rtsan.yml", ".github/actions/rtsan/action.yml", "engine/tests/no_alloc.rs"].includes(path)))
  step("macOS Rust batch receipt policy tests", "make", ["ci-mac-rust-shadow-test"]);
const uiDir = join(root, "app", "ui");
const needsUi = ui || workspace || rustCrates.has("grooviq-app");

const manifests = ["app/ui/package.json", "app/ui/package-lock.json"].filter((m) => changed.includes(m));
if (needsUi && (manifests.length || !existsSync(join(uiDir, "node_modules"))))
  step(
    `ui install (${manifests.length ? `${manifests.join(", ")} changed` : "node_modules missing"})`,
    "npm",
    ["ci", "--no-audit", "--no-fund"],
    uiDir,
  );
if (ui || workspace || changed.some((path) => path.startsWith("scripts/e2e-browser-results") ||
    path.startsWith("scripts/stability/ci-sharded.") || path === "scripts/stability/run.mjs" ||
    path === "scripts/is-main.mjs" || path === "scripts/check-entrypoints.test.mjs" ||
    path === "scripts/dependency-policy/npm-policy.mjs" ||
    path === "scripts/notes-edit-budget.mjs" || path === "scripts/export-budget.mjs" ||
    path === "scripts/check-changed.mjs" || path === "Makefile"))
  step("e2e browser accounting safety tests", "make", ["e2e-browser-results-test"]);
if (ui || workspace || changed.some((path) => path.startsWith("scripts/e2e-diagnostics") || path === "Makefile"))
  step("e2e diagnostic safety tests", "node", ["--test", "scripts/e2e-diagnostics.test.mjs"]);
if (ui || workspace || changed.some((path) => path.startsWith("scripts/rerun-no-runner") || path === "Makefile"))
  step("runner acquisition retry tests", "node", ["--test", "scripts/rerun-no-runner.test.cjs"]);
if (ui) step("ui lint", "npm", ["run", "lint"], uiDir);
if (ui || ipcContract) step("ui typecheck", "npm", ["run", "typecheck"], uiDir);
if (ui) {
  step("ui tests", "npm", ["test", "--", "--run"], uiDir);
  const gallery = changed.some((path) => under(path, "app/ui/gallery"));
  step("semantic replay browser", "npx", ["playwright", "install", "chromium", ...(gallery ? ["webkit"] : [])], uiDir);
  if (gallery) step("control gallery", "make", ["-j1", "ui-gallery-behaviour", "ui-gallery-layout"]);
  step("semantic replay", "npm", ["run", "e2e", "--", "--config", "playwright.replay.config.ts", "--project", "chromium"], uiDir);
}
if (ui || workspace || changed.includes("scripts/grid-budget.mjs"))
  step("grid CPU budget", "node", ["scripts/grid-budget.mjs"]);
// The app crate's build script embeds the built UI, so it needs app/ui/dist.
if (ui || workspace || rustCrates.has("grooviq-app")) step("ui build", "npm", ["run", "build"], uiDir);

if (workspace || rustCrates.size > 0) {
  step("rust fmt", "cargo", ["fmt", "--all", "--check"]);
  const scope = workspace ? ["--workspace"] : [...rustCrates].sort().flatMap((c) => ["-p", c]);
  step("rust clippy", "cargo", ["clippy", ...scope, "--all-targets", "--all-features", "--", "-D", "warnings"]);
  const cargoCommands = spawnSync("cargo", ["--list"], { cwd: root, env, encoding: "utf8" });
  if (cargoCommands.status !== 0)
    fail(`cargo --list failed: ${cargoCommands.error?.message ?? cargoCommands.stderr}`);
  if (/^\s+nextest(?:\s|$)/m.test(cargoCommands.stdout)) {
    step("rust tests", "cargo", ["nextest", "run", ...scope, "--all-features", "--profile", "ci"]);
    step("rust doctests", "cargo", ["test", ...scope, "--all-features", "--doc"]);
  } else {
    console.log("cargo-nextest unavailable. Install with: cargo install cargo-nextest --version 0.9.151 --locked");
    step("rust tests", "cargo", ["test", ...scope, "--all-features"]);
  }
}
const notesBudgetChanged = changed.some((path) => path.startsWith("scripts/notes-edit-budget."));
const notesBudget = workspace || rustCrates.has("grooviq-project") || notesBudgetChanged;
const exportBudget = workspace || rustCrates.has("grooviq-engine") || notesBudgetChanged ||
  changed.includes("scripts/export-budget.mjs");
if (notesBudget) {
  step("notes budget runner tests", "node", ["--test", "scripts/notes-edit-budget.test.mjs"]);
  step("notes edit budget", "node", ["scripts/notes-edit-budget.mjs"]);
  step("real Session replay", "node", ["scripts/semantic-replay.mjs"]);
}
if (exportBudget) {
  step("export budget runner tests", "node", ["--test", "scripts/notes-edit-budget.test.mjs"]);
  step("export budget", "node", ["scripts/export-budget.mjs"]);
}
if (tooling) {
  step("tooling: check-changed plans", "node", ["scripts/check-changed.mjs", "--plan", "--base", base]);
  if (existsSync(join(root, ".githooks", "pre-commit")))
    step("tooling syntax: pre-commit hook", "sh", ["-n", ".githooks/pre-commit"]);
  step("tooling syntax: Makefile", "make", ["-n", "help"]);
}

if (!env.CI && !env.GITHUB_ACTIONS && (needsUi || rustCrates.size > 0 || notesBudget || exportBudget))
  steps.unshift({ name: "local disk preflight", cmd: "make", args: ["disk-check"], cwd: root });

console.log(`Base ${base} (${mergeBase.slice(0, 10)}); ${changed.length} changed paths.`);
for (const reason of reasons) console.log(`  ${reason}`);
if (inert.length) console.log(`  no checks needed: ${inert.join(", ")}`);
console.log(steps.length ? "\nPlan:" : "\nPlan: nothing to check.");
for (const s of steps) console.log(`  ${s.name}: ${s.cmd} ${s.args.join(" ")}`);
if (planOnly) process.exit(0);

let interrupted = false;
let child = null;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    interrupted = true;
    child?.kill(signal);
  });

const results = [];
for (const s of steps) {
  if (interrupted) break;
  console.log(`\n=== ${s.name}`);
  const status = await new Promise((done) => {
    child = spawn(s.cmd, s.args, { cwd: s.cwd, env, stdio: "inherit" });
    child.on("error", (error) => done(`could not start (${error.message})`));
    child.on("exit", (code, signal) => done(signal ? `killed by ${signal}` : code));
  });
  child = null;
  results.push({ name: s.name, status });
  if (status !== 0) break;
}

console.log("\nResult:");
for (const s of steps) {
  const r = results.find((x) => x.name === s.name);
  const verdict = !r ? "NOT RUN" : r.status === 0 ? "pass" : `FAIL (${r.status})`;
  console.log(`  ${verdict.padEnd(10)} ${s.name}`);
}
const passed = results.length === steps.length && results.every((r) => r.status === 0) && !interrupted;
if (interrupted) console.log("Interrupted: this is not a pass.");
process.exit(passed ? 0 : interrupted ? 130 : 1);
