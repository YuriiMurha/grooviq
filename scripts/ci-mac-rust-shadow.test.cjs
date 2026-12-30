const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { runInNewContext } = require("node:vm");
const { WINDOWS, decideWindowsRustShadow, decideMacRustShadow, formatShadowReport, limitEvidenceReads, REQUIRED_STEPS } =
  require("./ci-mac-rust-shadow.cjs");

const repo = 1459356589;
const base = "1".repeat(40);
const first = "2".repeat(40);
const main = "3".repeat(40);
const syntheticFirst = "4".repeat(40);
const batch = "5".repeat(40);
const firstTree = "6".repeat(40);
const tree = "7".repeat(40);
const approvedFirst = "8".repeat(40);
const approvedLast = "9".repeat(40);
const otherTree = "a".repeat(40);
const at = (time) => `2026-12-02T${time}Z`;

function fixture() {
  const identity = {
    workflow_id: 419584594, path: ".github/workflows/ci.yml", event: "push",
    repository: { id: repo }, head_repository: { id: repo }, actor: { id: 501 },
    status: "completed", conclusion: "success",
  };
  const mainRun = {
    ...identity, id: 11, check_suite_id: 21, head_branch: "main", head_sha: main,
    run_attempt: 1, created_at: at("12:31:03"), status: "in_progress", conclusion: null,
  };
  const run = {
    ...identity, id: 12, check_suite_id: 22, head_branch: "merge-train/batch", head_sha: batch,
    run_attempt: 1, created_at: at("12:00:00"), run_started_at: at("12:00:00"),
    updated_at: at("12:12:00"),
  };
  const job = {
    id: 31, run_id: 12, run_attempt: 1, head_sha: batch, name: "rust (macos-latest)",
    labels: ["macos-latest"], runner_id: 41, runner_group_name: "GitHub Actions",
    status: "completed", conclusion: "success", started_at: at("12:01:00"),
    completed_at: at("12:11:00"),
    steps: [
      "Set up job", "Run actions/checkout@v5", "Key the Rust cache on the root manifest",
      "Run rustup toolchain install", "Run Swatinem/rust-cache@v2",
      "Run ./.github/actions/setup-ui-node", "Run workspace tests", "Run workspace doctests", "RealtimeSanitizer no_alloc",
      "Complete job",
    ].map((name, i) => ({ number: i + 1, name, status: "completed", conclusion: "success" })),
  };
  const commit = (sha, parent, commitTree, message) => ({
    sha, parents: [{ sha: parent }], tree: { sha: commitTree }, message,
  });
  const landed = (commitData, time) => ({
    ...commitData, committer: { email: "noreply@github.com", date: at(time) },
    verification: { verified: true, reason: "valid" },
  });
  const pr = (number, approved, squash, time) => ({
    number, merged: true, merged_by: { id: 501 }, merged_at: at(time), merge_commit_sha: squash,
    head: { sha: approved, repo: { id: repo } }, base: { ref: "main", repo: { id: repo } },
  });
  const mainCommit = landed(commit(main, first, tree, "Second squash"), "12:31:00");
  const batchCommit = commit(batch, syntheticFirst, tree,
    `Merge train batch\n\nTrain-Base: ${base}\nTrain-PR: 61 ${approvedFirst}\nTrain-PR: 62 ${approvedLast}`);
  const firstCommit = landed(commit(first, base, firstTree, "First squash"), "12:30:00");
  const firstSynthetic = commit(syntheticFirst, base, firstTree, "Train squash of #61");
  const firstPr = pr(61, approvedFirst, first, "12:30:01");
  const lastPr = pr(62, approvedLast, main, "12:31:01");
  const runs = { workflow_runs: [run], get total_count() { return this.workflow_runs.length; } };
  const attempts = { 1: run };
  const jobs = { 1: { total_count: 1, jobs: [job] } };
  const currentJobs = { total_count: 1, jobs: [job] };
  const routes = new Map([
    ["actions/runs/11", mainRun], ["actions/runs/12", run],
    [`git/commits/${main}`, mainCommit], [`git/commits/${batch}`, batchCommit],
    [`git/commits/${first}`, firstCommit], [`git/commits/${syntheticFirst}`, firstSynthetic],
    ["pulls/61", firstPr], ["pulls/62", lastPr],
  ]);
  const get = async (path) => {
    if (path.startsWith("actions/workflows/ci.yml/runs?")) {
      const query = new URLSearchParams(path.split("?")[1]);
      assert.equal(query.get("branch"), "merge-train/batch");
      assert.equal(query.get("event"), "push");
      return query.has("head_sha")
        ? { total_count: runs.workflow_runs.filter(r => r.head_sha === batch).length,
            workflow_runs: runs.workflow_runs.filter(r => r.head_sha === batch) }
        : runs;
    }
    const attempt = path.match(/^actions\/runs\/12\/attempts\/(\d+)(\/jobs\?|$)/);
    if (attempt) return attempt[2] ? jobs[attempt[1]] : attempts[attempt[1]];
    if (path.startsWith("actions/runs/12/jobs?filter=latest")) return currentJobs;
    assert.ok(routes.has(path), path);
    return routes.get(path);
  };
  const input = {
    eventName: "push", ref: "refs/heads/main", repoId: repo, runnerOs: "macOS",
    regularPush: true,
    sha: main, after: main, before: first, checkoutSha: main, checkoutTree: tree,
    runId: 11, runAttempt: 1, rustCacheHit: "true", npmCacheHit: "true", get,
  };
  return {
    input, run, mainRun, job, runs, jobs, currentJobs, attempts, mainCommit, batchCommit, firstPr,
    lastPr, firstCommit, firstSynthetic, routes,
  };
}

function withRerun(f, carried = false, attempt = 2) {
  const earlier = { ...f.run, status: "completed", conclusion: "failure" };
  const earlierJob = { ...f.job };
  f.attempts[1] = earlier;
  if (!carried) earlierJob.conclusion = "cancelled";
  f.jobs[1] = { total_count: 1, jobs: [earlierJob] };
  const afterFirst = seconds => new Date(Date.parse(earlier.updated_at) + seconds * 1000).toISOString();
  for (let n = 2; n < attempt; n++) {
    f.attempts[n] = { ...earlier, run_attempt: n, run_started_at: afterFirst(5 * n), updated_at: afterFirst(5 * n + 4) };
  }
  Object.assign(f.run, { run_attempt: attempt, updated_at: at("12:22:00") });
  f.attempts[attempt] = { ...f.run, created_at: at("12:15:01"), run_started_at: at("12:15:00") };
  Object.assign(f.job, { id: 32, run_attempt: attempt });
  if (!carried) Object.assign(f.job, { started_at: at("12:16:00"), completed_at: at("12:21:00") });
  f.jobs[attempt] = { total_count: 1, jobs: [f.job] };
}

const wouldRun = (reason) => ({ decision: "would-run", reason });
const receipt = (attempt, jobId, executionAttempt = attempt) => ({
  decision: "would-skip", runId: 12, attempt, jobId, executionAttempt, tree,
});

function readGitHubYaml(file) {
  return JSON.parse(execFileSync("ruby", ["-rjson", "-rpsych", "-e",
    "puts JSON.generate(Psych.safe_load(File.read(ARGV[0]), aliases: true))",
    join(__dirname, "../.github", file)], { encoding: "utf8", timeout: 5000 }));
}

function readWorkflow(file = "ci.yml") {
  return readGitHubYaml(`workflows/${file}`);
}

test("every checkout can retry stalled Git transfers", () => {
  const limits = { GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "15" };
  for (const file of readdirSync(join(__dirname, "../.github/workflows")).filter(f => /\.ya?ml$/.test(f))) {
    const { jobs, env } = readWorkflow(file);
    for (const job of Object.values(jobs)) for (const step of job.steps ?? [])
      if (/^actions\/checkout@/i.test(step.uses))
        assert.partialDeepStrictEqual({ ...env, ...job.env, ...step.env }, limits, file);
  }
});

test("the train identifies Linux failures by the actual workflow step names", () => {
  const { steps } = readWorkflow().jobs["dsp-wasm32"];
  const names = JSON.parse(execFileSync("python3", ["-B", "-c",
    "import json, merge_train as t; print(json.dumps([t.WASM_BUILD, t.BUDGET_RUNNER, *t.BUDGETS]))",
  ], { cwd: __dirname, encoding: "utf8", timeout: 5000 }));
  const commands = ["cargo build ", "node --test scripts/notes-edit-budget.test.mjs",
    "node scripts/notes-edit-budget.mjs", "node scripts/export-budget.mjs"];
  assert.deepEqual(names, commands.map(command => {
    const matches = steps.filter(step => step.run?.startsWith(command));
    assert.equal(matches.length, 1, command);
    return matches[0].name ?? `Run ${matches[0].run}`;
  }));
});

test("Linux runs both release checks unless selection proves an exemption", () => {
  const { jobs } = readWorkflow();
  const linux = jobs["dsp-wasm32"];
  for (const [result, wasm, skip, expected] of [
    ["success", "true", undefined, true], ["success", "true", "true", false],
    ["success", "false", undefined, false], ["failure", "false", "true", true],
    ["success", undefined, "unknown", true],
  ]) {
    const changes = { result, outputs: { wasm, skip_budgets: skip } };
    const context = { needs: { changes }, cancelled: () => false };
    const run = evaluate(linux.if, context, true);
    for (const file of ["notes-edit-budget", "export-budget"]) {
      const active = linux.steps.filter(step => step.run === `node scripts/${file}.mjs` &&
        run && (!step.if || evaluate(step.if, context)));
      assert.equal(active.length, Number(expected), file);
      if (expected) assert.ok(!active[0]["continue-on-error"]);
    }
  }
});

