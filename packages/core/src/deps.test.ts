import { describe, test, expect } from "bun:test";
import {
  extractDependencies,
  buildDependencyGraph,
  topoSort,
} from "../src/deps.js";
import { CircularDependencyError } from "../src/errors.js";
import type { Endpoint } from "../src/schema.js";

function ep(id: string, overrides: Partial<Endpoint> = {}): Endpoint {
  return {
    id,
    name: id,
    method: "GET",
    path: `/${id}`,
    ...overrides,
  };
}

describe("extractDependencies", () => {
  test("returns empty for endpoint with no refs", () => {
    const endpoints = [ep("a"), ep("b")];
    expect(extractDependencies(ep("a"), endpoints)).toEqual([]);
  });

  test("extracts path param runtime ref", () => {
    const create = ep("create-item");
    const get = ep("get-item", { path: "/items/{{runtime.create-item}}" });
    expect(extractDependencies(get, [create, get])).toContain("create-item");
  });

  test("extracts body runtime ref", () => {
    const create = ep("create-item");
    const update = ep("update-item", {
      method: "PUT",
      path: "/items/1",
      body: { id: "{{runtime.create-item}}" },
    });
    expect(extractDependencies(update, [create, update])).toContain(
      "create-item",
    );
  });

  test("respects explicit dependsOn", () => {
    const a = ep("a");
    const b = ep("b", { dependsOn: ["a"] });
    expect(extractDependencies(b, [a, b])).toContain("a");
  });

  test("deduplicates multiple refs to same endpoint", () => {
    const create = ep("create-item");
    const get = ep("get-item", {
      path: "/items/{{runtime.create-item}}",
      dependsOn: ["create-item"],
    });
    const deps = extractDependencies(get, [create, get]);
    expect(deps.filter((d) => d === "create-item")).toHaveLength(1);
  });
});

describe("topoSort", () => {
  test("single node with no deps", () => {
    const graph = buildDependencyGraph([ep("a")]);
    expect(topoSort(graph)).toEqual(["a"]);
  });

  test("a → b produces [a, b]", () => {
    const a = ep("a");
    const b = ep("b", { dependsOn: ["a"] });
    const graph = buildDependencyGraph([a, b]);
    const order = topoSort(graph);
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
  });

  test("chain a → b → c", () => {
    const a = ep("a");
    const b = ep("b", { dependsOn: ["a"] });
    const c = ep("c", { dependsOn: ["b"] });
    const graph = buildDependencyGraph([a, b, c]);
    const order = topoSort(graph);
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"));
  });

  test("throws CircularDependencyError on cycle", () => {
    const graph = new Map([
      ["a", ["b"]],
      ["b", ["a"]],
    ]);
    expect(() => topoSort(graph)).toThrow(CircularDependencyError);
  });

  test("diamond dependency resolves correctly", () => {
    const a = ep("a");
    const b = ep("b", { dependsOn: ["a"] });
    const c = ep("c", { dependsOn: ["a"] });
    const d = ep("d", { dependsOn: ["b", "c"] });
    const graph = buildDependencyGraph([a, b, c, d]);
    const order = topoSort(graph);
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("c"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("d"));
    expect(order.indexOf("c")).toBeLessThan(order.indexOf("d"));
  });
});
