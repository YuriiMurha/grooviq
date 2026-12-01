import { arch, env, platform } from "node:process";
import { defineConfig } from "@playwright/test";
import { PORT } from "./e2e/ports";

const gpu = env.GROOVIQ_PLAYLIST_GPU === "1";
const url = `http://127.0.0.1:${PORT}`;
const buildDir = "node_modules/.cache/grooviq-playlist-timing";
const args = gpu
  ? (platform === "darwin" ? ["--use-angle=metal", "--enable-gpu-rasterization", "--ignore-gpu-blocklist"] : [])
  : ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"];

export default defineConfig({
  testDir: "bench",
  testMatch: "playlist.bench.ts",
  outputDir: "playlist-timing-results",
  workers: 1,
  forbidOnly: !!env.CI,
  retries: 0,
  timeout: 270_000,
  reporter: "list",
  metadata: { playlistTiming: true, gpu, platform, arch, args },
  use: {
    baseURL: url,
    browserName: "chromium",
    channel: gpu ? "chrome" : undefined,
    headless: !gpu,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    launchOptions: { args },
  },
  webServer: {
    command: `npm run build -- --outDir ${buildDir} && npx --no-install vite preview --outDir ${buildDir} --host 127.0.0.1 --port ${PORT} --strictPort`,
    url,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
