const { execFileSync } = require("node:child_process");

const ALL_JOBS = { rust: "true", wasm: "true", e2e: "true" };
const RUST_CRATE_DIRS = [
  "dsp/", "engine/", "project/", "offline/", "sound-index/", "tests/golden/",
  "app/src-tauri/", "tools/qa-fixture/", "tools/starter-sounds/",
];
const SHARED_DIRS = [".github/", ".config/", ".cargo/", ".githooks/", "scripts/", "tests/fixtures/",
  "app/ui/src/theme/identity/fonts/licences/"];
// Only existing tools exercised by the required Linux UI job. Keep new tools,
// removals and renames on the full path until their coverage has been checked.
const UI_TESTED_SCRIPTS = new Set([
  "scripts/grid-budget.mjs",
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
const UI_BUILD_FILES = new Set(["app/ui/.npmrc", "app/ui/package.json", "app/ui/package-lock.json", "app/ui/index.html"]);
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
  if (path.startsWith("docs/") || path.endsWith(".md")) return "inert";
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
    // Tauri bundles both root files by path. Keep full coverage if either moves or disappears.
    if (file.status === "modified" &&
        (file.filename === "NOTICE" || file.filename === "LICENSE" || UI_TESTED_SCRIPTS.has(file.filename))) continue;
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
const MAC_CHILD = /^app\/src-tauri\/src\/qa_driver\//;
const MAC_CODE = /\b(?:target_(?:os|vendor|family|arch|feature|env)|aarch64|objc2\w*|core_?audio\w*|macos|darwin|apple)\b/i;
const SIMD = /\b(?:wide\s*::|(?:std|core)\s*::\s*arch\b|[fiu](?:8|16|32|64)x\d+\b)/;
// Match cfg predicates and OS imports, not slice.windows(2) or prose about time windows.
// Bound each scan and keep Mac coverage when the predicate exceeds the window.
const PLATFORM = /::\s*(?:unix|windows)\b|\bcfg(?:_attr|!)?\s*\((?:[^\];{}]{0,256}?\b(?:unix|windows)\b|[^\];{}]{257})/;

function needsMac(files, pull, read) {
  // Bound selector work even when a large PR contains many small files.
  const deadline = Date.now() + 15_000;
  function sensitive(sha, path) {
    if (classifyPath(path) === "ui") return false;
    // The required Mac job carries RealtimeSanitizer even for portable audio changes.
    if (/^(?:engine\/src\/|dsp\/src\/|engine\/tests\/(?:no_alloc\.rs$|realtime\/))/.test(path)) return true;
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

const SHA = /^[0-9a-f]{40}$/;
const BATCH_REF = "refs/heads/merge-train/batch";
const MAIN_REF = "refs/heads/main";

// A train push replaces the previous batch. Only its synthetic ancestry identifies
// the base. Check each squash as well as the net change so reversions cannot hide work.
function pushCanSkipMac(ref, head, before, cwd = process.cwd(), report = () => {}) {
  if (!SHA.test(head) || ![MAIN_REF, BATCH_REF].includes(ref)) return false;
  const deadline = Date.now() + 15_000;
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const git = (...args) => utf8.decode(execFileSync("git", ["--no-replace-objects", ...args], {
    cwd, maxBuffer: 8 * 1024 * 1024, timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
  }));
  const read = gitReader(cwd);
  function covered(base, tip) {
    if (Date.now() >= deadline) return false;
    // Without rename detection, moving a native file always exposes the deletion.
    const fields = git("diff-tree", "-r", "--raw", "-z", "--no-commit-id", "--no-renames",
      "--no-abbrev", "--ignore-submodules=none", base, tip, "--").split("\0");
    if (fields.pop() !== "" || !fields.length || fields.length > 256 || fields.length % 2) return false;
    const files = [];
    for (let i = 0; i < fields.length; i += 2) {
      const match = /^:(100644|100755|000000) (100644|100755|000000) [0-9a-f]{40} [0-9a-f]{40} ([AMD])$/.exec(fields[i]);
      const filename = fields[i + 1];
      report(filename);
      if (!match || !filename || /[\x00-\x1f\\]/.test(filename)) return false;
      if (filename === "scripts/refresh_install.py" || filename.startsWith("scripts/") &&
          filename.includes("merge_train")) return false;
      const status = { A: "added", D: "removed", M: "modified" }[match[3]];
      if (status === "removed" && classifyPath(filename) === "rust") return false;
      const file = { status, filename };
      if (classifyFiles([file]) === ALL_JOBS) return false;
      files.push(file);
    }
    if (files.some(file => classifyPath(file.filename) === "rust")) {
      for (const file of files) {
        report(file.filename);
        if (Date.now() >= deadline || needsMac([file], { base: { sha: base }, head: { sha: tip } }, read)) return false;
      }
    }
    report(null);
    return Date.now() < deadline;
  }
  try {
    if (ref === MAIN_REF) {
      return SHA.test(before) && git("rev-list", "--parents", "-1", head).trim() === head + " " + before &&
        covered(before, head);
    }
    const message = git("show", "-s", "--format=%B", head).trimEnd();
    const [title, blank, trailer, ...lines] = message.split("\n");
    // A Train-Mac: required paragraph here deliberately displaces Train-Base.
    const base = /^Train-Base: ([0-9a-f]{40})$/.exec(trailer)?.[1];
    if (title !== "Merge train batch" || blank !== "" || !base || (before && before !== base)) return false;
    const members = [], seen = new Set();
    let suspects = false;
    for (const line of lines) {
      const item = /^Train-(PR|Suspect): ([1-9][0-9]*) ([0-9a-f]{40})$/.exec(line);
      if (!item || seen.has(item[2])) return false;
      seen.add(item[2]);
      if (item[1] === "Suspect") suspects = true;
      else if (suspects) return false;
      else members.push(item[2]);
    }
    if (!members.length || members.length > 16) return false;
    let tip = head;
    for (let i = members.length - 1; i >= 0; i--) {
      const parent = git("show", "-s", "--format=%P", tip).trim();
      if (!SHA.test(parent) || (i === 0 && parent !== base)) return false;
      if (tip !== head && git("show", "-s", "--format=%B", tip).trimEnd() !== "Train squash of #" + members[i]) return false;
      if (!covered(parent, tip)) return false;
      tip = parent;
    }
    return members.length === 1 || covered(base, head);
  } catch {
    return false;
  }
}

// A portable Rust change can skip the Mac but still needs both Linux budgets.
// Accumulate across every member, including changes reverted by a later member.
function pushPolicy(ref, sha, base, cwd) {
  let file, rust = false;
  const skipMac = pushCanSkipMac(ref, sha, base, cwd, path => {
    file = path;
    if (path && classifyPath(path) === "rust") rust = true;
  });
  return { skipMac, skipBudgets: skipMac && !rust, file };
}

async function selectJobs({ eventName, ref, sha, push, cwd, pullRequest, repo, rest, paginate, read = gitReader() }) {
  const full = { ...ALL_JOBS, mac: "true" };
  if (eventName === "push" && push && push.after === sha && push.ref === ref && push.deleted === false &&
      (ref === BATCH_REF || (ref === MAIN_REF && push.forced === false && push.created === false))) {
    const policy = pushPolicy(ref, sha, ref === MAIN_REF ? push.before : null, cwd);
    if (policy.skipBudgets) return { ...full, mac: "false", skip_budgets: "true" };
    if (policy.skipMac) return { ...full, mac: "false" };
  }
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

module.exports = { classifyFiles, selectJobs, gitReader, UI_TESTED_SCRIPTS, pushCanSkipMac };

// The train pipes this file from its trusted main commit into Node in a no-checkout worktree.
if (module.id === "[stdin]" && process.argv[1] === "-") {
  const [, , ref, head, base, mode] = process.argv;
  const { skipMac, skipBudgets, file } = SHA.test(base) ? pushPolicy(ref, head, base, process.cwd()) : {};
  if (mode === "budgets" && skipBudgets) console.log("skip-budgets");
  else console.log(skipMac ? "skip-mac" : "run-mac " + JSON.stringify(file || "unproven inputs"));
}
