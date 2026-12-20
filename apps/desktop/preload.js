// Secure bridge between the Electron main process and the dashboard renderer.
// Runs with contextIsolation in the isolated preload world, which DOES share
// the page DOM. We expose a minimal API to the page's main world AND wire the
// window-control dots ourselves here (the preload world can touch the DOM and
// call ipcRenderer directly), because injecting into the main world at preload
// time runs before the DOM exists.
const { contextBridge, ipcRenderer } = require("electron");

const api = {
  isDesktop: true,
  platform: process.platform,
  minimize: () => ipcRenderer.invoke("win:minimize"),
  toggleMaximize: () => ipcRenderer.invoke("win:maximize"),
  close: () => ipcRenderer.invoke("win:close"),
  isMaximized: () => ipcRenderer.invoke("win:isMaximized"),
  onWindowState: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on("window-state", handler);
    return () => ipcRenderer.removeListener("window-state", handler);
  },
};

// expose to the page (so the dashboard can detect desktop mode if it wants)
contextBridge.exposeInMainWorld("shadowdiffDesktop", api);

// --- wire the dashboard's traffic-light dots to real window controls --------
// macOS-style order: red = close, yellow = minimize, green = maximize.
function wireWindowControls() {
  const traffic = document.querySelector(".traffic");
  if (!traffic) return false;

  const red = traffic.querySelector(".r");
  const yellow = traffic.querySelector(".y");
  const green = traffic.querySelector(".g");

  // the title bar is -webkit-app-region:drag; opt the dots out so clicks land
  for (const el of [red, yellow, green]) {
    if (!el) continue;
    el.style.setProperty("-webkit-app-region", "no-drag");
    el.style.cursor = "pointer";
  }

  if (red) { red.title = "Close"; red.addEventListener("click", () => api.close()); }
  if (yellow) { yellow.title = "Minimize"; yellow.addEventListener("click", () => api.minimize()); }
  if (green) { green.title = "Maximize"; green.addEventListener("click", () => api.toggleMaximize()); }

  api.onWindowState((state) => {
    document.body.classList.toggle("win-maximized", !!(state && state.maximized));
  });
  return true;
}

function initWiring() {
  if (wireWindowControls()) return;
  // SPA may render the title bar after load; retry briefly until the dots exist.
  let tries = 0;
  const iv = setInterval(() => {
    tries += 1;
    if (wireWindowControls() || tries > 40) clearInterval(iv); // ~10s max
  }, 250);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initWiring);
} else {
  initWiring();
}
