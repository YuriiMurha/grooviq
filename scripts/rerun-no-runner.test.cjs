const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rerunNoRunner } = require('./rerun-no-runner.cjs');

// Relevant fields from run 45638721042 attempt 1 and job 139291115499.
const run = {
  id: 45638721042,
  name: 'ci',
  path: '.github/workflows/ci.yml',
  event: 'pull_request',
  run_attempt: 1,
  head_sha: '9981e0949e7d70b408cd3e9c7909d7a7c9ba15d6',
  head_branch: 'perf/cache-reverb-decay',
  head_repository: { id: 1459356589, owner: { login: 'YuriiMurha' } },
  pull_requests: [],
};
const macJob = {
  id: 139291115499,
  name: 'rust (macos-latest)',
  conclusion: 'cancelled',
  steps: [],
  check_run_url: 'https://api.github.com/repos/YuriiMurha/grooviq/check-runs/139291115499',
};
const runnerFailure = {
  annotation_level: 'failure',
  message: 'The job was not acquired by Runner of type hosted even after multiple attempts',
};
const capacityNotice = {
  annotation_level: 'notice',
  message: 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.',
};
const repo = { owner: 'YuriiMurha', repo: 'grooviq' };

// Relevant fields from the Dec 9 scheduled canary and its unassigned job.
const fullRun = {
  id: 48367557822,
  workflow_id: 440145410,
  path: '.github/workflows/ci-mac-full.yml',
  name: 'Full macOS Rust verification',
  event: 'schedule',
  status: 'completed',
  conclusion: 'failure',
  run_attempt: 1,
  head_branch: 'main',
  head_sha: 'e3a7f18e2d3f27848189398fc9e0e132f0f6ce03',
  repository: { id: 1459356589 },
  head_repository: { id: 1459356589 },
};
const fullJob = {
  id: 148530537280,
  run_id: 48367557822,
  run_attempt: 1,
  head_sha: 'e3a7f18e2d3f27848189398fc9e0e132f0f6ce03',
  name: 'rust (macos-latest) (full verification)',
  status: 'completed',
  conclusion: 'cancelled',
  runner_id: 0,
  steps: [],
  check_run_url: 'https://api.github.com/repos/YuriiMurha/grooviq/check-runs/148530537280',
};

function scenario({
  event = run,
  jobs = [macJob],
  annotations = [runnerFailure, capacityNotice],
  currentSha = event.head_sha,
  currentRepoId = run.head_repository.id,
  latest = {},
  apiError,
} = {}) {
  const calls = [];
  const logs = [];
  const api = (name, data) => async (args) => {
    calls.push([name, args]);
    if (apiError === name) throw new Error('rate limited');
    return { data };
  };
  const pull = {
    number: 489,
    state: 'open',
    head: { sha: currentSha, ref: run.head_branch, repo: { id: currentRepoId } },
  };
  const rest = {
    actions: {
      listJobsForWorkflowRunAttempt: api('jobs', { jobs }),
      getWorkflowRun: api('run', { ...event, status: 'completed', ...latest }),
      reRunJobForWorkflowRun: api('rerun'),
    },
    checks: { listAnnotations: api('annotations', annotations) },
    pulls: { list: api('pulls', [pull]) },
    git: { getRef: api('ref', { object: { sha: currentSha } }) },
  };
  return {
    execute: () => rerunNoRunner({
      event, repo, rest, log: message => logs.push(message),
      paginate: async (method, args) => {
        const { data } = await method(args);
        return data.jobs ?? data;
      },
    }),
    calls,
    logs,
    reruns: () => calls.filter(([name]) => name === 'rerun').map(([, args]) => args),
  };
}

test('reruns the recorded no-runner cancellation on its current open PR', async () => {
  const { execute, calls, reruns, logs } = scenario();
  await execute();
  assert.deepEqual(calls.find(([name]) => name === 'jobs')?.[1], {
    ...repo, run_id: 45638721042, attempt_number: 1, per_page: 100,
  });
  assert.equal(calls.find(([name]) => name === 'annotations')?.[1].check_run_id, 139291115499);
  assert.equal(calls.find(([name]) => name === 'pulls')?.[1].head, 'YuriiMurha:perf/cache-reverb-decay');
  assert.deepEqual(reruns(), [{ ...repo, job_id: 139291115499 }]);
  assert.equal(logs.length, 1);
});

test('ignores supersession even with a macOS capacity notice', async () => {
  const superseded = {
    annotation_level: 'failure',
    message: 'Canceling since a higher priority waiting request for ci-ci-489 exists',
  };
  for (const annotations of [[superseded, capacityNotice], [superseded, runnerFailure]]) {
    const { execute, reruns } = scenario({ annotations });
    await execute();
    assert.deepEqual(reruns(), []);
  }
});

