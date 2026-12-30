const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rerunNoRunner, retryBatch } = require('./rerun-no-runner.cjs');
const { BATCH_JOBS } = require('./ci-mac-guard.cjs');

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

async function pilot({ attempt = 1, change = () => {}, race = false, delay = 0, lost = false,
  calls = [], refuseFrom = Infinity, writes = [], tick = 0 } = {}) {
  let time = 0, created = 0, cancelled = false, reads = 0;
  const receipts = [], warnings = [];
  const snapshot = () => {
    const current = { ...run, run_attempt: attempt, workflow_id: 419584594, check_suite_id: 99,
      repository: fullRun.repository, event: 'push', head_branch: 'merge-train/batch',
      status: cancelled ? 'completed' : 'queued', conclusion: cancelled ? 'cancelled' : null };
    const jobs = BATCH_JOBS.map((name, i) => ({ name, id: attempt * 100 + i, run_id: run.id,
      head_sha: run.head_sha, run_attempt: attempt, status: 'completed', conclusion: 'success' }));
    Object.assign(jobs[0], { labels: ['macos-latest'], runner_id: cancelled && race ? 12 : 0,
      steps: [], created_at: new Date(created).toISOString(), status: current.status, conclusion: current.conclusion });
    const state = { current, jobs, sha: run.head_sha, total: jobs.length };
    change(state, ++reads);
    return state;
  };
  let state;
  const actions = {
    getWorkflowRun: async () => ({ data: (state = snapshot()).current }),
    listJobsForWorkflowRun: async () => ({ data: { jobs: state.jobs, total_count: state.total } }),
    cancelWorkflowRun: async () => {
      writes.push(['cancel', attempt, time - created]); cancelled = true;
      if (lost) throw Error('lost cancellation response');
    },
    reRunJobForWorkflowRun: async ({ job_id }) => {
      if (attempt >= refuseFrom) throw Object.assign(Error('refused'), {
        status: 403, response: { data: { message: 'Repeat refused\nprivate details' },
          headers: { authorization: 'private header' } },
      });
      if (lost && reads < 5) throw Error('not ready');
      writes.push(['retry', job_id]); cancelled = false; created = time; attempt++;
      if (lost) throw Error('lost rerun response');
    },
  };
  const git = { getRef: async () => ({ data: { object: { sha: state.sha } } }) };
  for (const api of [actions, git]) for (const [name, method] of Object.entries(api)) {
    api[name] = args => {
      time += tick;
      calls.push({ name, signal: args.request?.signal });
      return method(args);
    };
  }
  await retryBatch({ repo, rest: { actions, git }, id: run.id, log: line => receipts.push(line),
    warn: line => warnings.push(line), now: () => time, sleep: async ms => { time += ms + delay; delay = 0; } });
  return { writes, receipts, warnings, calls };
}

test('batch pilot gives each request a fresh 10 s signal and aborts a hung call', async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const timer = t.mock.method(AbortSignal, 'timeout', () => timeout(10));
  const { calls } = await pilot({ attempt: 8 });
  assert.equal(new Set(calls.map(c => c.signal)).size, calls.length);
  assert.ok(calls.every(c => c.signal instanceof AbortSignal));
  const rest = { actions: { getWorkflowRun: ({ request }) =>
    require('node:timers/promises').setTimeout(500, null, { signal: request.signal }) } };
  await assert.rejects(retryBatch({ id: run.id, repo, rest }), /aborted/i);
  assert.deepEqual(timer.mock.calls.map(c => c.arguments[0]), Array(calls.length + 1).fill(10000));
});

test('batch pilot fails loudly after one cancellation if the run never finishes', async () => {
  const writes = [], calls = [];
  await assert.rejects(pilot({ writes, calls, change: s => { s.current.status = 'queued'; } }),
    /45638721042.*attempt 1.*job 100.*cancelled: no/);
  assert.deepEqual(writes, [['cancel', 1, 45000]]);
  assert.equal(calls.filter(c => c.name === 'getWorkflowRun').length, 20);
});

test('batch pilot waits for the terminal job and does not repeat an accepted write on stale reads', async () => {
  const { writes, calls } = await pilot({ attempt: 8, change: (s, n) => {
    if (n === 3) Object.assign(s.jobs[0], { status: 'queued', conclusion: null });
    if (n === 5 || n === 6) {
      Object.assign(s.current, { run_attempt: 8, status: 'completed', conclusion: 'cancelled' });
      for (const job of s.jobs) { job.run_attempt = 8; job.id -= 100; }
      Object.assign(s.jobs[0], { status: 'completed', conclusion: 'cancelled' });
    }
  } });
  assert.deepEqual(writes, [['cancel', 8, 45000], ['retry', 800]]);
  assert.equal(calls.filter(c => c.name === 'getWorkflowRun').length, 7);
  assert.equal(calls.filter(c => c.name === 'listJobsForWorkflowRun').length, 5);
});

