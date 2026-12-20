import {
  loadConfig,
  runGroup,
  RunStore,
  dataDir,
} from "@shadowdiff/core";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const USAGE =
  "Usage: shadowdiff rerun --run-id <id> [--endpoints <id1,id2>] [--cwd <dir>]\n";

export async function rerunCommand(args: string[]): Promise<void> {
  let runId: string | undefined;
  let endpointsRaw: string | undefined;
  let cwd = process.cwd();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--run-id" && i + 1 < args.length) {
      runId = args[++i];
    } else if ((arg === "--endpoints" || arg === "-e") && i + 1 < args.length) {
      endpointsRaw = args[++i];
    } else if (arg === "--cwd" && i + 1 < args.length) {
      cwd = args[++i] as string;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
  }

  if (runId === undefined) {
    process.stderr.write(`error: --run-id is required\n\n${USAGE}`);
    process.exit(1);
  }

  const dbPath = join(dataDir(cwd), "runs.sqlite");
  const store = new RunStore(dbPath);

  const run = store.getRun(runId);
  if (!run) {
    process.stderr.write(`error: run "${runId}" not found in ${dbPath}\n`);
    store.close();
    process.exit(1);
  }

  const prevResults = store.getEndpointResults(runId);
  const filterIds = endpointsRaw !== undefined
    ? new Set(endpointsRaw.split(",").map((s) => s.trim()))
    : null;

  const failures = prevResults
    .filter((r) => r.status !== "pass")
    .filter((r) => filterIds === null || filterIds.has(r.endpointId));

  if (failures.length === 0) {
    process.stdout.write("No failing endpoints to rerun.\n");
    store.close();
    return;
  }

  let config;
  try {
    config = await loadConfig(cwd);
  } catch (err) {
    process.stderr.write(`error loading config: ${err instanceof Error ? err.message : String(err)}\n`);
    store.close();
    process.exit(1);
  }

  const group = config.groups.get(run.groupId);
  if (!group) {
    process.stderr.write(`error: group "${run.groupId}" not found\n`);
    store.close();
    process.exit(1);
  }

  const [envAName, envBName] = run.environmentNames as [string, string];
  const envA = config.environments.get(envAName);
  const envB = config.environments.get(envBName);
  if (!envA || !envB) {
    process.stderr.write(`error: environments not found: ${envAName}, ${envBName}\n`);
    store.close();
    process.exit(1);
  }

  const newRunId = randomUUID();
  store.createRun(newRunId, run.groupId, [envAName, envBName]);

  process.stdout.write(`rerun ${newRunId}\ngroup: ${run.groupId}  envs: ${envAName} ↔ ${envBName}\n`);
  process.stdout.write(`rerunning ${failures.length} failing endpoint(s)\n\n`);

  const failingIds = new Set(failures.map((r) => r.endpointId));
  const subGroup = { ...group, endpoints: group.endpoints.filter((e) => failingIds.has(e.id)) };
  const result = await runGroup(newRunId, subGroup, envA, envB, {
    onEndpointComplete: (r) => {
      const icon = r.status === "pass" ? "✓" : "✗";
      process.stdout.write(`  ${icon} ${r.endpointId}  ${r.durationMs}ms\n`);
    },
  });

  for (const r of result.results) {
    store.insertEndpointResult({
      id: randomUUID(),
      runId: newRunId,
      endpointId: r.endpointId,
      status: r.status,
      diffResult: r.diffResult,
      requestA: r.requestA,
      requestB: r.requestB,
      durationMs: r.durationMs,
      createdAt: Date.now(),
    });
  }

  store.completeRun(newRunId, result.failCount > 0 || result.errorCount > 0 ? "failed" : "completed");
  process.stdout.write(`\n${result.passCount} passed  ${result.failCount + result.errorCount} failed  (${result.totalDurationMs}ms)\n`);
  store.close();
  if (result.failCount > 0 || result.errorCount > 0) process.exit(1);
}
