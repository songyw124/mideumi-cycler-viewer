const { invoke } = window.__TAURI__.core;
const dialog = window.__TAURI__.dialog;
const appWindow = window.__TAURI__.window?.getCurrentWindow();
const webview = window.__TAURI__.webview?.getCurrentWebview();
const $ = (id) => document.getElementById(id);

// This desktop webview reports MacIntel on both Intel and Apple Silicon Macs.
const isMac = navigator.platform.startsWith("Mac");
document.documentElement.classList.toggle("macos", isMac);
const APP_NAME = document.title;
$("windowTitle").textContent = APP_NAME;

const SETTINGS_KEY = "mideumi-cycler-viewer.settings";
const DEFAULTS = { lastDir: "", shownExt: ["power", "temperature2"] };
const KINDS = ["basic", "primitive", "extended"];
const settings = loadSettings();

// Plot layout, CSS pixels. Left of the plots, from the window edge: pad, rotated axis title,
// titleGap, tick labels (as wide as the widest one), tickGap.
const M = { pad: 10, title: 16, titleGap: 10, tickGap: 8, right: 18, top: 8, bar: 26, barGap: 8, panelGap: 16, axis: 30 };
const FONT = "13px system-ui, sans-serif";
const FONT_BOLD = "600 13px system-ui, sans-serif";
const DRAG_MIN_PX = 4; // shorter drags are clicks
const MIN_SPAN = 0.01; // s; narrowest zoom
const HOVER_SNAP_PX = 24; // show a value only if a sample is this close to the cursor
const WHEEL_GESTURE_MS = 400; // wheel events closer than this are one zoom step for Back
const ERROR_SHOW_MS = 6000;

// Graphs of the extended file's columns
const EXT_COLORS = ["#3fbf6a", "#e05a5a", "#4fc1d6", "#c07ad6", "#d4b13f", "#c96b4b"];
const EXT_UNITS = { power: "W", temperature: "°C" }; // matched against the start of the column name

// Colours and labels of the primitive bar. Anything not listed gets one of EXTRA_COLORS.
const PRIMITIVES = {
  ConstantCurrent: { abbr: "CC", color: "#2bb3a3" },
  ConstantVoltage: { abbr: "CV", color: "#e8833a" },
  ConstantPower: { abbr: "CP", color: "#3fbf6a" },
  ConstantResistance: { abbr: "CR", color: "#e05a8a" },
  PulsedCurrent: { abbr: "Pulse", color: "#9d7bff" },
  Pause: { abbr: "Pause", color: "#7d828b" },
  Rest: { abbr: "Rest", color: "#7d828b" },
};
const EXTRA_COLORS = ["#d4b13f", "#4fc1d6", "#c96b4b", "#8fbf3f", "#c07ad6", "#5f8fd9"];

// Nice x-axis steps in seconds
const TIME_STEPS = [
  0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5,
  1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800,
  3600, 7200, 10800, 21600, 43200, 86400,
];

const canvas = $("plot");
const ctx = canvas.getContext("2d");

const files = { basic: null, primitive: null, extended: null }; // chosen paths
let exp = null; // ExperimentInfo from Rust
let loadedBasic = null; // basic file of `exp`; reloading the same one keeps the zoom
let expId = 0; // ignores view data of a previously opened experiment
let full = { t0: 0, t1: 1 };
let view = { t0: 0, t1: 1 };
let zoomStack = [];
let data = null; // { current: Trace, voltage: Trace }
let hover = null; // { x, y } in canvas CSS pixels
let drag = null; // { mode: "zoom" | "pan", x0, x1, start: view }
let lastWheel = 0;
let errorUntil = 0;
let theme = {};
let fetchBusy = false;
let fetchAgain = false;
let drawQueued = false;

// ---------------------------------------------------------------------------
// Settings

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // storage unavailable; settings just won't persist
  }
}

function readTheme() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name) => cs.getPropertyValue(name).trim();
  theme = {
    bg: v("--bg"),
    plotBg: v("--plot-bg"),
    grid: v("--grid"),
    border: v("--border"),
    text: v("--text"),
    muted: v("--muted"),
    accent: v("--accent"),
    current: v("--current"),
    voltage: v("--voltage"),
    bandAlpha: parseFloat(v("--band-alpha")) || 0.1,
  };
}

// ---------------------------------------------------------------------------
// Formatting

function primitiveStyle(name) {
  if (PRIMITIVES[name]) return PRIMITIVES[name];
  let h = 0;
  for (const c of name) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return { abbr: name, color: EXTRA_COLORS[h % EXTRA_COLORS.length] };
}

