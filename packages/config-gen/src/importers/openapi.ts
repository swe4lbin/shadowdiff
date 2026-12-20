import type { Endpoint } from '@shadowdiff/core';
import type { ImportOptions, ImportResult } from './types.js';
import { buildEnvironments, endpointId, firstPathSegment, groupEndpoints, slugify, toHttpMethod } from './shared.js';

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const OPERATION_KEYS: ReadonlySet<string> = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
]);

/** Resolve the first 2xx status code declared on an operation's responses. */
function first2xx(responses: Record<string, unknown> | undefined): number | undefined {
  if (responses === undefined) return undefined;
  const codes = Object.keys(responses)
    .map((k) => Number.parseInt(k, 10))
    .filter((n) => Number.isFinite(n) && n >= 200 && n < 300)
    .sort((a, b) => a - b);
  return codes[0];
}

/**
 * Extract an example request body from an operation's requestBody.
 * Prefers an explicit `example`, then the first `examples[].value`, then a
 * schema `example`/`default`. Looks at application/json first.
 */
function requestBodyExample(requestBody: Record<string, unknown> | undefined): unknown {
  const content = asObject(requestBody?.['content']);
  if (content === undefined) return undefined;
  const json =
    asObject(content['application/json']) ??
    asObject(Object.values(content).find((v) => asObject(v) !== undefined));
  if (json === undefined) return undefined;

  if ('example' in json && json['example'] !== undefined) return json['example'];

  const examples = asObject(json['examples']);
  if (examples !== undefined) {
    for (const ex of Object.values(examples)) {
      const exObj = asObject(ex);
      if (exObj !== undefined && 'value' in exObj) return exObj['value'];
    }
  }

  const schema = asObject(json['schema']);
  if (schema !== undefined) {
    if ('example' in schema && schema['example'] !== undefined) return schema['example'];
    if ('default' in schema && schema['default'] !== undefined) return schema['default'];
  }
  return undefined;
}

/** Collect path-parameter names from an operation's + path-item's parameters. */
function pathParamNames(...parameterLists: unknown[]): string[] {
  const names = new Set<string>();
  for (const list of parameterLists) {
    if (!Array.isArray(list)) continue;
    for (const pRaw of list) {
      const p = asObject(pRaw);
      if (p?.['in'] === 'path' && typeof p['name'] === 'string') names.add(p['name']);
    }
  }
  return Array.from(names);
}

/**
 * Import an OpenAPI 3.x document (already parsed from JSON) into a
 * ProjectConfig.
 *
 * - Walks `paths` → path → method → operation.
 * - Preserves `{param}` path templating and records each path param in
 *   `pathParameters` with a `<param>` sample value (matching the dotnet
 *   analyzer convention).
 * - `expectedStatusCode` = first 2xx response code.
 * - `body` = first available request body example (application/json).
 * - Groups by the operation's first `tags` entry, else the first path segment.
 *
 * YAML is intentionally not parsed here (Bun ships no YAML parser and we avoid
 * heavy deps). Convert YAML specs to JSON first — see the CLI help text.
 */
export function importOpenApi(raw: unknown, opts: ImportOptions = {}): ImportResult {
  const warnings: string[] = [];
  const root = asObject(raw);
  if (root === undefined) {
    throw new Error('Invalid OpenAPI document: expected a JSON object.');
  }
  const version = typeof root['openapi'] === 'string' ? root['openapi'] : undefined;
  if (version === undefined && root['swagger'] !== undefined) {
    warnings.push('Swagger 2.0 detected; parsed on a best-effort basis as OpenAPI-like.');
  }

  const paths = asObject(root['paths']);
  if (paths === undefined) {
    throw new Error('Invalid OpenAPI document: missing `paths` object.');
  }

  // Derive a base url from servers[0].url when present and absolute.
  let baseUrl = opts.baseUrl;
  const servers = root['servers'];
  if (baseUrl === undefined && Array.isArray(servers)) {
    const first = asObject(servers[0]);
    const serverUrl = typeof first?.['url'] === 'string' ? first['url'] : undefined;
    if (serverUrl !== undefined) {
      try {
        baseUrl = new URL(serverUrl).origin;
      } catch {
        warnings.push(`servers[0].url '${serverUrl}' is not absolute; using a placeholder baseUrl.`);
      }
    }
  }
  baseUrl ??= 'https://example.com';

  const collected: Array<{ groupId: string; groupName: string; endpoint: Endpoint }> = [];

  for (const [path, pathItemRaw] of Object.entries(paths)) {
    const pathItem = asObject(pathItemRaw);
    if (pathItem === undefined) continue;
    const sharedParams = pathItem['parameters'];

    for (const [methodKey, opRaw] of Object.entries(pathItem)) {
      if (!OPERATION_KEYS.has(methodKey)) continue;
      const method = toHttpMethod(methodKey);
      if (method === undefined) continue;
      const op = asObject(opRaw);
      if (op === undefined) continue;

      const endpoint: Endpoint = {
        id: endpointId(method, path),
        name: typeof op['operationId'] === 'string' ? op['operationId'] : `${method} ${path}`,
        method,
        path,
      };

      // Path parameters → sample values.
      const params = pathParamNames(sharedParams, op['parameters']);
      if (params.length > 0) {
        const pathParameters: Record<string, string> = {};
        for (const name of params) pathParameters[name] = `<${name}>`;
        endpoint.pathParameters = pathParameters;
      }

      // Expected status.
      const status = first2xx(asObject(op['responses']));
      if (status !== undefined) endpoint.expectedStatusCode = status;

      // Request body example.
      const example = requestBodyExample(asObject(op['requestBody']));
      if (example !== undefined) {
        endpoint.body = example;
      } else if (asObject(op['requestBody']) !== undefined) {
        warnings.push(`${method} ${path}: requestBody present but no example found; body left unset.`);
      }

      // Grouping: first tag, else first path segment.
      const tags = op['tags'];
      const tag = Array.isArray(tags) && typeof tags[0] === 'string' ? tags[0] : undefined;
      const groupName = tag ?? firstPathSegment(path);
      collected.push({ groupId: slugify(groupName), groupName, endpoint });
    }
  }

  const groups = groupEndpoints(collected);
  const totalEndpoints = groups.reduce((n, g) => n + g.endpoints.length, 0);
  if (totalEndpoints === 0) {
    warnings.push('No operations found in OpenAPI `paths` — produced an empty config.');
  }

  return {
    config: {
      name: opts.name ?? (typeof asObject(root['info'])?.['title'] === 'string'
        ? (asObject(root['info'])!['title'] as string)
        : 'imported'),
      environments: buildEnvironments(baseUrl),
      groups: groups.map((g) => g.id),
    },
    groups,
    warnings,
  };
}
