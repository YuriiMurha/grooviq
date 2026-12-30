import { flushSync } from "react-dom";
import type { ProjectView } from "../api/project";
import { registerGestureCancellation } from "../project/pending";
import { onProjectReplacing } from "../project/replacement";
import { samplerDropTarget } from "../rack/fileDrop";
import { placementProblem } from "./placementFlow";
import { soundName, type BrowserModel, type Sound } from "./browser";
import { PlacementDrag, swapTarget, type Swap, type DropHit } from "./placement";
import { createDropLayout, hitPlaylistSoundDrop, hitStepGridDrop, previewPlaylistSoundDrop } from "./soundDropTargets";

export type DragPreview = { sound: Sound; swap?: Swap; step?: number; clip?: { track: number; startTick: number; trackName?: string; reason?: string }; offTrack?: boolean; openSampler?: boolean };
export type StartDrag = (event: PointerEvent, host: HTMLElement, sound: Sound, collapse?: () => void) => void;

function rackTarget(view: ProjectView, element: Element, layout: ReturnType<typeof createDropLayout>): DropHit {
  const rack = element.closest(".rack");
  if (!rack) return null;
  const cell = element.closest<HTMLElement>("[data-waiting-step]");
  const plate = element.closest<HTMLElement>(".channel-name");
  if (plate) {
    const channel = view.channels.find(c => String(c.id) === plate.dataset.channel);
    if (!channel) return null;
    if (channel.kind === "sampler") {
      const destination = swapTarget(channel);
      if (!destination) return null;
      const rect = plate.getBoundingClientRect();
      return { layout: layout(plate, rect.left, rect.top, rect.width, rect.height), destination };
    }
  } else if (element.closest('.step-grid, [role="menu"], [role="dialog"]')) {
    return null;
  }
  const rect = element.getBoundingClientRect();
  const version = layout(element, rect.left, rect.top, rect.width, rect.height);
  if (!cell) return { layout: version, destination: { kind: "append" } };
  return { layout: version, destination: { kind: "hit", step: Number(cell.dataset.waitingStep),
    pattern: { generation: view.generation, patternId: view.pattern.id, revision: view.notesRevision } } };
}

