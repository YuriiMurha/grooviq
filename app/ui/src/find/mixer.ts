import { flushSync } from "react-dom";
import { mixerView, type MixerSnapshot } from "../api/mixer";
import { bindMixerSnapshot } from "../mixer/mixerBinding";
import type { MixerProps, MixerTrack } from "../mixer/mixerModel";
import { projectMixerHost } from "../mixer/useMixerHost";
import type { ProjectContextValue } from "../project/context";
import { bindingFor, type Command } from "./bindings";

type Destination = {
  strip?: MixerTrack;
  effects: MixerProps["effects"];
  reason?: string;
  add: (effect: string) => void;
};

const picker = ".mx-inspector [aria-label^='Insert chain:']";
const at = (selector: string) => document.querySelector<HTMLElement>(".mx-panel " + selector);

// Opening the Mixer starts an asynchronous read. A later choice must not steal focus back.
function openControl(selector: string, activate: (control: HTMLElement) => void) {
  flushSync(() => bindingFor("mixer")?.run());
  const panel = document.querySelector<HTMLElement>(".mx-panel");
  if (!panel) return;
  const observer = new MutationObserver(ready);
  function ready() {
    const control = at(selector);
    if (!control && !at(".mx-notice")) return;
    observer.disconnect();
    if (control && document.activeElement === panel) activate(control);
  }
  observer.observe(panel, { childList: true, subtree: true });
  const cancel = () => observer.disconnect();
  panel.addEventListener("blur", cancel, { once: true });
  panel.addEventListener("keydown", cancel, { once: true });
  ready();
}

function effects({ strip, effects, reason, add }: Destination, closed = false): Command[] {
  return effects.map(effect => ({
    id: (closed ? "fx/" : "mix/fx/") + effect.id, label: "Add " + effect.name + (strip ? " to " + strip.name : ""),
    place: "Mixer, Add an effect", icon: "sliders-vertical", aliases: ["fx", "effect", "insert"],
    disabled: reason, target: strip?.id, run: () => add(effect.id),
    anchor: () => at(picker) ?? bindingFor("mixer")?.anchor() ?? null,
    revealWhenReady: closed ? point => openControl(picker, point) : undefined,
  }));
}

type MixerControls = Pick<MixerProps, "master" | "tracks" | "effects" | "selectedId"> & Partial<Pick<MixerProps, "onCommand">>;

export function mixerCommands(props: MixerControls | null, addTrack: () => void, sources: boolean, pending: boolean, closed = false): Command[] {
  const track = props && [props.master, ...props.tracks].find(strip => strip.id === props.selectedId);
  const wait = !props ? "Wait for the Mixer to load." : pending ? "A mixer edit is pending." : undefined;
  const destination = wait ?? (!track ? "Select a mixer track first." : undefined);
  const row = (id: string, label: string, selector: string, disabled?: string, run?: () => void): Command => ({
    id: (closed ? "fx/control/" : "mix/") + id, label, icon: "sliders-vertical", place: "Mixer", aliases: ["mixer", "routing"],
    anchor: closed ? () => bindingFor("mixer")?.anchor() ?? null : () => at(selector),
    revealWhenReady: closed ? point => openControl(selector, point) : undefined,
    run: run ?? (() => closed ? openControl(selector, el => el.click()) : at(selector)?.click()),
    disabled: wait ?? disabled, target: track?.id,
  });
  const commands = [
    row("add", "Add track", ".mx-panel-actions > button:last-child", undefined, addTrack),
    row("sources", "Source assignments", ".mx-panel-sources summary", sources ? undefined : "Add an instrument channel or an audio track to assign a destination."),
    row("output", "Main output", ".mx-inspector [aria-label^='Main output']", destination ??
      (track === props?.master ? "Master uses the sound output." : !track?.outputs.length ? "Mixer routing choices are unavailable." : undefined)),
    row("inserts", "Add an effect…", picker, destination ?? (!props?.effects.length ? "No effects available" : undefined)),
  ];
  if (props && !closed) commands.push(...effects({ strip: track ?? undefined, effects: props.effects, reason: destination,
    add: effectId => { if (track) props.onCommand?.({ type: "addInsert", nodeId: track.id, effectId }); } }));
  return commands;
}

// While the Mixer is closed, only the channel's explicit route is eligible.
// Build the ordinary command host from the same snapshot used to confirm the destination.
export function closedMixer(context: ProjectContextValue, error: (message: string) => void) {
  let snapshot: MixerSnapshot | undefined;
  let binding: ReturnType<typeof bindMixerSnapshot> | undefined;
  let serial = 0;
  let available: MixerProps["effects"] = [];
  async function refresh() {
    const read = ++serial;
    const next = await mixerView().catch(() => undefined);
    if (read !== serial) return;
    snapshot = next?.generation === context.stamp().generation ? next : undefined;
    binding = snapshot && bindMixerSnapshot(snapshot);
    if (binding) available = binding.props.effects;
  }
  function rows(): Command[] {
    const channel = bindingFor("route")?.channel;
    const base = snapshot;
    const destination = channel && base?.mixer.sources.find(entry => entry.source.channel === channel.id)?.destination;
    const strip = destination && binding ? binding.props.tracks.find(track => binding?.resolveTrack(track.id) === destination) : undefined;
    const reason = !binding ? "Reload the Mixer first." : !channel ? "Add a channel first." : !destination
      ? `${channel.name} plays straight into the Master. Give it a mixer track first.` : !strip ? "Reload the Mixer first." : undefined;
    const submit = async (effectId?: string) => {
      if (!base || !binding || (effectId && !strip)) return;
      const host = projectMixerHost(context);
      host.start(base);
      try {
        const current = host.current().binding;
        if (!current) return;
        const accepted = effectId && strip ? await host.command({ type: "addInsert", nodeId: strip.id, effectId })
          : await host.addTrack(current);
        if (!accepted) error(host.current().error?.message ?? "The mixer track changed. Try again.");
      } finally { host.stop(); }
    };
    const props = binding && { ...binding.props, selectedId: strip?.id ?? binding.props.master.id };
    const controls = mixerCommands(props ?? null, () => void submit(), !!binding?.routing.sources.length, false, true);
    if (serial && !binding) for (const row of controls) row.disabled = "Reload the Mixer first.";
    return [...controls, ...effects({ strip, effects: available, reason, add: submit }, true)];
  }
  return { refresh, rows };
}
