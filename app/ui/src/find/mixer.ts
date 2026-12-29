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

function effects({ strip, effects, reason, add }: Destination, closed = false): Command[] {
  return effects.map(effect => ({
    id: (closed ? "fx/" : "mix/fx/") + effect.id, label: "Add " + effect.name + (strip ? " to " + strip.name : ""),
    place: "Mixer, Add an effect", icon: "sliders-vertical", aliases: ["fx", "effect", "insert"],
    disabled: reason, target: strip?.id, run: () => add(effect.id),
    anchor: () => at(picker) ?? bindingFor("mixer")?.anchor() ?? null,
    reveal: closed ? bindingFor("mixer")?.run : undefined,
  }));
}

export function mixerCommands(props: MixerProps | null, addTrack: () => void, sources: boolean, pending: boolean): Command[] {
  const track = props && [props.master, ...props.tracks].find(strip => strip.id === props.selectedId);
  const wait = !props ? "Wait for the Mixer to load." : pending ? "A mixer edit is pending." : undefined;
  const destination = wait ?? (!track ? "Select a mixer track first." : undefined);
  const row = (id: string, label: string, selector: string, disabled?: string, run?: () => void): Command => ({
    id: "mix/" + id, label, icon: "sliders-vertical", place: "Mixer", aliases: ["mixer", "routing"],
    anchor: () => at(selector), run: run ?? (() => at(selector)?.click()), disabled: wait ?? disabled, target: track?.id,
  });
  const commands = [
    row("add", "Add track", ".mx-panel-actions > button:last-child", undefined, addTrack),
    row("sources", "Source assignments", ".mx-panel-sources summary", sources ? undefined : "Add an instrument channel or an audio track to assign a destination."),
    row("output", "Main output", ".mx-inspector [aria-label^='Main output']", destination ??
      (track === props?.master ? "Master uses the sound output." : !track?.outputs.length ? "Mixer routing choices are unavailable." : undefined)),
    row("inserts", "Add an effect…", picker, destination ?? (!props?.effects.length ? "No effects available" : undefined)),
  ];
  if (props) commands.push(...effects({ strip: track ?? undefined, effects: props.effects, reason: destination,
    add: effectId => { if (track) props.onCommand({ type: "addInsert", nodeId: track.id, effectId }); } }));
  return commands;
}

// While the Mixer is closed, only the channel's explicit route is eligible.
// Build the ordinary command host from the same snapshot used to confirm the destination.
export function closedMixer(context: ProjectContextValue, error: (message: string) => void) {
  let snapshot: MixerSnapshot | undefined;
  let binding: ReturnType<typeof bindMixerSnapshot> | undefined;
  let serial = 0;
  async function refresh() {
    const read = ++serial;
    const next = await mixerView().catch(() => undefined);
    if (read !== serial) return;
    snapshot = next?.generation === context.stamp().generation ? next : undefined;
    binding = snapshot && bindMixerSnapshot(snapshot);
  }
  function rows(): Command[] {
    const channel = bindingFor("route")?.channel;
    const base = snapshot;
    const destination = base?.mixer.sources.find(entry => entry.source.channel === channel?.id)?.destination;
    const strip = destination && binding ? binding.props.tracks.find(track => binding?.resolveTrack(track.id) === destination) : undefined;
    const reason = !binding ? "Reload the Mixer first." : !channel ? "Add a channel first." : !destination
      ? `${channel.name} plays straight into the Master. Give it a mixer track first.` : !strip ? "Reload the Mixer first." : undefined;
    return effects({ strip, effects: binding?.props.effects ?? [], reason, add: async effectId => {
      if (!base || !strip) return;
      const host = projectMixerHost(context);
      host.start(base);
      try {
        const accepted = await host.command({ type: "addInsert", nodeId: strip.id, effectId });
        if (!accepted) error(host.current().error?.message ?? "The mixer track changed. Try again.");
      } finally { host.stop(); }
    } }, true);
  }
  return { refresh, rows };
}