test('batch pilot bounds refused writes and identifies the stranded cancellation', async () => {
  const calls = [], writes = [];
  await assert.rejects(pilot({ calls, writes, refuseFrom: 1 }), /45638721042.*attempt 1.*job 100.*cancelled: yes/);
  assert.deepEqual(writes, [['cancel', 1, 45000]]);
  assert.equal(calls.filter(c => c.name === 'reRunJobForWorkflowRun').length, 18);
  const late = [];
  await assert.rejects(pilot({ calls: late, refuseFrom: 8 }), /attempt 8.*job 800.*cancelled: yes.*403: Repeat refused\.$/);
  assert.ok(late.length >= 146 && late.length <= 150);
});

test('batch pilot rejects an unreadable initial creation time before writing', async () => {
  for (const value of ['bad', null, 0]) {
    const { writes, receipts } = await pilot({ change: s => { s.jobs[0].created_at = value; } });
    assert.deepEqual(writes, []);
    assert.match(receipts.join(' '), /created_at/);
  }
});

test('batch pilot tolerates delayed peer publication even when started on a later attempt', async () => {
  for (const attempt of [7, 8]) for (const permanent of [false, true]) {
    let lists = 0;
    const { writes, receipts } = await pilot({ attempt, change: s => {
      if (s.current.run_attempt === 8 && ++lists <= (permanent ? Infinity : 3)) {
        s.jobs.pop();
        s.total = s.jobs.length;
      }
    } });
    assert.equal(writes.length, (8 - attempt) * 2 + (permanent ? 0 : 2));
    if (permanent) {
      assert.match(receipts.at(-1), /incomplete.*10.*11/);
      assert.equal(lists, 4);
    }
  }
});

test('batch pilot counts earlier retries, records races and leaves attempt nine waiting', async () => {
  const { writes, receipts, warnings } = await pilot({ attempt: 7, race: true });
  assert.deepEqual(writes, [['cancel', 7, 45000], ['retry', 700], ['cancel', 8, 45000], ['retry', 800]]);
  assert.match(receipts.join(' '), /race.*ceiling/);
  assert.equal(warnings.length, 1);
  assert.deepEqual((await pilot({ delay: 840000 })).writes, []);
});

test('batch pilot stops silently when a retry acquires its runner', async () => {
  const { writes, warnings } = await pilot({ change: s => {
    if (s.current.run_attempt === 2) s.jobs[0].runner_id = 45;
  } });
  assert.deepEqual(writes, [['cancel', 1, 45000], ['retry', 100]]);
  assert.deepEqual(warnings, []);
});

test('batch pilot reconciles lost writes and finishes an in-flight cancellation past the deadline', async () => {
  const { writes, calls } = await pilot({ lost: true, delay: 790000 });
  assert.deepEqual(writes, [['cancel', 1, 835000], ['retry', 100]]);
  assert.equal(calls.at(-1).name, 'getWorkflowRun');
  const all = await pilot();
  assert.equal(all.writes.length, 16);
  assert.deepEqual(all.writes.at(-1), ['retry', 800]);
});

test('batch pilot stops quietly after cancellation only for a moved head or external repeat', async () => {
  for (const edit of [s => { s.sha = 'b'.repeat(40); }, s => { s.current.run_attempt++; }]) {
    const { writes, receipts } = await pilot({ change: (s, n) => { if (n >= 3) edit(s); } });
    assert.deepEqual(writes, [['cancel', 1, 45000]]);
    assert.equal(receipts.length, 1);
  }
});

