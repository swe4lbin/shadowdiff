import { loadMigrationConfig, loadConfig, RunStore, dataDir } from "@shadowdiff/core";
import type { EndpointStatus } from "@shadowdiff/core";
import { existsSync } from "node:fs";
import { join } from "node:path";

const USAGE =
  "Usage: shadowdiff status [--cwd <dir>]\n" +
  "\n" +
  "Prints per-group parity progress from the run store (.shadowdiff/runs.sqlite).\n" +
  "For each group, every endpoint counts with its most recent result across that\n" +
  "group's runs (so a `rerun` of the failing endpoints updates their status).\n" +
  "Groups and the project name come from migration.json if present, else shadowdiff.json.\n";

type GroupProgress = {
  groupId: string;
  /** True when the group's newest run is still in progress. */
  running: boolean;
  passing: number;
  total: number;
};

/** Project name + ordered group ids: migration.json if present, else shadowdiff.json. */
async function loadProjectGroups(cwd: string): Promise<{ name: string; groups: string[] }> {
  if (existsSync(join(cwd, "migration.json"))) {
    const cfg = await loadMigrationConfig(cwd);
    return { name: cfg.name, groups: cfg.groups };
  }
  const cfg = await loadConfig(cwd);
  return { name: cfg.project.name, groups: cfg.project.groups };
}

/**
 * Latest result per endpoint for each group, across all of the group's runs
 * (newest run first). Runs without results (e.g. a seed-group run) are ignored.
 */
function collectProgress(dbPath: string, groupIds: string[]): Map<string, GroupProgress> {
  const progress = new Map<string, GroupProgress>();
  if (!existsSync(dbPath)) return progress;

  const store = new RunStore(dbPath);
  try {
    const wanted = new Set(groupIds);
    const runs = store
      .listRuns(Number.MAX_SAFE_INTEGER)
      .filter((r) => wanted.has(r.groupId))
      .sort((a, b) => b.createdAt - a.createdAt);

    const latest = new Map<string, Map<string, EndpointStatus>>();
    const newestRunStatus = new Map<string, string>();
    for (const run of runs) {
      if (!newestRunStatus.has(run.groupId)) newestRunStatus.set(run.groupId, run.status);
      let byEndpoint = latest.get(run.groupId);
      if (!byEndpoint) {
        byEndpoint = new Map();
        latest.set(run.groupId, byEndpoint);
      }
      for (const r of store.getEndpointResults(run.id)) {
        if (!byEndpoint.has(r.endpointId)) byEndpoint.set(r.endpointId, r.status);
      }
    }

    for (const [groupId, byEndpoint] of latest) {
      if (byEndpoint.size === 0) continue;
      const statuses = [...byEndpoint.values()];
      progress.set(groupId, {
        groupId,
        running: newestRunStatus.get(groupId) === "running",
        passing: statuses.filter((s) => s === "pass").length,
        total: statuses.length,
      });
    }
  } finally {
    store.close();
  }
  return progress;
}

export async function statusCommand(args: string[]): Promise<void> {
  let cwd = process.cwd();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--cwd" && i + 1 < args.length) {
      cwd = args[++i] as string;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
  }

  let project: { name: string; groups: string[] };
  try {
    project = await loadProjectGroups(cwd);
  } catch (err) {
    process.stderr.write(
      `error loading config: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  let progress: Map<string, GroupProgress>;
  try {
    progress = collectProgress(join(dataDir(cwd), "runs.sqlite"), project.groups);
  } catch {
    progress = new Map();
  }

  // Point the hint at the first group that has not reached full parity yet.
  const nextGroup =
    project.groups.find((g) => {
      const p = progress.get(g);
      return !p || p.passing < p.total;
    }) ?? project.groups[0] ?? "<id>";
  const runHint = `Run: shadowdiff run --group ${nextGroup} --env <envA,envB>\n`;

  if (progress.size === 0) {
    process.stdout.write(`No runs found for ${project.name}. ${runHint}`);
    return;
  }

  process.stdout.write(`Project: ${project.name}\n\n`);

  let totalPassing = 0;
  let totalEndpoints = 0;
  let anyNotPass = false;

  for (const groupId of project.groups) {
    const label = groupId.padEnd(16);
    const p = progress.get(groupId);
    if (!p) {
      process.stdout.write(`  · ${label} not started\n`);
      anyNotPass = true;
      continue;
    }

    const allPass = p.passing === p.total;
    const icon = p.running ? "·" : allPass ? "✓" : "✗";
    process.stdout.write(
      `  ${icon} ${label} ${p.passing}/${p.total} endpoints passing${p.running ? " (run in progress)" : ""}\n`,
    );

    totalPassing += p.passing;
    totalEndpoints += p.total;
    if (!allPass) anyNotPass = true;
  }

  const pct = totalEndpoints > 0 ? Math.round((totalPassing / totalEndpoints) * 100) : 0;

  process.stdout.write(
    `\nOverall: ${totalPassing}/${totalEndpoints} endpoints passing (${pct}%)\n`,
  );

  if (anyNotPass) {
    process.stdout.write(`\n${runHint}`);
  }
}
