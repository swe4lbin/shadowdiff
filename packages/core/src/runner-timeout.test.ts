import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import type { Server } from "bun";
import { runEndpoint } from "../src/runner.js";
import type { Endpoint, Environment } from "../src/schema.js";
import type { Session } from "../src/session.js";

// One loopback server with two routes:
//   /fast  — responds immediately
//   /slow  — waits 2000ms before responding (longer than our test timeout)
let server: Server<undefined>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/slow") {
        await Bun.sleep(2000);
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    },
  });
});

afterAll(() => {
  server.stop(true);
});

const session: Session = { cookies: {}, headers: {}, queryParams: {} };

function env(): Environment {
  return { name: "test", baseUrl: `http://localhost:${server.port}` } as Environment;
}

describe("runEndpoint per-endpoint timeout", () => {
  test("aborts a request that exceeds the timeout and records it as an error", async () => {
    const endpoint = { id: "slow", method: "GET", path: "/slow" } as Endpoint;
    const start = performance.now();
    const res = await runEndpoint(endpoint, env(), {}, session, undefined, 200);
    const elapsed = performance.now() - start;

    // Returned promptly (well under the server's 2000ms), not after the full wait.
    expect(elapsed).toBeLessThan(1500);
    expect(res.statusCode).toBe(0);
    expect(res.error).toBeDefined();
    expect(res.error).toContain("timed out");
  });

  test("a fast request under the timeout completes normally", async () => {
    const endpoint = { id: "fast", method: "GET", path: "/fast" } as Endpoint;
    const res = await runEndpoint(endpoint, env(), {}, session, undefined, 2000);
    expect(res.statusCode).toBe(200);
    expect(res.error).toBeUndefined();
  });

  test("no timeout argument means the request is not aborted", async () => {
    const endpoint = { id: "fast", method: "GET", path: "/fast" } as Endpoint;
    const res = await runEndpoint(endpoint, env(), {}, session, undefined, undefined);
    expect(res.statusCode).toBe(200);
    expect(res.error).toBeUndefined();
  });
});
