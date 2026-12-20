import type { Endpoint, EndpointGroup, Environment, HttpMethod } from '@shadowdiff/core';

const HTTP_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

/** Headers that are volatile/transport-level and should never be persisted. */
export const VOLATILE_HEADERS: ReadonlySet<string> = new Set([
  'cookie',
  'set-cookie',
  'host',
  'content-length',
  'date',
  'connection',
  'accept-encoding',
  'user-agent',
  'postman-token',
  'cache-control',
  'pragma',
]);

/** Header names that indicate authentication and should drive auth detection. */
export const AUTH_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'api-key',
  'x-auth-token',
]);

/** Normalize an arbitrary string into a valid shadowdiff method, or undefined. */
export function toHttpMethod(raw: string | undefined): HttpMethod | undefined {
  if (raw === undefined) return undefined;
  const upper = raw.trim().toUpperCase();
  return HTTP_METHODS.has(upper) ? (upper as HttpMethod) : undefined;
}

/** Build a stable, filesystem-safe id from a method + path pair. */
export function endpointId(method: string, path: string): string {
  const slug = path
    .replace(/[^a-zA-Z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `${method.toLowerCase()}-${slug || 'root'}`;
}

/** Slugify any label into a group id. */
export function slugify(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'group';
}

/**
 * The first non-empty path segment, used as a default grouping key.
 * `/users/42/orders` → `users`, `/` → `root`.
 */
export function firstPathSegment(path: string): string {
  const clean = path.split('?')[0] ?? path;
  const segments = clean.split('/').filter(Boolean);
  const first = segments[0];
  if (first === undefined) return 'root';
  // A leading {param} or :param is a poor group name — fall back.
  if (/^[{:]/.test(first)) return 'root';
  return slugify(first);
}

/**
 * Split an absolute URL into { baseUrl, path }. The base is scheme + host
 * (+ port); the path keeps its query string. Returns undefined if the input
 * is not an absolute URL.
 */
export function splitUrl(rawUrl: string): { baseUrl: string; path: string } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const path = `${parsed.pathname}${parsed.search}` || '/';
  return { baseUrl: parsed.origin, path };
}

/**
 * Build two parity environments (old/new) from a detected base url.
 * baseUrl must be a valid URL — the core schema enforces `.url()`.
 */
export function buildEnvironments(baseUrl: string): Environment[] {
  const base: Omit<Environment, 'name'> = {
    baseUrl,
    auth: { type: 'custom', script: '<fill-in>' },
  };
  return [
    { name: 'old', ...base },
    { name: 'new', ...base },
  ];
}

/**
 * Assemble endpoints into EndpointGroups keyed by `groupKey(endpoint)`.
 * Within a group, duplicate `method path` pairs are dropped (first wins).
 * Group insertion order is preserved.
 */
export function groupEndpoints(
  entries: Array<{ groupId: string; groupName: string; endpoint: Endpoint }>,
): EndpointGroup[] {
  const groups = new Map<string, EndpointGroup>();
  const seenPerGroup = new Map<string, Set<string>>();

  for (const { groupId, groupName, endpoint } of entries) {
    let group = groups.get(groupId);
    if (group === undefined) {
      group = { id: groupId, name: groupName, endpoints: [] };
      groups.set(groupId, group);
      seenPerGroup.set(groupId, new Set<string>());
    }
    const seen = seenPerGroup.get(groupId);
    if (seen === undefined) continue;
    const key = `${endpoint.method} ${endpoint.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    group.endpoints.push(endpoint);
  }

  return Array.from(groups.values());
}

/** True when a string is a non-empty trimmed value. */
export function isNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
