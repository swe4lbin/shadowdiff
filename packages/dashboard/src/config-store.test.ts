import { describe, test, expect, afterEach } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import {
  listGroups,
  getGroupConfig,
  saveGroupConfig,
  ConfigValidationError,
  type ConfigGroupSummary,
} from "../src/config-store.js";
import type { EndpointGroup } from "@shadowdiff/core";

const tmpDirs: string[] = [];

/** Seed a temp project root with shadowdiff.json + a couple of groups/*.json. */
function seedProject(): string {
  const root = mkdtempSync(join(tmpdir(), "shadowdiff-config-"));
  tmpDirs.push(root);
  writeFileSync(
    join(root, "shadowdiff.json"),
    JSON.stringify(
      {
        name: "tmp-migration",
        environments: [
          {
            name: "old",
            baseUrl: "http://localhost:1111",
            auth: { type: "custom", script: "console.log('{}')" },
          },
        ],
        groups: ["admin", "forms"],
      },
      null,
      2,
    ),
    "utf8",
  );
  mkdirSync(join(root, "groups"), { recursive: true });

  const admin: EndpointGroup = {
    id: "admin",
    name: "Admin flow",
    endpoints: [
      { id: "get-all", name: "GET all", method: "GET", path: "/api/admin/all", captureAs: "[0].id" },
      {
        id: "get-one",
        name: "GET one",
        method: "GET",
        // a {{runtime.x}} token that MUST survive verbatim
        path: "/api/admin/single/{{runtime.get-all}}",
        dependsOn: ["get-all"],
        captureMap: { name: "name", version: "formVersions[0].version" },
      },
      {
        id: "create",
        name: "POST create",
        method: "POST",
        path: "/api/admin/create",
        body: { formId: "{{guid}}", teamId: 2414, active: true, range: "0;100" },
        expectedStatusCode: 200,
      },
    ],
  };
  const forms: EndpointGroup = {
    id: "forms",
    name: "Forms flow",
    endpoints: [{ id: "list", name: "GET forms", method: "GET", path: "/api/forms" }],
  };
  writeFileSync(join(root, "groups", "admin.json"), JSON.stringify(admin, null, 2), "utf8");
  writeFileSync(join(root, "groups", "forms.json"), JSON.stringify(forms, null, 2), "utf8");
  return root;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("listGroups", () => {
  test("counts endpoints per group and reports none invalid", () => {
    const root = seedProject();
    const { groups, invalid } = listGroups(root);
    expect(invalid).toEqual([]);
    const byId = new Map<string, ConfigGroupSummary>(groups.map((g) => [g.id, g]));
    expect(byId.get("admin")?.endpointCount).toBe(3);
    expect(byId.get("admin")?.name).toBe("Admin flow");
    expect(byId.get("forms")?.endpointCount).toBe(1);
  });

  test("skips + reports an invalid group file without throwing", () => {
    const root = seedProject();
    // a structurally-broken group (endpoints missing)
    writeFileSync(join(root, "groups", "broken.json"), JSON.stringify({ id: "broken", name: "x" }), "utf8");
    const { groups, invalid } = listGroups(root);
    expect(groups.find((g) => g.id === "broken")).toBeUndefined();
    expect(invalid.some((i) => i.id === "broken")).toBe(true);
  });
});

describe("getGroupConfig", () => {
  test("returns endpoints verbatim including a {{runtime.x}} token", () => {
    const root = seedProject();
    const grp = getGroupConfig(root, "admin");
    expect(grp).not.toBeNull();
    const getOne = grp?.endpoints.find((e) => e.id === "get-one");
    expect(getOne?.path).toBe("/api/admin/single/{{runtime.get-all}}");
    expect(getOne?.dependsOn).toEqual(["get-all"]);
    // body token preserved as a string, never coerced
    const create = grp?.endpoints.find((e) => e.id === "create");
    expect((create?.body as { formId: string }).formId).toBe("{{guid}}");
    expect((create?.body as { teamId: number }).teamId).toBe(2414);
  });

  test("returns null for a missing group", () => {
    const root = seedProject();
    expect(getGroupConfig(root, "does-not-exist")).toBeNull();
  });
});

describe("saveGroupConfig", () => {
  test("rejects an invalid group (bad method) WITHOUT writing", () => {
    const root = seedProject();
    const before = readFileSync(join(root, "groups", "admin.json"), "utf8");
    const bad = {
      id: "admin",
      name: "Admin flow",
      endpoints: [{ id: "x", name: "x", method: "FETCH", path: "/x" }],
    };
    expect(() => saveGroupConfig(root, "admin", bad)).toThrow(ConfigValidationError);
    // file untouched
    expect(readFileSync(join(root, "groups", "admin.json"), "utf8")).toBe(before);
    // no backup dir created on a rejected save
    expect(existsSync(join(root, ".shadowdiff", "config-backups"))).toBe(false);
  });

  test("rejects a group with a missing endpoint id WITHOUT writing", () => {
    const root = seedProject();
    const before = readFileSync(join(root, "groups", "admin.json"), "utf8");
    const bad = {
      id: "admin",
      name: "Admin flow",
      endpoints: [{ name: "no id", method: "GET", path: "/x" }],
    };
    let caught: unknown;
    try {
      saveGroupConfig(root, "admin", bad);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConfigValidationError);
    expect((caught as ConfigValidationError).issues.length).toBeGreaterThan(0);
    expect(readFileSync(join(root, "groups", "admin.json"), "utf8")).toBe(before);
  });

  test("writes a backup then the new file; a {{token}} survives the round-trip", () => {
    const root = seedProject();
    const grp = getGroupConfig(root, "admin");
    expect(grp).not.toBeNull();
    const group = grp as EndpointGroup;
    // edit one endpoint's name; leave the {{runtime.get-all}} token endpoint alone
    const target = group.endpoints.find((e) => e.id === "create");
    expect(target).toBeDefined();
    if (target) target.name = "POST create (edited)";

    const { backedUp } = saveGroupConfig(root, "admin", group);
    expect(backedUp).not.toBeNull();
    expect(existsSync(backedUp as string)).toBe(true);

    // backup holds the ORIGINAL name
    const backupContent = JSON.parse(readFileSync(backedUp as string, "utf8")) as EndpointGroup;
    expect(backupContent.endpoints.find((e) => e.id === "create")?.name).toBe("POST create");

    // re-read confirms the change AND the untouched token round-tripped
    const after = getGroupConfig(root, "admin") as EndpointGroup;
    expect(after.endpoints.find((e) => e.id === "create")?.name).toBe("POST create (edited)");
    expect(after.endpoints.find((e) => e.id === "get-one")?.path).toBe(
      "/api/admin/single/{{runtime.get-all}}",
    );
    expect((after.endpoints.find((e) => e.id === "create")?.body as { formId: string }).formId).toBe(
      "{{guid}}",
    );

    // exactly one backup file present
    const backups = readdirSync(join(root, ".shadowdiff", "config-backups"));
    expect(backups.length).toBe(1);
    expect(backups[0]?.startsWith("admin-")).toBe(true);
  });

  test("saving omits empty optional fields (no {} / [] / null written)", () => {
    const root = seedProject();
    // a clean group where optionals are simply absent
    const minimal: EndpointGroup = {
      id: "forms",
      name: "Forms flow",
      endpoints: [{ id: "list", name: "GET forms", method: "GET", path: "/api/forms" }],
    };
    saveGroupConfig(root, "forms", minimal);
    const raw = readFileSync(join(root, "groups", "forms.json"), "utf8");
    expect(raw).not.toContain("captureMap");
    expect(raw).not.toContain("dependsOn");
    expect(raw).not.toContain("body");
    expect(raw).not.toContain("null");
    // round-trips back to exactly the minimal shape
    const after = getGroupConfig(root, "forms") as EndpointGroup;
    expect(Object.keys(after.endpoints[0] as object).sort()).toEqual(
      ["id", "method", "name", "path"].sort(),
    );
  });
});
