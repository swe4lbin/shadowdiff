import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";
import { EndpointGroupSchema, configPath } from "@shadowdiff/core";
import type { Endpoint, EndpointGroup } from "@shadowdiff/core";
import { z } from "zod";

const USAGE =
  "Usage: shadowdiff import-history --source <path> [--cwd <dir>] [--filter <pattern>] [--help]\n" +
  "\n" +
  "Imports endpoint definitions from a PowerShell parity framework checkout\n" +
  "(<source>/configs/endpoints/*.json, one group per file) into groups/ and the\n" +
  "project config. Environments are created with <fill-in> placeholders.\n";

const PsEndpointSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string(),
  pathParameters: z.record(z.string(), z.string()).optional(),
  queryParameters: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
  bodyRaw: z.string().optional(),
  dependsOn: z.array(z.string()).optional(),
  // PS framework uses captureResponse; new schema uses captureAs/captureMap
  captureResponse: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
  captureAs: z.string().optional(), // some files already use new name
  // Status code fields — PS uses several names
  expectedStatusCode: z.number().int().optional(),
  devExpectedStatusCode: z.number().int().optional(),
  expectedStatus: z.number().int().optional(),
  // Fields tracked for drop reporting
  fileUpload: z.unknown().optional(),
  expectRedirect: z.unknown().optional(),
  validateDatabase: z.unknown().optional(),
  persistenceDelay: z.unknown().optional(),
  // Ignored metadata
  comment: z.string().optional(),
  description: z.string().optional(),
  notes: z.unknown().optional(),
  devNote: z.string().optional(),
  expectedFailure: z.unknown().optional(),
  skipOldEnvironment: z.unknown().optional(),
});

type PsImportStats = {
  captureResponseMapped: number;
  fileUploadDropped: number;
  expectRedirectDropped: number;
  validateDatabaseDropped: number;
  persistenceDelayDropped: number;
};

function psEndpointToNew(
  raw: z.infer<typeof PsEndpointSchema>,
  stats: PsImportStats,
): Endpoint {
  const ep: Endpoint = {
    id: raw.id,
    name: raw.name ?? raw.id,
    method: raw.method,
    path: raw.path,
  };
  if (raw.pathParameters !== undefined) ep.pathParameters = raw.pathParameters;
  if (raw.queryParameters !== undefined) ep.queryParameters = raw.queryParameters;
  if (raw.body !== undefined && raw.body !== null) ep.body = raw.body;
  if (raw.bodyRaw !== undefined) ep.bodyRaw = raw.bodyRaw;
  if (raw.dependsOn !== undefined && raw.dependsOn.length > 0) ep.dependsOn = raw.dependsOn;

  // Map captureResponse → captureAs or captureMap
  const capture = raw.captureResponse ?? raw.captureAs;
  if (capture !== undefined) {
    stats.captureResponseMapped++;
    if (typeof capture === "string") {
      ep.captureAs = capture;
    } else {
      ep.captureMap = capture;
    }
  }

  // Map status code (prefer most specific)
  const statusCode = raw.expectedStatusCode ?? raw.devExpectedStatusCode ?? raw.expectedStatus;
  if (statusCode !== undefined && statusCode !== 200) ep.expectedStatusCode = statusCode;

  // Track dropped fields
  // fileUpload tracked at import-loop level, not here
  if (raw.expectRedirect !== undefined) stats.expectRedirectDropped++;
  if (raw.validateDatabase !== undefined) stats.validateDatabaseDropped++;
  if (raw.persistenceDelay !== undefined) stats.persistenceDelayDropped++;

  return ep;
}

const PsGroupFileSchema = z.object({
  groupName: z.string().optional(),
  endpoints: z.array(z.unknown()),
});

