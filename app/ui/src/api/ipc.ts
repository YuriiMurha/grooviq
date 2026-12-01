import { listen, type EventCallback, type UnlistenFn } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import type { CommandMap, EventMap } from "./generated/contract";

export function invokeCommand<K extends keyof CommandMap>(
  command: K,
  ...args: CommandMap[K]["args"] extends undefined ? [] : [CommandMap[K]["args"]]
): Promise<CommandMap[K]["reply"]> {
  return invoke(command, args[0]);
}

export function listenEvent<K extends keyof EventMap>(
  name: K, handler: EventCallback<EventMap[K]>,
): Promise<UnlistenFn> {
  return listen(name, handler);
}

/** A union of tuples keeps each name paired with only its own payload type. */
export type EventArgs = {
  [K in keyof EventMap]: [name: K, payload: EventMap[K]];
}[keyof EventMap];
