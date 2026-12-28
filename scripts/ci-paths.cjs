const { execFileSync } = require("node:child_process");

const ALL_JOBS = { rust: "true", wasm: "true", e2e: "true" };
const RUST_CRATE_DIRS = ["dsp/", "engine/", "project/", "tests/golden/", "app/src-tauri/", "tools/qa-fixture/"];
const SHARED_DIRS = [".github/", ".config/", ".cargo/", ".githooks/", "scripts/", "tests/fixtures/"];
// Only existing tools exercised by the required Linux UI job. Keep new tools,
// removals and renames on the full path until their coverage has been checked.
const UI_TESTED_SCRIPTS = new Set([
  "scripts/merge_train.py", "scripts/test_merge_train.py",
  "scripts/merge_train_agent.py", "scripts/test_merge_train_agent.py",
  "scripts/refresh_agent.py", "scripts/test_refresh_agent.py",
  "scripts/refresh_install.py", "scripts/test_refresh_install.py",
  "scripts/qa-driver.py", "scripts/test_qa_driver.py", "scripts/qa-driver-frame-stepper.test.cjs",
  "scripts/qa-driver-smoke.py", "scripts/test_qa_driver_smoke.py",
  "scripts/qa-roll-check.py", "scripts/qa-roll-probe.js", "scripts/test_qa_roll_check.py",
  "scripts/capture-instruction-profiles.py", "scripts/test_capture_instruction_profiles.py",
  "scripts/quiet_host.py", "scripts/test_quiet_host.py", "scripts/test_pre_commit.py",
]);
const FILE_STATUSES = new Set(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]);
const UI_BUILD_FILES = new Set(["app/ui/package.json", "app/ui/package-lock.json", "app/ui/index.html"]);
const UI_BUILD_CONFIG = /^app\/ui\/(?:vite\.config\.[^/]+|vite[^/]*\.(?:ts|js|mjs)|tsconfig[^/]*\.json)$/;

function classifyPath(path) {
  if (typeof path !== "string" || !path || SHARED_DIRS.some((dir) => path.startsWith(dir))) {
    return "shared";
  }
  // The Tauri command-parity test reads the mock source. Tauri's build embeds frontendDist.
  if (path === "app/ui/e2e/mockTauri.ts" || path.startsWith("app/ui/dist/") ||
      path.startsWith("app/ui/src/api/generated/")) return "shared";
  // The Rust jobs also install native npm dependencies and build frontendDist on both desktop OSes.
  if (UI_BUILD_FILES.has(path) || UI_BUILD_CONFIG.test(path)) return "shared";
  if (path.startsWith("app/ui/")) return "ui";
  if (RUST_CRATE_DIRS.some((dir) => path.startsWith(dir))) return "rust";
  if (path.startsWith("docs/") || path.endsWith(".md") || path === "LICENSE") return "inert";
  return "shared";
}

function classifyFiles(files) {
  let rust = false;
  let e2e = false;
  const filenames = new Set();
  if (!Array.isArray(files) || !files.length || files.length >= 3000) return ALL_JOBS;

  for (const file of files) {
    if (!FILE_STATUSES.has(file?.status) || filenames.has(file.filename)) return ALL_JOBS;
    filenames.add(file.filename);
    if (file.status === "modified" && UI_TESTED_SCRIPTS.has(file.filename)) continue;
    const paths = file.status === "renamed" ? [file.filename, file.previous_filename] : [file.filename];
    for (const path of paths) {
      const kind = classifyPath(path);
      if (kind === "shared") return ALL_JOBS;
      rust ||= kind === "rust";
      e2e ||= kind === "ui";
    }
  }
  return { rust: String(rust), wasm: String(rust), e2e: String(e2e) };
}

