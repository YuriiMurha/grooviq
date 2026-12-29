// A silent in-memory host. No Tauri calls, media files or audio context.
import "@fontsource-variable/manrope";
import "../theme/styles";
import "../app.css";
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { KitProvider } from "../kit/KitProvider";
import { paintTheme } from "../theme/apply";
import { SoundBrowser, type Density } from "./SoundBrowser";
import { pack } from "./pack";
import { completionNotice, placementFlow } from "./placementFlow";
import { BrowserModel, pageSize, soundName, type BrowserHost, type Category, type Folder, type Sound } from "./browser";
import "./fixture.css";

const params = new URLSearchParams(location.search);
const state = params.get("state") ?? "library";
const names = [
  "Kick Air", "Kick Analog", "Kick Basement", "Kick Bloom", "Kick Boxy", "Kick Brick",
  "Kick Carbon", "Kick Chalk", "Kick Clean", "Kick Cloud", "Kick Coil", "Kick Deep",
  "Kick Drift", "Kick Dust", "Kick Dust", "Kick Earth", "Kick Felt", "Kick Fold",
  "Kick Glass", "Kick Hollow", "Kick Low End — Parallel Room Return, Take 14", "Kick Midnight",
];
const groups: [Category, string, string][] = [
  ["Drums", "Kick", "Kicks"], ["Drums", "Snare", "Snares"], ["Drums", "Hat", "Hi-hats"],
  ["Bass", "Sub", "Bass"], ["Loops", "Break", "Loops"], ["Voices", "Chant", "Voices"],
  ["Effects", "Sweep", "Effects"], ["Drums", "Clap", "Claps"],
];

