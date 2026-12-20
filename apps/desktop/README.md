# ShadowDiff Desktop

A native desktop shell for the ShadowDiff dashboard. Turns the buildless web
SPA into a real downloadable app with a frameless OS window whose title-bar
"traffic-light" dots are wired to actual window controls.

## How it works

The dashboard backend is **Bun-specific** (`Bun.serve` + `bun:sqlite`), so the
Electron main process (Node) cannot host it in-process. Instead:

```
Electron main (Node)
  └─ spawns `bun run launcher.ts`        ← launcher.ts calls createServer()
        └─ Bun.serve dashboard on a free port, prints SHADOWDIFF_URL=…
  └─ opens a frameless BrowserWindow pointed at that URL
  └─ preload.js exposes window.shadowdiffDesktop AND wires the title-bar
        traffic-light dots (.r/.y/.g) → close / minimize / maximize
```

Outside Electron the dashboard is unchanged — `window.shadowdiffDesktop` is
undefined in a normal browser, so the bridge is a no-op and the dots stay
decorative.

## Prerequisites

- **Bun** on PATH (or set `SHADOWDIFF_BUN=/path/to/bun`). The app discovers Bun
  from `~/.bun/bin`, `%LOCALAPPDATA%\bun`, Homebrew paths, or PATH.
- **Node + npm** (only to install Electron and build installers).

## Run in dev

```bash
cd apps/desktop
npm install          # first time: pulls electron + electron-builder
npm start            # launches the app; on first run it asks for a project folder
```

On launch the app opens the last project, or prompts you to pick a folder
containing `shadowdiff.json`. Override with env vars:

```bash
SHADOWDIFF_PROJECT=/path/to/my-project npm start
```

## Build installers

```bash
npm run dist         # full installer (nsis / dmg / AppImage) for the host OS
npm run dist:dir     # unpacked dir build (faster, for smoke-testing packaging)
```

`electron-builder` bundles the `packages/` tree as extra resources; at runtime
the launcher loads `packages/dashboard/src/server.ts` from there. The end user
still needs Bun installed (the dashboard runtime); bundling a Bun binary is a
future enhancement.

## Files

| File | Role |
|---|---|
| `main.js` | Electron main: finds Bun, spawns the server, opens the window, IPC for window controls |
| `launcher.ts` | Bun-side: imports `createServer`, prints `SHADOWDIFF_URL=…` |
| `preload.js` | Context-isolated bridge; exposes `window.shadowdiffDesktop` and wires the traffic-light dots to real window controls on DOM ready |

## Known limitations

- End users need Bun installed separately (not yet bundled).
- Window controls map to the macOS-style dot order (red=close, yellow=minimize,
  green=maximize) on every platform; native per-OS chrome is not emulated.
