import { loadConfig, executeAuth, runEndpoint } from "@shadowdiff/core";
import type { Endpoint, Environment, EndpointGroup, Session } from "@shadowdiff/core";

const USAGE =
  "Usage: shadowdiff doctor [--env <envA,envB>] [--cwd <dir>] [--write-timeout <ms>] [--json]\n" +
  "\n" +
  "  Preflight health check for the parity stack. Verifies each environment can\n" +
  "  authenticate, serve a read, and complete a WRITE within a short timeout.\n" +
  "  A hung write (e.g. a stale legacy API whose message bus wedged) is the\n" +
  "  failure this catches — it reports the likely fix instead of letting a sweep\n" +
  "  silently waste time.\n" +
  "\n" +
  "  --env <a,b>        Environments to check (default: all in shadowdiff.json).\n" +
  "  --write-timeout    Per-probe timeout in ms (default: 8000).\n" +
  "  --json             Emit machine-readable JSON instead of the table.\n";

export type EnvHealth = {
  env: string;
  baseUrl: string;
  auth: "ok" | "fail" | "skipped";
  read: "ok" | "fail" | "skipped";
  write: "ok" | "fail" | "slow" | "hang" | "none" | "skipped";
  writeMs?: number;
  notes: string[];
};

export type DoctorReport = {
  healthy: boolean;
  envs: EnvHealth[];
};

/** Pick the cheapest read endpoint across all groups for an env liveness probe:
 *  a GET with no path/query params and no dependsOn. */
function pickReadProbe(groups: Map<string, EndpointGroup>): { group: EndpointGroup; endpoint: Endpoint } | undefined {
  for (const group of groups.values()) {
    for (const e of group.endpoints) {
      if (
        e.method === "GET" &&
        !e.dependsOn?.length &&
        !e.pathParameters &&
        !e.queryParameters &&
        !e.path.includes("{")
      ) {
        return { group, endpoint: e };
      }
    }
  }
  return undefined;
}

/** Pick a self-contained write endpoint (POST/PUT with a body, no unresolved
 *  dependsOn and no path templating) to probe the mutation path. */
function pickWriteProbe(groups: Map<string, EndpointGroup>): { group: EndpointGroup; endpoint: Endpoint } | undefined {
  for (const group of groups.values()) {
    for (const e of group.endpoints) {
      const isWrite = e.method === "POST" || e.method === "PUT" || e.method === "PATCH";
      const hasBody = e.body !== undefined || e.bodyRaw !== undefined;
      if (isWrite && hasBody && !e.dependsOn?.length && !e.path.includes("{")) {
        return { group, endpoint: e };
      }
    }
  }
  return undefined;
}

async function checkEnv(
  env: Environment,
  groups: Map<string, EndpointGroup>,
  writeTimeoutMs: number,
): Promise<EnvHealth> {
  const health: EnvHealth = {
    env: env.name,
    baseUrl: env.baseUrl,
    auth: "skipped",
    read: "skipped",
    write: "skipped",
    notes: [],
  };

  // 1. Auth
  let session: Session;
  try {
    session = await executeAuth(env);
    health.auth = "ok";
  } catch (err) {
    health.auth = "fail";
    health.notes.push(`auth failed: ${err instanceof Error ? err.message : String(err)}`);
    return health; // can't probe further without a session
  }

  // 2. Read probe
  const readProbe = pickReadProbe(groups);
  if (!readProbe) {
    health.read = "skipped";
    health.notes.push("no parameter-free GET found to probe reads");
  } else {
    const res = await runEndpoint(readProbe.endpoint, env, {}, session, readProbe.group.baseRoute, writeTimeoutMs);
    if (res.statusCode > 0 && res.statusCode < 500) {
      health.read = "ok";
    } else {
      health.read = "fail";
      health.notes.push(`read probe ${readProbe.endpoint.id} → status ${res.statusCode}${res.error ? ` (${res.error})` : ""}`);
    }
  }

  // 3. Write probe — the one that catches a wedged message bus.
  const writeProbe = pickWriteProbe(groups);
  if (!writeProbe) {
    health.write = "none";
    health.notes.push("no self-contained write endpoint found to probe");
  } else {
    const res = await runEndpoint(writeProbe.endpoint, env, {}, session, writeProbe.group.baseRoute, writeTimeoutMs);
    health.writeMs = Math.round(res.durationMs);
    if (res.error && /timed out/.test(res.error)) {
      health.write = "hang";
      health.notes.push(
        `WRITE HANG: ${writeProbe.endpoint.id} did not respond within ${writeTimeoutMs}ms. ` +
          `Likely a stale/wedged API (e.g. a long-running dev server whose message worker died). ` +
          `Fix: restart this API fresh, starting its background workers before the API itself.`,
      );
    } else if (res.statusCode === 0) {
      health.write = "fail";
      health.notes.push(`write probe ${writeProbe.endpoint.id} errored: ${res.error ?? "unknown"}`);
    } else if (res.durationMs > writeTimeoutMs * 0.6) {
      health.write = "slow";
      health.notes.push(`write probe ${writeProbe.endpoint.id} slow (${health.writeMs}ms) — possible cold start or contention`);
    } else {
      health.write = "ok";
    }
  }

  return health;
}

