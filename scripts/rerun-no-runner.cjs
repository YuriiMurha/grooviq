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

module.exports = { rerunNoRunner };