// Black or white text, whichever reads better on `hex`
function textOn(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255];
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#111" : "#fff";
}

function stepDecimals(step) {
  return step >= 1 ? 0 : Math.ceil(-Math.log10(step) - 1e-9);
}

// Elapsed time: "03:10" (mm:ss) or "1:03:10" (h:mm:ss) when the experiment is an hour or longer
function formatElapsed(t, decimals = 0) {
  const hours = full.t1 >= 3600;
  const sign = t < 0 ? "-" : "";
  const scale = 10 ** decimals;
  const total = Math.round(Math.abs(t) * scale) / scale;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total - h * 3600) / 60);
  const s = total - h * 3600 - m * 60;
  const ss = s.toFixed(decimals).padStart(decimals ? 3 + decimals : 2, "0");
  if (hours) return `${sign}${h}:${String(m).padStart(2, "0")}:${ss}`;
  return `${sign}${String(m + h * 60).padStart(2, "0")}:${ss}`;
}

function formatClock(t) {
  const d = new Date(exp.startMs + t * 1000);
  return d.toLocaleTimeString([], { hour12: false });
}

function baseName(path) {
  return path.replace(/^.*[\\/]/, "");
}

function dirName(path) {
  return path.replace(/[\\/][^\\/]*$/, "");
}

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

// ---------------------------------------------------------------------------
// Status bar

function setStatus(text, kind = "") {
  $("status").textContent = text;
  $("status").className = kind;
  if (kind === "err") errorUntil = Date.now() + ERROR_SHOW_MS;
}

function updateReadout() {
  const el = $("readout");
  if (!exp) {
    el.innerHTML = "";
    return;
  }
  const L = layout();
  if (!hover || drag || hover.x < L.x0 || hover.x > L.x1) {
    el.innerHTML = "";
    return;
  }
  const t = xToT(L, hover.x);
  const decimals = Math.min(3, stepDecimals(timeStep(view.t1 - view.t0, (L.x1 - L.x0) / 90)) + 1);
  const parts = [`${formatElapsed(t, decimals)} <span class="muted">(${formatClock(t)})</span>`];
  for (const p of L.panels) {
    const pt = nearestPoint(L, data?.[p.key], hover.x);
    const value = pt ? pt.y.toFixed(p.digits) : "—";
    const unit = p.unit ? ` ${p.unit}` : "";
    parts.push(`<span style="color: ${p.color}">${escapeHtml(p.symbol)} ${value}${unit}</span>`);
  }
  const i = segmentIndexAt(t);
  if (i >= 0) {
    const s = exp.primitives[i];
    parts.push(
      `${escapeHtml(primitiveStyle(s.name).abbr)} <span class="muted">#${i + 1} · ${formatElapsed(s.start)}–${formatElapsed(s.end)} (${formatElapsed(s.end - s.start)})</span>`,
    );
  }
  el.innerHTML = parts.join('<span class="sep">·</span>');
}

function updateRangeStatus() {
  if (!exp) return;
  if (Date.now() < errorUntil) return;
  const zoomed = view.t0 > full.t0 || view.t1 < full.t1;
  const span = view.t1 - view.t0;
  const decimals = stepDecimals(timeStep(span, 8));
  const range = zoomed
    ? `Showing ${formatElapsed(view.t0, decimals)}–${formatElapsed(view.t1, decimals)} ` +
      `(${formatElapsed(span, decimals)}) of ${formatElapsed(full.t1)}`
    : `Showing the whole experiment (${formatElapsed(full.t1)})`;
  const warn = exp.warnings.length ? ` · ⚠ ${exp.warnings.join("; ")}` : "";
  setStatus(range + warn, exp.warnings.length ? "warn" : "");
}

// ---------------------------------------------------------------------------
// Geometry