function statusIcon(s: string): string {
  switch (s) {
    case "ok":
      return "✓";
    case "slow":
      return "~";
    case "hang":
    case "fail":
      return "✗";
    case "none":
    case "skipped":
      return "-";
    default:
      return "?";
  }
}

export async function runDoctor(opts: {
  cwd: string;
  envNames?: string[];
  writeTimeoutMs?: number;
}): Promise<DoctorReport> {
  const writeTimeoutMs = opts.writeTimeoutMs ?? 8000;
  const config = await loadConfig(opts.cwd);

  const envs = (opts.envNames && opts.envNames.length > 0
    ? opts.envNames.map((n) => config.environments.get(n)).filter((e): e is Environment => e !== undefined)
    : [...config.environments.values()]);

  const results: EnvHealth[] = [];
  for (const env of envs) {
    results.push(await checkEnv(env, config.groups, writeTimeoutMs));
  }

  const healthy = results.every((r) => r.auth === "ok" && r.read !== "fail" && r.write !== "hang" && r.write !== "fail");
  return { healthy, envs: results };
}

export async function doctorCommand(args: string[]): Promise<void> {
  let cwd = process.cwd();
  let envNames: string[] | undefined;
  let writeTimeoutMs = 8000;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--cwd" && i + 1 < args.length) {
      cwd = args[++i] as string;
    } else if (arg === "--env" && i + 1 < args.length) {
      envNames = (args[++i] as string).split(",").map((e) => e.trim());
    } else if (arg === "--write-timeout" && i + 1 < args.length) {
      const parsed = parseInt(args[++i] as string, 10);
      if (!Number.isNaN(parsed) && parsed > 0) writeTimeoutMs = parsed;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
  }

  let report: DoctorReport;
  try {
    const doctorOpts: { cwd: string; envNames?: string[]; writeTimeoutMs?: number } = { cwd, writeTimeoutMs };
    if (envNames !== undefined) doctorOpts.envNames = envNames;
    report = await runDoctor(doctorOpts);
  } catch (err) {
    process.stderr.write(`doctor failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  if (json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    process.exit(report.healthy ? 0 : 1);
  }

  process.stdout.write("\nShadowDiff stack health\n\n");
  process.stdout.write("  ENV        AUTH  READ  WRITE   detail\n");
  process.stdout.write("  ---------  ----  ----  ------  ------\n");
  for (const h of report.envs) {
    const writeCol = h.write === "ok" && h.writeMs !== undefined ? `${statusIcon(h.write)}(${h.writeMs}ms)` : statusIcon(h.write);
    process.stdout.write(
      `  ${h.env.padEnd(9)}  ${statusIcon(h.auth).padEnd(4)}  ${statusIcon(h.read).padEnd(4)}  ${writeCol.padEnd(6)}  ${h.baseUrl}\n`,
    );
  }
  const allNotes = report.envs.flatMap((h) => h.notes.map((n) => `  [${h.env}] ${n}`));
  if (allNotes.length > 0) {
    process.stdout.write("\nNotes:\n" + allNotes.join("\n") + "\n");
  }
  process.stdout.write(`\n${report.healthy ? "✓ stack healthy — ready to run" : "✗ stack NOT healthy — fix the above before running a sweep"}\n`);
  process.exit(report.healthy ? 0 : 1);
}
