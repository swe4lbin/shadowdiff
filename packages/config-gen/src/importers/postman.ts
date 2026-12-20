import type { Endpoint } from '@shadowdiff/core';
import type { ImportOptions, ImportResult } from './types.js';
import {
  AUTH_HEADERS,
  buildEnvironments,
  endpointId,
  groupEndpoints,
  slugify,
  splitUrl,
  toHttpMethod,
  VOLATILE_HEADERS,
} from './shared.js';

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Postman variable resolution.
 *
 * Postman uses `{{var}}` interpolation. ShadowDiff uses `{{runtime.key}}` for
 * runtime-captured values. We translate every `{{var}}` token to
 * `{{runtime.var}}` so the imported config stays template-aware and the user
 * can wire the value up via captures/secrets. Tokens already in dotted form
 * (e.g. `{{runtime.id}}`) are left untouched. The set of translated variable
 * names is returned so the caller can surface them as warnings.
 */
function resolvePostmanVars(input: string, seen: Set<string>): string {
  return input.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_full, nameRaw: string) => {
    const name = nameRaw.trim();
    if (name.includes('.')) return `{{${name}}}`; // already namespaced
    seen.add(name);
    return `{{runtime.${name}}}`;
  });
}

/** Extract a raw URL string from Postman's string-or-object url field. */
function extractUrl(urlField: unknown, seen: Set<string>): string | undefined {
  if (typeof urlField === 'string') return resolvePostmanVars(urlField, seen);
  const obj = asObject(urlField);
  if (obj === undefined) return undefined;
  if (typeof obj['raw'] === 'string') return resolvePostmanVars(obj['raw'], seen);
  // Reconstruct from host[] + path[] if `raw` is absent.
  const host = Array.isArray(obj['host']) ? (obj['host'] as unknown[]).join('.') : '';
  const path = Array.isArray(obj['path']) ? (obj['path'] as unknown[]).join('/') : '';
  if (!host && !path) return undefined;
  const combined = `${host}${path ? `/${path}` : ''}`;
  return resolvePostmanVars(combined, seen);
}