test("Windows batch evidence covers exactly the successful native body", () => {
  const { steps } = readWorkflow().jobs["rust-windows"];
  const context = {
    needs: { changes: { result: "success", outputs: { mac: "true" } } },
    runner: { os: "Windows" },
    github: { event_name: "push", ref: "refs/heads/merge-train/batch", repository_id: String(repo) },
    cancelled: () => false, failure: () => false,
    steps: { mac_receipt: { outcome: "skipped", outputs: {} } },
  };
  const names = steps.filter(step => !step.if || evaluate(step.if, context))
    .map(step => step.name ?? `Run ${step.uses ?? step.run.split("\n")[0]}`);
  assert.deepEqual(WINDOWS.steps, ["Set up job", ...names, "Complete job"]);
});

test("Windows shadow is bounded, non-blocking and isolated to canonical main pushes", () => {
  const workflow = readWorkflow();
  const job = workflow.jobs["rust-windows"];
  assert.deepEqual(job.permissions, { contents: "read", actions: "read", "pull-requests": "read" });
  const shadow = job.steps.find(step => step.id === "windows_shadow");
  assert.equal(shadow["continue-on-error"], true);
  assert.equal(shadow["timeout-minutes"], 1);
  assert.doesNotMatch(JSON.stringify(workflow), /steps(?:\s*\.\s*|\s*\[\s*['"])windows_shadow/i);
  assert.doesNotMatch(JSON.stringify([workflow.env, job.env, shadow.env]), /GROOVIQ_MAC_/i);
  for (const [event, ref, id, os, cancelled, expected] of [
    ["push", "main", repo, "Windows", false, true],
    ["push", "main", repo, "Windows", true, false],
    ["push", "main", 555, "Windows", false, false],
    ["push", "main", repo, "macOS", false, false],
    ["push", "merge-train/batch", repo, "Windows", false, false],
    ["pull_request", "main", repo, "Windows", false, false],
    ["workflow_dispatch", "main", repo, "Windows", false, false],
  ]) {
    const github = { event_name: event, ref: `refs/heads/${ref}`, repository_id: String(id) };
    assert.equal(evaluate(shadow.if, { github, runner: { os }, cancelled: () => cancelled }), expected);
  }
});

test("the cancelled batch job names and receipt check agree with ci.yml", () => {
  const { BATCH_JOBS, RECEIPT_STEP } = require("./ci-mac-guard.cjs");
  const { jobs } = readWorkflow();
  const names = Object.entries(jobs).flatMap(([key, job]) => {
    const name = job.name ?? key;
    if (!job.strategy?.matrix) return [name];
    assert.deepEqual(Object.keys(job.strategy.matrix), ["include"]);
    return job.strategy.matrix.include.map(row => `${name} (${Object.values(row).join(", ")})`);
  });
  assert.deepEqual(names.sort(), [...BATCH_JOBS].sort());
  assert.equal(jobs.e2e.steps.find(step => step.id === "verify-receipts").name, RECEIPT_STEP);
});

test("the receipt's ordered step names agree with ci.yml", () => {
  const steps = readWorkflow().jobs["rust-macos"].steps;
  const names = ["Set up job", ...steps.map(step => step.name ?? `Run ${step.uses ?? step.run.split("\n")[0]}`),
    "Complete job"];
  let previous = -1;
  for (const step of REQUIRED_STEPS) {
    const index = names.indexOf(step);
    assert.ok(index > previous && names.lastIndexOf(step) === index, `Missing, duplicate or reordered CI step: ${step}`);
    previous = index;
  }
});

// Evaluate the workflow's simple boolean expression subset against GitHub context values.
// Status checks and absent outputs are provided by the fixtures below.
function evaluate(expression, context, jobCondition = false) {
  const js = expression.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .replace(/\bneeds\.([\w-]+-[\w-]+)\b/g, 'needs["$1"]');
  // Actions adds success() to job conditions with no explicit status function.
  if (jobCondition && !/\b(?:always|success|failure|cancelled)\s*\(/.test(js) &&
      Object.values(context.needs ?? {}).some(job => job.result !== "success")) return false;
  return runInNewContext(js, context);
}

const trainChecks = ["changes", "rust (macos-latest)", "rust (windows-latest)", "ui", "e2e"];

function expand(expression, context) {
  return expression.replace(/\$\{\{(.*?)\}\}/g, (_, part) => evaluate(part, context));
}

test("every native PR exemption has a required UI test command", () => {
  const { UI_TESTED_SCRIPTS, classifyFiles } = require("./ci-paths.cjs");
  const { ui } = readWorkflow().jobs;
  assert.equal(evaluate(ui.if, { github: { event_name: "pull_request" }, cancelled: () => false,
    needs: { changes: { result: "success", outputs: {} } } }, true), true);
  assert.ok(!ui["continue-on-error"]);
  const covered = new Set();
  function requireTests(target, command, ...files) {
    const step = ui.steps.find(step => step.run === `make ${target}`);
    assert.ok(step && !step.if && !step["continue-on-error"] && step["working-directory"] === ".", target);
    const plan = execFileSync("make", ["-n", "REFRESH_PYTHON=python3", target], {
      cwd: join(__dirname, ".."), encoding: "utf8", timeout: 5000,
    });
    assert.ok(plan.split("\n").includes(command), `${target} must execute ${command}`);
    for (const file of files) covered.add(`scripts/${file}`);
  }
  const python = "PYTHONDONTWRITEBYTECODE=1 python3";
  requireTests("test-merge-train", "python3 -B -m unittest discover -s scripts -p test_merge_train.py -v",
    "merge_train.py", "test_merge_train.py");
  requireTests("test-merge-train-agent", "python3 -B scripts/test_merge_train_agent.py -v",
    "merge_train_agent.py", "test_merge_train_agent.py");
  requireTests("test-refresh-app", `${python} scripts/test_refresh_agent.py`, "refresh_agent.py", "test_refresh_agent.py");
  requireTests("test-refresh-app", `${python} scripts/test_refresh_install.py`, "refresh_install.py", "test_refresh_install.py");
  requireTests("test-qa-driver", `${python} -m unittest discover -s scripts -p 'test_qa_driver*.py' -v`,
    "qa-driver.py", "qa-driver-smoke.py", "test_qa_driver.py", "test_qa_driver_smoke.py");
  requireTests("test-qa-driver", "node --test scripts/qa-driver-frame-stepper.test.cjs", "qa-driver-frame-stepper.test.cjs");
  requireTests("test-qa-roll", "python3 -B -m unittest discover -s scripts -p test_qa_roll_check.py -v",
    "qa-roll-check.py", "qa-roll-probe.js", "test_qa_roll_check.py");
  requireTests("test-instruction-profiles", `${python} scripts/test_capture_instruction_profiles.py`,
    "capture-instruction-profiles.py", "test_capture_instruction_profiles.py");
  requireTests("test-quiet-host", "python3 -B scripts/test_quiet_host.py", "quiet_host.py", "test_quiet_host.py");
  requireTests("test-pre-commit", `${python} -m unittest discover -s scripts -p test_pre_commit.py -v`, "test_pre_commit.py");
  const grid = ui.steps.find(step => step.run === "node ../../scripts/grid-budget.mjs");
  assert.ok(grid && !grid.if && !grid["continue-on-error"]);
  assert.equal(grid["working-directory"] ?? ui.defaults.run["working-directory"], "app/ui");
  covered.add("scripts/grid-budget.mjs");
  assert.deepEqual(UI_TESTED_SCRIPTS, covered);
  for (const filename of covered) {
    assert.ok(readFileSync(join(__dirname, "..", filename)).length, filename);
    assert.deepEqual(classifyFiles([{ filename, status: "modified" }]),
      { rust: "false", wasm: "false", e2e: "false" }, filename);
  }
});

test("only a proven superseded first push omits every dependent job in CI, performance and Loom", async () => {
  const workflows = [
    ["ci.yml", "changes", ["rust-macos", "rust-windows", "dsp-wasm32", "ui", "e2e-browser", "e2e"], []],
    ["perf.yml", "optional-inputs", ["roll", "playlist-timing", "bench", "song-export", "determinism", "instructions"],
      ["capture", "rt-workers-probe"]],
    ["rtsan.yml", "optional-inputs", ["loom"], []],
  ];
  for (const [file, selector, dependents, manual] of workflows) {
    const { jobs } = readWorkflow(file);
    assert.deepEqual(Object.keys(jobs).sort(), [selector, ...dependents, ...manual].sort(), file);
    const job = jobs[selector];
    assert.equal(job.permissions.actions, "read");
    for (const scenario of ["current", "superseded", "lookup failed", "selector failed", "retry",
      "missing run", "cancelled run", "run lookup failed"]) {
      const attempt = scenario === "retry" ? "2" : "1";
      const ref = "refs/heads/main", tip = scenario === "current" ? main : first;
      const context = { eventName: "push", sha: main, ref, repo: {}, payload: { ref, after: main,
        created: false, forced: false, deleted: false, repository: { id: repo }, head_commit: { id: main, tree_id: tree } } };
      const rest = {
        git: { getRef: async () => {
          if (scenario === "lookup failed") throw Error("offline");
          return { data: { ref, object: { type: "commit", sha: tip } } };
        } },
        repos: { compareCommitsWithBasehead: async () => ({ data: { status: "ahead", ahead_by: 1, behind_by: 0,
          base_commit: { sha: main }, merge_base_commit: { sha: main } } }) },
        actions: { listWorkflowRuns: async args => {
          if (scenario === "run lookup failed") throw Error("offline");
          if (scenario === "missing run" || args.workflow_id !== file || args.head_sha !== tip ||
              args.event !== "push" || args.branch !== "main") return { data: { total_count: 0, workflow_runs: [] } };
          const run = { id: 90, path: ".github/workflows/" + file, event: "push", head_branch: "main",
            repository: { id: repo }, head_repository: { id: repo }, head_sha: tip, status: "queued", conclusion: null };
          if (scenario === "cancelled run") Object.assign(run, { status: "completed", conclusion: "cancelled" });
          return { data: { total_count: 1, workflow_runs: [run] } };
        } },
      };
      const steps = {}, needs = {}, messages = [];
      const scope = { github: { event_name: "push", ref, run_attempt: attempt }, inputs: {}, steps, needs,
        cancelled: () => false, always: () => true };
      for (const step of job.steps) {
        const run = !step.if || evaluate(step.if, scope);
        const outputs = {};
        if (step.id) steps[step.id] = { outcome: run ? "success" : "skipped", outputs };
        if (!run) continue;
        if (step.with?.script) {
          const core = { info: s => messages.push(s), setOutput: (key, value) => { outputs[key] = String(value); } };
          const load = path => require(join(__dirname, "..", path));
          const invoke = new Function("context", "github", "core", "require", "process",
            `return (async () => { ${step.with.script} })()`);
          const result = await invoke(context, { rest }, core, load, { env: { GITHUB_RUN_ATTEMPT: attempt } });
          outputs.result = step.with["result-encoding"] === "string" ? String(result) : JSON.stringify(result);
        } else if (step.name === "Skip superseded main push") {
          messages.push(expand(step.env.NEWER, scope));
        }
      }
      const outputs = Object.fromEntries(Object.entries(job.outputs).map(([k, v]) => [k, evaluate(v, scope)]));
      needs[selector] = { result: scenario === "selector failed" ? "failure" : "success", outputs };
      const selected = [];
      for (const id of [...dependents, ...manual]) {
        const job = jobs[id];
        const direct = Object.fromEntries([].concat(job.needs ?? []).map(name => [name, needs[name]]));
        const run = !job.if || evaluate(job.if, { ...scope, needs: direct }, true);
        if (run) selected.push(id);
        needs[id] = { result: run ? "success" : "skipped" };
      }
      if (scenario === "superseded") {
        assert.deepEqual(selected, [], file);
        assert.ok(messages.some(message => message.includes(tip)), file);
      } else {
        assert.deepEqual(selected, dependents, file + " " + scenario);
      }
    }
  }
});

test("main browser reuse keeps the aggregate and late selector failures return to shard receipts", () => {
  const { jobs } = readWorkflow();
  const aggregate = jobs.e2e;
  const confirm = aggregate.steps.find(step => step.env?.BROWSER_RUN);
  const receipts = aggregate.steps.filter(step => ["download-receipts", "verify-receipts"].includes(step.id));
  assert.equal(receipts.length, 2);
  for (const result of ["success", "failure", "cancelled"]) {
    for (const e2e of ["true", "false"]) {
      for (const browser_run of ["", "123"]) {
        for (const browser of ["success", "skipped", "failure"]) {
          const label = [result, e2e, browser_run, browser].join("/");
          const needs = { changes: { result, outputs: { e2e, browser_run } }, "e2e-browser": { result: browser } };
          const context = { needs, cancelled: () => false, always: () => true };
          const shards = result !== "success" || (e2e === "true" && !browser_run);
          const reuse = result === "success" && browser === "skipped" && Boolean(browser_run);
          const gate = shards || reuse || browser !== "skipped";
          assert.equal(evaluate(jobs["e2e-browser"].if, context, true), shards, label);
          assert.equal(evaluate(aggregate.if, context, true), gate, label);
          if (!gate) continue;
          assert.equal(Boolean(evaluate(confirm.if, context)), reuse, label);
          for (const step of receipts) assert.equal(evaluate(step.if, context), !reuse, label);
        }
      }
    }
  }
});

test("the guard's push-only history covers all non-PR CI triggers", () => {
  const workflow = readWorkflow();
  const triggers = workflow.on ?? workflow.true; // Psych's YAML 1.1 resolver reads unquoted on as true.
  // A new dispatch trigger would be invisible to the guard's push-only query.
  assert.deepEqual(Object.keys(triggers).sort(), ["pull_request", "push"]);
  assert.deepEqual(triggers.push, { branches: ["main", "merge-train/batch"] });
});

test("push and PR check names are literal, including the path-skipped Rust jobs", () => {
  const workflow = readWorkflow();
  const trainJobs = ["changes", "rust-macos", "rust-windows", "ui", "e2e"];
  assert.deepEqual(trainJobs.map(id => workflow.jobs[id].name ?? id), trainChecks);

  const all = Object.keys(workflow.jobs);
  for (const [event, ref, expected, pathSelection = "true", mac = pathSelection] of [
    ["push", "refs/heads/main", all],
    ["push", "refs/heads/main", all.filter(id => id !== "rust-macos"), "true", "false"],
    ["push", "refs/heads/merge-train/batch", all],
    ["push", "refs/heads/merge-train/batch", all.filter(id => id !== "rust-macos"), "true", "false"],
    ["pull_request", "refs/pull/42/merge", all],
    ["pull_request", "refs/pull/42/merge", all.filter(id => id !== "rust-macos"), "true", "false"],
    ["pull_request", "refs/pull/42/merge", ["changes", "ui"], "false"],
  ]) {
    const github = { event_name: event, ref, repository_id: String(repo), workflow: "ci",
      event: { pull_request: event === "pull_request" ? { number: 42 } : {} } };
    const needs = {};
    const context = { github, needs, cancelled: () => false, always: () => true };
    const selected = [];
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const run = !job.if || evaluate(job.if, context, true);
      if (run) selected.push(id);
      needs[id] = { result: run ? "success" : "skipped" };
      if (id === "changes") needs.changes.outputs =
        { rust: pathSelection, wasm: pathSelection, e2e: pathSelection, mac };
    }
    assert.deepEqual(selected, expected, `${event}/${ref}/${pathSelection}`);
    assert.equal(expand(workflow.concurrency.group, context), `ci-ci-${event === "pull_request" ? 42 : ref}`);
    assert.equal(evaluate(workflow.concurrency["cancel-in-progress"], context),
      event === "pull_request" || ref === "refs/heads/merge-train/batch");
  }
});

test("Mac selector fallback requires an explicit successful selector decision", () => {
  const { jobs } = readWorkflow();
  const github = { event_name: "pull_request" };
  assert.equal(jobs.changes.outputs.mac, "${{ steps.select.outputs.mac }}");
  const depth = jobs.changes.steps.find(step => step.uses === "actions/checkout@v5").with["fetch-depth"];
  assert.equal(evaluate(depth, { github: { ref: "refs/pull/42/merge" } }), 2);
  assert.ok(evaluate(depth, { github: { ref: "refs/heads/merge-train/batch" } }) >= 11);
  const selected = { changes: { result: "success", outputs: { mac: "true" } } };
  assert.equal(evaluate(jobs["rust-macos"].if, { needs: selected, github, cancelled: () => true }, true), false);
  for (const [result, mac, run] of [
    ["success", "false", false], ["success", undefined, true], ["success", "", true],
    ["failure", "false", true], ["skipped", "false", true], ["cancelled", "false", true],
  ]) {
    const needs = { changes: { result, outputs: { mac } } };
    assert.equal(evaluate(jobs["rust-macos"].if, { needs, github, cancelled: () => false }, true), run);
  }
});

test("Windows takes both default engine checks only for a selector-approved Mac skip", () => {
  const { jobs } = readWorkflow();
  const steps = jobs["rust-windows"].steps.filter(s => s.name?.startsWith("Default-feature"));
  assert.equal(steps.length, 2);
  assert.equal(steps[1].shell, "bash");
  for (const [event, result, mac, expected] of [
    ["pull_request", "success", "false", true],
    ["pull_request", "success", "true", false],
    ["pull_request", "success", undefined, false],
    ["pull_request", "failure", "false", false],
    ["push", "success", "false", true],
    ["push", "failure", "false", false],
  ]) {
    const context = {
      github: { event_name: event }, runner: { os: "Windows" },
      needs: { changes: { result, outputs: { mac } } },
    };
    for (const step of steps) assert.equal(evaluate(step.if, context), expected, step.name);
  }
});

test("canary and force-full dispatch use a distinct check and only run on canonical main", () => {
  const workflow = readWorkflow("ci-mac-full.yml");
  const triggers = workflow.on ?? workflow.true;
  assert.deepEqual(Object.keys(triggers).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(triggers.schedule, [{ cron: "07 8 * * *" }]);
  assert.equal(triggers.workflow_dispatch.inputs.force_full.type, "boolean");
  assert.equal(triggers.workflow_dispatch.inputs.force_full.default, false);
  const jobs = Object.values(workflow.jobs);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.name, "rust (macos-latest) (full verification)");
  assert.ok(!trainChecks.includes(job.name));
  assert.equal(job.needs, undefined);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(job.permissions, undefined);

  for (const [event, ref, repository, forceFull, expected] of [
    ["schedule", "refs/heads/main", repo, undefined, true],
    ["schedule", "refs/heads/dev", repo, undefined, false],
    ["schedule", "refs/heads/main", 555, undefined, false],
    ["workflow_dispatch", "refs/heads/main", repo, true, true],
    ["workflow_dispatch", "refs/heads/main", repo, false, true],
    ["workflow_dispatch", "refs/heads/main", repo, undefined, true],
    ["workflow_dispatch", "refs/heads/main", 555, true, false],
    ["workflow_dispatch", "refs/heads/merge-train/batch", repo, true, false],
    ["workflow_dispatch", "refs/heads/dev", repo, true, false],
    ["workflow_dispatch", "refs/tags/main", repo, true, false],
  ]) {
    const github = { event_name: event, ref, repository_id: String(repository) };
    const context = { github, inputs: { force_full: forceFull } };
    assert.equal(evaluate(job.if, context), expected, `${event}/${ref}/${repository}/${forceFull}`);
    assert.equal(expand(workflow.concurrency.group, context), `ci-mac-full-${event}-${ref}`);
  }
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
});

test("the ordinary macOS Rust and setup-node cache writers respect their event policies", async t => {
  const rustSteps = readWorkflow().jobs["rust-macos"].steps;
  const rustSaveIf = rustSteps.find(step => step.uses?.startsWith("Swatinem/rust-cache@"))?.with?.["save-if"];
  assert.ok(rustSaveIf !== undefined, "ordinary macOS Rust cache requires save-if");
  const nodeSteps = readGitHubYaml("actions/setup-ui-node/action.yml").runs.steps;
  const npmCache = nodeSteps.find(step => step.uses?.startsWith("actions/setup-node@"))?.with?.cache;
  assert.equal(typeof npmCache, "string", "setup-ui-node must specify the setup-node cache input");

  // ci.yml only triggers on push and pull_request. Evaluate its save-if input in isolation.
  for (const [event, ref, rustSave, npmMode] of [
    ["push", "refs/heads/main", true, "npm"],
    ["pull_request", "refs/pull/42/merge", false, ""],
    ["push", "refs/heads/merge-train/batch", false, ""],
    ["schedule", "refs/heads/main", true, ""],
    ["workflow_dispatch", "refs/heads/main", true, ""],
  ]) {
    await t.test(`${event} on ${ref}`, () => {
      const context = { github: { event_name: event, ref } };
      assert.equal(evaluate(String(rustSaveIf), context), rustSave, "ordinary macOS Rust cache save-if");
      assert.equal(expand(npmCache, context), npmMode, "setup-ui-node setup-node cache input");
    });
  }
});

test("Mac push retries check the actual checkout commit time", t => {
  const step = readWorkflow().jobs["rust-macos"].steps[1];
  const applies = (attempt, event, os = "macOS") => evaluate(step.if,
    { github: { event_name: event, run_attempt: String(attempt) }, runner: { os } });
  assert.equal(applies(1, "push"), false);
  assert.equal(applies(2, "push"), true);
  assert.equal(applies(2, "pull_request"), false);
  assert.equal(applies(2, "push", "Windows"), false);
  for (const age of [172800 - 60, 172800 + 60]) {
    const cwd = mkdtempSync(join(tmpdir(), "mac-retry-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const env = { ...process.env, GIT_COMMITTER_DATE: `@${Math.floor(Date.now() / 1000) - age} +0000` };
    execFileSync("git", ["init", "-q", "--template="], { cwd });
    execFileSync("git", ["-c", "user.name=CI", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgSign=false",
      "commit", "-q", "--allow-empty", "-m", "retry fixture"], { cwd, env });
    const result = spawnSync("bash", ["-ec", step.run], { cwd, encoding: "utf8" });
    assert.equal(result.status, age < 172800 ? 0 : 1, result.stderr);
    if (result.status) assert.match(result.stdout, /This run is too old to repeat/);
  }
});

const releaseBudgets = [
  { name: "Note-edit budget runner tests", run: "node --test scripts/notes-edit-budget.test.mjs" },
  { name: "Optimized 10,000-note edit budget", run: "node scripts/notes-edit-budget.mjs" },
  { name: "Optimized 8-second export budget", run: "node scripts/export-budget.mjs" },
];

test("daily native jobs retain both mandatory release checks off the per-change desktop path", () => {
  const windows = readWorkflow("ci-windows-budgets.yml").jobs["windows-budgets"];
  const checks = steps => steps.filter(step => releaseBudgets.some(b => b.run === step.run));
  assert.deepEqual(checks(windows.steps), releaseBudgets);
  for (const id of ["rust-macos", "rust-windows"]) {
    const { steps } = readWorkflow().jobs[id];
    assert.deepEqual(checks(steps), []);
  }
});

test("the full Mac job matches native CI plus the daily release checks", () => {
  const ci = readWorkflow();
  const full = readWorkflow("ci-mac-full.yml");
  const mainJob = ci.jobs["rust-macos"];
  const [fullJob] = Object.values(full.jobs);
  assert.deepEqual(full.env, ci.env);
  for (const key of ["env", "runs-on", "timeout-minutes"]) assert.deepEqual(fullJob[key], mainJob[key], key);
  for (const job of [mainJob, fullJob]) {
    const sanitizer = job.steps.find(step => step.name === "RealtimeSanitizer no_alloc");
    assert.equal(sanitizer.uses, "./.github/actions/rtsan");
    assert.equal(sanitizer["continue-on-error"], undefined);
    assert.equal(job.steps.at(-2), sanitizer);
    assert.equal(job.steps.at(-1).name, "Upload failed Rust test results");
  }
  const macBodyConditions = new Set([
    "runner.os == 'macOS'",
    "${{ steps.mac_receipt.outcome != 'success' || steps.mac_receipt.outputs.reuse != '1' }}",
    "${{ runner.os == 'macOS' && (steps.mac_receipt.outcome != 'success' || steps.mac_receipt.outputs.reuse != '1') }}",
  ]);
  const expected = mainJob.steps.filter(step => step.id !== "mac_receipt" && step.id !== "windows_shadow" && ![
    "Report macOS Rust body mode", "Verify Windows Python UTF-8 stdout and stderr", "Check Mac retry age",
  ].includes(step.name)).map(step => {
    const { if: condition, ...unconditional } = step;
    if (step.uses === "actions/checkout@v5") {
      return { ...step, with: { ...step.with, ref: "${{ github.sha }}", "persist-credentials": false } };
    }
    if (step.id === "rust_cache") return { ...step, with: { ...step.with, "save-if": false } };
    return macBodyConditions.has(condition) || step.name?.startsWith("Default-feature") ? unconditional : step;
  });
  expected.splice(-2, 0, ...releaseBudgets);
  assert.equal(fullJob.steps[1].name, "Record full macOS Rust source");
  assert.deepEqual([fullJob.steps[0], ...fullJob.steps.slice(2)], expected);
});

test("nightly dist goldens use the release targets and verification command", () => {
  const nightly = readWorkflow("ci-dist-goldens.yml").jobs["dist-goldens"];
  const release = readWorkflow("release.yml").jobs.build;
  const targets = job => job.strategy.matrix.include.map(({ os, target }) => ({ os, target }));
  const guard = job => {
    const steps = job.steps.filter(step => step.name === "Verify dist golden renders");
    assert.equal(steps.length, 1);
    const [{ shell, run }] = steps;
    return { shell, run };
  };
  assert.deepEqual(targets(nightly), targets(release));
  assert.deepEqual(guard(nightly), guard(release));
});

test("the full verification summary binds the checkout to the event commit and its tree", t => {
  const [job] = Object.values(readWorkflow("ci-mac-full.yml").jobs);
  const step = job.steps[1];
  assert.equal(step.if, undefined);
  assert.equal(step.shell, "bash");
  const cwd = mkdtempSync(join(tmpdir(), "grooviq-full-receipt-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("-c", "user.name=CI fixture", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "fixture");
  const sha = git("rev-parse", "HEAD");
  const sourceTree = git("rev-parse", "HEAD^{tree}");
  const summary = join(cwd, "summary");
  const record = (event, expectedSha) => {
    writeFileSync(summary, "");
    const env = { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_SHA: expectedSha, GITHUB_STEP_SUMMARY: summary };
    return spawnSync("bash", ["-e", "-o", "pipefail", "-c", step.run], { cwd, env, encoding: "utf8" });
  };
  for (const event of ["schedule", "workflow_dispatch"]) {
    const result = record(event, sha);
    assert.equal(result.status, 0, result.stderr);
    const content = readFileSync(summary, "utf8");
    assert.match(content, new RegExp(`Commit: .*${sha}`));
    assert.match(content, new RegExp(`Tree: .*${sourceTree}`));
    assert.notEqual(record(event, otherTree).status, 0);
    assert.equal(readFileSync(summary, "utf8"), "", "unexpected checkout cannot publish a source receipt");
  }
});

test("only successful observer approval skips the Mac body and Windows keeps the shared steps", () => {
  const { jobs } = readWorkflow();
  const steps = jobs["rust-macos"].steps;
  assert.deepEqual(jobs["rust-windows"].steps, steps);
  const index = steps.findIndex(step => step.id === "mac_receipt");
  assert.ok(index > 0, "missing receipt producer");
  const observer = steps[index];
  assert.equal(observer.env.GROOVIQ_MAC_RUST_RECEIPT_REUSE, "${{ vars.GROOVIQ_MAC_RUST_RECEIPT_REUSE }}");
  assert.equal(evaluate(observer.env.RECEIPT_REUSE_READY, { job: { status: "success" } }), true);
  assert.equal(evaluate(observer.env.RECEIPT_REUSE_READY, { job: { status: "failure" } }), false);
  assert.equal(observer["continue-on-error"], true);
  const body = steps.slice(steps.findIndex(step => step.run === "npm ci"));
  const junit = body.find(step => step.name === "Upload failed Rust test results");
  const windowsProbe = body.find(step => step.name === "Verify Windows Python UTF-8 stdout and stderr");
  const macChecks = body.filter(step => step.name?.startsWith("Default-feature") || step.name === "RealtimeSanitizer no_alloc");
  const common = body.filter(step => step !== junit && step !== windowsProbe && !macChecks.includes(step));

  const context = {
    runner: { os: "macOS" }, github: { event_name: "push", ref: "refs/heads/main", repository_id: String(repo) },
    cancelled: () => false, failure: () => true,
    needs: { changes: { result: "success", outputs: { mac: "true" } } },
    steps: { mac_receipt: { outputs: {} }, nextest: {}, default_no_alloc: {}, nextest_replays: {} },
  };
  for (const [event, branch, repository, os, expected] of [
    ["push", "main", repo, "macOS", true],
    ["push", "main", 555, "macOS", false],
    ["workflow_dispatch", "main", repo, "macOS", false],
    ["schedule", "main", repo, "macOS", false],
    ["pull_request", "main", repo, "macOS", false],
    ["push", "merge-train/batch", repo, "macOS", false],
    ["push", "main", repo, "Windows", false],
  ]) {
    context.runner.os = os;
    Object.assign(context.github, { event_name: event, ref: `refs/heads/${branch}`, repository_id: String(repository) });
    assert.equal(evaluate(observer.if, context), expected);
  }
  for (const [os, outcome, reuse, full] of [
    ["macOS", "success", "1", false],
    ["macOS", "success", "false", true],
    ["macOS", "success", "true", true],
    ["macOS", "success", undefined, true],
    ["macOS", "failure", "1", true], // continue-on-error yields a success conclusion.
    ["macOS", "cancelled", "1", true],
    ["macOS", "skipped", undefined, true],
    ["Windows", "skipped", undefined, true],
  ]) {
    context.runner.os = os;
    context.steps.mac_receipt = { outcome, conclusion: "success", outputs: { reuse } };
    for (const step of common) assert.equal(step.if ? evaluate(step.if, context) : true, full, step.name ?? step.run);
    for (const step of macChecks) assert.equal(evaluate(step.if, context), full && os === "macOS", step.name);
    assert.equal(evaluate(windowsProbe.if, context), os === "Windows");
    const audit = steps.find(step => step.name === "Report macOS Rust body mode");
    const auditEnv = Object.fromEntries(Object.entries(audit.env)
      .map(([key, expression]) => [key, String(evaluate(expression, context))]));
    const auditLine = execFileSync("bash", ["-e", "-c", audit.run],
      { encoding: "utf8", env: { ...process.env, ...auditEnv } });
    assert.deepEqual(JSON.parse(auditLine.slice("Mac Rust body: ".length)),
      { appliedMode: full ? "full" : "reused", observerOutcome: outcome });
    context.steps.nextest.outcome = "failure";
    assert.equal(evaluate(junit.if, context), true, "failed Nextest still uploads JUnit");
  }
});

test("RTSan runs all callback features and requires the control proof and a successful command", () => {
  const cmd = execFileSync("make", ["-n", "rtsan", "CARGO=cargo"], { cwd: join(__dirname, ".."), encoding: "utf8" });
  assert.match(cmd, /RTSAN_ENABLE=1 .*cargo test -p grooviq-engine --all-features --test no_alloc\s*$/);
  const step = readGitHubYaml("actions/rtsan/action.yml").runs.steps.at(-1);
  assert.equal(step.env.RTSAN_LIB_PATH, "${{ steps.runtime.outputs.path }}");
  const proof = "RTSan controls passed: clean, malloc, open, pthread_mutex_lock";
  for (const [log, code, ok] of [[proof, 0, true], [proof, 1, false], ["test result: ok. 53 passed", 0, false], ["", 0, false]]) {
    const result = spawnSync("bash", ["-c", `make() { echo "$LOG"; return "$CODE"; }\n${step.run}`],
      { env: { ...process.env, LOG: log, CODE: String(code) }, encoding: "utf8" });
    assert.equal(result.status === 0, ok, log);
  }
});

test("RTSan pins the build cache and downloaded runtime to the locked crate's release", () => {
  const steps = readGitHubYaml("actions/rtsan/action.yml").runs.steps;
  const lock = readFileSync(join(__dirname, "../Cargo.lock"), "utf8");
  assert.match(lock, /^name = "rtsan-standalone-sys"\r?\nversion = "0\.3\.0"$/m);
  const version = "v20.1.1.1";
  assert.equal(steps.find(s => s.uses?.startsWith("Swatinem/rust-cache@")).with["shared-key"], `rtsan-${version}`);
  assert.ok(steps.find(s => s.id === "runtime").run.includes(`/releases/download/${version}/`));
});

test("RTSan exports only a verified runtime path on a cache hit", t => {
  const { createHash } = require("node:crypto");
  const { realpathSync } = require("node:fs");
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "grooviq-rtsan-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const step = readGitHubYaml("actions/rtsan/action.yml").runs.steps.find(s => s.id === "runtime");
  const output = join(cwd, "output");
  writeFileSync(output, "");
  const run = (script = step.run) => spawnSync("bash", ["-c", `curl() { echo fetch; return 1; }\n${script}`],
    { cwd, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: "utf8" });
  const miss = run();
  assert.equal(miss.stdout.trim(), "fetch");
  assert.notEqual(miss.status, 0);
  const runtime = join(cwd, ".rtsan-runtime", "libclang_rt.rtsan_osx_dynamic.dylib");
  writeFileSync(runtime, "fixture");
  const hit = run();
  assert.doesNotMatch(hit.stdout, /fetch/);
  assert.notEqual(hit.status, 0);
  assert.equal(readFileSync(output, "utf8"), "");
  const digest = createHash("sha256").update(readFileSync(runtime)).digest("hex");
  const verified = run(step.run.replace(/^sha=[a-f0-9]{64}$/m, `sha=${digest}`));
  assert.equal(verified.status, 0, verified.stderr);
  assert.doesNotMatch(verified.stdout, /fetch/);
  assert.equal(readFileSync(output, "utf8"), `path=${runtime}\n`);
});

function runObserver(t, { env: overrides = {}, summary = "file", output = "file", network = "ok" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "grooviq-receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const windows = overrides.RUNNER_OS === "Windows";
  const f = windows ? windowsFixture() : fixture();
  withRerun(f, true);
  const payload = join(dir, "event.json");
  const summaryPath = join(dir, "summary");
  const outputPath = join(dir, "output");
  const preload = join(dir, "preload.cjs");
  const listPath = "actions/workflows/ci.yml/runs?branch=merge-train%2Fbatch&event=push&";
  const range = "created=2026-12-02T06%3A31%3A03Z..2026-12-02T12%3A31%3A03Z";
  const routes = {
    ...Object.fromEntries(f.routes),
    [`${listPath}per_page=48&${range}`]: f.runs,
    [`${listPath}per_page=2&head_sha=${batch}`]: f.runs,
    "actions/runs/12/attempts/1": f.attempts[1],
    "actions/runs/12/attempts/2": f.attempts[2],
    "actions/runs/12/attempts/1/jobs?per_page=30": f.jobs[1],
    "actions/runs/12/attempts/2/jobs?per_page=30": f.jobs[2],
    "actions/runs/12/jobs?filter=latest&per_page=30": f.currentJobs,
  };
  writeFileSync(payload, JSON.stringify({
    repository: { id: repo }, before: first, after: main, created: false, deleted: false, forced: false,
  }));
  writeFileSync(preload, `
    const assert = require("node:assert/strict");
    const checkout = { "HEAD^{commit}": ${JSON.stringify(main)}, "HEAD^{tree}": ${JSON.stringify(tree)} };
    Date.now = () => Date.parse("2026-12-02T12:32:00Z");
    let guard, zip, receiptSignal;
    const exec = require("node:child_process").execFileSync;
    require("node:child_process").execFileSync = (command, args, options) => {
      if (command === "python3") {
        if (network === "reader-error" && options?.maxBuffer === 65536) throw Error("missing reader");
        return exec(command, args, options);
      }
      assert.equal(command, "git");
      assert.ok(Object.hasOwn(checkout, args[2]));
      return checkout[args[2]];
    };
    const routes = ${JSON.stringify(routes)};
    const network = ${JSON.stringify(network)};
    global.fetch = async (url, { signal, headers }) => {
      if (String(url) === "https://fixture.invalid/zip") {
        assert.equal(headers, undefined);
        return new Response(await zip);
      }
      if (network === "error") return new Response(null, { status: 503 });
      if (network === "timeout") return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("abort did not arrive")), 1000);
        const aborted = () => { clearTimeout(timer); reject(signal.reason); };
        if (signal.aborted) aborted();
        else signal.addEventListener("abort", aborted, { once: true });
      });
      assert.ok(url.startsWith("https://api.github.com/repos/YuriiMurha/grooviq/"));
      const route = url.split("/YuriiMurha/grooviq/")[1];
      if (Object.hasOwn(routes, route)) {
        receiptSignal ??= signal;
        return Response.json(routes[route]);
      }
      if (network === "separate-budgets" && signal === receiptSignal) throw Error("receipt deadline elapsed");
      if (network === "no-guard") return new Response(null, { status: 404 });
      if (!guard) {
        const { fixture, guards, list } = require(${JSON.stringify(join(__dirname, "ci-mac-guard-fixture.cjs"))});
        guard = fixture({ windows: ${windows} });
        if (network.startsWith("guard-rows-")) {
          const count = Number(network.slice("guard-rows-".length));
          guard.routes[guards] = list([guard.guard, ...Array.from({ length: count - 1 }, (_, i) => ({
            ...guard.guard, id: i + 100, created_at: "2026-12-01T18:00:00Z", updated_at: "2026-12-01T18:00:00Z",
          }))]);
        }
        zip = guard.produce().then(audit => guard.publish(audit));
      }
      await zip;
      if (route === "actions/artifacts/70/zip") {
        return Response.redirect("https://fixture.invalid/zip", 302);
      }
      return Response.json(await guard.api.get(route));
    };
    if (network === "timeout") {
      const timeout = AbortSignal.timeout;
      AbortSignal.timeout = ms => { assert.equal(ms, 20000); return timeout(5); };
    }
  `);
  function prepare(path, mode) {
    if (mode === "file") writeFileSync(path, "");
    if (mode === "directory") mkdirSync(path);
    return mode === "missing" ? undefined : path;
  }
  const env = {
    ...process.env, GITHUB_TOKEN: "fixture-token", GITHUB_EVENT_PATH: payload, GITHUB_EVENT_NAME: "push",
    GITHUB_REF: "refs/heads/main", GITHUB_SHA: main, GITHUB_RUN_ID: "11", GITHUB_RUN_ATTEMPT: "1",
    RUNNER_OS: "macOS", RUST_CACHE_HIT: "true", NPM_CACHE_HIT: "true", RECEIPT_REUSE_READY: "true",
    GROOVIQ_MAC_RUST_RECEIPT_REUSE: "true",
    GITHUB_STEP_SUMMARY: prepare(summaryPath, summary), GITHUB_OUTPUT: prepare(outputPath, output),
    ...overrides,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const result = spawnSync(process.execPath, ["--require", preload, join(__dirname, "ci-mac-rust-shadow.cjs")],
    { env, encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const prefix = windows ? "Windows Rust shadow: " : "Mac Rust shadow: ";
  const decision = result.stdout.split("\n").find(line => line.startsWith(prefix));
  assert.ok(decision, result.stderr);
  const { receiptReads, receiptMs, guardReads, guardMs, ...report } = JSON.parse(decision.slice(prefix.length));
  assert.ok(Number.isInteger(guardReads) && guardReads >= 0 && guardReads <= 120);
  assert.ok(Number.isInteger(guardMs) && guardMs >= 0);
  assert.ok(Number.isInteger(receiptReads) && receiptReads >= 0);
  assert.ok(Number.isInteger(receiptMs) && receiptMs >= 0);
  return {
    status: result.status, decision: report, receiptReads, guardReads,
    warnings: result.stdout.split("\n").filter(line => line.startsWith("::warning::")),
    summary: summary === "file" ? readFileSync(summaryPath, "utf8") : "",
    output: output === "file" ? readFileSync(outputPath, "utf8") : "",
  };
}

test("CLI publishes approval and the linked effective receipt when the runtime switch is exactly true", t => {
  const result = runObserver(t);
  assert.equal(result.status, 0);
  assert.deepEqual(result.decision, receipt(2, 32, 1));
  assert.equal(result.receiptReads, 15);
  assert.ok(result.guardReads > 0);
  assert.equal(result.output, "reuse=1\n");
  assert.match(result.summary, new RegExp(tree));
  assert.match(result.summary, /\/actions\/runs\/12\/attempts\/2\)/);
  assert.match(result.summary, /\/actions\/runs\/12\/job\/32\)/);
});

test("the observer warns once for both snapshots and reports exhausted guard history", t => {
  for (const count of [1919, 1920, 2400, 2401]) {
    const result = runObserver(t, { network: `guard-rows-${count}` });
    assert.equal(result.output, count > 2400 ? "" : "reuse=1\n");
    const warning = `Receipt history at or above 80%: guard (24h) ${Math.min(count, 2400)}/2400` +
      (count > 2400 ? " (limit exhausted)" : "");
    assert.deepEqual(result.warnings, count < 1920 ? [] : ["::warning::" + warning]);
    assert.equal(result.summary.includes(warning), count >= 1920);
  }
});

test("CLI gives authorization its own deadline after receiving the batch receipt", t => {
  const result = runObserver(t, { network: "separate-budgets" });
  assert.equal(result.output, "reuse=1\n");
});

test("CLI runs full when the exact job, tree and caches pass but the guard is unavailable", t => {
  const result = runObserver(t, { network: "no-guard" });
  assert.deepEqual(result.decision, receipt(2, 32, 1));
  assert.equal(result.output, "");
  assert.equal(result.status, 0);
});

test("CLI withholds approval when the switch is missing, false, differently cased or padded", t => {
  for (const value of [undefined, "", "false", "True", "true ", "1"]) {
    const result = runObserver(t, { env: { GROOVIQ_MAC_RUST_RECEIPT_REUSE: value } });
    assert.deepEqual(result.decision, receipt(2, 32, 1));
    assert.equal(result.output, "", JSON.stringify(value));
  }
});

test("CLI keeps the shadow decision but withholds approval when the job has already failed", t => {
  const result = runObserver(t, { env: { RECEIPT_REUSE_READY: "false" } });
  assert.deepEqual(result.decision, receipt(2, 32, 1));
  assert.equal(result.output, "");
});

test("CLI keeps the original fallback reason on event, cache and API failures", t => {
  for (const [options, reason] of [
    [{ env: { GITHUB_EVENT_NAME: "schedule" } }, "outside-main-macos-push"],
    [{ env: { GITHUB_EVENT_NAME: "workflow_dispatch" } }, "outside-main-macos-push"],
    [{ env: { RUST_CACHE_HIT: "false" } }, "rust-cache-not-exact"],
    [{ env: { NPM_CACHE_HIT: undefined } }, "npm-cache-status-missing"],
    [{ env: { GITHUB_TOKEN: undefined } }, "evidence-unavailable"],
    [{ network: "error" }, "evidence-unavailable"],
    [{ network: "timeout" }, "evidence-unavailable"],
  ]) {
    const result = runObserver(t, options);
    assert.deepEqual(result.decision, wouldRun(reason));
    assert.equal(result.output, "");
  }
});

test("CLI fails closed when summary or output cannot be written", t => {
  for (const options of [{ summary: "missing" }, { summary: "directory" },
    { summary: "nonexistent" }, { output: "missing" }, { output: "directory" }, { output: "nonexistent" }]) {
    const result = runObserver(t, options);
    assert.deepEqual(result.decision, receipt(2, 32, 1));
    assert.equal(result.status, 1);
    assert.equal(result.output, "");
    if (options.output) assert.match(result.summary, /\/actions\/runs\/12\/attempts\/2\)/);
  }
});

test("stops issuing API reads when the evidence budget is exhausted", async () => {
  let requests = 0;
  const read = limitEvidenceReads(path => { requests++; return path; });
  for (let i = 0; i < 60; i++) await read("actions/runs/12");
  await assert.rejects(Promise.all([read("first"), read("over budget")]), /read limit/);
  assert.equal(requests, 61);
});

test("keeps the structured receipt and links its effective GitHub run attempt and job", async () => {
  const f = fixture();
  withRerun(f, true);
  const result = await decideMacRustShadow(f.input);
  const { line, summary } = formatShadowReport(result);
  assert.deepEqual(JSON.parse(line.slice(line.indexOf("{"))), receipt(2, 32, 1));
  assert.equal(summary.split("\n")[0], line);
  assert.match(summary, /\]\(https:\/\/github\.com\/YuriiMurha\/grooviq\/actions\/runs\/12\/attempts\/2\)/);
  assert.match(summary, /\]\(https:\/\/github\.com\/YuriiMurha\/grooviq\/actions\/runs\/12\/job\/32\)/);
});

test("reports a cache miss without linking a batch receipt", async () => {
  const { input } = fixture();
  input.npmCacheHit = "";
  const { line, summary } = formatShadowReport(await decideMacRustShadow(input));
  assert.deepEqual(JSON.parse(line.slice(line.indexOf("{"))), wouldRun("npm-cache-status-missing"));
  assert.equal(summary.trimEnd(), line);
});

test("accepts the exact full train landing and successful acquired macOS receipt", async () => {
  assert.deepEqual(await decideMacRustShadow(fixture().input), receipt(1, 31));
});

test("accepts the effective successful rerun that completed before the landing", async () => {
  const f = fixture();
  withRerun(f);
  f.attempts[2].updated_at = at("12:22:01");
  assert.deepEqual(await decideMacRustShadow(f.input), receipt(2, 32));
});

test("accepts carried execution only when a prior attempt proves the same successful job", async () => {
  const f = fixture();
  withRerun(f, true);
  assert.deepEqual(await decideMacRustShadow(f.input), receipt(2, 32, 1));
  f.jobs[1].jobs[0].runner_id++;
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("mac-job-unproven"));
});

test("rejects a carried job whose step receipts changed", async () => {
  const f = fixture();
  withRerun(f, true);
  const earlier = f.jobs[1].jobs[0];
  earlier.steps = structuredClone(earlier.steps);
  earlier.steps[0].completed_at = at("12:01:03");
  f.job.steps[0].completed_at = at("12:01:04");
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("mac-job-unproven"));
});

for (const [name, change] of [
  ["PR event", f => { f.run.event = "pull_request"; }],
  ["wrong ref", f => { f.run.head_branch = "main"; }],
  ["repository", f => { f.run.repository = { id: 555 }; }],
  ["fork", f => { f.run.head_repository = { id: 555 }; }],
  ["workflow ID", f => { f.run.workflow_id++; }],
  ["workflow path", f => { f.run.path = ".github/workflows/perf.yml"; }],
]) {
  test(`rejects batch identity from ${name}`, async () => {
    const f = fixture();
    change(f);
    assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("no-exact-batch"));
  });
}

test("rejects a matching-looking batch with a different actual Git tree", async () => {
  const f = fixture();
  f.batchCommit.tree.sha = otherTree;
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("no-exact-batch"));
});

for (const [name, change] of [
  ["main PR", f => { f.input.eventName = "pull_request"; }],
  ["main from a fork", f => { f.input.repoId = 555; }],
  ["wrong main ref", f => { f.input.ref = "refs/heads/main-copy"; }],
  ["Windows runner", f => { f.input.runnerOs = "Windows"; }],
  ["stale checkout", f => { f.input.checkoutSha = first; }],
  ["different event tip", f => { f.input.after = first; }],
  ["forced or otherwise unproven push", f => { f.input.regularPush = false; }],
]) {
  test(`ignores ${name} without querying GitHub`, async () => {
    const f = fixture();
    change(f);
    f.input.get = async () => assert.fail("out-of-scope input reached GitHub");
    assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("outside-main-macos-push"));
  });
}

test("requires local tree, push parent and canonical API main-run truth", async () => {
  for (const change of [
    f => { f.mainCommit.tree.sha = otherTree; },
    f => { f.input.before = base; },
    f => { f.mainRun.head_sha = first; },
    f => { f.mainRun.head_repository = { id: 555 }; },
    f => { f.mainRun.run_attempt = 2; },
  ]) {
    const f = fixture();
    change(f);
    assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("main-unproven"));
  }
});

for (const [rust, npm, reason] of [
  ["false", "true", "rust-cache-not-exact"], ["true", "false", "npm-cache-not-exact"],
  ["", "true", "rust-cache-status-missing"], ["true", undefined, "npm-cache-status-missing"],
  ["skipped", "true", "rust-cache-status-skipped"], ["true", "skipped", "npm-cache-status-skipped"],
  ["failure", "true", "rust-cache-status-failure"], ["true", "failure", "npm-cache-status-failure"],
  ["True", "true", "rust-cache-not-exact"], ["true", true, "npm-cache-not-exact"],
]) {
  test(`fails closed for cache inputs ${rust}/${String(npm)}`, async () => {
    const { input } = fixture();
    Object.assign(input, { rustCacheHit: rust, npmCacheHit: npm, get: async () => assert.fail("cache gate") });
    assert.deepEqual(await decideMacRustShadow(input), wouldRun(reason));
  });
}

for (const [name, change] of [
  ["skipped", f => { f.job.conclusion = "skipped"; }],
  ["wrong job", f => { f.job.name = "rust (windows-latest)"; }],
  ["missing", f => { f.jobs[1].jobs = []; f.jobs[1].total_count = 0; }],
  ["not acquired", f => { f.job.runner_id = 0; }],
  ["wrong runner", f => { f.job.labels = ["self-hosted", "macos-latest"]; }],
  ["wrong runner group", f => { f.job.runner_group_name = "Different runner group"; }],
  ["wrong run", f => { f.job.run_id = 13; }],
  ["wrong checkout head", f => { f.job.head_sha = first; }],
  ["old job", f => { f.job.run_attempt = 0; }],
  ["missing toolchain setup", f => { f.job.steps.splice(3, 1); }],
  ["skipped Rust cache setup", f => { f.job.steps[4].conclusion = "skipped"; }],
  ["missing RTSan", f => { f.job.steps = f.job.steps.filter(s => s.name !== "RealtimeSanitizer no_alloc"); }],
  ["skipped RTSan", f => { f.job.steps.find(s => s.name === "RealtimeSanitizer no_alloc").conclusion = "skipped"; }],
  ["failed RTSan", f => { f.job.steps.find(s => s.name === "RealtimeSanitizer no_alloc").conclusion = "failure"; }],
  ["wrong step order", f => { f.job.steps[4].number = f.job.steps[3].number; }],
  ["duplicate", f => { f.jobs[1].jobs.push({ ...f.job, id: 99 }); f.jobs[1].total_count++; }],
  ["truncated page", f => { f.jobs[1].total_count++; }],
  ["latest job mismatch", f => { f.currentJobs.jobs = [{ ...f.job, id: 77 }]; }],
]) {
  test(`rejects ${name} macOS job evidence`, async () => {
    const f = fixture();
    change(f);
    assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("mac-job-unproven"));
  });
}

