const { execFileSync } = require("node:child_process");
const { appendFileSync, constants, readFileSync } = require("node:fs");
const { isDeepStrictEqual } = require("node:util");

const REPO = "YuriiMurha/grooviq";
const REPO_ID = 1459356589;
const WORKFLOW_ID = 419584594;
const WORKFLOW_PATH = ".github/workflows/ci.yml";
const BATCH = "merge-train/batch";
const MAC_JOB = "rust (macos-latest)";
const MAX_RUNS = 48;
const MAX_BATCH_ATTEMPT = 30;
const MAX_MEMBERS = 8;
const MAX_JOBS = 30;
// Ten reads for a singleton, three per extra squash. A carry needs the prior
// attempt headers and one matching job page. Ambiguous histories can run out.
const MAX_READS = 10 + 3 * (MAX_MEMBERS - 1) + MAX_BATCH_ATTEMPT;
const READ_LIMIT = new Error("read limit");
const LOOKBACK_MS = 6 * 60 * 60 * 1000;
const REQUIRED_STEPS = [
  "Set up job", "Run actions/checkout@v5", "Key the Rust cache on the root manifest",
  "Run rustup toolchain install", "Run Swatinem/rust-cache@v2",
  "Run ./.github/actions/setup-ui-node", "Run workspace tests", "Run workspace doctests",
  "RealtimeSanitizer no_alloc", "Complete job",
];

const MAC = { name: MAC_JOB, label: "macos-latest", os: "macOS", steps: REQUIRED_STEPS };
const WINDOWS = {
  name: "rust (windows-latest)", label: "windows-latest", os: "Windows",
  steps: [
    "Set up job", "Run actions/checkout@v5", "Key the Rust cache on the root manifest",
    "Run rustup toolchain install", "Run Swatinem/rust-cache@v2", "Run ./.github/actions/setup-ui-node",
    "Run npm ci", "Run npm run build", "Run cargo fmt --all --check",
    "Run cargo clippy --workspace --all-targets --all-features -- -D warnings", "Install cargo-nextest",
    "Run actions/setup-python@ece7cb06caefa5fff74198d8649806c4678c61a1",
    "Verify Windows Python UTF-8 stdout and stderr", "Test the replay report verifier",
    "Run workspace tests", "Verify native semantic replays in the workspace Nextest report",
    "Run workspace doctests", "Note-edit budget runner tests", "Optimized 10,000-note edit budget",
    "Optimized 8-second export budget", "Complete job",
  ],
};

const isSha = (value) => typeof value === "string" && /^[0-9a-f]{40}$/.test(value) && value !== "0".repeat(40);
const isId = (value) => Number.isSafeInteger(value) && value > 0;
const time = (value) => typeof value === "string" ? Date.parse(value) : NaN;
const success = (item) => item?.status === "completed" && item.conclusion === "success";
const wouldRun = (reason) => ({ decision: "would-run", reason });

function limitEvidenceReads(get) {
  let reads = 0;
  // Reject through Promise.all even if a parallel group crosses the budget.
  return async path => {
    if (++reads > MAX_READS) throw READ_LIMIT;
    return get(path);
  };
}

function cacheReason(cache, value) {
  if (value === "true") return null;
  if (value == null || value === "") return `${cache}-cache-status-missing`;
  if (value === "skipped" || value === "failure") return `${cache}-cache-status-${value}`;
  return `${cache}-cache-not-exact`;
}

function canonicalRun(run, branch) {
  return run?.event === "push" && run.head_branch === branch &&
    run.workflow_id === WORKFLOW_ID && run.path === WORKFLOW_PATH &&
    run.repository?.id === REPO_ID && run.head_repository?.id === REPO_ID &&
    isSha(run.head_sha) && isId(run.id) && isId(run.check_suite_id) && isId(run.run_attempt);
}

function commitMatches(commit, sha) {
  return commit?.sha === sha && isSha(commit.tree?.sha);
}

function singleParent(commit) {
  if (commit?.parents?.length === 1 && isSha(commit.parents[0]?.sha)) return commit.parents[0].sha;
  return null;
}