function deriveGroupId(filename: string): string {
  return basename(filename, ".json")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

async function readJsonStripBom(filePath: string): Promise<unknown> {
  const text = await readFile(filePath, "utf-8");
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return JSON.parse(stripped);
}

export async function importHistoryCommand(args: string[]): Promise<void> {
  let source: string | undefined;
  let cwd = process.cwd();
  let filter: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--source" && i + 1 < args.length) {
      source = args[++i] as string;
    } else if (arg === "--cwd" && i + 1 < args.length) {
      cwd = args[++i] as string;
    } else if (arg === "--filter" && i + 1 < args.length) {
      filter = args[++i];
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
  }

  if (source === undefined) {
    process.stderr.write(`error: --source is required\n\n${USAGE}`);
    process.exit(1);
  }

  const endpointsDir = join(source, "configs", "endpoints");
  let files: string[];
  try {
    const entries = await readdir(endpointsDir);
    files = entries.filter((f) => f.endsWith(".json"));
    if (filter !== undefined) {
      const f = filter;
      files = files.filter((fn) => fn.includes(f));
    }
  } catch (err) {
    process.stderr.write(
      `error: could not read ${endpointsDir}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  if (files.length === 0) {
    process.stdout.write(`No *.json endpoint files found in ${endpointsDir}\n`);
    return;
  }

  await mkdir(join(cwd, "groups"), { recursive: true });

  const importedGroupIds: string[] = [];
  let totalEndpoints = 0;
  let totalRawEndpoints = 0;
  const warnings: string[] = [];
  const globalStats: PsImportStats = {
    captureResponseMapped: 0,
    fileUploadDropped: 0,
    expectRedirectDropped: 0,
    validateDatabaseDropped: 0,
    persistenceDelayDropped: 0,
  };

  for (const filename of files) {
    const filePath = join(endpointsDir, filename);
    let rawContent: unknown;
    try {
      rawContent = await readJsonStripBom(filePath);
    } catch (err) {
      warnings.push(`${filename}: parse error — ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    const groupFile = PsGroupFileSchema.safeParse(rawContent);
    if (!groupFile.success) {
      warnings.push(`${filename}: unexpected format — skipped`);
      continue;
    }

    const groupId = deriveGroupId(filename);
    const groupName = groupFile.data.groupName ?? groupId;

    const seen = new Set<string>();
    const endpoints: Endpoint[] = [];

    for (const rawEp of groupFile.data.endpoints) {
      const parsed = PsEndpointSchema.safeParse(rawEp);
      if (!parsed.success) {
        warnings.push(`${filename}: endpoint "${(rawEp as { id?: string }).id ?? "?"}" — ${parsed.error.issues[0]?.message ?? "invalid"}`);
        continue;
      }
      const key = `${parsed.data.method}:${parsed.data.path}`;
      if (seen.has(key)) continue;
      // Skip fileUpload endpoints — multipart not yet supported; escalate to warning
      if (parsed.data.fileUpload !== undefined) {
        globalStats.fileUploadDropped++;
        warnings.push(`${filename}: ${parsed.data.id} — fileUpload endpoint skipped (multipart not yet supported; add manually)`);
        continue;
      }
      seen.add(key);
      endpoints.push(psEndpointToNew(parsed.data, globalStats));
    }

    if (endpoints.length === 0) {
      warnings.push(`${filename}: no valid endpoints — skipped`);
      continue;
    }

    const group: EndpointGroup = { id: groupId, name: groupName, endpoints };
    const validated = EndpointGroupSchema.safeParse(group);
    if (!validated.success) {
      warnings.push(`${filename}: schema validation — ${validated.error.issues[0]?.message ?? "invalid"}`);
      continue;
    }

    await writeFile(join(cwd, "groups", `${groupId}.json`), JSON.stringify(validated.data, null, 2), "utf-8");
    importedGroupIds.push(groupId);
    totalEndpoints += endpoints.length;
    totalRawEndpoints += groupFile.data.endpoints.length;
    process.stdout.write(`  ✓ ${groupId} (${endpoints.length}/${groupFile.data.endpoints.length} endpoints)\n`);
  }

  // Update the project config (an existing legacy-named file is updated in place)
  const projectPath = configPath(cwd);
  let existing: { name?: string; environments?: unknown[]; groups?: string[] } = {};
  try {
    existing = JSON.parse(await readFile(projectPath, "utf-8")) as typeof existing;
  } catch { /* create fresh */ }

  const allGroups = Array.from(new Set([...(existing.groups ?? []), ...importedGroupIds]));
  const projectConfig = {
    name: existing.name ?? "imported-migration",
    environments: existing.environments ?? [
      {
        name: "old",
        baseUrl: "<fill-in>",
        auth: { type: "apikey", header: "Authorization", value: "<fill-in>" },
      },
      {
        name: "new",
        baseUrl: "<fill-in>",
        auth: { type: "apikey", header: "Authorization", value: "<fill-in>" },
      },
    ],
    groups: allGroups,
  };

  await writeFile(projectPath, JSON.stringify(projectConfig, null, 2), "utf-8");

  process.stdout.write(`\nImported ${importedGroupIds.length} groups, ${totalEndpoints} endpoints`);
  if (totalRawEndpoints !== totalEndpoints) {
    process.stdout.write(` (${totalRawEndpoints - totalEndpoints} deduplicated from ${totalRawEndpoints} raw)\n`);
  } else {
    process.stdout.write(` total\n`);
  }
  process.stdout.write(`Updated: ${basename(projectPath)}\n`);
  process.stdout.write(`\nField mapping report:\n`);
  process.stdout.write(`  captureResponse mapped: ${globalStats.captureResponseMapped}\n`);
  if (globalStats.fileUploadDropped > 0) process.stdout.write(`  fileUpload dropped (not yet supported): ${globalStats.fileUploadDropped}\n`);
  if (globalStats.expectRedirectDropped > 0) process.stdout.write(`  expectRedirect dropped (not yet supported): ${globalStats.expectRedirectDropped}\n`);
  if (globalStats.validateDatabaseDropped > 0) process.stdout.write(`  validateDatabase dropped (out of scope v1): ${globalStats.validateDatabaseDropped}\n`);
  if (globalStats.persistenceDelayDropped > 0) process.stdout.write(`  persistenceDelay dropped (out of scope v1): ${globalStats.persistenceDelayDropped}\n`);

  if (warnings.length > 0) {
    process.stdout.write("\nWarnings:\n");
    for (const w of warnings) {
      process.stdout.write(`  ! ${w}\n`);
    }
  }
}
