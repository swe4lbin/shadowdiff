import { buildDependencyGraph, topoSort } from "./deps.js";
import { diffStructural, diffValue } from "./diff.js";
import { runEndpoint } from "./runner.js";
import { executeAuth } from "./auth.js";
import { emptySession } from "./session.js";
import type { EndpointGroup, Environment, ComparisonLevel } from "./schema.js";
import type { DiffResult } from "./diff.js";
import type { RequestResult } from "./runner.js";
import type { Session } from "./session.js";

import type { JsonValue } from "./diff.js";

// Path extractor for captureAs/captureMap values.
// Handles:
//   "id", "name"                              — simple key
//   "[0].id", "items[0].value"                — index + dot-notation
//   "[?(@.key == value)].prop | [0]"          — filter + first-match + prop
export function extractJsonPath(body: JsonValue | null, path: string, fallback: unknown): unknown {
  if (body === null || path === "") return fallback;

  // Filter expression: [?(@.prop == val)].extract | [N]
  // The `.extract` sub-path and the ` | [N]` index selector are both optional:
  //   [?(@.name == 'X')]               — the matching element(s)
  //   [?(@.name == 'X')].id            — a property of the first match
  //   [?(@.name == 'X')].id | [0]      — explicit index into the matches
  //   [?(@.age == 40)].id | [1]        — numeric comparison, second match
  const filterMatch = path.match(/^\[\?\(@\.(\w+)\s*==\s*([^)]+?)\)\](?:\.([^|]+?))?(?:\s*\|\s*\[(\d+)\])?$/);
  if (filterMatch) {
    const [, filterProp, rawVal, extractProp, indexStr] = filterMatch;
    if (!Array.isArray(body)) return fallback;

    // Parse the comparison value — strip surrounding quotes if a string literal.
    // Comparison is stringified on both sides, so numeric (== 40) and quoted
    // string (== 'X' / == "X") forms are both handled.
    const compareVal = rawVal?.trim().replace(/^['"]|['"]$/g, "");
    const index = parseInt(indexStr ?? "0", 10);

    const matches = (body as JsonValue[]).filter((item) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
      const val = (item as Record<string, unknown>)[filterProp ?? ""];
      return String(val) === compareVal;
    });

    const matched = matches[index];
    if (matched === undefined) return fallback;

    if (extractProp) {
      const subPath = extractProp.trim();
      return extractJsonPath(matched as JsonValue, subPath, fallback);
    }
    return matched;
  }

  // Standard dot/index notation
  const parts = path.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean);
  let current: unknown = body;
  for (const part of parts) {
    if (current === null || current === undefined) return fallback;
    if (typeof current === "object" && !Array.isArray(current)) {
      current = (current as Record<string, unknown>)[part];
    } else if (Array.isArray(current)) {
      const idx = parseInt(part, 10);
      if (isNaN(idx)) return fallback;
      current = current[idx];
    } else {
      return fallback;
    }
  }
  return current ?? fallback;
}

export type EndpointRunResult = {
  endpointId: string;
  status: "pass" | "fail" | "error" | "needs-human";
  diffResult: DiffResult;
  requestA: RequestResult;
  requestB: RequestResult;
  durationMs: number;
  /** Human-readable explanation for a `needs-human` escalation. Omitted otherwise. */
  reason?: string;
};

export type OrchestratorResult = {
  runId: string;
  groupId: string;
  results: EndpointRunResult[];
  passCount: number;
  failCount: number;
  errorCount: number;
  totalDurationMs: number;
  /** Captured runtime values — pass as seedRuntimeA/B to subsequent groups */
  capturedRuntimeA: Record<string, unknown>;
  capturedRuntimeB: Record<string, unknown>;
};

