"use strict";
// ShadowDiff dashboard SPA — talks to the local control server over fetch (boundary #3).

let META = { migrationName: "", allowRuns: true, actor: "local", groups: [] };
let CUR_GROUP = null;
let CUR_ENDPOINT = null;
let PENDING_ACCEPT = null; // {path, diffKind, groupId, endpointId}
let LAST_EXEC = null; // {ex, migrationName} — stashed for the exec-summary export (PDF/PNG)

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `${res.status} ${res.statusText}`);
  }
  return res.json();
}

// ---------- routing ----------
function setView(v) {
  document.querySelectorAll(".view").forEach((x) => x.classList.remove("active"));
  $("view-" + v).classList.add("active");
  window.scrollTo(0, 0);
}
function crumbs(html) { $("crumbs").innerHTML = html; }

function route(v, arg) {
  // reflect into the URL hash for shareable/bookmarkable deep links
  const hash = v === "overview" ? "#/"
    : v === "group" ? `#/group/${encodeURIComponent(arg || CUR_GROUP || "")}`
    : v === "diff" ? `#/diff/${encodeURIComponent(CUR_GROUP || "")}/${encodeURIComponent(arg || CUR_ENDPOINT || "")}`
    : `#/${v}`;
  if (location.hash !== hash) { location.hash = hash; return; } // hashchange handler will dispatch
  dispatch(v, arg);
}

function dispatch(v, arg) {
  if (v === "overview") { renderOverview(); crumbs(""); }
  else if (v === "group") { renderGroup(arg || CUR_GROUP); }
  else if (v === "diff") { renderDiff(CUR_GROUP, arg || CUR_ENDPOINT); }
  else if (v === "rules") { renderRules(); crumbs('/ <b>rules</b>'); setView("rules"); }
  else if (v === "config") { renderConfig(); crumbs('/ <b>config</b>'); setView("config"); }
  syncNavActive(v, arg);
}

// reflect the current route into the sidebar's active highlight
function syncNavActive(v, arg) {
  document.querySelectorAll(".nav-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.nav === v);
  });
  const activeGroup = v === "group" ? (arg || CUR_GROUP) : v === "diff" ? CUR_GROUP : null;
  document.querySelectorAll(".nav-grp").forEach((el) => {
    el.classList.toggle("active", el.dataset.group === activeGroup);
  });
}

function routeFromHash() {
  const h = decodeURIComponent(location.hash || "");
  const parts = h.replace(/^#\//, "").split("/").map((p) => decodeURIComponent(p));
  if (!parts[0]) { dispatch("overview"); return; }
  if (parts[0] === "group" && parts[1]) { CUR_GROUP = parts[1]; dispatch("group", parts[1]); return; }
  if (parts[0] === "diff" && parts[1] && parts[2]) { CUR_GROUP = parts[1]; CUR_ENDPOINT = parts[2]; dispatch("diff", parts[2]); return; }
  if (parts[0] === "rules") { dispatch("rules"); return; }
  if (parts[0] === "config") { dispatch("config"); return; }
  dispatch("overview");
}
window.addEventListener("hashchange", routeFromHash);

// ---------- overview ----------
async function renderOverview() {
  setView("overview");
  const el = $("view-overview");
  el.innerHTML = '<div class="loading">Loading…</div>';
  let ov;
  try { ov = await api("/api/overview"); }
  catch (e) { el.innerHTML = `<div class="empty">Could not load: ${esc(e.message)}</div>`; return; }

  renderNavGroups(ov);

  const maxGap = Math.max(1, ...ov.trend.map((t) => t.realGaps));
  const bars = ov.trend.map((t) => {
    const h = Math.max(6, Math.round((t.realGaps / maxGap) * 56));
    return `<div class="bar" style="height:${h}px"><span>${t.realGaps}</span></div>`;
  }).join("");

  const tiles = ov.groups.map((g) => {
    const tot = Math.max(1, g.pass + g.accepted + g.fail);
    const cls = g.fail > 0 ? "has-fail" : g.accepted > 0 ? "has-accept" : "all-pass";
    const casc = g.cascade + g.error;
    return `<div class="tile ${cls}" onclick="route('group','${esc(g.groupId)}')">
      <div class="name">${esc(g.groupId)}</div>
      <div class="counts">
        <span class="c-pass">✓${g.pass}</span>
        <span class="c-acc">◆${g.accepted}</span>
        <span class="c-fail">✕${g.fail}</span>
        ${casc ? `<span class="c-dim">↳${casc}</span>` : ""}
      </div>
      <div class="pct">
        <i style="width:${(g.pass / tot) * 100}%;background:var(--pass)"></i>
        <i style="width:${(g.accepted / tot) * 100}%;background:var(--accepted)"></i>
        <i style="width:${(g.fail / tot) * 100}%;background:var(--fail)"></i>
      </div></div>`;
  }).join("");

  const first = ov.trend.length ? ov.trend[0].realGaps : 0;
  const last = ov.trend.length ? ov.trend[ov.trend.length - 1].realGaps : 0;
  const delta = first - last;

  el.innerHTML = `
    <div class="detail-head">
      <h2>Overview</h2>
      <span class="meta">${esc(ov.migrationName || "")}</span>
      <span class="spacer"></span>
      ${META.allowRuns ? `<button class="btn btn-primary" onclick="runScope({kind:'full'})">▶ Run full sweep</button>` : `<span class="meta">read-only</span>`}
    </div>
    ${_execPanel(ov.executive, ov.migrationName)}
    <div class="scoreboard">
      <div class="score-card pass"><div class="n">${ov.pass}</div><div class="l">Pass</div></div>
      <div class="score-card accepted"><div class="n">${ov.accepted}</div><div class="l">Accepted (signed off)</div></div>
      <div class="score-card fail"><div class="n">${ov.fail}</div><div class="l">Real gaps remaining</div></div>
      <div class="score-card decide"><div class="n">${ov.needDecision}</div><div class="l">Need your decision</div></div>
    </div>
    <div class="section-title">Real gaps remaining — recent runs</div>
    <div class="trend">
      <div class="spark">${bars || '<span class="meta">no runs yet</span>'}</div>
      <div class="legend">${delta > 0 ? "Converging." : "&nbsp;"}<b>${delta >= 0 ? "−" : "+"}${Math.abs(delta)}</b>gaps since first shown run</div>
    </div>
    <div class="section-title">Groups <span class="dim">· ${ov.groups.length} swept · click to drill in</span></div>
    <div class="grid">${tiles || '<div class="empty">No groups found.</div>'}</div>`;
}

// Manager-legible executive summary — the budget-defending view.
function _execPanel(ex, migrationName) {
  if (!ex || !ex.totalEndpoints) return "";
  LAST_EXEC = { ex, migrationName: migrationName || "" }; // stash for export (PDF/PNG)
  const pct = ex.parityPct;
  const ringColor = pct >= 95 ? "var(--pass)" : pct >= 75 ? "var(--warn)" : "var(--fail)";
  // speed sentence
  let speed = "No latency captured.";
  if (ex.latencySamples > 0) {
    const m = ex.medianLatencyDeltaMs;
    if (m == null) speed = "No latency captured.";
    else if (m < -1) speed = `New stack is <b class="good">faster</b> — median ${_fmtMs(-m)} per request (${ex.faster} faster / ${ex.slower} slower of ${ex.latencySamples}).`;
    else if (m > 1) speed = `New stack is <b class="bad">slower</b> — median +${_fmtMs(m)} per request (${ex.faster} faster / ${ex.slower} slower of ${ex.latencySamples}).`;
    else speed = `Speed is <b>about the same</b> (${ex.faster} faster / ${ex.slower} slower of ${ex.latencySamples}).`;
  }
  const regressionTone = ex.unexplainedRegressions === 0 ? "good" : "bad";
  const headline = ex.unexplainedRegressions === 0
    ? "No unexplained regressions — every difference is accounted for."
    : `${ex.unexplainedRegressions} unexplained difference${ex.unexplainedRegressions === 1 ? "" : "s"} left to review.`;
  return `
    <div class="exec" id="exec-panel">
      <div class="exec-ring" style="--pct:${pct};--ring:${ringColor}">
        <div class="exec-ring-inner"><div class="exec-pct">${pct}%</div><div class="exec-pct-l">at parity</div></div>
      </div>
      <div class="exec-body">
        <div class="exec-head">Migration status — <span class="exec-mig">${esc(migrationName || "")}</span>
          <span class="exec-date">${new Date().toISOString().slice(0, 10)}</span>
          <span class="exec-export" data-noprint>
            <button class="btn btn-sm" title="Print / save as PDF" onclick="exportExecPDF()">PDF</button>
            <button class="btn btn-sm" title="Download a PNG snapshot" onclick="exportExecPNG()">PNG</button>
          </span>
        </div>
        <div class="exec-headline ${regressionTone}">${headline}</div>
        <div class="exec-metrics">
          <div class="exec-metric"><div class="m-n good">${ex.atParity}</div><div class="m-l">of ${ex.totalEndpoints} endpoints behave like the old system</div></div>
          <div class="exec-metric"><div class="m-n improve">${ex.signedOffImprovements}</div><div class="m-l">deliberate improvements signed off</div></div>
          <div class="exec-metric"><div class="m-n">${ex.signedOffAccepted}</div><div class="m-l">differences accepted as equivalent</div></div>
          <div class="exec-metric"><div class="m-n ${regressionTone}">${ex.unexplainedRegressions}</div><div class="m-l">unexplained regressions to review</div></div>
          ${ex.blocked ? `<div class="exec-metric"><div class="m-n dim">${ex.blocked}</div><div class="m-l">blocked (infra/dependency, not parity)</div></div>` : ""}
        </div>
        <div class="exec-speed">⚡ ${speed}</div>
        <div class="exec-foot" data-printonly>${ex.atParity}/${ex.totalEndpoints} endpoints at parity, ${ex.unexplainedRegressions} unexplained regression${ex.unexplainedRegressions === 1 ? "" : "s"}.</div>
      </div>
    </div>`;
}

// ---------- exec summary export ----------
// Plain-text speed line (no HTML tags) reused by the PNG renderer.
function _execSpeedText(ex) {
  if (!ex || !ex.latencySamples || ex.latencySamples <= 0) return "No latency captured.";
  const m = ex.medianLatencyDeltaMs;
  if (m == null) return "No latency captured.";
  if (m < -1) return `New stack is faster — median ${_fmtMs(-m)} per request (${ex.faster} faster / ${ex.slower} slower of ${ex.latencySamples}).`;
  if (m > 1) return `New stack is slower — median +${_fmtMs(m)} per request (${ex.faster} faster / ${ex.slower} slower of ${ex.latencySamples}).`;
  return `Speed is about the same (${ex.faster} faster / ${ex.slower} slower of ${ex.latencySamples}).`;
}

function _execHeadlineText(ex) {
  return ex.unexplainedRegressions === 0
    ? "No unexplained regressions — every difference is accounted for."
    : `${ex.unexplainedRegressions} unexplained difference${ex.unexplainedRegressions === 1 ? "" : "s"} left to review.`;
}

// PDF = the honest zero-dep route: a print-optimized stylesheet hides the shell
// chrome and lays out only #exec-panel as a one-page artifact; the OS print
// dialog's "Save as PDF" produces the real file.
function exportExecPDF() {
  if (!LAST_EXEC) { toast("Open the overview first — nothing to export"); return; }
  document.body.classList.add("printing-exec");
  // give layout a tick to settle before the modal print dialog grabs a snapshot
  const done = () => { document.body.classList.remove("printing-exec"); window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  setTimeout(() => window.print(), 60);
}

// PNG = build a self-contained SVG of the exec summary, rasterize it to PNG in
// the browser (SVG blob → Image → canvas → toBlob), then trigger a download.
// Zero dependencies, no server round-trip — uses the stashed LAST_EXEC numbers.
function exportExecPNG() {
  if (!LAST_EXEC) { toast("Open the overview first — nothing to export"); return; }
  const { ex, migrationName } = LAST_EXEC;
  const date = new Date().toISOString().slice(0, 10);
  const svg = _execSVG(ex, migrationName, date);

  const W = 1000, H = 540, SCALE = 2;
  const svgBlob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(svgBlob);
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = W * SCALE;
    canvas.height = H * SCALE;
    const ctx = canvas.getContext("2d");
    ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(img, 0, 0, W, H);
    URL.revokeObjectURL(url);
    canvas.toBlob((blob) => {
      if (!blob) { toast("✕ PNG export failed"); return; }
      const safe = (migrationName || "migration").replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "") || "migration";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${safe}-parity-${date}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      toast("✓ PNG downloaded");
    }, "image/png");
  };
  img.onerror = () => { URL.revokeObjectURL(url); toast("✕ Could not rasterize summary"); };
  img.src = url;
}