test("rejects old or unrelated attempts, even if an earlier job passed", async () => {
  for (const change of [
    f => { f.run.status = "in_progress"; f.run.conclusion = null; },
    f => { f.run.updated_at = at("12:31:04"); },
    f => { f.attempts[2].updated_at = at("12:30:15"); },
    f => { f.attempts[2].updated_at = at("12:30:15"); f.run.updated_at = at("12:30:15"); },
    f => { f.attempts[2].head_sha = first; },
    f => { f.attempts[2].check_suite_id++; },
    f => { f.attempts[2].run_attempt = 1; },
    f => { f.routes.set("actions/runs/12", { ...f.run, run_attempt: 3 }); },
  ]) {
    const f = fixture();
    withRerun(f, true);
    change(f);
    assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("landing-attempt-unproven"));
  }
});

test("a fresh batch success supersedes a failed Mac execution without reading earlier attempts", async () => {
  for (const attempt of [9, 30]) {
    const f = fixture();
    withRerun(f, false, attempt);
    const failed = structuredClone(f.jobs[1].jobs[0]);
    const previous = f.attempts[attempt - 1];
    Object.assign(failed, { id: 33, run_attempt: attempt - 1, conclusion: "failure",
      started_at: previous.run_started_at, completed_at: previous.updated_at });
    failed.steps[6].conclusion = "failure";
    f.jobs[attempt - 1] = { total_count: 1, jobs: [failed] };
    const reads = [];
    const get = path => { reads.push(path); return f.input.get(path); };
    assert.deepEqual(await decideMacRustShadow({ ...f.input, get }), receipt(attempt, 32));
    assert.equal(reads.length, 13);
    assert.deepEqual(reads.filter(path => path.includes("/attempts/")), [
      `actions/runs/12/attempts/${attempt}`, `actions/runs/12/attempts/${attempt}/jobs?per_page=30`,
    ]);
    f.job.steps[6].conclusion = "failure";
    assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("mac-job-unproven"));
  }
});

