import { describe, test, expect, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore } from "@shadowdiff/core";

const ENTRY = join(import.meta.dir, "index.ts");
function cli(...args: string[]): { code: number; out: string } {
  const p = Bun.spawnSync([process.execPath, "run", ENTRY, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? -1, out: p.stdout.toString() + p.stderr.toString() };
}

const dir = mkdtempSync(join(tmpdir(), "shadowdiff-cli-"));
afterAll(() => {
  // Best effort: on Windows the sqlite file can still be locked briefly.
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
});

describe("status", () => {
  test("reads a legacy migration.json and per-group progress from the run store", () => {
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        name: "legacy-mig",
        groups: ["a", "b"],
        target: "all-pass",
        maxFixAttemptsPerEndpoint: 3,
        fixAdapter: "some-shell-command",
        codebasePath: "../new",
        language: "dotnet",
      }),
    );
    mkdirSync(join(dir, ".shadowdiff"));
    const store = new RunStore(join(dir, ".shadowdiff", "runs.sqlite"));
    store.createRun("r1", "a", ["old", "new"]);
    store.insertEndpointResult({ id: "x1", runId: "r1", endpointId: "e1", status: "pass", durationMs: 1, createdAt: 1 });
    store.insertEndpointResult({ id: "x2", runId: "r1", endpointId: "e2", status: "fail", durationMs: 1, createdAt: 1 });
    store.completeRun("r1", "failed");
    store.close();

    const { code, out } = cli("status", "--cwd", dir);
    expect(code).toBe(0);
    expect(out).toContain("legacy-mig");
    expect(out).toMatch(/a\s+1\/2 endpoints passing/);
    expect(out).toMatch(/b\s+not started/);
  });
});

describe("legacy project files (pre-rename)", () => {
  test("status reads parityloop.json and .parityloop/runs.sqlite when the new names are absent", () => {
    const legacy = mkdtempSync(join(tmpdir(), "shadowdiff-cli-legacy-"));
    try {
      writeFileSync(
        join(legacy, "parityloop.json"),
        JSON.stringify({
          name: "legacy-project",
          groups: ["g"],
          environments: [{ name: "old", baseUrl: "http://localhost:1", auth: { type: "apikey", header: "k", value: "v" } }],
        }),
      );
      mkdirSync(join(legacy, "groups"));
      writeFileSync(
        join(legacy, "groups", "g.json"),
        JSON.stringify({ id: "g", name: "G", endpoints: [{ id: "e1", name: "e1", method: "GET", path: "/x" }] }),
      );
      mkdirSync(join(legacy, ".parityloop"));
      const store = new RunStore(join(legacy, ".parityloop", "runs.sqlite"));
      store.createRun("r1", "g", ["old", "new"]);
      store.insertEndpointResult({ id: "x1", runId: "r1", endpointId: "e1", status: "pass", durationMs: 1, createdAt: 1 });
      store.completeRun("r1", "completed");
      store.close();

      const { code, out } = cli("status", "--cwd", legacy);
      expect(code).toBe(0);
      expect(out).toContain("legacy-project");
      expect(out).toMatch(/g\s+1\/1 endpoints passing/);
    } finally {
      try {
        rmSync(legacy, { recursive: true, force: true });
      } catch {}
    }
  });
});

describe("usage", () => {
  test("help names the shadowdiff command", () => {
    const { out } = cli("--help");
    expect(out).toContain("Usage: shadowdiff <command>");
  });
});

describe("removed AI commands", () => {
  test.each(["migrate", "analyze", "edge"])("%s is not a command", (cmd) => {
    const { code, out } = cli(cmd);
    expect(code).toBe(1);
    expect(out).toContain("Usage");
  });

  test("usage lists no AI commands or flags", () => {
    const { out } = cli("--help");
    expect(out).not.toMatch(/\b(migrate|analyze|edge)\b|--fix|--no-ai/);
  });
});
