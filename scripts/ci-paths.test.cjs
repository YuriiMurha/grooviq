const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { selectJobs, gitReader } = require("./ci-paths.cjs");

// Read the manifest only in tests. The train runs the selector without a checkout.
const workspaceMembers = JSON.parse(execFileSync("python3", ["-I", "-c",
  'import json, tomllib; print(json.dumps(tomllib.load(open("Cargo.toml", "rb"))["workspace"]["members"]))',
], { cwd: require("node:path").dirname(__dirname), encoding: "utf8" }));

const all = { mac: "true", rust: "true", wasm: "true", e2e: "true" };
const uiOnly = { mac: "false", rust: "false", wasm: "false", e2e: "true" };
const rustOnly = { mac: "false", rust: "true", wasm: "true", e2e: "false" };
const inertOnly = { mac: "false", rust: "false", wasm: "false", e2e: "false" };
const file = (filename) => ({ filename, status: "modified" });

function request(files) {
  const pullRequest = { number: 1, changed_files: files.length, head: { sha: "head" }, base: { sha: "base" } };
  return {
    eventName: "pull_request", read: () => "portable",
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
  await check(rustOnly, "engine/tests/data/blip.mp3", "docs/images/banner.png");
  await check(inertOnly, "README.md", "docs/design.md", "LICENSE");
  await check(all, "engine/src/lib.rs", "app/ui/src/App.tsx");
});

test("portable edits in every workspace crate keep native coverage without browsers", async () => {
  for (const member of workspaceMembers) {
    const mac = String(member === "engine" || member === "dsp");
    await check({ ...rustOnly, mac }, `${member}/src/portable.rs`);
  }
  for (const path of ["offline/src/hits.rs", "sound-index/src/cache.rs", "tools/starter-sounds/src/main.rs"]) {
    await check(rustOnly, path);
  }
  await check({ ...rustOnly, mac: "true" }, "sound-index/src/unix.rs");
});

test("shared inputs, tooling and unknown paths retain all checks", async () => {
  for (const path of ["app/ui/e2e/mockTauri.ts", "app/ui/dist/index.html", "app/ui/src/api/generated/contract.ts",
    "tests/fixtures/session-replay.json",
    "app/ui/.npmrc", "app/ui/package.json", "app/ui/package-lock.json", "app/ui/index.html", "app/ui/vite.config.ts",
    "app/ui/vite.config.mts", "app/ui/vite-helpers.mjs", "app/ui/tsconfig.json", "app/ui/tsconfig.app.json",
    "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "rustfmt.toml", "clippy.toml", "Makefile",
    ".config/nextest.toml", ".cargo/config.toml", ".githooks/pre-commit", ".github/pull_request_template.md",
    "scripts/future.md", "package.json", "unknown/data"]) {
    await check(all, path);
  }
});

test("only modifications to the existing bundled root notices are inert", async () => {
  await check(rustOnly, "app/src-tauri/NOTICE");
  await check(all, "sub/NOTICE");
  await check(all, "notice");
  await check(uiOnly, "NOTICE", "app/ui/src/kit/icons.tsx");
  await check(all, "NOTICE", "app/ui/package.json");
  const font = "app/ui/src/theme/identity/fonts/licences/onest-OFL.txt";
  await check(all, font);
  for (const filename of ["NOTICE", "LICENSE", font]) {
    if (filename !== font) await check(inertOnly, filename);
    for (const status of ["added", "removed", "renamed", "copied", "changed"]) {
      const change = { filename, previous_filename: "docs/old.md", status };
      assert.deepEqual(await selectJobs(request([change])), all, filename + " " + status);
    }
    const moved = { filename: "docs/old.md", previous_filename: filename, status: "renamed" };
    assert.deepEqual(await selectJobs(request([moved])), all);
  }
});

