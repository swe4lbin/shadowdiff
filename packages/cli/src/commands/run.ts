import {
  loadConfig,
  runGroup,
  RunStore,
  dataDir,
} from "@shadowdiff/core";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { runDoctor } from "./doctor.js";
import type { EndpointRunResult, OrchestratorOptions } from "@shadowdiff/core";

const USAGE =
  "Usage: shadowdiff run --group <id> --env <envA,envB> [--sequential] [--endpoint-timeout <ms>] [--no-preflight] [--allow-superset] [--seed-group <id>] [--cwd <dir>]\n" +
  "\n" +
  "  --sequential  Run the two envs one after another instead of in parallel.\n" +
  "                Halves concurrent backend connection demand — avoids SQL pool\n" +
  "                exhaustion / timeouts on write-heavy groups. Slower but robust.\n" +
  "  --endpoint-timeout <ms>  Abort any single request that exceeds <ms> and record\n" +
  "                it as an error, instead of letting one hung endpoint block the\n" +
  "                whole group. The remaining endpoints still run.\n" +
  "  --no-preflight  Skip the stack health check (auth/read/write) that runs before\n" +
  "                the sweep. Use inside a multi-group loop after the first check.\n" +
  "  --allow-superset  Globally allow the new API to ADD fields the old one didn't\n" +
  "                return without failing parity (treats a superset as a pass).\n" +
  "                Overridden per-group / per-endpoint by their own allowSuperset.\n" +
  "                Only permits additions — dropped or changed fields still fail.\n";

