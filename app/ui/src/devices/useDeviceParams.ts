import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { channelParamLive } from "../api/notes";
import { analyseSampler, decideSampler, requestSampler, samplerTarget, type SamplerAction, type SamplerReply,
  type SamplerRequest, type SamplerTarget, type SamplerView } from "../api/sampler";
import { errorText, type Edit } from "../api/project";
import { registerGestureCancellation } from "../project/pending";
import { useProject } from "../project/context";
import { isProjectReplacing, isProjectReplacementPending, onProjectReplaced, onProjectReplacing } from "../project/replacement";
import { DEAD_GESTURE, DEAD_GROUP, ParamGestures, type Gesture, type GestureGroup } from "./paramGestures";
import { editorSink, trimSink, type GuardedEdit, type GuardedTrim } from "./paramSink";
import { SlicePreview } from "./sampler/slicePreview";

export const samplerPreviews = new SlicePreview(requestSampler, errorText);
export function usePatternSteps() { return useProject().view?.pattern.steps ?? 16; }

type SamplerCommand = Extract<SamplerRequest, { kind: "view" | "peaks" | "apply" }>
  | { kind: "analyse"; target: SamplerTarget; signal: AbortSignal }
  | { kind: "edit"; target: SamplerTarget; action: SamplerAction | ((view: SamplerView) => SamplerAction | null);
      current?: () => boolean;
      onPublished?: () => void;
      ask?: (target: SamplerTarget, action: SamplerAction, ticket: string, affected: number) => void };

export function useSamplerTiming() {
  const { view } = useProject();
  return JSON.stringify([view?.bpm, view?.timeSignature, view?.key]);
}

/** Recheck the editor at queue execution. Once sent, the project still owns the
 * accepted view even if the person closes the window during the round trip. */
export function useSamplerCommands(channel: number) {
  const { stamp, acceptedView, runFor } = useProject();
  const [origin] = useState(stamp);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback(async (request: SamplerCommand): Promise<SamplerReply | null> => {
    const current = () => {
      const now = stamp();
      return mounted.current && !isProjectReplacementPending() &&
        now.generation === origin.generation && now.replacements === origin.replacements;
    };
    if (!current() || (request.kind === "view" ? request.channel : request.target.channel) !== channel) return null;
    if (request.kind === "view" || request.kind === "peaks" || request.kind === "analyse") {
      const reply = request.kind === "analyse"
        ? await analyseSampler(request.target, false, request.signal) : await requestSampler(request);
      return current() ? reply : null;
    }
    if (isProjectReplacing()) return null;
    // Reserve one place before planning so Save cannot slip between a released
    // gesture and Apply. A question ends this turn and Confirm takes a new one.
    let reply: SamplerReply | null = null;
    const ok = await runFor(origin, async generation => {
      let view = acceptedView?.();
      if (!view) throw new Error("The project closed.");
      if (!current()) return view;
      let decision: Extract<SamplerRequest, { kind: "apply" }>;
      if (request.kind === "edit") {
        let { target, action } = request;
        if (typeof action === "function") {
          // A preceding edit or Undo can already be accepted before React
          // sees its map. Build relative gestures only in their queue turn.
          const latest = await requestSampler({ kind: "view", generation, channel });
          if (!current() || request.current?.() === false) return view;
          reply = latest;
          if (!latest.state || latest.result.kind === "refused") return view;
          const next = action(latest.state);
          if (!next) return view;
          target = samplerTarget(latest.state);
          action = next;
        }
        reply = await requestSampler({ kind: "plan", target, action });
        const { result } = reply;
        if (!current() || request.current?.() === false || result.kind !== "planned") return view;
        if (result.affectedNotes) {
          request.ask?.(target, action, result.ticket, result.affectedNotes);
          return view;
        }
        decision = { kind: "apply", target, ticket: result.ticket, decision: "apply" };
      } else decision = request;
      reply = await decideSampler(decision, {
        stamp: () => origin, acceptedView,
        runFor: async (_, apply) => { view = await apply(generation); return true; },
      });
      return view;
    });
    return ok && current() ? reply : null;
  }, [channel, origin, stamp, acceptedView, runFor]);
}

