import { EDGE } from "./rackLayout";
import { STRIDE, type GridLayout } from "./gridModel";
import type { GridRenderer, Palette } from "./palette";
import { BAND_ALPHA, EMPTY_LIGHT, MIN_FACE_LIGHT, TOP_SHARE, bandHeight, bandLeft, bandRadius, bandWidth, createRepaint } from "./playheadColumn";

// The step grid on WebGL2: one unit quad, instanced once per cell, drawn in passes over the same
// instance buffer. The playhead's band comes first, one quad from a uniform. Then each lit cell's
// second ink, offset by the misregistration (empty cells collapse to nothing). Then every cell
// over it, with its velocity fill, the light inside the band and the focus ring worked out in the
// fragment shader. The cells and colours are uploaded only when they change: a playhead step or a
// frame of its flash sets the band and one float, and repaints only the columns it touches.

/** The width and distance of the focus ring, in CSS pixels. */
export const RING_GAP = 1;
export const RING_WIDTH = 2;

const PASS_BAND = 0;
const PASS_SHADOW = 1;
const PASS_CELLS = 2;

const VERTEX = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec3 a_cell;
uniform vec2 u_size;
uniform vec2 u_offset;
uniform float u_margin;
uniform int u_pass;
uniform vec4 u_band;
out vec2 v_local;
out vec2 v_cellSize;
out float v_x;
flat out vec3 v_cell;
void main() {
  // The shadow pass draws lit cells only: an empty one, or a roll preview's note bar (flag 8),
  // collapses to a point.
  bool bar = (int(a_cell.z + 0.5) & 8) != 0;
  float keep = (u_pass == ${PASS_SHADOW} && (a_cell.y < 0.0 || bar)) ? 0.0 : 1.0;
  vec4 rect = u_pass == ${PASS_BAND} ? u_band : a_rect;
  vec2 local = mix(vec2(-u_margin), rect.zw + u_margin, a_corner) * keep;
  vec2 pos = rect.xy + u_offset + vec2(${EDGE.toFixed(1)}) + local;
  v_local = local;
  v_cellSize = rect.zw;
  v_x = rect.x + local.x;
  v_cell = a_cell;
  vec2 clip = pos / u_size * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
// Both shaders read u_pass, so its precision has to match the vertex shader's or they do not link.
precision highp int;
in vec2 v_local;
in vec2 v_cellSize;
in float v_x;
flat in vec3 v_cell;
uniform vec4 u_inks[6];
uniform vec4 u_inksB[6];
uniform vec4 u_stepA;
uniform vec4 u_stepB;
uniform vec4 u_stepLit;
uniform vec4 u_focus;
uniform vec4 u_band;
uniform float u_flash;
uniform int u_pass;
uniform float u_dpr;
uniform float u_radius;
out vec4 outColor;

float roundedBox(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - halfSize + r;
  // Euclidean distance outside a square would still round the ring's corners.
  if (r == 0.0) return max(q.x, q.y);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  int ink = clamp(int(v_cell.x + 0.5), 0, 5);
  float velocity = v_cell.y;
  int flags = int(v_cell.z + 0.5);
  bool focus = (flags & 1) != 0;
  bool silent = (flags & 2) != 0;
  bool beatB = (flags & 4) != 0;
  bool bar = (flags & 8) != 0;

  vec2 halfSize = v_cellSize * 0.5;
  float d = roundedBox(v_local - halfSize, halfSize, min(u_radius, min(halfSize.x, halfSize.y)));
  float cover = clamp(0.5 - d * u_dpr, 0.0, 1.0);
  if (u_pass == ${PASS_BAND}) {
    outColor = vec4(${BAND_ALPHA.toFixed(2)} * cover);
    return;
  }

  vec4 c;
  float light = 0.0;
  if (u_pass == ${PASS_SHADOW}) {
    c = u_inksB[ink];
  } else if (bar) {
    c = u_inks[ink];
  } else if (velocity < 0.0) {
    c = beatB ? u_stepB : u_stepA;
    light = ${EMPTY_LIGHT.toFixed(2)};
  } else {
    float fromBottom = v_cellSize.y - v_local.y;
    bool filled = fromBottom <= v_cellSize.y * clamp(velocity, 0.0, 1.0);
    c = filled ? u_inks[ink] : u_stepLit;
    float pulse = silent ? 0.0 : u_flash;
    light = filled ? pulse : max(${MIN_FACE_LIGHT.toFixed(2)}, pulse * ${TOP_SHARE.toFixed(2)});
  }
  // Only inside the band: a roll row's well is lit where the band crosses it.
  float side = abs(v_x - u_band.x - u_band.z * 0.5) - u_band.z * 0.5;
  if (u_band.z > 0.0) c.rgb = mix(c.rgb, vec3(1.0), light * clamp(0.5 - side * u_dpr, 0.0, 1.0));
  vec4 cell = vec4(c.rgb * c.a, c.a) * cover;

  // The focus ring, just outside the cell.
  vec4 ring = vec4(0.0);
  if (u_pass == ${PASS_CELLS} && !bar && focus) {
    float mid = ${(RING_GAP + RING_WIDTH / 2).toFixed(1)};
    float band = abs(d - mid) - ${(RING_WIDTH / 2).toFixed(1)};
    float rcover = clamp(0.5 - band * u_dpr, 0.0, 1.0) * u_focus.a;
    ring = vec4(u_focus.rgb * rcover, rcover);
  }
  outColor = ring + cell * (1.0 - ring.a);
}`;

const UNIFORMS = [
  "u_size",
  "u_offset",
  "u_margin",
  "u_pass",
  "u_band",
  "u_flash",
  "u_inks",
  "u_inksB",
  "u_stepA",
  "u_stepB",
  "u_stepLit",
  "u_focus",
  "u_dpr",
  "u_radius",
] as const;
type Uniform = (typeof UNIFORMS)[number];

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    console.error(`Step grid shader: ${gl.getShaderInfoLog(shader) ?? "did not compile"}`);
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function link(gl: WebGL2RenderingContext): WebGLProgram | null {
  const vs = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = vs && fs ? gl.createProgram() : null;
  if (program && vs && fs) {
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
  }
  if (vs) gl.deleteShader(vs);
  if (fs) gl.deleteShader(fs);
  if (program && !gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    console.error(`Step grid program: ${gl.getProgramInfoLog(program) ?? "did not link"}`);
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

const flatten = (colours: number[][]) => new Float32Array(colours.flat());

/** A WebGL2 renderer for the canvas, or `null` when WebGL2 (or its shaders) is not available. */
export function createGlRenderer(canvas: HTMLCanvasElement): GridRenderer | null {
  const gl = canvas.getContext("webgl2", {
    antialias: false,
    premultipliedAlpha: true,
    alpha: true,
    // The grid skips unchanged draws; keep its last frame available to the compositor.
    preserveDrawingBuffer: true,
  });
  if (!gl) return null;
  const program = link(gl);
  if (!program) return null;

  const uniforms = {} as Record<Uniform, WebGLUniformLocation | null>;
  for (const name of UNIFORMS) uniforms[name] = gl.getUniformLocation(program, name);

  const vao = gl.createVertexArray();
  const quad = gl.createBuffer();
  const cells = gl.createBuffer();
  let capacity = 0;
  let uploaded: Float32Array | null = null;
  const repaint = createRepaint(canvas);
  gl.bindVertexArray(vao);

  // Location 0: the unit quad's corners, as a triangle strip.
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  // Locations 1 and 2: per cell, x/y/w/h then ink/velocity/flags (STRIDE floats a record).
  const bytes = STRIDE * 4;
  gl.bindBuffer(gl.ARRAY_BUFFER, cells);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, bytes, 0);
  gl.vertexAttribDivisor(1, 1);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 3, gl.FLOAT, false, bytes, 16);
  gl.vertexAttribDivisor(2, 1);
  gl.bindVertexArray(null);

  return {
    draw(instances: Float32Array, layout: GridLayout, palette: Palette, playhead: number | null, flash: number) {
      if (gl.isContextLost()) return;
      const count = instances.length / STRIDE;
      const { from, to } = repaint(instances, layout, playhead);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(from, 0, to - from, canvas.height);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (count === 0) return;

      gl.useProgram(program);
      gl.bindVertexArray(vao);
      if (instances !== uploaded) {
        uploaded = instances;
        gl.bindBuffer(gl.ARRAY_BUFFER, cells);
        if (instances.length > capacity) {
          gl.bufferData(gl.ARRAY_BUFFER, instances, gl.DYNAMIC_DRAW);
          capacity = instances.length;
        } else {
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, instances);
        }
        gl.uniform4fv(uniforms.u_inks, flatten(palette.inks));
        gl.uniform4fv(uniforms.u_inksB, flatten(palette.inksB));
        gl.uniform4fv(uniforms.u_stepA, palette.stepA);
        gl.uniform4fv(uniforms.u_stepB, palette.stepB);
        gl.uniform4fv(uniforms.u_stepLit, palette.stepLit);
        gl.uniform4fv(uniforms.u_focus, palette.focus);
      }

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform2f(uniforms.u_size, canvas.width / layout.dpr, canvas.height / layout.dpr);
      gl.uniform1f(uniforms.u_dpr, layout.dpr);
      gl.uniform1f(uniforms.u_flash, flash);

      // The band, with room for its antialiased edge. Without a playhead it is empty.
      if (playhead === null) {
        gl.uniform4f(uniforms.u_band, 0, 0, 0, 0);
      } else {
        gl.uniform4f(uniforms.u_band, bandLeft(layout, playhead), -EDGE, bandWidth(layout, playhead), bandHeight(layout));
        gl.uniform1i(uniforms.u_pass, PASS_BAND);
        gl.uniform2f(uniforms.u_offset, 0, 0);
        gl.uniform1f(uniforms.u_margin, 1);
        gl.uniform1f(uniforms.u_radius, bandRadius(palette.radius));
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
      }
      gl.uniform1f(uniforms.u_radius, palette.radius);

      // A coincident shadow would show through the antialiased corners of the fill.
      const ox = palette.offset[0];
      const oy = palette.offset[1];
      if (ox !== 0 || oy !== 0) {
        gl.uniform1i(uniforms.u_pass, PASS_SHADOW);
        gl.uniform2f(uniforms.u_offset, ox, oy);
        gl.uniform1f(uniforms.u_margin, 0);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      }

      // The cells, with room around each for its ring.
      gl.uniform1i(uniforms.u_pass, PASS_CELLS);
      gl.uniform2f(uniforms.u_offset, 0, 0);
      gl.uniform1f(uniforms.u_margin, RING_GAP + RING_WIDTH + 1);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      if (layout.open) {
        const top = Math.round((layout.open.top + EDGE) * layout.dpr);
        const bottom = Math.round((layout.open.top + EDGE + layout.open.height) * layout.dpr);
        gl.scissor(from, canvas.height - bottom, to - from, bottom - top);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      gl.bindVertexArray(null);
    },
    dispose() {
      gl.deleteBuffer(quad);
      gl.deleteBuffer(cells);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(program);
    },
  };
}
