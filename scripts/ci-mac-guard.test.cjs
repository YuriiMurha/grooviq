const assert = require("node:assert/strict");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { githubReads, readAudit, failureReason, AuditFailure } = require("./ci-mac-guard.cjs");
const { fixture, at, now, tree, base, list, ci, full, guards, workflow, artifact } =
  require("./ci-mac-guard-fixture.cjs");

test("a completed batch on the previous main tip can authorize the first landing", async () => {
  const f = fixture();
  const audit = await f.produce();
  assert.equal(audit.records[0].job, 32);
  assert.equal(audit.records[0].attempt, 2);
  assert.equal(audit.records[0].tree, tree);
  assert.equal(audit.records[0].result, "full");
  f.publish(audit);
  assert.equal(await f.approve(), true);
});

function supersededFixture(windows = false) {
  const f = fixture({ windows });
  const sha = "a".repeat(40);
  const old = { ...f.mainRun, id: 77, head_sha: sha, head_commit: { id: sha, tree_id: tree },
    created_at: at("11:30:00"), updated_at: at("11:31:00"), status: "completed", conclusion: "success" };
  const jobs = ["changes", "rust (macos-latest)", "rust (windows-latest)", "ui", "dsp-wasm32", "e2e-browser", "e2e"]
    .map((name, i) => ({ name, id: 200 + i, run_id: old.id, run_attempt: 1, head_sha: sha,
      status: "completed", conclusion: i ? "skipped" : "success", completed_at: old.updated_at,
      runner_id: i ? null : 42, steps: i ? [] : [
        { name: "Skip superseded main push", status: "completed", conclusion: "success" },
      ] }));
  const page = { total_count: jobs.length, jobs };
  f.routes[ci] = list([f.run, old]);
  f.routes["actions/runs/77/attempts/1/jobs?per_page=30"] = page;
  function install(audit) {
    f.publish(audit);
    f.routes[ci] = list([f.mainRun, f.run, old]);
  }
  return { ...f, old, jobs, page, install };
}

test("a proven superseded main push is neutral for both policies and never replaces the batch", async () => {
  for (const windows of [false, true]) {
    const f = supersededFixture(windows);
    const audit = await f.produce();
    assert.equal(audit.records.find(r => r.id === f.old.id).result, "superseded");
    assert.equal(audit.windows[f.old.id].result, "superseded");
    f.install(audit);
    assert.equal(await f.approve(), true);
    f.jobs[0].id = 777;
    assert.equal(await f.approve(), false, "the selector job changed after the audit");
    f.jobs[0].id = 200;
    f.job.runner_id = 0;
    assert.equal(await f.approve(), false);
    f.job.runner_id = 41;
    f.jobs[0].steps[0].conclusion = "skipped";
    assert.equal(await f.approve(), false);
    f.jobs[0].steps[0].conclusion = "success";
    f.install({ ...audit, records: audit.records.filter(r => r.id === f.old.id) });
    assert.equal(await f.approve(), false);
  }
});

test("supersession requires an unambiguous selector and no execution of any dependent job", async () => {
  const f = supersededFixture();
  const [selector, mac, win, ui] = f.jobs;
  for (const [object, change] of [
    [f.old, { head_branch: "merge-train/batch" }], [f.old, { conclusion: "failure" }],
    [selector, { runner_id: 0 }], [selector, { conclusion: "failure" }], [selector, { steps: [] }],
    [selector, { steps: [...selector.steps, ...selector.steps] }],
    [selector.steps[0], { name: "other" }], [selector.steps[0], { conclusion: "skipped" }],
    [mac, { runner_id: 1 }], [win, { runner_name: "assigned" }], [ui, { steps: [{}] }],
    [ui, { conclusion: "failure" }], [ui, { conclusion: "success" }], [ui, { status: "queued" }],
    [ui, { run_attempt: 2 }], [ui, { run_id: f.run.id }], [ui, { head_sha: f.run.head_sha }],
    [ui, { completed_at: at("11:29:59") }], [ui, { completed_at: at("11:31:01") }],
    [ui, { name: "changes" }], [ui, { id: mac.id }], [ui, { id: 0 }], [ui, { steps: { length: 0 } }],
    [selector, { steps: [...selector.steps, { name: "other", status: "queued", conclusion: "skipped" }] }],
    [f.page, { jobs: [selector], total_count: 1 }],
  ]) {
    const saved = { ...object };
    Object.assign(object, change);
    assert.equal((await f.produce()).records.find(r => r.id === f.old.id).result, "fail", JSON.stringify(change));
    for (const key of Object.keys(change)) if (!Object.hasOwn(saved, key)) delete object[key];
    Object.assign(object, saved);
  }
  f.old.run_attempt = 2;
  for (const job of f.jobs) job.run_attempt = 2;
  f.routes["actions/runs/77/attempts/2/jobs?per_page=30"] = f.page;
  assert.equal((await f.produce()).records.find(r => r.id === f.old.id).result, "fail");
});

test("a successful skip marker and an executed native job cannot become full proof", async () => {
  for (const windows of [false, true]) {
    const f = supersededFixture(windows);
    const job = f.jobs.find(j => j.name === f.job.name);
    Object.assign(job, f.job, { id: job.id, run_id: f.old.id, run_attempt: 1, head_sha: f.old.head_sha,
      started_at: at("11:30:01"), completed_at: f.old.updated_at });
    const result = async () => {
      const audit = await f.produce();
      return windows ? audit.windows[f.old.id].result : audit.records.find(r => r.id === f.old.id).result;
    };
    assert.equal(await result(), "fail");
    f.jobs[0].steps[0].conclusion = "skipped";
    assert.equal(await result(), "full");
  }
});

test("supersession is independent of skipped job names and requires a complete page", async () => {
  const f = supersededFixture();
  for (const job of f.jobs.slice(1)) job.name = "Renamed " + job.id;
  f.install(await f.produce());
  assert.equal(await f.approve(), true);
  f.page.total_count++;
  assert.equal(await f.approve(), false);
});

test("a superseded audit needs a first main attempt, a selector and agreement between platforms", async () => {
  const f = supersededFixture();
  const audit = await f.produce();
  f.publish(audit);
  assert.deepEqual(await readAudit(f.api, f.guard, now), audit);
  for (const change of [
    { branch: "merge-train/batch" }, { attempt: 2 }, { selector: undefined },
    { workflow: 440145410 }, { jobConclusion: "skipped" },
  ]) {
    const bad = structuredClone(audit);
    Object.assign(bad.records.find(r => r.id === f.old.id), change);
    f.publish(bad);
    await assert.rejects(readAudit(f.api, f.guard, now), /unproven audit/);
  }
  for (const [id, result] of [[f.old.id, "fail"], [f.run.id, "superseded"]]) {
    const bad = structuredClone(audit);
    bad.windows[id].result = result;
    f.publish(bad);
    await assert.rejects(readAudit(f.api, f.guard, now), /unproven audit/);
  }
});

test("the guard needs a real RTSan pass on both the batch and same-tree full verification", async () => {
  const f = fixture();
  f.routes[full] = list([f.canary]);
  // The fixture starts with a shared step list. Change only one job at a time.
  f.fullJob.steps = structuredClone(f.fullJob.steps);
  f.publish(await f.produce());
  assert.equal(await f.approve(), true);
  for (const job of [f.job, f.fullJob]) {
    const steps = job.steps;
    job.steps = steps.filter(s => s.name !== "RealtimeSanitizer no_alloc");
    assert.equal(await f.approve(), false, job.name);
    job.steps = steps;
  }
});

async function mainRetry(attempt = 2, recordedAttempt = attempt - 1, options) {
  const f = fixture(options);
  const prior = [];
  for (let n = 1; n < attempt; n++) {
    const path = `actions/runs/11/attempts/${n}`;
    const run = { ...f.mainRun, run_attempt: n, status: "completed", conclusion: "failure",
      created_at: at("12:22:01"), updated_at: at(`12:22:0${n + 1}`) };
    const job = { id: 100 + n, name: f.job.name, run_id: 11, run_attempt: n, head_sha: run.head_sha,
      labels: f.job.labels, status: "completed", conclusion: "cancelled", runner_id: 0,
      runner_name: "", steps: [] };
    const page = { total_count: 1, jobs: [job] };
    f.routes[path] = run;
    f.routes[`${path}/jobs?per_page=30`] = page;
    prior.push({ run, job, page, path });
  }
  if (recordedAttempt !== null) {
    f.context.upstream = prior[recordedAttempt - 1].run;
    f.routes[ci] = list([f.context.upstream, f.run]);
  }
  const audit = await f.produce();
  f.mainRun.run_attempt = attempt;
  f.mainRun.created_at = at("12:22:01");
  f.publish(audit);
  return { ...f, prior, audit };
}