/** An instrument editor's parameter values as it shows them, its one gesture owner
 * (`ParamGestures`): `begin(id)` for a gesture, `group()` for a drag over several parameters,
 * `set(id, value)` for a click or a key, and `send(edit)` for any other edit (a preset). This hook
 * is the standard guarded editor API. Lint restricts resolved value dependencies; the branded
 * send type rejects accidental raw apply substitution (not deliberate casts). Held drags cancel when the
 * window loses focus, when the editor closes and before the project is replaced. While a
 * replacement is on its way the editor takes no input, and nothing from it reaches a project
 * that replaced the one it was opened in: an edit is checked again when its turn in the queue
 * comes. */
export function useDeviceParams(channel: number, stored: Record<string, number>, defaults: (id: string) => number, onError: (message: string) => void) {
  const context = useProject();
  const { apply, acceptedView } = context;
  const contextRef = useRef(context);
  useLayoutEffect(() => { contextRef.current = context; });
  const trimRef = useRef<GuardedTrim | null>(null);
  const [moving, setMoving] = useState<Readonly<Record<string, number>>>({});
  const latest = useRef({ stored, defaults, onError });
  useLayoutEffect(() => {
    latest.current = { stored, defaults, onError };
  });
  const owner = useRef<ParamGestures | null>(null);
  const sendRef = useRef<((edit: Edit) => Promise<boolean>) | null>(null);

  useEffect(() => {
    const origin = contextRef.current.stamp();
    const { sink, live: sender, send } = editorSink({
      channel,
      sendLive: (id, v) => channelParamLive(origin.generation, channel, id, v),
      enqueueLive: work => contextRef.current.enqueueMixPreview?.(origin, channel, work) ?? work(),
      apply, acceptedView,
      stored: (id) => latest.current.stored[id] ?? latest.current.defaults(id),
      shown: setMoving,
      onError: (m) => latest.current.onError(m),
    });
    // No input at all while a replacement is on its way.
    const gestures = new ParamGestures({
      ...sink,
      editGroup: (values) => send({ kind: "setInstrumentParams", channel, values }),
    }, isProjectReplacing);
    owner.current = gestures;
    trimRef.current = trimSink(channel, { trim: (...args) => contextRef.current.trim?.(...args) ?? Promise.resolve(null) });
    sendRef.current = send;
    const cancel = () => gestures.cancelAll();
    // Graph drags can leave focus elsewhere. Cancel before a window handles Escape.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !cancel()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", escape, true);
    window.addEventListener("blur", cancel);
    const offTransition = registerGestureCancellation(cancel);
    const offReplacing = onProjectReplacing(cancel);
    const offReplaced = onProjectReplaced(() => {
      gestures.abandon();
      sender.dispose();
    });
    return () => {
      window.removeEventListener("keydown", escape, true);
      window.removeEventListener("blur", cancel);
      offTransition();
      offReplacing();
      offReplaced();
      gestures.dispose();
      sender.dispose();
      if (owner.current === gestures) { owner.current = null; trimRef.current = null; }
      if (sendRef.current === send) sendRef.current = null;
      setMoving({});
    };
  }, [apply, acceptedView, channel]);

  const value = (id: string) => moving[id] ?? stored[id] ?? defaults(id);
  const begin = useCallback((id: string): Gesture => owner.current?.begin(id) ?? DEAD_GESTURE, []);
  const group = useCallback((): GestureGroup => owner.current?.group() ?? DEAD_GROUP, []);
  const set = useCallback((id: string, v: number) => owner.current?.set(id, v), []);
  const cancelAll = useCallback(() => owner.current?.cancelAll(), []);
  const hasActiveChanges = useCallback(() => owner.current?.hasActiveChanges() ?? false, []);
  /** Any other edit (a preset, ...): running gestures end first, then it goes through the sink's
   * guard (refused while a replacement is on its way, checked again when it runs). */
  const send = useCallback(async (edit: Edit): Promise<boolean> => {
    owner.current?.cancelAll();
    return (await sendRef.current?.(edit)) ?? false;
  }, []);
  const trim = useCallback(async (action: Parameters<GuardedTrim>[0]) => {
    if (action.kind !== "view") owner.current?.cancelAll();
    return (await trimRef.current?.(action)) ?? null;
  }, []);
  return { value, moving, begin, group, set, cancelAll, hasActiveChanges, trim: trim as GuardedTrim, send: send as GuardedEdit };
}
