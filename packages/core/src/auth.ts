import type { Environment } from "./schema.js";
import { AuthError } from "./errors.js";
import { emptySession, mergeSession } from "./session.js";
import type { Session } from "./session.js";
import { authScriptEnv } from "./project-files.js";

/**
 * Executes authentication for an environment and returns a Session
 * populated with cookies, headers, and query params as appropriate.
 *
 * Bearer and cookie auth require network calls to obtain tokens/cookies.
 * Querystring and apikey auth are purely config-driven (no network).
 * Custom auth runs the provided script via Bun.spawn.
 */
export async function executeAuth(environment: Environment): Promise<Session> {
  const { auth, baseUrl, secrets = {} } = environment;

  const resolveSecret = (val: string): string =>
    val.startsWith("$") ? (secrets[val.slice(1)] ?? val) : val;

  switch (auth.type) {
    case "querystring": {
      const resolved: Record<string, string> = {};
      for (const [k, v] of Object.entries(auth.params)) {
        resolved[k] = resolveSecret(v);
      }
      return mergeSession(emptySession, { queryParams: resolved });
    }

    case "apikey": {
      return mergeSession(emptySession, {
        headers: { [auth.header]: resolveSecret(auth.value) },
      });
    }

    case "bearer": {
      const tokenEndpoint = resolveSecret(auth.tokenEndpoint);
      const clientId = resolveSecret(auth.clientId);
      const clientSecret = resolveSecret(auth.clientSecret);

      const resp = await fetch(tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: clientSecret,
        }),
      });

      if (!resp.ok) {
        throw new AuthError(
          `Bearer token request failed: ${resp.status} ${resp.statusText}`,
        );
      }

      const data = (await resp.json()) as { access_token?: string };
      const token = data.access_token;
      if (!token) {
        throw new AuthError("Bearer token response missing access_token field");
      }

      return mergeSession(emptySession, {
        headers: { Authorization: `Bearer ${token}` },
      });
    }

    case "cookie": {
      const loginUrl = `${baseUrl.replace(/\/$/, "")}${auth.loginEndpoint}`;
      const body = new URLSearchParams({
        [auth.usernameField]: resolveSecret(secrets["username"] ?? ""),
        [auth.passwordField]: resolveSecret(secrets["password"] ?? ""),
      });

      const resp = await fetch(loginUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        redirect: "manual",
      });

      const setCookieHeader = resp.headers.get("set-cookie");
      if (!setCookieHeader && resp.status !== 302 && !resp.ok) {
        throw new AuthError(`Cookie login failed: ${resp.status} ${resp.statusText}`);
      }

      const cookies: Record<string, string> = {};
      const rawCookies = resp.headers.getSetCookie?.() ?? (setCookieHeader ? [setCookieHeader] : []);
      for (const raw of rawCookies) {
        const part = raw.split(";")[0];
        if (!part) continue;
        const eq = part.indexOf("=");
        if (eq === -1) continue;
        cookies[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
      }

      return mergeSession(emptySession, { cookies });
    }

    case "custom": {
      const proc = Bun.spawn(["bun", "--eval", auth.script], {
        env: { ...process.env, ...authScriptEnv(baseUrl), NODE_TLS_REJECT_UNAUTHORIZED: "0" },
        stdout: "pipe",
        stderr: "pipe",
      });

      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        const errText = await new Response(proc.stderr).text();
        throw new AuthError(`Custom auth script exited ${exitCode}: ${errText}`);
      }

      const output = await new Response(proc.stdout).text();
      let parsed: { headers?: Record<string, string>; cookies?: Record<string, string>; queryParams?: Record<string, string> };
      try {
        parsed = JSON.parse(output);
      } catch {
        throw new AuthError(`Custom auth script output is not valid JSON: ${output.slice(0, 200)}`);
      }

      return mergeSession(emptySession, {
        headers: parsed.headers ?? {},
        cookies: parsed.cookies ?? {},
        queryParams: parsed.queryParams ?? {},
      });
    }
  }
}