/** Parse a Postman request body into a JSON value or a raw string. */
function extractBody(
  bodyField: unknown,
  seen: Set<string>,
): { body?: unknown; bodyRaw?: string; warning?: string } {
  const body = asObject(bodyField);
  if (body === undefined) return {};
  const mode = body['mode'];
  if (mode === 'raw' && typeof body['raw'] === 'string') {
    const resolved = resolvePostmanVars(body['raw'], seen);
    const trimmed = resolved.trim();
    if (trimmed.length === 0) return {};
    if (/^[[{]/.test(trimmed)) {
      try {
        return { body: JSON.parse(resolved) as unknown };
      } catch {
        return { bodyRaw: resolved, warning: 'raw body looked like JSON but failed to parse; kept as raw text' };
      }
    }
    return { bodyRaw: resolved };
  }
  if (mode === 'urlencoded' || mode === 'formdata') {
    return { warning: `body mode '${mode}' is not imported (only raw/JSON bodies are supported)` };
  }
  return {};
}

type PendingEndpoint = { groupId: string; groupName: string; endpoint: Endpoint };

/**
 * Recurse the Postman item tree. Folders (items that themselves contain an
 * `item` array) become groups; requests are leaf items. The nearest enclosing
 * folder name is used as the group id; top-level requests fall under a group
 * derived from the collection name.
 */
function walkItems(
  items: unknown,
  groupLabel: string,
  ctx: {
    out: PendingEndpoint[];
    seenVars: Set<string>;
    authHeaders: Set<string>;
    droppedHeaders: Set<string>;
    baseUrls: Set<string>;
    warnings: string[];
  },
): void {
  if (!Array.isArray(items)) return;

  for (const itemRaw of items) {
    const item = asObject(itemRaw);
    if (item === undefined) continue;

    // Folder node: recurse with its name as the new group label.
    if (Array.isArray(item['item'])) {
      const folderName = typeof item['name'] === 'string' ? item['name'] : groupLabel;
      walkItems(item['item'], folderName, ctx);
      continue;
    }

    // Request node.
    const request = asObject(item['request']);
    if (request === undefined) continue;

    const method = toHttpMethod(typeof request['method'] === 'string' ? request['method'] : undefined);
    if (method === undefined) {
      ctx.warnings.push(`Request '${String(item['name'] ?? 'unnamed')}': unsupported method, skipped.`);
      continue;
    }

    const rawUrl = extractUrl(request['url'], ctx.seenVars);
    if (rawUrl === undefined) {
      ctx.warnings.push(`Request '${String(item['name'] ?? 'unnamed')}': missing url, skipped.`);
      continue;
    }

    // Determine path. Postman urls may be absolute or already templated.
    const split = splitUrl(rawUrl);
    let path: string;
    if (split !== undefined) {
      path = split.path;
      ctx.baseUrls.add(split.baseUrl);
    } else {
      // Relative/templated url — keep as-is, ensuring a leading slash.
      path = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
    }

    // Header triage (headers are not persisted on Endpoint).
    const headers = request['header'];
    if (Array.isArray(headers)) {
      for (const hRaw of headers) {
        const h = asObject(hRaw);
        const key = typeof h?.['key'] === 'string' ? h['key'] : undefined;
        if (key === undefined) continue;
        const lower = key.toLowerCase();
        if (AUTH_HEADERS.has(lower)) ctx.authHeaders.add(key);
        else if (VOLATILE_HEADERS.has(lower)) ctx.droppedHeaders.add(key);
        else ctx.droppedHeaders.add(key);
      }
    }

    const name = typeof item['name'] === 'string' && item['name'].length > 0
      ? item['name']
      : `${method} ${path}`;

    const endpoint: Endpoint = {
      id: endpointId(method, path),
      name,
      method,
      path,
    };

    const parsedBody = extractBody(request['body'], ctx.seenVars);
    if (parsedBody.body !== undefined) endpoint.body = parsedBody.body;
    if (parsedBody.bodyRaw !== undefined) endpoint.bodyRaw = parsedBody.bodyRaw;
    if (parsedBody.warning !== undefined) {
      ctx.warnings.push(`Request '${name}': ${parsedBody.warning}.`);
    }

    const groupId = slugify(groupLabel);
    ctx.out.push({ groupId, groupName: groupLabel, endpoint });
  }
}

/**
 * Import a Postman Collection v2.1 document into a ProjectConfig.
 *
 * - Recurses the `item[]` tree; folders become groups (folder name → group id).
 * - Resolves `{{var}}` tokens to shadowdiff `{{runtime.var}}` tokens so they
 *   remain template-driven (dotted tokens like `{{runtime.x}}` are preserved).
 * - Maps method/url/body; drops headers (no Endpoint header field) and flags
 *   auth headers as warnings.
 * - Postman has no recorded response status, so `expectedStatusCode` is left
 *   unset (it defaults at run time).
 */
export function importPostman(raw: unknown, opts: ImportOptions = {}): ImportResult {
  const warnings: string[] = [];
  const root = asObject(raw);
  const info = asObject(root?.['info']);
  if (root === undefined || !Array.isArray(root['item'])) {
    throw new Error('Invalid Postman collection: expected an `item` array.');
  }

  const collectionName = typeof info?.['name'] === 'string' ? info['name'] : (opts.name ?? 'imported');

  const ctx = {
    out: [] as PendingEndpoint[],
    seenVars: new Set<string>(),
    authHeaders: new Set<string>(),
    droppedHeaders: new Set<string>(),
    baseUrls: new Set<string>(),
    warnings,
  };

  walkItems(root['item'], collectionName, ctx);

  const groups = groupEndpoints(ctx.out);

  const baseUrl = opts.baseUrl ?? ctx.baseUrls.values().next().value ?? 'https://example.com';
  if (ctx.baseUrls.size > 1) {
    warnings.push(
      `Multiple base URLs seen (${Array.from(ctx.baseUrls).join(', ')}); used ${baseUrl}.`,
    );
  }
  if (ctx.seenVars.size > 0) {
    warnings.push(
      `Postman {{variables}} were rewritten to {{runtime.*}} tokens: ` +
        `${Array.from(ctx.seenVars).map((v) => `${v}→runtime.${v}`).join(', ')}. ` +
        `Wire them up via captures or environment secrets.`,
    );
  }
  if (ctx.authHeaders.size > 0) {
    warnings.push(
      `Auth headers detected (${Array.from(ctx.authHeaders).join(', ')}); configure environment.auth manually.`,
    );
  }
  if (ctx.droppedHeaders.size > 0) {
    warnings.push(
      `Request headers are not part of the Endpoint schema and were dropped: ` +
        `${Array.from(ctx.droppedHeaders).slice(0, 12).join(', ')}` +
        `${ctx.droppedHeaders.size > 12 ? ', …' : ''}.`,
    );
  }
  warnings.push('Postman collections carry no response status; expectedStatusCode left unset.');

  return {
    config: {
      name: opts.name ?? collectionName,
      environments: buildEnvironments(baseUrl),
      groups: groups.map((g) => g.id),
    },
    groups,
    warnings,
  };
}
