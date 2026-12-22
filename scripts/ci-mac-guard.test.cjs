const assert = require("node:assert/strict");
const test = require("node:test");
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
  f.routes[ci] = list([f.mainRun]);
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

test("completion must reference a live canonical source and its current attempt", async () => {
  for (const patch of [
    { repository: { id: 1 } }, { head_repository: { id: 1 } }, { event: "pull_request" },
    { head_branch: "feature" }, { workflow_id: 5 }, { path: "other.yml" }, { run_attempt: 1 },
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
    f.routes[source === "main" ? ci : full] = list([r]);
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
  ["newer queued audit", f => { f.routes[guards] = list([f.guard, { ...f.guard, id: 49,
    created_at: at("12:30:00"), updated_at: at("12:30:00"), status: "queued" }]); }],
  ["overlapping older rerun", f => { f.routes[guards] = list([f.guard, { ...f.guard, id: 49,
    created_at: at("11:30:00"), updated_at: at("12:30:00"), run_attempt: 2 }]); }],
  ["ambiguous latest", f => { f.routes[guards] = list([f.guard, { ...f.guard, id: 51 }]); }],
  ["expired", f => { f.file.expired = true; }],
  ["missing file", f => { delete f.routes[artifact]; }],
  ["wrong artifact attempt", f => { f.file.name = "mac-audit-50-2"; }],
  ["wrong artifact owner", f => { f.file.workflow_run.id++; }],
  ["wrong artifact digest", f => { f.file.digest = "sha256:wrong"; }],
  ["duplicate artifacts", f => { f.routes[artifact].total_count++; }],
  ["truncated page", f => { f.routes[full].total_count++; }],
  ["unreadable", f => { f.api.download = async () => { throw Error("offline"); }; }],
  ["new main attempt", f => { f.mainRun.run_attempt++; }],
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
  for (const key of [full, guards, ci + "/batch"]) {
    const f = fixture();
    f.publish(await f.produce());
    let reads = 0;
    const get = f.api.get;
    f.api.get = async path => {
      const response = await get(path);
      if (path.startsWith(key.split("/batch")[0] + "?") && (key !== ci + "/batch" || path.includes("merge-train"))
          && ++reads === 2) {
        if (key === full) return list([f.canary]);
        response.workflow_runs[0].run_attempt++;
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
  const get = f.api.get;
  const older = Array.from({ length: 100 }, (_, i) => ({
    ...f.guard, id: 100 + i, created_at: "2026-11-12T12:00:00Z", updated_at: "2026-11-12T12:01:00Z",
  }));
  f.api.get = async path => {
    if (!path.startsWith(guards + "?")) return get(path);
    const params = new URLSearchParams(path.split("?")[1]);
    const runs = [f.guard, ...older].filter(r => r.created_at >= params.get("created").slice(2));
    const offset = (Number(params.get("page") || 1) - 1) * 100;
    return { total_count: runs.length, workflow_runs: runs.slice(offset, offset + 100) };
  };
  assert.equal(await f.approve(), true);
  Object.assign(older.at(-1), { run_attempt: 2, conclusion: "failure", updated_at: at("12:31:30") });
  assert.equal(await f.approve(), false);
});
