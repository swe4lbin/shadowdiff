#!/usr/bin/env bun

import { initCommand } from "./commands/init.js";
import { runCommand } from "./commands/run.js";
import { rerunCommand } from "./commands/rerun.js";
import { dashboardCommand } from "./commands/dashboard.js";
import { importHistoryCommand } from "./commands/import-history.js";
import { importCommand } from "./commands/import.js";
import { statusCommand } from "./commands/status.js";
import { doctorCommand } from "./commands/doctor.js";

const USAGE = `
Usage: shadowdiff <command> [options]

Commands:
  init            Generate endpoint configs from a codebase
  doctor          Preflight health check of the parity stack (auth/read/write)
  run             Run parity check for an endpoint group
  status          Print per-group parity progress from the latest runs
  rerun           Re-run specific failing endpoints from a previous run
  dashboard       Open the results dashboard
  import          Import API traffic (HAR / Postman / OpenAPI) into a config
  import-history  Import endpoint configs from a PowerShell parity framework

Run \`shadowdiff <command> --help\` for command-specific options.
`.trimStart();

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  switch (command) {
    case "init":
      await initCommand(args.slice(1));
      break;
    case "doctor":
      await doctorCommand(args.slice(1));
      break;
    case "run":
      await runCommand(args.slice(1));
      break;
    case "status":
      await statusCommand(args.slice(1));
      break;
    case "rerun":
      await rerunCommand(args.slice(1));
      break;
    case "dashboard":
      await dashboardCommand(args.slice(1));
      break;
    case "import":
      await importCommand(args.slice(1));
      break;
    case "import-history":
      await importHistoryCommand(args.slice(1));
      break;
    default:
      process.stdout.write(USAGE);
      process.exit(1);
  }
}

await main();