// Self-contained SVG (inline styles, system-sans fallback) mirroring the panel:
// parity ring, headline, metric tiles, plain-English speed line, migration + date.
function _execSVG(ex, migrationName, date) {
  const pct = ex.parityPct;
  const ringColor = pct >= 95 ? "#1a7f37" : pct >= 75 ? "#9a6700" : "#cf3049";
  const okTone = ex.unexplainedRegressions === 0;
  const headTone = okTone ? "#1a7f37" : "#9a6700";
  const x = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const speed = _execSpeedText(ex);
  const headline = _execHeadlineText(ex);
  const footline = `${ex.atParity}/${ex.totalEndpoints} endpoints at parity, ${ex.unexplainedRegressions} unexplained regression${ex.unexplainedRegressions === 1 ? "" : "s"}.`;

  // donut ring geometry
  const cx = 120, cy = 210, r = 78, sw = 20;
  const circ = 2 * Math.PI * r;
  const dash = (Math.max(0, Math.min(100, pct)) / 100) * circ;

  const tiles = [
    { n: ex.atParity, l: `of ${ex.totalEndpoints} endpoints behave\nlike the old system`, c: "#1a7f37" },
    { n: ex.signedOffImprovements, l: "deliberate improvements\nsigned off", c: "#0f9b8e" },
    { n: ex.signedOffAccepted, l: "differences accepted\nas equivalent", c: "#1a1f29" },
    { n: ex.unexplainedRegressions, l: "unexplained regressions\nto review", c: okTone ? "#1a7f37" : "#cf3049" },
  ];
  const tileX = 280, tileY = 150, tileW = 168, tileH = 92, gap = 18;
  const tilesSvg = tiles.map((t, i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const tx = tileX + col * (tileW + gap);
    const ty = tileY + row * (tileH + gap);
    const lines = t.l.split("\n").map((ln, j) =>
      `<text x="${tx + 16}" y="${ty + 60 + j * 16}" font-size="13" fill="#5b6573">${x(ln)}</text>`).join("");
    return `<g>
      <rect x="${tx}" y="${ty}" width="${tileW}" height="${tileH}" rx="10" fill="#ffffff" stroke="#d2d7df" stroke-width="1.25"/>
      <text x="${tx + 16}" y="${ty + 40}" font-size="30" font-weight="700" fill="${t.c}" font-family="ui-monospace,Menlo,Consolas,monospace">${x(t.n)}</text>
      ${lines}
    </g>`;
  }).join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="540" viewBox="0 0 1000 540" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
  <rect x="0" y="0" width="1000" height="540" fill="#ffffff"/>
  <rect x="0" y="0" width="1000" height="540" rx="0" fill="none"/>
  <rect x="20" y="20" width="960" height="500" rx="16" fill="#ffffff" stroke="#d2d7df" stroke-width="1.5"/>

  <text x="48" y="64" font-size="13" letter-spacing="0.7" fill="#5b6573">MIGRATION STATUS — <tspan fill="#1f6feb" font-weight="600">${x(migrationName || "")}</tspan></text>
  <text x="952" y="64" font-size="13" fill="#8a94a4" text-anchor="end">${x(date)}</text>
  <text x="48" y="100" font-size="24" font-weight="700" fill="${headTone}" letter-spacing="-0.3">${x(headline)}</text>

  <!-- parity ring -->
  <g transform="translate(48,40)">
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#e7eaef" stroke-width="${sw}"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${ringColor}" stroke-width="${sw}"
      stroke-linecap="round" stroke-dasharray="${dash.toFixed(2)} ${circ.toFixed(2)}"
      transform="rotate(-90 ${cx} ${cy})"/>
    <text x="${cx}" y="${cy + 4}" font-size="40" font-weight="700" fill="#1a1f29" text-anchor="middle" font-family="ui-monospace,Menlo,Consolas,monospace">${pct}%</text>
    <text x="${cx}" y="${cy + 28}" font-size="12" letter-spacing="0.6" fill="#5b6573" text-anchor="middle">AT PARITY</text>
  </g>

  ${tilesSvg}

  <line x1="280" y1="368" x2="952" y2="368" stroke="#e2e5ea" stroke-width="1"/>
  <text x="280" y="398" font-size="15" fill="#1a1f29">⚡ ${x(speed)}</text>
  <text x="48" y="492" font-size="14" font-weight="600" fill="#1a1f29">${x(footline)}</text>
  <text x="952" y="492" font-size="11" fill="#8a94a4" text-anchor="end">ShadowDiff</text>
</svg>`;
}

// ---------- group ----------
function _fmtMs(ms) {
  if (ms == null) return "—";
  return ms >= 1000 ? (ms / 1000).toFixed(2) + "s" : Math.round(ms) + "ms";
}
// old→new latency cell with a faster/slower badge
function _speedCell(e) {
  if (e.oldMs == null || e.newMs == null) return '<span class="dim">—</span>';
  const d = e.latencyDeltaMs;
  let badge = "";
  if (d != null) {
    if (d < -1) badge = `<span class="speed faster" title="new is faster">▼ ${_fmtMs(-d)}</span>`;
    else if (d > 1) badge = `<span class="speed slower" title="new is slower">▲ ${_fmtMs(d)}</span>`;
    else badge = `<span class="speed same">≈</span>`;
  }
  return `<span class="mono" style="font-size:11px;">${_fmtMs(e.oldMs)}→${_fmtMs(e.newMs)}</span> ${badge}`;
}

async function renderGroup(groupId) {
  if (!groupId) return route("overview");
  CUR_GROUP = groupId;
  setView("group");
  crumbs(`/ <b>${esc(groupId)}</b>`);
  const el = $("view-group");
  el.innerHTML = '<div class="loading">Loading…</div>';
  let gv;
  try { gv = await api("/api/group?group=" + encodeURIComponent(groupId)); }
  catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }

  const rows = gv.endpoints.map((e) => {
    const isCasc = e.status === "cascade" || e.status === "error";
    const codes = (e.statusA != null || e.statusB != null) ? `${e.statusA ?? "—"}→${e.statusB ?? "—"}` : "—";
    const badge = `<span class="badge ${e.status}">${e.status}</span>`;
    const diffLabel = e.openCount ? e.openCount : (e.acceptedCount ? `${e.acceptedCount}◆` : "—");
    return `<tr class="row ${isCasc ? "cascade" : ""}" onclick="route('diff','${esc(e.endpointId)}')">
      <td>${esc(e.endpointId)}</td>
      <td class="meta">${codes}</td>
      <td>${badge}</td>
      <td class="${e.openCount ? "diffcount" : ""}">${diffLabel}</td>
      <td>${_speedCell(e)}</td>
      <td style="color:var(--dim)">${e.durationMs ? (e.durationMs / 1000).toFixed(1) + "s" : "—"}</td>
      <td><a onclick="event.stopPropagation();runScope({kind:'endpoint',groupId:'${esc(groupId)}',endpointId:'${esc(e.endpointId)}'})">re-run</a></td>
    </tr>`;
  }).join("");

  el.innerHTML = `
    <div class="detail-head">
      <a onclick="route('overview')">← Overview</a>
      <h2 class="mono">${esc(groupId)}</h2>
      <span class="spacer"></span>
      <button class="btn btn-sm" onclick="runScope({kind:'group',groupId:'${esc(groupId)}'})">▶ Re-run group</button>
    </div>
    <table>
      <thead><tr><th>Endpoint</th><th>Status codes</th><th>Status</th><th>Open diffs</th><th>Speed (old→new)</th><th>Duration</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="7" class="empty">No endpoints.</td></tr>'}</tbody>
    </table>
    <p style="color:var(--dim);font-size:11px;margin-top:8px;">↳ dimmed rows are cascade/error — they failed because a dependency failed or the request errored, not a real diff. ◆ = accepted diffs. Speed compares old vs new response latency from this sweep (single-sample — warm up + re-run for a trustworthy number).</p>`;
}

// ---------- diff detail ----------
function jsonBlock(obj) {
  if (obj === undefined || obj === null) return '<span class="meta">no body captured</span>';
  let body = obj;
  if (obj.body !== undefined) body = obj.body;
  try { return esc(JSON.stringify(body, null, 2)); }
  catch { return esc(String(body)); }
}

// Build a map of normalized diff path -> kind, so the JSON panels can color
// fields. Paths from core look like "form.formId" or "items[0].id"; we key on
// the trailing field name AND the dotted path so nested lines can be matched.
function diffPathMap(diffs) {
  const m = new Map();
  for (const d of diffs || []) {
    if (!d || !d.path) continue;
    if (d.resolution && d.resolution !== "open") continue; // only color unresolved
    m.set(d.path, d.kind);
    const leaf = d.path.split(/[.\[]/).pop().replace(/\]$/, "");
    if (leaf && !m.has("#leaf:" + leaf)) m.set("#leaf:" + leaf, d.kind);
  }
  return m;
}

// Render JSON with per-line coloring. `side` is "old" or "new":
//   - missing (in old, not new): highlight on the OLD side (it's the dropped field)
//   - extra   (in new, not old): highlight on the NEW side (it's the added field)
//   - value/type mismatch: highlight on BOTH sides (the value differs)
function jsonBlockColored(obj, diffs, side) {
  if (obj === undefined || obj === null) return '<span class="meta">no body captured</span>';
  let body = obj;
  if (obj.body !== undefined) body = obj.body;
  let text;
  try { text = JSON.stringify(body, null, 2); }
  catch { return esc(String(body)); }
  if (text === undefined) return '<span class="meta">no body captured</span>';
  const map = diffPathMap(diffs);
  if (map.size === 0) return esc(text);

  const lines = text.split("\n");
  return lines.map((line) => {
    const km = line.match(/^\s*"([^"]+)"\s*:/);
    if (!km) return esc(line);
    const key = km[1];
    const kind = map.get("#leaf:" + key);
    if (!kind) return esc(line);
    const showOnOld = kind === "missing" || kind === "value_mismatch" || kind === "type_mismatch";
    const showOnNew = kind === "extra" || kind === "value_mismatch" || kind === "type_mismatch";
    const show = (side === "old" && showOnOld) || (side === "new" && showOnNew);
    if (!show) return esc(line);
    const cls = kind === "missing" ? "jl-missing"
      : kind === "extra" ? "jl-extra"
      : "jl-changed";
    return `<span class="${cls}">${esc(line)}</span>`;
  }).join("\n");
}

async function renderDiff(groupId, endpointId) {
  if (!groupId || !endpointId) return route("overview");
  CUR_GROUP = groupId; CUR_ENDPOINT = endpointId;
  setView("diff");
  crumbs(`/ ${esc(groupId)} / <b>${esc(endpointId)}</b>`);
  const el = $("view-diff");
  el.innerHTML = '<div class="loading">Loading…</div>';
  let ep;
  try { ep = await api(`/api/endpoint?group=${encodeURIComponent(groupId)}&endpoint=${encodeURIComponent(endpointId)}`); }
  catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }

  const open = ep.diffs.filter((d) => d.resolution === "open");
  const accepted = ep.diffs.filter((d) => d.resolution === "accepted");
  const improvement = ep.diffs.filter((d) => d.resolution === "improvement");
  const noise = ep.diffs.filter((d) => d.resolution === "noise");
  const statusBadge = `<span class="badge ${ep.status}">${ep.status}</span>`;
  const codes = (ep.statusA != null || ep.statusB != null) ? `<span class="meta mono">${ep.statusA ?? "—"} → ${ep.statusB ?? "—"}</span>` : "";

  const decisionFor = (d) => {
    const kindLabel = d.kind.replace("_", " ");
    const detail = d.kind === "missing" ? `present in old, absent in new (${esc(d.expected || "")})`
      : d.kind === "extra" ? `new adds this (${esc(d.actual || "")})`
      : `old <code class="inl">${esc(d.expected || "")}</code> → new <code class="inl">${esc(d.actual || "")}</code>`;
    return `<div class="decision is-${d.kind === "missing" ? "missing" : "changed"}">
      <div class="top">
        <span class="path">${esc(d.path)}</span>
        <span class="kind ${d.kind}">${esc(kindLabel)}</span>
        <span class="meta">${detail}</span>
      </div>
      <div class="actions">
        <button class="btn btn-sm btn-accept" onclick="openAccept('${esc(d.path)}','${d.kind}','accepted')">✓ Accept (equivalent)</button>
        <button class="btn btn-sm btn-improve" onclick="openAccept('${esc(d.path)}','${d.kind}','improvement')">★ Intentional improvement</button>
        <button class="btn btn-sm" onclick="openAccept('${esc(d.path)}','${d.kind}','noise')">🔇 Suppress as noise</button>
      </div></div>`;
  };

  const acceptedFor = (d) => {
    const stamp = d.resolution === "accepted" ? "Accepted as equivalent"
      : d.resolution === "improvement" ? "Intentional improvement — signed off"
      : "Suppressed";
    return `<div class="decision is-accepted">
      <div class="top"><span class="path">${esc(d.path)}</span><span class="kind ${d.resolution}">${d.resolution}</span>
        <span class="meta">${esc(d.kind.replace("_", " "))}</span></div>
      <div class="accepted-stamp">${d.resolution === "improvement" ? "★" : "✓"} ${stamp} via rule
        <a onclick="route('rules')">view in audit trail</a></div>
      <div class="actions"><button class="btn btn-sm" onclick="revokeRule('${esc(d.ruleId)}')">↩ Revoke</button></div>
    </div>`;
  };

  el.innerHTML = `
    <div class="detail-head">
      <a onclick="route('group')">← ${esc(groupId)}</a>
      <h2 class="mono">${esc(endpointId)}</h2>
      ${statusBadge} ${codes}
      <span class="spacer"></span>
      <button class="btn btn-sm" onclick="runScope({kind:'endpoint',groupId:'${esc(groupId)}',endpointId:'${esc(endpointId)}'})">▶ Re-run</button>
    </div>
    <div class="diff-layout">
      <div class="diff-col"><h3>OLD <span class="env">· reference (A)</span></h3><pre class="json">${jsonBlockColored(ep.requestA, ep.diffs, "old")}</pre></div>
      <div class="diff-col"><h3>NEW <span class="env">· candidate (B)</span></h3><pre class="json">${jsonBlockColored(ep.requestB, ep.diffs, "new")}</pre></div>
    </div>
    ${ep.diffs.some((d) => d.resolution === "open") ? `<div class="diff-legend"><span class="jl-missing">▍</span> dropped in new <span class="jl-extra">▍</span> added in new <span class="jl-changed">▍</span> value changed</div>` : ""}
    <div class="decisions">
      ${open.length ? `<div class="section-title">Open — need a decision (${open.length})</div>` + open.map(decisionFor).join("") : ""}
      ${improvement.length ? `<div class="section-title">★ Intentional improvements (${improvement.length})</div>` + improvement.map(acceptedFor).join("") : ""}
      ${accepted.length ? `<div class="section-title">Accepted as equivalent (${accepted.length})</div>` + accepted.map(acceptedFor).join("") : ""}
      ${noise.length ? `<div class="section-title">Suppressed as noise (${noise.length})</div>` + noise.map(acceptedFor).join("") : ""}
      ${ep.diffs.length === 0 ? '<div class="empty">No differences — clean pass. ✓</div>' : ""}
    </div>`;
}

// ---------- accept modal ----------
function openAccept(path, diffKind, ruleKind) {
  PENDING_ACCEPT = { path, diffKind, ruleKind, groupId: CUR_GROUP, endpointId: CUR_ENDPOINT };
  $("modal-title").textContent =
    ruleKind === "accepted" ? "Accept difference (equivalent)"
    : ruleKind === "improvement" ? "Mark as intentional improvement"
    : "Suppress as noise";
  $("modal-path").textContent = `${path} · ${diffKind} · ${CUR_ENDPOINT}`;
  $("modal-reason").value = "";
  const field = path.split(/[.\[]/).pop().replace(/\]$/, "");
  $("modal-scope").innerHTML = `
    <option value="endpoint|${esc(path)}">This endpoint only (${esc(CUR_ENDPOINT)})</option>
    <option value="migration|**.${esc(field)}">This field everywhere (**.${esc(field)}) — global to migration</option>
    <option value="category|${esc(path)}">This category (${esc(CUR_GROUP)}-*)</option>`;
  $("modal").classList.add("show");
}
function closeModal() { $("modal").classList.remove("show"); PENDING_ACCEPT = null; }

async function submitAccept() {
  if (!PENDING_ACCEPT) return;
  const reason = $("modal-reason").value.trim();
  if (!reason) { $("modal-reason").focus(); return; }
  const [scope, pathPattern] = $("modal-scope").value.split("|");
  const body = {
    kind: PENDING_ACCEPT.ruleKind,
    scope,
    path: pathPattern,
    diffKind: PENDING_ACCEPT.diffKind,
    reason,
  };
  if (scope === "category") body.scopeRef = PENDING_ACCEPT.groupId;
  if (scope === "endpoint") body.scopeRef = PENDING_ACCEPT.endpointId;
  const g = PENDING_ACCEPT.groupId, e = PENDING_ACCEPT.endpointId;
  closeModal();
  try {
    await api("/api/rules", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    toast("✓ Recorded — diff moved out of the open bucket");
    renderDiff(g, e);
  } catch (err) { toast("✕ " + err.message); }
}

async function revokeRule(id) {
  try {
    await api("/api/rules/" + encodeURIComponent(id), { method: "DELETE" });
    toast("↩ Rule revoked — diff back in the open bucket");
    renderDiff(CUR_GROUP, CUR_ENDPOINT);
  } catch (err) { toast("✕ " + err.message); }
}

// ---------- rules / audit ----------
async function renderRules() {
  const el = $("view-rules");
  el.innerHTML = '<div class="loading">Loading…</div>';
  let rules;
  try { rules = await api("/api/rules"); }
  catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const rows = rules.map((r) => {
    const scope = r.scope === "migration" ? "Migration (global)" : r.scope === "category" ? `Category (${esc(r.scopeRef || "")})` : `Endpoint (${esc(r.scopeRef || "")})`;
    const when = new Date(r.createdAt).toISOString().slice(0, 10);
    return `<tr>
      <td>${esc(r.path)}</td>
      <td><span class="badge ${r.kind}">${r.kind}</span></td>
      <td class="meta">${r.diffKind === "any" ? "any" : esc(r.diffKind)}</td>
      <td>${scope}</td>
      <td>${esc(r.reason)}</td>
      <td class="meta">${esc(r.actor)} · ${when}</td>
      <td><a onclick="revokeRule('${esc(r.id)}')">delete</a></td>
    </tr>`;
  }).join("");
  el.innerHTML = `
    <div class="detail-head">
      <a onclick="route('overview')">← Overview</a><h2>Rules &amp; acceptances</h2>
      <span class="meta">the audit trail — everything deliberately suppressed or accepted in this migration</span>
    </div>
    <table>
      <thead><tr><th>Path</th><th>Kind</th><th>Diff</th><th>Scope</th><th>Reason</th><th>By · when</th><th></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="7" class="empty">No rules yet. Accept or suppress a diff to start the audit trail.</td></tr>'}</tbody>
    </table>`;
}

// ---------- config viewer / editor ----------
// Reads & writes the RAW groups/<id>.json via /api/config/*. The working model
// (CFG_GROUP) keeps each endpoint's full parsed object so fields the editor does
// NOT manage (validationRules, pathParameters, bodyRaw, legacy keys…) survive a
// save untouched. Template tokens like {{runtime.x}} are never coerced.
let CFG_LIST = [];        // [{id,name,endpointCount}]
let CFG_INVALID = [];     // [{id,error}]
let CFG_CUR_GROUP_ID = null;
let CFG_GROUP = null;     // full working EndpointGroup (mutable)
let CFG_OPEN_EP = null;   // index of the expanded endpoint, or null
let CFG_EDIT = null;      // transient editor state for the open endpoint
let CFG_SAVE_ERR = "";    // last save/validation error to surface

async function renderConfig() {
  setView("config");
  const el = $("view-config");
  el.innerHTML = '<div class="loading">Loading…</div>';
  try {
    const r = await api("/api/config/groups");
    CFG_LIST = r.groups || [];
    CFG_INVALID = r.invalid || [];
  } catch (e) {
    el.innerHTML = `<div class="empty">Could not load config: ${esc(e.message)}</div>`;
    return;
  }
  _renderConfigShell();
  if (CFG_CUR_GROUP_ID && CFG_LIST.some((g) => g.id === CFG_CUR_GROUP_ID)) {
    loadCfgGroup(CFG_CUR_GROUP_ID);
  }
}

function _renderConfigShell() {
  const el = $("view-config");
  const items = CFG_LIST.map((g) => `
    <div class="cfg-list-item ${g.id === CFG_CUR_GROUP_ID ? "active" : ""}" data-cfg-group="${esc(g.id)}" onclick="selectCfgGroup('${esc(g.id)}')">
      <span class="gn">${esc(g.id)}</span><span class="ct">${g.endpointCount}</span>
    </div>`).join("");
  const invalid = CFG_INVALID.length
    ? `<div class="cfg-invalid">⚠ ${CFG_INVALID.length} group file(s) failed validation and are hidden: ${CFG_INVALID.map((i) => esc(i.id)).join(", ")}</div>`
    : "";
  el.innerHTML = `
    <div class="detail-head">
      <a onclick="route('overview')">← Overview</a><h2>Config</h2>
      <span class="meta">view &amp; edit the raw endpoint group definitions (groups/&lt;id&gt;.json)${META.allowRuns ? "" : " · read-only mode"}</span>
    </div>
    ${invalid}
    <div class="cfg-layout">
      <div class="cfg-list">${items || '<div class="empty">No groups.</div>'}</div>
      <div class="cfg-main" id="cfg-main"><div class="empty">Select a group on the left to view its endpoints.</div></div>
    </div>`;
}

function selectCfgGroup(id) {
  CFG_CUR_GROUP_ID = id;
  CFG_OPEN_EP = null;
  CFG_SAVE_ERR = "";
  document.querySelectorAll(".cfg-list-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.cfgGroup === id);
  });
  loadCfgGroup(id);
}

async function loadCfgGroup(id) {
  const main = $("cfg-main");
  if (main) main.innerHTML = '<div class="loading">Loading…</div>';
  try {
    CFG_GROUP = await api("/api/config/group?group=" + encodeURIComponent(id));
  } catch (e) {
    if (main) main.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    return;
  }
  CFG_OPEN_EP = null;
  CFG_SAVE_ERR = "";
  renderCfgMain();
}

// chip / capture summary for a table row
function _cfgRowChips(ep) {
  const chips = [];
  const hasBody = ep.body !== undefined && ep.body !== null
    && !(typeof ep.body === "object" && !Array.isArray(ep.body) && Object.keys(ep.body).length === 0)
    && !(Array.isArray(ep.body) && ep.body.length === 0);
  if (hasBody) chips.push('<span class="chip body">body</span>');
  if (Array.isArray(ep.dependsOn) && ep.dependsOn.length) chips.push(`<span class="chip deps">deps ${ep.dependsOn.length}</span>`);
  if (ep.captureAs) chips.push('<span class="chip cap">captureAs</span>');
  if (ep.captureMap && Object.keys(ep.captureMap).length) chips.push(`<span class="chip cap">captureMap ${Object.keys(ep.captureMap).length}</span>`);
  return chips.length ? `<span class="cfg-chips">${chips.join("")}</span>` : '<span class="dim">—</span>';
}

function _methodBadge(m) {
  return `<span class="method-badge ${esc(String(m || "").toLowerCase())}">${esc(m || "?")}</span>`;
}

function renderCfgMain() {
  const main = $("cfg-main");
  if (!main || !CFG_GROUP) return;
  const eps = CFG_GROUP.endpoints || [];
  const rows = eps.map((ep, i) => {
    const open = i === CFG_OPEN_EP;
    const row = `
      <tr class="row" onclick="toggleCfgEp(${i})">
        <td>${_methodBadge(ep.method)}</td>
        <td>${esc(ep.name || "")}<div class="dim" style="font-size:11px">${esc(ep.id || "")}</div></td>
        <td class="mono" style="font-size:11px;word-break:break-all;">${esc(ep.path || "")}</td>
        <td>${_cfgRowChips(ep)}</td>
        <td style="text-align:right;color:var(--dim)">${open ? "▾" : "▸"}</td>
      </tr>`;
    const editor = open
      ? `<tr class="cfg-editor-row"><td colspan="5">${_cfgEditor(ep, i)}</td></tr>`
      : "";
    return row + editor;
  }).join("");

  main.innerHTML = `
    <div class="detail-head">
      <h2 class="mono">${esc(CFG_GROUP.id)}</h2>
      <span class="meta">${esc(CFG_GROUP.name || "")} · ${eps.length} endpoint(s)</span>
      <span class="spacer"></span>
      ${META.allowRuns
        ? `<button class="btn btn-primary btn-sm" onclick="saveCfgGroup()">Save group</button>`
        : `<span class="meta">read-only — saving disabled</span>`}
    </div>
    <div class="cfg-group-opts">
      <label class="cfg-check" title="When on, every endpoint in this group treats the new API adding fields as a pass (unless an endpoint overrides it). Dropped or changed fields still fail.">
        <input type="checkbox" id="cfg-group-superset" ${CFG_GROUP.allowSuperset ? "checked" : ""} ${META.allowRuns ? "" : "disabled"} onchange="cfgSetGroupSuperset(this.checked)">
        allow superset (group default) — new may add fields without failing parity
      </label>
    </div>
    ${CFG_SAVE_ERR ? `<div class="cfg-err">${esc(CFG_SAVE_ERR)}</div>` : ""}
    <table>
      <thead><tr><th style="width:64px">Method</th><th style="width:34%">Name / id</th><th>Path</th><th style="width:170px">Has</th><th style="width:30px"></th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5" class="empty">No endpoints.</td></tr>'}</tbody>
    </table>
    <p class="cfg-subtle">Click a row to expand its structured editor. Template tokens like <code class="inl">{{runtime.x}}</code> are preserved verbatim. Empty optional fields are omitted on save.</p>`;
}

// Build the per-endpoint structured editor HTML from the working model + CFG_EDIT.
function _cfgEditor(ep, idx) {
  const siblingIds = (CFG_GROUP.endpoints || []).map((e) => e.id).filter((id) => id && id !== ep.id);
  const dl = `<datalist id="cfg-dep-dl">${siblingIds.map((id) => `<option value="${esc(id)}">`).join("")}</datalist>`;

  const methods = ["GET", "POST", "PUT", "DELETE"];
  if (ep.method && !methods.includes(ep.method)) methods.push(ep.method);
  const methodOpts = methods.map((m) => `<option value="${esc(m)}" ${m === ep.method ? "selected" : ""}>${esc(m)}</option>`).join("");

  const field = (label, inner) => `<div class="cfg-field"><label>${label}</label><div>${inner}</div></div>`;
  const txt = (f, v) => `<input class="cfg-in" data-f="${f}" value="${esc(v ?? "")}">`;

  // dependsOn chip editor
  const depChips = (CFG_EDIT.deps || []).map((d, i) =>
    `<span class="chip-rm">${esc(d)}<button title="remove" onclick="cfgRemoveDep(${i})">×</button></span>`).join("");
  const depEditor = `<div class="chip-editor">${depChips}
    <input class="cfg-in chip-add" list="cfg-dep-dl" id="cfg-dep-add" placeholder="add dependency id…"
      onkeydown="if(event.key==='Enter'){event.preventDefault();cfgAddDep();}">
    <button class="btn btn-sm" onclick="cfgAddDep()">add</button>${dl}</div>`;

  // captureMap + queryParameters kv editors
  const kvEditor = (name, arr) => {
    const rows = (arr || []).map((pair, i) => `
      <div class="kv-row" data-kvrow="${name}" data-i="${i}">
        <input class="cfg-in kv-k" value="${esc(pair[0])}" placeholder="key">
        <input class="cfg-in kv-v" value="${esc(pair[1])}" placeholder="value">
        <button class="kv-rm" title="remove" onclick="cfgRemoveKv('${name}',${i})">×</button>
      </div>`).join("");
    return `<div class="kv-rows" id="cfg-kv-${name}">${rows}</div>
      <button class="btn btn-sm" style="margin-top:6px" onclick="cfgAddKv('${name}')">+ add pair</button>`;
  };

  // body hybrid editor
  const bodyEditor = _cfgBodyEditor(ep);

  return `<div class="cfg-editor" id="cfg-editor">
    ${field("Method", `<select class="cfg-sel" data-f="method">${methodOpts}</select>`)}
    ${field("Id", txt("id", ep.id))}
    ${field("Name", txt("name", ep.name))}
    ${field("Path", txt("path", ep.path))}
    ${field("captureAs", txt("captureAs", ep.captureAs))}
    ${field("expectedStatusCode", `<input class="cfg-in" type="number" data-f="expectedStatusCode" value="${ep.expectedStatusCode ?? ""}">`)}
    ${field("allowSuperset", `<label class="cfg-check"><input type="checkbox" data-f="allowSuperset" ${ep.allowSuperset ? "checked" : ""}> new may add fields without failing parity</label>`)}
    ${field("dependsOn", depEditor)}
    ${field("captureMap", kvEditor("cap", CFG_EDIT.cap))}
    ${field("queryParameters", kvEditor("qp", CFG_EDIT.qp))}
    ${field("body", bodyEditor)}
  </div>`;
}

function _cfgBodyEditor(ep) {
  const raw = CFG_EDIT.bodyMode === "raw";
  const toggle = `<div class="cfg-toolbar" style="margin-bottom:8px">
    <button class="btn btn-sm" onclick="cfgToggleBodyRaw()">${raw ? "↩ structured editor" : "{ } raw JSON"}</button>
    <span class="cfg-subtle">tokens like {{guid}} stay as strings</span></div>`;
  const body = ep.body;
  const isPlainObj = body && typeof body === "object" && !Array.isArray(body);

  if (raw || !isPlainObj) {
    if (body === undefined) {
      // no body — offer a single textarea (empty = omitted on save)
      return toggle + `<textarea class="cfg-ta" data-body-raw placeholder="(no body) — enter JSON to add one"></textarea>`;
    }
    let text = "";
    try { text = JSON.stringify(body, null, 2); } catch { text = String(body); }
    return toggle + `<textarea class="cfg-ta" data-body-raw style="min-height:120px">${esc(text)}</textarea>`;
  }

  // structured: top-level keys
  const rows = Object.keys(body).map((key) => {
    const v = body[key];
    const prim = typeof v === "string" || typeof v === "number" || typeof v === "boolean";
    if (prim) {
      const type = typeof v;
      return `<div class="cfg-field" style="grid-template-columns:160px 1fr">
        <label style="text-transform:none;font-family:var(--mono)">${esc(key)}</label>
        <input class="cfg-in" data-body-key="${esc(key)}" data-body-type="${type}" value="${esc(String(v))}"></div>`;
    }
    let text = "";
    try { text = JSON.stringify(v, null, 2); } catch { text = String(v); }
    return `<div><div class="cfg-body-key">${esc(key)} (nested JSON)</div>
      <textarea class="cfg-ta" data-body-json="${esc(key)}">${esc(text)}</textarea></div>`;
  }).join("");
  return toggle + `<div data-body-structured class="kv-rows">${rows || '<span class="dim">empty object</span>'}</div>`;
}

// Open/close an endpoint's editor. Captures the currently-open one first so edits aren't lost.
function toggleCfgEp(idx) {
  if (CFG_OPEN_EP !== null) _cfgCapture({ lenient: true });
  if (CFG_OPEN_EP === idx) {
    CFG_OPEN_EP = null;
    CFG_EDIT = null;
  } else {
    CFG_OPEN_EP = idx;
    _cfgInitEdit(CFG_GROUP.endpoints[idx]);
  }
  renderCfgMain();
}

// Seed transient editor state (chip list + kv pair arrays + body mode) from an endpoint.
function _cfgInitEdit(ep) {
  const body = ep.body;
  const isPlainObj = body && typeof body === "object" && !Array.isArray(body);
  CFG_EDIT = {
    deps: Array.isArray(ep.dependsOn) ? ep.dependsOn.slice() : [],
    cap: Object.entries(ep.captureMap || {}).map(([k, v]) => [k, v]),
    qp: Object.entries(ep.queryParameters || {}).map(([k, v]) => [k, String(v)]),
    bodyMode: isPlainObj ? "structured" : "raw",
  };
}

// Coerce a structured-body input back to a value, preserving template tokens verbatim.
function _cfgCoerceBody(val, type) {
  if (typeof val === "string" && val.includes("{{")) return val; // never coerce a token
  if (type === "number") {
    const n = Number(val);
    return val.trim() !== "" && Number.isFinite(n) ? n : val;
  }
  if (type === "boolean") {
    if (val === "true") return true;
    if (val === "false") return false;
    return val;
  }
  return val;
}

// Read the open editor's DOM back into the working model. Returns {ok,error}.
// lenient: on a body JSON parse error, keep the model's existing body and continue.
function _cfgCapture(opts) {
  opts = opts || {};
  if (CFG_OPEN_EP === null || !CFG_GROUP) return { ok: true };
  const ep = CFG_GROUP.endpoints[CFG_OPEN_EP];
  const root = $("cfg-editor");
  if (!ep || !root) return { ok: true };
  const g = (f) => root.querySelector(`[data-f="${f}"]`);

  ep.id = g("id").value;
  ep.name = g("name").value;
  ep.method = g("method").value;
  ep.path = g("path").value;
  ep.captureAs = g("captureAs").value;
  const sc = g("expectedStatusCode").value;
  if (sc.trim() === "") delete ep.expectedStatusCode;
  else ep.expectedStatusCode = Number(sc);

  const supersetEl = g("allowSuperset");
  ep.allowSuperset = !!(supersetEl && supersetEl.checked);

  // sync kv DOM rows back into CFG_EDIT arrays, then into the model objects
  const syncKv = (name) => {
    const arr = [];
    root.querySelectorAll(`[data-kvrow="${name}"]`).forEach((r) => {
      arr.push([r.querySelector(".kv-k").value, r.querySelector(".kv-v").value]);
    });
    return arr;
  };
  CFG_EDIT.cap = syncKv("cap");
  CFG_EDIT.qp = syncKv("qp");
  ep.captureMap = _pairsToObj(CFG_EDIT.cap);
  ep.queryParameters = _pairsToObj(CFG_EDIT.qp);
  ep.dependsOn = (CFG_EDIT.deps || []).slice();

  // body
  try {
    const rawTa = root.querySelector("[data-body-raw]");
    if (rawTa) {
      const t = rawTa.value.trim();
      if (t === "") delete ep.body;
      else ep.body = JSON.parse(t);
    } else if (root.querySelector("[data-body-structured]")) {
      const obj = {};
      root.querySelectorAll("[data-body-key]").forEach((inp) => {
        obj[inp.getAttribute("data-body-key")] = _cfgCoerceBody(inp.value, inp.getAttribute("data-body-type"));
      });
      root.querySelectorAll("[data-body-json]").forEach((ta) => {
        obj[ta.getAttribute("data-body-json")] = JSON.parse(ta.value);
      });
      ep.body = obj;
    }
  } catch (e) {
    if (!opts.lenient) return { ok: false, error: "Body JSON could not be parsed: " + e.message };
  }
  return { ok: true };
}

function _pairsToObj(pairs) {
  const obj = {};
  for (const [k, v] of pairs) { if (String(k).trim() !== "") obj[k] = v; }
  return obj;
}

function cfgAddDep() {
  _cfgCapture({ lenient: true });
  const inp = $("cfg-dep-add");
  const v = (inp && inp.value.trim()) || "";
  if (v && !CFG_EDIT.deps.includes(v)) CFG_EDIT.deps.push(v);
  renderCfgMain();
}
function cfgRemoveDep(i) {
  _cfgCapture({ lenient: true });
  CFG_EDIT.deps.splice(i, 1);
  renderCfgMain();
}
function cfgAddKv(name) {
  _cfgCapture({ lenient: true });
  CFG_EDIT[name].push(["", ""]);
  renderCfgMain();
}
function cfgRemoveKv(name, i) {
  _cfgCapture({ lenient: true });
  CFG_EDIT[name].splice(i, 1);
  renderCfgMain();
}
function cfgToggleBodyRaw() {
  _cfgCapture({ lenient: true });
  CFG_EDIT.bodyMode = CFG_EDIT.bodyMode === "raw" ? "structured" : "raw";
  renderCfgMain();
}
// Group-level allowSuperset default. Applies to every endpoint in the group
// unless an endpoint sets its own allowSuperset. Stored on the group; persisted
// by saveCfgGroup. Does not re-render (checkbox state is already correct).
function cfgSetGroupSuperset(on) {
  if (!CFG_GROUP) return;
  if (on) CFG_GROUP.allowSuperset = true;
  else delete CFG_GROUP.allowSuperset;
}

// Assemble a clean EndpointGroup: omit empty optionals (no {}/[]/null) but keep
// every other field on each endpoint (validationRules, pathParameters, legacy keys…).
function _cfgBuildClean() {
  const clean = (ep) => {
    const o = { ...ep };
    if (!o.captureAs) delete o.captureAs;
    if (o.expectedStatusCode === undefined || o.expectedStatusCode === null || Number.isNaN(o.expectedStatusCode)) delete o.expectedStatusCode;
    if (!o.allowSuperset) delete o.allowSuperset;
    if (!Array.isArray(o.dependsOn) || o.dependsOn.length === 0) delete o.dependsOn;
    if (!o.captureMap || typeof o.captureMap !== "object" || Object.keys(o.captureMap).length === 0) delete o.captureMap;
    if (!o.queryParameters || typeof o.queryParameters !== "object" || Object.keys(o.queryParameters).length === 0) delete o.queryParameters;
    const b = o.body;
    const emptyBody = b === undefined || b === null
      || (typeof b === "object" && !Array.isArray(b) && Object.keys(b).length === 0)
      || (Array.isArray(b) && b.length === 0);
    if (emptyBody) delete o.body;
    return o;
  };
  const out = { ...CFG_GROUP, endpoints: (CFG_GROUP.endpoints || []).map(clean) };
  return out;
}

async function saveCfgGroup() {
  if (!META.allowRuns) { toast("Saving disabled (read-only mode)"); return; }
  if (!CFG_GROUP) return;
  const cap = _cfgCapture({ lenient: false });
  if (!cap.ok) { CFG_SAVE_ERR = cap.error; renderCfgMain(); return; }
  CFG_SAVE_ERR = "";
  const clean = _cfgBuildClean();
  const id = CFG_CUR_GROUP_ID;
  toast("Saving config…", true);
  let res;
  try {
    res = await fetch("/api/config/group?group=" + encodeURIComponent(id), {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(clean),
    });
  } catch (e) { toast("✕ " + e.message); return; }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const issues = Array.isArray(data.issues)
      ? "\n" + data.issues.map((i) => `· ${(i.path || []).join(".")}: ${i.message}`).join("\n")
      : "";
    CFG_SAVE_ERR = (data.error || `${res.status} ${res.statusText}`) + issues;
    toast("✕ Validation failed — see details");
    renderCfgMain();
    return;
  }
  toast("✓ Saved · backup: " + (data.backedUp || "(none)"));
  // re-fetch to confirm the round-trip
  await loadCfgGroup(id);
}

// ---------- runs ----------
let toastT;
function toast(msg, spin) {
  $("toast-msg").textContent = msg;
  $("toast-spin").style.display = spin ? "block" : "none";
  $("toast").classList.add("show");
  clearTimeout(toastT);
  if (!spin) toastT = setTimeout(() => $("toast").classList.remove("show"), 2800);
}

async function runScope(scope) {
  if (!META.allowRuns) { toast("Runs are disabled (read-only mode)"); return; }
  const label = scope.kind === "full" ? "Running full sweep…" : scope.kind === "group" ? `Re-running ${scope.groupId}…` : `Re-running ${scope.endpointId}…`;
  toast(label, true);
  let handle;
  try { handle = await api("/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope }) }); }
  catch (e) { toast("✕ " + e.message); return; }
  pollRun(handle.id, scope);
}

async function pollRun(id, scope) {
  try {
    const h = await api("/api/run/status?id=" + encodeURIComponent(id));
    if (h.status === "running") { setTimeout(() => pollRun(id, scope), 1500); return; }
    const ok = h.status === "done";
    toast(ok ? "✓ Run complete — refreshing" : `✕ Run ${h.status} (exit ${h.exitCode})`);
    // refresh current view
    if (scope.kind === "endpoint") renderDiff(scope.groupId, scope.endpointId);
    else if (scope.kind === "group") renderGroup(scope.groupId);
    else renderOverview();
  } catch (e) { toast("✕ " + e.message); }
}

// ---------- app shell: sidebar, theme, nav toggle, command palette ----------

// Build the collapsible group list in the sidebar from overview data.
function renderNavGroups(ov) {
  const el = $("nav-groups");
  if (!el) return;
  const groups = ov.groups || [];
  $("nav-grp-count") && ($("nav-grp-count").textContent = groups.length ? `· ${groups.length}` : "");
  const totalFail = groups.reduce((a, g) => a + g.fail, 0);
  const ctEl = $("nav-ct-fail");
  if (ctEl) ctEl.textContent = totalFail ? totalFail : "";
  el.innerHTML = groups.map((g) => {
    const dot = g.fail > 0 ? "fail" : g.accepted > 0 ? "accepted" : "pass";
    return `<div class="nav-grp" data-group="${esc(g.groupId)}" onclick="route('group','${esc(g.groupId)}')">
      <span class="dot ${dot}"></span>
      <span class="gn">${esc(g.groupId)}</span>
      ${g.fail ? `<span class="gf">${g.fail}</span>` : ""}
    </div>`;
  }).join("");
  // re-apply active highlight if we're currently on a group
  syncNavActive(CUR_GROUP ? "group" : "overview", CUR_GROUP);
}

function toggleNav() {
  const app = $("app");
  app.classList.toggle("nav-collapsed");
  try { localStorage.setItem("shadowdiff-nav", app.classList.contains("nav-collapsed") ? "0" : "1"); } catch {}
}

function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  const btn = $("theme-btn");
  if (btn) btn.textContent = t === "dark" ? "◐" : "○";
  try { localStorage.setItem("shadowdiff-theme", t); } catch {}
}
function toggleTheme() {
  const cur = document.documentElement.getAttribute("data-theme");
  applyTheme(cur === "dark" ? "light" : "dark");
}

// ---------- command palette ----------
let CMDK_ITEMS = [];
let CMDK_FILTERED = [];
let CMDK_SEL = 0;

function buildCmdkItems() {
  const items = [
    { ico: "◎", label: "Overview", sub: "view", run: () => route("overview") },
    { ico: "✓", label: "Rules & acceptances", sub: "view", run: () => route("rules") },
    { ico: "⚙", label: "Config viewer / editor", sub: "view", run: () => route("config") },
    { ico: "◐", label: "Toggle light / dark theme", sub: "action", run: () => toggleTheme() },
    { ico: "☰", label: "Toggle sidebar", sub: "action", run: () => toggleNav() },
  ];
  if (META.allowRuns) {
    items.push({ ico: "▶", label: "Run full sweep", sub: "action", run: () => runScope({ kind: "full" }) });
  }
  for (const g of (META.groups || [])) {
    items.push({ ico: "▸", label: g, sub: "group", run: () => route("group", g) });
  }
  return items;
}

function openCmdk() {
  CMDK_ITEMS = buildCmdkItems();
  $("cmdk").classList.add("show");
  const input = $("cmdk-input");
  input.value = "";
  filterCmdk("");
  setTimeout(() => input.focus(), 0);
}
function closeCmdk() { $("cmdk").classList.remove("show"); }

function filterCmdk(q) {
  const ql = q.trim().toLowerCase();
  CMDK_FILTERED = ql
    ? CMDK_ITEMS.filter((it) => it.label.toLowerCase().includes(ql) || it.sub.includes(ql))
    : CMDK_ITEMS;
  CMDK_SEL = 0;
  renderCmdkList();
}
function renderCmdkList() {
  const el = $("cmdk-list");
  if (CMDK_FILTERED.length === 0) { el.innerHTML = '<div class="cmdk-empty">No matches</div>'; return; }
  el.innerHTML = CMDK_FILTERED.map((it, i) =>
    `<div class="cmdk-item ${i === CMDK_SEL ? "sel" : ""}" data-i="${i}" onmousemove="cmdkHover(${i})" onclick="cmdkRun(${i})">
      <span class="ico">${esc(it.ico)}</span><span>${esc(it.label)}</span><span class="sub">${esc(it.sub)}</span>
    </div>`).join("");
}
function cmdkHover(i) { if (i !== CMDK_SEL) { CMDK_SEL = i; renderCmdkList(); } }
function cmdkRun(i) {
  const it = CMDK_FILTERED[i];
  if (!it) return;
  closeCmdk();
  it.run();
}

document.addEventListener("keydown", (e) => {
  // open palette
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    $("cmdk").classList.contains("show") ? closeCmdk() : openCmdk();
    return;
  }
  if ($("cmdk").classList.contains("show")) {
    if (e.key === "Escape") { closeCmdk(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); CMDK_SEL = Math.min(CMDK_SEL + 1, CMDK_FILTERED.length - 1); renderCmdkList(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); CMDK_SEL = Math.max(CMDK_SEL - 1, 0); renderCmdkList(); }
    else if (e.key === "Enter") { e.preventDefault(); cmdkRun(CMDK_SEL); }
    return;
  }
  // global shortcuts when not typing in a field
  const tag = (e.target && e.target.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (e.key === "/") { e.preventDefault(); openCmdk(); }
  else if (e.key.toLowerCase() === "g" && !e.metaKey && !e.ctrlKey) { /* reserved */ }
});

// wire palette input + backdrop click after DOM is ready
(function wireCmdk() {
  const input = $("cmdk-input");
  if (input) input.addEventListener("input", (e) => filterCmdk(e.target.value));
  const bg = $("cmdk");
  if (bg) bg.addEventListener("click", (e) => { if (e.target === bg) closeCmdk(); });
})();

// ---------- boot ----------
(async function boot() {
  // restore persisted prefs before first paint
  try {
    const qp = new URLSearchParams(location.search).get("theme");
    const t = qp || localStorage.getItem("shadowdiff-theme");
    applyTheme(t === "light" ? "light" : "dark");
    if (localStorage.getItem("shadowdiff-nav") === "0") $("app").classList.add("nav-collapsed");
  } catch { applyTheme("dark"); }

  try {
    META = await api("/api/meta");
    $("migration-pill").textContent = META.migrationName || "(migration)";
    const foot = $("nav-foot-txt");
    if (foot) foot.textContent = META.allowRuns ? "control mode" : "read-only";
  } catch (e) {
    $("migration-pill").textContent = "(offline)";
    const live = $("nav-live"); if (live) live.style.background = "var(--fail)";
    const foot = $("nav-foot-txt"); if (foot) foot.textContent = "offline";
  }
  if (location.hash && location.hash !== "#/") routeFromHash();
  else renderOverview();
})();
