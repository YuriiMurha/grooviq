// The record, label and arm share a 1024-unit plate. All coordinates are our own.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
const navy = "#0e1127";
const cream = "#f3eee4";
const pink = "#ff48b0";
const round = n => +n.toFixed(2);
const right = (r, y) => round(512 + Math.sqrt(r * r - (y - 512) ** 2));

function grooves() {
  const point = (r, angle) => {
    const a = angle * Math.PI / 180;
    return `${round(512 + r * Math.cos(a))} ${round(512 - r * Math.sin(a))}`;
  };
  const arcs = [244, 286, 328]
    .map(r => `M${point(r, 110)}A${r} ${r} 0 0 0 ${point(r, 158)}`)
    .join("");
  return `<g stroke="${navy}" stroke-width="14" stroke-linecap="round" fill="none">
    <path d="${arcs}"/>
    <path d="${arcs}" transform="rotate(180 512 512)"/>
  </g>`;
}

function mark(px) {
  const small = px <= 48;
  const inner = small ? 210 : 200;
  const top = small ? 316 : 328;
  const bottom = small ? 616 : 592;
  const arm = small ? 448 : 460;
  const edge = right(372, arm);
  // Below 32 px the spindle falls between the pixel centres. Keep the hole visible.
  const hole = small ? Math.max(42, round(1216 / px)) : 26;
  return `<path fill="${cream}" d="M${right(372, top)} ${top}A372 372 0 1 0 ${right(372, bottom)} ${bottom}
    H${right(inner, bottom)}A${inner} ${inner} 0 1 1 ${right(inner, top)} ${top}Z"/>
  ${small ? "" : grooves()}
  <circle fill="${pink}" cx="512" cy="512" r="${small ? 128 : 116}"/>
  <path fill="${pink}" d="M512 ${arm}H${edge}A372 372 0 0 1 ${edge} ${1024 - arm}H512Z"/>
  <circle fill="${navy}" cx="512" cy="512" r="${hole}"/>`;
}

// Standalone ICNS artwork needs the inset and the system's soft corners baked in. Each corner
// eases from the straight edge into a short arc without a kink, where a plain rounded
// rectangle starts to bend all at once. The two easing curves take 60 % of the quarter turn.
function macPlate(r = 1024 * 185.4 / 824, ease = 0.6) {
  const half = Math.PI / 4 * (1 - ease); // half the arc
  const turn = Math.PI / 4 * ease; // turned by one easing curve
  const arc = 2 * r * Math.sin(half) * Math.SQRT1_2;
  const c = r * Math.tan(turn / 2) * Math.cos(turn);
  const d = c * Math.tan(turn);
  const b = ((1 + ease) * r - arc - c - d) / 3;
  const long = 3 * b + c;
  // One corner in its own axes: u runs along the edge, v turns into the next one.
  const corner = (u, v) => {
    const by = (x, y) => `${round(x * u[0] + y * v[0])} ${round(x * u[1] + y * v[1])}`;
    return `c${by(2 * b, 0)} ${by(3 * b, 0)} ${by(long, d)}a${round(r)} ${round(r)} 0 0 1 ${by(arc, arc)}` +
      `c${by(d, c)} ${by(d, b + c)} ${by(d, long)}`;
  };
  const edge = round(1024 - 2 * (1 + ease) * r);
  const [e, s, w, n] = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  return `<path fill="${navy}" d="M${round((1 + ease) * r)} 0h${edge}${corner(e, s)}v${edge}${corner(s, w)}` +
    `h${-edge}${corner(w, n)}v${-edge}${corner(n, e)}Z"/>`;
}
const plate = radius => `<rect width="1024" height="1024" rx="${radius}" fill="${navy}"/>`;

const mac = { inset: 100, shape: macPlate() }; // 824 on 1024
// 42 on 48 with 2 px corners. The margin is whole pixels, or the edge blurs at 20, 24 and 40 px.
const win = px => ({ inset: Math.floor(px / 16) * 1024 / px, shape: plate(1024 * 2 / 42) });

function svg(px, { inset, shape } = { inset: 0, shape: plate(224) }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 1024 1024">
<g transform="translate(${inset} ${inset}) scale(${1 - inset / 512})">
  ${shape}
  ${mark(px)}
</g>
</svg>
`;
}

// ICO stores a six-byte header, one 16-byte directory entry per PNG, then the PNGs.
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  for (const [i, png] of images.entries()) {
    const entry = 6 + 16 * i;
    const px = png.readUInt32BE(16);
    header[entry] = header[entry + 1] = px === 256 ? 0 : px;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  }
  return Buffer.concat([header, ...images]);
}

const temp = mkdtempSync(join(tmpdir(), "app-icon-"));
const files = {}; // written together at the end, so a failing tool leaves the old set intact
function render(px, platform) {
  const source = join(temp, "plate.svg");
  const output = join(temp, "plate.png");
  writeFileSync(source, svg(px, platform));
  execFileSync("sips", ["-s", "format", "png", source, "--out", output]);
  return readFileSync(output);
}

try {
  files["icon.svg"] = svg(1024);
  for (const px of [32, 64, 128, 256, 512]) {
    const name = px === 512 ? "icon" : px === 256 ? "128x128@2x" : `${px}x${px}`;
    files[name + ".png"] = render(px);
  }
  // Windows asks for 16 and 32 px at 100 to 200 %, so 40 is 32 px at 125 %.
  const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
  files["icon.ico"] = ico(sizes.map(px => render(px, win(px))));

  const set = join(temp, "icon.iconset");
  mkdirSync(set);
  for (const pt of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const name = `icon_${pt}x${pt}${scale === 2 ? "@2x" : ""}.png`;
      writeFileSync(join(set, name), render(pt * scale, mac));
    }
  }
  const icns = join(temp, "icon.icns");
  execFileSync("iconutil", ["-c", "icns", set, "-o", icns]);
  files["icon.icns"] = readFileSync(icns);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
