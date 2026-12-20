import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import type { Server } from "bun";
import { extractJsonPath, runGroup } from "../src/orchestrator.js";
import type { JsonValue } from "../src/diff.js";
import type { EndpointGroup, Environment } from "../src/schema.js";

describe("extractJsonPath — filter expressions", () => {
  const arr: JsonValue = [
    { name: "Alice", id: 7 },
    { name: "Bob", id: 9 },
  ];
  // A distinctive fallback sentinel so we can assert we did NOT fall back.
  const fallback = "__FELL_BACK__";

  test("filter + extract + pipe index selects the matching element's property", () => {
    expect(extractJsonPath(arr, "[?(@.name == 'Alice')].id | [0]", fallback)).toBe(7);
    expect(extractJsonPath(arr, "[?(@.name == 'Bob')].id | [0]", fallback)).toBe(9);
  });

  test("does NOT fall back to the whole body when a match exists", () => {
    const result = extractJsonPath(arr, "[?(@.name == 'Alice')].id | [0]", fallback);
    expect(result).not.toBe(fallback);
    expect(result).not.toEqual(arr);
  });

  test("double-quoted string literal", () => {
    expect(extractJsonPath(arr, '[?(@.name == "Bob")].id | [0]', fallback)).toBe(9);
  });

  test("numeric equality comparison", () => {
    expect(extractJsonPath(arr, "[?(@.id == 9)].name | [0]", fallback)).toBe("Bob");
  });

  test("bare filter without pipe extracts first match's property", () => {
    expect(extractJsonPath(arr, "[?(@.name == 'Alice')].id", fallback)).toBe(7);
  });

  test("bare filter without extract returns the matched element", () => {
    expect(extractJsonPath(arr, "[?(@.name == 'Bob')]", fallback)).toEqual({ name: "Bob", id: 9 });
  });

  test("no match returns the fallback", () => {
    expect(extractJsonPath(arr, "[?(@.name == 'Nobody')].id | [0]", fallback)).toBe(fallback);
  });

  test("pipe index selects the Nth match among multiple", () => {
    const dups: JsonValue = [
      { kind: "x", id: 1 },
      { kind: "x", id: 2 },
      { kind: "y", id: 3 },
    ];
    expect(extractJsonPath(dups, "[?(@.kind == 'x')].id | [0]", fallback)).toBe(1);
    expect(extractJsonPath(dups, "[?(@.kind == 'x')].id | [1]", fallback)).toBe(2);
  });

  test("filter on a non-array body returns the fallback", () => {
    expect(extractJsonPath({ name: "Alice" }, "[?(@.name == 'Alice')].id | [0]", fallback)).toBe(fallback);
  });
});

// A loopback server returning an array body, used to prove the filter is wired
// through captureMap during a real run (and no longer falls back to the body).
let server: Server<undefined>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch() {
      return Response.json([
        { name: "Alice", id: 7 },
        { name: "Bob", id: 9 },
      ]);
    },
  });
});

afterAll(() => {
  server.stop(true);
});

function env(name: string): Environment {
  return { name, baseUrl: `http://localhost:${server.port}`, auth: { type: "querystring", params: {} } } as Environment;
}

describe("runGroup — captureMap filter resolution", () => {
  test("captureMap filter selects the matched element, not the whole body", async () => {
    const group = {
      id: "g",
      endpoints: [
        {
          id: "list",
          name: "list",
          method: "GET",
          path: "/list",
          captureMap: { bobId: "[?(@.name == 'Bob')].id | [0]" },
        },
      ],
    } as unknown as EndpointGroup;

    const result = await runGroup("run-jsonpath", group, env("a"), env("b"));
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.status).toBe("pass");
    expect(result.capturedRuntimeA["list-bobId"]).toBe(9);
    // Prove it did not fall back to the whole array body.
    expect(Array.isArray(result.capturedRuntimeA["list-bobId"])).toBe(false);
  });
});

describe("runGroup — fileUpload escalation", () => {
  test("a fileUpload endpoint surfaces as needs-human and is not silently skipped", async () => {
    const group = {
      id: "g",
      endpoints: [
        {
          id: "upload-doc",
          name: "upload document",
          method: "POST",
          path: "/upload",
          fileUpload: true,
        },
      ],
    } as unknown as EndpointGroup;

    const result = await runGroup("run-upload", group, env("a"), env("b"));

    // It must appear in the results — not vanish.
    expect(result.results).toHaveLength(1);
    const r = result.results[0]!;
    expect(r.endpointId).toBe("upload-doc");
    expect(r.status).toBe("needs-human");
    expect(r.reason).toBe("fileUpload endpoints require manual verification");
    // Not counted as pass/fail/error.
    expect(result.passCount).toBe(0);
    expect(result.failCount).toBe(0);
    expect(result.errorCount).toBe(0);
  });

  test("fileUpload endpoints coexist with normal endpoints in one run", async () => {
    const group = {
      id: "g",
      endpoints: [
        { id: "list", name: "list", method: "GET", path: "/list" },
        { id: "upload-doc", name: "upload", method: "POST", path: "/upload", fileUpload: true },
      ],
    } as unknown as EndpointGroup;

    const result = await runGroup("run-mixed", group, env("a"), env("b"));
    expect(result.results).toHaveLength(2);
    const upload = result.results.find((x) => x.endpointId === "upload-doc");
    expect(upload?.status).toBe("needs-human");
    const list = result.results.find((x) => x.endpointId === "list");
    expect(list?.status).toBe("pass");
  });
});