export function soundDrag(model: BrowserModel, view: () => ProjectView | null, show: (preview: DragPreview | null) => void) {
  let cancel: (() => void) | undefined;
  const start: StartDrag = (event, host, sound, collapse) => {
    if (!event.isPrimary || event.button !== 0 || cancel) return;
    const source = () => {
      const project = model.host.current();
      const folder = model.folders.find(f => f.id === sound.root);
      return project && folder?.revision === sound.revision && folder.status !== "missing" ? { project, sound } : null;
    };
    const initial = source();
    if (!initial) return;
    const point = (e: PointerEvent) => ({ pointerId: e.pointerId, x: e.clientX, y: e.clientY });
    const drag = new PlacementDrag(point(event), initial, model.resolveSwap);
    const layout = createDropLayout();
    const sampler = samplerDropTarget();
    const id = event.pointerId;
    const events = new AbortController();
    const options = { capture: true, signal: events.signal };
    const unregister = registerGestureCancellation(stop);
    const retire = onProjectReplacing(stop);
    const unwatch = model.subscribe(() => {
      const folder = model.folders.find(f => f.id === sound.root);
      if (!folder || !drag.cancelRescan(folder.id, folder.revision)) return;
      stop();
      model.host.report({ kind: "refused", text: "The folder was read again. Pick the sound again.",
        sound: { root: sound.root, id: sound.id, name: soundName(sound.name) } });
    });
    let shown: DragPreview | null = null;
    let outlined: Element | null = null;
    function stalePlate() {
      const swap = shown?.swap;
      return swap && (!outlined?.isConnected || !view()?.channels.some(c =>
        c.id === swap.channel && c.sampleRevision === model.resolveSwap(swap).sampleRevision));
    }
    function changedSampler() {
      stop();
      model.host.report({ kind: "refused", text: placementProblem("samplerChanged").message });
    }
    let last = event;
    let frame = 0;
    function hit(e: PointerEvent): DropHit {
      const target = document.elementFromPoint(e.clientX, e.clientY);
      const project = view();
      const label = sampler.hit(target, point(e));
      if (!target || !project) return null;
      if (label) {
        const box = label.getBoundingClientRect();
        return { layout: layout(label, box.left, box.top, box.width, box.height), destination: { kind: "append", openSampler: true } };
      }
      return hitStepGridDrop(point(e)) ?? hitPlaylistSoundDrop(point(e)) ?? rackTarget(project, target, layout);
    }
    function preview(target: DropHit) {
      if (target?.destination.kind !== "clip") return previewPlaylistSoundDrop(null);
      const detail = model.details.get(sound);
      return previewPlaylistSoundDrop({ layout: target.layout, destination: target.destination },
        soundName(sound.name), typeof detail === "object" ? detail.seconds : undefined);
    }
    function stop() {
      sampler.clear();
      outlined?.removeAttribute("data-swap");
      drag.cancel();
      events.abort();
      cancelAnimationFrame(frame);
      unwatch();
      unregister();
      retire();
      if (host.hasPointerCapture(id)) host.releasePointerCapture(id);
      if (shown) show(null);
      previewPlaylistSoundDrop(null);
      cancel = undefined;
    }
    cancel = stop;
    function move(e: PointerEvent) {
      if (e.pointerId !== id) return;
      if (stalePlate()) return changedSampler();
      last = e;
      const now = source();
      if (!now) return stop();
      if (!drag.dragging) {
        drag.move(point(e), now, null);
        if (!drag.dragging) return;
        // The narrow panel and the virtual result row can both disappear.
        // Capture on the host that survives them.
        host.setPointerCapture(id);
        if (collapse) flushSync(collapse);
      }
      // Mount the dashed row before resolving a drop on the Add footer.
      if ((!shown || shown.offTrack || shown.clip || shown.swap) && document.elementFromPoint(e.clientX, e.clientY)?.closest(".rack-foot")) {
        shown = { sound };
        flushSync(() => show({ sound }));
      }
      const target = hit(e);
      drag.move(point(e), now, target);
      const feedback = preview(target);
      const swap = target?.destination.kind === "swap" ? target.destination : undefined;
      const plate = swap ? document.elementFromPoint(e.clientX, e.clientY)?.closest(".channel-name") ?? null : null;
      if (outlined !== plate) {
        outlined?.removeAttribute("data-swap");
        outlined = plate;
        outlined?.setAttribute("data-swap", "");
      }
      const step = target?.destination.kind === "hit" ? target.destination.step : undefined;
      const openSampler = target?.destination.kind === "append" && target.destination.openSampler;
      // Keep the requested track in the ticket. The final row depends on occupancy at commit.
      const clip: DragPreview["clip"] = target?.destination.kind === "clip" ? { ...target.destination, ...feedback } : undefined;
      const offTrack = !target && !!document.elementFromPoint(e.clientX, e.clientY)?.closest(".playlist, .panel-mixer");
      if (!!shown !== (!!target || offTrack) || !!shown?.openSampler !== !!openSampler || shown?.step !== step || shown?.swap?.channel !== swap?.channel || !!shown?.offTrack !== offTrack ||
          shown?.clip?.track !== clip?.track || shown?.clip?.startTick !== clip?.startTick ||
          shown?.clip?.trackName !== clip?.trackName || shown?.clip?.reason !== clip?.reason) {
        shown = target || offTrack ? { sound, step, swap, clip, offTrack, openSampler } : null;
        show(shown);
      }
    }
    function refresh() {
      if (!drag.dragging || frame) return;
      frame = requestAnimationFrame(() => { frame = 0; move(last); });
    }
    // A keyboard activation on the dashed preview must not race pointerup.
    window.addEventListener("keydown", e => {
      if (!drag.blocksWaitingKey(e.key) || !(e.target instanceof Element) || !e.target.closest(".waiting-row")) return;
      e.preventDefault();
      e.stopPropagation();
    }, options);
    events.signal.addEventListener("abort", model.subscribe(refresh));
    window.addEventListener("pointermove", move, options);
    window.addEventListener("scroll", refresh, options);
    window.addEventListener("wheel", refresh, { ...options, passive: true });
    window.addEventListener("pointerup", e => {
      if (e.pointerId !== id) return;
      if (stalePlate()) return changedSampler();
      const target = drag.dragging ? hit(e) : null;
      const result = drag.release(point(e), source(), target);
      // A duration can arrive after the last frame and before pointerup.
      const reason = result?.kind === "place" && target?.destination.kind === "clip"
        ? preview(target)?.reason : undefined;
      stop();
      if (reason) model.host.report({ kind: "refused", text: reason });
      else if (result?.kind === "place") void model.place(result.request);
      else if (result?.kind === "moved") model.host.report({
        kind: "refused", text: "The target moved. Drop the sound again.",
        sound: { root: sound.root, id: sound.id, name: soundName(sound.name) },
      });
    }, options);
    const lost = (e: PointerEvent) => { if (e.pointerId === id) stop(); };
    host.addEventListener("lostpointercapture", e => { if (e.target === host) lost(e); }, options);
    window.addEventListener("pointercancel", lost, options);
    window.addEventListener("blur", stop, { signal: events.signal });
  };
  return { start, cancel() {
    if (!cancel) return false;
    cancel();
    return true;
  } };
}
