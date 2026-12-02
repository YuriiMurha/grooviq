/** Init script (runs in the page before the app): every WebGL context is created with
 * `preserveDrawingBuffer: true`, so a screenshot reads the canvas's last drawn frame.
 *
 * Linux WebKit screenshots of an idle canvas can show cleared or stale pixels when the app
 * does not preserve its buffer. The roll and step grid now request retention themselves.
 * This shim still protects pixel checks for other canvases, such as the Playlist, through
 * the `app` fixture. It changes the buffer lifetime without changing the renderer's output.
 *
 * Scope: contexts of HTMLCanvasElements created after navigation (`webgl2`, `webgl`,
 * `experimental-webgl`). Not OffscreenCanvas, and not a context that already exists. Checks of the
 * shipping buffer lifetime turn it off with `test.use({ keepFrames: false })`. */
export function keepWebglFrames() {
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, options?: unknown) {
    const webgl = kind === "webgl" || kind === "webgl2" || kind === "experimental-webgl";
    return original.call(this, kind, webgl ? { ...(options as object), preserveDrawingBuffer: true } : options);
  } as typeof original;
}
