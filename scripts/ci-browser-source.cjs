const BATCH = "merge-train/batch";
const REPOSITORY = 1459356589;
const WORKFLOW = 419584594;
const sha = value => typeof value === "string" && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value);
const isId = value => Number.isSafeInteger(value) && value > 0;
const success = item => item?.status === "completed" && item.conclusion === "success";

function mainPush(context) {
  return context.eventName === "push" && context.ref === "refs/heads/main" &&
    context.payload?.repository?.id === REPOSITORY && sha(context.sha) &&
    context.payload.ref === context.ref && context.payload.after === context.sha &&
    context.payload.head_commit?.id === context.sha && sha(context.payload.head_commit.tree_id);
}

function matches(run, tree) {
  return sha(tree) && success(run) && isId(run.id) && isId(run.run_attempt) &&
    run.path === ".github/workflows/ci.yml" && run.workflow_id === WORKFLOW &&
    run.repository?.id === REPOSITORY && run.head_repository?.id === REPOSITORY &&
    run.event === "push" && run.head_branch === BATCH && sha(run.head_sha) &&
    run.head_commit?.id === run.head_sha && run.head_commit.tree_id === tree;
}

async function mainRef(context, rest) {
  if (!mainPush(context)) return "";
  try {
    const { data: ref } = await rest.git.getRef({ ...context.repo, ref: "heads/main" });
    if (ref?.ref === context.ref && ref.object?.type === "commit" && sha(ref.object.sha)) return ref.object.sha;
  } catch {
    // An uncertain ref must keep normal coverage.
  }
  return "";
}

// The ref can lag behind a landing. A descendant can also lose its pending
// run to concurrency or never trigger this workflow in the first place.
async function supersedingRun(context, rest, attempt, file, ref) {
  if (!mainPush(context) || attempt !== "1" || context.payload.forced !== false ||
      context.payload.deleted !== false || context.payload.created !== false) return "";
  const tip = ref ?? await mainRef(context, rest);
  if (!sha(tip) || tip === context.sha) return "";
  try {
    const { data } = await rest.repos.compareCommitsWithBasehead({
      ...context.repo, basehead: `${context.sha}...${tip}`, per_page: 1,
    });
    if (data.status !== "ahead" || !isId(data.ahead_by) || data.behind_by !== 0 ||
        data.base_commit?.sha !== context.sha || data.merge_base_commit?.sha !== context.sha) return "";
    const { data: page } = await rest.actions.listWorkflowRuns({
      ...context.repo, workflow_id: file, head_sha: tip, event: "push", branch: "main", per_page: 2,
    });
    if (page.total_count !== 1 || !Array.isArray(page.workflow_runs) || page.workflow_runs.length !== 1) return "";
    const [run] = page.workflow_runs;
    if (isId(run.id) && run.path === `.github/workflows/${file}` && run.event === "push" &&
        run.repository?.id === REPOSITORY && run.head_repository?.id === REPOSITORY &&
        run.head_branch === "main" && run.head_sha === tip && run.conclusion === null &&
        ["queued", "requested", "waiting", "pending", "in_progress"].includes(run.status)) return tip;
  } catch {
    // A failed history or replacement lookup cannot authorize a skip.
  }
  return "";
}

async function browserPlan(context, rest, attempt) {
  const ref = await mainRef(context, rest);
  if (!ref) return {};
  if (ref !== context.sha) {
    const superseded = await supersedingRun(context, rest, attempt, "ci.yml", ref);
    return superseded ? { superseded } : {};
  }
  try {
    const commit = context.payload.head_commit;
    const { data } = await rest.actions.listWorkflowRuns({
      ...context.repo, workflow_id: "ci.yml", branch: BATCH, event: "push", status: "success", per_page: 10,
    });
    if (!Array.isArray(data.workflow_runs) || !isId(data.total_count) ||
        data.workflow_runs.length !== Math.min(data.total_count, 10)) return {};
    const candidates = data.workflow_runs.filter(run => matches(run, commit.tree_id));
    return candidates.length === 1 ? { browser_run: String(candidates[0].id) } : {};
  } catch {
    return {};
  }
}

async function verifyBrowserSource(context, rest, source) {
  const id = Number(source);
  if (!mainPush(context) || !isId(id) || String(id) !== source) {
    throw Error("Invalid browser reuse context");
  }
  const args = { ...context.repo, run_id: id };
  const { data: run } = await rest.actions.getWorkflowRun(args);
  if (!matches(run, context.payload.head_commit.tree_id) || run.id !== id) throw Error("Batch no longer proves this tree");
  const { data: page } = await rest.actions.listJobsForWorkflowRun({ ...args, filter: "latest", per_page: 100 });
  const jobs = page.jobs.filter(job => job.name === "e2e");
  const [job] = jobs;
  const checks = job?.steps?.filter(step => step.name === "Require both complete successful browser projects");
  if (page.total_count !== page.jobs.length || jobs.length !== 1 || !success(job) || !isId(job.runner_id) ||
      job.head_sha !== run.head_sha || job.run_id !== id || job.run_attempt !== run.run_attempt ||
      checks?.length !== 1 || !success(checks[0])) {
    throw Error("Missing successful batch browser aggregate");
  }
  return `[Browser results reused from run ${id}](https://github.com/YuriiMurha/grooviq/actions/runs/${id})`;
}

module.exports = { supersedingRun, browserPlan, verifyBrowserSource };
