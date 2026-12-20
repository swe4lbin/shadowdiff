import { Database, Statement } from "bun:sqlite";
import type { DiffResult } from "./diff.js";
import type { RequestResult } from "./runner.js";

export type RunStatus = "running" | "completed" | "failed";
export type EndpointStatus = "pass" | "fail" | "error" | "skipped" | "needs-human";

export type RunRecord = {
  id: string;
  groupId: string;
  environmentNames: string[];
  status: RunStatus;
  createdAt: number;
  completedAt?: number;
};

export type EndpointResultRecord = {
  id: string;
  runId: string;
  endpointId: string;
  status: EndpointStatus;
  diffResult?: DiffResult;
  requestA?: RequestResult;
  requestB?: RequestResult;
  durationMs: number;
  createdAt: number;
};

type RunRow = {
  id: string;
  group_id: string;
  environment_names: string;
  status: string;
  created_at: number;
  completed_at: number | null;
};

type EndpointResultRow = {
  id: string;
  run_id: string;
  endpoint_id: string;
  status: string;
  diff_result: string | null;
  request_a: string | null;
  request_b: string | null;
  duration_ms: number;
  created_at: number;
};

function rowToRunRecord(row: RunRow): RunRecord {
  const record: RunRecord = {
    id: row.id,
    groupId: row.group_id,
    environmentNames: JSON.parse(row.environment_names) as string[],
    status: row.status as RunStatus,
    createdAt: row.created_at,
  };
  if (row.completed_at !== null) {
    record.completedAt = row.completed_at;
  }
  return record;
}

function rowToEndpointResultRecord(row: EndpointResultRow): EndpointResultRecord {
  const record: EndpointResultRecord = {
    id: row.id,
    runId: row.run_id,
    endpointId: row.endpoint_id,
    status: row.status as EndpointStatus,
    durationMs: row.duration_ms,
    createdAt: row.created_at,
  };
  if (row.diff_result !== null) {
    record.diffResult = JSON.parse(row.diff_result) as DiffResult;
  }
  if (row.request_a !== null) {
    record.requestA = JSON.parse(row.request_a) as RequestResult;
  }
  if (row.request_b !== null) {
    record.requestB = JSON.parse(row.request_b) as RequestResult;
  }
  return record;
}

export class RunStore {
  private readonly db: Database;
  private readonly stmtInsertRun: Statement;
  private readonly stmtCompleteRun: Statement;
  private readonly stmtGetRun: Statement;
  private readonly stmtListRuns: Statement;
  private readonly stmtInsertEndpointResult: Statement;
  private readonly stmtGetEndpointResults: Statement;
  private readonly stmtGetEndpointResult: Statement;

  constructor(dbPath: string) {
    this.db = new Database(dbPath, { create: true });

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        group_id TEXT NOT NULL,
        environment_names TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS endpoint_results (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        status TEXT NOT NULL,
        diff_result TEXT,
        request_a TEXT,
        request_b TEXT,
        duration_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    this.stmtInsertRun = this.db.prepare(
      `INSERT INTO runs (id, group_id, environment_names, status, created_at)
       VALUES ($id, $groupId, $environmentNames, $status, $createdAt)`,
    );

    this.stmtCompleteRun = this.db.prepare(
      `UPDATE runs SET status = $status, completed_at = $completedAt WHERE id = $id`,
    );

    this.stmtGetRun = this.db.prepare(
      `SELECT id, group_id, environment_names, status, created_at, completed_at
       FROM runs WHERE id = $id`,
    );

    this.stmtListRuns = this.db.prepare(
      `SELECT id, group_id, environment_names, status, created_at, completed_at
       FROM runs ORDER BY created_at DESC LIMIT $limit`,
    );

    this.stmtInsertEndpointResult = this.db.prepare(
      `INSERT INTO endpoint_results
         (id, run_id, endpoint_id, status, diff_result, request_a, request_b, duration_ms, created_at)
       VALUES
         ($id, $runId, $endpointId, $status, $diffResult, $requestA, $requestB, $durationMs, $createdAt)`,
    );

    this.stmtGetEndpointResults = this.db.prepare(
      `SELECT id, run_id, endpoint_id, status, diff_result, request_a, request_b, duration_ms, created_at
       FROM endpoint_results WHERE run_id = $runId ORDER BY created_at ASC`,
    );

    this.stmtGetEndpointResult = this.db.prepare(
      `SELECT id, run_id, endpoint_id, status, diff_result, request_a, request_b, duration_ms, created_at
       FROM endpoint_results WHERE run_id = $runId AND endpoint_id = $endpointId
       ORDER BY created_at DESC LIMIT 1`,
    );
  }

  createRun(id: string, groupId: string, environmentNames: string[]): RunRecord {
    const createdAt = Date.now();
    this.stmtInsertRun.run({
      $id: id,
      $groupId: groupId,
      $environmentNames: JSON.stringify(environmentNames),
      $status: "running" satisfies RunStatus,
      $createdAt: createdAt,
    });
    return { id, groupId, environmentNames, status: "running", createdAt };
  }

  completeRun(id: string, status: RunStatus): void {
    this.stmtCompleteRun.run({
      $id: id,
      $status: status,
      $completedAt: Date.now(),
    });
  }

  getRun(id: string): RunRecord | null {
    const row = this.stmtGetRun.get({ $id: id }) as RunRow | null;
    return row ? rowToRunRecord(row) : null;
  }

  listRuns(limit = 50): RunRecord[] {
    const rows = this.stmtListRuns.all({ $limit: limit }) as RunRow[];
    return rows.map(rowToRunRecord);
  }

  insertEndpointResult(result: EndpointResultRecord): void {
    this.stmtInsertEndpointResult.run({
      $id: result.id,
      $runId: result.runId,
      $endpointId: result.endpointId,
      $status: result.status,
      $diffResult: result.diffResult !== undefined ? JSON.stringify(result.diffResult) : null,
      $requestA: result.requestA !== undefined ? JSON.stringify(result.requestA) : null,
      $requestB: result.requestB !== undefined ? JSON.stringify(result.requestB) : null,
      $durationMs: result.durationMs,
      $createdAt: result.createdAt,
    });
  }

  getEndpointResults(runId: string): EndpointResultRecord[] {
    const rows = this.stmtGetEndpointResults.all({ $runId: runId }) as EndpointResultRow[];
    return rows.map(rowToEndpointResultRecord);
  }

  getEndpointResult(runId: string, endpointId: string): EndpointResultRecord | null {
    const row = this.stmtGetEndpointResult.get({
      $runId: runId,
      $endpointId: endpointId,
    }) as EndpointResultRow | null;
    return row ? rowToEndpointResultRecord(row) : null;
  }

  close(): void {
    this.db.close();
  }
}
