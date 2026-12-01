import { ESLint } from "eslint";
import { expect, test } from "vitest";

const eslint = new ESLint({ cwd: process.cwd() });
const probe = "src/ui/nested/EventBoundaryProbe.ts";

test.each([
  'import { listen } from "@tauri-apps/api/event"; void listen("raw-probe", () => {});',
  'import { once as on } from "@tauri-apps/api/event"; export { on };',
  'import * as events from "@tauri-apps/api/event"; export { events };',
  'export { emit as publish } from "@tauri-apps/api/event";',
  'export * from "@tauri-apps/api/event";',
  'export { event as events } from "@tauri-apps/api";',
  'import { event } from "@tauri-apps/api/index"; void event.listen("raw-probe", () => {});',
  'import * as api from "@tauri-apps/api"; export const events = api.event;',
  'void import("@tauri-apps/api/event");',
  'void import(`@tauri-apps/api`);',
  'export const events = require("@tauri-apps/api/event");',
  'import events = require("@tauri-apps/api/event"); export { events };',
  'import { getCurrentWindow } from "@tauri-apps/api/window"; void getCurrentWindow().listen("notes-changed", () => {});',
  'import { getCurrentWebview as view } from "@tauri-apps/api/webview"; void view()["emit"]("notes-changed", 2);',
  'import * as host from "@tauri-apps/api/webviewWindow"; void host.getCurrentWebviewWindow().once("notes-changed", () => {});',
])("rejects raw access through %s", async (source) => {
  const [result] = await eslint.lintText(source, { filePath: probe });
  expect(result.messages.some(({ ruleId }) => ruleId === "event-boundary/typed-events")).toBe(true);
});

test("lints JavaScript relays under src", async () => {
  const [result] = await eslint.lintText('export * from "@tauri-apps/api/event";', {
    filePath: "src/ui/nested/eventRelay.js",
  });
  expect(result.messages.map(({ ruleId }) => ruleId)).toEqual(["event-boundary/typed-events"]);
});

test("allows typed listeners, type-only imports and Tauri-owned APIs", async () => {
  const [result] = await eslint.lintText(`
    import { listenEvent } from "../../api/ipc";
    import type { UnlistenFn } from "@tauri-apps/api/event";
    import { type EventCallback } from "@tauri-apps/api/event";
    export type { Event } from "@tauri-apps/api/event";
    export { type EventTarget } from "@tauri-apps/api/event";
    import { getCurrentWebview } from "@tauri-apps/api/webview";
    import { open } from "@tauri-apps/plugin-dialog";
    export type Listener = [UnlistenFn, EventCallback<unknown>];
    export { listenEvent, getCurrentWebview, open };
  `, { filePath: probe });
  expect(result.messages).toEqual([]);
  const [bridge] = await eslint.lintFiles(["src/api/ipc.ts"]);
  expect(bridge.messages).toEqual([]);
});

test("allows unrelated event methods and Tauri-owned window operations", async () => {
  const [result] = await eslint.lintText(`
    import { getCurrentWindow as window } from "@tauri-apps/api/window";
    import { getCurrentWebview } from "@tauri-apps/api/webview";
    void window().setTitle("Ready");
    void getCurrentWebview().onDragDropEvent(() => {});
    function getCurrentWindow() { return { listen() {} }; }
    getCurrentWindow().listen();
    export function useLocal(window: () => { emit: () => void }) {
      window().emit();
    }
  `, { filePath: probe });
  expect(result.messages).toEqual([]);
});

test.each(["src/test/nested/raw-event.ts", "src/api/nested/raw-event.test.ts"])(
  "allows raw fixture access in %s", async (filePath) => {
    const [result] = await eslint.lintText('export { emit } from "@tauri-apps/api/event";', { filePath });
    expect(result.messages).toEqual([]);
  },
);
