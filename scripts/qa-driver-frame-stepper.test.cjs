const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "../app/src-tauri/src/qa_driver/frame_stepper.js"), "utf8");

function hiddenWindow() {
  const native = new Map();
  let nextId = 0;
  const window = {
    requestAnimationFrame(callback) {
      if (typeof callback !== "function") throw new TypeError("Expected a callback");
      native.set(++nextId, callback);
      return nextId;
    },
    cancelAnimationFrame(id) { native.delete(id); },
    performance: { now: () => 55 },
  };
  runInNewContext(source, { window });
  assert.equal(typeof window.__grooviqQaStepFrame, "function", "the hidden harness must expose a frame step");
  return { window, native };
}

test("stepping runs one snapshot of pending callbacks with a shared timestamp", () => {
  const { window, native } = hiddenWindow();
  const calls = [];
  const first = window.requestAnimationFrame((time) => {
    calls.push(["first", time]);
    window.cancelAnimationFrame(cancelledDuringFrame);
    window.requestAnimationFrame(next => calls.push(["next", next]));
  });
  const cancelledDuringFrame = window.requestAnimationFrame(() => assert.fail("cancelled during the batch"));
  window.requestAnimationFrame(time => calls.push(["second", time]));
  const cancelledBeforeFrame = window.requestAnimationFrame(() => assert.fail("cancelled before the batch"));
  window.cancelAnimationFrame(cancelledBeforeFrame);
  const lateNativeCallback = native.get(first);

  const firstStep = window.__grooviqQaStepFrame();
  assert.equal(firstStep.ran, 2);
  assert.equal(firstStep.pending, 1);
  assert.deepEqual(calls, [["first", 55], ["second", 55]]);
  assert.equal(native.size, 1);
  lateNativeCallback(60);
  assert.equal(calls.length, 2, "native delivery must not repeat a stepped callback");

  const nextStep = window.__grooviqQaStepFrame();
  assert.equal(nextStep.ran, 1);
  assert.equal(nextStep.pending, 0);
  assert.deepEqual(calls[2], ["next", 55]);
  assert.equal(native.size, 0);
});

test("native delivery still runs a callback once on its genuine timestamp", () => {
  const { window, native } = hiddenWindow();
  const delivered = [];
  const id = window.requestAnimationFrame(time => delivered.push(time));
  const callback = native.get(id);
  native.delete(id);
  callback(123);
  assert.deepEqual(delivered, [123]);
  assert.equal(window.__grooviqQaStepFrame().ran, 0);
  assert.throws(() => window.requestAnimationFrame(null), TypeError);
});

test("a failing callback leaves the rest of the batch runnable and reports the failure", () => {
  const { window, native } = hiddenWindow();
  const failure = new Error("frame failure");
  let delivered = false;
  window.requestAnimationFrame(() => { throw failure; });
  window.requestAnimationFrame(() => { delivered = true; });
  assert.throws(() => window.__grooviqQaStepFrame(), error => error === failure);
  assert.equal(delivered, true);
  assert.equal(native.size, 0);
  assert.equal(window.__grooviqQaStepFrame().ran, 0);
});