function layout() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const barY = M.top;
  const barH = exp?.primitives.length ? M.bar : 0;
  const top = barY + barH + (barH ? M.barGap : 0);
  const bottom = h - M.axis;
  const panels = panelList();
  const ph = Math.max(20, (bottom - top - M.panelGap * (panels.length - 1)) / panels.length);
  ctx.font = FONT;
  let labelWidth = 0;
  panels.forEach((p, i) => {
    p.y0 = top + i * (ph + M.panelGap);
    p.y1 = p.y0 + ph;
    [p.lo, p.hi] = yRange(data?.[p.key]);
    p.yStep = niceStep(p.hi - p.lo, Math.max(2, Math.floor(ph / 40)));
    p.yTicks = [];
    for (let k = Math.ceil(p.lo / p.yStep); k * p.yStep <= p.hi; k++) p.yTicks.push(k * p.yStep);
    const dec = stepDecimals(p.yStep);
    for (const v of p.yTicks) labelWidth = Math.max(labelWidth, ctx.measureText(v.toFixed(dec)).width);
  });
  // Rounded up so the plots don't shift by a pixel whenever a label changes
  const x0 = M.pad + M.title + M.titleGap + Math.ceil(labelWidth / 8) * 8 + M.tickGap;
  const x1 = Math.max(x0 + 10, w - M.right);
  return { w, h, x0, x1, barY, barH, panels, bottom: panels[panels.length - 1].y1 };
}

// Current, voltage, then the extended columns switched on
function panelList() {
  const panels = [
    { key: "current", label: "Current", symbol: "I", unit: "A", digits: 4, color: theme.current },
    { key: "voltage", label: "Voltage", symbol: "V", unit: "V", digits: 4, color: theme.voltage },
  ];
  (exp?.extended ?? []).forEach((name, i) => {
    if (!settings.shownExt.includes(name)) return;
    panels.push({ key: `ext:${name}`, label: name, symbol: name, unit: extUnit(name), digits: 4, color: extColor(i) });
  });
  return panels;
}

function extUnit(name) {
  const key = Object.keys(EXT_UNITS).find((k) => name.toLowerCase().startsWith(k));
  return key ? EXT_UNITS[key] : "";
}

function extColor(i) {
  return EXT_COLORS[i % EXT_COLORS.length];
}

const tToX = (L, t) => L.x0 + ((t - view.t0) / (view.t1 - view.t0)) * (L.x1 - L.x0);
const xToT = (L, x) => view.t0 + ((x - L.x0) / (L.x1 - L.x0)) * (view.t1 - view.t0);
const yToPx = (p, v) => p.y1 - ((v - p.lo) / (p.hi - p.lo)) * (p.y1 - p.y0);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Y range of the visible samples, with a little room above and below
function yRange(trace) {
  let lo = Infinity;
  let hi = -Infinity;
  if (trace) {
    for (let i = 0; i < trace.t.length; i++) {
      const y = trace.y[i];
      if (y == null || trace.t[i] < view.t0 || trace.t[i] > view.t1) continue;
      if (y < lo) lo = y;
      if (y > hi) hi = y;
    }
  }
  if (!isFinite(lo)) return [0, 1];
  const pad = Math.max((hi - lo) * 0.06, Math.abs(hi) * 1e-4, 1e-4);
  return [lo - pad, hi + pad];
}

function niceStep(span, maxTicks) {
  const raw = span / Math.max(1, maxTicks);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
}

function timeStep(span, maxTicks) {
  const raw = span / Math.max(1, maxTicks);
  for (const s of TIME_STEPS) if (s >= raw) return s;
  return Math.ceil(raw / 86400) * 86400;
}

// Index of the primitive running at time t, or -1
function segmentIndexAt(t) {
  const segs = exp?.primitives ?? [];
  let lo = 0;
  let hi = segs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t < segs[mid].start) hi = mid - 1;
    else if (t >= segs[mid].end && mid < segs.length - 1) lo = mid + 1;
    else return t <= segs[mid].end ? mid : -1;
  }
  return -1;
}

// First primitive that may be visible from t0
function firstSegmentFrom(t0) {
  const segs = exp.primitives;
  let lo = 0;
  let hi = segs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].end < t0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Closest sample to pixel column x, if one is near enough
function nearestPoint(L, trace, x) {
  if (!trace || !trace.t.length) return null;
  const t = xToT(L, x);
  let lo = 0;
  let hi = trace.t.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (trace.t[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  let best = -1;
  for (const i of [lo - 1, lo]) {
    if (i < 0 || i >= trace.t.length || trace.y[i] == null) continue;
    if (best < 0 || Math.abs(trace.t[i] - t) < Math.abs(trace.t[best] - t)) best = i;
  }
  if (best < 0 || Math.abs(tToX(L, trace.t[best]) - x) > HOVER_SNAP_PX) return null;
  return { t: trace.t[best], y: trace.y[best] };
}

// ---------------------------------------------------------------------------
// Drawing

function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    draw();
  });
}

