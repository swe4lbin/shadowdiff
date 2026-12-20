import type { ImportFormat, ImportOptions, ImportResult } from './types.js';
import { importHar } from './har.js';
import { importPostman } from './postman.js';
import { importOpenApi } from './openapi.js';

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Sniff which traffic format a parsed JSON value is.
 *
 * - HAR:     has `log.entries` (array).
 * - OpenAPI: has `openapi: "3.x"` or a `swagger` field, plus a `paths` object.
 * - Postman: has `info._postman_id`, or `info.schema` mentioning postman, plus
 *            a top-level `item` array.
 *
 * Returns the detected format, or undefined when nothing matches.
 */
export function detectFormat(raw: unknown): ImportFormat | undefined {
  const root = asObject(raw);
  if (root === undefined) return undefined;

  const log = asObject(root['log']);
  if (log !== undefined && Array.isArray(log['entries'])) return 'har';

  if (
    (typeof root['openapi'] === 'string' && root['openapi'].startsWith('3')) ||
    root['swagger'] !== undefined
  ) {
    return 'openapi';
  }

  const info = asObject(root['info']);
  const schema = typeof info?.['schema'] === 'string' ? info['schema'].toLowerCase() : '';
  if (
    Array.isArray(root['item']) &&
    (info?.['_postman_id'] !== undefined || schema.includes('postman'))
  ) {
    return 'postman';
  }

  // Fallbacks for partial docs lacking discriminator fields.
  if (asObject(root['paths']) !== undefined) return 'openapi';
  if (Array.isArray(root['item']) && info !== undefined) return 'postman';

  return undefined;
}

/** Run the importer that matches an explicit format. */
export function runImporter(
  format: ImportFormat,
  raw: unknown,
  opts: ImportOptions = {},
): ImportResult {
  switch (format) {
    case 'har':
      return importHar(raw, opts);
    case 'postman':
      return importPostman(raw, opts);
    case 'openapi':
      return importOpenApi(raw, opts);
  }
}

/**
 * Detect the format of `raw` and run the matching importer. Throws if the
 * format cannot be determined.
 */
export function importAuto(raw: unknown, opts: ImportOptions = {}): ImportResult {
  const format = detectFormat(raw);
  if (format === undefined) {
    throw new Error(
      'Could not detect import format. Pass --format har|postman|openapi explicitly.',
    );
  }
  return runImporter(format, raw, opts);
}

export { importHar, importPostman, importOpenApi };
export type { ImportFormat, ImportOptions, ImportResult } from './types.js';
