import { ESLint } from "eslint";
import { performance } from "node:perf_hooks";

const arm = process.argv[2];
if (arm !== "full" && arm !== "boundary") throw new Error("Expected full or boundary");
const probe = "src/devices/BoundaryProbe.ts";
const input = 'import type { ChannelView, Edit } from "../api/project"; export type Probe = [ChannelView, Edit];';
const options = { cwd: process.cwd(), stats: true };
if (arm === "boundary") options.ruleFilter = ({ ruleId }) => ruleId === "device-boundary/guarded-edits";
const eslint = new ESLint(options);

const [warm] = await eslint.lintText("export {};", { filePath: probe });
if (warm.messages.length > 0) throw new Error(JSON.stringify(warm.messages));
const start = performance.now();
const [types] = await eslint.lintText(input, { filePath: probe });
const middle = performance.now();
const [hook] = await eslint.lintFiles(["src/devices/useDeviceParams.ts"]);
const end = performance.now();
if (types.errorCount || hook.messages.length) throw new Error(JSON.stringify([types.messages, hook.messages]));
const stats = hook.stats.times.passes[0];
console.log(JSON.stringify({
  arm,
  typeOnlyMs: middle - start,
  hookMs: end - middle,
  hookParseMs: stats.parse.total,
  staticComponentsMs: stats.rules?.["react-hooks/static-components"]?.total ?? null,
  boundaryRuleMs: stats.rules?.["device-boundary/guarded-edits"]?.total ?? null,
}));