test("both sides of a rename inform coverage", async () => {
  const renamed = (filename, previous_filename) => ({ filename, previous_filename, status: "renamed" });
  for (const entry of [
    renamed("app/ui/e2e/new.ts", "app/ui/e2e/mockTauri.ts"),
    renamed("docs/example.md", undefined),
  ]) {
    assert.deepEqual(await selectJobs(request([entry])), all);
  }
  for (const entry of [renamed("app/ui/example.ts", "dsp/src/example.rs"),
    renamed("dsp/src/example.rs", "app/ui/example.ts")]) {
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
  await check(inertOnly, "scripts/grid-budget.mjs");
  await check(inertOnly, script, "scripts/merge_train.py", "docs/note.md");
  await check(uiOnly, script, "app/ui/src/App.tsx");
  await check(rustOnly, script, "engine/tests/portable.rs");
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

test("portable callback sources and their real-time tests always require Mac Rust", async () => {
  for (const path of ["engine/src/nested/mod.rs", "dsp/src/fx.rs", "engine/tests/no_alloc.rs", "engine/tests/realtime/rt.rs"]) {
    await check({ ...rustOnly, mac: "true" }, path);
    const moved = { filename: "engine/tests/portable.rs", status: "renamed", previous_filename: path };
    assert.deepEqual(await selectJobs(request([moved])), { ...rustOnly, mac: "true" }, path);
  }
  await check(rustOnly, "engine/tests/no_alloc_helper.rs", "engine/tests/realtime_other/test.rs");
});

test("mixed PRs scan portable Rust and skip only the UI side of each change", async () => {
  const native = "engine/tests/portable.rs", ui = "app/ui/bench/playlist.bench.ts";
  const read = (_, path) => path === native ? "portable" : "// macOS shortcuts";
  assert.deepEqual(await selectJobs({ ...request([file(native), file("docs/macos-notes.md")]), read }),
    { ...rustOnly, mac: "true" });
  for (const status of ["modified", "added", "removed", "renamed"]) {
    const change = { filename: ui, status, previous_filename: "app/ui/src/darwin.ts" };
    const args = request([change, file(native)]);
    assert.deepEqual(await selectJobs({ ...args, read }), { ...all, mac: "false" }, status);
    assert.deepEqual(await selectJobs({ ...args, read: (_, path) => path === native ? "cfg(unix)" : "" }), all);
  }
  for (const shared of ["app/ui/package.json", "app/ui/e2e/mockTauri.ts"]) await check(all, native, shared);
  for (const [filename, previous_filename] of [[ui, native], [native, ui]]) {
    const args = request([{ filename, previous_filename, status: "renamed" }]);
    const seen = [];
    args.read = (sha, path) => { seen.push([sha, path]); return read(sha, path); };
    assert.deepEqual(await selectJobs(args), { ...all, mac: "false" });
    assert.deepEqual(seen, [[filename === native ? "head" : "base", native]]);
  }
});

test("Mac checks inspect complete old and new files independently of Windows selection", async () => {
  const change = file("engine/tests/portable.rs");
  assert.deepEqual(await selectJobs({ ...request([change]), read: () => "times.windows(2) // Unix seconds" }), rustOnly);
  for (const source of ["// 1 ms windows", "/// Onset windows.", "let windows = frames.windows(2);",
    "cfg(" + "x".repeat(256) + "]"]) {
    assert.deepEqual(await selectJobs({ ...request([change]), read: () => source }), rustOnly, source);
  }
  const comparison = request([file("scripts/refresh_agent.py")]);
  comparison.read = () => "determinism (macOS vs Windows)";
  assert.deepEqual(await selectJobs(comparison), inertOnly);
  for (const marker of [
    'use wide::f32x4;', 'use wide::CmpEq;', 'f32x4', 'f64x2', 'u32x4', 'i16x8', 'u8x16', 'core::arch', 'std::arch',
    'target_os = "linux"', 'target_vendor = "unknown"', 'target_family = "wasm"', 'target_arch = "arm"',
    'target_feature = "neon"', 'target_env = "msvc"', 'aarch64', '::unix', '::windows',
    'cfg(' + ' '.repeat(251) + 'unix)]', 'cfg(' + 'x'.repeat(257) + ']',
    'cfg('.repeat(80), 'cfg(' + ' '.repeat(300) + 'unix)',
    'cfg!(windows)', '#[cfg_attr(windows, allow(unused))]', '#[cfg(all(test, windows))]',
    'macos', 'darwin', 'apple', 'core_audio', '#[cfg(target_os = "macos")]', '#[cfg( unix )]', '#[cfg(not(windows))]',
    '#[cfg(any(feature = "x", not(\n windows )))]', 'use objc2_foundation::NSString;',
    'use coreaudio_sys::*;', 'use std::os::unix::fs;', '#[cfg(target_vendor="apple")]',
    '#[cfg(target_arch="aarch64")]', 'cfg!(not(target_os = "windows"))']) {
    for (const revision of ["head", "base"]) {
      const args = request([{ ...change, patch: "only this portable line" }]);
      args.read = sha => sha === revision ? "portable\n".repeat(400) + marker : "";
      assert.deepEqual(await selectJobs(args), { ...rustOnly, mac: "true" }, marker);
    }
  }
  for (const [status, previous_filename, expected] of [
    ["added", undefined, ["head/new.rs"]],
    ["removed", undefined, ["base/new.rs"]],
    ["renamed", "engine/old.rs", ["head/new.rs", "base/old.rs"]],
  ]) {
    const seen = [];
    const args = request([{ filename: "engine/new.rs", status, previous_filename }]);
    args.read = (sha, path) => { seen.push(sha + "/" + path.split("/").at(-1)); return sha === "base" ? "cfg(unix)" : ""; };
    assert.deepEqual(await selectJobs(args), { ...rustOnly, mac: String(status !== "added") });
    assert.deepEqual(seen, expected);
  }
});

test("Mac build inputs, unreadable content and ambiguous changes keep Mac coverage", async () => {
  for (const name of ["dsp/Cargo.toml", "engine/Cargo.lock", "app/src-tauri/build.rs",
    "project/.cargo/config.toml", "tools/qa-fixture/rust-toolchain.toml", "engine/rust-toolchain",
    "engine/src/output/macos.rs", "engine/src/darwin.rs", "engine/unix/mod.rs", "engine/apple_thing.rs",
    "engine/src/DARWIN.rs", "app/src-tauri/INFO.PLIST",
    "app/src-tauri/tauri.conf.json", "app/src-tauri/tauri.macos.conf.json", "app/src-tauri/tauri.windows.conf.json",
    "app/src-tauri/Tauri.toml", "app/src-tauri/tauri.conf.json5", "app/src-tauri/Info.plist",
    "app/src-tauri/app.entitlements", "app/src-tauri/icons/icon.icns", "app/src-tauri/src/bridge.m",
    "app/src-tauri/src/bridge.mm", "app/src-tauri/src/bridge.swift", "engine/src/rt_workers/workgroup.rs",
    "engine/src/rt_workers/native_workgroup.rs",
    "app/src-tauri/src/qa_driver/frame_stepper.js", "app/src-tauri/src/qa_driver/roll.rs"]) {
    await check({ ...rustOnly, mac: "true" }, name);
  }
  for (const name of [".github/workflows/ci.yml", ".github/workflows/ci-mac-full.yml",
    "scripts/ci-paths.test.cjs", "scripts/ci-mac-guard.cjs", "scripts/ci-mac-rust-shadow.cjs"]) await check(all, name);
  for (const read of [() => { throw Error("missing blob"); }, () => null, () => Buffer.from("data"), () => "binary\0file"]) {
    assert.deepEqual(await selectJobs({ ...request([file("engine/lib.rs")]), read }), { ...rustOnly, mac: "true" });
  }
  for (const status of ["copied", "changed", "unchanged"]) {
    assert.equal((await selectJobs(request([{ ...file("engine/lib.rs"), status }]))).mac, "true");
  }
});

const { browserPlan, verifyBrowserSource } = require("./ci-browser-source.cjs");
function browserFixture() {
  const sha = "a".repeat(40), tree = "b".repeat(40), batch = "c".repeat(40);
  const repository = { id: 1459356589 };
  const context = { eventName: "push", ref: "refs/heads/main", sha, repo: { owner: "o", repo: "r" },
    payload: { repository, after: sha, ref: "refs/heads/main", head_commit: { id: sha, tree_id: tree },
      forced: false, deleted: false, created: false } };
  const ref = { ref: context.ref, object: { type: "commit", sha } };
  const result = { status: "completed", conclusion: "success" };
  const run = { ...result, id: 123, run_attempt: 2, workflow_id: 419584594, path: ".github/workflows/ci.yml",
    event: "push", head_branch: "merge-train/batch", repository, head_repository: repository,
    head_sha: batch, head_commit: { id: batch, tree_id: tree } };
  const job = { ...result, name: "e2e", head_sha: batch, run_id: 123, run_attempt: 2, runner_id: 7,
    steps: [{ ...result, name: "Require both complete successful browser projects" }] };
  const page = { total_count: 1, jobs: [job] };
  const rest = {
    git: { getRef: async () => ({ data: ref }) },
    actions: {
      listWorkflowRuns: async args => {
        assert.deepEqual(args, { ...context.repo, workflow_id: "ci.yml", branch: "merge-train/batch",
          event: "push", status: "success", per_page: 10 });
        return { data: { total_count: 1, workflow_runs: [run] } };
      },
      getWorkflowRun: async () => ({ data: run }),
      listJobsForWorkflowRun: async () => ({ data: page }),
    },
  };
  return { context, ref, run, job, page, rest };
}

test("only main tip can reuse a matching successful batch and a real aggregate", async () => {
  const { context, rest } = browserFixture();
  assert.deepEqual(await browserPlan(context, rest), { browser_run: "123" });
  assert.match(await verifyBrowserSource(context, rest, "123"), /Browser results reused from run 123/);
  let calls = 0;
  rest.git.getRef = () => { calls++; throw Error("API unavailable"); };
  for (const fields of [{ eventName: "pull_request" }, { ref: "refs/heads/merge-train/batch" }]) {
    const other = { ...context, ...fields, payload: { ...context.payload, ref: fields.ref ?? context.ref } };
    assert.deepEqual(await browserPlan(other, rest), {});
    await assert.rejects(verifyBrowserSource(other, rest, "123"));
  }
  assert.equal(calls, 0);
  assert.deepEqual(await browserPlan(context, rest), {});
});

function mainRunFor(ref) {
  return { id: 456, path: ".github/workflows/ci.yml", event: "push", head_branch: "main",
    repository: { id: 1459356589 }, head_repository: { id: 1459356589 },
    head_sha: ref.object.sha, status: "queued", conclusion: null };
}

test("a descendant needs a live run of the same workflow at the exact newer SHA", async () => {
  const { context, ref, rest } = browserFixture();
  ref.object.sha = "d".repeat(40);
  rest.repos = { compareCommitsWithBasehead: async () => ({ data: { status: "ahead", ahead_by: 1, behind_by: 0,
    base_commit: { sha: context.sha }, merge_base_commit: { sha: context.sha } } }) };
  const run = mainRunFor(ref);
  let request;
  const data = { total_count: 1, workflow_runs: [run] };
  rest.actions.listWorkflowRuns = async args => { request = args; return { data }; };
  for (const status of ["queued", "requested", "waiting", "pending", "in_progress"]) {
    run.status = status;
    assert.deepEqual(await browserPlan(context, rest, "1"), { superseded: ref.object.sha });
    assert.deepEqual(request, { ...context.repo, workflow_id: "ci.yml", branch: "main", event: "push",
      head_sha: ref.object.sha, per_page: 2 });
  }
  for (const change of [{ status: "completed" }, { status: "cancelled" }, { conclusion: "cancelled" },
    { status: "completed", conclusion: "success" }, { status: "completed", conclusion: "cancelled" },
    { id: 0 }, { path: ".github/workflows/perf.yml" }, { event: "pull_request" }, { head_branch: "other" },
    { repository: { id: 1 } }, { head_repository: { id: 1 } }, { head_sha: context.sha }]) {
    data.workflow_runs = [{ ...run, ...change }];
    assert.deepEqual(await browserPlan(context, rest, "1"), {}, JSON.stringify(change));
  }
  for (const page of [{ total_count: 0, workflow_runs: [] }, { total_count: 2, workflow_runs: [run] },
    { total_count: 1, workflow_runs: [run, run] }, {}]) {
    rest.actions.listWorkflowRuns = async () => ({ data: page });
    assert.deepEqual(await browserPlan(context, rest, "1"), {});
  }
  rest.actions.listWorkflowRuns = async () => { throw Error("offline"); };
  assert.deepEqual(await browserPlan(context, rest, "1"), {});
});

test("only a main ref proven ahead of this push can omit the aggregate", async () => {
  const { context, ref, rest } = browserFixture();
  let calls = 0;
  const ahead = { status: "ahead", ahead_by: 2, behind_by: 0,
    base_commit: { sha: context.sha }, merge_base_commit: { sha: context.sha } };
  rest.repos = { compareCommitsWithBasehead: async args => {
    calls++;
    assert.equal(args.basehead, context.sha + "..." + ref.object.sha);
    return { data: ahead };
  } };
  assert.deepEqual(await browserPlan(context, rest), { browser_run: "123" });
  assert.equal(calls, 0);
  ref.object.sha = "d".repeat(40);
  rest.actions.listWorkflowRuns = async () => ({ data: { total_count: 1, workflow_runs: [mainRunFor(ref)] } });
  assert.deepEqual(await browserPlan(context, rest, "1"), { superseded: ref.object.sha });
  for (const attempt of [undefined, "2", "0", "01"]) assert.deepEqual(await browserPlan(context, rest, attempt), {});
  for (const field of ["forced", "deleted", "created"]) {
    context.payload[field] = true;
    assert.deepEqual(await browserPlan(context, rest, "1"), {});
    context.payload[field] = false;
  }
  assert.equal(calls, 1);
  for (const change of [{ status: "behind" }, { status: "identical" }, { status: "diverged" }, { status: undefined },
    { ahead_by: 0 }, { behind_by: 1 }, { base_commit: { sha: ref.object.sha } }, { merge_base_commit: null }]) {
    rest.repos.compareCommitsWithBasehead = async () => ({ data: { ...ahead, ...change } });
    assert.deepEqual(await browserPlan(context, rest, "1"), {}, JSON.stringify(change));
  }
  rest.repos.compareCommitsWithBasehead = async () => { throw Error("offline"); };
  assert.deepEqual(await browserPlan(context, rest, "1"), {});
});

test("incomplete main push and ref metadata never justify a browser skip", async () => {
  for (const change of [
    f => { delete f.ref.object.sha; },
    f => { f.ref.object.type = "tag"; },
    f => { f.ref.ref = "refs/heads/another"; },
    f => { f.context.eventName = "pull_request"; },
    f => { f.context.ref = f.context.payload.ref = f.ref.ref = "refs/heads/merge-train/batch"; },
    f => { f.context.payload.repository.id = 1; },
    f => { f.context.payload.ref = "refs/heads/another"; },
    f => { f.context.payload.after = f.ref.object.sha; },
    f => { f.context.payload.head_commit.id = "b".repeat(40); },
    f => { f.context.payload.head_commit.tree_id = "invalid"; },
  ]) {
    const f = browserFixture();
    f.ref.object.sha = "d".repeat(40);
    f.rest.repos = { compareCommitsWithBasehead: async () => ({ data: { status: "ahead", ahead_by: 1, behind_by: 0,
      base_commit: { sha: f.context.sha }, merge_base_commit: { sha: f.context.sha } } }) };
    f.rest.actions.listWorkflowRuns = async () => ({ data: { total_count: 1, workflow_runs: [mainRunFor(f.ref)] } });
    change(f);
    assert.deepEqual(await browserPlan(f.context, f.rest, "1"), {});
  }
});

test("ineligible sources run full during selection and fail after the shards were omitted", async () => {
  for (const patch of [
    { head_commit: { id: "c".repeat(40), tree_id: "d".repeat(40) } }, { conclusion: "failure" },
    { conclusion: "cancelled" }, { event: "pull_request" }, { head_branch: "main" },
    { run_attempt: undefined }, { path: ".github/workflows/perf.yml" }, { workflow_id: 1 },
    { repository: { id: 1 } }, { head_repository: { id: 1 } },
  ]) {
    const { context, run, rest } = browserFixture();
    Object.assign(run, patch);
    assert.deepEqual(await browserPlan(context, rest), {});
    await assert.rejects(verifyBrowserSource(context, rest, "123"));
  }
  const { context, job, page, rest } = browserFixture();
  rest.actions.listWorkflowRuns = () => { throw Error("API unavailable"); };
  assert.deepEqual(await browserPlan(context, rest), {});
  for (const conclusion of ["skipped", "failure", "cancelled"]) {
    job.conclusion = conclusion;
    await assert.rejects(verifyBrowserSource(context, rest, "123"));
  }
  job.conclusion = "success";
  page.total_count++;
  await assert.rejects(verifyBrowserSource(context, rest, "123"));
  page.jobs.push(job);
  await assert.rejects(verifyBrowserSource(context, rest, "123"));
});

test("a missing or ambiguous batch never suppresses a shard", async () => {
  const { context, rest, run } = browserFixture();
  for (const data of [
    {}, { total_count: 0, workflow_runs: [] }, { total_count: 2, workflow_runs: [run] },
    { total_count: 2, workflow_runs: [run, { ...run, id: run.id + 1 }] },
  ]) {
    rest.actions.listWorkflowRuns = async () => ({ data });
    assert.deepEqual(await browserPlan(context, rest), {});
  }
  for (const field of ["after", "ref", "head_commit", "repository"]) {
    const f = browserFixture();
    delete f.context.payload[field];
    assert.deepEqual(await browserPlan(f.context, f.rest), {});
    await assert.rejects(verifyBrowserSource(f.context, f.rest, "123"));
  }
});

test("late identity, attempt, runner, aggregate step and API failures cannot produce a green summary", async () => {
  for (const change of [
    f => { f.run.id++; }, f => { f.job.run_attempt--; }, f => { f.job.run_id++; },
    f => { f.job.head_sha = f.context.sha; }, f => { f.job.runner_id = 0; },
    f => { f.job.steps = []; }, f => { f.job.steps[0].conclusion = "skipped"; },
    f => { f.rest.actions.getWorkflowRun = async () => { throw Error("offline"); }; },
    f => { f.rest.actions.listJobsForWorkflowRun = async () => { throw Error("offline"); }; },
  ]) {
    const f = browserFixture();
    const { browser_run } = await browserPlan(f.context, f.rest);
    assert.equal(browser_run, "123");
    change(f);
    await assert.rejects(verifyBrowserSource(f.context, f.rest, browser_run));
  }
});

test("Git reads the pinned blob and rejects missing, linked and non-UTF8 inputs", t => {
  const { mkdtempSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const dir = mkdtempSync(join(tmpdir(), "selector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(dir, "a file.rs"), "cfg(unix)");
  writeFileSync(join(dir, "bytes"), Buffer.from([255]));
  symlinkSync("a file.rs", join(dir, "link"));
  writeFileSync(join(dir, "large"), Buffer.alloc(1024 * 1024 + 1, 97));
  writeFileSync(join(dir, "limit"), Buffer.alloc(1024 * 1024, 97));
  git("add", "a file.rs", "bytes", "link", "large", "limit");
  git("-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-qm", "fixture");
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "a file.rs"), "portable");
  git("replace", git("rev-parse", "HEAD:a file.rs"), git("hash-object", "-w", "a file.rs"));
  const read = gitReader(dir);
  assert.equal(read(head, "a file.rs"), "cfg(unix)");
  assert.throws(() => read(head, "large"));
  const budget = gitReader(dir);
  for (let i = 0; i < 8; i++) assert.equal(budget(head, "limit").length, 1024 * 1024);
  assert.throws(() => budget(head, "a file.rs"));
  for (const path of ["missing", "link", "bytes", "../a file.rs"]) assert.throws(() => read(head, path));
  assert.throws(() => read("HEAD", "a file.rs"));
});

test("UI and docs never need a native content read, but uncertain Rust inputs run on Mac", async t => {
  let reads = 0;
  const read = () => { reads++; throw Error("binary image"); };
  for (const [filename, expected] of [["docs/plot.png", inertOnly], ["app/ui/public/icon.png", uiOnly]]) {
    assert.deepEqual(await selectJobs({ ...request([file(filename)]), read }), expected);
  }
  assert.equal(reads, 0);
  const files = Array.from({ length: 129 }, (_, i) => file(`engine/tests/a${i}.rs`));
  assert.equal((await selectJobs(request(files.slice(0, 128)))).mac, "false");
  assert.equal((await selectJobs(request(files))).mac, "true");
  let time = 0;
  t.mock.method(Date, "now", () => time);
  const slow = request([file("engine/tests/portable.rs")]);
  slow.read = () => { time += 16000; return "portable"; };
  assert.equal((await selectJobs(slow)).mac, "true");
});

// A child need not mention the platform gate on its parent. Check the literal
// module, path and embedded-source forms used in this workspace.
test("Mac-gated modules and embedded files select Mac when edited on their own", async () => {
  const { globSync, readFileSync, existsSync, readdirSync } = require("node:fs");
  const { dirname, join, posix, relative } = require("node:path");
  const root = dirname(__dirname);
  const gated = new Set();
  function addModule(path) {
    gated.add(path);
    // Both pool.rs and pool/mod.rs can declare children in pool/.
    const children = join(root, path.replace(/(?:\/mod)?\.rs$/, ""));
    if (!existsSync(children)) return;
    for (const entry of readdirSync(children, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) gated.add(relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
    }
  }
  for (const file of globSync(workspaceMembers.map(dir => `${dir}/**/*.rs`), { cwd: root })) {
    const source = readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
    const path = file.replaceAll("\\", "/");
    const dir = posix.dirname(path);
    for (const match of source.matchAll(/^([ \t]*)((?:#\[[^\]]+\]\s*)+)([^;{]+[;{])/gm)) {
      const [, indent, attrs, declaration] = match;
      // Include architecture and vendor gates even when they never name the OS.
      // The instruction benches also have Linux-only workload modules.
      const gates = attrs.replace(/#\[cfg\(\s*target_os\s*=\s*"linux"\s*\)\]/g, "");
      if (!/cfg\s*\([^\]]*\b(?:macos|unix|windows|apple|aarch64|target_\w+)\b/.test(gates)) continue;
      const module = declaration.match(/\bmod\s+(\w+)\s*;/)?.[1];
      const explicit = attrs.match(/\bpath\s*=\s*"([^"]+)"/)?.[1];
      if (explicit) addModule(posix.join(dir, explicit));
      else if (module) {
        const parent = /\/(mod|lib|main)\.rs$/.test(path) ? dir : path.slice(0, -3);
        const child = posix.join(parent, module);
        addModule(existsSync(join(root, child + ".rs")) ? child + ".rs" : child + "/mod.rs");
      }
      const end = declaration.endsWith("{") ? source.indexOf("\n" + indent + "}", match.index) : match.index + match[0].length;
      for (const [, asset] of source.slice(match.index, end).matchAll(/include_str!\s*\(\s*"([^"]+)"/g)) {
        gated.add(posix.join(dir, asset));
      }
    }
  }
  assert.ok(gated.has("engine/src/rt_workers/workgroup.rs"));
  assert.ok(gated.has("app/src-tauri/src/qa_driver/frame_stepper.js"));
  for (const path of gated) {
    const text = readFileSync(join(root, path), "utf8");
    assert.equal((await selectJobs({ ...request([file(path)]), read: () => text })).mac, "true", path);
  }
});

test("push selection uses the exact Git chain, not the previous batch ref or a partial net diff", async t => {
  const { execFileSync } = require("node:child_process");
  const { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { dirname, join } = require("node:path");
  const cwd = mkdtempSync(join(tmpdir(), "push-selector-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.invalid",
    ...args], { cwd, encoding: "utf8", timeout: 5000 }).trim();
  git("init", "-q");
  const write = (name, value) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), value);
    git("add", name);
  };
  const commit = (parent, message) => git("commit-tree", git("write-tree"), ...(parent ? ["-p", parent] : []), "-m", message);
  const native = "engine/tests/portable.rs", ui = "app/ui/src/App.tsx";
  write("NOTICE", "original credits");
  write("LICENSE", "original licence");
  const font = "app/ui/src/theme/identity/fonts/licences/onest-OFL.txt";
  write(font, "font licence");
  write(native, "portable");
  write(ui, "base");
  for (const name of ["merge_train", "merge_train_agent", "refresh_install"]) write(`scripts/${name}.py`, "base");
  const base = commit(null, "base");
  const batch = "refs/heads/merge-train/batch", main = "refs/heads/main";
  const message = (numbers, start = base) => ["Merge train batch", "", "Train-Base: " + start,
    ...numbers.map(n => "Train-PR: " + n + " " + "a".repeat(40))].join("\n");
  const select = (sha, ref = batch, override = {}) => selectJobs({
    eventName: "push", cwd, ref, sha, push: { ref, after: sha, before: ref === main ? base : "b".repeat(40),
      forced: ref === batch, created: false, deleted: false, ...override },
  });
  const skip = { ...all, mac: "false", skip_budgets: "true" };
  for (const path of ["engine/src/lib.rs", "dsp/src/fx.rs", "engine/tests/no_alloc.rs", "engine/tests/realtime/rt.rs"]) {
    write(path, "portable");
    const audio = commit(base, message([1]));
    for (const ref of [batch, main]) assert.deepEqual(await select(audio, ref), all, path);
    git("read-tree", base);
  }
  for (const path of ["NOTICE", "LICENSE", font]) {
    write(path, "updated credits");
    const credits = commit(base, message([1]));
    git("update-index", "--force-remove", path);
    const missing = commit(base, message([1]));
    for (const ref of [batch, main]) {
      assert.deepEqual(await select(credits, ref), path === font ? all : skip, path);
      assert.deepEqual(await select(missing, ref), all, path);
    }
    git("read-tree", base);
  }
  write(ui, "// macOS shortcuts");
  const one = commit(base, message([1]));
  assert.deepEqual(await select(one), skip);
  const forced = message([1]).replace("Train-Base:", "Train-Mac: required\n\nTrain-Base:");
  assert.deepEqual(await select(commit(base, forced)), all);
  const suspect = "\nTrain-Suspect: 3 " + "c".repeat(40);
  assert.deepEqual(await select(commit(base, message([1]) + suspect)), skip);
  assert.deepEqual(await select(one, main), skip);
  for (const patch of [{ before: one }, { created: true }, { forced: true }, { deleted: true },
    { after: base }, { ref: batch }]) assert.deepEqual(await select(one, main, patch), all);
  assert.deepEqual(await select(one, "refs/heads/topic"), all);
  for (const bad of [message([1, 2]), message([1], one), message([1]) + "\nextra", "missing trailers"]) {
    assert.deepEqual(await select(commit(base, bad)), all);
  }
  assert.deepEqual(await select("c".repeat(40)), all);
  const first = commit(base, "Train squash of #1");
  write(native, "portable change");
  const skipMacOnly = { ...all, mac: "false" };
  assert.deepEqual(await select(commit(first, message([1, 2]))), skipMacOnly);
  assert.deepEqual(await select(commit(base, "mixed squash"), main), skipMacOnly);
  for (const shared of ["app/ui/package.json", "app/ui/e2e/mockTauri.ts"]) {
    write(shared, "shared");
    assert.deepEqual(await select(commit(first, message([1, 2]))), all, shared);
    assert.deepEqual(await select(commit(base, "shared input"), main), all, shared);
    git("update-index", "--force-remove", shared);
  }
  const portable = commit(base, "Train squash of #1");
  write(native, "portable");
  write(ui, "second");
  assert.deepEqual(await select(commit(portable, message([1, 2]))), skipMacOnly);
  write(native, "portable change");
  const reordered = message([1, 2]).replace("\nTrain-PR: 2", suspect + "\nTrain-PR: 2");
  assert.deepEqual(await select(commit(first, reordered)), all);
  assert.deepEqual(await select(commit(first, message([1, 1]))), all);
  assert.deepEqual(await select(commit(first, message([2, 1]))), all);
  write(native, "cfg(unix)");
  assert.deepEqual(await select(commit(base, "gated squash"), main), all);
  const sensitive = commit(base, "Train squash of #1");
  assert.deepEqual(await select(commit(first, message([1, 2]))), all);
  write(native, "portable");
  assert.deepEqual(await select(commit(sensitive, message([1, 2]))), all);
  git("mv", native, "app/ui/moved.rs");
  assert.deepEqual(await select(commit(base, message([1]))), all);
  for (const path of ["scripts/merge_train.py", "scripts/merge_train_agent.py", "scripts/refresh_install.py",
    "scripts/ci-paths.cjs", ".github/workflows/ci.yml", "app/ui/.npmrc", "app/ui/a\nb", "unknown"]) {
    git("read-tree", base);
    write(path, "changed");
    assert.deepEqual(await select(commit(base, message([1]))), all, path);
  }
  git("read-tree", base);
  git("update-index", "--add", "--cacheinfo", "160000", base, "app/ui/submodule");
  assert.deepEqual(await select(commit(base, message([1]))), all);
  git("read-tree", base);
  symlinkSync("App.tsx", join(cwd, "app/ui/src/link"));
  git("add", "app/ui/src/link");
  assert.deepEqual(await select(commit(base, message([1]))), all);

  git("read-tree", base);
  const names = Array.from({ length: 129 }, (_, i) => "app/ui/file" + i);
  for (const name of names) writeFileSync(join(cwd, name), "data");
  git("add", ...names.slice(0, 128));
  assert.deepEqual(await select(commit(base, message([1]))), skip);
  git("add", names[128]);
  assert.deepEqual(await select(commit(base, message([1]))), all);

  git("read-tree", base);
  const members = [];
  let previous = base;
  for (let n = 1; n <= 17; n++) {
    write(ui, String(n));
    members.push(n);
    if (n >= 16) assert.deepEqual(await select(commit(previous, message(members))), n === 16 ? skip : all);
    previous = commit(previous, "Train squash of #" + n);
  }
});
