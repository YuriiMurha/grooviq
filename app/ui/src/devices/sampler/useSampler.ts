import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChannelView } from "../../api/project";
import type { SamplerView } from "../../api/sampler";
import { onProjectReplaced, onProjectReplaceFailed } from "../../project/replacement";
import { useSamplerCommands } from "../useDeviceParams";
import { useLatest } from "../controls/gesture";
import { blockSound, initialFace, type Face } from "./blockView";

const choices = new Map<number, Face>();
onProjectReplaced(() => choices.clear());

export function useSampler(channel: ChannelView, generation: number, revision: number, onError: (message: string) => void) {
  const send = useSamplerCommands(channel.id);
  const [retry, refresh] = useState(0);
  useEffect(() => onProjectReplaceFailed(() => refresh(n => n + 1)), []);
  const identity = JSON.stringify([generation, channel.id, revision, channel.sampleReference, channel.missing]);
  const source = useLatest(identity);
  const serial = useRef(0);
  const [accepted, setAccepted] = useState<{ identity: string; order: number; view: SamplerView | null } | null>(null);
  const command = useCallback(async (request: Parameters<typeof send>[0]) => {
    const issued = ++serial.current;
    const reply = await send(request).catch(error => {
      if (request.kind === "view" && source.current === identity) {
        setAccepted(prev => prev && prev.order > issued ? prev : { identity, order: issued, view: null });
      }
      throw error;
    });
    if (!reply || source.current !== identity) return null;
    // Publish Apply before the gesture drops its preview. Reads already in
    // flight may describe the previous edit, even if they arrive later.
    if (reply.state || request.kind === "view") {
      const order = request.kind === "apply" || request.kind === "edit" ? ++serial.current : issued;
      setAccepted(prev => prev && prev.order > order ? prev : { identity, order, view: reply.state });
    }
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