function draw() {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, w, h);
  updateReadout();
  if (!exp) return;

  const L = layout();
  ctx.font = FONT;
  const span = view.t1 - view.t0;
  const xStep = timeStep(span, (L.x1 - L.x0) / 90);
  const xTicks = [];
  for (let k = Math.ceil(view.t0 / xStep); k * xStep <= view.t1; k++) xTicks.push(k * xStep);

  drawPrimitiveBar(L);
  for (const p of L.panels) drawPanel(L, p, xTicks);
  drawXAxis(L, xTicks, xStep);
  drawSelection(L);
  drawHover(L);
}

function drawPrimitiveBar(L) {
  if (!L.barH) return;
  const segs = exp.primitives;
  ctx.save();
  ctx.beginPath();
  ctx.rect(L.x0, L.barY, L.x1 - L.x0, L.barH);
  ctx.clip();
  ctx.fillStyle = theme.plotBg;
  ctx.fillRect(L.x0, L.barY, L.x1 - L.x0, L.barH);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = FONT_BOLD;
  for (let i = firstSegmentFrom(view.t0); i < segs.length && segs[i].start <= view.t1; i++) {
    const s = segs[i];
    const xa = Math.max(L.x0, tToX(L, s.start));
    const xb = Math.min(L.x1, tToX(L, s.end));
    const st = primitiveStyle(s.name);
    ctx.fillStyle = st.color;
    ctx.fillRect(xa, L.barY, Math.max(1, xb - xa), L.barH);
    if (xb - xa > 3) {
      // thin separator so neighbouring steps of the same kind stay distinguishable
      ctx.fillStyle = theme.plotBg;
      ctx.fillRect(xa, L.barY, 1, L.barH);
    }
    const room = xb - xa - 8;
    const label = room > 10 && ctx.measureText(st.abbr).width <= room && st.abbr;
    if (label) {
      ctx.fillStyle = textOn(st.color);
      ctx.fillText(label, (xa + xb) / 2, L.barY + L.barH / 2 + 0.5);
    }
  }
  ctx.restore();

  // Outline the step under the cursor
  if (hover && !drag && hover.x >= L.x0 && hover.x <= L.x1) {
    const i = segmentIndexAt(xToT(L, hover.x));
    if (i >= 0) {
      const s = segs[i];
      const xa = Math.max(L.x0, tToX(L, s.start));
      const xb = Math.min(L.x1, tToX(L, s.end));
      ctx.strokeStyle = theme.text;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(xa + 0.75, L.barY + 0.75, Math.max(1, xb - xa - 1.5), L.barH - 1.5);
    }
  }
}

function drawPanel(L, p, xTicks) {
  const pw = L.x1 - L.x0;
  const phh = p.y1 - p.y0;
  ctx.fillStyle = theme.plotBg;
  ctx.fillRect(L.x0, p.y0, pw, phh);

  ctx.save();
  ctx.beginPath();
  ctx.rect(L.x0, p.y0, pw, phh);
  ctx.clip();

  // Primitive bands behind the data, so steps line up with the bar above
  if (exp.primitives.length) {
    ctx.globalAlpha = theme.bandAlpha;
    const segs = exp.primitives;
    for (let i = firstSegmentFrom(view.t0); i < segs.length && segs[i].start <= view.t1; i++) {
      const xa = tToX(L, segs[i].start);
      const xb = tToX(L, segs[i].end);
      if (xb - xa < 1) continue;
      ctx.fillStyle = primitiveStyle(segs[i].name).color;
      ctx.fillRect(xa, p.y0, xb - xa, phh);
    }
    ctx.globalAlpha = 1;
  }

  // Grid
  const { yStep, yTicks } = p;
  ctx.strokeStyle = theme.grid;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const v of yTicks) {
    const y = Math.round(yToPx(p, v)) + 0.5;
    ctx.moveTo(L.x0, y);
    ctx.lineTo(L.x1, y);
  }
  for (const t of xTicks) {
    const x = Math.round(tToX(L, t)) + 0.5;
    ctx.moveTo(x, p.y0);
    ctx.lineTo(x, p.y1);
  }
  ctx.stroke();

  // Data
  const trace = data?.[p.key];
  if (trace) {
    ctx.strokeStyle = p.color;
    ctx.lineWidth = 1.25;
    ctx.lineJoin = "round";
    ctx.beginPath();
    let pen = false;
    for (let i = 0; i < trace.t.length; i++) {
      const y = trace.y[i];
      if (y == null) {
        pen = false;
        continue;
      }
      const x = tToX(L, trace.t[i]);
      const py = yToPx(p, y);
      if (pen) ctx.lineTo(x, py);
      else ctx.moveTo(x, py);
      pen = true;
    }
    ctx.stroke();
    // A lone sample between gaps would be invisible as a line
    ctx.fillStyle = p.color;
    for (let i = 0; i < trace.t.length; i++) {
      if (trace.y[i] == null) continue;
      if (trace.y[i - 1] == null && trace.y[i + 1] == null) {
        ctx.fillRect(tToX(L, trace.t[i]) - 1, yToPx(p, trace.y[i]) - 1, 2, 2);
      }
    }
  }
  ctx.restore();

  // Frame, y labels, title
  ctx.strokeStyle = theme.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(L.x0 + 0.5, p.y0 + 0.5, pw - 1, phh - 1);

  ctx.fillStyle = theme.muted;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const yDec = stepDecimals(yStep);
  for (const v of yTicks) {
    const y = yToPx(p, v);
    if (y < p.y0 + 5 || y > p.y1 - 5) continue;
    ctx.fillText(v.toFixed(yDec), L.x0 - 6, y);
  }

  ctx.save();
  ctx.translate(M.pad + M.title / 2, (p.y0 + p.y1) / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = "center";
  ctx.fillStyle = p.color;
  ctx.textBaseline = "middle";
  ctx.font = "600 13px system-ui, sans-serif";
  ctx.fillText(p.unit ? `${p.label} (${p.unit})` : p.label, 0, 0);
  ctx.restore();
}