export async function runCommand(args: string[]): Promise<void> {
  let group: string | undefined;
  let envRaw: string | undefined;
  let seedGroup: string | undefined;
  let cwd = process.cwd();
  let sequential = false;
  let perEndpointTimeoutMs: number | undefined;
  let preflight = true;
  let allowSuperset = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === "--group" || arg === "-g") && i + 1 < args.length) {
      group = args[++i];
    } else if ((arg === "--env" || arg === "-e") && i + 1 < args.length) {
      envRaw = args[++i];
    } else if (arg === "--seed-group" && i + 1 < args.length) {
      seedGroup = args[++i];
    } else if (arg === "--cwd" && i + 1 < args.length) {
      cwd = args[++i] as string;
    } else if (arg === "--sequential") {
      sequential = true;
    } else if (arg === "--endpoint-timeout" && i + 1 < args.length) {
      const parsed = parseInt(args[++i] as string, 10);
      if (!Number.isNaN(parsed) && parsed > 0) perEndpointTimeoutMs = parsed;
    } else if (arg === "--no-preflight") {
      preflight = false;
    } else if (arg === "--allow-superset") {
      allowSuperset = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
  }

  const missing: string[] = [];
  if (group === undefined) missing.push("--group");
  if (envRaw === undefined) missing.push("--env");
  if (missing.length > 0) {
    process.stderr.write(`error: missing required flag(s): ${missing.join(", ")}\n\n${USAGE}`);
    process.exit(1);
  }

  const envNames = (envRaw as string).split(",").map((e) => e.trim());
  if (envNames.length !== 2) {
    process.stderr.write(`error: --env requires exactly two comma-separated environment names\n\n${USAGE}`);
    process.exit(1);
  }

  const [envAName, envBName] = envNames as [string, string];

  let config;
  try {
    config = await loadConfig(cwd);
  } catch (err) {
    process.stderr.write(`error loading config: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  const endpointGroup = config.groups.get(group as string);
  if (!endpointGroup) {
    const available = [...config.groups.keys()].join(", ");
    process.stderr.write(`error: group "${group}" not found. Available: ${available || "(none)"}\n`);
    process.exit(1);
  }

  const envA = config.environments.get(envAName);
  const envB = config.environments.get(envBName);
  const missingEnvs: string[] = [];
  if (!envA) missingEnvs.push(envAName);
  if (!envB) missingEnvs.push(envBName);
  if (missingEnvs.length > 0) {
    const available = [...config.environments.keys()].join(", ");
    process.stderr.write(`error: environment(s) not found: ${missingEnvs.join(", ")}. Available: ${available || "(none)"}\n`);
    process.exit(1);
  }

  // Preflight: verify the stack is healthy (auth/read/write) before spending a
  // sweep. Catches a wedged/stale API whose write path hangs — see `doctor`.
  if (preflight) {
    try {
      const report = await runDoctor({ cwd, envNames, writeTimeoutMs: 8000 });
      if (!report.healthy) {
        process.stderr.write("\n✗ preflight failed — the stack is not healthy:\n");
        for (const h of report.envs) {
          for (const n of h.notes) process.stderr.write(`  [${h.env}] ${n}\n`);
        }
        process.stderr.write(
          "\nFix the above, or re-run with --no-preflight to skip this check.\n",
        );
        process.exit(1);
      }
    } catch (err) {
      process.stderr.write(
        `\n! preflight check could not complete (${err instanceof Error ? err.message : String(err)}); ` +
          `continuing without it. Use --no-preflight to silence this.\n`,
      );
    }
  }

  const runId = randomUUID();
  const stateDir = dataDir(cwd);
  const dbPath = join(stateDir, "runs.sqlite");
  await Bun.write(join(stateDir, ".gitkeep"), "").catch(() => {});
  const store = new RunStore(dbPath);

  // Run seed group first to populate cross-group runtime dependencies
  let seedRuntimeA: Record<string, unknown> = {};
  let seedRuntimeB: Record<string, unknown> = {};
  if (seedGroup !== undefined) {
    const seedEndpointGroup = config.groups.get(seedGroup);
    if (!seedEndpointGroup) {
      process.stderr.write(`error: seed-group "${seedGroup}" not found\n`);
      store.close();
      process.exit(1);
    }
    process.stdout.write(`seeding runtime from group: ${seedGroup}...\n`);
    const seedRunId = randomUUID();
    store.createRun(seedRunId, seedGroup, [envAName, envBName]);
    const seedResult = await runGroup(seedRunId, seedEndpointGroup, envA!, envB!);
    seedRuntimeA = seedResult.capturedRuntimeA;
    seedRuntimeB = seedResult.capturedRuntimeB;
    store.completeRun(seedRunId, "completed");
    process.stdout.write(`  seeded ${Object.keys(seedRuntimeA).length} runtime values\n\n`);
  }

  store.createRun(runId, group as string, [envAName, envBName]);
  process.stdout.write(`run ${runId}\ngroup: ${group}  envs: ${envAName} ↔ ${envBName}\n\n`);

  const orchestratorOpts: OrchestratorOptions = {
    seedRuntimeA,
    seedRuntimeB,
    sequential,
    onEndpointComplete: (r: EndpointRunResult) => {
      const icon = r.status === "pass" ? "✓" : r.status === "fail" ? "✗" : "!";
      const diffs = r.diffResult.differences.length;
      const detail = r.status === "fail" ? ` (${diffs} difference${diffs === 1 ? "" : "s"})` : "";
      process.stdout.write(`  ${icon} ${r.endpointId}${detail}  ${r.durationMs}ms\n`);
    },
  };
  if (perEndpointTimeoutMs !== undefined) orchestratorOpts.perEndpointTimeoutMs = perEndpointTimeoutMs;
  if (allowSuperset) orchestratorOpts.defaultAllowSuperset = true;

  const result = await runGroup(runId, endpointGroup, envA!, envB!, orchestratorOpts);

  // Persist initial results
  for (const r of result.results) {
    store.insertEndpointResult({
      id: randomUUID(),
      runId,
      endpointId: r.endpointId,
      status: r.status,
      diffResult: r.diffResult,
      requestA: r.requestA,
      requestB: r.requestB,
      durationMs: r.durationMs,
      createdAt: Date.now(),
    });
  }

  const passCount = result.results.filter((r) => r.status === "pass").length;
  const needsHuman = result.results.filter((r) => r.status === "needs-human");
  // needs-human endpoints (e.g. fileUpload) are not compared automatically — keep
  // them out of the failure list but surface them explicitly so they don't vanish.
  const failures = result.results.filter((r) => r.status !== "pass" && r.status !== "needs-human");

  process.stdout.write(
    `\n${passCount} passed  ${failures.length} failed/error  ${needsHuman.length} needs-human  (${result.totalDurationMs}ms)\n`,
  );

  if (needsHuman.length > 0) {
    process.stdout.write("\nNeeds human review (not auto-tested):\n");
    for (const r of needsHuman) {
      process.stdout.write(`  ! ${r.endpointId}: ${r.reason ?? "requires manual verification"}\n`);
    }
  }

  if (failures.length > 0) {
    process.stdout.write("\nFailing endpoints:\n");
    for (const r of failures) {
      process.stdout.write(`  ${r.endpointId}:\n`);
      for (const d of r.diffResult.differences.slice(0, 5)) {
        process.stdout.write(`    [${d.kind}] ${d.path}${d.expected ? ` expected: ${d.expected}` : ""}${d.actual ? ` actual: ${d.actual}` : ""}\n`);
      }
      if (r.diffResult.differences.length > 5) {
        process.stdout.write(`    ... and ${r.diffResult.differences.length - 5} more\n`);
      }
    }
    store.completeRun(runId, "failed");
    store.close();
    process.exit(1);
  }

  if (needsHuman.length > 0) {
    // No automated failures, but some endpoints need manual verification.
    // Don't silently report success — flag them with a non-zero exit.
    store.completeRun(runId, "failed");
    store.close();
    process.exit(1);
  }

  store.completeRun(runId, "completed");
  store.close();
}