test("main retry accepts a proven lost job with or without its guard record", async () => {
  for (const recordedAttempt of [1, null]) {
    const f = await mainRetry(2, recordedAttempt);
    assert.deepEqual(f.audit.records.map(r => [r.id, r.result]),
      recordedAttempt ? [[11, "fail"], [12, "full"]] : [[12, "full"]]);
    assert.equal(await f.approve(), true);
    f.prior[0].job.runner_id = null;
    assert.equal(await f.approve(), true);
  }
});

test("main attempt 3 can use an audit that recorded attempt 1 while still proving attempt 2", async () => {
  const f = await mainRetry(3, 1);
  assert.deepEqual(f.audit.records.filter(r => r.id === f.mainRun.id).map(r => r.attempt), [1]);
  assert.equal(await f.approve(), true);
  f.prior[1].job.runner_id = 42;
  assert.equal(await f.approve(), false);
});

test("main retry checks every earlier attempt up to the existing limit", async () => {
  const f = await mainRetry(4);
  const reads = [];
  const get = f.api.get;
  f.api.get = path => {
    if (path.startsWith("actions/runs/11/attempts/")) reads.push(path);
    return get(path);
  };
  assert.equal(await f.approve(), true);
  assert.deepEqual(reads.sort(), f.prior.flatMap(({ path }) => [path, `${path}/jobs?per_page=30`]).sort());
  for (const { job } of f.prior) {
    job.runner_id = 42;
    assert.equal(await f.approve(), false);
    job.runner_id = 0;
  }
  const over = await mainRetry(5);
  assert.equal(await over.approve(), false);
});

test("main retry rejects started, failed, malformed or misattributed Mac jobs without an audit record", async () => {
  const f = await mainRetry(2, null);
  const { job, page, run, path } = f.prior[0];
  for (const patch of [
    { runner_id: 42 }, { runner_name: "assigned" }, { runner_id: undefined }, { runner_id: "0" },
    { steps: [{}] }, { steps: undefined }, { conclusion: "failure" }, { conclusion: "success" },
    { status: "in_progress" }, { id: null }, { run_id: 12 }, { run_attempt: 2 },
    { head_sha: base }, { labels: ["windows-latest"] },
  ]) {
    page.jobs = [{ ...job, ...patch }];
    assert.equal(await f.approve(), false, Object.keys(patch).join());
  }
  const unrelated = { ...job, id: 102, name: "bench (macos-latest)" };
  page.jobs = [unrelated, job];
  page.total_count = 2;
  assert.equal(await f.approve(), true);
  for (const jobs of [[], [unrelated], [job, { ...job, id: 102 }]]) {
    page.jobs = jobs;
    page.total_count = jobs.length;
    assert.equal(await f.approve(), false);
  }
  page.jobs = [job];
  assert.equal(await f.approve(), false, "truncated page");
  page.total_count = 1;
  for (const patch of [{ id: 12 }, { run_attempt: 2 }, { head_sha: base }, { head_branch: "topic" },
    { check_suite_id: 999 }, { conclusion: "success" }, { head_commit: { id: base, tree_id: tree } },
    { status: "in_progress" }, { head_repository: { id: 1 } }, { head_commit: { id: run.head_sha, tree_id: base } }]) {
    f.routes[path] = { ...run, ...patch };
    assert.equal(await f.approve(), false);
  }
  delete f.routes[path];
  assert.equal(await f.approve(), false);
  f.routes[path] = run;
  assert.equal(await f.approve(), true);
  delete f.routes[`${path}/jobs?per_page=30`];
  assert.equal(await f.approve(), false);
});

test("a proven cancellation survives a one-second difference between run list and attempt timestamps", async () => {
  const f = await mainRetry();
  assert.equal(f.audit.records[0].updated, at("12:22:02"));
  f.prior[0].run.updated_at = at("12:22:03");
  assert.equal(await f.approve(), true);
});

test("only the update time may differ on an earlier no-runner record", async () => {
  const f = await mainRetry();
  const [lost, batch] = f.audit.records;
  f.publish({ ...f.audit, records: [{ ...lost, updated: at("12:22:05") }, batch] });
  assert.equal(await f.approve(), true);
  for (const patch of [{ job: 102 }, { jobConclusion: "failure" }, { attempt: 2 }, { tree: base },
    { status: "in_progress" }, { conclusion: "cancelled" }, { workflow: 440145410 }, { event: "schedule" },
    { result: "full" }, { sha: base }, { branch: "merge-train/batch" }, { id: 55 }]) {
    f.publish({ ...f.audit, records: [{ ...lost, ...patch }, batch] });
    assert.equal(await f.approve(), false, Object.keys(patch).join());
  }
  f.publish(f.audit);
  assert.equal(await f.approve(), true);
  f.prior[0].job.steps = [{ name: "Run workspace tests", conclusion: "failure" }];
  assert.equal(await f.approve(), false, "a recorded cancellation cannot override live steps");
  f.prior[0].job.steps = [];
  f.routes[full] = list([f.canary]);
  f.canary.conclusion = "failure";
  assert.equal(await f.approve(), false);
});

test("main retry requires the audited same-tree canary job to remain green", async () => {
  const f = await mainRetry();
  f.routes[ci] = list([f.prior[0].run, f.run]);
  f.routes[full] = list([f.canary]);
  const audit = await f.produce();
  assert.equal(audit.records.find(r => r.id === f.canary.id).result, "full");
  f.publish(audit);
  assert.equal(await f.approve(), true);
  f.fullJob.conclusion = "failure";
  assert.equal(await f.approve(), false);
});

test("a newer main attempt at the final read withdraws retry authorization", async () => {
  const f = await mainRetry();
  let reads = 0;
  const get = f.api.get;
  f.api.get = async path => {
    const result = await get(path);
    if (path.startsWith(ci + "?") && ++reads === 2) result.workflow_runs[0].run_attempt++;
    return result;
  };
  assert.equal(await f.approve(), false);
  assert.equal(reads, 2);
});

test("scheduled reconciliation recovers missing delivery and qualifies the new full attempt", async () => {
  const f = fixture();
  f.guard.event = f.context.event = "schedule";
  delete f.context.upstream;
  f.routes[full] = list([f.canary]);
  f.canary.created_at = "2026-11-30T12:00:00Z";
  f.canary.event = "workflow_dispatch";
  f.publish(await f.produce());
  assert.equal(await f.approve(), true);
  f.canary.run_attempt++;
  assert.equal(await f.approve(), false);
  f.fullJob.run_attempt++;
  f.routes["actions/runs/60/attempts/2/jobs?per_page=30"] = { total_count: 1, jobs: [f.fullJob] };
  f.publish(await f.produce());
  assert.equal(await f.approve(), true);
});

test("a red native result on a reused tree persists in the audit even after missed delivery", async () => {
  const f = fixture();
  f.mainRun.status = "completed";
  f.mainRun.conclusion = "success";
  f.mainRun.updated_at = at("12:21:30");
  f.mainRun.created_at = at("12:00:05");
  const reused = { ...structuredClone(f.job), id: 36, run_id: 11, run_attempt: 1, head_sha: f.mainRun.head_sha };
  for (const step of reused.steps.filter(s => s.name.startsWith("Run workspace"))) step.conclusion = "skipped";
  f.routes["actions/runs/11/attempts/1/jobs?per_page=30"] = { total_count: 1, jobs: [reused] };
  f.routes[ci] = list([f.mainRun, f.run]);
  f.routes[full] = list([f.canary]);
  f.canary.conclusion = f.fullJob.conclusion = "failure";
  const audit = await f.produce();
  assert.equal(audit.records.find(r => r.id === 11).result, "reused");
  assert.equal(audit.records.find(r => r.id === 60).result, "fail");
  assert.equal(audit.records.find(r => r.id === 60).job, 61);
  f.publish(audit);
  assert.equal(await f.approve(), false);
});

test("a failed native job cannot pass on the strength of the enclosing workflow", async () => {
  const f = fixture();
  f.routes[full] = list([f.canary]);
  f.fullJob.conclusion = "failure";
  f.publish(await f.produce());
  assert.equal(await f.approve(), false);
});

test("a superseded failure audits only the completed live retry", async () => {
  const f = fixture();
  Object.assign(f.context.upstream, { run_attempt: 1, conclusion: "failure", updated_at: at("12:01:00") });
  const audit = await f.produce();
  assert.deepEqual(audit.records.map(r => [r.id, r.attempt, r.job, r.result]), [[12, 2, 32, "full"]]);
  f.publish(audit);
  assert.equal(await f.approve(), true);
});