function drawXAxis(L, xTicks, xStep) {
  ctx.fillStyle = theme.muted;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.font = FONT;
  const dec = stepDecimals(xStep);
  const y = L.bottom + 6;
  for (const t of xTicks) {
    const x = tToX(L, t);
    const text = formatElapsed(t, dec);
    const half = ctx.measureText(text).width / 2;
    if (x - half < 2 || x + half > L.w - 2) continue;
    ctx.fillText(text, x, y);
  }
}

function drawSelection(L) {
  if (drag?.mode !== "zoom") return;
  const xa = Math.min(drag.x0, drag.x1);
  const xb = Math.max(drag.x0, drag.x1);
  if (xb - xa < DRAG_MIN_PX) return;
  const top = L.barY;
  ctx.fillStyle = theme.accent;
  ctx.globalAlpha = 0.15;
  ctx.fillRect(xa, top, xb - xa, L.bottom - top);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = theme.accent;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(Math.round(xa) + 0.5, top);
  ctx.lineTo(Math.round(xa) + 0.5, L.bottom);
  ctx.moveTo(Math.round(xb) - 0.5, top);
  ctx.lineTo(Math.round(xb) - 0.5, L.bottom);
  ctx.stroke();

  const ta = xToT(L, xa);
  const tb = xToT(L, xb);
  const dec = Math.min(3, stepDecimals(timeStep(view.t1 - view.t0, (L.x1 - L.x0) / 90)) + 1);
  axisLabel(L, xa, formatElapsed(ta, dec));
  axisLabel(L, xb, formatElapsed(tb, dec));
  ctx.font = FONT_BOLD;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillStyle = theme.text;
  if (xb - xa > 60) ctx.fillText(formatElapsed(tb - ta, dec), (xa + xb) / 2, L.panels[0].y0 + 6);
}

// Highlighted time label on the x axis
function axisLabel(L, x, text) {
  ctx.font = FONT;
  const w = ctx.measureText(text).width + 10;
  const bx = clamp(x - w / 2, 0, L.w - w);
  const by = L.bottom + 3;
  ctx.fillStyle = theme.accent;
  ctx.fillRect(bx, by, w, 20);
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillText(text, bx + w / 2, by + 3);
}

