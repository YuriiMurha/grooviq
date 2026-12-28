const { test } = require("node:test");
const assert = require("node:assert/strict");
const { selectJobs } = require("./ci-paths.cjs");

const all = { rust: "true", wasm: "true", e2e: "true" };
const uiOnly = { rust: "false", wasm: "false", e2e: "true" };
const rustOnly = { rust: "true", wasm: "true", e2e: "false" };
const inertOnly = { rust: "false", wasm: "false", e2e: "false" };
const file = (filename) => ({ filename, status: "modified" });

function request(files) {
  const pullRequest = { number: 1, changed_files: files.length, head: { sha: "head" }, base: { sha: "base" } };
  return {
    eventName: "pull_request",
    pullRequest,
    repo: { owner: "o", repo: "r" },
    rest: { pulls: { listFiles: Symbol("listFiles"), get: async () => ({ data: pullRequest }) } },
    paginate: async () => files,
  };
}

const check = async (expected, ...paths) =>
  assert.deepEqual(await selectJobs(request(paths.map(file))), expected, paths.join(", "));

test("UI, Rust, and inert paths skip only unrelated checks", async () => {
  await check(uiOnly, "app/ui/src/App.tsx", "app/ui/public/icon.svg", "README.md");
  for (const path of ["dsp/src/lib.rs", "engine/tests/data/blip.mp3", "project/src/lib.rs",
    "tests/golden/src/lib.rs", "app/src-tauri/tauri.conf.json", "tools/qa-fixture/src/main.rs"]) {
    await check(rustOnly, path, "docs/images/banner.png");
  }
  await check(inertOnly, "README.md", "docs/design.md", "LICENSE");
  await check(all, "engine/src/lib.rs", "app/ui/src/App.tsx");
});

test("shared inputs, tooling and unknown paths retain all checks", async () => {
  for (const path of ["app/ui/e2e/mockTauri.ts", "app/ui/dist/index.html", "app/ui/src/api/generated/contract.ts",
    "tests/fixtures/session-replay.json",
    "app/ui/package.json", "app/ui/package-lock.json", "app/ui/index.html", "app/ui/vite.config.ts",
    "app/ui/vite.config.mts", "app/ui/vite-helpers.mjs", "app/ui/tsconfig.json", "app/ui/tsconfig.app.json",
    "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "rustfmt.toml", "clippy.toml", "Makefile",
    ".config/nextest.toml", ".cargo/config.toml", ".githooks/pre-commit", ".github/pull_request_template.md",
    "scripts/future.md", "package.json", "unknown/data"]) {
    await check(all, path);
  }
});

test("both sides of a rename inform coverage", async () => {
  const renamed = (filename, previous_filename) => ({ filename, previous_filename, status: "renamed" });
  for (const entry of [
    renamed("app/ui/example.ts", "dsp/src/example.rs"),
    renamed("dsp/src/example.rs", "app/ui/example.ts"),
    renamed("app/ui/e2e/new.ts", "app/ui/e2e/mockTauri.ts"),
    renamed("docs/example.md", undefined),
  ]) {
    assert.deepEqual(await selectJobs(request([entry])), all);
  }
  assert.deepEqual(await selectJobs(request([renamed("docs/new.md", "docs/old.md")])), inertOnly);
});

test("empty, capped, duplicated and partial file lists fail open", async () => {
  for (const count of [0, 2999, 3000, 3001]) {
    const files = Array.from({ length: count }, (_, i) => file(`app/ui/${i}.ts`));
    assert.deepEqual(await selectJobs(request(files)), count === 2999 ? uiOnly : all, String(count));
  }
  assert.deepEqual(await selectJobs(request([file("docs/a.md"), file("docs/a.md")])), all);
  const partial = request([file("docs/a.md")]);
  partial.pullRequest = { ...partial.pullRequest, changed_files: 2 };
  assert.deepEqual(await selectJobs(partial), all);
});

test("the current PR must match both event SHAs and the file count", async () => {
  for (const changed of [{ head: { sha: "new" } }, { base: { sha: "new" } }, { changed_files: 2 }]) {
    const args = request([file("docs/a.md")]);
    args.rest.pulls.get = async () => ({ data: { ...args.pullRequest, ...changed } });
    assert.deepEqual(await selectJobs(args), all);
  }
  for (const ref of ["head", "base"]) {
    const missing = request([file("docs/a.md")]);
    delete missing.pullRequest[ref].sha;
    assert.deepEqual(await selectJobs(missing), all, `missing ${ref} SHA in both payloads`);
  }
});

test("non-PR events, API exceptions and malformed responses run everything", async () => {
  assert.deepEqual(await selectJobs({ ...request([file("docs/a.md")]), eventName: "push" }), all);
  for (const eventName of ["push", "workflow_dispatch", "merge_group"]) {
    assert.deepEqual(await selectJobs({ eventName }), all);
  }
  for (const files of [null, [null], [{ status: "modified" }], [{ filename: "docs/a.md" }]]) {
    const args = request([file("docs/a.md")]);
    args.paginate = async () => files;
    assert.deepEqual(await selectJobs(args), all);
  }
  for (const api of ["list", "get"]) {
    const args = request([file("docs/a.md")]);
    const denied = async () => { throw new Error("API denied"); };
    if (api === "list") args.paginate = denied;
    else args.rest.pulls.get = denied;
    assert.deepEqual(await selectJobs(args), all);
  }
});

test("only edits to named UI-tested tools skip native PR jobs", async () => {
  const script = "scripts/test_qa_roll_check.py";
  await check(inertOnly, script, "scripts/merge_train.py", "docs/note.md");
  await check(uiOnly, script, "app/ui/src/App.tsx");
  await check(rustOnly, script, "engine/src/lib.rs");
  for (const other of ["scripts/test_qa_roll_future.py", "scripts/sub/merge_train.py", "scripts/merge_train.py.bak",
    "scripts/verify_nextest_replays.py", "scripts/ci-paths.cjs", "scripts/ci-mac-guard.cjs",
    "scripts/export-budget.mjs", "scripts/is-main.mjs", "scripts/e2e-browser-results.mjs", "Makefile", ".github/workflows/ci.yml"]) {
    await check(all, script, other);
  }
  for (const status of ["added", "removed", "renamed", "copied"]) {
    const entry = { filename: script, status, previous_filename: "scripts/qa-roll-check.py" };
    assert.deepEqual(await selectJobs(request([entry])), all, status);
  }
  const moved = { filename: "docs/old.md", status: "renamed", previous_filename: script };
  assert.deepEqual(await selectJobs(request([moved])), all);
  assert.deepEqual(await selectJobs({ ...request([file(script)]), eventName: "push" }), all);
});