test("a carry to attempt nine still needs an original success and every intervening run", async () => {
  for (const [make, decide] of [[fixture, decideMacRustShadow], [windowsFixture, decideWindowsRustShadow]]) {
    const f = make();
    withRerun(f, true, 9);
    assert.deepEqual(await decide(f.input), receipt(9, 32, 1));
    f.attempts[6].check_suite_id++;
    assert.equal((await decide(f.input)).decision, "would-run");
    f.attempts[6].check_suite_id--;
    f.jobs[1].jobs[0].conclusion = "failure";
    assert.equal((await decide(f.input)).decision, "would-run");
  }
});

test("a carried execution must not match two earlier attempts", async () => {
  const f = fixture();
  withRerun(f, true, 9);
  f.attempts[6] = { ...f.attempts[1], run_attempt: 6 };
  f.jobs[6] = { total_count: 1, jobs: [{ ...f.jobs[1].jobs[0], id: 33, run_attempt: 6 }] };
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("mac-job-unproven"));
});

function prependMembers(f, count) {
  const sha = n => n.toString(16).padStart(40, "0");
  let landed = f.firstCommit, synthetic = f.firstSynthetic;
  for (let n = 60; n > 60 - count; n--) {
    const number = n - (60 - count);
    const date = at(`12:29:0${number}`);
    const head = sha(n), squash = sha(n + 100), prefix = sha(n + 200);
    landed.parents = [{ sha: squash }];
    synthetic.parents = [{ sha: prefix }];
    landed = { ...f.firstCommit, sha: squash, parents: [{ sha: base }], tree: { sha: sha(n + 300) },
      committer: { ...f.firstCommit.committer, date } };
    synthetic = { ...f.firstSynthetic, sha: prefix, parents: [{ sha: base }], tree: { ...landed.tree },
      message: `Train squash of #${n}` };
    f.routes.set(`git/commits/${squash}`, landed);
    f.routes.set(`git/commits/${prefix}`, synthetic);
    f.routes.set(`pulls/${n}`, { ...f.firstPr, number: n, head: { ...f.firstPr.head, sha: head },
      merged_at: date, merge_commit_sha: squash });
    f.batchCommit.message = f.batchCommit.message.replace("Train-PR:", `Train-PR: ${n} ${head}\nTrain-PR:`);
  }
}