export type OrchestratorOptions = {
  defaultComparisonLevel?: ComparisonLevel;
  /** Global default for allowSuperset. Resolution order, most specific first:
   *  endpoint.allowSuperset → group.allowSuperset → this → false. Lets a whole
   *  run treat the new API as allowed to add fields without per-endpoint config. */
  defaultAllowSuperset?: boolean;
  onEndpointComplete?: (result: EndpointRunResult) => void;
  /** Pre-populate runtime with values from a previous run or external source.
   *  Useful for cross-group dependencies — seed with captured values from prerequisite groups. */
  seedRuntimeA?: Record<string, unknown>;
  seedRuntimeB?: Record<string, unknown>;
  /** Execute the two environments one after another instead of in parallel.
   *  Halves concurrent connection demand on a shared backend (e.g. a single
   *  SQL Server / connection pool serving both envs), avoiding pool-exhaustion
   *  timeouts on write-heavy groups. Default false (parallel) for speed. */
  sequential?: boolean;
  /** Per-endpoint request timeout (ms). When set, a single hung request is
   *  aborted and recorded as an error (statusCode 0) instead of blocking the
   *  whole group until an outer cap. Lets the remaining endpoints still run.
   *  Default undefined (no per-request timeout). */
  perEndpointTimeoutMs?: number;
};

/**
 * Runs a full parity check for a group against two environments.
 * Resolves endpoint execution order via dependency graph, executes each
 * endpoint against both environments, diffs the responses, and returns
 * a full result set.
 */
