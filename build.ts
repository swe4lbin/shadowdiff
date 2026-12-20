#!/usr/bin/env bun

import { mkdir } from "node:fs/promises";

await mkdir("dist", { recursive: true });

const isWindows = process.platform === "win32";
const outName = isWindows ? "shadowdiff.exe" : "shadowdiff";

const result = await Bun.build({
  entrypoints: ["packages/cli/src/index.ts"],
  target: "bun",
  // `naming` is ignored for compiled executables (Bun names them after the
  // entry's directory), so set the output path on the compile options.
  compile: { outfile: `dist/${outName}` },
  define: {
    "process.env.NODE_ENV": '"production"',
  },
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

console.log(`Built: dist/${outName}`);
console.log("Note: requires native Bun install (not npm-installed bun wrapper)");
console.log("Install: powershell -c \"irm bun.sh/install.ps1 | iex\"");