function drawHover(L) {
  if (!hover || drag || hover.x < L.x0 || hover.x > L.x1) return;
  const x = Math.round(hover.x) + 0.5;
  ctx.strokeStyle = theme.muted;
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(x, L.barY);
  ctx.lineTo(x, L.bottom);
  ctx.stroke();
  ctx.setLineDash([]);

  for (const p of L.panels) {
    const pt = nearestPoint(L, data?.[p.key], hover.x);
    if (!pt) continue;
    const px = tToX(L, pt.t);
    const py = yToPx(p, pt.y);
    ctx.fillStyle = p.color;
    ctx.strokeStyle = theme.plotBg;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(px, py, 3.5, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
  }
  const dec = Math.min(3, stepDecimals(timeStep(view.t1 - view.t0, (L.x1 - L.x0) / 90)) + 1);
  axisLabel(L, hover.x, formatElapsed(xToT(L, hover.x), dec));
}

// ---------------------------------------------------------------------------
// View data from Rust

// Fetches the samples for the view plus half a view on each side, so panning is smooth.
async function fetchView() {
  if (!exp) return;
  if (fetchBusy) {
    fetchAgain = true;
    return;
  }
  fetchBusy = true;
  try {
    do {
      fetchAgain = false;
      const id = expId;
      const L = layout();
      const span = view.t1 - view.t0;
      const width = Math.max(50, Math.round(L.x1 - L.x0));
      const keys = L.panels.map((p) => p.key);
      const result = await invoke("view", {
        t0: view.t0 - span / 2,
        t1: view.t1 + span / 2,
        buckets: width * 2,
        keys,
      });
      if (id !== expId) break;
      data = result;
      requestDraw();
    } while (fetchAgain);
  } catch (e) {
    setStatus(String(e), "err");
  } finally {
    fetchBusy = false;
  }
}

// ---------------------------------------------------------------------------
// Zoom

function setView(t0, t1) {
  const fullSpan = full.t1 - full.t0;
  let span = clamp(t1 - t0, Math.min(MIN_SPAN, fullSpan), fullSpan);
  let a = (t0 + t1) / 2 - span / 2;
  a = clamp(a, full.t0, full.t1 - span);
  view = { t0: a, t1: a + span };
  $("zoomReset").disabled = !exp || (view.t0 <= full.t0 && view.t1 >= full.t1);
  $("zoomBack").disabled = zoomStack.length === 0;
  updateRangeStatus();
  requestDraw();
  fetchView();
}

function pushZoom() {
  zoomStack.push({ ...view });
  if (zoomStack.length > 100) zoomStack.shift();
}

function zoomTo(t0, t1) {
  if (!exp) return;
  pushZoom();
  setView(t0, t1);
}

function zoomBack() {
  const prev = zoomStack.pop();
  if (prev) setView(prev.t0, prev.t1);
}

function zoomReset() {
  if (!exp || (view.t0 <= full.t0 && view.t1 >= full.t1)) return;
  zoomTo(full.t0, full.t1);
}

function zoomToSegment(i) {
  const s = exp.primitives[i];
  const margin = (s.end - s.start) * 0.03;
  zoomTo(s.start - margin, s.end + margin);
}

// ---------------------------------------------------------------------------
// Mouse

function canvasPos(e) {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

function onBar(L, pos) {
  return L.barH > 0 && pos.y >= L.barY && pos.y <= L.barY + L.barH && pos.x >= L.x0 && pos.x <= L.x1;
}

canvas.addEventListener("pointerdown", (e) => {
  if (!exp || (e.button !== 0 && e.button !== 1)) return;
  const pos = canvasPos(e);
  const L = layout();
  if (pos.x < L.x0 - 4 || pos.x > L.x1 + 4) return;
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  const x = clamp(pos.x, L.x0, L.x1);
  drag = { mode: e.button === 1 || e.shiftKey ? "pan" : "zoom", x0: x, x1: x, start: { ...view }, onBar: onBar(L, pos) };
  canvas.classList.toggle("panning", drag.mode === "pan");
});

canvas.addEventListener("pointermove", (e) => {
  if (!exp) return;
  const pos = canvasPos(e);
  hover = pos;
  const L = layout();
  canvas.classList.toggle("on-bar", !drag && onBar(L, pos));
  if (drag) {
    drag.x1 = clamp(pos.x, L.x0, L.x1);
    if (drag.mode === "pan") {
      const dt = ((drag.x1 - drag.x0) / (L.x1 - L.x0)) * (drag.start.t1 - drag.start.t0);
      setView(drag.start.t0 - dt, drag.start.t1 - dt);
    }
  }
  requestDraw();
});

canvas.addEventListener("pointerup", (e) => {
  if (!drag) return;
  const d = drag;
  drag = null;
  canvas.classList.remove("panning");
  canvas.releasePointerCapture(e.pointerId);
  const L = layout();
  const moved = Math.abs(d.x1 - d.x0) >= DRAG_MIN_PX;
  if (d.mode === "pan") {
    if (moved) zoomStack.push(d.start);
    setView(view.t0, view.t1);
  } else if (moved) {
    zoomTo(xToT(L, Math.min(d.x0, d.x1)), xToT(L, Math.max(d.x0, d.x1)));
  } else if (d.onBar) {
    const i = segmentIndexAt(xToT(L, d.x0));
    if (i >= 0) zoomToSegment(i);
  }
  requestDraw();
});

// Middle button pans; keep the webview's autoscroll out of it
canvas.addEventListener("mousedown", (e) => {
  if (e.button === 1) e.preventDefault();
});

canvas.addEventListener("pointercancel", () => {
  drag = null;
  canvas.classList.remove("panning");
  requestDraw();
});

canvas.addEventListener("pointerleave", () => {
  hover = null;
  requestDraw();
});

canvas.addEventListener("dblclick", (e) => {
  e.preventDefault();
  zoomReset();
});

canvas.addEventListener(
  "wheel",
  (e) => {
    if (!exp) return;
    e.preventDefault();
    const L = layout();
    const now = performance.now();
    if (now - lastWheel > WHEEL_GESTURE_MS) pushZoom();
    lastWheel = now;
    const span = view.t1 - view.t0;
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1; // lines, pages → px
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
      // Sideways scroll (trackpad, or Shift+wheel) pans
      const px = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * scale;
      const dt = (px / (L.x1 - L.x0)) * span;
      setView(view.t0 + dt, view.t1 + dt);
    } else {
      const f = Math.exp(e.deltaY * scale * 0.0015);
      const tc = xToT(L, clamp(canvasPos(e).x, L.x0, L.x1));
      setView(tc - (tc - view.t0) * f, tc + (view.t1 - tc) * f);
    }
  },
  { passive: false },
);

// ---------------------------------------------------------------------------
// Keyboard

document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") {
    e.preventDefault();
    pickFile("primitive");
    return;
  }
  if (!exp) return;
  const span = view.t1 - view.t0;
  switch (e.key) {
    case "Escape":
      if (drag) {
        drag = null;
        canvas.classList.remove("panning");
        requestDraw();
      }
      break;
    case "Backspace":
      e.preventDefault();
      zoomBack();
      break;
    case "Home":
      zoomReset();
      break;
    case "ArrowLeft":
      setView(view.t0 - span * 0.2, view.t1 - span * 0.2);
      break;
    case "ArrowRight":
      setView(view.t0 + span * 0.2, view.t1 + span * 0.2);
      break;
    case "+":
    case "=":
      zoomTo(view.t0 + span * 0.25, view.t1 - span * 0.25);
      break;
    case "-":
      zoomTo(view.t0 - span / 2, view.t1 + span / 2);
      break;
  }
});

