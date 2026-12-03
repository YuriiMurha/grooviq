// Trusted synchronous qa-driver script. The host supplies config and polls snapshot().
if (window.__qaRoll) throw new Error("A roll probe is already armed");
const COUNT = 10000;
const STEPS = 256;
const END = STEPS * 240;
// Fit all seeded rows plus blank box corners in the native roll viewport.
const LOW = 60;
const HIGH = 71;
const MAX_SAMPLES = 360;
const stage = config.stage;
const owner = config.owner === true;
let state = { state: "running", stage };
let progress = stage;
const abort = new AbortController();
const expire = setTimeout(() => abort.abort(new Error(`Probe deadline during ${progress}`)),
  stage === "seed" ? 30000 : 78000);
const restore = [];
const nativeRaf = window.requestAnimationFrame.bind(window);
const nativeCancel = window.cancelAnimationFrame.bind(window);
const evidence = { seed: config.seed, phases: {} };

window.__qaRoll = {
  snapshot(requested) {
    if (requested !== stage) throw new Error("Wrong roll probe stage");
    return state;
  },
};

function mark(name) {
  progress = name;
  state = { state: "running", stage: name };
}

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

class WaitExpired extends Error {}

function bounded(promise) {
  const { signal } = abort;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function sleep(ms) {
  let timer;
  return bounded(new Promise(resolve => { timer = setTimeout(resolve, ms); })).finally(() => clearTimeout(timer));
}

async function until(read, timeout, reason) {
  const deadline = performance.now() + timeout;
  for (;;) {
    abort.signal.throwIfAborted();
    const value = await read();
    if (value) return value;
    if (performance.now() >= deadline) throw new WaitExpired(reason);
    await sleep(45);
  }
}

function invoke(cmd, args) {
  abort.signal.throwIfAborted();
  return bounded(window.__TAURI_INTERNALS__.invoke(cmd, args));
}

async function readNotes() {
  // GQN1 from app/ui/src/api/notes.ts, read independently of the React note store.
  const buffer = await invoke("pattern_notes");
  const v = new DataView(buffer);
  check(v.byteLength >= 16 && v.getUint32(0, true) === 0x314e5147, "Invalid native GQN1 header");
  const count = v.getUint32(8, true);
  check(v.byteLength === 16 + count * 24 && count <= COUNT + 50, "Unexpected native note buffer size");
  const notes = [];
  for (let o = 16; o < v.byteLength; o += 24) {
    notes.push({
      id: v.getUint32(o, true), channel: v.getUint32(o + 4, true), tick: v.getUint32(o + 8, true),
      length: v.getUint32(o + 12, true), velocity: v.getFloat32(o + 16, true),
      key: v.getUint8(o + 20), slide: (v.getUint8(o + 21) & 1) !== 0,
    });
  }
  return { revision: v.getUint32(4, true), notes };
}

async function seedRoll() {
  await until(() => document.querySelector(".rack"), 6000, "Project rack did not load");
  const fresh = await invoke("project_view");
  const original = await readNotes();
  check(fresh.path === null && !fresh.dirty && !fresh.recording && fresh.channels.length === 0 &&
    original.notes.length === 0, "Seed requires a fresh, empty disposable project");
  const withSynth = await invoke("channel_add_synth", { preset: "Init", generation: fresh.generation });
  check(withSynth.channels.length === 1 && withSynth.generation === fresh.generation, "Native synth was not added");
  const channel = withSynth.channels[0].id;
  const patternId = withSynth.pattern.id;
  const generation = withSynth.generation;
  const scene = await invoke("project_edit", {
    edit: { kind: "setPatternLength", steps: STEPS },
    generation,
    stamp: { patternId, generation, revision: withSynth.notesRevision },
  });
  check(scene.pattern.id === patternId && scene.pattern.steps === STEPS, "Native pattern length was not accepted");

  let seed = 2024;
  const rand = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed * n / 4294967296);
  };
  const expected = new Map();
  let revision = scene.notesRevision;
  // Batches keep the largest bridge request small and walk the real revision sequence.
  for (let base = 0; base < COUNT; base += 500) {
    const add = Array.from({ length: 500 }, (_, i) => ({
      channel, tick: Math.floor((base + i) * (END - 3840) / COUNT),
      length: 240 + rand(660), key: LOW + rand(HIGH - LOW + 1),
      velocity: Math.fround(0.5 + rand(50) / 100), slide: false,
    }));
    const ack = await invoke("notes_edit", { edit: { patternId, generation, baseRevision: revision, add, update: [], delete: [] } });
    check(!ack.reload && !ack.ignoredIds.length && ack.addedIds.length === add.length && ack.revision > revision,
      "Native note seed batch was refused or clamped");
    ack.addedIds.forEach((id, i) => expected.set(id, add[i]));
    revision = ack.revision;
  }
  const accepted = await readNotes();
  check(accepted.revision === revision && accepted.notes.length === COUNT && expected.size === COUNT &&
    accepted.notes.every(({ id, ...note }) => Object.keys(note).every(k => note[k] === expected.get(id)?.[k])),
  "Native seed readback differs from the accepted notes");
  return { state: "seeded", seed: { count: COUNT, revision, patternId, generation, channel, steps: STEPS } };
}

