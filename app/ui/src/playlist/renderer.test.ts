import { afterEach, expect, test, vi } from "vitest";
import { createPlaylistRenderer } from "./renderer";

afterEach(() => vi.unstubAllGlobals());

test("keeps a connected WebGL canvas reusable and releases a detached context", () => {
  const releaseProbe = vi.fn();
  const releaseCanvas = vi.fn();
  vi.stubGlobal("document", {
    createElement: () => ({ getContext: () => ({ getExtension: () => ({ loseContext: releaseProbe }) }) }),
  });
  const allocate = () => ({});
  const gl = {
    createShader: allocate, shaderSource() {}, compileShader() {}, getShaderParameter: () => true, deleteShader() {},
    createProgram: allocate, attachShader() {}, linkProgram() {}, getProgramParameter: () => true, deleteProgram() {},
    createVertexArray: allocate, deleteVertexArray() {}, bindVertexArray() {},
    createBuffer: allocate, deleteBuffer() {}, bindBuffer() {}, bufferData() {},
    getUniformLocation: () => null, enableVertexAttribArray() {}, vertexAttribPointer() {}, useProgram() {},
    getExtension: () => ({ loseContext: releaseCanvas }),
  };
  const surface = { getContext: () => gl, isConnected: true };
  const canvas = surface as unknown as HTMLCanvasElement;

  const initial = createPlaylistRenderer(canvas);
  expect(initial?.kind).toBe("webgl2");
  initial?.dispose();
  expect(releaseCanvas).not.toHaveBeenCalled();

  const replayed = createPlaylistRenderer(canvas);
  expect(replayed?.kind).toBe("webgl2");
  surface.isConnected = false;
  replayed?.dispose();
  expect(releaseCanvas).toHaveBeenCalledOnce();
  expect(releaseProbe).toHaveBeenCalledTimes(2);
});