test('requires the runner acquisition annotation for unknown cancellations', async () => {
  for (const annotations of [[], [capacityNotice]]) {
    const { execute, reruns } = scenario({ annotations });
    await execute();
    assert.deepEqual(reruns(), []);
  }
});

test('ignores jobs that ran steps and jobs outside the required macOS check', async () => {
  for (const job of [
    { ...macJob, steps: [{ name: 'Checkout', conclusion: 'cancelled' }] },
    { ...macJob, name: 'rust (windows-latest)' },
    { ...macJob, steps: undefined },
  ]) {
    const { execute, calls, reruns } = scenario({ jobs: [job] });
    await execute();
    assert.deepEqual(reruns(), []);
    assert.deepEqual(calls.map(([name]) => name), ['jobs']);
  }
});

test('ignores events and branches outside PRs, main and the merge train', async () => {
  for (const event of [
    { ...run, event: 'push', head_branch: 'feature/x' },
    { ...run, event: 'merge_group', head_branch: 'main' },
    { ...run, event: 'workflow_dispatch', head_branch: 'main' },
    { ...run, event: 'workflow_dispatch' },
  ]) {
    const { execute, calls } = scenario({ event });
    await execute();
    assert.deepEqual(calls, [], `${event.event} ${event.head_branch}`);
  }
});

test('ignores attempt 2 and a delayed event after a rerun was already requested', async () => {
  const second = scenario({ event: { ...run, run_attempt: 2 } });
  await second.execute();
  assert.deepEqual(second.calls, []);
  const delayed = scenario({ latest: { run_attempt: 2 } });
  await delayed.execute();
  assert.deepEqual(delayed.reruns(), []);
});

test('requires the current SHA of the associated PR and the correct head repository', async () => {
  const event = { ...run, pull_requests: [{ number: 489 }] };
  for (const settings of [
    { event, currentSha: 'new-head' },
    { event, currentRepoId: 42 },
    { event: { ...run, pull_requests: [{ number: 500 }] } },
  ]) {
    const { execute, reruns } = scenario(settings);
    await execute();
    assert.deepEqual(reruns(), []);
  }
});

test('requires the exact current branch tip for main and the merge train', async () => {
  for (const branch of ['main', 'merge-train/batch']) {
    const event = { ...run, event: 'push', head_branch: branch };
    const current = scenario({ event });
    await current.execute();
    assert.deepEqual(current.calls.find(([name]) => name === 'ref')?.[1], {
      ...repo, ref: 'heads/' + branch,
    });
    assert.deepEqual(current.reruns(), [{ ...repo, job_id: 139291115499 }]);

    const stale = scenario({ event, currentSha: 'new-tip' });
    await stale.execute();
    assert.deepEqual(stale.reruns(), []);
  }
});

test('reruns only the macOS cancellation alongside a real failure', async () => {
  const failed = { ...macJob, id: 139291115552, name: 'rust (windows-latest)', conclusion: 'failure' };
  const { execute, reruns, logs } = scenario({ jobs: [
    failed, { ...macJob, id: 139291115500, conclusion: 'failure' }, macJob,
  ] });
  await execute();
  assert.deepEqual(reruns(), [{ ...repo, job_id: 139291115499 }]);
  assert.equal(logs.length, 3);
});

test('logs API errors and stops without retrying the request', async () => {
  for (const apiError of ['jobs', 'annotations', 'pulls', 'run', 'ref', 'rerun']) {
    const event = apiError === 'ref' ? { ...run, event: 'push', head_branch: 'main' } : run;
    const { execute, calls, reruns, logs } = scenario({ event, apiError });
    await execute();
    assert.equal(calls.filter(([name]) => name === apiError).length, 1, apiError);
    assert.equal(reruns().length, apiError === 'rerun' ? 1 : 0, apiError);
    assert.ok(logs.some(message => message.includes('rate limited')), apiError);
  }
});

function fullScenario(settings = {}) {
  return scenario({ event: fullRun, jobs: [fullJob], ...settings });
}

test('only reruns the full Mac job on a current scheduled or manually dispatched canary', async () => {
  for (const trigger of ['schedule', 'workflow_dispatch']) {
    const { execute, calls } = fullScenario({
      event: { ...fullRun, event: trigger },
      jobs: [macJob, fullJob],
    });
    await execute();
    assert.deepEqual(calls, [
      ['jobs', { ...repo, run_id: 48367557822, attempt_number: 1, per_page: 100 }],
      ['annotations', { ...repo, check_run_id: 148530537280, per_page: 100 }],
      ['run', { ...repo, run_id: 48367557822 }],
      ['ref', { ...repo, ref: 'heads/main' }],
      ['rerun', { ...repo, job_id: 148530537280 }],
    ], trigger);
  }
});

