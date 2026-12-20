import { join } from "node:path";
import { existsSync } from "node:fs";
import {
  RunStore,
  dataDir,
  type EndpointResultRecord,
  type RunRecord,
  type Difference,
} from "@shadowdiff/core";
import { RulesStore, ruleMatches, type RuleRecord, type DiffKindMatch } from "./rules-store.js";

/**
 * Repository layer — the single boundary between the dashboard and storage.
 *
 * The server and SPA NEVER touch SQLite directly; they call this. The day this
 * moves to SaaS, only this module is reimplemented against Postgres — everything
 * above it is unchanged. That is boundary #1 of the "solo now, SaaS later" plan.
 */

/** Three-state outcome — never collapse "accepted" into "pass". */
export type TriState = "pass" | "accepted" | "fail" | "cascade" | "error";

export type ClassifiedDiff = Difference & {
  /** outcome after rule application: a fail diff with a matching rule becomes resolved.
   *  - accepted: signed off as equivalent
   *  - improvement: intentionally better/different in the new system (don't fix back)
   *  - noise: framework junk suppressed
   */
  resolution: "open" | "accepted" | "improvement" | "noise";
  /** the rule that resolved it, if any. */
  ruleId?: string;
};

export type EndpointView = {
  endpointId: string;
  groupId: string;
  /** status codes from old (A) and new (B), when available — old→new like 200→404. */
  statusA?: number;
  statusB?: number;
  status: TriState;
  durationMs: number;
  createdAt: number;
  diffs: ClassifiedDiff[];
  openCount: number;
  acceptedCount: number;
  improvementCount: number;
  noiseCount: number;
  /** old (A) response latency in ms, when captured */
  oldMs?: number;
  /** new (B) response latency in ms, when captured */
  newMs?: number;
  /** newMs - oldMs; negative = new is faster. undefined when either side missing. */
  latencyDeltaMs?: number;
  /** populated only on detail fetch */
  requestA?: unknown;
  requestB?: unknown;
};

export type GroupView = {
  groupId: string;
  pass: number;
  accepted: number;
  fail: number;
  cascade: number;
  error: number;
  endpoints: EndpointView[];
};

export type OverviewView = {
  migrationName: string;
  pass: number;
  accepted: number;
  fail: number;
  needDecision: number;
  groups: {
    groupId: string;
    pass: number;
    accepted: number;
    fail: number;
    cascade: number;
    error: number;
    total: number;
  }[];
  trend: { runId: string; at: number; realGaps: number }[];
  /** manager-legible roll-up of the whole migration */
  executive: ExecutiveSummary;
};

/**
 * Executive summary — the non-technical, budget-defending view of the migration.
 * Turns "are we there yet?" into numbers a VP can read: how much is at parity,
 * how many differences were deliberately signed off, and how many UNEXPLAINED
 * regressions remain (the only number that should worry anyone).
 */
export type ExecutiveSummary = {
  totalEndpoints: number;
  /** pass + accepted — behaves like old, or differs only in signed-off ways */
  atParity: number;
  /** percentage 0..100, rounded */
  parityPct: number;
  /** deliberately-better behaviors a human signed off */
  signedOffImprovements: number;
  /** other signed-off differences (accepted-as-equivalent) */
  signedOffAccepted: number;
  /** open response diffs — the real remaining work */
  unexplainedRegressions: number;
  /** requests that errored / cascaded (infra, not parity) */
  blocked: number;
  /** backend speed: median new-vs-old latency delta in ms (negative = faster) */
  medianLatencyDeltaMs: number | null;
  /** how many endpoints got faster / slower / unchanged on the new stack */
  faster: number;
  slower: number;
  /** endpoints with no captured latency on one side */
  latencySamples: number;
};

const DIFF_KIND_MAP: Record<Difference["kind"], DiffKindMatch> = {
  missing: "missing",
  extra: "extra",
  type_mismatch: "type_mismatch",
  value_mismatch: "value_mismatch",
};

export class DashboardRepo {
  private readonly runStore: RunStore;
  readonly rules: RulesStore;
  readonly migrationName: string;

  constructor(opts: { projectRoot: string; migrationName: string }) {
    const stateDir = dataDir(opts.projectRoot);
    const dbPath = join(stateDir, "runs.sqlite");
    if (!existsSync(dbPath)) {
      throw new Error(`No run store found at ${dbPath}. Run a sweep first (shadowdiff run).`);
    }
    this.runStore = new RunStore(dbPath);
    this.rules = new RulesStore(join(stateDir, "rules.sqlite"));
    this.migrationName = opts.migrationName;
  }

