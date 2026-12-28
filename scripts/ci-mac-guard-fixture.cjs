const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { reconcile, authorize } = require("./ci-mac-guard.cjs");
const { REQUIRED_STEPS, WINDOWS } = require("./ci-mac-rust-shadow.cjs");

const repo = 1459356589;
const tree = "7".repeat(40);
const base = "1".repeat(40);
const at = time => `2026-12-02T${time}Z`;
const now = Date.parse(at("12:32:00"));
const auditTime = Date.parse(at("12:23:05"));
const list = workflow_runs => ({ total_count: workflow_runs.length, workflow_runs });
const ci = "actions/workflows/419584594/runs";
const full = "actions/workflows/440145410/runs";
const guards = "actions/workflows/99/runs";
const workflow = "actions/workflows/ci-mac-guard.yml";
const artifact = "actions/runs/50/artifacts?name=mac-audit-50-1&per_page=2";

function windowsJob(job) {
  return {
    ...job, name: "rust (windows-latest)", labels: ["windows-latest"],
    steps: WINDOWS.steps.map((name, i) => ({ number: i + 1, name, status: "completed", conclusion: "success" })),
  };
}

function fixture({ windows = false } = {}) {
  const run = {
    id: 12, run_attempt: 2, check_suite_id: 22, head_sha: "5".repeat(40),
    repository: { id: repo }, head_repository: { id: repo }, event: "push",
    head_branch: "merge-train/batch", workflow_id: 419584594, path: ".github/workflows/ci.yml",
    status: "completed", conclusion: "success", created_at: at("12:00:00"), updated_at: at("12:22:00"),
  };
  const mainRun = {
    ...run, id: 11, run_attempt: 1, head_branch: "main", head_sha: "3".repeat(40),
    created_at: at("12:31:03"), updated_at: at("12:31:10"), status: "in_progress", conclusion: null,
  };
  const guard = {
    ...run, id: 50, run_attempt: 1, head_branch: "main", head_sha: base, workflow_id: 99,
    path: ".github/workflows/ci-mac-guard.yml", event: "workflow_run",
    created_at: at("12:22:10"), run_started_at: at("12:23:00"), updated_at: at("12:23:30"),
  };
  const canary = {
    ...run, id: 60, run_attempt: 1, head_branch: "main", head_sha: "8".repeat(40),
    workflow_id: 440145410, path: ".github/workflows/ci-mac-full.yml", event: "schedule",
  };
  for (const r of [run, mainRun, canary]) r.head_commit = { id: r.head_sha, tree_id: tree };
  const job = {
    id: 32, run_id: 12, run_attempt: 2, head_sha: run.head_sha, name: "rust (macos-latest)",
    labels: ["macos-latest"], runner_id: 41, runner_group_name: "GitHub Actions",
    status: "completed", conclusion: "success", started_at: at("12:01:00"), completed_at: at("12:11:00"),
    steps: REQUIRED_STEPS.map((name, i) => ({ number: i + 1, name, status: "completed", conclusion: "success" })),
  };
  const fullJob = {
    ...job, name: job.name + " (full verification)", id: 61, run_id: 60, run_attempt: 1, head_sha: canary.head_sha,
  };
  if (windows) Object.assign(job, windowsJob(job));
  const context = { id: 50, attempt: 1, sha: base, event: guard.event, upstream: structuredClone(run) };
  const file = {
    id: 70, name: "mac-audit-50-1", expired: false, created_at: at("12:23:20"), expires_at: at("18:00:00"),
    workflow_run: { id: 50, head_sha: base, head_branch: "main", repository_id: repo, head_repository_id: repo },
  };
  const routes = {
    [workflow]: { id: 99, path: guard.path, state: "active" },
    [guards]: list([guard]), [ci]: list([run]), [full]: list([]),
    "actions/runs/50": guard,
    "actions/runs/12/attempts/2/jobs?per_page=30": { total_count: 1, jobs: [job] },
    "actions/runs/60/attempts/1/jobs?per_page=30": { total_count: 1, jobs: [fullJob] },
    [artifact]: { total_count: 1, artifacts: [file] },
  };
  const evidence = { landing: [base, mainRun.head_sha], mainRun, run, job, tree };
  const api = {
    get: async path => {
      const [key, params] = path.split("?");
      if (!key.endsWith("/runs")) {
        assert.ok(Object.hasOwn(routes, path), path);
        return structuredClone(routes[path]);
      }
      const query = new URLSearchParams(params);
      if (key === ci) {
        assert.equal(query.get("event"), "push");
        query.delete("event");
      }
      assert.deepEqual([...query.keys()].sort(), ["page", "per_page"]);
      assert.equal(query.get("per_page"), "100");
      const offset = (Number(query.get("page")) - 1) * 100;
      const { total_count, workflow_runs } = routes[key];
      return structuredClone({ total_count, workflow_runs: workflow_runs.slice(offset, offset + 100) });
    },
  };
  function publish(audit, member = "mac-audit.json") {
    const zip = execFileSync("python3", ["-I", "-c", `
import sys, zipfile
with zipfile.ZipFile(sys.stdout.buffer, 'w', compression=zipfile.ZIP_DEFLATED) as z:
    z.writestr(sys.argv[1], sys.stdin.buffer.read())
`, member], { input: typeof audit === "string" ? audit : JSON.stringify(audit) });
    file.size_in_bytes = zip.length;
    file.digest = "sha256:" + createHash("sha256").update(zip).digest("hex");
    api.download = async id => { assert.equal(id, 70); return zip; };
    routes[ci] = list([mainRun, run]);
    return zip;
  }
  return {
    api, context, guard, routes, run, mainRun, job, canary, fullJob, file, publish,
    produce: () => reconcile(api.get, context, auditTime, async () => {}),
    approve: (time = now) => authorize(api, evidence, typeof time === "function" ? time : () => time,
      windows ? WINDOWS : undefined),
  };
}

module.exports = { windowsJob, fixture, at, now, tree, base, list, ci, full, guards, workflow, artifact };