for (const { name, change, attempt = 8, tick = 100, delay, error, reads, repeats = 0,
  cancels = repeats || 1, requests, refuseFrom } of [
  { name: 'rejects a changed run', change: s => { s.current.check_suite_id++; }, error: /identity changed/ },
  { name: 'requires evidence of a moved head', change: s => { s.sha = undefined; }, error: /invalid batch head/ },
  { name: 'omits credentials in a refusal', change: () => {
    throw { status: 401, response: { data: { message: 'Authorization: Bearer private' } } };
  }, error: /not confirmed\. Last GitHub error: 401\.$/ },
  { name: 'stops the last error at a carriage return', change: (s, n) => {
    if (n === 3) throw { status: 502, response: { data: { message: 'Server Error\rghs_private' } } };
    s.current.status = 'queued';
  }, error: /not confirmed\. Last GitHub error: 502: Server Error\.$/ },
  { name: 'omits a line containing a GitHub token', change: () => {
    throw { status: 401, response: { data: { message: 'Rejected ghs_private' } } };
  }, error: /Last GitHub error: 401\.$/ },
  { name: 'reports a 403 without a message', change: () => {
    throw { status: 403 };
  }, error: /Last GitHub error: 403\.$/ },
  { name: 'drops an old refusal on the next attempt', change: (s, n) => {
    if (n === 3) throw { status: 502 };
    if (n === 5) s.jobs.pop();
    if (n === 6) throw Error('unavailable');
  }, repeats: 1, error: /attempt 9.*GitHub request failed$/ },
  { name: 'stops quietly with one request left', attempt: 1, change: (s, n) => {
    // Ten inconsistent job lists each on attempts one and eight cost 60 extra calls.
    if (n <= 12 || (n >= 34 && n <= 43)) s.total++;
  }, repeats: 8, requests: 149 },
  { name: 'reserves the final read with four requests left', attempt: 1, refuseFrom: 8, change: (s, n) => {
    if (n <= 4) s.current.status = 'queued';
  }, repeats: 22, cancels: 8, requests: 147, reads: 41, error: /attempt 8.*not confirmed/ },
  { name: 'rejects a changed Mac', change: s => { s.jobs[0].id += 100; },
    error: /Mac job changed/ },
  { name: 'rejects a failed Mac', change: s => { s.jobs[0].conclusion = 'failure'; }, error: /without cancellation/ },
  { name: 'rejects a failed peer', change: s => { s.jobs[1].conclusion = 'cancelled'; }, error: /unsuccessful/ },
  { name: 'waits out one inconsistent list', change: (s, n) => { if (n === 3) s.total++; }, repeats: 1 },
  { name: 'bounds persistently inconsistent lists', change: s => { s.total++; }, reads: 20, error: /not confirmed/ },
  { name: 'expires while waiting for cancellation', tick: 9000, delay: 765000,
    change: s => { s.current.status = 'queued'; }, reads: 13, error: /cancelled: no.*not confirmed/ },
  { name: 'confirms an accepted repeat on the last read', change: (s, n) => {
    if (n <= 20) s.current.run_attempt = 8;
  }, reads: 21, repeats: 1 },
  { name: 'rejects a changed run on the last read', change: (s, n) => {
    s.current.run_attempt = 8;
    if (n === 21) s.current.check_suite_id++;
  }, error: /identity changed/, reads: 21, repeats: 1 },
  { name: 'reaches nine with two extra reads each cycle', attempt: 1, change: (s, n) => {
    if (n % 5 === 3 || n % 5 === 4) s.current.status = 'queued';
  }, repeats: 8 },
  { name: 'clears the previous job and cancellation on a new attempt', change: (s, n) => {
    if (n === 4) s.jobs.pop();
    if (n === 5) throw Error('unavailable');
  }, repeats: 1, error: /attempt 9, job unknown, run seen cancelled: no/ },
]) {
  test(`batch pilot after cancellation: ${name}`, async () => {
    const calls = [], writes = [];
    const result = pilot({ attempt, tick, delay, calls, writes, refuseFrom, change: (s, n) => { if (n >= 3) change(s, n); } });
    if (error) await assert.rejects(result, error);
    else assert.match((await result).receipts.at(-1), /attempt 9: ceiling/);
    if (reads) assert.equal(calls.filter(c => c.name === 'getWorkflowRun').length, reads);
    if (requests) assert.equal(calls.length, requests);
    assert.equal(calls.filter(c => c.name === 'reRunJobForWorkflowRun').length, repeats);
    assert.equal(writes.filter(([action]) => action === 'cancel').length, cancels);
  });
}

test('batch pilot rechecks the exact push, unassigned Mac and all finished peers before cancellation', async () => {
  for (const change of [
    s => { s.current.event = 'pull_request'; }, s => { s.current.head_branch = 'main'; },
    s => { s.current.workflow_id++; }, s => { s.sha = 'b'.repeat(40); }, s => { s.current.run_attempt++; },
    s => { s.jobs[0].runner_id = 1; }, s => { s.jobs[0].runner_name = 'assigned'; },
    s => { s.jobs[0].steps = [{}]; }, s => { s.jobs[0].status = 'in_progress'; },
    s => { s.jobs[1].conclusion = 'failure'; }, s => { s.jobs[1].status = 'queued'; },
    s => { s.jobs[1].run_attempt++; }, s => { s.jobs.pop(); }, s => { s.jobs[1].name = macJob.name; },
    s => { s.jobs[0].id += 50; }, s => { s.jobs[0].created_at = 'bad'; }, s => { s.current.check_suite_id++; },
    s => { s.jobs[0].labels = ['macos-15-intel']; }, s => { s.jobs[0].run_id++; },
    s => { s.jobs[0].head_sha = 'b'.repeat(40); }, s => { s.jobs[0].id = s.jobs[1].id; },
  ]) {
    const { writes, receipts } = await pilot({ change: (s, n) => { if (n === 2) change(s); } });
    assert.deepEqual(writes, [], String(change));
    assert.equal(receipts.length, 1, String(change));
  }
});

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