  /** Latest run per group (most recent sweep for each group). */
  private latestRunPerGroup(): Map<string, RunRecord> {
    const runs = this.runStore.listRuns(500);
    const byGroup = new Map<string, RunRecord>();
    for (const r of runs) {
      const cur = byGroup.get(r.groupId);
      if (!cur || r.createdAt > cur.createdAt) byGroup.set(r.groupId, r);
    }
    return byGroup;
  }

  private classifyDiffs(
    diffs: Difference[],
    groupId: string,
    endpointId: string,
    rules: RuleRecord[],
  ): ClassifiedDiff[] {
    return diffs.map((d) => {
      const kind = DIFF_KIND_MAP[d.kind];
      const match = rules.find((r) => ruleMatches(r, d.path, kind, groupId, endpointId));
      if (match) {
        const resolution =
          match.kind === "accepted"
            ? "accepted"
            : match.kind === "improvement"
              ? "improvement"
              : "noise";
        return { ...d, resolution, ruleId: match.id };
      }
      return { ...d, resolution: "open" };
    });
  }

  /**
   * An endpoint's tri-state after rules:
   *  - error  -> the request itself failed (cascade or real error)
   *  - pass   -> no diffs, or all diffs are noise-suppressed
   *  - accepted -> remaining diffs are all accepted (no open ones)
   *  - fail   -> has at least one open diff
   */
  private endpointStatus(
    rec: EndpointResultRecord,
    classified: ClassifiedDiff[],
  ): TriState {
    if (rec.status === "error") return "error";
    if (rec.status === "skipped") return "cascade";
    const open = classified.filter((d) => d.resolution === "open");
    // both "accepted" and "improvement" are signed-off non-failures
    const signedOff = classified.filter(
      (d) => d.resolution === "accepted" || d.resolution === "improvement",
    );
    if (open.length > 0) return "fail";
    if (signedOff.length > 0) return "accepted";
    return "pass";
  }

  private buildEndpointView(
    rec: EndpointResultRecord,
    groupId: string,
    rules: RuleRecord[],
    includeBodies = false,
  ): EndpointView {
    const rawDiffs = rec.diffResult?.differences ?? [];
    const classified = this.classifyDiffs(rawDiffs, groupId, rec.endpointId, rules);
    const status = this.endpointStatus(rec, classified);
    const view: EndpointView = {
      endpointId: rec.endpointId,
      groupId,
      status,
      durationMs: rec.durationMs,
      createdAt: rec.createdAt,
      diffs: classified,
      openCount: classified.filter((d) => d.resolution === "open").length,
      acceptedCount: classified.filter((d) => d.resolution === "accepted").length,
      improvementCount: classified.filter((d) => d.resolution === "improvement").length,
      noiseCount: classified.filter((d) => d.resolution === "noise").length,
    };
    if (rec.requestA?.statusCode !== undefined) view.statusA = rec.requestA.statusCode;
    if (rec.requestB?.statusCode !== undefined) view.statusB = rec.requestB.statusCode;
    // latency: per-request durations captured by the runner (old=A, new=B)
    const oldMs = rec.requestA?.durationMs;
    const newMs = rec.requestB?.durationMs;
    if (typeof oldMs === "number") view.oldMs = oldMs;
    if (typeof newMs === "number") view.newMs = newMs;
    if (typeof oldMs === "number" && typeof newMs === "number") view.latencyDeltaMs = newMs - oldMs;
    if (includeBodies) {
      view.requestA = rec.requestA;
      view.requestB = rec.requestB;
    }
    return view;
  }

