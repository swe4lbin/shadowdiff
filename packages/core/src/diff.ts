import type { ValidationRules, ToleranceRule, OrderingRule } from "./schema.js";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [k: string]: JsonValue };

export type Difference = {
  path: string;
  kind: "missing" | "extra" | "type_mismatch" | "value_mismatch";
  expected?: string;
  actual?: string;
};

export type DiffResult = {
  pass: boolean;
  differences: Difference[];
};

function typeLabel(value: JsonValue): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  switch (typeof value) {
    case "string": return "string";
    case "number": return "number";
    case "boolean": return "boolean";
    default: return "object";
  }
}

export function getStructure(value: JsonValue, depth = 3): string {
  if (depth === 0) return typeLabel(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "array[]";
    return `array[${getStructure(value[0] as JsonValue, depth - 1)}]`;
  }
  if (value === null || typeof value !== "object") {
    return typeLabel(value);
  }
  const fields = Object.keys(value)
    .sort()
    .map((k) => `${k}:${getStructure((value as Record<string, JsonValue>)[k] as JsonValue, depth - 1)}`)
    .join(",");
  return `{${fields}}`;
}

function joinPath(base: string, key: string | number): string {
  if (base === "") return String(key);
  return typeof key === "number" ? `${base}[${key}]` : `${base}.${key}`;
}

function isNullish(v: JsonValue | undefined): boolean {
  return v === null || v === undefined;
}

function diffObjects(
  a: Record<string, JsonValue>,
  b: Record<string, JsonValue>,
  path: string,
  diffs: Difference[],
  allowSuperset: boolean,
): void {
  // Convention (matches diffValue): a = OLD / reference, b = NEW / candidate.
  // "missing" = present in old (a), absent in new (b) — a field the new API dropped.
  // "extra"   = present in new (b), absent in old (a) — a field the new API added.
  for (const key of Object.keys(a)) {
    const childPath = joinPath(path, key);
    if (!(key in b)) {
      // present in a (old) but absent in b (new); null in old ~ absent — equivalent
      if (isNullish(a[key])) continue;
      diffs.push({ path: childPath, kind: "missing", expected: typeLabel(a[key] as JsonValue) });
    } else {
      diffStructuralInto(a[key] as JsonValue, b[key] as JsonValue, childPath, diffs, allowSuperset);
    }
  }
  // Keys in new (b) not in old (a) — extra fields the new API added
  if (!allowSuperset) {
    for (const key of Object.keys(b)) {
      if (!(key in a)) {
        // null in b vs absent in a — treat as equivalent
        if (isNullish(b[key])) continue;
        diffs.push({ path: joinPath(path, key), kind: "extra", actual: typeLabel(b[key] as JsonValue) });
      }
    }
  }
}

function diffStructuralInto(
  a: JsonValue,
  b: JsonValue,
  path: string,
  diffs: Difference[],
  allowSuperset: boolean,
): void {
  // Both nullish — equivalent
  if (isNullish(a) && isNullish(b)) return;
  // One nullish, one not — only flag if the non-null side is a real value (not missing)
  if (isNullish(a) !== isNullish(b)) {
    // null vs non-null at value level — treated as equivalent for structural purposes
    return;
  }

  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) {
    diffs.push({ path, kind: "type_mismatch", expected: typeLabel(b), actual: typeLabel(a) });
    return;
  }

  if (aArr && bArr) {
    const aA = a as JsonValue[];
    const bA = b as JsonValue[];
    if (aA.length === 0 || bA.length === 0) return; // empty array — structure matches
    diffStructuralInto(aA[0] as JsonValue, bA[0] as JsonValue, joinPath(path, 0), diffs, allowSuperset);
    return;
  }

  if (typeof a !== typeof b) {
    diffs.push({ path, kind: "type_mismatch", expected: typeLabel(b), actual: typeLabel(a) });
    return;
  }

  if (typeof a === "object" && a !== null && b !== null) {
    diffObjects(
      a as Record<string, JsonValue>,
      b as Record<string, JsonValue>,
      path,
      diffs,
      allowSuperset,
    );
  }
}

export function diffStructural(
  a: JsonValue,
  b: JsonValue,
  allowSuperset = false,
): DiffResult {
  const differences: Difference[] = [];
  diffStructuralInto(a, b, "", differences, allowSuperset);
  return { pass: differences.length === 0, differences };
}

function getAtPath(obj: JsonValue, path: string): JsonValue | undefined {
  const parts = path.split(".");
  let current: JsonValue = obj;
  for (const part of parts) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    const next = (current as Record<string, JsonValue>)[part];
    if (next === undefined) return undefined;
    current = next;
  }
  return current;
}

function setAtPath(obj: Record<string, JsonValue>, path: string, value: JsonValue): void {
  const parts = path.split(".");
  let current: Record<string, JsonValue> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i] as string;
    if (!(part in current) || typeof current[part] !== "object" || current[part] === null) {
      current[part] = {};
    }
    current = current[part] as Record<string, JsonValue>;
  }
  const last = parts[parts.length - 1] as string;
  current[last] = value;
}

function applyToleranceRule(
  rule: ToleranceRule,
  aVal: JsonValue | undefined,
  bVal: JsonValue | undefined,
): boolean {
  if (aVal === undefined || bVal === undefined) return false;

  if (rule.type === "numeric") {
    if (typeof aVal !== "number" || typeof bVal !== "number") return false;
    const eps = rule.epsilon ?? 0;
    return Math.abs(aVal - bVal) <= eps;
  }

  if (rule.type === "date") {
    const aMs = typeof aVal === "string" ? Date.parse(aVal) : typeof aVal === "number" ? aVal : NaN;
    const bMs = typeof bVal === "string" ? Date.parse(bVal) : typeof bVal === "number" ? bVal : NaN;
    if (isNaN(aMs) || isNaN(bMs)) return false;
    const windowMs = rule.windowMs ?? 0;
    return Math.abs(aMs - bMs) <= windowMs;
  }

  return false;
}