function readComposition(message) {
  if (typeof message !== "string" || message.length > 4096) return null;
  const lines = message.trimEnd().split("\n");
  if (lines[2] === "Train-Mac: required" && lines[3] === "") lines.splice(2, 2);
  const [title, blank, baseLine, ...trailers] = lines;
  const base = baseLine?.match(/^Train-Base: ([0-9a-f]{40})$/)?.[1];
  if (title !== "Merge train batch" || blank !== "" || !isSha(base)) return null;
  const members = [];
  const seen = new Set();
  let suspects = false;
  for (const trailer of trailers) {
    const [, kind, rawNumber, sha] = trailer.match(/^Train-(PR|Suspect): ([1-9][0-9]*) ([0-9a-f]{40})$/) ?? [];
    const number = Number(rawNumber);
    if (!isId(number) || !isSha(sha) || seen.has(number) || (kind === "PR" && suspects)) return null;
    seen.add(number);
    if (kind === "PR") members.push({ number, sha });
    else suspects = true;
  }
  return members.length > 0 && members.length <= MAX_MEMBERS ? { base, members } : null;
}

// A signed GitHub squash and the merged PR record corroborate each other. Check the synthetic
// prefixes too so a partial landing, unrelated squash or reordered member cannot stand in for the batch.
async function landingStart(get, main, synthetic, actor, cutoff, landing) {
  const composition = readComposition(synthetic.message);
  if (!composition) return null;
  const { base, members } = composition;
  landing.push(base);
  let next = cutoff;
  for (let index = members.length - 1; index >= 0; index--) {
    const { number, sha } = members[index];
    const mainParent = singleParent(main);
    const syntheticParent = singleParent(synthetic);
    if (!mainParent || !syntheticParent || main.committer?.email !== "noreply@github.com" ||
        main.verification?.verified !== true || main.verification.reason !== "valid") return null;
    const [pr, previousMain, previousSynthetic] = await Promise.all([
      get(`pulls/${number}`),
      index > 0 && get(`git/commits/${mainParent}`),
      index > 0 && get(`git/commits/${syntheticParent}`),
    ]);
    const merged = time(pr?.merged_at);
    const committed = time(main.committer.date);
    if (pr?.number !== number || pr.merged !== true || pr.merge_commit_sha !== main.sha ||
        pr.merged_by?.id !== actor || pr.base?.ref !== "main" || pr.base.repo?.id !== REPO_ID ||
        pr.head?.sha !== sha || pr.head.repo?.id !== REPO_ID ||
        !(committed <= merged && merged <= next)) return null;
    landing.push(main.sha);
    next = committed;
    if (index === 0) return mainParent === base && syntheticParent === base ? next : null;

    main = previousMain;
    synthetic = previousSynthetic;
    if (!commitMatches(main, mainParent) || !commitMatches(synthetic, syntheticParent) ||
        synthetic.tree.sha !== main.tree.sha ||
        synthetic.message?.trimEnd() !== `Train squash of #${members[index - 1].number}`) return null;
  }
  return null;
}

function sameRun(snapshot, run, attempt) {
  return canonicalRun(snapshot, BATCH) && snapshot.id === run.id &&
    snapshot.check_suite_id === run.check_suite_id && snapshot.head_sha === run.head_sha &&
    snapshot.actor?.id === run.actor.id && snapshot.run_attempt === attempt;
}

function acquiredJob(receipt, run, attempt, policy, name = policy.name) {
  if (!Array.isArray(receipt?.jobs) || receipt.jobs.length > MAX_JOBS ||
      receipt.total_count !== receipt.jobs.length) return null;
  const matches = receipt.jobs.filter(job => job?.name === name);
  if (matches.length !== 1) return null;
  const [job] = matches;
  const started = time(job.started_at);
  const completed = time(job.completed_at);
  if (!success(job) || !isId(job.id) || !isId(job.runner_id) ||
      job.runner_group_name !== "GitHub Actions" || !isDeepStrictEqual(job.labels, [policy.label]) ||
      job.run_id !== run.id || job.run_attempt !== attempt || job.head_sha !== run.head_sha ||
      !(started < completed) || !Array.isArray(job.steps) || job.steps.length > 100) return null;
  let previous = 0;
  for (const name of policy.steps) {
    const steps = job.steps.filter(step => step?.name === name);
    if (steps.length !== 1 || !success(steps[0]) || !isId(steps[0].number) || steps[0].number <= previous) return null;
    previous = steps[0].number;
  }
  return job;
}

