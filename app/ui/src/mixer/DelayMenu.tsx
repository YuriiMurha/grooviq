import { useLayoutEffect, useState } from "react";
import type { DelayReply } from "../api/generated/contract";
import { invokeCommand } from "../api/ipc";
import { Menu } from "../kit/Menu";
import type { MixerBinding } from "./mixerBinding";
import { delayReader, explainDelay } from "./mixerDelay";

const request = delayReader(() => invokeCommand("mixer_delay"));

type Props = {
  binding: MixerBinding;
  outputId?: string;
  sampleRate?: number;
  open: (nodeId: string, slotId: string) => void;
};

export function DelayMenu({ binding, outputId, sampleRate, open }: Props) {
  const [result, setResult] = useState<{ reply: DelayReply | null; outputId?: string; sampleRate?: number }>();
  useLayoutEffect(() => request(reply => setResult({ reply, outputId, sampleRate })), [binding, outputId, sampleRate]);
  const delay = result?.reply && result.outputId === outputId && result.sampleRate === sampleRate
    && explainDelay(binding, result.reply);
  if (!delay) return null;
  const title = "Delay of the mix: " + delay.total;
  return (
    <Menu label={title} title={title} triggerClass="mx-delay"
      hint="Some effects need a moment. The other tracks wait, so everything stays together. Click to see which effects."
      heading={"Delay of the mix · " + delay.total} notes={delay.notes}
      items={delay.lines.map(line => ({
        action: line.slotId, icon: "sliders-horizontal", label: line.label, detail: line.time,
      }))}
      onAction={slot => {
        const line = delay.lines.find(l => l.slotId === slot);
        if (line) open(line.nodeId, slot);
      }}>
      <span className="visually-hidden">Delay of the mix: </span>{delay.total}
    </Menu>
  );
}