test("eight landed members and a carry from attempt one to thirty fit the read budget", async () => {
  const f = windowsFixture();
  prependMembers(f, 6);
  withRerun(f, true, 30);
  // Resolve concurrent requests together, without measuring host speed.
  let wave, rounds = 0, active = 0, peak = 0, reads = 0;
  const get = async path => {
    reads++;
    peak = Math.max(peak, ++active);
    wave ??= new Promise(resolve => setImmediate(() => {
      rounds++;
      wave = null;
      resolve();
    }));
    await wave;
    active--;
    return f.input.get(path);
  };
  assert.deepEqual(await decideWindowsRustShadow({ ...f.input, get }), receipt(30, 32, 1));
  assert.equal(reads, 61);
  assert.ok(rounds <= 20, `receipt needed ${rounds} sequential rounds`);
  assert.ok(peak <= 6, `receipt needed ${peak} concurrent reads`);
  f.routes.get("pulls/55").merge_commit_sha = main;
  assert.deepEqual(await decideWindowsRustShadow(f.input), wouldRun("landing-unproven"));
});

test("refuses a ninth member or a 31st batch attempt", async () => {
  const large = fixture();
  prependMembers(large, 7);
  assert.deepEqual(await decideMacRustShadow(large.input), wouldRun("landing-unproven"));
  const f = fixture();
  withRerun(f, false, 31);
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("landing-attempt-unproven"));
});

