import { createServer } from "@shadowdiff/dashboard";
import { loadMigrationConfig, loadConfig } from "@shadowdiff/core";
import { spawn } from "node:child_process";

const USAGE = `Usage: shadowdiff dashboard [--cwd <dir>] [--port <n>] [--read-only] [--no-open]

Boots the local results dashboard: a control panel over the run store.
Reads .shadowdiff/runs.sqlite, lets you triage diffs (accept / suppress),
and trigger runs. Local-first, single-user, no auth.
`;

function openBrowser(url: string): void {
  const platform = process.platform;
  const cmd = platform === "win32" ? "cmd" : platform === "darwin" ? "open" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
  } catch {
    /* ignore — user can open manually */
  }
}

export async function dashboardCommand(args: string[]): Promise<void> {
  let cwd = process.cwd();
  let port = 4317;
  let readOnly = false;
  let noOpen = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--cwd" && i + 1 < args.length) cwd = args[++i] as string;
    else if (arg === "--port" && i + 1 < args.length) port = parseInt(args[++i] as string, 10);
    else if (arg === "--read-only") readOnly = true;
    else if (arg === "--no-open") noOpen = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
  }

  // Resolve the migration name used to key the rules store. Prefer migration.json,
  // then fall back to the project name in shadowdiff.json, then a literal default.
  // (Imported projects often have no migration.json but DO have shadowdiff.json.)
  let migrationName = "migration";
  try {
    const cfg = await loadMigrationConfig(cwd);
    migrationName = cfg.name;
  } catch {
    try {
      const proj = await loadConfig(cwd);
      migrationName = proj.project.name;
    } catch {
      // neither config present — keep the default
    }
  }

  let handle;
  try {
    handle = createServer({
      projectRoot: cwd,
      migrationName,
      port,
      allowRuns: !readOnly,
    });
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  process.stdout.write(
    `ShadowDiff dashboard running at ${handle.url}\n` +
      `  migration: ${migrationName}\n` +
      `  project:   ${cwd}\n` +
      `  mode:      ${readOnly ? "read-only" : "control (runs enabled)"}\n` +
      `Press Ctrl+C to stop.\n`,
  );

  if (!noOpen) openBrowser(handle.url);

  const shutdown = (): void => {
    handle.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // keep alive
  await new Promise<void>(() => {});
}
