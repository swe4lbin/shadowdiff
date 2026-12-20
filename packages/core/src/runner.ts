import type { Endpoint, Environment } from "./schema.js";
import type { Session } from "./session.js";
import type { JsonValue } from "./diff.js";
import { resolveTemplate } from "./template.js";

export type RequestResult = {
  statusCode: number;
  body: JsonValue | null;
  headers: Record<string, string>;
  durationMs: number;
  error?: string;
};

function buildQueryString(params: Record<string, string>): string {
  const entries = Object.entries(params);
  if (entries.length === 0) return "";
  return "?" + entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

function resolveRecord(
  record: Record<string, string> | undefined,
  runtime: Record<string, unknown>,
): Record<string, string> {
  if (!record) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = resolveTemplate(v, runtime);
  }
  return out;
}

function buildHeaders(
  session: Session,
  hasBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = { ...session.headers };
  if (hasBody) {
    headers["Content-Type"] = "application/json";
  }
  if (Object.keys(session.cookies).length > 0) {
    headers["Cookie"] = Object.entries(session.cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
  return headers;
}

function buildUrl(
  baseUrl: string,
  baseRoute: string | undefined,
  resolvedPath: string,
  queryParams: Record<string, string>,
): string {
  const base = baseUrl.replace(/\/$/, "");
  const route = baseRoute ? `/${baseRoute.replace(/^\//, "").replace(/\/$/, "")}` : "";
  const path = resolvedPath.startsWith("/") ? resolvedPath : `/${resolvedPath}`;
  const url = `${base}${route}${path}`;
  return url + buildQueryString(queryParams);
}

function resolveBody(
  endpoint: Endpoint,
  runtime: Record<string, unknown>,
): { body: string | undefined; hasBody: boolean } {
  if (endpoint.bodyRaw !== undefined) {
    return { body: resolveTemplate(endpoint.bodyRaw, runtime), hasBody: true };
  }
  if (endpoint.body !== undefined) {
    return { body: JSON.stringify(resolveBodyValue(endpoint.body, runtime)), hasBody: true };
  }
  return { body: undefined, hasBody: false };
}

function resolveBodyValue(value: unknown, runtime: Record<string, unknown>): unknown {
  if (typeof value === "string") return resolveTemplate(value, runtime);
  if (Array.isArray(value)) return value.map((v) => resolveBodyValue(v, runtime));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveBodyValue(v, runtime);
    }
    return out;
  }
  return value;
}

export async function runEndpoint(
  endpoint: Endpoint,
  environment: Environment,
  runtime: Record<string, unknown>,
  session: Session,
  baseRoute?: string,
  timeoutMs?: number,
): Promise<RequestResult> {
  const resolvedPathParams = resolveRecord(endpoint.pathParameters, runtime);
  let resolvedPath = resolveTemplate(endpoint.path, runtime);
  for (const [k, v] of Object.entries(resolvedPathParams)) {
    resolvedPath = resolvedPath.replace(`{${k}}`, encodeURIComponent(v));
  }

  const resolvedQuery = resolveRecord(endpoint.queryParameters, runtime);
  const { body: resolvedBody, hasBody } = resolveBody(endpoint, runtime);

  const headers = buildHeaders(session, hasBody);
  const allQuery = { ...resolvedQuery, ...session.queryParams };
  const url = buildUrl(
    environment.baseUrl,
    baseRoute,
    resolvedPath,
    allQuery,
  );

  const start = performance.now();
  try {
    const response = await fetch(url, {
      method: endpoint.method,
      headers,
      body: resolvedBody,
      tls: { rejectUnauthorized: false },
      ...(timeoutMs !== undefined && timeoutMs > 0
        ? { signal: AbortSignal.timeout(timeoutMs) }
        : {}),
    });

    const durationMs = performance.now() - start;
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    let body: JsonValue | null = null;
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      try {
        body = (await response.json()) as JsonValue;
      } catch {
        body = null;
      }
    } else {
      const text = await response.text();
      body = text.length > 0 ? text : null;
    }

    return {
      statusCode: response.status,
      body,
      headers: responseHeaders,
      durationMs,
    };
  } catch (err) {
    const durationMs = performance.now() - start;
    // AbortSignal.timeout() rejects with a DOMException named "TimeoutError".
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    const error = isTimeout
      ? `request timed out after ${timeoutMs}ms`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      statusCode: 0,
      body: null,
      headers: {},
      durationMs,
      error,
    };
  }
}