// GitHub can assign a new ID/attempt to a carried job. It retains the execution times and steps.
function sameExecution(a, b) {
  return a.started_at === b.started_at && a.completed_at === b.completed_at &&
    a.runner_id === b.runner_id && isDeepStrictEqual(a.steps, b.steps);
}

async function executionAttempt(get, job, run, effectiveAttempt, policy) {
  const jobStart = time(job.started_at);
  const jobEnd = time(job.completed_at);
  const attemptStart = time(effectiveAttempt.run_started_at);
  if (jobStart >= attemptStart) return run.run_attempt;
  if (jobEnd > attemptStart) return null;
  const matches = [];
  // Bound concurrent reads while proving every prior attempt within the same receipt deadline.
  const width = 6;
  for (let start = 1; start < run.run_attempt; start += width) {
    const count = Math.min(width, run.run_attempt - start);
    const paths = Array.from({ length: count }, (_, i) => `actions/runs/${run.id}/attempts/${start + i}`);
    const attempts = await Promise.all(paths.map(get));
    for (const [i, earlier] of attempts.entries()) {
      const prior = start + i;
      if (!sameRun(earlier, run, prior) || earlier.status !== "completed") return null;
      if (!(time(earlier.run_started_at) <= jobStart && jobEnd <= time(earlier.updated_at))) continue;
      const origin = acquiredJob(await get(`${paths[i]}/jobs?per_page=${MAX_JOBS}`), run, prior, policy);
      if (origin && sameExecution(origin, job)) matches.push(prior);
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

const decideMacRustShadow = input => decideRustShadow(input, MAC);
const decideWindowsRustShadow = input => decideRustShadow(input, WINDOWS);

async function decideRustShadow(input, policy) {
  const { sha, before, runId, runAttempt, checkoutTree } = input;
  if (input.eventName !== "push" || input.ref !== "refs/heads/main" || input.repoId !== REPO_ID ||
      input.runnerOs !== policy.os || input.regularPush !== true || !isSha(sha) || !isSha(before) || input.after !== sha ||
      input.checkoutSha !== sha || !isSha(checkoutTree) || !isId(runId) || !isId(runAttempt)) {
    return wouldRun(`outside-main-${policy.os.toLowerCase()}-push`);
  }
  const cacheMiss = cacheReason("rust", input.rustCacheHit) ?? cacheReason("npm", input.npmCacheHit);
  if (cacheMiss) return wouldRun(cacheMiss);

  const get = limitEvidenceReads(input.get);

  try {
    const [mainRun, main] = await Promise.all([get(`actions/runs/${runId}`), get(`git/commits/${sha}`)]);
    const cutoff = time(mainRun?.created_at);
    if (!canonicalRun(mainRun, "main") || mainRun.id !== runId || mainRun.run_attempt !== runAttempt ||
        mainRun.head_sha !== sha || !Number.isFinite(cutoff) || !commitMatches(main, sha) ||
        main.tree.sha !== checkoutTree || singleParent(main) !== before) return wouldRun("main-unproven");

    const params = new URLSearchParams({ branch: BATCH, event: "push", per_page: String(MAX_RUNS) });
    const earliest = cutoff - LOOKBACK_MS;
    const dateForQuery = (timestamp) => new Date(timestamp).toISOString().replace(".000Z", "Z");
    const range = `${dateForQuery(earliest)}..${dateForQuery(cutoff)}`;
    const runsPath = "actions/workflows/ci.yml/runs";
    const list = await get(`${runsPath}?${params}&created=${encodeURIComponent(range)}`);
    if (!Array.isArray(list?.workflow_runs)) return wouldRun("evidence-unavailable");
    if (list.workflow_runs.length > MAX_RUNS || list.total_count !== list.workflow_runs.length) {
      return wouldRun("evidence-read-limit");
    }
    if (list.workflow_runs.some(item => !(earliest <= time(item?.created_at) && time(item.created_at) <= cutoff))) {
      return wouldRun("evidence-unavailable");
    }
    const candidates = list.workflow_runs.toSorted((a, b) => time(b.created_at) - time(a.created_at));
    const [run, runnerUp] = candidates;
    if (!canonicalRun(run, BATCH) || !isId(run.actor?.id)) return wouldRun("no-exact-batch");
    if (time(run.created_at) === time(runnerUp?.created_at) ||
        candidates.slice(1).some(other => other.head_sha === run.head_sha)) {
      return wouldRun("batch-superseded-or-ambiguous");
    }
    const synthetic = await get(`git/commits/${run.head_sha}`);
    if (!commitMatches(synthetic, run.head_sha) || synthetic.tree.sha !== checkoutTree) {
      return wouldRun("no-exact-batch");
    }
    const landing = [];
    const firstSquash = await landingStart(get, main, synthetic, run.actor.id, cutoff, landing);
    if (!firstSquash) return wouldRun("landing-unproven");

    if (!success(run) || run.run_attempt > MAX_BATCH_ATTEMPT || !(time(run.updated_at) < firstSquash)) {
      return wouldRun("landing-attempt-unproven");
    }
    const runPath = `actions/runs/${run.id}`;
    const attemptPath = `${runPath}/attempts/${run.run_attempt}`;
    const effective = await get(attemptPath);
    const completed = time(effective?.updated_at);
    // The run and attempt records can carry different update timestamps.
    if (!sameRun(effective, run, run.run_attempt) || !success(effective) ||
        !(time(run.created_at) <= time(effective.run_started_at) && time(effective.run_started_at) < completed &&
          completed < firstSquash)) return wouldRun("landing-attempt-unproven");

    const [receipt, latestJobs] = await Promise.all([
      get(`${attemptPath}/jobs?per_page=${MAX_JOBS}`),
      get(`${runPath}/jobs?filter=latest&per_page=${MAX_JOBS}`),
    ]);
    const unproven = policy === MAC ? "mac-job-unproven" : "windows-job-unproven";
    const job = acquiredJob(receipt, run, run.run_attempt, policy);
    const latestJob = acquiredJob(latestJobs, run, run.run_attempt, policy);
    if (!job || !latestJob || latestJob.id !== job.id || !sameExecution(latestJob, job) ||
        !(time(job.completed_at) <= completed)) return wouldRun(unproven);
    const execution = await executionAttempt(get, job, run, effective, policy);
    if (!execution) return wouldRun(unproven);

    params.set("head_sha", run.head_sha);
    params.set("per_page", "2");
    const [exact, latest] = await Promise.all([get(`${runsPath}?${params}`), get(runPath)]);
    if (exact?.total_count !== 1 || exact.workflow_runs?.length !== 1) {
      return wouldRun("batch-superseded-or-ambiguous");
    }
    if ([exact.workflow_runs[0], latest].some(snapshot => !sameRun(snapshot, run, run.run_attempt) ||
        !success(snapshot) || snapshot.updated_at !== run.updated_at)) return wouldRun("landing-attempt-unproven");

    input.onReceipt?.({ landing, mainRun, run, job, tree: checkoutTree });
    return {
      decision: "would-skip", runId: run.id, attempt: run.run_attempt, jobId: job.id,
      executionAttempt: execution, tree: checkoutTree,
    };
  } catch (error) {
    return wouldRun(error === READ_LIMIT ? "evidence-read-limit" : "evidence-unavailable");
  }
}

function formatShadowReport(result) {
  const line = `Mac Rust shadow: ${JSON.stringify(result)}`;
  if (result.decision !== "would-skip") return { line, summary: `${line}\n` };
  const run = `https://github.com/${REPO}/actions/runs/${result.runId}`;
  const attempt = `[Batch run ${result.runId}, attempt ${result.attempt}](${run}/attempts/${result.attempt})`;
  const job = `[macOS job ${result.jobId}](${run}/job/${result.jobId})`;
  return { line, summary: `${line}\n\n${attempt} · ${job}\n` };
}

async function observe() {
  const env = process.env;
  const checkout = (object) => execFileSync("git", ["rev-parse", "--verify", object], {
    encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  const policy = env.RUNNER_OS === "Windows" ? WINDOWS : MAC;
  let result, evidence;
  const started = performance.now();
  let receiptReads = 0, receiptMs;
  let approved = false;
  let guard;
  let guardResult = "not-checked";
  let archive = "not-read";
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    const deadline = performance.now() + 50_000;
    const signal = AbortSignal.timeout(20_000);
    const { githubReads, authorize } = require("./ci-mac-guard.cjs");
    const api = githubReads(env.GITHUB_TOKEN, signal);
    result = await decideRustShadow({
      eventName: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, repoId: event.repository?.id,
      regularPush: event.created === false && event.deleted === false && event.forced === false,
      runnerOs: env.RUNNER_OS, sha: env.GITHUB_SHA, after: event.after, before: event.before,
      checkoutSha: checkout("HEAD^{commit}"), checkoutTree: checkout("HEAD^{tree}"),
      runId: Number(env.GITHUB_RUN_ID), runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
      rustCacheHit: env.RUST_CACHE_HIT, npmCacheHit: env.NPM_CACHE_HIT,
      get: path => { receiptReads++; return api.get(path); },
      onReceipt: value => { evidence = value; },
    }, policy);
    receiptMs = Math.round(performance.now() - started);
    // Give the two history snapshots the unused receipt time, reserving
    // ten seconds of the one-minute step for process startup and reporting.
    const remaining = Math.floor(deadline - performance.now());
    if (evidence && remaining > 0) {
      guard = githubReads(env.GITHUB_TOKEN, AbortSignal.timeout(remaining));
      if (policy === WINDOWS) guard.onArchive = state => { archive = state; };
      approved = await authorize(guard, evidence, Date.now, policy);
      guardResult = approved ? "pass" : "unproven";
    }
  } catch {
    result = wouldRun("evidence-unavailable");
  }
  guard?.reportHistory(env.GITHUB_STEP_SUMMARY);
  result = {
    ...result, receiptReads, receiptMs: receiptMs ?? Math.round(performance.now() - started),
    ...(guard?.metrics() ?? { guardReads: 0, guardMs: 0 }),
  };
  if (policy === WINDOWS) {
    // Shadow only. A matching receipt alone is not guard approval. Never emit a step output.
    const eligible = approved && result.decision === "would-skip" && env.RECEIPT_REUSE_READY === "true";
    const report = {
      ...result, guard: guardResult, archive: archive === "reading" ? "reader-error" : archive,
      eligible, appliedMode: "full",
    };
    const line = `Windows Rust shadow: ${JSON.stringify(report)}\n`;
    process.stdout.write(line);
    try {
      if (env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, line, { flag: constants.O_WRONLY | constants.O_APPEND });
      }
    } catch {
      process.stderr.write("Unable to publish Windows Rust shadow summary. Running the full body.\n");
    }
    return;
  }
  const { line, summary } = formatShadowReport(result);
  process.stdout.write(`${line}\n`);
  if (evidence) process.stdout.write(`Mac Rust guard: ${approved ? "pass" : "unproven"}\n`);
  const reuse = approved && result.decision === "would-skip" && env.GROOVIQ_MAC_RUST_RECEIPT_REUSE === "true" &&
    env.RECEIPT_REUSE_READY === "true";
  if (!env.GITHUB_STEP_SUMMARY && !reuse) return;
  // The runner creates both files. Never authorize reuse without its visible receipt.
  const options = { flag: constants.O_WRONLY | constants.O_APPEND };
  try {
    appendFileSync(env.GITHUB_STEP_SUMMARY, summary, options);
    if (reuse) appendFileSync(env.GITHUB_OUTPUT, "reuse=1\n", options);
  } catch {
    if (reuse) {
      process.stderr.write("Failed to publish macOS Rust reuse approval. Running the full body.\n");
      process.exitCode = 1;
    }
  }
}

module.exports = {
  MAC, WINDOWS, decideMacRustShadow, decideWindowsRustShadow, formatShadowReport, limitEvidenceReads, REQUIRED_STEPS,
  acquiredJob, canonicalRun, isId, isSha, success, REPO, REPO_ID, BATCH, MAC_JOB, WORKFLOW_ID,
};
if (require.main === module) void observe();
