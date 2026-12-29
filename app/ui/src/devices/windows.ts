import { useSyncExternalStore } from "react";
import { onProjectReplaced } from "../project/replacement";
import { DESIGN_W, clampPlacement, deviceViewport, openingPlacement, resizePlacements, type DeviceViewport, type Placement } from "./windowPlacement";

// The open device windows, one per channel, in the order they opened. Anything can open one (the
// rack's instrument button); `DeviceWindows` draws them. Raising a window changes only its
// stacking (`z`), never the order, so its focused control is never moved in the document.

export interface OpenDevice {
  channel: number;
  /** Where focus goes back to when the window closes. */
  opener: HTMLElement | null;
  /** Stacking: the highest is in front. */
  z: number;
}

interface DeviceLocation {
  view: ReturnType<typeof deviceViewport>;
  place: Placement;
}

let open: readonly OpenDevice[] = [];
const locations = new Map<number, DeviceLocation>();
let top = 0;
const listeners = new Set<() => void>();

function publish() {
  for (const listener of listeners) listener();
}

function readViewport() {
  const top = Math.ceil(document.querySelector(".toolbar")?.getBoundingClientRect().bottom ?? 0);
  const bottom = Math.ceil(document.querySelector(".hintbar")?.getBoundingClientRect().height ?? 0);
  return deviceViewport(window.innerWidth, window.innerHeight, top, bottom);
}

function stackedLocations() {
  return [...open].sort((a, b) => a.z - b.z).flatMap(({ channel }) => {
    const location = locations.get(channel);
    return location ? [{ channel, ...location }] : [];
  });
}

/** Opens the channel's editor, or brings its open one to the front. */
export function openDevice(channel: number, opener: HTMLElement | null) {
  if (locations.has(channel)) {
    raiseDevice(channel);
    return;
  }

  const stack = stackedLocations();
  const view = stack[0]?.view ?? readViewport();
  const row = stack.length ? undefined : opener?.closest(".channel-row")?.getBoundingClientRect();
  // DOM bounds include the toolbar. Device positions start just below it.
  const bounds = row?.height ? { top: row.top - view.top, bottom: row.bottom - view.top } : undefined;
  // When the rack is wide enough, cascade the whole stack beside Sounds.
  // Moving only the first editor there can bury the next one's title bar.
  const rack = opener?.closest(".panel-rack")?.getBoundingClientRect();
  const left = rack && rack.width >= DESIGN_W * view.scale + 20 ? Math.round(rack.left) : 0;
  const place = openingPlacement(stack.map(({ place }) => ({ x: place.x - left, y: place.y })),
    { ...view, w: view.w - left }, bounds);
  place.x += left;
  locations.set(channel, { view, place });
  open = [...open, { channel, opener, z: ++top }];
  publish();
}

export function closeDevice(channel: number) {
  if (!locations.delete(channel)) return;
  open = open.filter((w) => w.channel !== channel);
  publish();
}

/** Brings an open window to the front. */
export function raiseDevice(channel: number) {
  const w = open.find((x) => x.channel === channel);
  if (!w || w.z === top) return;
  open = open.map((x) => (x === w ? { ...x, z: ++top } : x));
  publish();
}

export function resizeDeviceWindows() {
  if (!open.length) return;
  const view = readViewport();
  const stack = stackedLocations();
  const previous = stack[0].view;
  if (previous.w === view.w && previous.h === view.h && previous.top === view.top && previous.reserveBottom === view.reserveBottom) return;
  const placements = resizePlacements(stack.map(({ place }) => place), view);
  stack.forEach(({ channel }, i) => locations.set(channel, { view, place: placements[i] }));
  publish();
}

export function moveDevice(channel: number, place: Placement, dragView: DeviceViewport) {
  const location = locations.get(channel);
  // A captured pointer can still emit moves after a resize invalidates its origin.
  if (!location || location.view !== dragView) return;
  const { w, h, scale } = dragView;
  const clamped = clampPlacement(place, w, h, scale);
  if (clamped.x === location.place.x && clamped.y === location.place.y) return;
  locations.set(channel, { view: location.view, place: clamped });
  publish();
}

// Channel ids start again in a new project: no window carries over.
onProjectReplaced(() => {
  if (!open.length) return;
  open = [];
  locations.clear();
  publish();
});

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useOpenDevices(): readonly OpenDevice[] {
  return useSyncExternalStore(subscribe, () => open);
}

export function useDeviceLocation(channel: number): DeviceLocation | undefined {
  return useSyncExternalStore(subscribe, () => locations.get(channel));
}