test("a queued batch retry contributes no proof and does not interrupt reconciliation", async () => {
  const f = fixture();
  Object.assign(f.context.upstream, { run_attempt: 1, conclusion: "failure", updated_at: at("12:01:00") });
  Object.assign(f.run, { status: "queued", conclusion: null });
  delete f.routes["actions/runs/12/attempts/2/jobs?per_page=30"];
  f.routes[full] = list([f.canary]);
  const audit = await f.produce();
  assert.deepEqual(audit.records.map(r => [r.id, r.result]), [[60, "full"]]);
  f.publish(audit);
  assert.equal(await f.approve(), false);
});

test("a superseding unfinished same-tree canary still blocks a proven batch", async () => {
  for (const status of ["queued", "in_progress"]) {
    const f = fixture();
    f.context.upstream = { ...f.canary, conclusion: "failure" };
    Object.assign(f.canary, { run_attempt: 2, status, conclusion: null });
    f.routes[full] = list([f.canary]);
    const audit = await f.produce();
    assert.deepEqual(audit.records.map(r => [r.id, r.result]), [[12, "full"]]);
    f.publish(audit);
    assert.equal(await f.approve(), false);
    f.routes[full] = list([]);
    assert.equal(await f.approve(), true);
  }
});

function changingCanary(patch, ...replies) {
  const f = fixture();
  f.context.upstream = { ...f.canary, conclusion: "failure" };
  Object.assign(f.canary, f.context.upstream, patch);
  f.routes[full] = list([f.canary]);
  const get = f.api.get;
  const reads = [];
  f.api.get = async path => {
    if (path !== "actions/runs/60") return get(path);
    reads.push(path);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply && structuredClone({ ...f.context.upstream, ...reply });
  };
  return { ...f, reads };
}

test("a same-attempt change can settle back to the exact completion", async () => {
  for (const patch of [{ updated_at: at("12:22:01") }, { conclusion: "success" }, { status: "queued" }]) {
    const f = changingCanary(patch, {});
    const audit = await f.produce();
    assert.equal(f.reads.length, 1);
    assert.deepEqual(audit.records.map(r => [r.id, r.result]), [[60, "fail"], [12, "full"]]);
    assert.equal(audit.records[0].updated, f.context.upstream.updated_at);
    assert.equal(audit.records[0].conclusion, "failure");
  }
});

test("a changed completion that settles to a finished retry audits only the newer job", async () => {
  const f = changingCanary({ conclusion: "success" }, { status: "queued", conclusion: null },
    { run_attempt: 2, conclusion: "success", updated_at: at("12:23:00") });
  delete f.routes["actions/runs/60/attempts/1/jobs?per_page=30"];
  f.routes["actions/runs/60/attempts/2/jobs?per_page=30"] =
    { total_count: 1, jobs: [{ ...f.fullJob, id: 62, run_attempt: 2 }] };
  const audit = await f.produce();
  assert.equal(f.reads.length, 2);
  assert.deepEqual(audit.records.map(r => [r.id, r.attempt, r.job, r.result]),
    [[60, 2, 62, "full"], [12, 2, 32, "full"]]);
});

test("a changed completion that settles to an unfinished retry cannot authorize its tree", async () => {
  for (const status of ["queued", "in_progress"]) {
    const retry = { status, conclusion: null, run_attempt: 2 };
    const f = changingCanary({ updated_at: at("12:22:01") }, retry);
    delete f.routes["actions/runs/60/attempts/1/jobs?per_page=30"];
    const audit = await f.produce();
    assert.equal(f.reads.length, 1);
    assert.deepEqual(audit.records.map(r => r.id), [12]);
    f.publish(audit);
    Object.assign(f.canary, retry);
    assert.equal(await f.approve(), false);
    f.routes[full] = list([]);
    assert.equal(await f.approve(), true);
  }
});

test("a persistent same-attempt change exhausts exactly two direct reads", async () => {
  const f = changingCanary({ status: "queued" }, { conclusion: "success" },
    { updated_at: at("12:22:02") }, {});
  await assert.rejects(f.produce(), { message: "unproven audit: completion did not settle" });
  assert.equal(f.reads.length, 2);
});

test("completion rechecks reject missing, regressed, unreadable and changed sources immediately", async () => {
  for (const [reply, reason] of [
    [null, "completion missing"], [new Error("private API data"), "completion read"],
    [{ run_attempt: 1 }, "completion attempt regressed"],
    [{ created_at: at("11:59:59") }, "completion identity"],
    [{ updated_at: at("11:59:59") }, "completion stamp"],
    [{ status: undefined }, "completion stamp"],
    [{ run_attempt: 3, status: 1 }, "completion stamp"],
    [{ conclusion: undefined }, "completion stamp"],
    [{ run_attempt: 3, conclusion: {} }, "completion stamp"],
    ...[{ id: 61 }, { head_sha: base }, { event: "workflow_dispatch" }, { head_branch: "topic" },
      { repository: { id: 1 } }, { head_repository: { id: 1 } }, { path: "other.yml" },
      { workflow_id: 419584594 }, { head_commit: { id: base, tree_id: tree } },
      { head_commit: { id: "8".repeat(40), tree_id: base } }].map(patch =>
      [{ run_attempt: 3, ...patch }, "completion identity"]),
  ]) {
    const f = changingCanary({ status: "queued" }, reply, {});
    f.context.upstream.run_attempt = f.canary.run_attempt = 2;
    await assert.rejects(f.produce(), { message: `unproven audit: ${reason}` });
    assert.equal(f.reads.length, 1);
  }
});

test("an exact completion or already newer attempt requires no direct read", async () => {
  for (const patch of [{}, { run_attempt: 2, status: "queued", conclusion: null }]) {
    const f = changingCanary(patch);
    await f.produce();
    assert.equal(f.reads.length, 0);
  }
});

test("an invalid completion event cannot be repaired by a direct read", async () => {
  for (const patch of [{ status: "queued" }, { conclusion: null }, { updated_at: "invalid" }]) {
    const f = changingCanary({}, {});
    Object.assign(f.context.upstream, patch);
    await assert.rejects(f.produce(), { message: "unproven audit: completion event" });
    assert.equal(f.reads.length, 0);
  }
});

test("a missing, regressed or different listed source cannot be repaired by a direct read", async () => {
  for (const [patch, reason] of [
    [{ id: 61 }, "completion missing"],
    [{ run_attempt: 1 }, "completion attempt regressed"],
    [{ event: "workflow_dispatch" }, "completion identity"],
    [{ status: undefined }, "completion stamp"],
    [{ conclusion: false }, "completion stamp"],
  ]) {
    const f = changingCanary({ run_attempt: 2, ...patch }, {});
    f.context.upstream.run_attempt = 2;
    await assert.rejects(f.produce(), { message: `unproven audit: ${reason}` });
    assert.equal(f.reads.length, 0);
  }
});

test("a higher attempt cannot supersede a different or noncanonical source", async () => {
  for (const patch of [
    { id: 123 }, { head_sha: base }, { head_branch: "main" }, { repository: { id: 1 } },
    { status: "in_progress" }, { run_attempt: 0 }, { run_attempt: "1" },
  ]) {
    const f = fixture();
    Object.assign(f.context.upstream, { run_attempt: 1 }, patch);
    await assert.rejects(f.produce(), /unproven audit/);
  }
  const f = fixture();
  f.context.upstream = { ...f.canary, event: "workflow_dispatch" };
  f.canary.run_attempt = 2;
  f.routes[full] = list([f.canary]);
  await assert.rejects(f.produce(), { message: "unproven audit: completion identity" });
});

test("reconciliation identifies the failing stage without disclosing API errors", async () => {
  for (const [path, reason] of [
    [workflow, "guard workflow"], ["actions/runs/50", "guard run"],
    [ci, "source history read"], [full, "source history read"], ["actions/runs/12/attempts/2/jobs", "job evidence"],
  ]) {
    const f = fixture();
    const get = f.api.get;
    f.api.get = async request => {
      if (request.split("?")[0] === path) throw Error("sensitive API data and token");
      return get(request);
    };
    await assert.rejects(f.produce(), error => {
      assert.ok(error instanceof AuditFailure);
      assert.equal(failureReason(error), `unproven audit: ${reason}`);
      return true;
    });
  }
  const f = fixture();
  f.context.upstream.id = 123;
  await assert.rejects(f.produce(), { message: "unproven audit: completion missing" });
  f.context.sha = tree;
  await assert.rejects(f.produce(), { message: "unproven audit: producer identity" });
});