function silentHost(
  waiting: BrowserHost["waiting"],
  report: BrowserHost["report"],
  progress: BrowserHost["progress"],
  added: (name: string, escaped: boolean) => void,
): BrowserHost {
  let folders: Folder[] = state === "empty" ? [] : [
    { id: 1, revision: 1, name: "Studio pack", sounds: 40000, status: state === "scanning" ? "scanning" : "ready", scanned: 1824 },
    { id: 2, revision: 1, name: "Field recordings", sounds: 358, status: "ready" },
    { id: 3, revision: 1, name: "External drive", sounds: 830, status: "missing" },
  ];
  if (state === "missing") folders.reverse();
  if (folders.length) {
    const long: Folder = { id: 4, name: "Midnight sessions", revision: 1, sounds: pack.length, status: "ready" };
    if (state === "library" && params.get("names") !== "short") folders.unshift(long);
    else folders.push(long);
  }
  let update: (folders: Folder[]) => void = () => {};
  const scans = new Map<number, number>();
  function stopScan(id: number) {
    window.clearTimeout(scans.get(id));
    scans.delete(id);
  }

  let sequence = 4;
  let playing: { ticket: number; end: () => void } | undefined;

  function change(id: number, patch: Partial<Folder>) {
    folders = folders.map(f => f.id === id ? { ...f, ...patch } : f);
    update(folders);
  }

  function item(root: number, n: number, count: number): readonly [Category, string, string] {
    const [group, stem, dir] = groups[Math.floor(n * groups.length / count)];
    return root === 4 ? pack[n] : [
      group,
      (n === 14 ? "Tape" : n % 3 ? "Studio" : "Live room") + " / " + dir,
      n < names.length && group === "Drums" ? names[n] : stem + " " + String(n + 1).padStart(5, "0"),
    ];
  }

  const current = () => ({ generation: 1, replacements: 0 });
  let nextTicket = 0;
  let prepared: { ticket: number; name: string } | undefined;
  const delay = (phase: string) => params.get("delay") === phase
    ? new Promise<void>(resolve => window.addEventListener("release-placement", () => resolve(), { once: true }))
    : Promise.resolve();
  const flow = placementFlow({
    async prepare({ root, revision, id }) {
      if (id.endsWith("-9")) throw { kind: "library", reason: "online" };
      if (id === "4-11") throw { kind: "library", reason: "unreadable" };
      const folder = folders.find(f => f.id === root);
      if (!folder || String(folder.revision) !== revision) throw { kind: "library", reason: "stale" };
      const n = Number(id.split("-")[1]);
      if (!Number.isInteger(n) || n < 0 || n >= folder.sounds) throw { kind: "library", reason: "gone" };
      const ticket = ++nextTicket;
      prepared = { ticket, name: soundName(item(root, n, folder.sounds)[2]) };
      await delay("prepare");
      if (prepared?.ticket !== ticket) throw { kind: "cancelled" };
      return ticket;
    },
    async commit(ticket) {
      if (prepared?.ticket !== ticket) throw { kind: "invalidTicket" };
      const name = prepared.name;
      prepared = undefined;
      await delay("commit");
      return name;
    },
    async clear(ticket) {
      if (ticket === undefined || ticket === prepared?.ticket) prepared = undefined;
    },
  }, {
    current, stamp: current, settle: async () => true, ordered: edit => edit(), ids: () => [], recover: async () => [],
    publish: (name, _, escaped) => added(name, escaped),
  });

  return {
    current, report, progress, active: flow.active, cancelPlacement: flow.cancelPlacement,
    watch(next) {
      void flow.start();
      update = next;
      next(folders);
      return () => {
        update = () => {};
        for (const id of scans.keys()) stopScan(id);
      };
    },
    async choose() {
      const id = ++sequence;
      folders = [...folders, { id, name: "New pack " + (id - 4), revision: 1, sounds: 672, status: "ready" }];
      update(folders);
    },
    async remove(id) {
      stopScan(id);
      folders = folders.filter(f => f.id !== id);
      update(folders);
    },
    async refresh(id) {
      const folder = folders.find(f => f.id === id);
      if (!folder) return;
      stopScan(id);
      change(id, { status: "scanning", scanned: 274 });
      scans.set(id, window.setTimeout(() => {
        scans.delete(id);
        change(id, { status: "ready", scanned: undefined, revision: folder.revision + 1 });
      }, 800));
    },
    async cancel(id) {
      stopScan(id);
      change(id, { status: "cancelled" });
    },
    async search({ root, revision, text, category, start }) {
      const words = text.toLowerCase().trim().split(/\s+/);
      const hits: Sound[] = [];
      const count = folders.find(f => f.id === root)?.sounds ?? 0;
      let i = start;
      while (i < count && hits.length < pageSize) {
        const n = i++;
        const [kind, folder, name] = item(root, n, count);
        if (category !== "All" && kind !== category) continue;
        const key = (name + " " + folder).toLowerCase();
        if (words.every(word => key.includes(word))) hits.push({ root, revision, id: root + "-" + n, name, folder });
      }
      return { hits, next: i < count ? i : null };
    },
    async contains(sound) {
      return folders.some(f => f.id === sound.root && f.revision === sound.revision && Number(sound.id.split("-")[1]) < f.sounds);
    },
    async describe(sound) {
      const n = Number(sound.id.split("-")[1]);
      if (n === 9) return "online";
      if (sound.root === 4 && n === 11) return "unreadable";
      let seed = ((n + 11) * 2654435761) >>> 0;
      const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      const decay = 2.8 + random() * 5;
      const sustained = sound.root === 4 ? pack[n][0] !== "Drums" : n >= 20000;
      const peaks = Array.from({ length: 116 }, (_, i) => {
        const t = i / 116;
        const hit = Math.exp(-t * decay) + (n % 4) * .12 * Math.exp(-Math.abs(t - .17 - (n % 4) * .07) * 13);
        const shape = sustained ? 0.4 + 0.4 * Math.cos(t * 21) ** 2 : hit;
        return (.36 + random() * .76) * shape;
      });
      return { peaks, seconds: (sustained ? 2 : .12) + .64 * random() };
    },
    preview(sound, ticket) {
      if (sound.id.endsWith("-9")) return Promise.reject("online");
      if (sound.id === "4-11") return Promise.reject("missing");
      return new Promise<void>(resolve => {
        const end = () => {
          window.clearTimeout(timer);
          if (playing?.ticket === ticket) playing = undefined;
          resolve();
        };
        const timer = window.setTimeout(end, 1800);
        playing = { ticket, end };
      });
    },
    stop(ticket) { if (playing?.ticket === ticket) playing.end(); },
    waiting,
    place(sound, target) {
      return flow.submit({ ...target, sound: { root: sound.root, revision: String(sound.revision), id: sound.id } });
    },
  };
}