test('also accepts GitHub’s documented null runner ID for an unassigned canary job', async () => {
  const { execute, reruns } = fullScenario({ jobs: [{ ...fullJob, runner_id: null }] });
  await execute();
  assert.deepEqual(reruns(), [{ ...repo, job_id: 148530537280 }]);
});

test('rejects full canary events outside the canonical completed first attempt on main', async () => {
  for (const mismatch of [
    { id: 0 },
    { workflow_id: 123 },
    { path: '.github/workflows/other.yml' },
    { name: 'ci' },
    { repository: { id: 42 }, head_repository: { id: 42 } },
    { head_repository: { id: 42 } },
    { repository: undefined },
    { head_branch: 'feature/x' },
    { head_sha: undefined },
    { head_sha: 'not-a-commit-sha' },
    { event: 'pull_request' },
    { event: 'push' },
    { event: 'push', name: 'ci' },
    { status: 'in_progress' },
    { conclusion: 'success' },
    { run_attempt: 2 },
  ]) {
    const { execute, calls } = fullScenario({ event: { ...fullRun, ...mismatch }, jobs: [macJob, fullJob] });
    await execute();
    assert.deepEqual(calls, [], JSON.stringify(mismatch));
  }
});

test('rejects full canary jobs that differ from the unassigned, zero-step cancellation', async () => {
  for (const mismatch of [
    { id: 0 },
    { name: macJob.name },
    { runner_id: 100 },
    { runner_id: undefined },
    { steps: [{ name: 'Set up job' }] },
    { steps: undefined },
    { conclusion: 'failure' },
    { status: 'in_progress' },
    { run_id: 42 },
    { run_attempt: 2 },
    { head_sha: 'other-sha' },
    { check_run_url: undefined },
  ]) {
    const { execute, calls } = fullScenario({ jobs: [{ ...fullJob, ...mismatch }] });
    await execute();
    assert.deepEqual(calls.map(([name]) => name), ['jobs'], JSON.stringify(mismatch));
  }
});

test('requires a hosted acquisition failure annotation on the full canary', async () => {
  for (const annotations of [
    [capacityNotice],
    [{ ...runnerFailure, annotation_level: 'notice' }],
    [{ ...runnerFailure, message: runnerFailure.message.replace('hosted', 'self-hosted') }],
    [{ ...runnerFailure, message: `Example: ${runnerFailure.message}` }],
    [runnerFailure, { message: 'Canceling since a higher priority waiting request exists' }],
  ]) {
    const { execute, calls } = fullScenario({ annotations });
    await execute();
    assert.deepEqual(calls.map(([name]) => name), ['jobs', 'annotations'], JSON.stringify(annotations));
  }
});

test('refuses a canary attempt with multiple matches for the full Mac job', async () => {
  const { execute, reruns } = fullScenario({ jobs: [fullJob, { ...fullJob, id: fullJob.id + 1 }] });
  await execute();
  assert.deepEqual(reruns(), []);
});

test('rechecks the canary run identity and rejects a stale or replayed attempt', async () => {
  for (const latest of [
    { run_attempt: 2 },
    { status: 'queued' },
    { conclusion: 'success' },
    { id: 42 },
    { workflow_id: 42 },
    { path: '.github/workflows/other.yml' },
    { name: 'ci' },
    { event: 'workflow_dispatch' },
    { head_branch: 'other-branch' },
    { head_sha: run.head_sha },
    { repository: { id: 42 } },
    { head_repository: { id: 42 } },
  ]) {
    const { execute, calls } = fullScenario({ latest });
    await execute();
    assert.deepEqual(calls.map(([name]) => name), ['jobs', 'annotations', 'run'], JSON.stringify(latest));
  }

  const { execute, calls } = fullScenario({ currentSha: run.head_sha });
  await execute();
  assert.deepEqual(calls.map(([name]) => name), ['jobs', 'annotations', 'run', 'ref']);
});

test('preserves retries on a current fork PR with an empty associated PR list', async () => {
  const event = { ...run, head_repository: { id: 42, owner: { login: 'contributor' } } };
  const { execute, calls, reruns } = scenario({ event, currentRepoId: 42 });
  await execute();
  assert.equal(calls.find(([name]) => name === 'pulls')?.[1].head, 'contributor:perf/cache-reverb-decay');
  assert.deepEqual(reruns(), [{ ...repo, job_id: 139291115499 }]);
});
