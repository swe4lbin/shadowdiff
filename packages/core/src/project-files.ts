import { existsSync } from "node:fs";
import { join } from "node:path";

/** Project config file at the root of a shadowdiff project. */
export const CONFIG_FILE = "shadowdiff.json";
/** Per-project state directory (run store, rules, config backups). */
export const DATA_DIR = ".shadowdiff";
/** Env var holding the environment's base URL for `custom` auth scripts. */
export const BASE_URL_ENV = "SHADOWDIFF_BASE_URL";

// Names used before the project was renamed. Projects created back then keep
// working: each legacy name is used only when the new one is absent.
const LEGACY_CONFIG_FILE = "parityloop.json";
const LEGACY_DATA_DIR = ".parityloop";
const LEGACY_BASE_URL_ENV = "PARITYLOOP_BASE_URL";

/**
 * Path of the project config file: `shadowdiff.json`, or the legacy
 * `parityloop.json` when only that one exists. Writers use this too, so an
 * old project is updated in place instead of gaining a second config file.
 */
export function configPath(projectRoot: string): string {
  const current = join(projectRoot, CONFIG_FILE);
  if (existsSync(current)) return current;
  const legacy = join(projectRoot, LEGACY_CONFIG_FILE);
  return existsSync(legacy) ? legacy : current;
}

/** Path of the project state directory: `.shadowdiff`, or the legacy `.parityloop` when only that one exists. */
export function dataDir(projectRoot: string): string {
  const current = join(projectRoot, DATA_DIR);
  if (existsSync(current)) return current;
  const legacy = join(projectRoot, LEGACY_DATA_DIR);
  return existsSync(legacy) ? legacy : current;
}

/** Env vars passed to `custom` auth scripts (the legacy name too, for scripts written before the rename). */
export function authScriptEnv(baseUrl: string): Record<string, string> {
  return { [BASE_URL_ENV]: baseUrl, [LEGACY_BASE_URL_ENV]: baseUrl };
}