test("a newer push on the batch ref supersedes the candidate before main", async () => {
  const f = fixture();
  const newer = "b".repeat(40);
  f.runs.workflow_runs.push({ ...f.run, id: 13, head_sha: newer, created_at: at("12:29:00") });
  f.routes.set(`git/commits/${newer}`, { ...f.batchCommit, sha: newer, tree: { sha: otherTree } });
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("no-exact-batch"));
});

test("two push receipts for the same synthetic commit are ambiguous", async () => {
  const f = fixture();
  f.runs.workflow_runs.push({ ...f.run, id: 13 });
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("batch-superseded-or-ambiguous"));
});

test("two distinct batch heads created in the same second are ambiguous", async () => {
  const f = fixture();
  f.runs.workflow_runs.push({ ...f.run, id: 13, head_sha: first });
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("batch-superseded-or-ambiguous"));
});

test("an incomplete exact-head query cannot hide a second push receipt", async () => {
  const { input, run } = fixture();
  const get = input.get;
  input.get = path => path.includes("head_sha=") ? { total_count: 2, workflow_runs: [run] } : get(path);
  assert.deepEqual(await decideMacRustShadow(input), wouldRun("batch-superseded-or-ambiguous"));
});

test("the train may require a Mac without changing receipt membership", async () => {
  const f = fixture();
  const marked = f.batchCommit.message.replace("Train-Base:", "Train-Mac: required\n\nTrain-Base:");
  f.batchCommit.message = marked;
  assert.deepEqual(await decideMacRustShadow(f.input), receipt(1, 31));
  for (const invalid of ["Train-Mac: skip", "Train-Mac: required\n\nTrain-Mac: required"]) {
    f.batchCommit.message = marked.replace("Train-Mac: required", invalid);
    assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("landing-unproven"));
  }
  f.batchCommit.message = marked;
  f.job.conclusion = "skipped";
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("mac-job-unproven"));
});

