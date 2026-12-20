import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, loadMigrationConfig } from "./config-loader.js";
import { ConfigValidationError } from "./errors.js";
import { CONFIG_FILE, DATA_DIR, authScriptEnv, configPath, dataDir } from "./project-files.js";

const dirs: string[] = [];
function project(files: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "shadowdiff-cfg-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify(content));
  }
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("loadMigrationConfig", () => {
  test("tolerates and drops keys written by older versions", async () => {
    const dir = project({
      "migration.json": {
        name: "legacy",
        groups: ["a", "b"],
        target: "all-pass",
        maxFixAttemptsPerEndpoint: 3,
        fixAdapter: "some-shell-command",
        codebasePath: "../new",
        referencePath: "../old",
        language: "dotnet",
      },
    });
    expect(await loadMigrationConfig(dir)).toEqual({ name: "legacy", groups: ["a", "b"] });
  });

  test("missing or invalid file throws ConfigValidationError", async () => {
    await expect(loadMigrationConfig(project({}))).rejects.toBeInstanceOf(ConfigValidationError);
    await expect(loadMigrationConfig(project({ "migration.json": { name: "x" } }))).rejects.toBeInstanceOf(
      ConfigValidationError,
    );
  });
});

describe("loadConfig", () => {
  test("legacy endpoint variants are tolerated and dropped", async () => {
    const dir = project({
      "shadowdiff.json": {
        name: "p",
        groups: ["g"],
        environments: [{ name: "old", baseUrl: "http://localhost:1", auth: { type: "apikey", header: "k", value: "v" } }],
      },
      "groups/g.json": {
        id: "g",
        name: "G",
        endpoints: [
          { id: "e", name: "e", method: "GET", path: "/x", variants: [{ id: "v1", heldOut: true }] },
        ],
      },
    });
    const cfg = await loadConfig(dir);
    const ep = cfg.groups.get("g")?.endpoints[0];
    expect(ep?.id).toBe("e");
    expect(ep && "variants" in ep).toBe(false);
  });
});

describe("legacy project files (pre-rename)", () => {
  const legacyProject = {
    name: "legacy-project",
    groups: ["g"],
    environments: [{ name: "old", baseUrl: "http://localhost:1", auth: { type: "apikey", header: "k", value: "v" } }],
  };
  const group = { id: "g", name: "G", endpoints: [{ id: "e", name: "e", method: "GET", path: "/x" }] };

  test("loadConfig reads parityloop.json when shadowdiff.json is absent", async () => {
    const dir = project({ "parityloop.json": legacyProject, "groups/g.json": group });
    expect(configPath(dir)).toBe(join(dir, "parityloop.json"));
    const cfg = await loadConfig(dir);
    expect(cfg.project.name).toBe("legacy-project");
    expect(cfg.groups.get("g")?.endpoints[0]?.id).toBe("e");
  });

  test("shadowdiff.json wins when both exist", async () => {
    const dir = project({
      "parityloop.json": legacyProject,
      "shadowdiff.json": { ...legacyProject, name: "current" },
      "groups/g.json": group,
    });
    expect(configPath(dir)).toBe(join(dir, CONFIG_FILE));
    expect((await loadConfig(dir)).project.name).toBe("current");
  });

  test("a new project uses shadowdiff.json and .shadowdiff", () => {
    const dir = project({});
    expect(configPath(dir)).toBe(join(dir, "shadowdiff.json"));
    expect(dataDir(dir)).toBe(join(dir, ".shadowdiff"));
  });

  test("dataDir falls back to an existing .parityloop directory only when .shadowdiff is absent", () => {
    const dir = project({});
    mkdirSync(join(dir, ".parityloop"));
    expect(dataDir(dir)).toBe(join(dir, ".parityloop"));
    mkdirSync(join(dir, DATA_DIR));
    expect(dataDir(dir)).toBe(join(dir, ".shadowdiff"));
  });

  test("custom auth scripts get the base URL under the new and the legacy env var", () => {
    expect(authScriptEnv("http://x")).toEqual({ SHADOWDIFF_BASE_URL: "http://x", PARITYLOOP_BASE_URL: "http://x" });
  });
});