const canvas = () => document.querySelector(".roll-canvas");
const round = value => Math.round(value * 1000) / 1000;

function observeFrames() {
  const pending = new Map();
  const uniforms = new WeakMap();
  const locations = new WeakMap();
  const view = {};
  let context;
  let observedContext;
  let instances;
  let drawn;
  let sample = null;
  let sampleBefore;
  let sampleRaf;
  let pumpId;
  let rollDraws = 0;
  let forcing = false;
  let activeCallback = false;

  function patch(object, name, wrap) {
    const own = Object.getOwnPropertyDescriptor(object, name);
    object[name] = wrap(object[name]);
    restore.push(() => {
      if (own) Object.defineProperty(object, name, own);
      else delete object[name];
    });
  }

  patch(HTMLCanvasElement.prototype, "getContext", original => function (type, ...args) {
    const result = original.call(this, type, ...args);
    if (this.matches(".roll-canvas") && result) observedContext = type;
    return result;
  });

  if (typeof WebGL2RenderingContext !== "undefined") {
    const proto = WebGL2RenderingContext.prototype;
    patch(proto, "getUniformLocation", original => function (program, name) {
      const result = original.call(this, program, name);
      if (result && this.canvas.matches(".roll-canvas")) locations.set(result, name);
      return result;
    });
    for (const [method, key] of [["uniform4f", "uView"], ["uniform2f", "uSize"], ["uniform3f", "uTime"]]) {
      patch(proto, method, original => function (location, ...args) {
        const result = original.call(this, location, ...args);
        if (locations.get(location) === key) {
          if (!uniforms.has(this)) uniforms.set(this, {});
          uniforms.get(this)[key] = args;
        }
        return result;
      });
    }
    patch(proto, "drawArraysInstanced", original => function (mode, first, vertices, count) {
      const result = original.call(this, mode, first, vertices, count);
      const data = uniforms.get(this);
      if (activeCallback && data?.uView && data.uSize && data.uTime &&
          this.canvas.matches(".roll-canvas") && mode === this.TRIANGLE_STRIP && first === 0 && vertices === 4) {
        const [scrollTick, topKey, tickPx, keyPx] = data.uView;
        const [cssWidth, cssHeight] = data.uSize;
        Object.assign(view, { scrollTick, topKey, tickPx, keyPx, cssWidth, cssHeight, endTick: data.uTime[2] });
        context = this;
        instances = count;
        drawn = count;
        rollDraws++;
      }
      return result;
    });
  }

  patch(window, "requestAnimationFrame", original => function (callback) {
    const wrapped = timestamp => {
      if (!pending.delete(id)) return;
      drawn = undefined;
      activeCallback = true;
      const start = performance.now();
      try {
        callback(timestamp);
      } catch (error) {
        abort.abort(error);
      } finally {
        const wall = performance.now() - start;
        activeCallback = false;
        if (drawn !== undefined && sample && sample.drawMs.length < MAX_SAMPLES) {
          sample.drawMs.push(round(wall));
          if (forcing) sample.forcedDraws++;
          sample.minInstances = Math.min(sample.minInstances ?? drawn, drawn);
          sample.maxInstances = Math.max(sample.maxInstances ?? drawn, drawn);
        }
      }
    };
    const id = original.call(window, wrapped);
    pending.set(id, wrapped);
    return id;
  });
  patch(window, "cancelAnimationFrame", original => function (id) {
    pending.delete(id);
    return original.call(window, id);
  });

  function useTimer() {
    // Hidden WKWebView can throttle timers. Sample work inside the callback and treat
    // the wait between turns as harness delay. For stepped input-to-draw probes, yield
    // UI tasks with MessageChannel to avoid the hidden timer wait.
    // Execute callbacks already registered with WebKit once, after cancelling their native
    // request. Their next real request stays pending when instrumentation is removed.
    const pump = () => {
      const now = performance.now();
      forcing = true;
      try {
        for (const [id, callback] of [...pending]) {
          nativeCancel(id);
          callback(now);
        }
      } finally {
        forcing = false;
      }
      if (!abort.signal.aborted) pumpId = setTimeout(pump, 16);
    };
    pumpId = setTimeout(pump, 16);
    restore.push(() => clearTimeout(pumpId));
  }

  function frame() {
    let id;
    const promise = new Promise(resolve => {
      id = window.requestAnimationFrame(t => {
        if (sample && evidence.mode === "raf" && !owner) {
          if (sampleBefore !== undefined && t > sampleBefore && sample.intervalsMs.length < MAX_SAMPLES) {
            sample.intervalsMs.push(round(t - sampleBefore));
          }
          sampleBefore = t;
        }
        resolve(t);
      });
    });
    return bounded(promise).finally(() => window.cancelAnimationFrame(id));
  }

  function record(next) {
    nativeCancel(sampleRaf);
    sample = next;
    sampleBefore = undefined;
    if (!sample || !owner) return;
    const tick = t => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) evidence.foregroundLost = true;
      if (sampleBefore !== undefined && t > sampleBefore) {
        if (sample.intervalsMs.length < MAX_SAMPLES) sample.intervalsMs.push(round(t - sampleBefore));
        else sample.truncated = true;
      }
      sampleBefore = t;
      sampleRaf = nativeRaf(tick);
    };
    sampleRaf = nativeRaf(tick);
  }
  restore.push(() => record(null));

  function scene() {
    const el = canvas();
    if (!el || !context || context.canvas !== el || context.isContextLost()) return null;
    return { ...view, width: el.width, height: el.height, dpr: window.devicePixelRatio || 1, instances };
  }

  function describe() {
    const info = context.getExtension("WEBGL_debug_renderer_info");
    return { ...scene(), context: "webgl2", renderer: String(context.getParameter(
      info ? info.UNMASKED_RENDERER_WEBGL : context.RENDERER)) };
  }

  return {
    useTimer, frame, scene, describe,
    get draws() { return rollDraws; },
    get observedContext() { return observedContext; },
    record,
  };
}

