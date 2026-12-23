import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isMain } from './is-main.mjs';

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'check-entrypoints-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, 'linked scripts');
  symlinkSync(import.meta.dirname, scripts, 'junction');
  const empty = join(root, 'empty');
  mkdirSync(empty);
  function run(script, args = [], env = {}, options = []) {
    const result = spawnSync(process.execPath, [...options, join(scripts, script), ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, PATH: empty, ...env },
    });
    assert.ifError(result.error);
    return result;
  }
  return { root, scripts, empty, run };
}

test('real-path fallback distinguishes a linked entry point from an imported file', t => {
  const { scripts } = fixture(t);
  const filename = join(import.meta.dirname, 'e2e-browser-results.mjs');
  const original = process.argv[1];
  try {
    process.argv[1] = join(scripts, 'e2e-browser-results.mjs');
    assert.equal(isMain({ filename }), true);
    process.argv[1] = import.meta.filename;
    assert.equal(isMain({ filename }), false);
  } finally {
    process.argv[1] = original;
  }
});

for (const mode of ['aggregate-ci', 'aggregate', 'aggregrate-ci']) {
  test(`linked browser gate rejects ${mode} with no receipts`, t => {
    const { run, empty } = fixture(t);
    const result = run('e2e-browser-results.mjs', [mode, empty], { BROWSER_RESULT: 'success' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, mode === 'aggregate-ci' ? /ENOENT.*e2e-accounting/ : /expected receipt or aggregate-ci/);
  });
}

test('linked npm policy rejects an invalid command', t => {
  const { run } = fixture(t);
  const result = run('dependency-policy/npm-policy.mjs', ['invalid']);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /licenses\|audit\|report/);
});

test('linked stability runner validates its selection before starting browsers', t => {
  const { run } = fixture(t);
  const result = run('stability/run.mjs', [], { STABILITY_PROJECT: 'invalid' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /invalid stability project/);
});

test('linked stability accounting writes a failed summary for missing receipts', t => {
  const { run, root, empty } = fixture(t);
  const output = join(root, 'result.md');
  const result = run('stability/ci-sharded.mjs', [empty, output], {
    STABILITY_REPEATS: '1', BROWSER_RESULT: 'success', GITHUB_STEP_SUMMARY: join(root, 'step.md'),
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(readFileSync(output, 'utf8'), /ci-sharded-webkit-3-of-3/);
});

for (const [script, budget] of [
  ['notes-edit-budget.mjs', 'ten_thousand_notes_edit_in_under_50_ms'],
  ['export-budget.mjs', 'export_is_faster_than_real_time'],
]) {
  test(`linked ${script} invokes only its own Cargo test`, t => {
    const { run, root } = fixture(t);
    const preload = join(root, 'fake-cargo.cjs');
    writeFileSync(preload, `
      require('node:child_process').spawnSync = (command, args) => {
        console.log(command, args[args.indexOf('--') - 1]);
        return { status: 42 };
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const result = run(script, [], {}, ['--require', preload]);
    assert.equal(result.status, 42, result.stderr);
    assert.equal(result.stdout.trim(), `cargo ${budget}`);
  });
}
