import { TemplateResolutionError } from "./errors.js";

const TEMPLATE_RE = /\{\{([^}]+)\}\}/g;

function resolveNested(obj: Record<string, unknown>, keyPath: string): unknown {
  const parts = keyPath.split(".");
  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function resolveToken(token: string, runtime: Record<string, unknown>): string {
  if (token === "guid") {
    return crypto.randomUUID();
  }

  const dateMatch = token.match(/^date:([+-]\d+)([dwMy]):(\w+)$/);
  if (dateMatch) {
    const amount = dateMatch[1] ?? "0";
    const unit = dateMatch[2] ?? "d";
    const format = dateMatch[3] ?? "iso";
    const delta = parseInt(amount, 10);
    const now = new Date();
    switch (unit) {
      case "d": now.setDate(now.getDate() + delta); break;
      case "w": now.setDate(now.getDate() + delta * 7); break;
      case "M": now.setMonth(now.getMonth() + delta); break;
      case "y": now.setFullYear(now.getFullYear() + delta); break;
    }
    if (format === "iso") return now.toISOString();
    if (format === "date") return now.toISOString().slice(0, 10);
    return now.toISOString();
  }

  if (token.startsWith("runtime.")) {
    const keyPath = token.slice("runtime.".length);
    const value = resolveNested(runtime, keyPath);
    if (value === undefined || value === null) {
      throw new TemplateResolutionError(
        `Runtime key "${keyPath}" is not defined`,
        keyPath,
      );
    }
    return String(value);
  }

  throw new TemplateResolutionError(`Unknown template token: "${token}"`, token);
}

export function resolveTemplate(
  template: string,
  runtime: Record<string, unknown>,
): string {
  return template.replace(TEMPLATE_RE, (_match, token: string) =>
    resolveToken(token.trim(), runtime),
  );
}