function genuineBaseline() {
  return bounded(new Promise(resolve => {
    let id;
    let last;
    let delivered = 0;
    const intervalsMs = [];
    const start = performance.now();
    const finish = () => {
      clearTimeout(timer);
      nativeCancel(id);
      resolve({ delivered, intervalsMs, windowMs: round(performance.now() - start) });
    };
    const timer = setTimeout(finish, 4500);
    const tick = t => {
      delivered++;
      if (last !== undefined) intervalsMs.push(round(t - last));
      last = t;
      if (intervalsMs.length >= 120) finish();
      else id = nativeRaf(tick);
    };
    id = nativeRaf(tick);
    restore.push(() => { clearTimeout(timer); nativeCancel(id); });
  }));
}

class Unsupported extends Error {}
function supported(condition, reason) {
  if (!condition) throw new Unsupported(reason);
}

function keyboard(key) {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }));
}

function pointer(type, { x, y }) {
  canvas().dispatchEvent(pointerEvent(type, x, y));
}

function pointerEvent(type, x, y) {
  return new PointerEvent(type, {
    clientX: x, clientY: y, button: type === "pointermove" ? -1 : 0,
    buttons: type === "pointerup" ? 0 : 1, pointerId: 1, pointerType: "mouse",
    bubbles: true, cancelable: true,
  });
}

