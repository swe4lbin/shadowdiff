import { describe, test, expect } from "bun:test";
import { diffStructural, diffValue, getStructure } from "../src/diff.js";
import type { JsonValue } from "../src/diff.js";

describe("getStructure", () => {
  test("null", () => expect(getStructure(null)).toBe("null"));
  test("string", () => expect(getStructure("hello")).toBe("string"));
  test("number", () => expect(getStructure(42)).toBe("number"));
  test("boolean", () => expect(getStructure(true)).toBe("boolean"));
  test("empty array", () => expect(getStructure([])).toBe("array[]"));
  test("array of strings", () =>
    expect(getStructure(["a", "b"])).toBe("array[string]"));
  test("flat object", () =>
    expect(getStructure({ id: 1, name: "x" })).toBe(
      "{id:number,name:string}",
    ));
  test("nested object", () =>
    expect(getStructure({ user: { id: 1 } })).toBe("{user:{id:number}}"));
});

describe("diffStructural", () => {
  test("identical primitives pass", () => {
    expect(diffStructural("a", "b").pass).toBe(true);
  });

  test("same structure objects pass", () => {
    expect(diffStructural({ id: 1 }, { id: 2 }).pass).toBe(true);
  });

  test("field dropped by new API is flagged missing", () => {
    // a = OLD, b = NEW. "name" is in old but not new → the new API dropped it.
    const result = diffStructural({ id: 1, name: "x" }, { id: 1 });
    expect(result.pass).toBe(false);
    expect(result.differences.some((d) => d.kind === "missing")).toBe(true);
  });

  test("field added by new API is flagged extra without allowSuperset", () => {
    // a = OLD, b = NEW. "extra" is in new but not old → the new API added it.
    const result = diffStructural({ id: 1 }, { id: 1, extra: "x" });
    expect(result.pass).toBe(false);
    expect(result.differences.some((d) => d.kind === "extra")).toBe(true);
  });

  test("field added by new API passes with allowSuperset", () => {
    expect(diffStructural({ id: 1 }, { id: 1, extra: "x" }, true).pass).toBe(
      true,
    );
  });

  test("type mismatch fails", () => {
    const result = diffStructural({ id: "1" }, { id: 1 });
    expect(result.pass).toBe(false);
    expect(result.differences.some((d) => d.kind === "type_mismatch")).toBe(
      true,
    );
  });

  test("null vs missing treated as equivalent at property level", () => {
    expect(diffStructural({ id: 1, name: null }, { id: 1 }).pass).toBe(true);
  });

  test("array structure compared on item type", () => {
    const result = diffStructural(
      { items: [{ id: 1 }] },
      { items: [{ id: "x" }] },
    );
    expect(result.pass).toBe(false);
  });
});

describe("diffValue", () => {
  const noRules = {};

  test("identical values pass", () => {
    expect(diffValue({ a: 1 }, { a: 1 }, noRules).pass).toBe(true);
  });

  test("different values fail", () => {
    expect(diffValue({ a: 1 }, { a: 2 }, noRules).pass).toBe(false);
  });

  test("field added by new API fails value diff without allowSuperset", () => {
    // a = OLD, b = NEW. "extra" is in new but not old.
    const result = diffValue({ id: 1 }, { id: 1, extra: "x" }, noRules);
    expect(result.pass).toBe(false);
    expect(result.differences.some((d) => d.kind === "extra")).toBe(true);
  });

  test("field added by new API passes value diff with allowSuperset", () => {
    expect(diffValue({ id: 1 }, { id: 1, extra: "x" }, noRules, true).pass).toBe(true);
  });

  test("allowSuperset does not mask a field the new API dropped", () => {
    // a = OLD, b = NEW. "name" present in old, absent in new — superset only
    // permits ADDED fields, never silences a regression.
    const result = diffValue({ id: 1, name: "x" }, { id: 1 }, noRules, true);
    expect(result.pass).toBe(false);
    expect(result.differences.some((d) => d.kind === "missing")).toBe(true);
  });

  test("allowSuperset still fails on a changed value of a shared field", () => {
    expect(diffValue({ id: 1, x: 2 }, { id: 1, x: 3, extra: "y" }, noRules, true).pass).toBe(false);
  });

  test("ignored path is skipped", () => {
    const result = diffValue(
      { a: 1, ts: "2024-01-01" },
      { a: 1, ts: "2024-12-31" },
      { ignore: [{ path: "ts" }] },
    );
    expect(result.pass).toBe(true);
  });

  test("masked path compares placeholder not value", () => {
    const result = diffValue(
      { id: 1, secret: "abc" },
      { id: 1, secret: "xyz" },
      { mask: ["secret"] },
    );
    expect(result.pass).toBe(true);
  });

  test("numeric tolerance within epsilon passes", () => {
    const result = diffValue(
      { score: 1.001 },
      { score: 1.002 },
      { tolerance: [{ path: "score", type: "numeric", epsilon: 0.01 }] },
    );
    expect(result.pass).toBe(true);
  });

  test("numeric tolerance outside epsilon fails", () => {
    const result = diffValue(
      { score: 1.0 },
      { score: 2.0 },
      { tolerance: [{ path: "score", type: "numeric", epsilon: 0.01 }] },
    );
    expect(result.pass).toBe(false);
  });

  test("ordering rule treats arrays as sets", () => {
    const a: JsonValue = { items: [1, 2, 3] };
    const b: JsonValue = { items: [3, 1, 2] };
    const result = diffValue(a, b, {
      ordering: [{ path: "items" }],
    });
    expect(result.pass).toBe(true);
  });
});

describe("diffStructural and diffValue agree on direction (regression)", () => {
  // Regression for the bug where the same nested field (e.g. formId) present in
  // only one side was labeled "missing" by structural mode and "extra" by value
  // mode, because the two functions used opposite a/b conventions.
  // Both callers pass (OLD, NEW); both must agree: in-old-not-new => missing,
  // in-new-not-old => extra.
  test("field only in NEW is 'extra' in BOTH modes", () => {
    const old = { form: { id: 1 } };
    const neu = { form: { id: 1, formId: 99 } };
    const s = diffStructural(old, neu);
    const v = diffValue(old, neu, {});
    const sf = s.differences.find((d) => d.path.endsWith("formId"));
    const vf = v.differences.find((d) => d.path.endsWith("formId"));
    expect(sf?.kind).toBe("extra");
    expect(vf?.kind).toBe("extra");
    expect(sf?.kind).toBe(vf?.kind); // never contradict each other
  });

  test("field only in OLD is 'missing' in BOTH modes", () => {
    const old = { form: { id: 1, formId: 99 } };
    const neu = { form: { id: 1 } };
    const s = diffStructural(old, neu);
    const v = diffValue(old, neu, {});
    const sf = s.differences.find((d) => d.path.endsWith("formId"));
    const vf = v.differences.find((d) => d.path.endsWith("formId"));
    expect(sf?.kind).toBe("missing");
    expect(vf?.kind).toBe("missing");
    expect(sf?.kind).toBe(vf?.kind);
  });
});
