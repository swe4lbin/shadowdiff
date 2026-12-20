// Bun-side launcher for the ShadowDiff desktop shell.
//
// Spawned by the Electron main process (main.js) as `bun run launcher.ts`.
// It boots the dashboard server in-process (Bun.serve + bun:sqlite live here,
// where they are supported) and prints its URL on a single line that main.js
// parses:  SHADOWDIFF_URL=http://localhost:<port>
//
// Config comes entirely from env vars set by main.js so this file stays
// dependency-free and needs no argument parsing.

import { join } from "node:path";

const dashboardRoot = process.env.SHADOWDIFF_DASHBOARD_ROOT;
const projectRoot = process.env.SHADOWDIFF_PROJECT;
const migrationName = process.env.SHADOWDIFF_MIGRATION ?? "";
const port = Number(process.env.SHADOWDIFF_PORT ?? "0");

if (!dashboardRoot) {
  console.error("SHADOWDIFF_DASHBOARD_ROOT is required");
  process.exit(1);
}
if (!projectRoot) {
  console.error("SHADOWDIFF_PROJECT is required");
  process.exit(1);
}

// Import createServer from the dashboard package by absolute path so this
// works both in dev (packages/dashboard/src) and packaged (resources/packages).
const serverModule = join(dashboardRoot, "src", "server.ts");
const { createServer } = (await import(serverModule)) as {
  createServer: (opts: {
    projectRoot: string;
    migrationName: string;
    port?: number;
    allowRuns?: boolean;
  }) => { url: string };
};

const { url } = createServer({
  projectRoot,
  migrationName,
  port,
  // desktop is the user's own machine — allow run/edit endpoints
  allowRuns: true,
});

// The one line main.js waits for. Keep the format exact.
console.log(`SHADOWDIFF_URL=${url}`);
