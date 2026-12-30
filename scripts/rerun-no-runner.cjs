const FULL_MAC_REPO_ID = 1459356589;
const FULL_MAC_WORKFLOW_ID = 440145410;
const FULL_MAC_JOB = 'rust (macos-latest) (full verification)';
const HOSTED_ACQUISITION_FAILURE = 'The job was not acquired by Runner of type hosted even after multiple attempts';

const isId = value => Number.isSafeInteger(value) && value > 0;

function isFullMacRun(run) {
  return run.name === 'Full macOS Rust verification' &&
    run.path === '.github/workflows/ci-mac-full.yml' &&
    run.workflow_id === FULL_MAC_WORKFLOW_ID && run.repository?.id === FULL_MAC_REPO_ID &&
    run.head_repository?.id === FULL_MAC_REPO_ID && run.head_branch === 'main' &&
    (run.event === 'schedule' || run.event === 'workflow_dispatch') &&
    run.status === 'completed' && run.conclusion !== 'success' &&
    isId(run.id) && /^[a-f0-9]{40}$/.test(run.head_sha);
}

async function isCurrentHead(event, repo, rest, paginate) {
  if (event.event !== 'pull_request') {
    const { data: ref } = await rest.git.getRef({ ...repo, ref: `heads/${event.head_branch}` });
    return ref.object.sha === event.head_sha;
  }

  const source = event.head_repository;
  if (!source?.id || !source.owner?.login) return false;

  // GitHub can send an empty pull_requests array, including for fork runs.
  const associated = event.pull_requests ?? [];
  const pulls = await paginate(rest.pulls.list, {
    ...repo, state: 'open', head: `${source.owner.login}:${event.head_branch}`, per_page: 100,
  });
  return pulls.some(pull => pull.state === 'open' && pull.head.repo?.id === source.id &&
    pull.head.ref === event.head_branch && pull.head.sha === event.head_sha &&
    (associated.length === 0 || associated.some(pr => pr.number === pull.number)));
}

async function rerunNoRunner({ event, repo, rest, paginate, log }) {
  const fullMac = isFullMacRun(event);
  const ordinaryCi = event.name === 'ci' && event.path === '.github/workflows/ci.yml' &&
    (event.event === 'pull_request' ||
      (event.event === 'push' && ['main', 'merge-train/batch'].includes(event.head_branch)));
  if (event.run_attempt !== 1 || !event.head_sha || !event.head_branch ||
      !(ordinaryCi || fullMac)) {
    log(`Run ${event.id}: outside the eligible first-attempt CI and full Mac runs`);
    return;
  }

  const run = { ...repo, run_id: event.id };
  let subject = `Run ${event.id}`;
  try {
    const jobs = await paginate(rest.actions.listJobsForWorkflowRunAttempt, {
      ...run, attempt_number: 1, per_page: 100,
    });
    const expectedJob = fullMac ? FULL_MAC_JOB : 'rust (macos-latest)';
    if (fullMac && jobs.filter(job => job.name === expectedJob).length > 1) {
      log(`${subject}: multiple jobs match the full macOS Rust check`);
      return;
    }
    const candidates = [];
    for (const job of jobs) {
      subject = `Job ${job.id}`;
      if (job.name !== expectedJob) {
        log(`${subject}: outside the targeted macOS Rust check`);
        continue;
      }
      if (job.conclusion !== 'cancelled' || !Array.isArray(job.steps) || job.steps.length !== 0) {
        log(`${subject}: requires a cancellation with zero steps`);
        continue;
      }
      // The API documents null for no assignment. Hosted cancellations also return zero.
      const unassigned = job.runner_id === null || job.runner_id === 0;
      if (fullMac && (!unassigned || job.status !== 'completed' || !isId(job.id) ||
          job.run_id !== event.id || job.run_attempt !== 1 || job.head_sha !== event.head_sha)) {
        log(`${subject}: requires an unassigned job from the triggering canary attempt`);
        continue;
      }

      const checkRunId = Number(job.check_run_url?.match(/\/check-runs\/(\d+)$/)?.[1]);
      if (!isId(checkRunId)) {
        log(`${subject}: missing check run ID`);
        continue;
      }
      const annotations = await paginate(rest.checks.listAnnotations, {
        ...repo, check_run_id: checkRunId, per_page: 100,
      });
      if (annotations.some(annotation => annotation.message.includes('Canceling since a higher priority waiting request'))) {
        log(`${subject}: superseded by another CI run`);
        continue;
      }
      const acquisitionFailed = annotations.some(annotation => fullMac
        ? annotation.annotation_level === 'failure' && annotation.message === HOSTED_ACQUISITION_FAILURE
        : annotation.message.includes('not acquired by Runner'));
      if (!acquisitionFailed) {
        log(`${subject}: missing runner acquisition failure annotation`);
        continue;
      }
      candidates.push(job.id);
    }
    if (candidates.length === 0) return;

    // A manual rerun or a replayed event can leave the original attempt in the payload.
    subject = `Run ${event.id}`;
    const { data: latest } = await rest.actions.getWorkflowRun(run);
    const firstAttempt = latest.run_attempt === 1 && latest.status === 'completed';
    if (fullMac && (!isFullMacRun(latest) || latest.id !== event.id ||
        latest.event !== event.event || latest.head_sha !== event.head_sha)) {
      log(`${subject}: latest run does not match the triggering canary`);
      return;
    }
    const current = firstAttempt && await isCurrentHead(event, repo, rest, paginate);
    for (const jobId of candidates) {
      subject = `Job ${jobId}`;
      if (!firstAttempt) {
        log(`${subject}: run is no longer on completed attempt 1`);
      } else if (!current) {
        log(`${subject}: triggering SHA is no longer the current head`);
      } else {
        await rest.actions.reRunJobForWorkflowRun({ ...repo, job_id: jobId });
        log(`${subject}: requested one rerun after runner acquisition failed`);
      }
    }
  } catch (error) {
    log(`${subject}: API error, stopping reruns (${String(error.message).replace(/[\r\n]+/g, ' ')})`);
  }
}

