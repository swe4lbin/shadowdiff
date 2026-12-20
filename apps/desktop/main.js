// ShadowDiff desktop shell.
//
// The dashboard backend is Bun-specific (Bun.serve + bun:sqlite), so the
// Electron main process (Node) cannot host it in-process. Instead we spawn
// `bun` as a child running a tiny launcher that calls createServer(), wait for
// it to print its URL on stdout, then load that URL in a frameless window.
// The window's traffic-light controls are wired through preload -> ipc here,
// so the dashboard's title-bar dots become real minimize/maximize/close.

const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const { spawn, spawnSync } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

let serverProc = null;
let win = null;

// --- file logging ----------------------------------------------------------
// Electron detaches from the console on Windows, so stdout is invisible.
// Write a diagnostic log to a stable path so launches can be debugged.
const LOG_FILE = path.join(os.tmpdir(), "shadowdiff-desktop.log");
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(" ")}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    /* non-fatal */
  }
  process.stdout.write(line);
}
try {
  fs.writeFileSync(LOG_FILE, `=== ShadowDiff desktop start ${new Date().toISOString()} ===\n`);
} catch {
  /* non-fatal */
}

// --- locate the bun binary -------------------------------------------------
function findBun() {
  const win = process.platform === "win32";
  const exe = win ? "bun.exe" : "bun";

  // On Windows, Node's spawn() needs a real executable (.exe) — a bash shim
  // like "C:\Program Files\nodejs\bun" exists on disk but is not executable by
  // CreateProcess and fails with ENOENT. So on Windows we only accept paths
  // ending in .exe.
  const usable = (p) => {
    if (!p || !fs.existsSync(p)) return false;
    if (win && !p.toLowerCase().endsWith(".exe")) return false;
    return true;
  };

  // honour an explicit override first
  if (process.env.SHADOWDIFF_BUN && usable(process.env.SHADOWDIFF_BUN)) {
    return process.env.SHADOWDIFF_BUN;
  }

  // common install locations (incl. npm-global install: nodejs/node_modules/bun)
  const candidates = [
    path.join(process.env.USERPROFILE || process.env.HOME || "", ".bun", "bin", exe),
    path.join(process.env.LOCALAPPDATA || "", "bun", exe),
    win && path.join(process.env.ProgramFiles || "C:\\Program Files", "nodejs", "node_modules", "bun", "bin", exe),
    win && path.join(process.env.APPDATA || "", "npm", "node_modules", "bun", "bin", exe),
    "/usr/local/bin/bun",
    "/opt/homebrew/bin/bun",
  ].filter(Boolean);
  for (const c of candidates) {
    if (usable(c)) return c;
  }

  // fall back to PATH resolution; on Windows prefer a result that ends in .exe
  const which = win ? "where" : "which";
  const r = spawnSync(which, ["bun"], { encoding: "utf8" });
  if (r.status === 0) {
    const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const picked = win ? lines.find((l) => usable(l)) : lines.find((l) => fs.existsSync(l));
    if (picked) return picked;
  }

  return exe; // last resort: hope it's on PATH at spawn time
}

// --- locate the dashboard package (dev vs packaged) ------------------------
function dashboardRoot() {
  // packaged: extraResources copies packages/ next to the app
  const packaged = path.join(process.resourcesPath || "", "packages", "dashboard");
  if (fs.existsSync(packaged)) return packaged;
  // dev: apps/desktop/../../packages/dashboard
  return path.resolve(__dirname, "..", "..", "packages", "dashboard");
}

// --- resolve which migration/project to open -------------------------------
function resolveProject() {
  // 1) explicit env override
  if (process.env.SHADOWDIFF_PROJECT) {
    return { projectRoot: process.env.SHADOWDIFF_PROJECT, migrationName: process.env.SHADOWDIFF_MIGRATION || "" };
  }
  // 2) a saved last-opened project
  const stateFile = path.join(app.getPath("userData"), "last-project.json");
  if (fs.existsSync(stateFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (saved.projectRoot && fs.existsSync(saved.projectRoot)) return saved;
    } catch {
      /* ignore corrupt state */
    }
  }
  return null;
}

function saveProject(p) {
  try {
    fs.writeFileSync(path.join(app.getPath("userData"), "last-project.json"), JSON.stringify(p), "utf8");
  } catch {
    /* non-fatal */
  }
}

