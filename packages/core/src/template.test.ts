import { describe, test, expect } from "bun:test";
import { resolveTemplate } from "../src/template.js";
import { TemplateResolutionError } from "../src/errors.js";

describe("resolveTemplate", () => {
  test("passes through plain strings", () => {
    expect(resolveTemplate("/api/users", {})).toBe("/api/users");
  });

  test("resolves {{runtime.key}}", () => {
    expect(resolveTemplate("/api/users/{{runtime.id}}", { id: "42" })).toBe(
      "/api/users/42",
    );
  });

  test("resolves nested {{runtime.a.b}}", () => {
    expect(
      resolveTemplate("{{runtime.user.id}}", { user: { id: "99" } }),
    ).toBe("99");
  });

  test("resolves multiple tokens in one string", () => {
    expect(
      resolveTemplate("{{runtime.a}}/{{runtime.b}}", { a: "x", b: "y" }),
    ).toBe("x/y");
  });

  test("{{guid}} produces a UUID", () => {
    const result = resolveTemplate("{{guid}}", {});
    expect(result).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  test("two {{guid}} tokens produce different values", () => {
    const result = resolveTemplate("{{guid}}-{{guid}}", {});
    const [a, b] = result.split("-").reduce<[string, string]>(
      (acc, _, i, arr) => {
        if (i === 4) acc[0] = arr.slice(0, 5).join("-");
        if (i === 9) acc[1] = arr.slice(5).join("-");
        return acc;
      },
      ["", ""],
    );
    expect(a).not.toBe(b);
  });

  test("{{date:+0d:iso}} returns ISO string", () => {
    const result = resolveTemplate("{{date:+0d:iso}}", {});
    expect(() => new Date(result)).not.toThrow();
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test("{{date:+0d:date}} returns YYYY-MM-DD", () => {
    const result = resolveTemplate("{{date:+0d:date}}", {});
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("throws TemplateResolutionError for missing runtime key", () => {
    expect(() => resolveTemplate("{{runtime.missing}}", {})).toThrow(
      TemplateResolutionError,
    );
  });

  test("throws TemplateResolutionError for unknown token", () => {
    expect(() => resolveTemplate("{{bogus}}", {})).toThrow(
      TemplateResolutionError,
    );
  });

  test("coerces numeric runtime values to string", () => {
    expect(resolveTemplate("{{runtime.count}}", { count: 5 })).toBe("5");
  });
});