// PR checkouts fetch the merge commit and both parents. Read their blobs
// directly: the working copy is the merge, and a patch omits unchanged cfgs.
function gitReader(cwd = process.cwd()) {
  const trees = new Map();
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let remaining = 8 * 1024 * 1024;
  const git = (args, maxBuffer) => execFileSync("git", ["--no-replace-objects", ...args], {
    cwd, maxBuffer, timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
  });
  return (sha, path) => {
    if (!/^[0-9a-f]{40}$/.test(sha)) throw Error("invalid revision");
    if (!trees.has(sha)) {
      const entries = utf8.decode(git(["ls-tree", "-rz", "--full-tree", sha], 8 * 1024 * 1024));
      const blobs = new Map();
      for (const entry of entries.split("\0")) {
        const match = /^100(?:644|755) blob ([0-9a-f]{40})\t(.+)$/s.exec(entry);
        if (match) blobs.set(match[2], match[1]);
      }
      trees.set(sha, blobs);
    }
    const blob = trees.get(sha).get(path);
    if (!blob || remaining <= 0) throw Error("unreadable path");
    const bytes = git(["cat-file", "blob", blob], Math.min(remaining, 1024 * 1024));
    remaining -= bytes.length;
    return utf8.decode(bytes);
  };
}

const NATIVE_BUILD = /(?:^|\/)(?:Cargo\.(?:toml|lock)|build\.rs|rust-toolchain(?:\.toml)?|\.cargo\/.*)$/;
const TAURI_BUILD = /(?:^|\/)(?:tauri(?:\.\w+)?\.conf\.json5?|Tauri(?:\.\w+)?\.toml)$|\.(?:plist|entitlements|icns)$/i;
const MAC_PATH = /(?:^|\/)(?:macos|darwin|unix|apple)(?:[._/]|$)|\.(?:m|mm|swift)$/i;
// The platform gates for these files live in their parents.
const MAC_CHILD = /^(?:engine\/src\/rt_workers\/(?:native_)?workgroup\.rs$|app\/src-tauri\/src\/qa_driver\/)/;
const MAC_CODE = /\b(?:target_(?:os|vendor|family|arch|feature|env)|aarch64|objc2\w*|core_?audio\w*|macos|darwin|apple)\b/i;
const SIMD = /\b(?:wide\s*::|(?:std|core)\s*::\s*arch\b|[fiu](?:8|16|32|64)x\d+\b)/;
// Match cfg predicates and OS imports, not slice.windows(2) or prose about time windows.
// Bound each scan and keep Mac coverage when the predicate exceeds the window.
const PLATFORM = /::\s*(?:unix|windows)\b|\bcfg(?:_attr|!)?\s*\((?:[^\];{}]{0,256}?\b(?:unix|windows)\b|[^\];{}]{257})/;

function needsMac(files, pull, read) {
  // Bound selector work even when a large PR contains many small files.
  const deadline = Date.now() + 15_000;
  function sensitive(sha, path) {
    if (NATIVE_BUILD.test(path) || TAURI_BUILD.test(path) || MAC_PATH.test(path) ||
        MAC_CHILD.test(path) || Date.now() >= deadline) return true;
    const source = read(sha, path);
    return typeof source !== "string" || source.includes("\0") || MAC_CODE.test(source) ||
      PLATFORM.test(source) || SIMD.test(source);
  }
  try {
    return files.length > 128 || files.some(({ filename, previous_filename, status }) => {
      if (!["added", "modified", "removed", "renamed"].includes(status)) return true;
      if (status !== "removed" && sensitive(pull.head.sha, filename)) return true;
      return status !== "added" && sensitive(pull.base.sha, status === "renamed" ? previous_filename : filename);
    });
  } catch {
    return true;
  }
}

async function selectJobs({ eventName, pullRequest, repo, rest, paginate, read = gitReader() }) {
  const full = { ...ALL_JOBS, mac: "true" };
  if (eventName !== "pull_request") return full;
  try {
    const args = { ...repo, pull_number: pullRequest.number };
    const files = await paginate(rest.pulls.listFiles, { ...args, per_page: 100 });
    // GitHub caps this endpoint at 3,000 files. Compare the event and current PR to
    // avoid skipping work with a partial list or one for a different revision.
    if (!files.length || files.length >= 3000 || files.length !== pullRequest.changed_files) return full;
    const { data: current } = await rest.pulls.get(args);
    if (!pullRequest.head.sha || !pullRequest.base.sha ||
        current.head.sha !== pullRequest.head.sha || current.base.sha !== pullRequest.base.sha ||
        current.changed_files !== files.length) return full;
    const jobs = classifyFiles(files);
    if (jobs === ALL_JOBS) return full;
    return { ...jobs, mac: jobs.rust === "false" ? "false" : String(needsMac(files, pullRequest, read)) };
  } catch {
    return full;
  }
}

module.exports = { classifyFiles, selectJobs, gitReader, UI_TESTED_SCRIPTS };
