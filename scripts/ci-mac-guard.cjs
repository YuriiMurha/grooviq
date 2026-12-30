const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { appendFileSync, constants, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { isDeepStrictEqual: equal } = require("node:util");
const {
  MAC, WINDOWS, acquiredJob, canonicalRun, isId, isSha, success, REPO, REPO_ID, BATCH, MAC_JOB, WORKFLOW_ID,
} = require("./ci-mac-rust-shadow.cjs");

const GUARD = "ci-mac-guard.yml";
const FULL = 440145410;
const MAX_MAIN_ATTEMPT = 4;
const HOUR = 3600_000;
const TTL = HOUR;
const SOURCE_WINDOW = 72 * HOUR;
const GUARD_WINDOW = 24 * HOUR;
const MAX_HISTORY_PAGES = 24;
const MAX_PUSH_PAGES = 10;
const ZIP_LIMIT = 128 * 1024;

function requireProof(condition) {
  if (!condition) throw Error("unproven audit");
}

// Only fixed stage names may reach stderr. API and filesystem errors can contain credentials.
class AuditFailure extends Error {}

function failureReason(error) {
  return error instanceof AuditFailure ? error.message : "invalid guard context";
}

async function stage(name, work) {
  try {
    return await work();
  } catch {
    throw new AuditFailure(`unproven audit: ${name}`);
  }
}

async function bytes(response, limit) {
  requireProof(response.status === 200 && response.body);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    requireProof(size <= limit);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function githubReads(token, signal) {
  const started = performance.now();
  const histories = new Map();
  let reads = 0;
  function request(path, redirect) {
    requireProof(token && reads < 120);
    reads++;
    return fetch(`https://api.github.com/repos/${REPO}/${path}`, {
      headers: {
        Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect, signal,
    });
  }
  return {
    histories,
    reportHistory(summary) {
      if (!histories.size) return;
      const notice = `Receipt history at or above 80%: ${[...histories.values()].join(", ")}`;
      process.stdout.write(`::warning::${notice}\n`);
      if (summary) {
        try {
          appendFileSync(summary, `${notice}\n\n`, { flag: constants.O_WRONLY | constants.O_APPEND });
        } catch {
          process.stderr.write("Unable to append receipt history warning.\n");
        }
      }
    },
    metrics: () => ({ guardReads: reads, guardMs: Math.round(performance.now() - started) }),
    get: async path => JSON.parse((await bytes(await request(path, "error"), 8 * 1024 * 1024)).toString()),
    download: async id => {
      const redirect = await request(`actions/artifacts/${id}/zip`, "manual");
      const url = new URL(redirect.headers.get("location"));
      requireProof(redirect.status === 302 && url.protocol === "https:");
      // The one-minute signed URL needs no repository credentials.
      return bytes(await fetch(url, { signal, redirect: "error" }), ZIP_LIMIT);
    },
  };
}

function timestamp(value) {
  requireProof(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value));
  const ms = Date.parse(value);
  requireProof(new Date(ms).toISOString() === value.replace("Z", ".000Z"));
  return ms;
}

function identity(run, workflow, file, branch, events) {
  return isId(run?.id) && isId(run.run_attempt) && isSha(run.head_sha) &&
    run.repository?.id === REPO_ID && run.head_repository?.id === REPO_ID &&
    run.workflow_id === workflow && run.path === `.github/workflows/${file}` &&
    run.head_branch === branch && events.includes(run.event);
}

function source(run) {
  if (run?.workflow_id === FULL) {
    requireProof(identity(run, FULL, "ci-mac-full.yml", "main", ["schedule", "workflow_dispatch"]));
    return "full";
  }
  if (canonicalRun(run, BATCH)) return "batch";
  requireProof(canonicalRun(run, "main"));
  return "main";
}

function runIdentity(run) {
  return {
    id: run.id, sha: run.head_sha, workflow: run.workflow_id, branch: run.head_branch, event: run.event,
  };
}

function stamp(run) {
  return {
    ...runIdentity(run), attempt: run.run_attempt, updated: run.updated_at,
    status: run.status, conclusion: run.conclusion,
  };
}

// Evidence ages out by original creation time, even if a rerun updates an older row.
const cutoff = (now, window) => Math.floor(now / 1000) * 1000 - window;

async function history(get, workflow, now, histories) {
  const pushes = workflow === WORKFLOW_ID;
  const window = pushes || workflow === FULL ? SOURCE_WINDOW : GUARD_WINDOW;
  const since = cutoff(now, window);
  const limit = pushes ? MAX_PUSH_PAGES : MAX_HISTORY_PAGES;
  const path = `actions/workflows/${workflow}/runs?${pushes ? "event=push&" : ""}per_page=100`;
  const runs = [];
  function record(exhausted) {
    const capacity = limit * 100;
    if (!histories || runs.length < capacity * 0.8) return;
    // Both live snapshots share one warning. Only fixed labels and local counts reach the log.
    const name = pushes ? "CI pushes" : workflow === FULL ? "full Mac" : "guard";
    histories.set(name, `${name} (${window / HOUR}h) ${runs.length}/${capacity}${exhausted ? " (limit exhausted)" : ""}`);
  }
  const seen = new Set();
  let previous = Infinity;
  let count;
  let totalPages = 1;
  // Only prefetch the first few push pages. A day of guard runs typically fits in two pages.
  for (let page = 1; page <= limit;) {
    const prefetch = pushes && page <= MAX_PUSH_PAGES / 2 ? 4 : 1;
    const width = Math.min(prefetch, totalPages - page + 1, limit - page + 1);
    const pages = await Promise.all(Array.from({ length: width }, (_, i) => get(`${path}&page=${page + i}`)));
    for (const result of pages) {
      const offset = (page - 1) * 100;
      count ??= result.total_count;
      requireProof(Number.isSafeInteger(count) && count >= 0 && result.total_count === count &&
        Array.isArray(result.workflow_runs) && result.workflow_runs.length === Math.min(100, count - offset));
      for (const run of result.workflow_runs) {
        const created = timestamp(run.created_at);
        requireProof(isId(run.id) && !seen.has(run.id) && run.workflow_id === workflow &&
          created <= previous && timestamp(run.updated_at) >= created);
        seen.add(run.id);
        previous = created;
        if (created >= since) runs.push(run);
      }
      page++;
    }
    totalPages = Math.ceil(count / 100);
    if (previous < since) {
      record(false);
      return runs;
    }
    // GitHub may report a larger total but serves only 1,000 filtered rows.
    // At the cap we need an older row to prove the whole window was visible.
    if (pushes && runs.length >= MAX_PUSH_PAGES * 100) break;
    if (pushes) requireProof(count > 0);
    if (page > totalPages) {
      record(false);
      return runs;
    }
  }
  record(true);
  throw new AuditFailure("unproven audit: source history limit");
}

async function sources(get, now, histories) {
  // Keep the original API exception out of diagnostics, even if it looks like an audit error.
  const read = path => stage("source history read", () => get(path));
  let ci, full;
  try {
    [ci, full] = await Promise.all([history(read, WORKFLOW_ID, now, histories), history(read, FULL, now, histories)]);
  } catch (error) {
    if (error instanceof AuditFailure) throw error;
    throw new AuditFailure("unproven audit: source history pages");
  }
  // Only ignore known unrelated events. Missing or malformed source
  // identities must still reach source() and withhold approval.
  const runs = [
    ...ci,
    ...full.filter(r => !(r.event === "workflow_dispatch" && typeof r.head_branch === "string" &&
      r.head_branch.length > 0 && r.head_branch !== "main")),
  ];
  // history() rejects duplicates within each workflow. Check across workflows too.
  if (new Set(runs.map(r => r.id)).size !== runs.length) {
    throw new AuditFailure("unproven audit: source history pages");
  }
  for (const run of runs) {
    try {
      source(run);
    } catch {
      throw new AuditFailure("unproven audit: source history identity");
    }
    if (run.head_commit?.id !== run.head_sha || !isSha(run.head_commit.tree_id)) {
      throw new AuditFailure("unproven audit: source history commit/tree");
    }
  }
  return runs;
}

async function guardId(get) {
  const workflow = await get(`actions/workflows/${GUARD}`);
  requireProof(isId(workflow.id) && workflow.path === `.github/workflows/${GUARD}` && workflow.state === "active");
  return workflow.id;
}

function producer(run, id) {
  requireProof(identity(run, id, GUARD, "main", ["workflow_run", "schedule"]));
  return { id: run.id, attempt: run.run_attempt, sha: run.head_sha, workflow: id, event: run.event };
}

function matchingJob(page, name) {
  requireProof(Array.isArray(page.jobs) && page.total_count === page.jobs.length && page.total_count <= 30);
  const matches = page.jobs.filter(job => job.name === name);
  return matches.length === 1 ? matches[0] : null;
}

function failedRecord(run, job) {
  return {
    ...stamp(run), tree: run.head_commit.tree_id, job: job?.id ?? null,
    jobConclusion: job?.conclusion ?? null, result: "fail",
  };
}

const SKIP_MARKER = "Skip superseded main push";

// A skipped matrix need not expand. Only the marked selector can run.
// No dependent display name or skipped job can supply native evidence.
function supersededMain(page, run) {
  if (!success(run) || run.run_attempt !== 1 || !matchingJob(page, "changes") || page.jobs.length < 2 ||
      new Set(page.jobs.map(j => j.id)).size !== page.jobs.length) return false;
  return page.jobs.every(job => {
    if (!isId(job.id) || job.head_sha !== run.head_sha ||
        job.run_id !== run.id || job.run_attempt !== 1 || job.status !== "completed" ||
        !Array.isArray(job.steps) || timestamp(job.completed_at) < timestamp(run.created_at) ||
        timestamp(job.completed_at) > timestamp(run.updated_at)) return false;
    if (job.name !== "changes") {
      return job.conclusion === "skipped" && (job.runner_id === null || job.runner_id === 0) &&
        (job.runner_name == null || job.runner_name === "") && job.steps.length === 0;
    }
    const markers = job.steps.filter(s => s.name === SKIP_MARKER);
    return success(job) && isId(job.runner_id) && markers.length === 1 && success(markers[0]) &&
      job.steps.every(s => s.status === "completed" && ["success", "skipped"].includes(s.conclusion));
  });
}

const BROWSER_JOBS = [
  "e2e-browser (chromium, 1, 2)", "e2e-browser (chromium, 2, 2)",
  "e2e-browser (webkit, 1, 3)", "e2e-browser (webkit, 2, 3)", "e2e-browser (webkit, 3, 3)",
];
const BATCH_JOBS = [MAC_JOB, WINDOWS.name, "changes", "ui", "dsp-wasm32", "e2e", ...BROWSER_JOBS];
const RECEIPT_STEP = "Require both complete successful browser projects";

// CI history is newest first. Even a push of another tree replaces the batch.
function nextBatchStart(runs, run) {
  if (run.head_branch !== BATCH || run.conclusion !== "cancelled") return null;
  return runs.findLast(r => r.head_branch === BATCH && r.created_at > run.created_at)?.created_at ?? null;
}

function unassigned(job) {
  return job?.status === "completed" && job.conclusion === "cancelled" &&
    (job.runner_id === 0 || job.runner_id === null) && (job.runner_name == null || job.runner_name === "") &&
    Array.isArray(job.steps) && job.steps.length === 0;
}

function unassignedBatch(jobs, run, attempt, replacement) {
  const named = new Map(jobs.map(j => [j.name, j]));
  if (jobs.length !== BATCH_JOBS.length || !BATCH_JOBS.every(name => named.has(name)) ||
      new Set(jobs.map(j => j.id)).size !== jobs.length || !unassigned(named.get(MAC_JOB)) ||
      !equal(named.get(MAC_JOB).labels, [MAC.label])) return false;
  return jobs.every(j => {
    if (!isId(j.id) || j.run_id !== run.id || j.head_sha !== run.head_sha || j.run_attempt !== attempt ||
        j.status !== "completed" || !Array.isArray(j.steps) || timestamp(j.completed_at) < timestamp(run.created_at) ||
        timestamp(j.completed_at) > timestamp(run.updated_at) ||
        !j.steps.every(s => s.status === "completed")) return false;
    if (!j.steps.length) return unassigned(j);
    if (!isId(j.runner_id)) return false;
    // Timeouts also appear as cancellations. Only the last attempt can
    // have been interrupted by the next push.
    if (j.conclusion === "cancelled" && (!replacement || timestamp(j.completed_at) < timestamp(replacement))) return false;
    // The aggregate deliberately fails when a shard was cancelled. A failed
    // browser test, checkout or unrelated step must still veto reuse.
    const failures = j.steps.filter(s => !["success", "skipped", "cancelled"].includes(s.conclusion));
    if (j.name === "e2e" && j.conclusion === "failure") {
      return failures.length === 1 && failures[0].name === RECEIPT_STEP &&
        failures[0].conclusion === "failure" && BROWSER_JOBS.some(name => named.get(name).conclusion === "cancelled");
    }
    return !failures.length && ["success", "cancelled"].includes(j.conclusion);
  });
}

function assess(page, run, policy, runs) {
  const kind = source(run);
  const name = kind === "full" ? `${MAC_JOB} (full verification)` : policy.name;
  const job = matchingJob(page, name);
  const record = failedRecord(run, job);
  if (kind === "main" && page.jobs.some(j => j.name === "changes" && Array.isArray(j.steps) &&
      j.steps.some(s => s.name === SKIP_MARKER && success(s)))) {
    if (!supersededMain(page, run)) return record;
    return { ...failedRecord(run, null), result: "superseded", selector: matchingJob(page, "changes").id };
  }
  const replacement = nextBatchStart(runs, run);
  if (policy === MAC && replacement && run.status === "completed" &&
      unassignedBatch(page.jobs, run, run.run_attempt, replacement) &&
      (run.run_attempt === 1 || (page.prior?.length === run.run_attempt - 1 &&
        page.prior.every((jobs, i) => unassignedBatch(jobs, run, i + 1))))) {
    return { ...record, result: "unassigned", replacement };
  }
  if (!success(run) || !isId(job?.id) || job.head_sha !== run.head_sha ||
      job.run_id !== run.id || job.run_attempt !== run.run_attempt || !success(job) ||
      timestamp(job.completed_at) > timestamp(run.updated_at)) return record;
  if (acquiredJob(page, run, run.run_attempt, policy, name)) record.result = "full";
  else if (policy === MAC && kind === "main" && ["Run workspace tests", "Run workspace doctests"].every(step =>
    job.steps?.filter(s => s.name === step && s.conclusion === "skipped").length === 1)) {
    // A reused main job is recorded, never a new native proof.
    record.result = "reused";
  }
  return record;
}

async function attemptJobs(get, run) {
  if (source(run) === "batch" && run.conclusion === "cancelled" && run.run_attempt > 1) {
    // One bounded read even for retries. Never infer absence of work from a partial page.
    const page = await get(`actions/runs/${run.id}/jobs?filter=all&per_page=100`);
    if (!Array.isArray(page.jobs) || page.total_count !== page.jobs.length || page.total_count > 100 ||
        new Set(page.jobs.map(j => j.id)).size !== page.jobs.length ||
        run.run_attempt > page.jobs.length ||
        page.jobs.some(j => !isId(j.run_attempt) || j.run_attempt > run.run_attempt)) return { total_count: 0, jobs: [] };
    const prior = Array.from({ length: run.run_attempt }, (_, i) => page.jobs.filter(j => j.run_attempt === i + 1));
    const jobs = prior.pop();
    return { total_count: jobs.length, jobs, prior };
  }
  return get(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=30`);
}

async function settleCompletion(get, runs, upstream, pause, now) {
  await stage("completion event", () => {
    source(upstream);
    requireProof(upstream.status === "completed" && typeof upstream.conclusion === "string" &&
      upstream.conclusion.length > 0);
    requireProof(timestamp(upstream.created_at) <= timestamp(upstream.updated_at));
  });
  const index = runs.findIndex(r => r.id === upstream.id);
  if (index < 0 && timestamp(upstream.created_at) < cutoff(now, SOURCE_WINDOW)) return null;
  const listed = runs[index];
  let current = listed;
  for (let reads = 0; ; reads++) {
    if (!current) throw new AuditFailure("unproven audit: completion missing");
    await stage("completion identity", () => {
      source(current);
      requireProof(equal(runIdentity(current), runIdentity(upstream)) &&
        current.head_commit?.id === current.head_sha && current.head_commit.tree_id === listed.head_commit.tree_id &&
        current.created_at === listed.created_at);
    });
    await stage("completion stamp", () => {
      requireProof(typeof current.status === "string" && current.status.length > 0 &&
        (current.conclusion === null || (typeof current.conclusion === "string" && current.conclusion.length > 0)) &&
        timestamp(current.updated_at) >= timestamp(current.created_at));
    });
    if (current.run_attempt < upstream.run_attempt) {
      throw new AuditFailure("unproven audit: completion attempt regressed");
    }
    if (current.run_attempt > upstream.run_attempt || equal(stamp(current), stamp(upstream))) {
      // Recovery below must see the same snapshot, never the stale completion from the list.
      runs[index] = current;
      return current;
    }
    // During a retry GitHub can change the stamp before the attempt advances.
    if (reads === 2) throw new AuditFailure("unproven audit: completion did not settle");
    if (reads) await pause(1000);
    current = await stage("completion read", () => get(`actions/runs/${upstream.id}`));
  }
}

function selectRuns(runs, trigger) {
  const selected = new Set();
  if (trigger?.status === "completed") selected.add(trigger);
  // Keep the latest completed source of each kind and the triggering run.
  // Only an audited tree can authorize reuse. Include every completed source
  // for those trees in the source window and recheck live sources in authorize.
  for (const kind of ["main", "batch", "full"]) {
    const completed = runs.filter(r => source(r) === kind && r.status === "completed")
      .sort((a, b) => timestamp(b.updated_at) - timestamp(a.updated_at));
    if (completed.length) selected.add(completed[0]);
  }
  const trees = new Set(Array.from(selected, r => r.head_commit.tree_id));
  // A subsequent batch can finish while the landed main job waits for a runner.
  for (const run of runs) {
    if (source(run) === "main" && run.status !== "completed") trees.add(run.head_commit.tree_id);
  }
  for (const run of runs) if (trees.has(run.head_commit.tree_id) && run.status === "completed") selected.add(run);
  return [...selected];
}

async function reconcile(get, context, now = Date.now(), pause = delay) {
  const { id, attempt, sha, event, upstream } = context;
  requireProof(isId(id) && isId(attempt) && isSha(sha));
  const [workflow, self, runs] = await Promise.all([
    stage("guard workflow", () => guardId(get)),
    stage("guard run", () => get(`actions/runs/${id}`)),
    sources(get, now, context.histories),
  ]);
  const owner = await stage("producer identity", () => {
    const live = producer(self, workflow);
    requireProof(live.id === id && live.attempt === attempt && live.sha === sha && live.event === event);
    return live;
  });
  const trigger = event === "workflow_run" ? await settleCompletion(get, runs, upstream, pause, now) : null;
  const queue = await stage("source selection", () => selectRuns(runs, trigger));
  if (queue.length > 72) throw new AuditFailure("unproven audit: source limit");
  const records = [];
  // Both policies assess the same snapshot. Older readers reject unknown
  // results and run the full suite during rollout.
  const windows = {};
  for (let i = 0; i < queue.length; i += 6) {
    const group = queue.slice(i, i + 6);
    await stage("job evidence", async () => {
      const pages = await Promise.all(group.map(run => attemptJobs(get, run)));
      for (const [index, run] of group.entries()) {
        records.push(assess(pages[index], run, MAC, runs));
        if (source(run) !== "full") {
          const { job, jobConclusion, result } = assess(pages[index], run, WINDOWS, runs);
          windows[run.id] = { job, jobConclusion, result };
        }
      }
    });
  }
  return { version: 1, repo: REPO_ID, producer: owner, auditedAt: now, records, windows };
}

async function latestGuard(get, workflow, now, landing, histories) {
  const runs = await history(get, workflow, now, histories);
  for (const run of runs) producer(run, workflow);
  const [latest, ...older] = runs;
  // Never search backwards for a green artifact. Overlapping producers or a
  // rerun of an older audit require a clean reconciliation.
  requireProof(success(latest) && landing.includes(latest.head_sha) &&
    now - timestamp(latest.created_at) < TTL && timestamp(latest.updated_at) <= now &&
    older.every(run => run.status === "completed" && timestamp(run.updated_at) < timestamp(latest.created_at)));
  return latest;
}

async function readAudit({ get, download, onArchive }, run, now) {
  const name = `mac-audit-${run.id}-${run.run_attempt}`;
  const page = await get(`actions/runs/${run.id}/artifacts?name=${name}&per_page=2`);
  requireProof(page.total_count === 1 && Array.isArray(page.artifacts) && page.artifacts.length === 1);
  const [file] = page.artifacts;
  const owner = file.workflow_run;
  requireProof(isId(file.id) && file.name === name && file.expired === false &&
    timestamp(file.expires_at) > now && isId(file.size_in_bytes) && file.size_in_bytes <= ZIP_LIMIT &&
    owner.id === run.id && owner.head_sha === run.head_sha && owner.head_branch === "main" &&
    owner.repository_id === REPO_ID && owner.head_repository_id === REPO_ID);
  const zip = await download(file.id);
  requireProof(zip.length === file.size_in_bytes &&
    file.digest === `sha256:${createHash("sha256").update(zip).digest("hex")}`);
  // Read one bounded JSON member in memory. Never extract paths or run downloaded code.
  onArchive?.("reading");
  const raw = execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-c", `
import io, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    entry, = archive.infolist()
    if entry.filename != 'mac-audit.json' or entry.file_size > 65536 or entry.compress_type not in (0, 8):
        raise ValueError()
    with archive.open(entry) as member:
        sys.stdout.buffer.write(member.read(65537))
`], { input: zip, timeout: 2000, maxBuffer: 65536, stdio: ["pipe", "pipe", "ignore"] });
  onArchive?.("read");
  const audit = JSON.parse(raw);
  requireProof(Buffer.from(JSON.stringify(audit)).equals(raw) && audit.version === 1 && audit.repo === REPO_ID &&
    equal(audit.producer, producer(run, run.workflow_id)) && Array.isArray(audit.records) && audit.records.length <= 72 &&
    Number.isSafeInteger(audit.auditedAt) && timestamp(run.run_started_at) <= audit.auditedAt &&
    audit.auditedAt < timestamp(file.created_at) + 1000 && timestamp(file.created_at) <= timestamp(run.updated_at) &&
    audit.auditedAt <= now && now - audit.auditedAt < TTL);
  requireProof(new Set(audit.records.map(r => r.id)).size === audit.records.length);
  for (const record of audit.records) {
    requireProof(isId(record.id) && isId(record.attempt) && isSha(record.sha) && isSha(record.tree) &&
      [WORKFLOW_ID, FULL].includes(record.workflow) && ["full", "reused", "fail", "unassigned", "superseded"].includes(record.result) &&
      (["fail", "superseded"].includes(record.result) || isId(record.job)));
    const superseded = record.result === "superseded";
    requireProof(superseded === (audit.windows?.[record.id]?.result === "superseded"));
    if (superseded) requireProof(record.workflow === WORKFLOW_ID && record.branch === "main" &&
      record.attempt === 1 && record.job === null && record.jobConclusion === null && isId(record.selector));
  }
  return audit;
}

async function lostAttempt(get, mainRun, tree, attempt, policy) {
  const path = `actions/runs/${mainRun.id}/attempts/${attempt}`;
  const [prior, page] = await Promise.all([get(path), get(`${path}/jobs?per_page=30`)]);
  requireProof(canonicalRun(prior, "main") && prior.id === mainRun.id && prior.run_attempt === attempt &&
    prior.head_sha === mainRun.head_sha && prior.head_commit?.id === mainRun.head_sha &&
    prior.head_commit.tree_id === tree && prior.check_suite_id === mainRun.check_suite_id &&
    prior.status === "completed" && ["failure", "cancelled"].includes(prior.conclusion));
  const job = matchingJob(page, policy.name);
  requireProof(isId(job?.id) && job.run_id === mainRun.id && job.run_attempt === attempt &&
    job.head_sha === mainRun.head_sha && equal(job.labels, [policy.label]) &&
    unassigned(job));
  return failedRecord(prior, job);
}

// GitHub's run list and attempt endpoint can disagree on updated_at for the same cancellation.
function cancellationEvidence({ updated, ...evidence }) {
  return evidence;
}

function policyRecords(audit, policy) {
  if (policy === MAC) return audit.records;
  // A Mac-only canary is never Windows evidence. Old audits have no Windows proof.
  requireProof(policy === WINDOWS && audit.windows && !Array.isArray(audit.windows));
  return audit.records.filter(record => record.workflow === WORKFLOW_ID).map(record => {
    const { job, jobConclusion, result } = audit.windows[record.id];
    requireProof(["full", "fail", "superseded"].includes(result));
    return { ...record, job, jobConclusion, result };
  });
}

async function authorize(api, { landing, mainRun, run, job, tree }, clock = Date.now, policy = MAC) {
  try {
    const attempt = mainRun.run_attempt;
    requireProof(canonicalRun(mainRun, "main") && attempt <= MAX_MAIN_ATTEMPT);
    const { get } = api;
    const workflow = await guardId(get);
    const [guard, initial] = await Promise.all([
      latestGuard(get, workflow, clock(), landing, api.histories), sources(get, clock(), api.histories),
    ]);
    const audit = await readAudit(api, guard, clock());
    // The guard can record a cancellation before GitHub starts the retry, or
    // omit it after supersession. Prove every earlier attempt in either case.
    const lost = await Promise.all(Array.from({ length: attempt - 1 }, (_, i) =>
      lostAttempt(get, mainRun, tree, i + 1, policy)));
    const audited = policyRecords(audit, policy);
    const own = audited.find(record => record.id === mainRun.id);
    if (own) requireProof(lost.some(record => equal(cancellationEvidence(record), cancellationEvidence(own))));
    const records = audited.filter(record => record !== own && record.tree === tree);
    const batch = records.filter(record => record.branch === BATCH && record.result !== "unassigned");
    requireProof(batch.length === 1 && batch[0].id === run.id && batch[0].attempt === run.run_attempt &&
      batch[0].job === job.id && batch[0].result === "full");
    function predecessor(r) {
      return policy === MAC && source(r) === "batch" && r.head_sha !== run.head_sha &&
        r.status === "completed" && r.conclusion === "cancelled" &&
        timestamp(r.created_at) < timestamp(run.created_at) && timestamp(r.updated_at) < timestamp(run.updated_at);
    }
    // Include every same-tree source, including canaries and manual runs on a
    // different commit. Only the current main attempt may be outstanding.
    function applicable(runs) {
      const current = runs.find(r => r.id === mainRun.id);
      requireProof(current?.status === "in_progress" && source(current) === "main" && current.run_attempt === attempt &&
        current.head_sha === mainRun.head_sha && current.head_commit.tree_id === tree);
      const matching = runs.filter(r => r !== current && r.head_commit.tree_id === tree &&
        (policy === MAC || source(r) !== "full"));
      requireProof(matching.length === records.length && matching.length <= 12 &&
        matching.every(r => (success(r) || predecessor(r)) && timestamp(r.updated_at) <= audit.auditedAt));
      return matching.sort((a, b) => a.id - b.id);
    }
    const before = applicable(initial);
    const verified = await Promise.all(before.map(async r => assess(await attemptJobs(get, r), r, policy, initial)));
    requireProof(verified.every((r, i) => r.result === "full" || r.result === "superseded" ||
      (r.result === "unassigned" && predecessor(before[i]))) &&
      equal(records.sort((a, b) => a.id - b.id), verified));
    const [final, latest, direct] = await Promise.all([
      sources(get, clock(), api.histories),
      latestGuard(get, workflow, clock(), landing, api.histories), get(`actions/runs/${guard.id}`),
    ]);
    const after = applicable(final);
    requireProof(equal(before.map(stamp), after.map(stamp)) &&
      before.every((r, i) => nextBatchStart(initial, r) === nextBatchStart(final, after[i])) &&
      equal(stamp(guard), stamp(latest)) &&
      equal(producer(direct, workflow), audit.producer) && equal(stamp(guard), stamp(direct)) &&
      clock() - audit.auditedAt < TTL);
    return true;
  } catch {
    return false;
  }
}

async function main(env) {
  requireProof(env.GITHUB_REPOSITORY === REPO && env.GITHUB_REF === "refs/heads/main");
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  requireProof(payload.repository?.id === REPO_ID && payload.repository.default_branch === "main");
  const api = githubReads(env.GITHUB_TOKEN, AbortSignal.timeout(120_000));
  try {
    const audit = await reconcile(api.get, {
      id: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT), sha: env.GITHUB_SHA,
      event: env.GITHUB_EVENT_NAME, upstream: payload.workflow_run, histories: api.histories,
    });
    await stage("artifact write", () =>
      writeFileSync(join(env.RUNNER_TEMP, "mac-audit.json"), JSON.stringify(audit), { flag: "wx" }));
  } finally {
    api.reportHistory(env.GITHUB_STEP_SUMMARY);
    process.stdout.write(`Guard usage: ${JSON.stringify(api.metrics())}\n`);
  }
}

module.exports = { githubReads, reconcile, authorize, readAudit, failureReason, AuditFailure, BATCH_JOBS, RECEIPT_STEP };
if (require.main === module) main(process.env).catch(error => {
  process.stderr.write(`Unable to reconcile macOS receipts (${failureReason(error)}). Reuse withheld.\n`);
  process.exitCode = 1;
});