// ---------------------------------------------------------------------------
// Choosing files
//
// Basic is required; primitive and extended are optional, and each can come from its own
// folder. Choosing one also fills the other slots with same-named files from its folder.

// Experiment name from the export naming scheme, or null for other file names
function experimentName(path) {
  return baseName(path).match(/^(.*)-(basic|primitive|extended)\.csv$/i)?.[1] ?? null;
}

// What a file slot shows: the experiment number (exp276), else the date, else the file name.
// The full path is in its tooltip.
function shortName(path) {
  const stem = experimentName(path) ?? baseName(path).replace(/\.csv$/i, "");
  return stem.match(/exp\d+/i)?.[0] ?? stem.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? stem;
}

// Puts `path` in a slot: `kind` if given (the slot the user clicked), else what the file looks like.
// Returns false if the file isn't recognised.
async function assignFile(path, kind) {
  const found = await invoke("find_files", { path });
  kind ??= found.kind;
  if (!kind) {
    setStatus(`${baseName(path)}: not a cycler CSV (no "time" column)`, "err");
    return false;
  }
  files[kind] = path;
  for (const k of KINDS) {
    if (k === kind) continue;
    const sibling = found[k];
    if (sibling && sibling !== path) {
      files[k] = sibling;
    } else if (files[k] && found.name && experimentName(path) && experimentName(files[k])) {
      // Drop a file of another experiment rather than mixing two experiments
      if (experimentName(files[k]) !== experimentName(path)) files[k] = null;
    }
  }
  settings.lastDir = dirName(path);
  saveSettings();
  return true;
}

async function pickFile(kind) {
  try {
    const path = await dialog.open({
      title: `Choose the ${kind} CSV`,
      multiple: false,
      directory: false,
      defaultPath: (files[kind] && dirName(files[kind])) || settings.lastDir || undefined,
      filters: [{ name: "Cycler CSV", extensions: ["csv", "CSV"] }],
    });
    if (path && (await assignFile(path, kind))) await loadExperiment();
  } catch (e) {
    setStatus(String(e), "err");
  }
}