export async function runGroup(
  runId: string,
  group: EndpointGroup,
  envA: Environment,
  envB: Environment,
  options: OrchestratorOptions = {},
): Promise<OrchestratorResult> {
  const { defaultComparisonLevel = "structural", defaultAllowSuperset = false, onEndpointComplete, sequential = false, perEndpointTimeoutMs } = options;

  const graph = buildDependencyGraph(group.endpoints);
  const order = topoSort(graph);

  const sessionA = await executeAuth(envA);
  const sessionB = await executeAuth(envB);

  const runtimeA: Record<string, unknown> = { ...options.seedRuntimeA };
  const runtimeB: Record<string, unknown> = { ...options.seedRuntimeB };

  const results: EndpointRunResult[] = [];
  const start = Date.now();

  for (const endpointId of order) {
    const endpoint = group.endpoints.find((e) => e.id === endpointId);
    if (!endpoint) continue;

    const epStart = Date.now();

    // fileUpload endpoints cannot be exercised automatically (multipart bodies
    // are not synthesized). Rather than silently skipping them — which would
    // make them vanish from the results — escalate to an explicit needs-human
    // disposition so a human knows to verify them manually.
    if (endpoint.fileUpload === true) {
      const reason = "fileUpload endpoints require manual verification";
      const durationMs = Date.now() - epStart;
      const needsHumanResult: EndpointRunResult = {
        endpointId,
        status: "needs-human",
        diffResult: {
          pass: false,
          differences: [
            {
              path: "$",
              kind: "value_mismatch",
              expected: "automated verification",
              actual: reason,
            },
          ],
        },
        requestA: { statusCode: 0, body: null, headers: {}, durationMs },
        requestB: { statusCode: 0, body: null, headers: {}, durationMs },
        durationMs,
        reason,
      };
      results.push(needsHumanResult);
      onEndpointComplete?.(needsHumanResult);
      continue;
    }

    try {
      // sequential: run env A fully, then env B — halves concurrent
      // connection demand on a shared backend pool. parallel (default): fire both.
      let resA: Awaited<ReturnType<typeof runEndpoint>>;
      let resB: Awaited<ReturnType<typeof runEndpoint>>;
      if (sequential) {
        resA = await runEndpoint(endpoint, envA, runtimeA, sessionA, group.baseRoute, perEndpointTimeoutMs);
        resB = await runEndpoint(endpoint, envB, runtimeB, sessionB, group.baseRoute, perEndpointTimeoutMs);
      } else {
        [resA, resB] = await Promise.all([
          runEndpoint(endpoint, envA, runtimeA, sessionA, group.baseRoute, perEndpointTimeoutMs),
          runEndpoint(endpoint, envB, runtimeB, sessionB, group.baseRoute, perEndpointTimeoutMs),
        ]);
      }

      const level: ComparisonLevel = endpoint.comparisonLevel ?? defaultComparisonLevel;
      // allowSuperset resolution: per-endpoint overrides group default, which
      // overrides the run-wide global default, which overrides false. Lets a
      // migration intentionally enrich responses (add fields) without failing
      // parity — at whichever scope makes sense.
      const allowSuperset = endpoint.allowSuperset ?? group.allowSuperset ?? defaultAllowSuperset;
      const diffResult =
        level === "value"
          ? diffValue(resA.body, resB.body, endpoint.validationRules ?? {}, allowSuperset)
          : diffStructural(resA.body, resB.body, allowSuperset);

      // Status code check
      const expectedStatus = endpoint.expectedStatusCode;
      const statusDifferences: typeof diffResult.differences = [];

      if (expectedStatus !== undefined) {
        // Explicit expected status — both envs must match it
        if (resA.statusCode !== expectedStatus) {
          statusDifferences.push({ path: "$status.envA", kind: "value_mismatch", expected: String(expectedStatus), actual: String(resA.statusCode) });
        }
        if (resB.statusCode !== expectedStatus) {
          statusDifferences.push({ path: "$status.envB", kind: "value_mismatch", expected: String(expectedStatus), actual: String(resB.statusCode) });
        }
      } else if (resA.statusCode !== resB.statusCode) {
        // No expected status — both envs must return the same code
        statusDifferences.push({ path: "$status", kind: "value_mismatch", expected: String(resA.statusCode), actual: String(resB.statusCode) });
      }

      const finalDiff = statusDifferences.length > 0
        ? { pass: false, differences: [...diffResult.differences, ...statusDifferences] }
        : diffResult;

      const status = resA.error || resB.error ? "error" : finalDiff.pass ? "pass" : "fail";
      const durationMs = Date.now() - epStart;

      // Capture response for downstream endpoints.
      // captureAs: JSONPath — extract value and store under endpoint.id
      // captureMap: {localKey: JSONPath} — extract each and store under endpoint.id + "-" + localKey
      // Always also capture full body under endpoint.id as fallback
      runtimeA[endpoint.id] = resA.body;
      runtimeB[endpoint.id] = resB.body;

      if (endpoint.captureAs !== undefined) {
        runtimeA[endpoint.id] = extractJsonPath(resA.body, endpoint.captureAs, resA.body);
        runtimeB[endpoint.id] = extractJsonPath(resB.body, endpoint.captureAs, resB.body);
      }
      if (endpoint.captureMap !== undefined) {
        for (const [key, path] of Object.entries(endpoint.captureMap)) {
          runtimeA[`${endpoint.id}-${key}`] = extractJsonPath(resA.body, path, undefined);
          runtimeB[`${endpoint.id}-${key}`] = extractJsonPath(resB.body, path, undefined);
        }
      }

      const result: EndpointRunResult = {
        endpointId,
        status,
        diffResult: finalDiff,
        requestA: resA,
        requestB: resB,
        durationMs,
      };

      results.push(result);
      onEndpointComplete?.(result);
    } catch (err) {
      const durationMs = Date.now() - epStart;
      const errorResult: EndpointRunResult = {
        endpointId,
        status: "error",
        diffResult: {
          pass: false,
          differences: [
            {
              path: "$",
              kind: "value_mismatch",
              expected: "no error",
              actual: err instanceof Error ? err.message : String(err),
            },
          ],
        },
        requestA: { statusCode: 0, body: null, headers: {}, durationMs },
        requestB: { statusCode: 0, body: null, headers: {}, durationMs },
        durationMs,
      };
      results.push(errorResult);
      onEndpointComplete?.(errorResult);
    }
  }

  const totalDurationMs = Date.now() - start;

  return {
    runId,
    groupId: group.id,
    results,
    passCount: results.filter((r) => r.status === "pass").length,
    failCount: results.filter((r) => r.status === "fail").length,
    errorCount: results.filter((r) => r.status === "error").length,
    totalDurationMs,
    capturedRuntimeA: runtimeA,
    capturedRuntimeB: runtimeB,
  };
}

/**
 * Re-authenticates for both environments, returning fresh sessions.
 * Used when sessions expire mid-run.
 */
export async function refreshSessions(
  envA: Environment,
  envB: Environment,
): Promise<[Session, Session]> {
  return Promise.all([executeAuth(envA), executeAuth(envB)]);
}