function wheel(x, y, deltaX, deltaY, modifiers = {}) {
  const rect = canvas().getBoundingClientRect();
  canvas().dispatchEvent(new WheelEvent("wheel", {
    clientX: rect.left + x, clientY: rect.top + y, deltaX, deltaY,
    ...modifiers, bubbles: true, cancelable: true,
  }));
}

function at(v, tick, key) {
  const rect = canvas().getBoundingClientRect();
  const x = (tick - v.scrollTick) * v.tickPx;
  const y = (v.topKey - key - 0.5) * v.keyPx;
  supported(x >= 1 && x < rect.width - 1 && y >= 1 && y < rect.height - 1,
    "Gesture point is outside the actual roll canvas");
  return { x: rect.left + x, y: rect.top + y };
}

function tool(name) {
  const button = [...document.querySelectorAll(".roll-tool")].find(el => el.textContent.trim() === name);
  supported(button, `Roll ${name} tool is unavailable`);
  button.click();
}

async function drag(observer, from, path, duration) {
  pointer("pointerdown", from);
  let held = true;
  try {
    const start = await observer.frame();
    let t = 0;
    do {
      pointer("pointermove", path(Math.min(t, 1)));
      t = ((await observer.frame()) - start) / duration;
    } while (t < 1);
    pointer("pointerup", path(1));
    held = false;
    await observer.frame();
  } finally {
    if (held) canvas()?.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1, bubbles: true }));
  }
}

function top(notes, tick, key) {
  for (let i = notes.length - 1; i >= 0; i--) {
    const note = notes[i];
    if (note.tick <= tick && note.tick + note.length > tick && note.key === key) return note;
  }
  return null;
}

function prepareBox(observer, notes, from, to, resize) {
  const v = observer.scene();
  const a = at(v, from, HIGH + 2);
  const b = at(v, to, LOW - 1);
  const left = canvas().getBoundingClientRect().left;
  const actualTick = point => v.scrollTick + (pointerEvent("pointermove", point.x, point.y).clientX - left) / v.tickPx;
  const first = actualTick(a);
  const last = actualTick(b);
  const selected = new Set(notes.filter(n => n.tick < last && n.tick + n.length > first).map(n => n.id));
  const [min, max] = resize ? [150, 250] : [800, 1200];
  supported(selected.size >= min && selected.size <= max, `Box would select ${selected.size} notes`);
  for (const n of notes) {
    if (!selected.has(n.id) || n.key < LOW || n.key > HIGH) continue;
    const tick = resize ? n.tick + n.length - 1.5 / v.tickPx : n.tick + Math.min(20, n.length / 4);
    if (tick <= first || tick >= last) continue;
    const grab = at(v, tick, n.key);
    const pointerTick = actualTick(grab);
    const remainderPx = (n.tick + n.length - pointerTick) * v.tickPx;
    const edgePx = Math.min(6, n.length * v.tickPx / 2);
    if (pointerTick < first + 10 || pointerTick > last - 10 ||
        (resize ? remainderPx > edgePx : remainderPx <= edgePx) || top(notes, pointerTick, n.key)?.id !== n.id) continue;
    const travel = Math.max(12, (resize ? 960 : 1920) * v.tickPx);
    const destination = at(v, tick + travel / v.tickPx, n.key);
    return { a, b, grab, destination, selected };
  }
  throw new Unsupported("No selectable note body or edge in the visible box");
}

async function nativeCommit(before, kind, expected) {
  const after = await until(async () => {
    const candidate = await readNotes();
    return candidate.revision > before.revision && candidate.notes.length >= before.notes.length + (kind === "draw" ? 1 : 0)
      ? candidate : null;
  }, 4500, `No native revision advance for ${kind}`);
  const old = new Map(before.notes.map(n => [n.id, n]));
  const changed = new Set();
  let added = 0;
  for (const n of after.notes) {
    const prev = old.get(n.id);
    if (!prev) {
      added++;
      check(kind === "draw" && n.channel === evidence.seed.channel && n.key === HIGH + 3, "Unexpected drawn native note");
      continue;
    }
    old.delete(n.id);
    check(prev.channel === n.channel && prev.slide === n.slide && prev.velocity === n.velocity,
      `Unexpected metadata change during ${kind}`);
    if (prev.tick === n.tick && prev.key === n.key && prev.length === n.length) continue;
    check(kind === "move" ? n.tick > prev.tick && n.key === prev.key && n.length === prev.length
      : kind === "resize" && n.length > prev.length && n.tick === prev.tick && n.key === prev.key,
    `Wrong native note delta for ${kind}`);
    changed.add(n.id);
  }
  check(old.size === 0 && (kind === "draw" ? added === expected && changed.size === 0
    : added === 0 && changed.size === expected.size && [...changed].every(id => expected.has(id))),
  `Native notes did not match the ${kind} selection`);
  return { after, commit: { before: before.revision, after: after.revision, changed: changed.size,
    added, count: after.notes.length } };
}