  getOverview(): OverviewView {
    const rules = this.rules.list(this.migrationName);
    const byGroup = this.latestRunPerGroup();
    const groups: OverviewView["groups"] = [];
    let totalPass = 0,
      totalAccepted = 0,
      totalFail = 0;

    // executive accumulators
    let exTotal = 0,
      exImprovements = 0,
      exAccepted = 0,
      exRegressions = 0,
      exBlocked = 0,
      exFaster = 0,
      exSlower = 0;
    const latencyDeltas: number[] = [];

    for (const [groupId, run] of byGroup) {
      const results = this.runStore.getEndpointResults(run.id);
      let pass = 0,
        accepted = 0,
        fail = 0,
        cascade = 0,
        error = 0;
      for (const rec of results) {
        const view = this.buildEndpointView(rec, groupId, rules);
        switch (view.status) {
          case "pass": pass++; break;
          case "accepted": accepted++; break;
          case "fail": fail++; break;
          case "cascade": cascade++; break;
          case "error": error++; break;
        }
        // executive roll-up
        exTotal++;
        exImprovements += view.improvementCount;
        exAccepted += view.acceptedCount;
        // open response diffs = real remaining work
        exRegressions += view.openCount;
        if (view.status === "error" || view.status === "cascade") exBlocked++;
        if (typeof view.latencyDeltaMs === "number") {
          latencyDeltas.push(view.latencyDeltaMs);
          // 1ms dead-band so sub-millisecond jitter isn't called a change
          if (view.latencyDeltaMs < -1) exFaster++;
          else if (view.latencyDeltaMs > 1) exSlower++;
        }
      }
      groups.push({ groupId, pass, accepted, fail, cascade, error, total: results.length });
      totalPass += pass;
      totalAccepted += accepted;
      totalFail += fail;
    }

    groups.sort((a, b) => b.fail - a.fail || a.groupId.localeCompare(b.groupId));

    const atParity = totalPass + totalAccepted;
    const median = (arr: number[]): number | null => {
      if (arr.length === 0) return null;
      const s = [...arr].sort((a, b) => a - b);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 === 0 ? Math.round((s[mid - 1]! + s[mid]!) / 2) : s[mid]!;
    };

    const executive: ExecutiveSummary = {
      totalEndpoints: exTotal,
      atParity,
      parityPct: exTotal === 0 ? 0 : Math.round((atParity / exTotal) * 100),
      signedOffImprovements: exImprovements,
      signedOffAccepted: exAccepted,
      unexplainedRegressions: exRegressions,
      blocked: exBlocked,
      medianLatencyDeltaMs: median(latencyDeltas),
      faster: exFaster,
      slower: exSlower,
      latencySamples: latencyDeltas.length,
    };

    return {
      migrationName: this.migrationName,
      pass: totalPass,
      accepted: totalAccepted,
      fail: totalFail,
      needDecision: totalFail, // refined later by usage-evidence pre-fill
      groups,
      trend: this.buildTrend(),
      executive,
    };
  }

  /** Real-gaps-remaining across the most recent N sweeps (any group), for the sparkline. */
  private buildTrend(limit = 8): OverviewView["trend"] {
    const rules = this.rules.list(this.migrationName);
    const runs = this.runStore.listRuns(200).filter((r) => r.status !== "running");
    // group runs into "sweeps" by created_at proximity is complex; approximate per-run gap count
    const points = runs.slice(0, limit).reverse().map((run) => {
      const results = this.runStore.getEndpointResults(run.id);
      let realGaps = 0;
      for (const rec of results) {
        const view = this.buildEndpointView(rec, run.groupId, rules);
        if (view.status === "fail") realGaps += view.openCount;
      }
      return { runId: run.id, at: run.createdAt, realGaps };
    });
    return points;
  }

  getGroup(groupId: string): GroupView | null {
    const byGroup = this.latestRunPerGroup();
    const run = byGroup.get(groupId);
    if (!run) return null;
    const rules = this.rules.list(this.migrationName);
    const results = this.runStore.getEndpointResults(run.id);
    const endpoints = results.map((rec) => this.buildEndpointView(rec, groupId, rules));

    const order: Record<TriState, number> = { fail: 0, accepted: 1, pass: 2, error: 3, cascade: 4 };
    endpoints.sort((a, b) => order[a.status] - order[b.status] || a.endpointId.localeCompare(b.endpointId));

    const counts = { pass: 0, accepted: 0, fail: 0, cascade: 0, error: 0 };
    for (const e of endpoints) counts[e.status]++;

    return { groupId, ...counts, endpoints };
  }

  getEndpoint(groupId: string, endpointId: string): EndpointView | null {
    const byGroup = this.latestRunPerGroup();
    const run = byGroup.get(groupId);
    if (!run) return null;
    const rec = this.runStore.getEndpointResult(run.id, endpointId);
    if (!rec) return null;
    const rules = this.rules.list(this.migrationName);
    return this.buildEndpointView(rec, groupId, rules, true);
  }

  listGroupIds(): string[] {
    return [...this.latestRunPerGroup().keys()].sort();
  }

  close(): void {
    this.runStore.close();
    this.rules.close();
  }
}
