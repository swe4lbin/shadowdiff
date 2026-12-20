import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { EndpointGroupSchema, dataDir, type EndpointGroup } from "@shadowdiff/core";

/**
 * A structural view of a Zod validation issue. Declared locally (rather than
 * importing `ZodIssue` from "zod", which isn't a direct dashboard dependency) —
 * `result.error.issues` is assignable to this and it serializes cleanly to JSON.
 */
export type ConfigIssue = {
  path: (string | number)[];
  message: string;
  code: string;
};

/**
 * Config store — the read/write boundary over the on-disk project config.
 *
 * The dashboard's config viewer/editor never touches the orchestrator's loaded
 * model (which normalizes/strips things); it reads and writes the RAW
 * `groups/<id>.json` files so template tokens like `{{runtime.x}}` survive
 * verbatim through an edit→save round-trip. Every write is validated against the
 * authoritative `EndpointGroupSchema` from @shadowdiff/core FIRST, and the
 * previous file is backed up before being overwritten.
 */

/** A single group as surfaced in the group picker. */
export type ConfigGroupSummary = {
  id: string;
  name: string;
  endpointCount: number;
};

/** Result of {@link listGroups}: valid summaries plus any files that failed to validate. */
export type ListGroupsResult = {
  groups: ConfigGroupSummary[];
  invalid: { id: string; error: string }[];
};

/** Thrown by {@link saveGroupConfig} when the supplied group fails schema validation. */
export class ConfigValidationError extends Error {
  readonly issues: ConfigIssue[];
  constructor(message: string, issues: ConfigIssue[]) {
    super(message);
    this.name = "ConfigValidationError";
    this.issues = issues;
  }
}

function groupsDir(projectRoot: string): string {
  return join(projectRoot, "groups");
}

function groupFilePath(projectRoot: string, groupId: string): string {
  return join(groupsDir(projectRoot), `${groupId}.json`);
}

/**
 * List every group under `<projectRoot>/groups/*.json`. Each file is validated
 * against EndpointGroupSchema; invalid files are skipped and reported (never
 * crash the picker over one bad file).
 */
export function listGroups(projectRoot: string): ListGroupsResult {
  const dir = groupsDir(projectRoot);
  const groups: ConfigGroupSummary[] = [];
  const invalid: { id: string; error: string }[] = [];
  if (!existsSync(dir)) return { groups, invalid };

  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  for (const file of files) {
    const id = file.slice(0, -".json".length);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
    } catch (err) {
      invalid.push({ id, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    const result = EndpointGroupSchema.safeParse(parsed);
    if (!result.success) {
      invalid.push({ id, error: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
      continue;
    }
    groups.push({ id, name: result.data.name, endpointCount: result.data.endpoints.length });
  }
  return { groups, invalid };
}

/**
 * Return the RAW parsed `groups/<id>.json` — the full EndpointGroup with its
 * endpoints array verbatim and every template token intact. Returns null when
 * the file does not exist (the route maps that to a 404). Validates that the
 * file is a valid group so the editor never opens on garbage, but returns the
 * raw parsed object (not the schema output) to preserve any verbatim content.
 */
export function getGroupConfig(projectRoot: string, groupId: string): EndpointGroup | null {
  const file = groupFilePath(projectRoot, groupId);
  if (!existsSync(file)) return null;
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  const result = EndpointGroupSchema.safeParse(parsed);
  if (!result.success) {
    throw new ConfigValidationError(
      `groups/${groupId}.json is not a valid EndpointGroup`,
      result.error.issues,
    );
  }
  // Return the RAW parsed object so template tokens / unknown body shapes are
  // preserved exactly, not the (potentially key-stripped) schema output.
  return parsed as EndpointGroup;
}

/**
 * Validate `group` against EndpointGroupSchema FIRST (throwing
 * {@link ConfigValidationError} with the Zod issues if invalid), back up the
 * existing file to `<projectRoot>/.shadowdiff/config-backups/<id>-<ISO>.json`,
 * then write the new `groups/<id>.json` pretty-printed (2-space). Never writes
 * when validation fails. Returns the backup path (or null when there was no
 * pre-existing file to back up).
 */
export function saveGroupConfig(
  projectRoot: string,
  groupId: string,
  group: unknown,
): { backedUp: string | null } {
  const result = EndpointGroupSchema.safeParse(group);
  if (!result.success) {
    throw new ConfigValidationError(
      `invalid EndpointGroup: ${result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      result.error.issues,
    );
  }

  const file = groupFilePath(projectRoot, groupId);
  let backedUp: string | null = null;
  if (existsSync(file)) {
    const backupDir = join(dataDir(projectRoot), "config-backups");
    mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backedUp = join(backupDir, `${groupId}-${stamp}.json`);
    writeFileSync(backedUp, readFileSync(file, "utf8"), "utf8");
  } else {
    // ensure the groups dir exists for a brand-new group
    mkdirSync(groupsDir(projectRoot), { recursive: true });
  }

  // Write the caller's raw object (not the schema output) pretty-printed so
  // template tokens survive verbatim and diffs stay clean.
  writeFileSync(file, JSON.stringify(group, null, 2) + "\n", "utf8");
  return { backedUp };
}
