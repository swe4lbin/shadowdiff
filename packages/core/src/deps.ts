import { CircularDependencyError } from "./errors.js";
import type { Endpoint } from "./schema.js";

const RUNTIME_REF_RE = /\{\{runtime\.([^}]+)\}\}/g;

function extractRuntimeRefs(value: unknown): string[] {
  if (typeof value === "string") {
    const refs: string[] = [];
    let match: RegExpExecArray | null;
    RUNTIME_REF_RE.lastIndex = 0;
    while ((match = RUNTIME_REF_RE.exec(value)) !== null) {
      const key = match[1];
      if (key !== undefined) refs.push(key.split(".")[0] ?? key);
    }
    return refs;
  }

  if (Array.isArray(value)) {
    return value.flatMap((v) => extractRuntimeRefs(v));
  }

  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap((v) => extractRuntimeRefs(v));
  }

  return [];
}

function refsToEndpointIds(refs: string[], allEndpoints: Endpoint[]): string[] {
  const captureMap = new Map<string, string>();
  const idSet = new Set<string>();
  for (const ep of allEndpoints) {
    idSet.add(ep.id);
    if (ep.captureAs !== undefined) captureMap.set(ep.captureAs, ep.id);
  }
  const ids: string[] = [];
  for (const ref of refs) {
    const byCapture = captureMap.get(ref);
    if (byCapture !== undefined) { ids.push(byCapture); continue; }
    if (idSet.has(ref)) { ids.push(ref); continue; }
    // partial prefix match: "create-item-id" → "create-item"
    for (const ep of allEndpoints) {
      if (ref.startsWith(ep.id + "-") || ref.startsWith(ep.id + ".")) {
        ids.push(ep.id);
        break;
      }
    }
  }
  return ids;
}

export function extractDependencies(
  endpoint: Endpoint,
  allEndpoints: Endpoint[],
): string[] {
  const refs = [
    ...extractRuntimeRefs(endpoint.path),
    ...extractRuntimeRefs(endpoint.pathParameters),
    ...extractRuntimeRefs(endpoint.queryParameters),
    ...extractRuntimeRefs(endpoint.body),
    ...extractRuntimeRefs(endpoint.bodyRaw),
  ];

  const fromRefs = refsToEndpointIds(refs, allEndpoints);
  const explicit = endpoint.dependsOn ?? [];

  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of [...explicit, ...fromRefs]) {
    if (!seen.has(id) && id !== endpoint.id) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

export function buildDependencyGraph(
  endpoints: Endpoint[],
): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const ep of endpoints) {
    graph.set(ep.id, extractDependencies(ep, endpoints));
  }
  return graph;
}

export function topoSort(graph: Map<string, string[]>): string[] {
  const visited = new Set<string>();
  const inStack = new Set<string>();
  const result: string[] = [];

  function visit(id: string, path: string[]): void {
    if (inStack.has(id)) {
      const cycleStart = path.indexOf(id);
      throw new CircularDependencyError(
        `Circular dependency detected: ${path.slice(cycleStart).join(" → ")} → ${id}`,
        [...path.slice(cycleStart), id],
      );
    }
    if (visited.has(id)) return;

    inStack.add(id);
    path.push(id);

    for (const dep of graph.get(id) ?? []) {
      visit(dep, path);
    }

    path.pop();
    inStack.delete(id);
    visited.add(id);
    result.push(id);
  }

  for (const id of graph.keys()) {
    visit(id, []);
  }

  return result;
}
