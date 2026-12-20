import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DashboardRepo } from "./repo.js";
import { LocalCliRunner, type Runner, type RunScope } from "./runner.js";
import type { NewRuleInput } from "./rules-store.js";
import { listGroups, getGroupConfig, saveGroupConfig, ConfigValidationError } from "./config-store.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export type ServerOptions = {
  projectRoot: string;
  migrationName: string;
  port?: number;
  /** when false, command endpoints (/api/run, config PUT) return 403 — read-only mode. */
  allowRuns?: boolean;
  actor?: string;
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function createServer(opts: ServerOptions) {
  const repo = new DashboardRepo({ projectRoot: opts.projectRoot, migrationName: opts.migrationName });
  const runner: Runner = new LocalCliRunner({ projectRoot: opts.projectRoot });
  const allowRuns = opts.allowRuns ?? true;
  const actor = opts.actor ?? "local";
  const webRoot = join(__dirname, "web");

  const server = Bun.serve({
    port: opts.port ?? 4317,
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname;

      try {
        // ---- read API ----
        if (p === "/api/overview") return json(repo.getOverview());

        if (p === "/api/group") {
          const g = url.searchParams.get("group");
          if (!g) return json({ error: "missing group" }, 400);
          const view = repo.getGroup(g);
          return view ? json(view) : json({ error: "group not found" }, 404);
        }

        if (p === "/api/endpoint") {
          const g = url.searchParams.get("group");
          const e = url.searchParams.get("endpoint");
          if (!g || !e) return json({ error: "missing group/endpoint" }, 400);
          const view = repo.getEndpoint(g, e);
          return view ? json(view) : json({ error: "endpoint not found" }, 404);
        }

        // ---- config viewer / editor API (reads & writes raw groups/<id>.json) ----
        if (p === "/api/config/groups" && req.method === "GET") {
          return json(listGroups(opts.projectRoot));
        }
        if (p === "/api/config/group" && req.method === "GET") {
          const g = url.searchParams.get("group");
          if (!g) return json({ error: "missing group" }, 400);
          const cfg = getGroupConfig(opts.projectRoot, g);
          return cfg ? json(cfg) : json({ error: "group not found" }, 404);
        }
        if (p === "/api/config/group" && req.method === "PUT") {
          if (!allowRuns) return json({ error: "runs disabled (read-only mode)" }, 403);
          const g = url.searchParams.get("group");
          if (!g) return json({ error: "missing group" }, 400);
          const body = (await req.json()) as unknown;
          try {
            const { backedUp } = saveGroupConfig(opts.projectRoot, g, body);
            return json({ ok: true, backedUp });
          } catch (err) {
            if (err instanceof ConfigValidationError) {
              return json({ error: err.message, issues: err.issues }, 400);
            }
            throw err;
          }
        }

        // ---- rules / acceptances API ----
        if (p === "/api/rules" && req.method === "GET") {
          return json(repo.rules.list(opts.migrationName));
        }
        if (p === "/api/rules" && req.method === "POST") {
          const body = (await req.json()) as Partial<NewRuleInput>;
          if (!body.path || !body.kind || !body.scope || !body.reason) {
            return json({ error: "path, kind, scope, reason required" }, 400);
          }
          if (!["accepted", "improvement", "noise"].includes(body.kind)) {
            return json({ error: `invalid kind '${body.kind}' (accepted|improvement|noise)` }, 400);
          }
          const ruleInput: NewRuleInput = {
            migrationName: opts.migrationName,
            kind: body.kind,
            scope: body.scope,
            path: body.path,
            reason: body.reason,
            actor: body.actor ?? actor,
          };
          if (body.diffKind !== undefined) ruleInput.diffKind = body.diffKind;
          if (body.scopeRef !== undefined) ruleInput.scopeRef = body.scopeRef;
          if (body.evidence !== undefined) ruleInput.evidence = body.evidence;
          const rec = repo.rules.add(ruleInput);
          return json(rec, 201);
        }
        if (p.startsWith("/api/rules/") && req.method === "DELETE") {
          const id = p.slice("/api/rules/".length);
          return json({ removed: repo.rules.remove(id) });
        }

        // ---- command API (behind Runner; gated by allowRuns) ----
        if (p === "/api/run" && req.method === "POST") {
          if (!allowRuns) return json({ error: "runs disabled (read-only mode)" }, 403);
          const body = (await req.json()) as { scope?: RunScope };
          const scope = body.scope ?? { kind: "full" };
          const handle = runner.start(scope);
          return json(handle, 202);
        }
        if (p === "/api/run/status") {
          const id = url.searchParams.get("id");
          if (!id) return json(runner.list());
          const h = runner.get(id);
          return h ? json(h) : json({ error: "run not found" }, 404);
        }

        if (p === "/api/meta") {
          return json({
            migrationName: opts.migrationName,
            projectRoot: opts.projectRoot,
            allowRuns,
            actor,
            groups: repo.listGroupIds(),
          });
        }

        // ---- static SPA ----
        let filePath = p === "/" ? "/index.html" : p;
        const file = Bun.file(join(webRoot, filePath));
        if (await file.exists()) return new Response(file);
        // SPA fallback
        const indexFile = Bun.file(join(webRoot, "index.html"));
        if (await indexFile.exists()) return new Response(indexFile);
        return new Response("Not found", { status: 404 });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    },
  });

  return {
    server,
    url: `http://localhost:${server.port}`,
    close() {
      server.stop(true);
      repo.close();
    },
  };
}