async function openPaths(paths) {
  try {
    let any = false;
    for (const path of paths.filter((p) => /\.csv$/i.test(p)).slice(0, KINDS.length)) {
      any = (await assignFile(path)) || any;
    }
    if (any) await loadExperiment();
  } catch (e) {
    setStatus(String(e), "err");
  }
}

function clearFile(kind) {
  files[kind] = null;
  loadExperiment();
}

function showFiles() {
  for (const slot of document.querySelectorAll(".slot")) {
    const path = files[slot.dataset.kind];
    slot.classList.toggle("set", !!path);
    slot.querySelector(".fname").textContent = path ? shortName(path) : "Choose…";
    slot.querySelector(".pick").title = path ?? slot.querySelector(".pick").dataset.hint;
    const clear = slot.querySelector(".clear");
    if (clear) clear.hidden = !path;
  }
}

async function loadExperiment() {
  showFiles();
  if (!files.basic) {
    setStatus("Choose the basic CSV (time, current, voltage)", "warn");
    return;
  }
  document.body.classList.add("loading");
  setStatus("Loading…");
  try {
    const info = await invoke("open_experiment", {
      basic: files.basic,
      primitive: files.primitive,
      extended: files.extended,
    });
    // Adding or removing an optional file keeps the zoom
    const keep = loadedBasic === files.basic && exp;
    exp = info;
    loadedBasic = files.basic;
    expId++;
    data = null;
    full = { t0: 0, t1: Math.max(info.duration, MIN_SPAN) };
    if (!keep) zoomStack = [];
    showExperiment();
    if (keep) setView(view.t0, view.t1);
    else setView(full.t0, full.t1);
  } catch (e) {
    setStatus(String(e), "err");
  } finally {
    document.body.classList.remove("loading");
  }
}

function showExperiment() {
  document.body.classList.add("loaded");
  const start = new Date(exp.startMs);
  const date = start.toLocaleString([], { dateStyle: "medium", timeStyle: "medium", hour12: false });
  $("expMeta").textContent = `${date} · ${exp.samples.toLocaleString()} samples`;

  const legend = $("legend");
  legend.replaceChildren();
  for (const name of [...new Set(exp.primitives.map((s) => s.name))]) {
    const st = primitiveStyle(name);
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.style.setProperty("--chip", st.color);
    chip.textContent = st.abbr;
    chip.title = name;
    legend.append(chip);
  }

  // Extended columns: a checkbox each, to show or hide its graph
  const toggles = $("extToggles");
  toggles.replaceChildren();
  toggles.hidden = exp.extended.length === 0;
  exp.extended.forEach((name, i) => {
    const label = document.createElement("label");
    label.style.setProperty("--series", extColor(i));
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = settings.shownExt.includes(name);
    box.addEventListener("change", () => {
      settings.shownExt = settings.shownExt.filter((n) => n !== name);
      if (box.checked) settings.shownExt.push(name);
      saveSettings();
      requestDraw();
      fetchView();
    });
    label.append(box, name);
    toggles.append(label);
  });

  const title = `${exp.name} — ${APP_NAME}`;
  $("windowTitle").textContent = title;
  document.title = title;
  appWindow?.setTitle(title).catch(() => {});
}

// Drop up to three CSV files anywhere on the window; each goes to the slot it fits
webview?.onDragDropEvent((event) => {
  const p = event.payload;
  if (p.type === "enter" || p.type === "over") {
    document.body.classList.add("dropping");
  } else {
    document.body.classList.remove("dropping");
    if (p.type === "drop" && p.paths?.length) openPaths(p.paths);
  }
});

// ---------------------------------------------------------------------------
// Start

for (const slot of document.querySelectorAll(".slot")) {
  const kind = slot.dataset.kind;
  const pick = slot.querySelector(".pick");
  pick.dataset.hint = pick.title;
  pick.addEventListener("click", () => pickFile(kind));
  slot.querySelector(".clear")?.addEventListener("click", () => clearFile(kind));
}
$("zoomBack").addEventListener("click", zoomBack);
$("zoomReset").addEventListener("click", zoomReset);

readTheme();
showFiles();
matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
  readTheme();
  requestDraw();
});

new ResizeObserver(() => {
  draw();
  fetchView();
}).observe(canvas);

invoke("initial_paths")
  .then((paths) => paths.length && openPaths(paths))
  .catch(() => {});