async function measureRoll() {
  await until(() => document.querySelector(".rack"), 6000, "Reloaded project rack did not load");
  const view = await invoke("project_view");
  let notes = await readNotes();
  const seed = evidence.seed;
  check(view.generation === seed.generation && view.pattern.id === seed.patternId &&
    view.pattern.steps === STEPS && view.path === null && view.channels.length === 1 &&
    view.channels[0].id === seed.channel && notes.revision === seed.revision && notes.notes.length === COUNT &&
    notes.notes.every(n => n.channel === seed.channel), "Reload did not preserve the seeded native scene");

  const observer = observeFrames();
  keyboard("F7");
  keyboard("F6");
  mark("raf-baseline");
  evidence.baseline = await genuineBaseline();
  if (owner && evidence.baseline.delivered < 21) {
    return { ...evidence, state: "done", mode: "blocked", reason: "Insufficient genuine rAF in the visible QA window" };
  }
  evidence.mode = evidence.baseline.delivered >= 21 ? "raf" : "timer-work";
  if (evidence.mode === "timer-work") observer.useTimer();
  mark("roll-draw-ready");
  try {
    await until(() => {
      const scene = observer.scene();
      return scene && scene.instances === COUNT && scene.endTick === END && scene.cssWidth > 0 && scene.cssHeight > 0;
    }, 7500, "No roll WebGL2 draw matching the 10,000-note native scene");
  } catch (error) {
    if (!(error instanceof WaitExpired)) throw error;
    const rect = canvas()?.getBoundingClientRect();
    const scene = observer.scene();
    const reason = `${error.message}. Context: ${observer.observedContext ?? "unobserved"}; ` +
      `canvas: ${rect ? `${rect.width}x${rect.height}` : "absent"}; ` +
      `instances: ${scene?.instances ?? "unobserved"}; end tick: ${scene?.endTick ?? "unobserved"}.`;
    return { ...evidence, state: "done", mode: "blocked", attemptedMode: evidence.mode, reason };
  }
  evidence.canvas = observer.describe();
  if (evidence.mode === "raf") {
    mark("roll-idle");
    const idle = { drawMs: [], intervalsMs: [], forcedDraws: 0 };
    evidence.idle = idle;
    observer.record(idle);
    for (let i = 0; i < 61; i++) await observer.frame();
    observer.record(null);
  }

  async function phase(name, prepare, run) {
    mark(name);
    const sampling = { drawMs: [], intervalsMs: [], forcedDraws: 0 };
    evidence.phases[name] = sampling;
    let work;
    // Keep geometry discovery and full GQN1 readback outside the browser interval windows.
    try {
      work = await prepare();
    } catch (error) {
      if (!(error instanceof Unsupported)) throw error;
      Object.assign(sampling, { status: "unsupported", reason: error.message });
      return;
    }
    observer.record(sampling);
    let verify;
    try {
      await observer.frame();
      verify = await run(work);
      if (owner && (name === "move" || name === "draw" || name === "resize")) {
        const ackRevision = notes.revision + (name === "draw" ? 12 : 1);
        await until(async () => (await invoke("project_view")).notesRevision >= ackRevision,
          4500, `Native ${name} acknowledgement did not arrive`);
        await observer.frame();
      }
      await observer.frame();
    } finally {
      observer.record(null);
    }
    const proof = await verify();
    if (sampling.drawMs.length === 0) {
      Object.assign(sampling, proof, { status: "unsupported", reason: "No roll draw callback was observed during the gesture" });
      check(!proof.commit, "An unmeasured gesture advanced the native revision");
      return;
    }
    Object.assign(sampling, proof, { status: "verified" });
  }

  async function frameDraw() {
    const previous = observer.draws;
    await until(async () => {
      await observer.frame();
      return observer.draws > previous;
    }, 3500, "Roll did not redraw after a synthetic wheel event");
  }

  async function prepareView(tick) {
    const { tickPx, cssWidth } = observer.scene();
    supported(cssWidth > 100, "The roll is too narrow for the note boxes");
    if (tickPx * 7200 > cssWidth - 80) {
      wheel(0, 0, 0, Math.log(tickPx * 7200 / (cssWidth - 80)) / 0.002, { metaKey: true });
      await frameDraw();
    }
    const v = observer.scene();
    wheel(0, 0, (tick - v.scrollTick) * v.tickPx, 0);
    await frameDraw();
  }

  const verifyCommit = (kind, expected) => async () => {
    const result = await nativeCommit(notes, kind, expected);
    notes = result.after;
    return { commit: result.commit };
  };

  function moveBox(box, duration) {
    return drag(observer, box.a, t => ({
      x: box.a.x + (box.b.x - box.a.x) * t, y: box.a.y + (box.b.y - box.a.y) * t,
    }), duration);
  }

  await phase("move", async () => {
    await prepareView(0);
    tool("Select");
    await observer.frame();
    return prepareBox(observer, notes.notes, 30, (END - 3840) / 10, false);
  }, async box => {
    await moveBox(box, 300);
    await drag(observer, box.grab, t => ({
      x: box.grab.x + (box.destination.x - box.grab.x) * t + 24 * Math.sin(2 * Math.PI * t),
      y: box.grab.y,
    }), 2000);
    return verifyCommit("move", box.selected);
  });

  await phase("draw", async () => {
    tool("Draw");
    await observer.frame();
    const v = observer.scene();
    return Array.from({ length: 12 }, (_, i) => at(v, 480 + i * 480, HIGH + 3));
  }, async points => {
    for (const point of points) {
      pointer("pointerdown", point);
      pointer("pointerup", point);
      await observer.frame();
    }
    return verifyCommit("draw", points.length);
  });

  await phase("resize", async () => {
    await prepareView(END / 2);
    tool("Select");
    await observer.frame();
    const span = (END - 3840) / 80;
    // At the midpoint overlapping notes cover every eligible right edge. The fourth box
    // in the seeded scene leaves exposed edges while still selecting about 220 notes.
    const left = observer.scene().scrollTick + 70 + 3 * span;
    return prepareBox(observer, notes.notes, left, left + span, true);
  }, async box => {
    await moveBox(box, 300);
    await drag(observer, box.grab, t => ({ x: box.grab.x + (box.destination.x - box.grab.x) * t, y: box.grab.y }), 1000);
    return verifyCommit("resize", box.selected);
  });

  for (const [name, field, deltaX, deltaY, modifiers] of [
    ["zoom", "tickPx", 0, -40, { metaKey: true }],
    ["scroll", "scrollTick", 40, 12, {}],
  ]) {
    await phase(name, () => observer.scene(), async v => {
      for (let i = 0; i < 16; i++) {
        wheel(v.cssWidth / 2, v.cssHeight / 2, deltaX, deltaY, modifiers);
        await observer.frame();
      }
      return async () => {
        const after = observer.scene()[field];
        check(after !== v[field], `The ${name} gesture did not change the observed scene`);
        return { viewDelta: { before: v[field], after } };
      };
    });
  }
  return { ...evidence, state: "done" };
}

const onError = event => abort.abort(event.error ?? new Error(event.message));
const onRejection = event => abort.abort(event.reason ?? new Error("Unhandled roll probe rejection"));
window.addEventListener("error", onError);
window.addEventListener("unhandledrejection", onRejection);
setTimeout(async () => {
  let result;
  try {
    result = await (stage === "seed" ? seedRoll() : measureRoll());
    abort.signal.throwIfAborted();
  } catch (error) {
    result = { ...evidence, state: "failed", stage: progress, reason: String(error) };
  } finally {
    clearTimeout(expire);
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    for (const undo of restore.reverse()) undo();
  }
  state = result;
}, 0);
return { state: "armed" };