const narrowScreen = matchMedia("(max-width: 960px)");
export function Fixture() {
  const [narrow, setNarrow] = useState(narrowScreen.matches);
  const [density, setDensity] = useState<Density>(params.get("density") === "roomy" ? "roomy" : "compact");
  const [waiting, setWaiting] = useState<Sound | null>(null);
  const [rows, setRows] = useState(["Kick", "Snare", "Closed hat", "Open hat", "Rim", "Sub bass"]);
  const [action, setAction] = useState("Pick a sound");
  const [late, setLate] = useState(false);
  const [progress, setProgress] = useState<{ message: string }>();
  const model = useMemo(() => new BrowserModel(silentHost(setWaiting, result => setAction(result.text), message => {
    const hint = { message };
    setProgress(hint);
    return () => setProgress(current => current === hint ? undefined : current);
  }, (name, escaped) => {
    setRows(old => [...old, name]);
    setLate(escaped);
    setAction(completionNotice("Added " + name, escaped));
  })), []);
  useEffect(() => {
    const changed = () => setNarrow(narrowScreen.matches);
    narrowScreen.addEventListener("change", changed);
    return () => narrowScreen.removeEventListener("change", changed);
  }, []);
  return <main className="sb-demo">
    <header>
      <strong>Grooviq</strong>
      <span>Sound browser · Silent fixture</span>
      <select aria-label="Row layout" value={density} onChange={event => setDensity(event.target.value as Density)}>
        <option value="compact">A · Compact</option><option value="roomy">B · Two lines</option>
      </select>
      <select aria-label="Theme" defaultValue={params.get("theme") ?? "riso"}
        onChange={event => paintTheme(event.target.value === "riso" ? "riso" : "slate-system")}>
        <option value="riso">Riso Ink</option><option value="slate-system">Slate System</option>
      </select>
    </header>
    <div className="sb-stage">
      <SoundBrowser model={model} narrow={narrow} density={density} />
      <section tabIndex={0} className="sb-demo-rack" aria-label="Example rack">
        <h2>Channel rack</h2>
        {rows.map((name, i) => <div key={i} style={{ "--ink": "var(--ink-" + (i % 6 + 1) + ")" } as React.CSSProperties}>
          <b>{name}</b>
          {Array.from({ length: 16 }, (_, j) => <i key={j} data-hit={i < 6 && [0x1111,0x1010,0x4545,0x400,0x8080,0x101][i] & (1 << j) ? "" : undefined} />)}
        </div>)}
        <output aria-label="Waiting sound">{waiting ? soundName(waiting.name) : "Add a channel"}</output>
      </section>
    </div>
    <footer><span>↑ ↓ &nbsp; Listen &nbsp; · &nbsp; Enter &nbsp; Add to rack &nbsp; · &nbsp; Esc &nbsp; Stop</span>
      <output aria-label="Last action">{progress?.message ?? action}</output>
      {late && !progress && <button type="button" onClick={() => {
        setRows(old => old.slice(0, -1));
        setLate(false);
        setAction("Removed last sound");
      }}>Undo</button>}
    </footer>
  </main>;
}

paintTheme(params.get("theme") === "slate-system" ? "slate-system" : "riso");
createRoot(document.getElementById("root")!).render(<StrictMode><KitProvider><Fixture /></KitProvider></StrictMode>);
