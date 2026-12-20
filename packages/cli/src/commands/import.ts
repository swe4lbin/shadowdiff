import { detectFormat, runImporter } from "@shadowdiff/config-gen";
import type { ImportFormat, ImportResult } from "@shadowdiff/config-gen";
import { configPath } from "@shadowdiff/core";
import { writeFile, mkdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const USAGE = `Usage: shadowdiff import <file> [options]

Import captured API traffic into a shadowdiff config.

Arguments:
  <file>                  Path to the source document.

Options:
  --format <fmt>          Source format: har | postman | openapi | auto (default: auto).
  --out <dir>             Output directory for shadowdiff.json + groups/ (default: .).
  --name <project>        Project name written into shadowdiff.json.
  --base-url <url>        Override the base URL for the generated environments.
  -h, --help              Show this help.

Notes:
  - OpenAPI input must be JSON. Convert YAML specs to JSON first (Bun ships no
    YAML parser); e.g. \`npx js-yaml spec.yaml > spec.json\`.
  - Request headers are not part of the Endpoint schema and are dropped; auth
    headers are reported so you can configure environment.auth by hand.
`;

const VALID_FORMATS: ReadonlySet<string> = new Set(["har", "postman", "openapi", "auto"]);

export async function importCommand(args: string[]): Promise<void> {
  let file: string | undefined;
  let format: ImportFormat | "auto" = "auto";
  let outDir = ".";
  let name: string | undefined;
  let baseUrl: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    } else if (arg === "--format" && i + 1 < args.length) {
      const value = args[++i] as string;
      if (!VALID_FORMATS.has(value)) {
        process.stderr.write(`error: invalid --format '${value}'\n\n${USAGE}`);
        process.exit(1);
      }
      format = value as ImportFormat | "auto";
    } else if (arg === "--out" && i + 1 < args.length) {
      outDir = args[++i] as string;
    } else if (arg === "--name" && i + 1 < args.length) {
      name = args[++i];
    } else if (arg === "--base-url" && i + 1 < args.length) {
      baseUrl = args[++i];
    } else if (arg !== undefined && !arg.startsWith("-") && file === undefined) {
      file = arg;
    }
  }

  if (file === undefined) {
    process.stderr.write(`error: <file> is required\n\n${USAGE}`);
    process.exit(1);
  }

  const resolvedFile = resolve(process.cwd(), file);

  let rawText: string;
  try {
    rawText = await readFile(resolvedFile, "utf-8");
  } catch (err) {
    process.stderr.write(
      `error: could not read ${resolvedFile}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (err) {
    process.stderr.write(
      `error: ${resolvedFile} is not valid JSON: ${err instanceof Error ? err.message : String(err)}\n` +
        `(OpenAPI YAML must be converted to JSON first.)\n`,
    );
    process.exit(1);
  }

  // Resolve the effective format.
  let effectiveFormat: ImportFormat;
  if (format === "auto") {
    const detected = detectFormat(parsed);
    if (detected === undefined) {
      process.stderr.write(
        "error: could not auto-detect format. Pass --format har|postman|openapi.\n",
      );
      process.exit(1);
    }
    effectiveFormat = detected;
    process.stdout.write(`Detected format: ${effectiveFormat}\n`);
  } else {
    effectiveFormat = format;
  }

  const opts = {
    ...(name !== undefined ? { name } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
  };

  let result: ImportResult;
  try {
    result = runImporter(effectiveFormat, parsed, opts);
  } catch (err) {
    process.stderr.write(
      `error during import: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  const resolvedOut = resolve(process.cwd(), outDir);
  await mkdir(join(resolvedOut, "groups"), { recursive: true });

  // Write one file per group.
  for (const group of result.groups) {
    const groupPath = join(resolvedOut, "groups", `${group.id}.json`);
    await writeFile(groupPath, JSON.stringify(group, null, 2), "utf-8");
  }

  // Write the project config (an existing legacy-named file is updated in place).
  const projectPath = configPath(resolvedOut);
  await writeFile(projectPath, JSON.stringify(result.config, null, 2), "utf-8");

  // Summary.
  const groupCount = result.groups.length;
  const endpointCount = result.groups.reduce((n, g) => n + g.endpoints.length, 0);

  process.stdout.write(`
Imported (${effectiveFormat}):
  ${basename(projectPath).padEnd(27)}${result.config.name}
  groups/                    ${groupCount} group${groupCount === 1 ? "" : "s"}

Coverage:
  ${endpointCount} endpoint${endpointCount === 1 ? "" : "s"} across ${groupCount} group${groupCount === 1 ? "" : "s"}
`);

  for (const group of result.groups) {
    process.stdout.write(`  - ${group.id}: ${group.endpoints.length} endpoint(s)\n`);
  }

  if (result.warnings.length > 0) {
    process.stdout.write("\nDropped / guessed:\n");
    for (const w of result.warnings) {
      process.stdout.write(`  ! ${w}\n`);
    }
  }

  process.stdout.write("\nNext steps:\n");
  process.stdout.write("  1. Fill in baseUrl + auth for each environment in shadowdiff.json\n");
  process.stdout.write("  2. Review captured bodies and expected status codes in groups/*.json\n");
  process.stdout.write(
    `  3. Run: shadowdiff run --group ${result.groups[0]?.id ?? "<group>"} --env old,new\n`,
  );
}
