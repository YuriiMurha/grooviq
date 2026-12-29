import { ErrorArea } from "../kit/ErrorArea";
import { useEffect } from "react";
import type { ChannelView } from "../api/project";
import { useSelection } from "../layout/selection";
import "./styles";
import { SamplerEditor } from "./sampler/SamplerEditor";
import { SynthEditor } from "./synth/SynthEditor";
import { closeDevice, raiseDevice, resizeDeviceWindows, useOpenDevices } from "./windows";

interface Props {
  channels: ChannelView[];
  generation: number;
  onError: (message: string) => void;
  /** Asks for a file for a sampler channel's sample (missing, or none yet). */
  onRelink: (channel: ChannelView) => void;
}

/** The open instrument editors, one floating window per channel, above the workspace: the synth
 * editor or the sampler editor by the channel's kind. A window whose channel is gone (removed,
 * another project) closes. Focusing or pressing a window selects its channel. */
export function DeviceWindows({ generation, channels, onError, onRelink }: Props) {
  const open = useOpenDevices();
  const { channel: selected, select } = useSelection();

  useEffect(() => {
    for (const w of open) if (!channels.some((c) => c.id === w.channel)) closeDevice(w.channel);
  }, [open, channels]);

  useEffect(() => {
    window.addEventListener("resize", resizeDeviceWindows);
    const observer = new ResizeObserver(resizeDeviceWindows);
    for (const bar of document.querySelectorAll(".toolbar, .hintbar")) observer.observe(bar);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resizeDeviceWindows);
    };
  }, []);

  return (
    <div className="device-layer">
      {open.map((w) => {
        const channel = channels.find((c) => c.id === w.channel);
        if (!channel) return null;
        const common = {
          channel,
          z: w.z,
          opener: w.opener,
          onClose: () => closeDevice(w.channel),
          onRaise: () => {
            raiseDevice(w.channel);
            // The typing keyboard (and a MIDI keyboard) play the window being worked in.
            if (selected !== w.channel) select(w.channel);
          },
          onError,
        };
        return <ErrorArea key={w.channel} name="The device window" resetKey={generation}
          actions={<button className="btn" aria-label="Close device" onClick={() => {
            common.onClose();
            w.opener?.focus();
          }}>×</button>}>
          {channel.kind === "synth" ? (
            <SynthEditor {...common} active={selected === channel.id} generation={generation} />
          ) : (
            <SamplerEditor {...common} generation={generation} onRelink={onRelink} />
          )}
        </ErrorArea>;
      })}
    </div>
  );
}