// Quality dispatches this separately from CI. It survives the batch cancellation
// and shares the automatic retry's concurrency group, including on later attempts.
async function retryBatch({ id, repo, rest, log, warn = log, now = Date.now,
  sleep = require('node:timers/promises').setTimeout }) {
  const { canonicalRun, BATCH, MAC_JOB, success, isSha } = require('./ci-mac-rust-shadow.cjs');
  const { BATCH_JOBS } = require('./ci-mac-guard.cjs');
  if (!isId(id)) throw Error('Invalid run ID');
  const end = now() + 14 * 60000;
  const REQUEST_LIMIT = 150, CANCEL_RESERVE = 30;
  let requests = 0, attempt = 'unknown', jobId = 'unknown', sawCancellation = false;
  let cancelPending = false, apiError = '';
  const remaining = () => REQUEST_LIMIT - requests;
  const context = () => `Batch ${id}, attempt ${attempt}, job ${jobId}`;
  const report = reason => log(`${context()}: ${reason}.`);
  const failure = reason => Error(`${context()}, run seen cancelled: ${sawCancellation ? 'yes' : 'no'}. ${reason}${apiError}`);
  function stop(reason) {
    if (cancelPending) throw failure(reason);
    return report(reason);
  }
  async function call(method, fields = { run_id: id }) {
    if (!remaining()) throw failure('Request limit reached');
    requests++;
    const signal = AbortSignal.timeout(10000);
    try {
      return (await method({ ...repo, ...fields, request: { signal } }))?.data;
    } catch (error) {
      // Retain the last GitHub refusal across reconciliation reads, never the request or headers.
      const status = error?.status;
      const message = error?.response?.data?.message;
      const line = typeof message === 'string' && message.split(/[\r\n]/, 1)[0];
      const safe = line && !/authorization\s*:|(?:bearer|token)\s+|gh[pousr]_|github_pat_/i.test(line);
      if (Number.isInteger(status)) apiError = `. Last GitHub error: ${status}${safe ? `: ${line}` : ''}.`;
      throw failure(signal.aborted ? 'GitHub request aborted after 10 s' : 'GitHub request failed');
    }
  }
  const read = () => call(rest.actions.getWorkflowRun);
  const first = await read();
  const valid = run => canonicalRun(run, BATCH) && run.id === id &&
    run.head_sha === first.head_sha && run.check_suite_id === first.check_suite_id;
  const empty = job => (job.runner_id === null || job.runner_id === 0) &&
    (job.runner_name == null || job.runner_name === '') &&
    Array.isArray(job.steps) && !job.steps.length;
  async function snapshot(run) {
    if (!valid(run) || run.run_attempt !== attempt) return { reason: 'run or attempt changed' };
    const ref = await call(rest.git.getRef, { ref: `heads/${BATCH}` });
    if (!isSha(ref?.object?.sha)) return { reason: 'invalid batch head' };
    if (ref.object.sha !== run.head_sha) return { moved: true, reason: 'batch head moved' };
    const { jobs, total_count } = await call(rest.actions.listJobsForWorkflowRun,
      { run_id: id, filter: 'latest', per_page: 100 });
    if (jobs.length < BATCH_JOBS.length) return {
      incomplete: true, reason: `incomplete job list (${jobs.length} of ${BATCH_JOBS.length})`,
    };
    const names = new Set(jobs.map(j => j.name));
    if (total_count !== jobs.length || jobs.length !== BATCH_JOBS.length || !BATCH_JOBS.every(n => names.has(n)) ||
        new Set(jobs.map(j => j.id)).size !== jobs.length || jobs.some(j => !isId(j.id) || j.run_id !== id ||
          j.head_sha !== run.head_sha || j.run_attempt !== attempt))
      return { inconsistent: true, reason: 'inconsistent batch jobs' };
    const peer = jobs.find(j => j.name !== MAC_JOB && !success(j));
    if (peer) return { reason: `${peer.name} is unfinished or unsuccessful` };
    const mac = jobs.find(j => j.name === MAC_JOB);
    if (mac.labels?.length !== 1 || mac.labels[0] !== 'macos-latest') return { reason: 'unexpected Mac label' };
    return { mac };
  }
  const waiting = (run, mac) => ['queued', 'in_progress'].includes(run.status) && run.conclusion === null &&
    mac?.status === 'queued' && mac.conclusion === null && empty(mac);
  const ceiling = () => {
    log(`Batch ${id}, attempt ${run.run_attempt}: ceiling after ${requests} API requests.`);
    warn(`Batch ${id} reached the retry ceiling. Leaving the last attempt waiting.`);
  };
  let run = first;
  while (valid(run)) {
    attempt = run.run_attempt;
    jobId = 'unknown';
    sawCancellation = false;
    apiError = '';
    let page = await snapshot(run);
    // The run counter advances before GitHub republishes carried peer jobs.
    for (let retry = 0; page.incomplete && attempt > 1 && retry < 3 && remaining() >= 3; retry++) {
      await sleep(5000);
      run = await read();
      page = await snapshot(run);
    }
    if (page.reason) return stop(page.reason);
    const { mac } = page;
    jobId = mac.id;
    if (!waiting(run, mac)) return stop('Mac assigned, started or no longer queued');
    const ready = typeof mac.created_at === 'string' ? Date.parse(mac.created_at) + 45000 : NaN;
    if (!Number.isFinite(ready)) return stop('invalid Mac created_at');
    // The final run, ref and jobs check must leave room to reconcile the cancellation.
    if (attempt >= 9 || Math.max(now(), ready) >= end || remaining() < 3 + CANCEL_RESERVE) return ceiling();
    await sleep(Math.max(0, ready - now()));
    run = await read();
    const { mac: latest, reason } = await snapshot(run);
    if (reason) return stop(reason);
    if (!waiting(run, latest)) return stop('Mac no longer waiting at cancellation check');
    if (latest.id !== mac.id || latest.created_at !== mac.created_at || now() < ready)
      return stop('job identity or wait changed');
    if (now() >= end) return ceiling();
    // A lost response can mean a successful write. Reconcile this attempt even
    // across the deadline, without cancelling twice or retrying any other job.
    cancelPending = true;
    await call(rest.actions.cancelWorkflowRun).catch(() => {});
    let accepted = false, outcome;
    // A poll can read the run, ref and jobs and request a repeat. Keep one final read.
    for (let poll = 0; poll < 18 && remaining() >= 5 && now() < end + 150000; poll++) {
      await sleep(5000);
      try { run = await read(); } catch { continue; }
      if (!valid(run)) return stop('run identity changed after cancellation request');
      if (run.run_attempt !== attempt) break;
      if (run.status === 'completed' && run.conclusion === 'cancelled') sawCancellation = true;
      if (accepted || run.status !== 'completed') continue;
      try { page = await snapshot(run); } catch { continue; }
      if (page.incomplete || page.inconsistent) continue;
      if (page.moved) return report(page.reason);
      if (page.reason) return stop(page.reason);
      const ended = page.mac;
      if (ended.id !== mac.id) return stop('Mac job changed after cancellation');
      if (ended.status !== 'completed') continue;
      if (ended.conclusion !== 'cancelled') return stop('Mac completed without cancellation');
      outcome = empty(ended) ? 'miss' : 'assignment race';
      try {
        await call(rest.actions.reRunJobForWorkflowRun, { job_id: mac.id });
        accepted = true;
      } catch { /* Recheck the attempt and head before retrying. */ }
    }
    if (outcome && run.run_attempt === attempt) run = await read();
    if (!valid(run)) return stop('run identity changed before retry confirmation');
    if (run.run_attempt > attempt && !outcome) return report('attempt changed externally');
    if (run.run_attempt !== attempt + 1) throw failure('Batch retry not confirmed');
    cancelPending = false;
    log(`${context()}: ${outcome}. Now on attempt ${run.run_attempt}.`);
    if (now() >= end || remaining() < 2) return ceiling();
    await sleep(10000);
  }
  return stop('not a current batch CI push');
}

module.exports = { rerunNoRunner, retryBatch };
