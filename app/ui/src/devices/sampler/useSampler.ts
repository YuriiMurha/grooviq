import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChannelView } from "../../api/project";
import type { SamplerReply } from "../../api/sampler";
import { onProjectReplaced, onProjectReplaceFailed } from "../../project/replacement";
import { useSamplerCommands } from "../useDeviceParams";
import { useLatest } from "../controls/gesture";
import { blockSound, initialFace, type Face } from "./blockView";
import { nextSamplerState, type SamplerState } from "./samplerState";

const choices = new Map<number, Face>();
onProjectReplaced(() => choices.clear());

export function useSampler(channel: ChannelView, generation: number, revision: number, onError: (message: string) => void) {
  const send = useSamplerCommands(channel.id);
  const [retry, refresh] = useState(0);
  useEffect(() => onProjectReplaceFailed(() => refresh(n => n + 1)), []);
  const identity = JSON.stringify([generation, channel.id, revision, channel.sampleReference, channel.missing]);
  const source = useLatest(identity);
  const serial = useRef(0);
  const [accepted, setAccepted] = useState<SamplerState | null>(null);
  const command = useCallback(async (request: Parameters<typeof send>[0]) => {
    const issued = ++serial.current;
    const publish = (current: string, answer: SamplerReply | "failed") => {
      const completion = { identity, kind: request.kind, issued, received: ++serial.current, answer };
      setAccepted(prev => nextSamplerState(prev, current, completion));
    };
    const reply = await send(request).catch(error => {
      publish(source.current, "failed");
      throw error;
    });
    if (!reply || source.current !== identity) return null;
    publish(source.current, reply);
    return reply;
  }, [send, identity, source]);
  const [face, setFace] = useState(() => choices.get(channel.id));
  const report = useLatest(onError);
  useEffect(() => {
    let live = true;
    void command({ kind: "view", generation, channel: channel.id }).then(reply => {
      if (!live || !reply) return;
      if (reply.result.kind === "refused") report.current(reply.result.message);
    }, error => {
      if (!live) return;
      report.current(String(error));
    });
    return () => { live = false; };
  }, [channel, identity, generation, report, command, retry]);

  const view = accepted?.identity === identity ? accepted.view : undefined;
  const sound = useMemo(() => view ? blockSound(view) : null, [view]);
  if (!face && sound && !channel.missing) setFace(initialFace(sound));
  return {
    sound, view, identity, command, face: sound ? face : "sound",
    // Keep File details and the relink focus target mounted while the new source loads.
    loading: !accepted && face !== "sound" && !channel.missing && !!channel.sampleName,
    choose(next: Face) {
      choices.set(channel.id, next);
      setFace(next);
    },
  };
}
