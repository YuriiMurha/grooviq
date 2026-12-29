import { useEffect, useMemo, useState } from "react";
import type { ChannelView } from "../../api/project";
import { requestSampler, type SamplerView } from "../../api/sampler";
import { onProjectReplaced } from "../../project/replacement";
import { useLatest } from "../controls/gesture";
import { blockSound, initialFace, type Face } from "./blockView";

const choices = new Map<number, Face>();
onProjectReplaced(() => choices.clear());

export function useSampler(channel: ChannelView, generation: number, revision: number, onError: (message: string) => void) {
  const identity = JSON.stringify([generation, channel.id, revision, channel.sampleReference, channel.missing]);
  const [accepted, setAccepted] = useState<{ identity: string; view: SamplerView | null } | null>(null);
  const [face, setFace] = useState(() => choices.get(channel.id));
  const report = useLatest(onError);
  useEffect(() => {
    if (channel.missing || !channel.sampleName) return;
    let live = true;
    void requestSampler({ kind: "view", generation, channel: channel.id }).then(reply => {
      if (!live) return;
      setAccepted({ identity, view: reply.state });
      if (reply.result.kind === "refused") report.current(reply.result.message);
    }, error => {
      if (!live) return;
      setAccepted({ identity, view: null });
      report.current(String(error));
    });
    return () => { live = false; };
  }, [channel, identity, generation, report]);

  const view = accepted?.identity === identity ? accepted.view : undefined;
  const sound = useMemo(() => view ? blockSound(view) : null, [view]);
  if (!face && (view !== undefined || channel.missing || !channel.sampleName)) setFace(initialFace(sound));
  return {
    sound, view, identity, face: sound ? face : "sound",
    // Keep File details and the relink focus target mounted while the new source loads.
    loading: face !== "sound" && view === undefined && !channel.missing && !!channel.sampleName,
    choose(next: Face) {
      choices.set(channel.id, next);
      setFace(next);
    },
  };
}
