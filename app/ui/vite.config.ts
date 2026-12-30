import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Only the e2e build can subscribe a mounted component to a failure.
// Throw on every render (including React's concurrent retry) until disarmed.
const renderFaults: Plugin = {
  name: "e2e-render-faults",
  enforce: "pre",
  transform(code, id) {
    if (!id.endsWith(".tsx") || !id.includes("/src/")) return;
    const component = /function (App|ChannelRack|PianoRoll|Playlist|MixerPanel|SamplerEditor|MenuPopup|SoundBrowser|OutputPopover|Toasts|FindButton|PatternChip|SoundAction|ConfirmDialog|ExportDialog|RecoveryDialog|CreationMenu|Meter|TransportBar|OutputChip|SaveState)\([^]*?\) \{\r?\n/g;
    const body = code.replace(component, (start, name: string) => {
      const target = name === "SamplerEditor" ? "if (channel.id === 1) " : "";
      return start + target + `window.__renderFault?.("${name}", useFaultStore);\n`;
    });
    if (body !== code) return 'import {useSyncExternalStore as useFaultStore} from "react";\n' + body;
  },
};

// Tauri serves `dist` in the app and this dev server under `tauri dev`.
export default defineConfig(({ mode }) => ({
  plugins: [react(), mode === "e2e" && renderFaults],
  clearScreen: false,
  server: { port: 1420, strictPort: true, host: "127.0.0.1" },
  // No `data:` URLs: the CSP allows fonts and images from the app itself only.
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    assetsInlineLimit: 0,
    // Vite waits for popup CSS before importing its local script. After a reload
    // WebKit can report the earlier script preload as unused while CSS is pending.
    modulePreload: { resolveDependencies: (_file, deps, { hostType }) => hostType === "js" ? [] : deps },
    // Test and reference pages stay out of the app's production build.
    rollupOptions: mode === "production" ? {} : {
      input: {
        main: "index.html",
        bench: "bench/roll.html",
        mixer: "mixer-fixture.html",
        fattener: "src/devices/fattener/fixture.html",
        multiband: "src/devices/multiband-compressor/fixture.html",
        gallery: "gallery/index.html",
      },
    },
  },
  test: {
    // Plain logic runs in Node; anything that renders React runs in jsdom.
    projects: [
      {
        extends: true,
        test: { name: "logic", environment: "node", include: ["src/**/*.test.ts", "gallery/**/*.test.ts"] },
      },
      {
        extends: true,
        test: {
          name: "ui",
          environment: "jsdom",
          include: ["src/**/*.test.tsx"],
          setupFiles: ["src/test/setup.ts"],
        },
      },
    ],
  },
}));
