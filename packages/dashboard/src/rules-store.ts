import { Database, Statement } from "bun:sqlite";

/**
 * Rules & acceptances store — the audit trail.
 *
 * An "acceptance" is the inverse of an ignore-rule: instead of the tool deciding
 * a diff is safe, a human explicitly signs off on it. Both live here as `RuleRecord`s
 * distinguished by `kind`. Every record carries provenance (actor/when/why) and an
 * optional evidence snapshot captured at decision time, so the trail stays honest.
 *
 * Boundary note (SaaS-readiness): `actor` is recorded on every row from day one.
 * In the solo/local build it is hardcoded "local"; when auth arrives it becomes a
 * real user id with zero schema change and no backfill.
 */

export type RuleKind =
  | "accepted" // human signed off on a real difference as equivalent (e.g. a deliberately dropped field)
  | "improvement" // new behavior is intentionally BETTER/different — not equivalent, but desired (don't "fix" back)
  | "noise"; // framework junk suppressed (rowVer, debug envelope, etc.)

/** Scope tiers — maps onto the rule-inheritance design (migration > category > endpoint). */
export type RuleScope = "migration" | "category" | "endpoint";

export type DiffKindMatch = "missing" | "extra" | "type_mismatch" | "value_mismatch" | "any";

export type EvidenceSnapshot = {
  /** e.g. frontend usage references found at decision time */
  frontendRefs?: number;
  /** human-readable blind spots not covered by the scan */
  blindSpots?: string[];
  /** free-form note captured with the snapshot */
  note?: string;
  /** epoch ms when the evidence was captured */
  capturedAt?: number;
};

export type RuleRecord = {
  id: string;
  migrationName: string;
  kind: RuleKind;
  scope: RuleScope;
  /** JSON-path pattern the rule matches (e.g. "**.rowVer", "legacyRegionCode"). */
  path: string;
  /** which diff kind this targets; "any" matches all. */
  diffKind: DiffKindMatch;
  /** for category/endpoint scope: the group or endpoint id this is bound to. */
  scopeRef?: string;
  reason: string;
  actor: string;
  createdAt: number;
  updatedAt: number;
  evidence?: EvidenceSnapshot;
};

type RuleRow = {
  id: string;
  migration_name: string;
  kind: string;
  scope: string;
  path: string;
  diff_kind: string;
  scope_ref: string | null;
  reason: string;
  actor: string;
  created_at: number;
  updated_at: number;
  evidence: string | null;
};

function rowToRule(row: RuleRow): RuleRecord {
  const rec: RuleRecord = {
    id: row.id,
    migrationName: row.migration_name,
    kind: row.kind as RuleKind,
    scope: row.scope as RuleScope,
    path: row.path,
    diffKind: row.diff_kind as DiffKindMatch,
    reason: row.reason,
    actor: row.actor,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.scope_ref !== null) rec.scopeRef = row.scope_ref;
  if (row.evidence !== null) rec.evidence = JSON.parse(row.evidence) as EvidenceSnapshot;
  return rec;
}

export type NewRuleInput = {
  id?: string;
  migrationName: string;
  kind: RuleKind;
  scope: RuleScope;
  path: string;
  diffKind?: DiffKindMatch;
  scopeRef?: string;
  reason: string;
  actor?: string;
  evidence?: EvidenceSnapshot;
};

