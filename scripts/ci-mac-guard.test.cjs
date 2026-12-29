const assert = require("node:assert/strict");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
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
  f.canary.created_at = "2026-11-05T12:00:00Z";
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
    await assert.rejects(f.produce(), { message: "unproven audit: source history limit" });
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
  ["older run newly red", f => { f.canary.created_at = "2026-11-05T12:00:00Z";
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

function olderRuns(run, count, created = "2026-11-12T12:00:00Z") {
  return Array.from({ length: count }, (_, i) => ({
    ...run, id: 100 + i, created_at: created, updated_at: created,
  }));
}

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

test("the 31-day walk includes the cutoff and stops after the first page with older rows", async () => {
  const f = fixture();
  f.publish(await f.produce());
  const cutoff = "2026-11-01T12:32:00Z";
  const old = olderRuns(f.guard, 3000, "2026-11-01T12:31:59Z");
  old[0].head_repository = { id: 1 };
  f.routes[guards] = list([f.guard, ...old]);
  const get = f.api.get;
  const pages = [];
  f.api.get = async path => {
    if (path.startsWith(guards + "?")) pages.push(Number(new URLSearchParams(path.split("?")[1]).get("page")));
    return get(path);
  };
  assert.equal(await f.approve(), true);
  assert.deepEqual(pages, [1, 1]);
  old[0].created_at = old[0].updated_at = cutoff;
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