test("rejects partial, manual/unproven and divergent train compositions", async () => {
  for (const change of [
    f => { f.batchCommit.message = f.batchCommit.message.split("\n").slice(0, -1).join("\n"); },
    f => { f.batchCommit.message = "ordinary commit"; },
    f => { f.firstSynthetic.tree.sha = otherTree; },
    f => { f.firstSynthetic.message = "Train squash of #62"; },
    f => { f.firstSynthetic.parents = [{ sha: first }]; },
    f => { f.firstPr.head.sha = approvedLast; },
    f => { f.firstPr.head.repo = { id: 555 }; },
    f => { f.firstPr.base.ref = "other-branch"; },
    f => { f.lastPr.merge_commit_sha = first; },
    f => { f.lastPr.merged_by.id = 502; },
    f => { f.firstCommit.verification.verified = false; },
    f => { f.firstCommit.verification.reason = "unknown_key"; },
    f => { f.firstCommit.committer.email = "signer@example.invalid"; },
    f => { f.firstPr.merged_at = at("12:31:01"); },
    f => { f.lastPr.merged_at = at("12:30:59"); },
  ]) {
    const f = fixture();
    change(f);
    assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("landing-unproven"));
  }
});

test("empty, malformed, oversized or unavailable evidence fails closed", async () => {
  for (const [get, reason] of [
    [async () => { throw Error("request rejected"); }, "evidence-unavailable"],
    [async () => null, "main-unproven"],
    [async (path, read) => path.startsWith("actions/workflows/") ? { total_count: 0, workflow_runs: [] } : read(path),
      "no-exact-batch"],
    [async (path, read) => path.startsWith("actions/workflows/") ? { total_count: 1, workflow_runs: [{}] } : read(path),
      "evidence-unavailable"],
    [async (path, read) => path.startsWith("actions/workflows/") ? { workflow_runs: Array(101).fill({}) } : read(path),
      "evidence-read-limit"],
  ]) {
    const { input } = fixture();
    const read = input.get;
    input.get = (path) => get(path, read);
    assert.deepEqual(await decideMacRustShadow(input), wouldRun(reason));
  }
});

