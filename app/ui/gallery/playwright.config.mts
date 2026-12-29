import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { DEFAULT_THEME, themes, type ThemeId } from "../src/theme/preference";

const root = fileURLToPath(new URL(".", import.meta.url));
const check = process.env.GROOVIQ_GALLERY_CHECK;
if (check && check !== "behaviour" && check !== "layout") throw new Error("Unknown gallery check");
const port = 4796;
const baseURL = check ? `http://127.0.0.1:${port}` : process.env.GROOVIQ_GALLERY_URL;
if (!baseURL || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(baseURL)) {
  throw new Error("GROOVIQ_GALLERY_URL must identify the managed loopback gallery server");
}
const engines = check === "layout" ? ["chromium"] as const : ["chromium", "webkit"] as const;
const looks = check === "behaviour" ? themes.filter(({ id }) => id === DEFAULT_THEME) : themes;
// Captures are candidates. Approved comparisons can fail on missing references,
// but this fixture must never manufacture or update its own visual approval.
if (process.argv.some((arg) => arg === "-u" || arg.startsWith("--update-snapshots"))) {
  throw new Error("Gallery baseline updates require separate reference approval");
}
export default defineConfig<{ themeId: ThemeId }>({
  testDir: root, testMatch: check ? `${check}.spec.ts` : "*.spec.ts", forbidOnly: !!process.env.CI,
  workers: 1, fullyParallel: false,
  retries: 0, timeout: 30_000, updateSnapshots: "none",
  outputDir: `${root}/.runtime/results`,
  snapshotPathTemplate: `${root}/approved/{projectName}/{arg}{ext}`,
  reporter: [["list"], ["json", { outputFile: `${root}/.runtime/report.json` }]],
  use: {
    baseURL, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, reducedMotion: "reduce",
    trace: check ? "retain-on-failure" : "off", screenshot: check ? "only-on-failure" : "off",
  },
  projects: engines.flatMap((browserName) => looks.map(({ id }) => ({
    name: `${browserName}-${id}`, use: { browserName, themeId: id },
  }))),
  webServer: check ? {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    command: `node node_modules/vite/bin/vite.js preview --config gallery/vite.config.mts --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL, reuseExistingServer: false,
  } : [],
});