test("source history diagnostics distinguish read, page, identity and tree failures without exposing payloads", async () => {
  for (const [label, change] of [
    ["read", () => { throw new AuditFailure("private response"); }],
    ["pages", page => { page.total_count++; }],
    ["pages", (page, rows) => { page.workflow_runs[0] = rows[99]; }],
    ["pages", page => { page.workflow_runs.length = 0; }],
    ["identity", page => { page.workflow_runs[0].head_repository.id = 1; }],
    ["identity", page => { page.workflow_runs[0].path = "private workflow path"; }],
    ["commit/tree", page => { delete page.workflow_runs[0].head_commit; }],
    ["commit/tree", page => { page.workflow_runs[0].head_commit.tree_id = "private response"; }],
  ]) {
    const f = fixture();
    f.publish(await f.produce());
    const unrelated = { ...f.run, head_sha: base, head_commit: { id: base, tree_id: base } };
    const rows = [f.mainRun, f.run, ...olderRuns(unrelated, 99)];
    f.routes[ci] = list(rows);
    assert.equal(await f.approve(), true);
    const get = f.api.get;
    f.api.get = async path => {
      const page = await get(path);
      if (path.startsWith(ci + "?") && path.endsWith("&page=2")) change(page, rows);
      return page;
    };
    await assert.rejects(f.produce(), error => {
      assert.equal(failureReason(error), `unproven audit: source history ${label}`);
      return true;
    });
    assert.equal(await f.approve(), false);
  }
});

test("source history limit identifies the filtered row cap and the full history page bound", async () => {
  for (const [key, count] of [[ci, 1000], [full, 2401]]) {
    const f = fixture();
    f.publish(await f.produce());
    f.routes[key] = key === ci ? list([f.mainRun, f.run, ...olderRuns(f.run, count - 2)])
      : list(olderRuns(f.canary, count));
    f.context.histories = new Map();
    await assert.rejects(f.produce(), { message: "unproven audit: source history limit" });
    assert.deepEqual([...f.context.histories.values()], [
      key === ci ? "CI pushes (72h) 1000/1000 (limit exhausted)" : "full Mac (72h) 2400/2400 (limit exhausted)",
    ]);
    assert.equal(await f.approve(), false);
  }
});