function windowsFixture() {
  const f = fixture();
  f.input.runnerOs = "Windows";
  Object.assign(f.job, require("./ci-mac-guard-fixture.cjs").windowsJob(f.job));
  return f;
}

test("Windows proof rejects a different OS, missing cache, or incomplete native work", async () => {
  const f = windowsFixture();
  assert.deepEqual(await decideWindowsRustShadow(f.input), receipt(1, 31));
  assert.deepEqual(await decideMacRustShadow(f.input), wouldRun("outside-main-macos-push"));
  for (const patch of [{ runnerOs: "macOS" }, { rustCacheHit: "false" }, { npmCacheHit: "" },
    { checkoutTree: otherTree }, { ref: "refs/heads/merge-train/batch" }]) {
    assert.equal((await decideWindowsRustShadow({ ...f.input, ...patch })).decision, "would-run");
  }
  for (const name of ["Run workspace tests", "Run workspace doctests", "Verify Windows Python UTF-8 stdout and stderr",
    "Verify native semantic replays in the workspace Nextest report", "Run npm run build"]) {
    const step = f.job.steps.find(s => s.name === name);
    step.conclusion = "skipped";
    assert.deepEqual(await decideWindowsRustShadow(f.input), wouldRun("windows-job-unproven"), name);
    step.conclusion = "success";
  }
  withRerun(f, true);
  assert.deepEqual(await decideWindowsRustShadow(f.input), receipt(2, 32, 1));
  f.jobs[1].jobs[0].labels = ["macos-latest"];
  assert.deepEqual(await decideWindowsRustShadow(f.input), wouldRun("windows-job-unproven"));
});

test("Windows CLI observes a proven carried execution but never publishes a skip", t => {
  const env = { RUNNER_OS: "Windows", GROOVIQ_WINDOWS_RUST_RECEIPT_REUSE: "true" };
  for (const [network, guard, archive] of [
    ["ok", "pass", "read"], ["no-guard", "unproven", "not-read"], ["reader-error", "unproven", "reader-error"],
  ]) {
    const result = runObserver(t, { env, network });
    assert.equal(result.status, 0);
    assert.equal(result.receiptReads, 15);
    assert.deepEqual(result.decision, {
      ...receipt(2, 32, 1), guard, archive, eligible: network === "ok", appliedMode: "full",
    });
    assert.equal(result.output, "");
    assert.match(result.summary, /Windows Rust shadow/);
  }
  const unwritable = runObserver(t, { env, summary: "directory" });
  assert.equal(unwritable.status, 0);
  assert.equal(unwritable.decision.guard, "pass");
  assert.equal(unwritable.output, "");
  const miss = runObserver(t, { env: { ...env, RUST_CACHE_HIT: "false" } });
  assert.equal(miss.decision.guard, "not-checked");
  assert.equal(miss.decision.eligible, false);
  const failed = runObserver(t, { env: { ...env, RECEIPT_REUSE_READY: "false" } });
  assert.equal(failed.decision.eligible, false);
  assert.equal(failed.output, "");
});
