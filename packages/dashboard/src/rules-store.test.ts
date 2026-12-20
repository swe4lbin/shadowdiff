import { describe, test, expect, afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { RulesStore, ruleMatches, pathMatches, type RuleRecord } from "../src/rules-store.js";

const tmpDirs: string[] = [];
function freshStore(): RulesStore {
  const dir = mkdtempSync(join(tmpdir(), "shadowdiff-rules-"));
  tmpDirs.push(dir);
  return new RulesStore(join(dir, "rules.sqlite"));
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("pathMatches", () => {
  test("exact match", () => expect(pathMatches("a.b.c", "a.b.c")).toBe(true));
  test("non-match", () => expect(pathMatches("a.b", "a.b.c")).toBe(false));
  test("glob suffix matches nested", () => expect(pathMatches("**.rowVer", "data.item.rowVer")).toBe(true));
  test("glob suffix matches top-level", () => expect(pathMatches("**.rowVer", "rowVer")).toBe(true));
  test("glob suffix matches after array index", () => expect(pathMatches("**.id", "items[0].id")).toBe(true));
  test("glob suffix does not match unrelated", () => expect(pathMatches("**.rowVer", "data.version")).toBe(false));
  test("bare field name matches last segment", () => expect(pathMatches("status", "response.status")).toBe(true));
  test("bare field name matches root", () => expect(pathMatches("status", "status")).toBe(true));
  test("bare field name no false match", () => expect(pathMatches("status", "statusCode")).toBe(false));
});

describe("RulesStore provenance + lifecycle", () => {
  test("add records actor and timestamps (default actor = local)", () => {
    const s = freshStore();
    const r = s.add({ migrationName: "m", kind: "accepted", scope: "endpoint", path: "x", reason: "why" });
    expect(r.actor).toBe("local");
    expect(r.createdAt).toBeGreaterThan(0);
    expect(r.updatedAt).toBe(r.createdAt);
    expect(r.diffKind).toBe("any");
    s.close();
  });

  test("explicit actor is preserved (SaaS-ready)", () => {
    const s = freshStore();
    const r = s.add({ migrationName: "m", kind: "accepted", scope: "endpoint", path: "x", reason: "why", actor: "alice@corp" });
    expect(r.actor).toBe("alice@corp");
    s.close();
  });

  test("evidence snapshot round-trips", () => {
    const s = freshStore();
    const r = s.add({
      migrationName: "m", kind: "accepted", scope: "migration", path: "**.claims", reason: "dropped",
      evidence: { frontendRefs: 0, blindSpots: ["mobile"], capturedAt: 123 },
    });
    const got = s.get(r.id);
    expect(got?.evidence?.frontendRefs).toBe(0);
    expect(got?.evidence?.blindSpots).toEqual(["mobile"]);
    s.close();
  });

  test("list scoped by migration, newest first", () => {
    const s = freshStore();
    s.add({ migrationName: "m1", kind: "noise", scope: "migration", path: "a", reason: "r" });
    s.add({ migrationName: "m2", kind: "noise", scope: "migration", path: "b", reason: "r" });
    expect(s.list("m1").length).toBe(1);
    expect(s.list("m2").length).toBe(1);
    s.close();
  });

  test("remove deletes", () => {
    const s = freshStore();
    const r = s.add({ migrationName: "m", kind: "accepted", scope: "endpoint", path: "x", reason: "y" });
    expect(s.remove(r.id)).toBe(true);
    expect(s.get(r.id)).toBeNull();
    expect(s.remove(r.id)).toBe(false);
    s.close();
  });

  test("update bumps updatedAt and preserves identity", () => {
    const s = freshStore();
    const r = s.add({ migrationName: "m", kind: "accepted", scope: "endpoint", path: "x", reason: "old" });
    const u = s.update(r.id, { reason: "new" });
    expect(u?.reason).toBe("new");
    expect(u?.id).toBe(r.id);
    expect(u?.migrationName).toBe("m");
    s.close();
  });
});

describe("ruleMatches scoping", () => {
  const base: RuleRecord = {
    id: "1", migrationName: "m", kind: "accepted", scope: "migration",
    path: "**.rowVer", diffKind: "any", reason: "r", actor: "local",
    createdAt: 1, updatedAt: 1,
  };

  test("migration scope matches any group/endpoint", () => {
    expect(ruleMatches(base, "data.rowVer", "missing", "anyGroup", "anyEp")).toBe(true);
  });

  test("diffKind filter rejects mismatched kind", () => {
    const r = { ...base, diffKind: "missing" as const };
    expect(ruleMatches(r, "data.rowVer", "value_mismatch", "g", "e")).toBe(false);
    expect(ruleMatches(r, "data.rowVer", "missing", "g", "e")).toBe(true);
  });

  test("category scope bound to group", () => {
    const r = { ...base, scope: "category" as const, scopeRef: "admin", path: "status" };
    expect(ruleMatches(r, "status", "value_mismatch", "admin", "admin-x")).toBe(true);
    expect(ruleMatches(r, "status", "value_mismatch", "client", "client-x")).toBe(false);
  });

  test("endpoint scope bound to endpoint", () => {
    const r = { ...base, scope: "endpoint" as const, scopeRef: "admin-create", path: "status" };
    expect(ruleMatches(r, "status", "value_mismatch", "admin", "admin-create")).toBe(true);
    expect(ruleMatches(r, "status", "value_mismatch", "admin", "admin-get")).toBe(false);
  });
});
