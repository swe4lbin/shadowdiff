import type { Endpoint } from '@shadowdiff/core';
import type { ImportOptions, ImportResult } from './types.js';
import {
  AUTH_HEADERS,
  buildEnvironments,
  endpointId,
  firstPathSegment,
  groupEndpoints,
  splitUrl,
  toHttpMethod,
  VOLATILE_HEADERS,
} from './shared.js';

// --- Minimal HAR shape (only the bits we read) ------------------------------

type HarHeader = { name?: unknown; value?: unknown };

type HarPostData = { mimeType?: unknown; text?: unknown };

type HarRequest = {
  method?: unknown;
  url?: unknown;
  headers?: unknown;
  postData?: unknown;
};

type HarResponse = { status?: unknown };

type HarEntry = { request?: unknown; response?: unknown };

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readHeaders(raw: unknown): Array<{ name: string; value: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ name: string; value: string }> = [];
  for (const item of raw as HarHeader[]) {
    if (typeof item?.name === 'string' && typeof item.value === 'string') {
      out.push({ name: item.name, value: item.value });
    }
  }
  return out;
}

/**
 * Import an HTTP Archive (.har) document into a ProjectConfig.
 *
 * - Reads `log.entries[]`, taking each entry's request method + url.
 * - Splits the url into an environment baseUrl (scheme+host) and a path.
 * - Drops volatile headers (Cookie, Host, Content-Length, Date, …) and flags
 *   auth-bearing headers (Authorization, X-Api-Key, …) as warnings — the
 *   Endpoint schema has no header field, so headers are not persisted.
 * - Parses a JSON request body into `body`; keeps non-JSON bodies as `bodyRaw`.
 * - Maps the response status to `expectedStatusCode`.
 * - Deduplicates identical method+path pairs.
 * - Groups endpoints by their first path segment.
 */
export function importHar(raw: unknown, opts: ImportOptions = {}): ImportResult {
  const warnings: string[] = [];
  const root = asObject(raw);
  const log = asObject(root?.['log']);
  const entriesRaw = log?.['entries'];

  if (!Array.isArray(entriesRaw)) {
    throw new Error('Invalid HAR: expected `log.entries` to be an array.');
  }

  const collected: Array<{ groupId: string; groupName: string; endpoint: Endpoint }> = [];
  const baseUrls = new Set<string>();
  const droppedHeaders = new Set<string>();
  const authHeaders = new Set<string>();
  let entryIndex = 0;

  for (const entryRaw of entriesRaw) {
    entryIndex += 1;
    const entry = entryRaw as HarEntry;
    const request = asObject(entry.request) as HarRequest | undefined;
    const response = asObject(entry.response) as HarResponse | undefined;
    if (request === undefined) {
      warnings.push(`Entry #${entryIndex}: missing request, skipped.`);
      continue;
    }

    const method = toHttpMethod(typeof request.method === 'string' ? request.method : undefined);
    if (method === undefined) {
      warnings.push(`Entry #${entryIndex}: unsupported or missing HTTP method, skipped.`);
      continue;
    }

    const url = typeof request.url === 'string' ? request.url : undefined;
    if (url === undefined) {
      warnings.push(`Entry #${entryIndex}: missing request url, skipped.`);
      continue;
    }
    const split = splitUrl(url);
    if (split === undefined) {
      warnings.push(`Entry #${entryIndex}: url is not absolute (${url}), skipped.`);
      continue;
    }
    baseUrls.add(split.baseUrl);

    // Header triage: classify auth vs volatile vs dropped (none are persisted).
    for (const header of readHeaders(request.headers)) {
      const lower = header.name.toLowerCase();
      if (AUTH_HEADERS.has(lower)) authHeaders.add(header.name);
      else if (VOLATILE_HEADERS.has(lower)) droppedHeaders.add(header.name);
      else droppedHeaders.add(header.name);
    }

    const endpoint: Endpoint = {
      id: endpointId(method, split.path),
      name: `${method} ${split.path}`,
      method,
      path: split.path,
    };

    // Request body.
    const postData = asObject(request.postData) as HarPostData | undefined;
    if (postData !== undefined && typeof postData.text === 'string' && postData.text.length > 0) {
      const mime = typeof postData.mimeType === 'string' ? postData.mimeType : '';
      if (mime.includes('json') || /^[[{]/.test(postData.text.trim())) {
        try {
          endpoint.body = JSON.parse(postData.text) as unknown;
        } catch {
          endpoint.bodyRaw = postData.text;
          warnings.push(`Entry #${entryIndex}: body declared JSON but failed to parse; kept as raw.`);
        }
      } else {
        endpoint.bodyRaw = postData.text;
      }
    }

    // Expected status.
    if (response !== undefined && typeof response.status === 'number' && response.status > 0) {
      endpoint.expectedStatusCode = response.status;
    }

    collected.push({
      groupId: firstPathSegment(split.path),
      groupName: firstPathSegment(split.path),
      endpoint,
    });
  }

  const groups = groupEndpoints(collected);

  // Pick a base url for the environments.
  const baseUrl = opts.baseUrl ?? baseUrls.values().next().value ?? 'https://example.com';
  if (baseUrls.size > 1) {
    warnings.push(
      `Multiple base URLs seen (${Array.from(baseUrls).join(', ')}); used ${baseUrl}. ` +
        `Set the right baseUrl per environment manually.`,
    );
  }
  if (authHeaders.size > 0) {
    warnings.push(
      `Auth headers detected (${Array.from(authHeaders).join(', ')}). ` +
        `Configure environment.auth manually — credentials were not imported.`,
    );
  }
  if (droppedHeaders.size > 0) {
    warnings.push(
      `Request headers are not part of the Endpoint schema and were dropped: ` +
        `${Array.from(droppedHeaders).slice(0, 12).join(', ')}` +
        `${droppedHeaders.size > 12 ? ', …' : ''}.`,
    );
  }

  const totalEndpoints = groups.reduce((n, g) => n + g.endpoints.length, 0);
  if (totalEndpoints === 0) {
    warnings.push('No usable entries found in HAR — produced an empty config.');
  }

  return {
    config: {
      name: opts.name ?? 'imported',
      environments: buildEnvironments(baseUrl),
      groups: groups.map((g) => g.id),
    },
    groups,
    warnings,
  };
}
