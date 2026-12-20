import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** The workspace CLI entry — resolved relative to this package so it works without a global install. */
const DEFAULT_CLI_ENTRY = join(__dirname, "..", "..", "cli", "src", "index.ts");

/**
 * Runner interface — boundary #4 of the "solo now, SaaS later" plan.
 *
 * Run-execution is the one thing that genuinely cannot move to the cloud: the tool
 * must reach the old/new services on the operator's machine (e.g. localhost dev servers).
 * In the solo build, `LocalCliRunner` shells the `shadowdiff` CLI locally. In SaaS,
 * a different implementation forwards the command to a lightweight runner process installed
 * on the dev box. The server only ever talks to this interface.
 */

export type RunScope =
  | { kind: "full" }
  | { kind: "group"; groupId: string }
  | { kind: "endpoint"; groupId: string; endpointId: string };

export type RunHandle = {
  id: string;
  scope: RunScope;
  status: "running" | "done" | "error";
  startedAt: number;
  finishedAt?: number;
  exitCode?: number;
  log: string[];
};

export interface Runner {
  start(scope: RunScope): RunHandle;
  get(id: string): RunHandle | undefined;
  list(): RunHandle[];
}

export class LocalCliRunner implements Runner {
  private readonly handles = new Map<string, RunHandle>();
  private readonly projectRoot: string;
  private readonly extraArgs: string[];
  private readonly cliEntry: string;

  constructor(opts: { projectRoot: string; extraArgs?: string[]; cliEntry?: string }) {
    this.projectRoot = opts.projectRoot;
    // e.g. ["--sequential", "--endpoint-timeout", "30000", "--no-preflight"]
    this.extraArgs = opts.extraArgs ?? ["--sequential", "--endpoint-timeout", "30000"];
    this.cliEntry = opts.cliEntry ?? DEFAULT_CLI_ENTRY;
  }

  start(scope: RunScope): RunHandle {
    const id = crypto.randomUUID().slice(0, 8);
    const handle: RunHandle = {
      id,
      scope,
      status: "running",
      startedAt: Date.now(),
      log: [],
    };
    this.handles.set(id, handle);

    const groups = this.resolveGroups(scope);
    void this.runGroups(handle, groups);
    return handle;
  }

  private resolveGroups(scope: RunScope): { groupId: string; endpointId?: string }[] {
    if (scope.kind === "full") return []; // full handled specially below
    if (scope.kind === "group") return [{ groupId: scope.groupId }];
    return [{ groupId: scope.groupId, endpointId: scope.endpointId }];
  }

  private async runGroups(
    handle: RunHandle,
    groups: { groupId: string; endpointId?: string }[],
  ): Promise<void> {
    try {
      if (handle.scope.kind === "full") {
        handle.log.push("Full sweep requested — iterating all groups.");
        // The CLI runs one group per invocation; the caller is expected to pass a
        // group list via config. For a full sweep we shell `run` with no --group,
        // letting the CLI/migration drive all groups if supported, else log guidance.
        await this.shellRun(handle, ["run", ...this.extraArgs]);
      } else {
        for (const g of groups) {
          const args = ["run", "--group", g.groupId, ...this.extraArgs];
          if (g.endpointId) args.push("--endpoint", g.endpointId);
          await this.shellRun(handle, args);
        }
      }
      handle.status = handle.exitCode && handle.exitCode !== 0 ? "error" : "done";
    } catch (err) {
      handle.status = "error";
      handle.log.push(`runner error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      handle.finishedAt = Date.now();
    }
  }

  private shellRun(handle: RunHandle, args: string[]): Promise<void> {
    return new Promise((resolve) => {
      handle.log.push(`$ shadowdiff ${args.join(" ")}`);
      // Invoke the workspace CLI entry directly via bun (no global install needed).
      const child = spawn("bun", [this.cliEntry, ...args], {
        cwd: this.projectRoot,
        env: process.env,
        shell: false,
      });
      child.stdout.on("data", (d: Buffer) => {
        for (const line of d.toString().split("\n")) if (line.trim()) handle.log.push(line);
      });
      child.stderr.on("data", (d: Buffer) => {
        for (const line of d.toString().split("\n")) if (line.trim()) handle.log.push(line);
      });
      child.on("close", (code) => {
        handle.exitCode = code ?? -1;
        resolve();
      });
      child.on("error", (err) => {
        handle.log.push(`spawn error: ${err.message}`);
        handle.exitCode = -1;
        resolve();
      });
    });
  }

  get(id: string): RunHandle | undefined {
    return this.handles.get(id);
  }

  list(): RunHandle[] {
    return [...this.handles.values()].sort((a, b) => b.startedAt - a.startedAt);
  }
}
