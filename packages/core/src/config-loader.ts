import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  ProjectConfigSchema,
  EndpointGroupSchema,
  MigrationConfigSchema,
  type ProjectConfig,
  type MigrationConfig,
  type EndpointGroup,
  type Environment,
} from "./schema.js";
import { ConfigValidationError } from "./errors.js";
import { configPath } from "./project-files.js";

export type LoadedConfig = {
  project: ProjectConfig;
  groups: Map<string, EndpointGroup>;
  environments: Map<string, Environment>;
};

function formatIssues(context: string, issues: z.ZodIssue[]): string[] {
  return issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
    return `${context}: ${path}: ${issue.message}`;
  });
}

export async function loadConfig(projectRoot: string): Promise<LoadedConfig> {
  const allIssues: string[] = [];

  // Parse the project config — must succeed before we can enumerate groups
  const projectPath = configPath(projectRoot);
  const projectRaw: unknown = JSON.parse(
    await readFile(projectPath, "utf-8"),
  );
  const projectResult = ProjectConfigSchema.safeParse(projectRaw);
  if (!projectResult.success) {
    throw new ConfigValidationError(
      "Config validation failed",
      formatIssues(basename(projectPath), projectResult.error.issues),
    );
  }
  const project = projectResult.data;

  // Parse all group files in parallel, collect validation errors
  const groupParses = await Promise.all(
    project.groups.map(async (id) => {
      const groupPath = join(projectRoot, "groups", `${id}.json`);
      const raw: unknown = JSON.parse(await readFile(groupPath, "utf-8"));
      return { id, result: EndpointGroupSchema.safeParse(raw) };
    }),
  );

  for (const { id, result } of groupParses) {
    if (!result.success) {
      allIssues.push(
        ...formatIssues(`groups/${id}.json`, result.error.issues),
      );
    }
  }

  if (allIssues.length > 0) {
    throw new ConfigValidationError("Config validation failed", allIssues);
  }

  // Build environments Map from the inline array
  const environments = new Map<string, Environment>();
  for (const env of project.environments) {
    environments.set(env.name, env);
  }

  // Merge secrets.json if present — file is optional, validation failure is not
  const secretsPath = join(projectRoot, "secrets.json");
  try {
    const secretsRaw: unknown = JSON.parse(
      await readFile(secretsPath, "utf-8"),
    );
    const secretsResult = z
      .record(z.string(), z.record(z.string(), z.string()))
      .safeParse(secretsRaw);
    if (!secretsResult.success) {
      throw new ConfigValidationError(
        "Config validation failed",
        formatIssues("secrets.json", secretsResult.error.issues),
      );
    }
    for (const [envName, incoming] of Object.entries(secretsResult.data)) {
      const env = environments.get(envName);
      if (env) {
        environments.set(envName, {
          ...env,
          secrets: { ...(env.secrets ?? {}), ...incoming },
        });
      }
    }
  } catch (err) {
    if (err instanceof ConfigValidationError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    // ENOENT → secrets.json absent, nothing to merge
  }

  // Build groups Map — all parses succeeded at this point
  const groups = new Map<string, EndpointGroup>();
  for (const { id, result } of groupParses) {
    if (result.success) {
      groups.set(id, result.data);
    }
  }

  return { project, groups, environments };
}

/**
 * Reads the optional `migration.json` (`name` keys the rules store, `groups` drives
 * `status`). Keys from older versions are tolerated and dropped on parse.
 */
export async function loadMigrationConfig(projectRoot: string): Promise<MigrationConfig> {
  const path = join(projectRoot, "migration.json");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf-8")) as unknown;
  } catch (err) {
    throw new ConfigValidationError(
      `Failed to read migration.json: ${err instanceof Error ? err.message : String(err)}`,
      [],
    );
  }
  const result = MigrationConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigValidationError(
      "Invalid migration.json",
      result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    );
  }
  return result.data;
}
