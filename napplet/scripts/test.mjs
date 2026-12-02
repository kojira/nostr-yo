// Bundle napplet unit tests with esbuild (same version as the Web variant) and run node:test.
import { build } from "esbuild";
import { readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
rmSync("dist-test", { recursive: true, force: true });
const entries = readdirSync("test").filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`);
await build({ entryPoints: entries, outdir: "dist-test", bundle: true, format: "esm", platform: "node", target: "es2022", external: ["node:*"], outExtension: { ".js": ".mjs" }, logLevel: "warning" });
const files = readdirSync("dist-test").map((f) => `dist-test/${f}`);
const r = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
