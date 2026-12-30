import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SamplerSuggestions } from "../../api/generated/contract";
import type { ChannelView } from "../../api/project";
import type { SamplerReply } from "../../api/sampler";
import { onProjectReplaced, onProjectReplaceFailed, onProjectReplacing } from "../../project/replacement";
import { useSamplerCommands, useSamplerTiming } from "../useDeviceParams";
import { useLatest } from "../controls/gesture";
import { blockSound, initialFace, sourceIdentity, type Face } from "./blockView";
import { nextSamplerState, type SamplerState } from "./samplerState";

const choices = new Map<number, Face>();
onProjectReplaced(() => choices.clear());

// All instrument windows share one native analysis slot. A queued scan uses the
// latest trim stamp, but editing that trim need not invalidate the detected hits.
let scan = Promise.resolve();

export function useSampler(channel: ChannelView, generation: number, revision: number, onError: (message: string) => void) {
  const send = useSamplerCommands(channel.id);
  const timing = useSamplerTiming();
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
      // Remove this gesture in the same render that includes its native value.
      if (request.kind === "edit") request.onPublished?.();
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
  const [readFor, setReadFor] = useState<ChannelView>();
  const report = useLatest(onError);
  useEffect(() => {
    let live = true;
    void command({ kind: "view", generation, channel: channel.id }).then(reply => {
      if (!live || !reply) return;
      if (reply.result.kind === "refused") report.current(reply.result.message);
      else setReadFor(channel);
    }, error => {
      if (!live) return;
      report.current(String(error));
    });
    return () => { live = false; };
  }, [channel, identity, generation, report, command, retry, timing]);

  const view = accepted?.identity === identity ? accepted.view : undefined;
  const sound = useMemo(() => view ? blockSound(view) : null, [view]);
  const latest = useLatest(sound);
  const input = sound ? JSON.stringify([identity, sourceIdentity(sound.stamp), timing, retry]) : null;
  const [analysis, save] = useState<{ input: string; suggestions: SamplerSuggestions | null }>();
  useLayoutEffect(() => {
    if (!input) return;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    const off = onProjectReplacing(cancel);
    scan = scan.then(async () => {
      if (abort.signal.aborted || !latest.current) return;
      const target = { channel: channel.id, stamp: latest.current.stamp };
      const reply = await command({ kind: "analyse", target, signal: abort.signal }).catch(() => null);
      if (!abort.signal.aborted) save({ input, suggestions: reply?.result.kind === "analysed" ? reply.result.suggestions : null });
    });
    return () => { off(); cancel(); };
  }, [input, latest, command, channel.id]);
  if (!face && sound && !channel.missing) setFace(initialFace(sound));
  return {
    sound, view, identity, command, viewCurrent: readFor === channel, face: sound ? face : "sound",
    suggestions: analysis?.input === input ? analysis.suggestions : undefined,
    // Keep File details and the relink focus target mounted while the new source loads.
    loading: !accepted && face !== "sound" && !channel.missing && !!channel.sampleName,
    choose(next: Face) {
      choices.set(channel.id, next);
      setFace(next);
    },
  };
}
