import type { LiveEndpoint } from "../api/generated/contract";
import { decodeLive, type LiveFrame } from "./decode";

export type { LiveFrame };

export type { LiveEndpoint } from "../api/generated/contract";

const instrumentTransport = new Set<(frame: LiveFrame | null) => void>();

/** Share the existing stream. A disconnect invalidates in-flight instrument readings. */
export function subscribeInstrumentTransport(listener: (frame: LiveFrame | null) => void) {
  instrumentTransport.add(listener);
  return () => { instrumentTransport.delete(listener); };
}

export interface ConnectOptions {
  onConnectionChange?: () => void;
  /** The WebSocket class to use (tests pass a fake). */
  WebSocketImpl?: typeof WebSocket;
  /** First and longest wait before reconnecting, in ms; each failure doubles the wait. */
  backoffMs?: [number, number];
}

/** Streams live frames from the engine to `onFrame`, reconnecting after a drop (250 ms, then
 * doubling up to 2 s; a connection that opens resets it). Frames of an unknown version are
 * skipped. Returns a function that disconnects for good. */
export function connectLive(
  endpoint: LiveEndpoint,
  onFrame: (frame: LiveFrame) => void,
  opts: ConnectOptions = {},
): () => void {
  const Impl = opts.WebSocketImpl ?? WebSocket;
  const [first, max] = opts.backoffMs ?? [250, 2000];
  const url = `ws://127.0.0.1:${endpoint.port}/live?token=${encodeURIComponent(endpoint.token)}`;
  let wait = first;
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const open = () => {
    timer = null;
    const ws = new Impl(url);
    socket = ws;
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      if (stopped || socket !== ws) return;
      opts.onConnectionChange?.();
      wait = first;
    };
    ws.onmessage = (e: MessageEvent) => {
      if (stopped || socket !== ws) return;
      if (!(e.data instanceof ArrayBuffer)) return;
      const frame = decodeLive(e.data);
      if (!frame) return;
      frame.receivedAt = performance.now();
      onFrame(frame);
      for (const listener of instrumentTransport) listener(frame);
    };
    ws.onclose = () => {
      if (stopped || socket !== ws) return;
      socket = null;
      timer = setTimeout(open, wait);
      wait = Math.min(wait * 2, max);
      opts.onConnectionChange?.();
      for (const listener of instrumentTransport) listener(null);
    };
  };

  open();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    socket?.close();
    socket = null;
    opts.onConnectionChange?.();
    for (const listener of instrumentTransport) listener(null);
  };
}
