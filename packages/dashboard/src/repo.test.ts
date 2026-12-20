import { describe, test, expect, afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { RunStore } from "@shadowdiff/core";
import { DashboardRepo } from "../src/repo.js";

const tmpDirs: string[] = [];

/** Build a temp project root with a runs.sqlite seeded with synthetic results. */
function seedProject(): { root: string; repo: DashboardRepo } {
  const root = mkdtempSync(join(tmpdir(), "shadowdiff-repo-"));
  tmpDirs.push(root);
  const dotDir = join(root, ".shadowdiff");
  mkdirSync(dotDir, { recursive: true });
  const store = new RunStore(join(dotDir, "runs.sqlite"));

  // admin group run
  const run = store.createRun("run-admin", "admin", ["old", "new"]);
  // clean pass
  store.insertEndpointResult({
    id: "r1", runId: run.id, endpointId: "admin-settings",
    status: "pass", diffResult: { pass: true, differences: [] },
    durationMs: 100, createdAt: Date.now(),
  });
  // a real fail with a value_mismatch on status (200->201) and a missing field
  store.insertEndpointResult({
    id: "r2", runId: run.id, endpointId: "admin-create",
    status: "fail",
    diffResult: {
      pass: false,
      differences: [
        { path: "$status", kind: "value_mismatch", expected: "200", actual: "201" },
        { path: "legacyRegionCode", kind: "missing", expected: "string" },
      ],
    },
    requestA: { statusCode: 200, body: { id: 1 }, headers: {}, durationMs: 10 },
    requestB: { statusCode: 201, body: { id: 1 }, headers: {}, durationMs: 8 },
    durationMs: 200, createdAt: Date.now(),
  });
  // an error (cascade-like)
  store.insertEndpointResult({
    id: "r3", runId: run.id, endpointId: "admin-dependent",
    status: "error", durationMs: 0, createdAt: Date.now(),
  });
  store.completeRun(run.id, "completed");
  store.close();

  const repo = new DashboardRepo({ projectRoot: root, migrationName: "test-migration" });
  return { root, repo };
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("DashboardRepo three-state classification", () => {
  test("overview counts pass/fail and never invents accepted", () => {
    const { repo } = seedProject();
    const ov = repo.getOverview();
    expect(ov.pass).toBe(1);
    expect(ov.fail).toBe(1);
    expect(ov.accepted).toBe(0);
    expect(ov.groups.length).toBe(1);
    repo.close();
  });

  test("group view classifies endpoints and surfaces status codes", () => {
    const { repo } = seedProject();
    const g = repo.getGroup("admin");
    expect(g).not.toBeNull();
    expect(g!.pass).toBe(1);
    expect(g!.fail).toBe(1);
    expect(g!.error).toBe(1);
    const create = g!.endpoints.find((e) => e.endpointId === "admin-create");
    expect(create!.status).toBe("fail");
    expect(create!.openCount).toBe(2);
    expect(create!.statusA).toBe(200);
    expect(create!.statusB).toBe(201);
    // fail sorts before error
    expect(g!.endpoints[0]!.status).toBe("fail");
    repo.close();
  });

  test("endpoint detail includes request bodies", () => {
    const { repo } = seedProject();
    const ep = repo.getEndpoint("admin", "admin-create");
    expect(ep!.requestA).toBeDefined();
    expect(ep!.requestB).toBeDefined();
    expect(ep!.diffs.every((d) => d.resolution === "open")).toBe(true);
    repo.close();
  });
});

describe("DashboardRepo accept-as-rule loop", () => {
  test("accepting a diff flips it open->accepted and endpoint fail->accepted", () => {
    const { repo } = seedProject();
    // accept the status mismatch at endpoint scope
    repo.rules.add({
      migrationName: "test-migration", kind: "accepted", scope: "endpoint",
      scopeRef: "admin-create", path: "$status", diffKind: "value_mismatch", reason: "REST 201 is correct",
    });
    // accept the missing field globally
    repo.rules.add({
      migrationName: "test-migration", kind: "accepted", scope: "migration",
      path: "**.legacyRegionCode", diffKind: "missing", reason: "legacy region retired",
    });
    const ep = repo.getEndpoint("admin", "admin-create");
    expect(ep!.openCount).toBe(0);
    expect(ep!.acceptedCount).toBe(2);
    expect(ep!.status).toBe("accepted");

    const ov = repo.getOverview();
    expect(ov.fail).toBe(0);
    expect(ov.accepted).toBe(1);
    repo.close();
  });

  test("noise suppression does not count as accepted", () => {
    const { repo } = seedProject();
    repo.rules.add({
      migrationName: "test-migration", kind: "noise", scope: "migration",
      path: "$status", diffKind: "value_mismatch", reason: "ignore status",
    });
    repo.rules.add({
      migrationName: "test-migration", kind: "noise", scope: "migration",
      path: "**.legacyRegionCode", diffKind: "missing", reason: "noise",
    });
    const ep = repo.getEndpoint("admin", "admin-create");
    expect(ep!.openCount).toBe(0);
    expect(ep!.noiseCount).toBe(2);
    expect(ep!.acceptedCount).toBe(0);
    expect(ep!.status).toBe("pass"); // all-noise -> pass, not accepted
    repo.close();
  });

  test("missing run store throws a clear error", () => {
    const root = mkdtempSync(join(tmpdir(), "shadowdiff-empty-"));
    tmpDirs.push(root);
    expect(() => new DashboardRepo({ projectRoot: root, migrationName: "m" })).toThrow(/No run store/);
  });
});

describe("DashboardRepo latency + executive summary", () => {
  test("endpoint view exposes old/new latency and a delta", () => {
    const { repo } = seedProject();
    // admin-create seeded with requestA.durationMs=10, requestB.durationMs=8
    const ep = repo.getEndpoint("admin", "admin-create");
    expect(ep!.oldMs).toBe(10);
    expect(ep!.newMs).toBe(8);
    expect(ep!.latencyDeltaMs).toBe(-2); // new is 2ms faster
    repo.close();
  });

  test("executive summary rolls up parity %, regressions, and speed", () => {
    const { repo } = seedProject();
    const ex = repo.getOverview().executive;
    // 3 endpoints: 1 pass, 1 fail (2 open diffs), 1 error
    expect(ex.totalEndpoints).toBe(3);
    expect(ex.atParity).toBe(1); // only the clean pass
    expect(ex.parityPct).toBe(33); // 1/3
    expect(ex.unexplainedRegressions).toBe(2); // admin-create's 2 open diffs
    expect(ex.blocked).toBe(1); // admin-dependent errored
    // only admin-create has both latencies captured (delta -2 → faster)
    expect(ex.latencySamples).toBe(1);
    expect(ex.medianLatencyDeltaMs).toBe(-2);
    expect(ex.faster).toBe(1);
    expect(ex.slower).toBe(0);
    repo.close();
  });

  test("signing off all diffs drives parity to 100% and zero regressions", () => {
    const { repo } = seedProject();
    repo.rules.add({
      migrationName: "test-migration", kind: "improvement", scope: "endpoint",
      scopeRef: "admin-create", path: "$status", diffKind: "value_mismatch", reason: "REST 201",
    });
    repo.rules.add({
      migrationName: "test-migration", kind: "accepted", scope: "migration",
      path: "**.legacyRegionCode", diffKind: "missing", reason: "retired",
    });
    const ex = repo.getOverview().executive;
    expect(ex.unexplainedRegressions).toBe(0);
    expect(ex.signedOffImprovements).toBe(1);
    expect(ex.signedOffAccepted).toBe(1);
    // atParity now = 1 pass + 1 accepted endpoint = 2 of 3 (admin-dependent still errored)
    expect(ex.atParity).toBe(2);
    repo.close();
  });
});
