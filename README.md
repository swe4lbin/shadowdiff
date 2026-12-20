# shadowdiff

Deterministic API parity sweeps between an **old** and a **new** API.

When you rewrite or migrate a service, shadowdiff sends identical requests to
both implementations, diffs the responses (structurally or by value), and
records every result in a local SQLite run store. Differences are triaged by a
human in the dashboard: accept a change, mark it as an improvement, or suppress
it as noise with a rule. There is no AI involved; the same config gives the
same requests every time.

Features:

- Endpoint groups with dependencies: capture values from one response
  (`captureAs` / `captureMap`) and use them in later requests (`{{runtime.x}}`),
  plus `{{guid}}` and `{{date:+1d:iso}}` template tokens.
- Diff rules per endpoint: ignore paths, mask values, numeric/date tolerances,
  order-insensitive arrays, "new API may add fields" (`allowSuperset`).
- Auth adapters: query string, OAuth2 client credentials (bearer), cookie login,
  static API key, or a custom script.
- A preflight (`doctor`) that checks each environment can authenticate, read and
  write before a sweep, so a wedged dev server does not show up as a parity failure.
- Config import from HAR captures, Postman collections, OpenAPI (JSON) specs,
  or an ASP.NET controller scan.
- A local dashboard (browser or desktop app) to browse runs, inspect diffs,
  manage triage rules, edit group configs and start runs.

## Install

shadowdiff runs on [Bun](https://bun.sh) (1.3 or newer).

```bash
git clone https://github.com/swe4lbin/shadowdiff.git
cd shadowdiff
bun install
bun run packages/cli/src/index.ts --help
```

To get a standalone `shadowdiff` executable in `dist/`:

```bash
bun run build
```

The examples below use `shadowdiff`; substitute
`bun run <repo>/packages/cli/src/index.ts` if you did not build the binary.

## Quick start

1. **Create a config.** Import captured traffic or a spec:

   ```bash
   shadowdiff import traffic.har --out my-project --name my-migration
   # or: shadowdiff import openapi.json --out my-project
   # or, for ASP.NET: shadowdiff init --new ../new-api --old ../old-api --cwd my-project
   ```

   This writes `shadowdiff.json` (project name, environments, group list) and
   one `groups/<id>.json` per endpoint group. Fill in `baseUrl` and `auth` for
   the `old` and `new` environments; secret values can go in a gitignored
   `secrets.json` (`{ "<env>": { "<key>": "<value>" } }`) and be referenced as
   `$<key>` in auth settings.

2. **Check the stack.**

   ```bash
   shadowdiff doctor --env old,new --cwd my-project
   ```

3. **Run a sweep** for one group:

   ```bash
   shadowdiff run --group users --env old,new --cwd my-project
   ```

   Useful options: `--sequential` (call one environment after the other),
   `--endpoint-timeout <ms>` (record a hung request as an error instead of
   blocking the group), `--no-preflight`, `--allow-superset`,
   `--seed-group <id>`. Re-run selected endpoints of a run with
   `shadowdiff rerun --run-id <id> --endpoints a,b`.

   To sweep every group, check once and loop:

   ```bash
   shadowdiff doctor --env old,new --cwd my-project || exit 1
   for g in my-project/groups/*.json; do
     shadowdiff run --group "$(basename "$g" .json)" --env old,new --no-preflight --cwd my-project
   done
   ```

4. **See progress.**

   ```bash
   shadowdiff status --cwd my-project
   ```

5. **Triage in the dashboard.**

   ```bash
   shadowdiff dashboard --cwd my-project       # --read-only, --port <n>, --no-open
   ```

Every command prints its options with `--help`.

## Desktop app

`apps/desktop` is an Electron shell around the same dashboard (it still needs
Bun installed). From the repo root:

```bash
bun run desktop:install
bun run desktop
```

See [apps/desktop/README.md](apps/desktop/README.md) for packaging and
environment variables.

## Project files

```
my-project/
  shadowdiff.json        # name, environments[], groups[]
  groups/<id>.json       # endpoints of one group
  secrets.json           # optional per-environment secrets (keep out of git)
  migration.json         # optional: name + group order for status / rules
  .shadowdiff/           # run store, triage rules, config backups (keep out of git)
```

The config schema (endpoints, diff rules, auth types) is defined with Zod in
[packages/core/src/schema.ts](packages/core/src/schema.ts).
Custom auth scripts run with Bun and get the environment's base URL in
`SHADOWDIFF_BASE_URL`; they print `{ "cookies"?, "headers"?, "queryParams"? }`
as JSON on stdout.

Projects created under the tool's former name keep working: when `shadowdiff.json` or `.shadowdiff/` is absent, an existing `parityloop.json` or `.parityloop/` is used instead, and custom auth scripts also get `PARITYLOOP_BASE_URL`.

## Repository layout

```
packages/core        engine: schema, templates, dependency graph, diff, runner, auth, run store
packages/config-gen  HAR / Postman / OpenAPI importers and the ASP.NET controller scan
packages/dashboard   dashboard server, read model, triage rules store, web UI
packages/cli         the shadowdiff command
apps/desktop         Electron desktop shell
```

Development: `bun run test` runs every package's tests; typecheck a package with
`bunx -p typescript@5 tsc --noEmit -p packages/<pkg>/tsconfig.json`.

## License

MIT, see [LICENSE](LICENSE).