export class RulesStore {
  private readonly db: Database;
  private readonly stmtInsert: Statement;
  private readonly stmtList: Statement;
  private readonly stmtGet: Statement;
  private readonly stmtDelete: Statement;
  private readonly stmtUpdate: Statement;

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { create: true });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rules (
        id TEXT PRIMARY KEY,
        migration_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        scope TEXT NOT NULL,
        path TEXT NOT NULL,
        diff_kind TEXT NOT NULL DEFAULT 'any',
        scope_ref TEXT,
        reason TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        evidence TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_rules_migration ON rules (migration_name);
    `);

    this.stmtInsert = this.db.prepare(`
      INSERT INTO rules (id, migration_name, kind, scope, path, diff_kind, scope_ref, reason, actor, created_at, updated_at, evidence)
      VALUES ($id, $migrationName, $kind, $scope, $path, $diffKind, $scopeRef, $reason, $actor, $createdAt, $updatedAt, $evidence)
    `);
    this.stmtUpdate = this.db.prepare(`
      UPDATE rules SET kind=$kind, scope=$scope, path=$path, diff_kind=$diffKind,
        scope_ref=$scopeRef, reason=$reason, actor=$actor, updated_at=$updatedAt, evidence=$evidence
      WHERE id=$id
    `);
    this.stmtList = this.db.prepare(
      `SELECT * FROM rules WHERE migration_name = $migrationName ORDER BY created_at DESC`,
    );
    this.stmtGet = this.db.prepare(`SELECT * FROM rules WHERE id = $id`);
    this.stmtDelete = this.db.prepare(`DELETE FROM rules WHERE id = $id`);
  }

  add(input: NewRuleInput): RuleRecord {
    const now = Date.now();
    const rec: RuleRecord = {
      id: input.id ?? crypto.randomUUID(),
      migrationName: input.migrationName,
      kind: input.kind,
      scope: input.scope,
      path: input.path,
      diffKind: input.diffKind ?? "any",
      reason: input.reason,
      actor: input.actor ?? "local",
      createdAt: now,
      updatedAt: now,
    };
    if (input.scopeRef !== undefined) rec.scopeRef = input.scopeRef;
    if (input.evidence !== undefined) rec.evidence = input.evidence;
    this.stmtInsert.run({
      $id: rec.id,
      $migrationName: rec.migrationName,
      $kind: rec.kind,
      $scope: rec.scope,
      $path: rec.path,
      $diffKind: rec.diffKind,
      $scopeRef: rec.scopeRef ?? null,
      $reason: rec.reason,
      $actor: rec.actor,
      $createdAt: rec.createdAt,
      $updatedAt: rec.updatedAt,
      $evidence: rec.evidence ? JSON.stringify(rec.evidence) : null,
    });
    return rec;
  }

  update(id: string, patch: Partial<NewRuleInput>): RuleRecord | null {
    const existing = this.get(id);
    if (!existing) return null;
    const merged: RuleRecord = {
      ...existing,
      ...patch,
      id: existing.id,
      migrationName: existing.migrationName,
      diffKind: patch.diffKind ?? existing.diffKind,
      actor: patch.actor ?? existing.actor,
      updatedAt: Date.now(),
    };
    this.stmtUpdate.run({
      $id: merged.id,
      $kind: merged.kind,
      $scope: merged.scope,
      $path: merged.path,
      $diffKind: merged.diffKind,
      $scopeRef: merged.scopeRef ?? null,
      $reason: merged.reason,
      $actor: merged.actor,
      $updatedAt: merged.updatedAt,
      $evidence: merged.evidence ? JSON.stringify(merged.evidence) : null,
    });
    return merged;
  }

  list(migrationName: string): RuleRecord[] {
    const rows = this.stmtList.all({ $migrationName: migrationName }) as RuleRow[];
    return rows.map(rowToRule);
  }

  get(id: string): RuleRecord | null {
    const row = this.stmtGet.get({ $id: id }) as RuleRow | null;
    return row ? rowToRule(row) : null;
  }

  remove(id: string): boolean {
    const res = this.stmtDelete.run({ $id: id });
    return res.changes > 0;
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Does a rule match a given difference on a given endpoint?
 * Path matching supports a leading `**.` glob (matches any prefix) and exact match.
 */
export function ruleMatches(
  rule: RuleRecord,
  diffPath: string,
  diffKind: DiffKindMatch,
  groupId: string,
  endpointId: string,
): boolean {
  if (rule.diffKind !== "any" && rule.diffKind !== diffKind) return false;
  // scope binding
  if (rule.scope === "category" && rule.scopeRef && rule.scopeRef !== groupId) return false;
  if (rule.scope === "endpoint" && rule.scopeRef && rule.scopeRef !== endpointId) return false;
  // path match
  return pathMatches(rule.path, diffPath);
}

export function pathMatches(pattern: string, path: string): boolean {
  if (pattern === path) return true;
  if (pattern.startsWith("**.")) {
    const tail = pattern.slice(3);
    return path === tail || path.endsWith("." + tail) || path.endsWith("]" + tail);
  }
  // bare field name matches the last path segment anywhere
  if (!pattern.includes(".") && !pattern.includes("[")) {
    const segs = path.split(/[.\[]/);
    const last = segs[segs.length - 1] ?? "";
    return last.replace(/\]$/, "") === pattern;
  }
  return false;
}
