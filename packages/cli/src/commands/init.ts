import { generate } from "@shadowdiff/config-gen";
import { configPath } from "@shadowdiff/core";
import { writeFile, mkdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const USAGE =
  "Usage: shadowdiff init --new <path> [--old <path>] [--group-name <name>] [--cwd <dir>]\n" +
  "\n" +
  "Scans an ASP.NET codebase for controller routes and writes groups/<id>.json plus\n" +
  "shadowdiff.json. For other stacks, use `shadowdiff import` with a HAR, Postman\n" +
  "or OpenAPI file instead.\n";

export async function initCommand(args: string[]): Promise<void> {
  let newPath: string | undefined;
  let oldPath: string | undefined;
  let groupName: string | undefined;
  let cwd = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if ((arg === "--new" || arg === "-n") && i + 1 < args.length) {
      newPath = args[++i];
    } else if ((arg === "--old" || arg === "-o") && i + 1 < args.length) {
      oldPath = args[++i];
    } else if (arg === "--group-name" && i + 1 < args.length) {
      groupName = args[++i];
    } else if (arg === "--cwd" && i + 1 < args.length) {
      cwd = args[++i] as string;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    }
  }

  if (newPath === undefined) {
    process.stderr.write(`error: --new is required\n\n${USAGE}`);
    process.exit(1);
  }

  const resolvedNew = resolve(cwd, newPath);
  const resolvedOld = oldPath !== undefined ? resolve(cwd, oldPath) : undefined;

  process.stdout.write(`Analyzing ${resolvedNew}...\n`);

  const generateOptions = resolvedOld !== undefined ? { referenceRootPath: resolvedOld } : {};

  let result;
  try {
    result = await generate(resolvedNew, generateOptions);
  } catch (err) {
    process.stderr.write(
      `error during analysis: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  if (result.group.endpoints.length === 0) {
    for (const w of result.warnings) process.stderr.write(`  ! ${w}\n`);
    process.stderr.write(
      `\nerror: no endpoints found in ${resolvedNew}; nothing was written.\n` +
        "init only understands ASP.NET controllers. For other codebases, capture the API\n" +
        "and run: shadowdiff import <file.har|postman.json|openapi.json>\n",
    );
    process.exit(1);
  }

  const groupId = groupName
    ? groupName.toLowerCase().replace(/[^a-z0-9]/g, "-")
    : result.group.id;

  const group = { ...result.group, id: groupId };

  // Ensure output directory exists
  await mkdir(join(cwd, "groups"), { recursive: true });

  // Write group file
  const groupPath = join(cwd, "groups", `${groupId}.json`);
  await writeFile(groupPath, JSON.stringify(group, null, 2), "utf-8");

  // Write or update the project config
  const projectPath = configPath(cwd);
  let existing: { name?: string; environments?: unknown[]; groups?: string[] } = {};
  try {
    existing = JSON.parse(await readFile(projectPath, "utf-8")) as typeof existing;
  } catch {
    // No existing file — create fresh
  }

  const groups = Array.from(new Set([...(existing.groups ?? []), groupId]));
  const projectConfig = {
    name: existing.name ?? "my-migration",
    environments: existing.environments ?? [
      {
        name: "old",
        baseUrl: "<fill-in>",
        auth: result.authSkeleton,
      },
      {
        name: "new",
        baseUrl: "<fill-in>",
        auth: result.authSkeleton,
      },
    ],
    groups,
  };

  await writeFile(projectPath, JSON.stringify(projectConfig, null, 2), "utf-8");

  // Print summary
  const endpointCount = group.endpoints.length;
  const withDeps = group.endpoints.filter(
    (e) => (e.dependsOn?.length ?? 0) > 0,
  ).length;
  const withBody = group.endpoints.filter((e) => e.body !== undefined).length;

  process.stdout.write(`
Generated:
  groups/${groupId}.json     ${endpointCount} endpoint${endpointCount === 1 ? "" : "s"}
  ${basename(projectPath).padEnd(27)}updated

Coverage:
  ${endpointCount} endpoints extracted
  ${withDeps} with dependency links
  ${withBody} with body schemas

`);

  if (result.warnings.length > 0) {
    process.stdout.write("Warnings:\n");
    for (const w of result.warnings) {
      process.stdout.write(`  ! ${w}\n`);
    }
    process.stdout.write("\n");
  }

  process.stdout.write("Next steps:\n");
  process.stdout.write("  1. Fill in baseUrl values in shadowdiff.json\n");
  process.stdout.write(
    "  2. Fill in auth secret placeholders in secrets.json (gitignored)\n",
  );
  process.stdout.write(
    `  3. Run: shadowdiff run --group ${groupId} --env old,new\n`,
  );
}
