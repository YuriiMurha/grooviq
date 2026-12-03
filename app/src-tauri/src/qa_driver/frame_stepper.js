// Installed before page scripts, only in an opted-in hidden native QA window.
(() => {
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  const pending = new Map();

  function deliver(id, timestamp) {
    const callback = pending.get(id);
    if (!callback) return;
    pending.delete(id);
    callback(timestamp);
  }

  window.requestAnimationFrame = (callback) => {
    if (typeof callback !== "function") return request(callback);
    const id = request(timestamp => deliver(id, timestamp));
    pending.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    pending.delete(id);
    cancel(id);
  };

  Object.defineProperty(window, "__grooviqQaStepFrame", { value() {
    const timestamp = window.performance.now();
    const batch = [...pending.keys()];
    const failures = [];
    let ran = 0;
    for (const id of batch) {
      if (!pending.has(id)) continue;
      cancel(id);
      ran++;
      try { deliver(id, timestamp); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
    return { ran, pending: pending.size };
  } });
})();