test("unexpected errors cannot expose event paths in the guard log", () => {
  assert.equal(failureReason(new Error("sensitive API data")), "invalid guard context");
  const result = spawnSync(process.execPath, [require.resolve("./ci-mac-guard.cjs")], {
    encoding: "utf8",
    env: {
      GITHUB_REPOSITORY: "YuriiMurha/grooviq", GITHUB_REF: "refs/heads/main",
      GITHUB_EVENT_PATH: `${__filename}/sensitive-event-path`,
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /invalid guard context/);
  assert.doesNotMatch(result.stderr, /sensitive-event-path/);
});

test("completion requires a canonical source, no attempt regression and an exact same-attempt stamp", async () => {
  for (const patch of [
    { repository: { id: 1 } }, { head_repository: { id: 1 } }, { event: "pull_request" },
    { head_branch: "feature" }, { workflow_id: 5 }, { path: "other.yml" }, { run_attempt: 3 },
    { conclusion: "failure" }, { updated_at: at("12:01:00") },
    { head_sha: base }, { status: "in_progress" }, { id: 123 },
  ]) {
    const f = fixture();
    Object.assign(f.context.upstream, patch);
    await assert.rejects(f.produce(), /unproven audit/);
  }
  for (const source of ["main", "full"]) {
    const f = fixture();
    const r = source === "main" ? f.mainRun : f.canary;
    Object.assign(r, { status: "completed", conclusion: "failure" });
    f.context.upstream = r;
    if (source === "main") f.routes[ci] = list([r, f.run]);
    else f.routes[full] = list([r]);
    f.routes[`actions/runs/${r.id}/attempts/1/jobs?per_page=30`] = { total_count: 0, jobs: [] };
    assert.equal((await f.produce()).records[0].result, "fail");
  }
});

for (const [label, change] of [
  ["missing producer", f => { f.routes[guards] = list([]); }],
  ["wrong guard workflow", f => { f.routes[workflow].id = 98; }],
  ["wrong guard path", f => { f.guard.path = "other.yml"; }],
  ["non-default branch", f => { f.guard.head_branch = "topic"; }],
  ["unrelated base", f => { f.guard.head_sha = "4".repeat(40); }],
  ["wrong event", f => { f.guard.event = "push"; }],
  ["wrong repository", f => { f.guard.repository = { id: 1 }; }],
  ["fork", f => { f.guard.head_repository = { id: 1 }; }],
  ["failed producer", f => { f.guard.conclusion = "failure"; }],
  ["producer rerun", f => { f.guard.run_attempt++; }],
  ["newer queued audit", f => { f.routes[guards] = list([{ ...f.guard, id: 49,
    created_at: at("12:30:00"), updated_at: at("12:30:00"), status: "queued" }, f.guard]); }],
  ["overlapping older rerun", f => { f.routes[guards] = list([f.guard, { ...f.guard, id: 49,
    created_at: at("11:30:00"), updated_at: at("12:30:00"), run_attempt: 2 }]); }],
  ["ambiguous latest", f => { f.routes[guards] = list([f.guard, { ...f.guard, id: 51 }]); }],
  ["expired", f => { f.file.expired = true; }],
  ["missing file", f => { delete f.routes[artifact]; }],
  ["wrong artifact attempt", f => { f.file.name = "mac-audit-50-2"; }],
  ["wrong artifact owner", f => { f.file.workflow_run.id++; }],
  ["wrong artifact digest", f => { f.file.digest = "sha256:wrong"; }],
  ["duplicate artifacts", f => { f.routes[artifact].total_count++; }],
  ["missing canary ref", f => { delete f.canary.head_branch; f.routes[full] = list([f.canary]); }],
  ["missing CI event", f => { delete f.run.event; }],
  ["truncated page", f => { f.routes[full].total_count++; }],
  ["unreadable", f => { f.api.download = async () => { throw Error("offline"); }; }],
  ["new main attempt without prior job evidence", f => { f.mainRun.run_attempt++; }],
  ["new batch attempt", f => { f.run.run_attempt++; }],
  ["wrong live tree", f => { f.run.head_commit.tree_id = base; }],
  ["unassessed same-tree canary", f => { f.routes[full] = list([f.canary]); }],
  ["older run newly red", f => { f.canary.created_at = "2026-11-30T12:00:00Z";
    f.canary.updated_at = at("12:31:59"); f.canary.conclusion = "failure"; f.routes[full] = list([f.canary]); }],
  ["pending dispatch", f => { f.canary.status = "queued"; f.canary.event = "workflow_dispatch";
    f.routes[full] = list([f.canary]); }],
]) {
  test(`full fallback for ${label}`, async () => {
    const f = fixture();
    f.publish(await f.produce());
    change(f);
    assert.equal(await f.approve(), false);
  });
}

test("stale, malformed, oversized and mismatched records never authorize reuse", async () => {
  const f = fixture();
  const audit = await f.produce();
  f.publish(audit);
  assert.equal(await f.approve(now + 3600_000), false);
  for (const bad of [
    "{", JSON.stringify(audit) + " ".repeat(65536), { ...audit, auditedAt: now + 1 },
    { ...audit, repo: 1 }, { ...audit, producer: { ...audit.producer, attempt: 2 } },
    ...[{ tree: base }, { job: 1 }, { attempt: 1 }, { result: "fail" }, { workflow: 8 }].map(patch =>
      ({ ...audit, records: [{ ...audit.records[0], ...patch }] })),
  ]) {
    f.publish(bad);
    assert.equal(await f.approve(), false);
  }
  f.publish(audit, "other.json");
  assert.equal(await f.approve(), false);
});

test("final read catches a late schedule, rerun or producer even when the first snapshot passed", async () => {
  for (const key of [full, guards, ci]) {
    const f = fixture();
    f.publish(await f.produce());
    let reads = 0;
    const get = f.api.get;
    f.api.get = async path => {
      const response = await get(path);
      if (path.startsWith(key + "?") && ++reads === 2) {
        if (key === full) return list([f.canary]);
        response.workflow_runs.at(-1).run_attempt++;
      }
      return response;
    };
    assert.equal(await f.approve(), false);
    assert.equal(reads, 2);
  }
});

test("internally consistent audit on an unrelated main revision does not prove the train base", async () => {
  const f = fixture();
  f.guard.head_sha = f.context.sha = f.file.workflow_run.head_sha = "4".repeat(40);
  f.publish(await f.produce());
  assert.equal(await f.approve(), false);
});

test("a missed rerun on page two supersedes the producer despite its old creation date", async () => {
  const f = fixture();
  f.publish(await f.produce());
  const older = olderRuns(f.guard, 100);
  f.routes[guards] = list([f.guard, ...older]);
  assert.equal(await f.approve(), true);
  Object.assign(older.at(-1), { run_attempt: 2, conclusion: "failure", updated_at: at("12:31:30") });
  assert.equal(await f.approve(), false);
});

test("the guard run expires at exactly one hour while its audit remains fresh", async () => {
  const f = fixture();
  f.publish(await f.produce());
  const expiry = Date.parse(f.guard.created_at) + 3600_000;
  assert.equal(await f.approve(expiry - 1), true);
  assert.equal(await f.approve(expiry), false);
  assert.equal(await f.approve(expiry + 1), false);
});

test("artifact validation rejects audit age at exactly one hour", async () => {
  const f = fixture();
  const audit = await f.produce();
  f.publish(audit);
  // A real producer is always older than its audit. Exercise the reader
  // directly so producer expiry cannot mask the artifact's age check.
  const expiry = audit.auditedAt + 3600_000;
  assert.deepEqual(await readAudit(f.api, f.guard, expiry - 1), audit);
  await assert.rejects(readAudit(f.api, f.guard, expiry), /unproven audit/);
  await assert.rejects(readAudit(f.api, f.guard, expiry + 1), /unproven audit/);
});

test("the final recheck expires at exactly one hour if time advances during the last reads", async () => {
  const f = fixture();
  const audit = await f.produce();
  f.publish(audit);
  const get = f.api.get;
  let time;
  for (const offset of [-1, 0, 1]) {
    time = now;
    const finish = audit.auditedAt + 3600_000 + offset;
    f.api.get = async path => {
      const result = await get(path);
      if (path === `actions/runs/${f.guard.id}`) time = finish;
      return result;
    };
    assert.equal(await f.approve(() => time), offset < 0, `expiry offset ${offset}`);
    assert.equal(time, finish);
  }
});

test("a live same-tree canary failure overrides a passing audit of that very run", async () => {
  const f = fixture();
  f.routes[full] = list([f.canary]);
  const audit = await f.produce();
  assert.equal(audit.records.find(r => r.id === f.canary.id).result, "full");
  f.publish(audit);
  assert.equal(await f.approve(), true);
  f.canary.conclusion = "failure";
  assert.equal(await f.approve(), false);
});

test("a failed same-tree canary in the audit blocks a green live result", async () => {
  const f = fixture();
  f.routes[full] = list([f.canary]);
  const audit = await f.produce();
  f.publish(audit);
  assert.equal(await f.approve(), true);
  const record = audit.records.find(r => r.id === f.canary.id);
  assert.equal(record.result, "full");
  record.result = "fail";
  f.publish(audit);
  assert.equal(await f.approve(), false);
});

for (const [label, key, malformed] of [
  ["CI push without an event", ci, f => ({ ...f.run, event: undefined })],
  ["unexpected PR in the push response", ci, f => ({ ...f.run, event: "pull_request" })],
  ["full dispatch without a branch", full, f => ({ ...f.canary, event: "workflow_dispatch", head_branch: undefined })],
]) {
  test(`an unrelated tree cannot hide a malformed ${label}`, async () => {
    const f = fixture();
    f.publish(await f.produce());
    assert.equal(await f.approve(), true);
    const bad = { ...malformed(f), id: 77, head_sha: base, head_commit: { id: base, tree_id: base } };
    f.routes[key] = list([...f.routes[key].workflow_runs, bad]);
    assert.equal(await f.approve(), false);
  });
}

function olderRuns(run, count, created = "2026-12-01T18:00:00Z") {
  return Array.from({ length: count }, (_, i) => ({
    ...run, id: 100 + i, created_at: created, updated_at: created,
  }));
}

test("warn at 80% of the 72-hour source window without extra reads or changes to the audit", async () => {
  const f = fixture();
  const baseline = await f.produce();
  const other = { ...f.run, head_sha: base, head_commit: { id: base, tree_id: base } };
  const unrelated = { ...f.canary, event: "workflow_dispatch", head_branch: "topic" };
  const get = f.api.get;
  for (const extra of [0, 1]) {
    let reads = 0;
    f.api.get = path => { reads++; return get(path); };
    f.context.histories = new Map();
    const pushes = olderRuns(other, 798 + extra);
    const fullRuns = olderRuns(unrelated, 1919 + extra).map(r => ({ ...r, id: r.id + 3000 }));
    f.routes[ci] = list([f.run, ...pushes, { ...pushes[0], id: 7000,
      created_at: "2026-10-01T00:00:00Z" }]);
    f.routes[full] = list(fullRuns);
    assert.deepEqual(await f.produce(), baseline);
    assert.equal(reads, 2 + 8 + extra + 20 + 1);
    assert.deepEqual([...f.context.histories.values()].sort(), extra ? ["CI pushes (72h) 800/1000", "full Mac (72h) 1920/2400"] : []);
  }
});

test("the guard CLI warns once at 80% even with a missing or read-only summary", t => {
  const dir = mkdtempSync(join(tmpdir(), "guard-warning-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const preload = join(dir, "preload.cjs"), event = join(dir, "event.json"), summary = join(dir, "summary");
  const audit = join(dir, "mac-audit.json");
  writeFileSync(event, JSON.stringify({ repository: { id: 1459356589, default_branch: "main" },
    workflow_run: fixture().run }));
  writeFileSync(preload, `
    Date.now = () => Date.parse("2026-12-02T12:23:05Z");
    let f;
    global.fetch = async url => {
      if (!f) {
        const { fixture, ci, list, base } = require(${JSON.stringify(require.resolve("./ci-mac-guard-fixture.cjs"))});
        f = fixture();
        const other = { ...f.run, head_sha: base, head_commit: { id: base, tree_id: base } };
        f.routes[ci] = list([f.run, ...(${olderRuns.toString()})(other, 799)]);
      }
      return Response.json(await f.api.get(url.split("/grooviq/")[1]));
    };
  `);
  const warning = "Receipt history at or above 80%: CI pushes (72h) 800/1000";
  for (const mode of ["missing", "read-only", "writable"]) {
    if (mode !== "missing") writeFileSync(summary, "prior content\n");
    const permissions = mode === "read-only" ? ["--permission", "--allow-fs-read=*", `--allow-fs-write=${audit}`] : [];
    const result = spawnSync(process.execPath, [...permissions, "--require", preload, require.resolve("./ci-mac-guard.cjs")],
      { encoding: "utf8", timeout: 5000, env: { ...process.env, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: summary,
        GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: "workflow_run", GITHUB_RUN_ID: "50", GITHUB_RUN_ATTEMPT: "1",
        GITHUB_REPOSITORY: "YuriiMurha/grooviq", GITHUB_REF: "refs/heads/main", GITHUB_SHA: base, GITHUB_TOKEN: "fixture" } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.split("\n").filter(line => line.startsWith("::warning::")), ["::warning::" + warning]);
    assert.equal(JSON.parse(readFileSync(audit, "utf8")).records[0].result, "full");
    rmSync(audit);
    if (mode === "missing") assert.equal(existsSync(summary), false);
    else assert.equal(readFileSync(summary, "utf8"), "prior content\n" + (mode === "writable" ? warning + "\n\n" : ""));
  }
});

test("the archive redirect shares the 120-request limit even with concurrent reads", async t => {
  let requests = 0, downloads = 0;
  const archive = "https://fixture.invalid/archive";
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url) === archive) {
      downloads++;
      assert.equal(options.headers, undefined);
      return new Response("zip");
    }
    requests++;
    return url.endsWith("/artifacts/70/zip") ? Response.redirect(archive, 302) : Response.json({});
  });
  const api = githubReads("fixture-token");
  const results = await Promise.allSettled([
    ...Array.from({ length: 119 }, () => api.get("actions/runs/12")),
    api.download(70), api.get("actions/runs/13"),
  ]);
  assert.equal(requests, 120);
  assert.equal(downloads, 1);
  assert.equal(api.metrics().guardReads, 120);
  assert.equal(results.filter(r => r.status === "rejected").length, 1);
  assert.equal(results.at(-1).status, "rejected");
});

test("a later unrelated batch does not displace proof for an unfinished main tree", async () => {
  const f = fixture();
  const newer = { ...f.run, id: 81, head_sha: base, head_commit: { id: base, tree_id: base },
    created_at: at("12:01:00"), updated_at: at("12:22:02"), conclusion: "failure" };
  Object.assign(f.mainRun, { created_at: at("12:22:01"), updated_at: at("12:22:01") });
  f.context.upstream = newer;
  f.routes[ci] = list([f.mainRun, newer, f.run]);
  f.routes["actions/runs/81/attempts/2/jobs?per_page=30"] = { total_count: 0, jobs: [] };
  for (const status of ["pending", "queued", "waiting", "requested", "in_progress"]) {
    f.mainRun.status = status;
    const audit = await f.produce();
    assert.deepEqual(audit.records.map(r => r.id), [81, f.run.id], status);
    f.publish(audit);
    f.routes[ci] = list([f.mainRun, newer, f.run]);
    if (status !== "in_progress") assert.equal(await f.approve(), false, status);
    f.mainRun.status = "in_progress";
    assert.equal(await f.approve(), true, status);
  }
});

test("a scheduled audit recovers a missed rerun by update time, not creation time", async () => {
  const f = fixture();
  f.guard.event = f.context.event = "schedule";
  delete f.context.upstream;
  const newer = { ...f.run, id: 81, run_attempt: 1, head_sha: base, head_commit: { id: base, tree_id: base },
    created_at: at("12:01:00"), updated_at: at("12:21:00") };
  f.routes[ci] = list([newer, f.run]);
  f.routes["actions/runs/81/attempts/1/jobs?per_page=30"] = { total_count: 1,
    jobs: [{ ...f.job, id: 82, run_id: 81, run_attempt: 1, head_sha: base }] };
  const audit = await f.produce();
  assert.deepEqual(audit.records.map(r => [r.id, r.attempt, r.result]), [[f.run.id, 2, "full"]]);
  f.publish(audit);
  f.routes[ci] = list([f.mainRun, newer, f.run]);
  assert.equal(await f.approve(), true);
});

test("six busy hours audit only relevant trees and still detect older conflicts", async () => {
  const f = fixture();
  // Three batches of eight per hour, with one retry for each batch.
  const batches = 6 * 3;
  const prior = olderRuns(f.run, batches * 9, at("11:59:00")).map((run, i) => {
    const sha = run.id.toString(16).padStart(40, "0");
    const isBatch = i % 9 === 8;
    return { ...run, head_branch: isBatch ? "merge-train/batch" : "main",
      run_attempt: isBatch ? 2 : 1, head_sha: sha, head_commit: { id: sha, tree_id: sha } };
  });
  const older = olderRuns(f.guard, batches * 10);
  f.routes[guards] = list([f.guard, ...older]);
  f.routes[ci] = list([f.run, ...prior]);
  f.routes[`actions/runs/${prior[0].id}/attempts/1/jobs?per_page=30`] = { total_count: 0, jobs: [] };
  const get = f.api.get;
  let reads = 0;
  f.api.get = path => { reads++; return get(path); };
  const audit = await f.produce();
  assert.deepEqual(audit.records.map(r => r.id), [f.run.id, prior[0].id]);
  assert.equal(reads, 7);
  f.publish(audit);
  f.routes[ci] = list([f.mainRun, f.run, ...prior]);
  reads = 0;
  assert.equal(await f.approve(), true);
  assert.ok(reads + 1 <= 120); // include the archive redirect
  const oldest = older.at(-1);
  oldest.run_attempt++;
  oldest.updated_at = at("12:31:30");
  assert.equal(await f.approve(), false, "an old producer rerun can overlap the newest guard");
  oldest.updated_at = oldest.created_at;
  const failure = prior.at(-1);
  failure.head_commit.tree_id = tree;
  failure.conclusion = "failure";
  assert.equal(await f.approve(), false, "a missed same-tree source blocks live reuse");
  f.routes[ci] = list([f.run, ...prior]);
  f.routes[`actions/runs/${failure.id}/attempts/${failure.run_attempt}/jobs?per_page=30`] =
    { total_count: 0, jobs: [] };
  assert.equal((await f.produce()).records.find(r => r.id === failure.id).result, "fail");
});

for (const count of [999, 1000, 1001]) {
  test(`unfiltered guard history covers ${count} rows and checks the oldest producer`, async () => {
    const f = fixture();
    f.publish(await f.produce());
    const older = olderRuns(f.guard, count - 1);
    f.routes[guards] = list([f.guard, ...older]);
    assert.equal(await f.approve(), true);
    older.at(-1).head_repository = { id: 1 };
    assert.equal(await f.approve(), false);
  });
}

test("unfiltered full history finds applicable sources beyond row 1000", async () => {
  const f = fixture();
  f.guard.event = f.context.event = "schedule";
  delete f.context.upstream;
  const other = olderRuns({ ...f.canary, event: "workflow_dispatch", head_branch: "topic" }, 1375, at("12:02:00"));
  f.routes[full] = list([...other, f.canary]);
  const audit = await f.produce();
  assert.deepEqual(audit.records.map(r => r.id), [f.run.id, f.canary.id]);
  f.publish(audit);
  assert.equal(await f.approve(), true);
  f.canary.conclusion = "failure";
  assert.equal(await f.approve(), false);
});

for (const [total, recent, approve] of [
  [999, 999, true], [1000, 1000, false], [1470, 999, true], [1470, 1000, false],
  [1470, 552, true],
]) {
  test(`push history with ${recent} recent rows out of ${total} requires a complete window`, async () => {
    const f = fixture();
    f.publish(await f.produce());
    const other = { ...f.run, head_sha: base, head_commit: { id: base, tree_id: base } };
    const rows = olderRuns(other, total - 2);
    for (const row of rows.slice(recent - 2)) {
      row.created_at = row.updated_at = "2026-10-31T12:00:00Z";
    }
    f.routes[ci] = list([f.mainRun, f.run, ...rows]);
    const get = f.api.get;
    const pages = [];
    f.api.get = async path => {
      if (path.startsWith(ci + "?")) {
        const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
        pages.push(page);
        if (page > 10) return list([]);
      }
      return get(path);
    };
    assert.equal(await f.approve(), approve);
    const count = recent === 552 ? 6 : 10;
    const walk = Array.from({ length: count }, (_, i) => i + 1);
    assert.deepEqual(pages, approve ? [...walk, ...walk] : walk);
  });
}

test("an empty filtered page cannot prove the end of CI history", async () => {
  const f = fixture();
  f.publish(await f.produce());
  const get = f.api.get;
  f.api.get = async path => {
    if (!path.startsWith(ci + "?")) return get(path);
    if (path.endsWith("&page=1")) {
      return { total_count: 101, workflow_runs: [f.mainRun, f.run, ...olderRuns(f.run, 98)] };
    }
    return list([]);
  };
  await assert.rejects(f.produce(), /unproven audit/);
});

test("a missing completion inside the 72-hour source window still blocks an audit", async () => {
  const f = fixture();
  for (const created_at of ["2026-11-30T12:23:05Z", "2026-11-29T12:23:05Z"]) {
    f.context.upstream = { ...f.run, id: 97, created_at };
    await assert.rejects(f.produce(), { message: "unproven audit: completion missing" });
  }
});

test("a recent retry of an expired push or canary is outside the 72-hour evidence window", async () => {
  for (const key of [ci, full]) {
    const f = fixture();
    const old = { ...(key === ci ? f.run : f.canary), id: 97, run_attempt: 2, conclusion: "failure",
      created_at: "2026-11-29T12:23:04Z", updated_at: at("12:20:00") };
    f.routes[key] = list(key === ci ? [f.run, old] : [old]);
    f.context.upstream = old;
    const audit = await f.produce();
    assert.deepEqual(audit.records.map(r => r.id), [f.run.id]);
    f.publish(audit);
    if (key === ci) f.routes[ci] = list([f.mainRun, f.run, old]);
    assert.equal(await f.approve(), true);
    old.created_at = "2026-11-29T12:32:00Z";
    assert.equal(await f.approve(), false, "an in-window failure still vetoes reuse");
    f.routes["actions/runs/97/attempts/2/jobs?per_page=30"] = { total_count: 0, jobs: [] };
    assert.equal((await f.produce()).records.find(r => r.id === old.id).result, "fail");
  }
});

test("the 24-hour guard walk includes the cutoff and stops after the first page with older rows", async () => {
  const f = fixture();
  f.publish(await f.produce());
  const cutoff = "2026-12-01T12:32:00Z";
  const old = olderRuns(f.guard, 3000, "2026-12-01T12:31:59Z");
  Object.assign(old[0], { run_attempt: 2, status: "in_progress", conclusion: null, updated_at: at("12:31:30") });
  f.routes[guards] = list([f.guard, ...old]);
  const get = f.api.get;
  const pages = [];
  f.api.get = async path => {
    if (path.startsWith(guards + "?")) pages.push(Number(new URLSearchParams(path.split("?")[1]).get("page")));
    return get(path);
  };
  assert.equal(await f.approve(), true);
  assert.deepEqual(pages, [1, 1]);
  old[0].created_at = cutoff;
  assert.equal(await f.approve(), false);
});

test("unbounded, shifted or reordered history cannot prove a complete snapshot", async () => {
  for (const problem of ["overflow", "duplicate", "order", "count", "short"]) {
    const f = fixture();
    f.publish(await f.produce());
    const older = olderRuns(f.guard, problem === "overflow" ? 2400 : 100);
    f.routes[guards] = list([f.guard, ...older]);
    const get = f.api.get;
    let reads = 0;
    f.api.get = async path => {
      const result = await get(path);
      if (path.startsWith(guards + "?") && ++reads === 2) {
        if (problem === "duplicate") result.workflow_runs[0].id = older[0].id;
        if (problem === "order") result.workflow_runs[0].created_at = result.workflow_runs[0].updated_at = at("11:00:00");
        if (problem === "count") result.total_count++;
        if (problem === "short") result.workflow_runs.pop();
      }
      return result;
    };
    assert.equal(await f.approve(), false, problem);
    assert.equal(reads, problem === "overflow" ? 24 : 2);
  }
});

test("Windows needs its own full guard record and matching live execution", async () => {
  const f = fixture({ windows: true });
  f.routes[full] = list([f.canary]);
  const audit = await f.produce();
  assert.equal(audit.records.find(r => r.id === 12).result, "fail", "no Mac job");
  assert.deepEqual(audit.windows, { 12: { job: 32, jobConclusion: "success", result: "full" } });
  f.publish(audit);
  assert.equal(await f.approve(), true);
  for (const windows of [undefined, {}, { 12: { ...audit.windows[12], job: 31 } },
    { 12: { ...audit.windows[12], result: "fail" } }]) {
    f.publish({ ...audit, windows });
    assert.equal(await f.approve(), false);
  }
  // Change the live job independently of the observer's earlier receipt. Even
  // if the audit agrees with the replacement, the old receipt cannot qualify.
  const page = f.routes["actions/runs/12/attempts/2/jobs?per_page=30"];
  page.jobs = [{ ...f.job, id: 33 }];
  f.publish({ ...audit, windows: { 12: { ...audit.windows[12], job: 33 } } });
  assert.equal(await f.approve(), false);
  f.publish(audit);
  assert.equal(await f.approve(), false, "live job differs from both receipt and audit");
  page.jobs = [f.job];
  f.job.steps.find(s => s.name === "Verify native semantic replays in the workspace Nextest report").conclusion = "skipped";
  assert.equal(await f.approve(), false);
});

test("Windows proof never substitutes for the Mac job, including across guard upgrades", async () => {
  const f = fixture();
  const page = f.routes["actions/runs/12/attempts/2/jobs?per_page=30"];
  page.jobs.push({ ...fixture({ windows: true }).job, id: 33 });
  page.total_count++;
  const audit = await f.produce();
  assert.equal(audit.windows[12].job, 33);
  for (const windows of [undefined, audit.windows]) {
    f.publish({ ...audit, windows });
    assert.equal(await f.approve(), true);
  }
  page.jobs.shift();
  page.total_count--;
  assert.equal(await f.approve(), false);
});

test("Windows retries must prove every prior Windows runner was lost", async () => {
  const f = await mainRetry(3, 1, { windows: true });
  assert.equal(await f.approve(), true);
  for (const { job } of f.prior) {
    job.steps = [{}];
    assert.equal(await f.approve(), false);
    job.steps = [];
    job.labels = ["macos-latest"];
    assert.equal(await f.approve(), false);
    job.labels = ["windows-latest"];
    job.runner_id = 42;
    assert.equal(await f.approve(), false);
    job.runner_id = 0;
  }
});

// Dec 29 cancellations from #1412, reduced to the relevant outcomes.
// Shift the times into the fixture clock and replace GitHub identifiers.
function replacements(windows = false) {
  const f = fixture({ windows });
  const old = [
    ["11:53:53", "12:00:25", true],  // Shards stopped during their suites.
    ["11:46:41", "11:55:14", false], // Shards never acquired runners.
  ].map(([created, updated, shardsStarted], index) => {
    const id = 80 + index, sha = String(8 + index).repeat(40);
    const run = { ...f.run, id, head_sha: sha, head_commit: { id: sha, tree_id: tree }, check_suite_id: id + 10,
      created_at: at(created), updated_at: at(updated), run_attempt: 1, conclusion: "cancelled" };
    const names = ["rust (macos-latest)", "changes", "ui", "dsp-wasm32", "rust (windows-latest)", "e2e",
      "e2e-browser (chromium, 1, 2)", "e2e-browser (chromium, 2, 2)", "e2e-browser (webkit, 1, 3)",
      "e2e-browser (webkit, 2, 3)", "e2e-browser (webkit, 3, 3)"];
    const jobs = names.map((name, i) => {
      const idle = i === 0 || (i >= 6 && !shardsStarted);
      const conclusion = i === 5 ? "failure" : i > 0 && i < 4 ? "success" : "cancelled";
      const step = i === 5 ? "Require both complete successful browser projects" : "work";
      return { id: id * 100 + i, name, run_id: id, run_attempt: 1, head_sha: sha, status: "completed", conclusion,
        labels: [i === 0 ? "macos-latest" : i === 4 ? "windows-latest" : "ubuntu-latest"],
        runner_id: idle ? 0 : i + 1, runner_name: idle ? "" : "GitHub Actions", completed_at: at(updated),
        steps: idle ? [] : [{ name: step, status: "completed", conclusion }] };
    });
    const page = { total_count: jobs.length, jobs };
    f.routes[`actions/runs/${id}/attempts/1/jobs?per_page=30`] = page;
    return { run, jobs, page };
  });
  const sources = [f.run, ...old.map(o => o.run)];
  f.routes[ci] = list(sources);
  function publish(audit) {
    f.publish(audit);
    f.routes[ci] = list([f.mainRun, ...sources]);
  }
  return { ...f, old, install: publish };
}

test("only the winning batch supplies Mac proof after both kinds of browser cancellation", async () => {
  for (const windows of [false, true]) {
    const f = replacements(windows);
    const get = f.api.get;
    let reads = 0;
    f.api.get = path => { reads++; return get(path); };
    const audit = await f.produce();
    assert.deepEqual(audit.records.map(r => r.result), [windows ? "fail" : "full", "unassigned", "unassigned"]);
    assert.deepEqual(audit.records.slice(1).map(r => r.replacement), [f.run.created_at, f.old[0].run.created_at]);
    for (const { run } of f.old) assert.equal(audit.windows[run.id].result, "fail");
    assert.ok(reads <= 120);
    f.install(audit);
    reads = 0;
    assert.equal(await f.approve(), !windows);
    assert.ok(reads + 1 <= 120);
  }
});

test("the producer refuses failed, missing or assigned work on a cancelled batch", async () => {
  const f = replacements();
  const { run, jobs, page } = f.old[0];
  const [mac, , ui, , win, aggregate, shard] = jobs;
  const result = async () => (await f.produce()).records.find(r => r.id === run.id).result;
  assert.equal(await result(), "unassigned");
  for (const [object, change] of [
    [run, { conclusion: "failure" }], [run, { head_branch: "main" }],
    [mac, { runner_id: 3 }], [mac, { runner_name: "assigned" }],
    [mac, { runner_id: 3, runner_name: "GitHub Actions", steps: win.steps }],
    [mac, { labels: ["macos-latest", "other"] }],
    [mac, { steps: [{ name: "Set up job", status: "completed", conclusion: "cancelled" }] }],
    [mac, { labels: ["ubuntu-latest"] }], [mac, { conclusion: "failure" }], [mac, { run_id: f.run.id }],
    [mac, { head_sha: f.run.head_sha }], [mac, { run_attempt: 2 }], [mac, { status: "queued" }],
    [page, { jobs: jobs.slice(0, -1), total_count: 10 }],
    [page, { jobs: [...jobs, { ...ui, id: 99, name: "extra job" }], total_count: 12 }],
    [ui, { name: "other job" }],
    [win, { conclusion: "failure" }], [ui, { conclusion: "timed_out" }], [shard, { conclusion: "failure" }],
    [shard, { name: jobs[7].name }], [shard, { run_id: f.run.id }], [shard, { steps: aggregate.steps }],
    [shard, { id: 0 }], [shard, { id: mac.id }], [shard, { completed_at: at("12:01:00") }],
    [ui, { completed_at: at("11:53:00") }], [shard, { runner_id: 0 }],
    [shard, { steps: [{ status: "in_progress", conclusion: "cancelled" }] }],
    [shard, { steps: [{ status: "completed", conclusion: "timed_out" }] }],
    [shard, { status: "queued" }], [shard, { head_sha: f.run.head_sha }], [shard, { run_attempt: 2 }],
    [shard, { steps: [] }], [shard, { steps: null }],
    [aggregate, { steps: [{ name: "checkout", status: "completed", conclusion: "failure" }] }],
    [aggregate, { steps: [aggregate.steps[0], aggregate.steps[0]] }],
    [aggregate, { steps: [] }],
  ]) {
    const saved = { ...object };
    Object.assign(object, change);
    assert.equal(await result(), "fail", JSON.stringify(change));
    Object.assign(object, saved);
  }
  for (const job of jobs.slice(6)) {
    job.conclusion = "success";
    job.steps[0].conclusion = "success";
  }
  assert.equal(await result(), "fail", "no cancelled shard explains the failed aggregate");
});

function otherBatch(f, created) {
  const sha = "a".repeat(40);
  return { ...f.run, id: 82, head_sha: sha, head_commit: { id: sha, tree_id: "b".repeat(40) },
    created_at: at(created), updated_at: at(created), status: "queued", conclusion: null };
}

test("assigned cancellations cannot predate the next push, even for the only cancelled shard", async () => {
  const f = replacements();
  const { run, jobs } = f.old[0];
  const result = async () => (await f.produce()).records.find(r => r.id === run.id).result;
  for (const j of jobs.slice(7)) {
    j.conclusion = "success";
    j.steps[0].conclusion = "success";
  }
  for (const peer of [jobs[4], jobs[6]]) {
    peer.completed_at = at("11:59:59");
    assert.equal(await result(), "fail", peer.name);
    peer.completed_at = f.run.created_at;
    assert.equal(await result(), "unassigned");
  }
  for (const j of [jobs[4], jobs[6]]) Object.assign(j, { runner_id: 0, runner_name: "", steps: [] });
  run.created_at = f.run.created_at;
  assert.equal(await result(), "fail", "no later batch");
});

test("an intervening main push cannot explain a cancellation before the next batch", async () => {
  const f = replacements();
  const { run, jobs } = f.old[0];
  const main = { ...otherBatch(f, "11:58:00"), head_branch: "main", run_attempt: 1,
    status: "completed", conclusion: "success", updated_at: at("11:58:50") };
  const history = f.routes[ci];
  history.workflow_runs.splice(1, 0, main);
  history.total_count++;
  f.routes[`actions/runs/${main.id}/attempts/1/jobs?per_page=30`] = {
    total_count: 1, jobs: [{ ...f.job, id: 820, run_id: main.id, run_attempt: 1, head_sha: main.head_sha,
      started_at: at("11:58:05"), completed_at: at("11:58:45") }],
  };
  jobs[4].completed_at = at("11:59:00");
  const audit = await f.produce();
  assert.equal(audit.records.find(r => r.id === run.id).result, "fail");
  f.install(audit);
  assert.equal(await f.approve(), false);
});

test("the next batch can have another tree and must still be visible on the final read", async () => {
  const f = replacements();
  const { jobs } = f.old[0];
  jobs[4].completed_at = at("11:59:59");
  const history = f.routes[ci];
  history.workflow_runs.splice(1, 0, otherBatch(f, "11:59:58"));
  history.total_count++;
  f.install(await f.produce());
  assert.equal(await f.approve(), true);
  const get = f.api.get;
  let reads = 0;
  f.api.get = async path => {
    const response = await get(path);
    if (path.startsWith(ci + "?") && ++reads === 2) {
      response.workflow_runs.splice(2, 1);
      response.total_count--;
    }
    return response;
  };
  assert.equal(await f.approve(), false);
});

test("only an earlier completed cancellation of a different batch commit can be ignored", async () => {
  for (const change of [
    f => {
      f.old[0].run.created_at = f.run.created_at;
      f.routes[ci].workflow_runs.pop();
      f.routes[ci].workflow_runs.unshift(otherBatch(f, "12:00:01"));
    },
    f => { f.old[0].run.updated_at = f.run.updated_at; },
    f => {
      Object.assign(f.old[0].run, { head_sha: f.run.head_sha, head_commit: f.run.head_commit });
      for (const j of f.old[0].jobs) j.head_sha = f.run.head_sha;
    },
  ]) {
    const f = replacements();
    change(f);
    const audit = await f.produce();
    assert.equal(audit.records.find(r => r.id === f.old[0].run.id).result, "unassigned");
    f.install(audit);
    assert.equal(await f.approve(), false);
  }
});

test("live evidence must still prove the loss and the winning job", async () => {
  const f = replacements();
  f.install(await f.produce());
  const { run, jobs, page } = f.old[0];
  for (const [object, change] of [
    [run, { status: "queued" }], [run, { run_attempt: 2 }], [page, { total_count: 12 }],
    [jobs[0], { runner_id: 3 }], [jobs[0], { id: 101 }], [jobs[6], { conclusion: "failure" }],
    [f.job, { runner_id: 0 }], [f.run, { conclusion: "cancelled" }],
  ]) {
    const saved = { ...object };
    Object.assign(object, change);
    assert.equal(await f.approve(), false, JSON.stringify(change));
    Object.assign(object, saved);
  }
});

test("an audit that saw a real failure cannot be repaired by a clean live page", async () => {
  const f = replacements();
  const job = f.old[0].jobs[4];
  job.conclusion = "failure";
  const audit = await f.produce();
  job.conclusion = "cancelled";
  f.install(audit);
  assert.equal(await f.approve(), false);
});

test("a replacement retry must prove every earlier Mac loss and all peer outcomes in one page", async () => {
  const f = replacements();
  const { run, jobs } = f.old[0];
  run.run_attempt = 2;
  const retry = jobs.map(j => ({ ...j, id: j.id + 1000, run_attempt: 2 }));
  for (const j of jobs) {
    if (j.conclusion === "cancelled") Object.assign(j, { runner_id: 0, runner_name: "", steps: [] });
  }
  const page = { total_count: 22, jobs: [...retry, ...jobs] };
  const path = `actions/runs/${run.id}/jobs?filter=all&per_page=100`;
  f.routes[path] = page;
  const get = f.api.get;
  const reads = [];
  f.api.get = key => { reads.push(key); return get(key); };
  const audit = await f.produce();
  for (const [row, patch] of [
    [jobs[4], { runner_id: 5, runner_name: "GitHub Actions", steps: retry[4].steps }],
    [jobs[0], { runner_id: 1 }], [jobs[0], { steps: [{}] }], [jobs[5], { conclusion: "timed_out" }],
    [jobs[2], { conclusion: "failure" }], [jobs[6], { run_attempt: 2 }], [retry[0], { runner_id: 3 }],
    [retry[0], { id: jobs[0].id }],
    [page, { total_count: 23 }], [page, { total_count: 11, jobs: retry }],
    [page, { total_count: 23, jobs: [...page.jobs, { ...jobs[0], id: 99, run_attempt: null }] }],
    [page, { total_count: 23, jobs: [...page.jobs, { ...jobs[0], id: 99, run_attempt: 3, runner_id: 9 }] }],
  ]) {
    const saved = { ...row };
    Object.assign(row, patch);
    assert.equal((await f.produce()).records.find(r => r.id === run.id).result, "fail");
    Object.assign(row, saved);
  }
  reads.length = 0;
  f.install(audit);
  assert.equal(await f.approve(), true);
  assert.equal(reads.filter(k => k === path).length, 1);
  assert.ok(reads.length + 1 <= 120);
  jobs[0].runner_id = 1;
  assert.equal(await f.approve(), false);
});

test("a late predecessor retry or a second successful batch still prevents reuse", async () => {
  const f = replacements();
  f.install(await f.produce());
  const get = f.api.get;
  let reads = 0;
  f.api.get = async path => {
    const response = await get(path);
    if (path.startsWith(ci + "?") && ++reads === 2) response.workflow_runs.at(-1).run_attempt++;
    return response;
  };
  assert.equal(await f.approve(), false);
  f.api.get = get;
  const { run, page } = f.old[0];
  run.conclusion = "success";
  page.jobs = [{ ...f.job, id: 100, run_id: run.id, run_attempt: 1, head_sha: run.head_sha,
    started_at: at("11:54:00"), completed_at: at("11:59:59") }];
  page.total_count = 1;
  f.routes[ci] = list([f.run, ...f.old.map(o => o.run)]);
  const audit = await f.produce();
  assert.equal(audit.records.filter(r => r.result === "full").length, 2);
  f.install(audit);
  assert.equal(await f.approve(), false);
});

test("mixed history still requires winning batch and sanitizer evidence", async () => {
  for (const windows of [false, true]) {
    const f = replacements(windows);
    const stale = supersededFixture(windows);
    const path = "actions/runs/77/attempts/1/jobs?per_page=30";
    f.routes[path] = stale.routes[path];
    const sources = [f.run, ...f.old.map(o => o.run), stale.old];
    f.routes[ci] = list(sources);
    const audit = await f.produce();
    assert.deepEqual(audit.records.map(r => r.result), [windows ? "fail" : "full", "superseded", "unassigned", "unassigned"]);
    f.publish(audit);
    f.routes[ci] = list([f.mainRun, ...sources]);
    assert.equal(await f.approve(), !windows);
    stale.jobs[1].runner_id = 88;
    assert.equal(await f.approve(), false);
    stale.jobs[1].runner_id = null;
    f.job.steps = f.job.steps.filter(s => s.name !== "RealtimeSanitizer no_alloc");
    assert.equal(await f.approve(), false);
  }
});
