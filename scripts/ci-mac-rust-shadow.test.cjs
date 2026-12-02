const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { join } = require("node:path");
const test = require("node:test");
const { decideMacRustShadow, formatShadowReport, limitEvidenceReads, REQUIRED_STEPS } =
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
      "Run ./.github/actions/setup-ui-node", "Run workspace tests", "Run workspace doctests",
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

test("the receipt's ordered step names agree with ci.yml", () => {
  const workflow = join(__dirname, "../.github/workflows/ci.yml");
  const steps = JSON.parse(execFileSync("ruby", ["-rjson", "-rpsych", "-e",
    "puts JSON.generate(Psych.safe_load(File.read(ARGV[0]), aliases: true).fetch('jobs').fetch('rust-macos').fetch('steps'))",
    workflow], { encoding: "utf8", timeout: 5000 }));
  const names = ["Set up job", ...steps.map(step => step.name ?? `Run ${step.uses ?? step.run.split("\n")[0]}`),
    "Complete job"];
  let previous = -1;
  for (const step of REQUIRED_STEPS) {
    const index = names.indexOf(step);
    assert.ok(index > previous && names.lastIndexOf(step) === index, `Missing, duplicate or reordered CI step: ${step}`);
    previous = index;
  }
});

test("stops issuing API reads when the evidence budget is exhausted", () => {
  let requests = 0;
  const read = limitEvidenceReads(path => { requests++; return path; });
  for (let i = 0; i < 24; i++) assert.equal(read("actions/runs/12"), "actions/runs/12");
  assert.throws(() => read("actions/runs/12"), /read limit/);
  assert.equal(requests, 24);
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

test("rejects an otherwise successful attempt beyond the supported range", async () => {
  const f = fixture();
  withRerun(f, false, 5);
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