// Project config file; projects created before the rename have parityloop.json instead.
const CONFIG_FILES = ["shadowdiff.json", "parityloop.json"];
function findConfig(dir) {
  for (const name of CONFIG_FILES) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function pickProject() {
  const res = await dialog.showOpenDialog({
    title: "Open a ShadowDiff project",
    message: "Select the folder that contains shadowdiff.json",
    properties: ["openDirectory"],
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  const dir = res.filePaths[0];
  const cfgPath = findConfig(dir);
  if (!cfgPath) {
    await dialog.showMessageBox({
      type: "error",
      message: "No shadowdiff.json found in that folder.",
      detail: dir,
    });
    return null;
  }
  let migrationName = "";
  try {
    migrationName = JSON.parse(fs.readFileSync(cfgPath, "utf8")).name || "";
  } catch {
    /* leave blank */
  }
  return { projectRoot: dir, migrationName };
}

// --- spawn the Bun-backed dashboard server ---------------------------------
function startServer(project) {
  return new Promise((resolve, reject) => {
    const bun = findBun();
    const launcher = path.join(__dirname, "launcher.ts");
    const dashRoot = dashboardRoot();
    log("findBun ->", bun);
    log("dashboardRoot ->", dashRoot);
    log("project ->", project.projectRoot, "| migration:", project.migrationName || "(none)");
    log("spawning: bun run", launcher, "PORT=" + (process.env.SHADOWDIFF_PORT || "0"));
    const proc = spawn(
      bun,
      ["run", launcher],
      {
        env: {
          ...process.env,
          SHADOWDIFF_DASHBOARD_ROOT: dashRoot,
          SHADOWDIFF_PROJECT: project.projectRoot,
          SHADOWDIFF_MIGRATION: project.migrationName,
          SHADOWDIFF_PORT: process.env.SHADOWDIFF_PORT || "0", // 0 = let Bun pick a free port
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    serverProc = proc;

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        log("TIMEOUT: server did not print URL within 30s");
        reject(new Error("Dashboard server did not start within 30s"));
      }
    }, 30000);

    proc.on("error", (err) => {
      log("SPAWN ERROR:", String(err && err.message ? err.message : err));
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    proc.stdout.on("data", (buf) => {
      const text = buf.toString();
      // launcher prints exactly: SHADOWDIFF_URL=http://localhost:PORT
      const m = text.match(/SHADOWDIFF_URL=(\S+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        log("server ready at", m[1]);
        resolve(m[1]);
      }
      log("[bun]", text.trim());
    });
    proc.stderr.on("data", (buf) => log("[bun:err]", buf.toString().trim()));
    proc.on("exit", (code) => {
      log("bun exited, code", String(code));
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Bun server exited early with code ${code}`));
      }
    });
  });
}

function createWindow(url) {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 600,
    frame: false, // frameless — the dashboard renders its own title bar
    titleBarStyle: "hidden",
    backgroundColor: "#10141c",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.once("ready-to-show", () => {
    log("window ready-to-show; displaying");
    win.show();
  });
  win.webContents.on("did-fail-load", (_e, code, desc, validatedURL) => {
    log("did-fail-load:", String(code), desc, validatedURL);
  });
  win.webContents.on("did-finish-load", () => {
    log("window finished loading", url);
    // diagnostic: confirm the preload wired the title-bar window-control dots
    win.webContents
      .executeJavaScript(
        `(() => { const r = document.querySelector('.traffic .r'); ` +
          `return r ? (r.title || 'no-title') : 'no-dots'; })()`
      )
      .then((v) => log("window-control dots:", v === "Close" ? "wired ✓" : `NOT wired (${v})`))
      .catch(() => {});
    // optional QA screenshot hook: SHADOWDIFF_SCREENSHOT=<abs png path>
    const shotPath = process.env.SHADOWDIFF_SCREENSHOT;
    if (shotPath) {
      const theme = process.env.SHADOWDIFF_SCREENSHOT_THEME;
      const doShot = () => {
        win.webContents
          .capturePage()
          .then((img) => {
            fs.writeFileSync(shotPath, img.toPNG());
            log("screenshot written to", shotPath);
            if (process.env.SHADOWDIFF_SCREENSHOT_QUIT === "1") app.quit();
          })
          .catch((err) => log("screenshot failed:", String(err)));
      };
      setTimeout(() => {
        if (theme) {
          // flip the dashboard theme before capturing
          win.webContents
            .executeJavaScript(
              `document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});` +
                `try{localStorage.setItem('theme', ${JSON.stringify(theme)});}catch(e){}`
            )
            .then(() => setTimeout(doShot, 400))
            .catch(() => doShot());
        } else {
          doShot();
        }
      }, 1500); // let the SPA hydrate and render the overview
    }
  });
  log("creating window for", url);
  win.loadURL(url);

  // keep the dashboard's window-control state in sync
  const send = () => win.webContents.send("window-state", { maximized: win.isMaximized() });
  win.on("maximize", send);
  win.on("unmaximize", send);
}

// --- window-control IPC (wired to the dashboard's traffic-light dots) ------
ipcMain.handle("win:minimize", () => win && win.minimize());
ipcMain.handle("win:maximize", () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.handle("win:close", () => win && win.close());
ipcMain.handle("win:isMaximized", () => (win ? win.isMaximized() : false));

app.whenReady().then(async () => {
  log("app ready; log file at", LOG_FILE);
  let project = resolveProject();
  if (!project) {
    log("no project resolved; showing folder picker");
    project = await pickProject();
  }
  if (!project) {
    log("no project chosen; quitting");
    app.quit();
    return;
  }
  saveProject(project);

  try {
    const url = await startServer(project);
    createWindow(url);
  } catch (err) {
    log("STARTUP FAILED:", String(err && err.message ? err.message : err));
    await dialog.showMessageBox({
      type: "error",
      message: "Could not start the ShadowDiff dashboard.",
      detail: String(err && err.message ? err.message : err) + `\n\nLog: ${LOG_FILE}`,
    });
    app.quit();
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0 && project) {
      startServer(project).then(createWindow).catch(() => app.quit());
    }
  });
});

function shutdown() {
  if (serverProc && !serverProc.killed) {
    try {
      serverProc.kill();
    } catch {
      /* ignore */
    }
  }
}

app.on("window-all-closed", () => {
  shutdown();
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", shutdown);
process.on("exit", shutdown);