function sortArray(arr: JsonValue[], sortKey?: string): JsonValue[] {
  return [...arr].sort((x, y) => {
    const xVal = sortKey
      ? String(getAtPath(x, sortKey) ?? "")
      : JSON.stringify(x);
    const yVal = sortKey
      ? String(getAtPath(y, sortKey) ?? "")
      : JSON.stringify(y);
    return xVal < yVal ? -1 : xVal > yVal ? 1 : 0;
  });
}

function applyOrdering(obj: JsonValue, rules: OrderingRule[]): JsonValue {
  if (rules.length === 0) return obj;
  if (typeof obj !== "object" || obj === null) return obj;

  if (Array.isArray(obj)) return obj;

  const copy = { ...obj } as Record<string, JsonValue>;
  for (const rule of rules) {
    const parts = rule.path.split(".");
    const last = parts[parts.length - 1] as string;
    const parent = parts.length > 1
      ? getAtPath(copy, parts.slice(0, -1).join("."))
      : copy;

    if (parent !== null && typeof parent === "object" && !Array.isArray(parent)) {
      const target = (parent as Record<string, JsonValue>)[last];
      if (Array.isArray(target)) {
        setAtPath(copy, rule.path, sortArray(target, rule.sortKey));
      }
    }
  }
  return copy;
}

function maskValue(obj: JsonValue, maskPaths: string[]): JsonValue {
  if (maskPaths.length === 0) return obj;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return obj;

  const copy = { ...obj } as Record<string, JsonValue>;
  for (const path of maskPaths) {
    setAtPath(copy, path, "[masked]");
  }
  return copy;
}

function diffValueInto(
  a: JsonValue,
  b: JsonValue,
  path: string,
  diffs: Difference[],
  rules: ValidationRules,
  allowSuperset: boolean,
): void {
  const ignorePaths = new Set((rules.ignore ?? []).map((r) => r.path));
  if (ignorePaths.has(path)) return;

  const toleranceRule = (rules.tolerance ?? []).find((r) => r.path === path);
  if (toleranceRule) {
    if (!applyToleranceRule(toleranceRule, a, b)) {
      diffs.push({
        path,
        kind: "value_mismatch",
        expected: String(a),
        actual: String(b),
      });
    }
    return;
  }

  const aIsNull = a === null || a === undefined;
  const bIsNull = b === null || b === undefined;
  if (aIsNull && bIsNull) return;
  if (aIsNull !== bIsNull) return;

  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) {
    diffs.push({ path, kind: "type_mismatch", expected: typeLabel(a), actual: typeLabel(b) });
    return;
  }

  if (aArr && bArr) {
    const aA = a as JsonValue[];
    const bA = b as JsonValue[];

    const orderRule = (rules.ordering ?? []).find((r) => r.path === path);
    const sortedA = orderRule ? sortArray(aA, orderRule.sortKey) : aA;
    const sortedB = orderRule ? sortArray(bA, orderRule.sortKey) : bA;

    if (sortedA.length !== sortedB.length) {
      diffs.push({
        path,
        kind: "value_mismatch",
        expected: `Array[${sortedA.length}]`,
        actual: `Array[${sortedB.length}]`,
      });
      return;
    }
    for (let i = 0; i < sortedA.length; i++) {
      diffValueInto(sortedA[i] as JsonValue, sortedB[i] as JsonValue, joinPath(path, i), diffs, rules, allowSuperset);
    }
    return;
  }

  const aType = typeof a;
  const bType = typeof b;
  if (aType !== bType) {
    diffs.push({ path, kind: "type_mismatch", expected: typeLabel(a), actual: typeLabel(b) });
    return;
  }

  if (aType === "object" && a !== null && b !== null) {
    const aObj = a as Record<string, JsonValue>;
    const bObj = b as Record<string, JsonValue>;

    for (const key of Object.keys(aObj)) {
      const childPath = joinPath(path, key);
      if (ignorePaths.has(childPath)) continue;
      if (!(key in bObj)) {
        diffs.push({ path: childPath, kind: "missing", expected: JSON.stringify(aObj[key]) });
      } else {
        diffValueInto(aObj[key] as JsonValue, bObj[key] as JsonValue, childPath, diffs, rules, allowSuperset);
      }
    }
    if (!allowSuperset) {
      for (const key of Object.keys(bObj)) {
        if (!(key in aObj) && !ignorePaths.has(joinPath(path, key))) {
          diffs.push({ path: joinPath(path, key), kind: "extra", actual: JSON.stringify(bObj[key]) });
        }
      }
    }
    return;
  }

  if (a !== b) {
    diffs.push({ path, kind: "value_mismatch", expected: String(a), actual: String(b) });
  }
}

export function diffValue(
  a: JsonValue,
  b: JsonValue,
  rules: ValidationRules,
  allowSuperset = false,
): DiffResult {
  const masked = rules.mask ?? [];
  const ordered = rules.ordering ?? [];

  const aPrepped = applyOrdering(maskValue(a, masked), ordered);
  const bPrepped = applyOrdering(maskValue(b, masked), ordered);

  const differences: Difference[] = [];
  diffValueInto(aPrepped, bPrepped, "", differences, rules, allowSuperset);
  return { pass: differences.length === 0, differences };
}
