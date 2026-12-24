// AlphaESSControl sidebar panel.
//
// Plain web component, no build step and no external libraries: Home
// Assistant hands it `hass`, `narrow` and `panel` as properties. Entities
// are looked up by translation_key (stable across entity_id renames) among
// this integration's own registry entries. Charts are small hand-written
// SVG builders; history and long-term statistics come from the recorder's
// websocket API, and options/override state from `alpha_ess_local/panel_status`.

const DOMAIN = "alpha_ess_local";
const HISTORY_REFRESH_MS = 5 * 60 * 1000;
const STATUS_REFRESH_MS = 30 * 1000;
// A history load that came back empty-handed (HA restarting, the connection
// just back) is retried this soon, at most HISTORY_RETRIES times in a row.
const HISTORY_RETRY_MS = 30 * 1000;
const HISTORY_RETRIES = 10;

// Home Assistant's energy colours (its Energy dashboard), with HA's defaults
// as fallback; applyThemeColors() picks up the active theme's values.
const ENERGY = {
  gridIn: ["--energy-grid-consumption-color", "#488fc2"],
  gridOut: ["--energy-grid-return-color", "#8353d1"],
  solar: ["--energy-solar-color", "#ff9800"],
  batteryIn: ["--energy-battery-in-color", "#f06292"],
  batteryOut: ["--energy-battery-out-color", "#4db6ac"],
};

const COLOR = {
  charge: ENERGY.batteryIn[1],
  discharge: ENERGY.batteryOut[1],
  import: ENERGY.gridIn[1],
  export: ENERGY.gridOut[1],
  solar: ENERGY.solar[1],
  house: "#94a3b8",
  battery: ENERGY.batteryOut[1],
  grid: ENERGY.gridIn[1],
  soc: ENERGY.batteryOut[1],
  forecast: "#ffcc80",
};

// Labels the scheduler emits (schedule.py's _CHARGE_MESSAGES) -> display.
const ACTIONS = {
  "Charge-grid": { label: "Laden vanaf net", color: ENERGY.gridIn[1] },
  "Charge-PV": { label: "Laden met zon", color: ENERGY.solar[1] },
  Discharge: { label: "Batterij ontladen", color: ENERGY.batteryOut[1] },
  "No-charging": { label: "Niet laden", color: "#cbd5e1" },
  "No-discharging": { label: "Niet ontladen", color: "#94a3b8" },
};

// The inverter's dispatch modes (dispatch.set_dispatch_msg) in Dutch.
const DISPATCH_LABELS = {
  Default: "Standaard",
  "Battery only charges from PV": "Alleen laden met zon",
  "State of Charge control": "SOC-sturing",
  "Load Following": "Verbruik volgen",
  "Maximise Output": "Maximale levering",
  Normal: "Normaal",
  "Optimise Consumption": "Verbruik optimaliseren",
  "Maximise Consumption": "Maximaal verbruik",
  "No Battery Charge": "Niet laden",
};

const OVERRIDES = [
  { service: "force_charge_grid", label: "Laden vanaf net", icon: "mdi:transmission-tower-import" },
  { service: "force_charge_pv", label: "Laden met zon", icon: "mdi:solar-power" },
  { service: "force_discharge", label: "Ontladen", icon: "mdi:battery-arrow-down" },
  { service: "force_no_charging", label: "Niet laden", icon: "mdi:battery-off-outline" },
];

// Time slots: the actions a slot can fix, and which of them take a SOC
// (charging: up to it, discharging: down to it) and a power.
const SLOT_ACTIONS = [
  { key: "charge_grid", label: "Laden vanaf net", soc: "Laden tot", power: true },
  { key: "charge_pv", label: "Laden met zon", soc: "Laden tot", power: false },
  { key: "discharge", label: "Ontladen", soc: "Ontladen tot", power: true },
  { key: "no_charging", label: "Niet laden", soc: null, power: false },
  { key: "no_discharging", label: "Niet ontladen", soc: null, power: false },
];
const SLOT_DAYS = ["ma", "di", "wo", "do", "vr", "za", "zo"];
const MAX_TIME_SLOTS = 8;

const SETTINGS = [
  "max_soc_positive_price",
  "max_soc_negative_price",
  "min_soc_discharge",
  "daily_min_profit",
  "max_grid_load",
  "discharge_enabled",
];

// Cumulative kWh counters whose recorder statistics give per-day totals.
const COUNTERS = {
  pv: "pv_total_energy",
  charged: "battery_total_energy_charge",
  discharged: "battery_total_energy_discharge",
  imported: "total_energy_consume_from_grid",
  exported: "total_energy_feed_to_grid",
};

const RANGES = [
  { key: 1, label: "1u" },
  { key: 6, label: "6u" },
  { key: 12, label: "12u" },
  { key: 0, label: "Alles" },
];

const WEEKDAYS = ["zo", "ma", "di", "wo", "do", "vr", "za"];

// Window for the energy-flow scene's averaged values (see _averaged).
const FLOW_AVERAGE_MS = 2 * 60 * 1000;

// Sensors whose live readings the panel buffers itself (see _recordLive).
const LIVE_KEYS = ["battery_soc", "pv_power", "total_pv_power", "grid_power", "battery_power", "extra_pv_power"];

const TABS = [
  { key: "overview", label: "Overzicht", icon: "mdi:view-dashboard-outline" },
  { key: "devices", label: "Installaties", icon: "mdi:solar-power-variant-outline" },
  { key: "control", label: "Bediening", icon: "mdi:tune-variant" },
  { key: "history", label: "Historie", icon: "mdi:history" },
];
const TAB_STORAGE_KEY = "alpha-ess-panel-tab";

// Lifetime counters shown on the inverter card.
const LIFETIME = [
  ["pv_total_energy", "PV totaal"],
  ["battery_total_energy_charge", "Batterij geladen"],
  ["battery_total_energy_discharge", "Batterij ontladen"],
  ["total_energy_consume_from_grid", "Net afgenomen"],
  ["total_energy_feed_to_grid", "Net teruggeleverd"],
];

// ---------------------------------------------------------------- helpers

// The phase in a sensor's name ("... L2", "... fase 2") as "L2", else null.
function phaseOf(name) {
  const match = /(?:\bL|fase\s*)([123])\b/i.exec(name);
  return match ? `L${match[1]}` : null;
}

const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

// An SMA inverter reports "no value" (asleep at night) as the lowest
// 32-bit number; it means no power, as orchestrator.py's _entity_power
// reads it too.
const SMA_S32_NAN = -2147483648;

const num = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (n === SMA_S32_NAN) return 0;
  return Number.isFinite(n) ? n : null;
};

const fmtNum = (value, digits = 2) =>
  value === null || value === undefined
    ? "–"
    : value.toLocaleString("nl-NL", { minimumFractionDigits: digits, maximumFractionDigits: digits });

const fmtW = (watts) => {
  if (watts === null || watts === undefined) return "–";
  return Math.abs(watts) >= 1000 ? `${fmtNum(watts / 1000, 2)} kW` : `${Math.round(watts)} W`;
};

const fmtKwh = (kwh) => (kwh === null || kwh === undefined ? "–" : `${fmtNum(kwh, 2)} kWh`);

const pad2 = (n) => String(n).padStart(2, "0");
const fmtTime = (ms) => {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

const startOfDay = (offsetDays = 0) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offsetDays);
  return d;
};

// Value of a step function (sorted [t, v] samples) at time t.
const stepAt = (points, t) => {
  let lo = 0;
  let hi = points.length - 1;
  if (hi < 0 || points[0][0] > t) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid][0] <= t) lo = mid;
    else hi = mid - 1;
  }
  return points[lo][1];
};

// Nearest sample to t (for chart hover), skipping gaps.
const nearest = (points, t) => {
  let best = null;
  let bestDist = Infinity;
  for (const p of points) {
    if (p[1] === null) continue;
    const dist = Math.abs(p[0] - t);
    if (dist < bestDist) {
      best = p;
      bestDist = dist;
    }
  }
  return best;
};

// Energy (Wh) under a step-function power series (W) between x0 and x1.
const integrateWh = (points, x0, x1) => {
  let wh = 0;
  for (let i = 0; i < points.length; i++) {
    const [t, v] = points[i];
    const next = i + 1 < points.length ? points[i + 1][0] : x1;
    const a = Math.max(t, x0);
    const b = Math.min(next, x1);
    if (b > a && v !== null && v > 0) wh += (v * (b - a)) / 3600000;
  }
  return wh;
};

const loadTab = () => {
  try {
    const tab = window.localStorage.getItem(TAB_STORAGE_KEY);
    return TABS.some((t) => t.key === tab) ? tab : "overview";
  } catch (err) {
    return "overview";
  }
};

const niceMax = (value) => {
  if (value <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (value <= step * exp) return step * exp;
  }
  return 10 * exp;
};

// Round axis values covering min to max: a step of 1, 2, 2.5 or 5 (times a
// power of ten) giving at most six intervals -- 0, 1, ... 5 kW rather than
// 0, 1.3, 2.5, 3.8, 5. The first and last are the axis' new ends.
const axisTicks = (min, max) => {
  const span = max - min;
  if (span <= 0) return [min, max];
  const exp = 10 ** Math.floor(Math.log10(span));
  const step = [0.1, 0.2, 0.25, 0.5, 1, 2, 2.5, 5].map((f) => f * exp).find((s) => span / s <= 6);
  const ticks = [];
  for (let k = Math.floor(min / step + 1e-9); k <= Math.ceil(max / step - 1e-9); k++) {
    ticks.push(Number((k * step).toPrecision(12)));
  }
  return ticks;
};

// ---------------------------------------------------------------- charts

// Multi-series line chart over a time axis. Series may sit on the left or a
// right axis. Returns SVG markup; hover is handled by the panel using the
// meta it stores under `id`.
function lineChart(o, metaStore) {
  const leftTicks = axisTicks(o.left.min, o.left.max);
  o = { ...o, left: { ...o.left, min: leftTicks[0], max: leftTicks[leftTicks.length - 1] } };
  const W = o.w;
  const H = o.h;
  const pad = { l: 46, r: o.right ? 40 : 10, t: 10, b: 22 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const X = (t) => pad.l + ((t - o.x0) / (o.x1 - o.x0)) * plotW;
  const axis = (s) => (s.axis === "right" ? o.right : o.left);
  const Y = (v, ax) => pad.t + (1 - (v - ax.min) / (ax.max - ax.min)) * plotH;

  const parts = [];
  for (const band of o.bands || []) {
    const x0 = Math.max(pad.l, X(band.x0));
    const x1 = Math.min(W - pad.r, X(band.x1));
    if (x1 > x0) {
      parts.push(
        `<rect x="${x0}" y="${pad.t}" width="${x1 - x0}" height="${plotH}" fill="${band.color}" opacity="${band.opacity ?? 0.22}"/>`
      );
    }
  }

  for (const v of leftTicks) {
    const y = Y(v, o.left);
    parts.push(`<line x1="${pad.l}" x2="${W - pad.r}" y1="${y}" y2="${y}" class="grid"/>`);
    parts.push(`<text x="${pad.l - 6}" y="${y + 4}" class="axis" text-anchor="end">${esc(o.left.fmt(v))}</text>`);
    if (o.right) {
      const share = (v - o.left.min) / (o.left.max - o.left.min);
      const rv = o.right.min + (o.right.max - o.right.min) * share;
      parts.push(`<text x="${W - pad.r + 6}" y="${y + 4}" class="axis">${esc(o.right.fmt(rv))}</text>`);
    }
  }
  if (o.left.min < 0 && o.left.max > 0) {
    const y = Y(0, o.left);
    parts.push(`<line x1="${pad.l}" x2="${W - pad.r}" y1="${y}" y2="${y}" class="zero"/>`);
  }
  for (const tick of o.xTicks) {
    parts.push(`<text x="${X(tick.t)}" y="${H - 6}" class="axis" text-anchor="middle">${esc(tick.label)}</text>`);
  }

  for (const s of o.series) {
    const ax = axis(s);
    let d = "";
    let pen = false;
    let prevY = null;
    for (const [t, v] of s.points) {
      if (v === null || t < o.x0 || t > o.x1) {
        pen = false;
        continue;
      }
      const x = X(t).toFixed(1);
      const y = Y(Math.max(ax.min, Math.min(ax.max, v)), ax).toFixed(1);
      if (!pen) d += `M${x},${y}`;
      else if (s.step) d += `H${x}V${y}`;
      else d += `L${x},${y}`;
      pen = true;
      prevY = y;
    }
    if (s.step && pen && s.stepEnd) d += `H${X(Math.min(o.x1, s.stepEnd)).toFixed(1)}`;
    if (!d) continue;
    // Area fill under a single continuous run (gaps would need one path each).
    const first = /^M([\d.]+),/.exec(d);
    if (s.area && first && prevY !== null && d.indexOf("M", 1) === -1) {
      const base = Y(Math.max(ax.min, 0), ax).toFixed(1);
      parts.push(`<path d="${d}V${base}H${first[1]}Z" fill="${s.color}" opacity="0.12"/>`);
    }
    parts.push(
      `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width ?? 1.6}" ${s.dashed ? 'stroke-dasharray="5 4"' : ""} stroke-linejoin="round"/>`
    );
  }

  if (o.now && o.now > o.x0 && o.now < o.x1) {
    const x = X(o.now);
    parts.push(`<line x1="${x}" x2="${x}" y1="${pad.t}" y2="${pad.t + plotH}" class="now"/>`);
    parts.push(`<text x="${x}" y="${pad.t - 1}" class="now-label" text-anchor="middle">nu</text>`);
  }

  parts.push(`<line class="cursor" x1="0" x2="0" y1="${pad.t}" y2="${pad.t + plotH}" visibility="hidden"/>`);
  metaStore[o.id] = { kind: "line", o, pad, W };

  return `<div class="chart-wrap"><svg viewBox="0 0 ${W} ${H}" data-chart="${o.id}" class="chart">${parts.join("")}</svg><div class="tooltip" hidden></div></div>`;
}

// Grouped bar chart (one group per label).
function barChart(o, metaStore) {
  const W = o.w;
  const H = o.h;
  const pad = { l: 46, r: 10, t: 10, b: 22 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const max = niceMax(Math.max(0, ...o.groups.flatMap((g) => g.values.map((v) => v ?? 0))));
  const Y = (v) => pad.t + (1 - v / max) * plotH;
  const groupW = plotW / o.groups.length;
  const barW = Math.min(14, (groupW * 0.8) / o.series.length);

  const parts = [];
  for (const v of axisTicks(0, max)) {
    const y = Y(v);
    parts.push(`<line x1="${pad.l}" x2="${W - pad.r}" y1="${y}" y2="${y}" class="grid"/>`);
    parts.push(`<text x="${pad.l - 6}" y="${y + 4}" class="axis" text-anchor="end">${esc(o.fmt(v))}</text>`);
  }
  o.groups.forEach((g, gi) => {
    const gx = pad.l + gi * groupW + (groupW - barW * o.series.length) / 2;
    g.values.forEach((v, si) => {
      if (!v) return;
      const y = Y(v);
      parts.push(
        `<rect x="${gx + si * barW + 1}" y="${y}" width="${barW - 2}" height="${pad.t + plotH - y}" rx="2" fill="${o.series[si].color}"/>`
      );
    });
    parts.push(
      `<text x="${pad.l + gi * groupW + groupW / 2}" y="${H - 6}" class="axis ${g.highlight ? "strong" : ""}" text-anchor="middle">${esc(g.label)}</text>`
    );
  });
  parts.push(
    `<rect class="cursor-band" x="0" y="${pad.t}" width="${groupW}" height="${plotH}" visibility="hidden"/>`
  );
  metaStore[o.id] = { kind: "bar", o, pad, W, groupW };
  return `<div class="chart-wrap"><svg viewBox="0 0 ${W} ${H}" data-chart="${o.id}" class="chart">${parts.join("")}</svg><div class="tooltip" hidden></div></div>`;
}

// ---------------------------------------------------------------- house scene

// Cut-away house illustration (house.webp, 1260x848) with the flow paths
// traced over its drawn cables in the same pixel coordinates. The version
// in the URL changes with the image, so browsers don't keep showing the old
// one from their cache.
const SCENE_IMAGE = "/alpha_ess_local/frontend/house.webp?v=81803929";
const SCENE_PATHS = {
  // roof panels -> battery
  solar: ["M566,272 L566,349 L521,349 L521,566"],
  // garage-roof panels (the extra PV installation) -> battery
  extraPv: ["M883,494 L877,518 L528,518 L528,566"],
  // battery -> upstairs and downstairs rooms
  house: ["M506,566 L506,443 L360,443", "M486,622 L423,622 L423,581 L362,581 L362,592"],
  // battery -> pylon (export); reversed for import
  grid: ["M552,566 L552,534 L1130,534 Q1175,526 1205,478"],
  // battery -> EV charger on the garage wall
  ev: ["M558,622 L717,622"],
};
// Same colours as the charts. The grid's depends on direction: magenta
// while importing, orange while feeding in (see gridColour).
const SCENE_COLOR = {
  solar: ENERGY.solar[1],
  extraPv: ENERGY.solar[1],
  house: "#94a3b8",
  ev: "#5aa8ff",
  gridImport: ENERGY.gridIn[1],
  gridExport: ENERGY.gridOut[1],
  gridIdle: "#cbd5e1",
};

// The active theme's energy colours (HA sets them on the document), so the
// panel's charts match the Energy dashboard -- also after a theme change.
function applyThemeColors() {
  const style = getComputedStyle(document.documentElement);
  const pick = ([name, fallback]) => style.getPropertyValue(name).trim() || fallback;
  const gridIn = pick(ENERGY.gridIn);
  const gridOut = pick(ENERGY.gridOut);
  const solar = pick(ENERGY.solar);
  const batteryIn = pick(ENERGY.batteryIn);
  const batteryOut = pick(ENERGY.batteryOut);
  Object.assign(COLOR, {
    charge: batteryIn,
    discharge: batteryOut,
    import: gridIn,
    export: gridOut,
    solar,
    battery: batteryOut,
    grid: gridIn,
    soc: batteryOut,
  });
  Object.assign(SCENE_COLOR, { solar, extraPv: solar, gridImport: gridIn, gridExport: gridOut });
  ACTIONS["Charge-grid"].color = gridIn;
  ACTIONS["Charge-PV"].color = solar;
  ACTIONS.Discharge.color = batteryOut;
}

function gridColour(watts) {
  if (watts === null || Math.abs(watts) < 15) return SCENE_COLOR.gridIdle;
  return watts > 0 ? SCENE_COLOR.gridImport : SCENE_COLOR.gridExport;
}

// Where each label points at in the image (x, y in image pixels). Labels sit
// in a band above or below the image, straight above/below their target,
// with a dashed leader line down/up to it.
const SCENE_TARGETS = {
  house: { x: 270, y: 330, band: "top" },
  solar: { x: 560, y: 150, band: "top" },
  extraPv: { x: 905, y: 400, band: "top" },
  grid: { x: 1185, y: 410, band: "top" },
  battery: { x: 520, y: 700, band: "bottom" },
  ev: { x: 735, y: 640, band: "bottom" },
};

// One flow group: hidden below ~15 W, faster pulses for more power.
// A solid wire over a cable the image draws in another colour (the EV
// charger's is drawn blue, like the rooms'), so it reads as its own
// circuit even when nothing flows; sceneFlow's pulses run on top of it.
function sceneCable(key, colour = SCENE_COLOR[key]) {
  return SCENE_PATHS[key]
    .map((d) => `<path class="cable" d="${d}" style="--c:${colour}" filter="url(#scene-glow)"/>`)
    .join("");
}

function sceneFlow(key, watts, reverse = false, colour = SCENE_COLOR[key]) {
  if (watts === null || Math.abs(watts) < 15) return "";
  const dur = Math.max(1.2, 4 - Math.log10(Math.abs(watts)) * 0.8).toFixed(2);
  return `<g class="flow ${reverse ? "rev" : ""}" style="--c:${colour};--dur:${dur}s" filter="url(#scene-glow)">${SCENE_PATHS[
    key
  ]
    .map((d) => `<path class="pulse" pathLength="100" d="${d}"/><path class="pulse core" pathLength="100" d="${d}"/>`)
    .join("")}</g>`;
}

// ---------------------------------------------------------------- panel

class AlphaEssPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._cards = {};
    this._charts = {};
    this._range = 0;
    this._tab = loadTab();
    this._histPeriod = "day";
    this._histAnchor = Date.now();
    this._histData = null;
    this._devices = [];
    this._history = null;
    this._stats = null;
    this._status = null;
    this._lastStates = null;
    this._timers = [];
  }

  connectedCallback() {
    if (this._hass) this._watchConnection(this._hass.connection);
    this._timers.push(
      setInterval(() => {
        this._loadHistory();
        this._refreshHistoryTab();
      }, HISTORY_REFRESH_MS)
    );
    this._timers.push(setInterval(() => this._loadStatus(), STATUS_REFRESH_MS));
    // Keep the "now" markers and past-hour shading moving.
    this._timers.push(setInterval(() => this._renderAll(), 60 * 1000));
    // Back on the panel (or the browser tab woke up -- timers sleep in a
    // background tab): fetch right away instead of waiting for the timers.
    this._onVisible = () => {
      if (document.visibilityState === "visible") this._refreshNow();
    };
    document.addEventListener("visibilitychange", this._onVisible);
    this._refreshNow();
  }

  disconnectedCallback() {
    this._timers.forEach(clearInterval);
    this._timers = [];
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
    document.removeEventListener("visibilitychange", this._onVisible);
    this._watchConnection(null);
    this._flowObserver?.disconnect();
    this._flowObserver = null;
    this._flowObserved = null;
  }

  // HA restarted or the connection dropped (a sleeping PC or tablet): once
  // it is back, fetch right away instead of waiting for the timers.
  _watchConnection(conn) {
    if (conn === this._conn) return;
    if (this._conn) this._conn.removeEventListener("ready", this._onReconnect);
    this._conn = conn;
    if (!conn) return;
    this._onReconnect = this._onReconnect || (() => this._refreshNow());
    conn.addEventListener("ready", this._onReconnect);
  }

  // Try again soon when a load failed, rather than after HISTORY_REFRESH_MS.
  _retryHistory(failed) {
    clearTimeout(this._retryTimer);
    this._retryTimer = null;
    if (!failed) {
      this._historyRetries = 0;
      return;
    }
    this._historyRetries = (this._historyRetries || 0) + 1;
    if (this._historyRetries > HISTORY_RETRIES || !this.isConnected) return;
    this._retryTimer = setTimeout(() => this._loadHistory(), HISTORY_RETRY_MS);
  }

  _refreshNow() {
    if (!this._hass) return;
    this._loadHistory();
    this._loadStatus();
    this._refreshHistoryTab();
  }

  // The history tab, when it shows a period that includes today: each hour
  // is stored a few minutes after it ends, so fetch again to show it.
  _refreshHistoryTab() {
    if (this._tab !== "history" || this._histLoading || !this._hass) return;
    const { start, end } = this._historyRange();
    const now = Date.now();
    if (now < start.getTime() || now > end.getTime() + 24 * 3600 * 1000) return;
    this._loadHistoryPeriod();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (this.isConnected) this._watchConnection(hass.connection);
    if (first) this._renderShell();
    this._update();
    if (first) {
      this._loadHistory();
      this._loadStatus();
    }
  }

  set narrow(narrow) {
    this._narrow = narrow;
    const button = this.shadowRoot.querySelector("ha-menu-button");
    if (button) button.narrow = narrow;
  }

  set panel(panel) {
    this._panel = panel;
  }

  // ------------------------------------------------------------ data

  // translation_key -> entity_id, for this integration's entities only.
  // Also groups them per device (one per AlphaESS config entry) for the
  // inverters tab; the flat map follows the first device found.
  _entityMap() {
    const map = {};
    const byDevice = new Map();
    for (const entry of Object.values(this._hass.entities || {})) {
      if (entry.platform !== DOMAIN || !entry.translation_key) continue;
      if (!(entry.translation_key in map)) map[entry.translation_key] = entry.entity_id;
      const deviceId = entry.device_id || "none";
      if (!byDevice.has(deviceId)) byDevice.set(deviceId, {});
      byDevice.get(deviceId)[entry.translation_key] = entry.entity_id;
    }
    this._devices = [...byDevice.entries()].map(([id, entities]) => {
      const device = (this._hass.devices || {})[id] || {};
      return {
        id,
        entities,
        name: device.name_by_user || device.name || "AlphaESS",
        manufacturer: device.manufacturer,
        model: device.model,
        swVersion: device.sw_version,
        hwVersion: device.hw_version,
        serialNumber: device.serial_number,
        url: device.configuration_url,
      };
    });
    return map;
  }

  // HA pushes a new `hass` on every state change anywhere; only re-render
  // when one of *our* entities' state objects actually changed.
  _update() {
    this._entities = this._entityMap();
    // Right after Home Assistant opens, its entity list can still be empty
    // on the first `hass`: the history fetched then had no sensors to ask
    // for. Fetch again once our entities (or their set) show up.
    const ids = Object.values(this._entities).sort().join(",");
    if (this._entityIds !== undefined && ids !== this._entityIds) this._loadHistory();
    this._entityIds = ids;
    const states = Object.values(this._entities).map((id) => this._hass.states[id]);
    if (
      this._lastStates &&
      states.length === this._lastStates.length &&
      states.every((s, i) => s === this._lastStates[i])
    ) {
      return;
    }
    this._lastStates = states;
    this._recordLive();
    this._renderAll();
  }

  // Keep the live power/SOC readings while the panel is open, so the
  // charts still fill for sensors the recorder excludes (no history).
  _recordLive() {
    this._live = this._live || {};
    for (const key of LIVE_KEYS) {
      for (const device of this._devices) {
        const id = device.entities[key];
        const state = id && this._hass.states[id];
        const value = state ? num(state.state) : null;
        if (!state || value === null) continue;
        const t = Date.parse(state.last_updated);
        const buf = (this._live[id] = this._live[id] || []);
        if (buf.length && buf[buf.length - 1][0] >= t) continue;
        buf.push([t, value]);
        if (buf.length > 3000) buf.splice(0, buf.length - 3000);
      }
    }
  }

  _state(key) {
    const id = this._entities[key];
    return id ? this._hass.states[id] : undefined;
  }

  _value(key) {
    const s = this._state(key);
    return s ? num(s.state) : null;
  }

  _text(key) {
    const s = this._state(key);
    if (!s || s.state === "unavailable" || s.state === "unknown") return null;
    return s.state;
  }

  _formatted(key) {
    const s = this._state(key);
    if (!s) return "–";
    return this._hass.formatEntityState ? this._hass.formatEntityState(s) : s.state;
  }

  async _loadStatus() {
    if (!this._hass) return;
    try {
      this._status = await this._hass.callWS({ type: `${DOMAIN}/panel_status` });
    } catch (err) {
      // Keep the last known status (e.g. while the entry reloads), so the
      // option toggles and settings don't vanish until the next refresh.
      console.debug("alpha-ess-panel: panel_status failed", err);
    }
    const evEnergy = [...this._evEnergyIds(), ...this._pvEnergyIds(), ...this._consumerEnergyIds()].join(",");
    if (evEnergy !== this._loadedEvEnergy) {
      this._loadedEvEnergy = evEnergy;
      if (evEnergy) this._loadHistory();
    }
    this._renderAll();
  }

  // The EV chargers' sensors chosen in the options (any number of each).
  _evPowerIds() {
    return (this._status && this._status.ev_charger_power_entities) || [];
  }

  _evEnergyIds() {
    return (this._status && this._status.ev_charger_energy_entities) || [];
  }

  // The PV installations' total-production counters (kWh).
  _pvEnergyIds() {
    return (this._status && this._status.extra_pv_energy_entities) || [];
  }

  // The other consumers' total-energy counters (kWh).
  _consumerEnergyIds() {
    return ((this._status && this._status.consumers) || []).map((c) => c.energy).filter(Boolean);
  }

  async _loadHistory() {
    if (!this._hass || !this._entities) return;
    const keys = ["battery_soc", "pv_power", "total_pv_power", "grid_power", "battery_power", "extra_pv_power"];
    const ids = [
      ...new Set(this._devices.flatMap((d) => keys.map((k) => d.entities[k])).filter(Boolean)),
    ];
    const counterIds = [
      ...new Set(
        [
          ...this._devices.flatMap((d) => Object.values(COUNTERS).map((k) => d.entities[k])),
          ...this._evEnergyIds(),
          ...this._pvEnergyIds(),
          ...this._consumerEnergyIds(),
        ].filter(
          Boolean
        )
      ),
    ];
    const now = new Date();
    // Loads can overlap (the panel opens, then the options arrive with the
    // EV chargers' counters): only the latest one's results are kept, so an
    // older load finishing last can't overwrite them.
    const seq = (this._historySeq = (this._historySeq || 0) + 1);
    const stale = () => seq !== this._historySeq;

    // The three requests run side by side and each is drawn as soon as it
    // is in: the recorder's history can take many seconds on a large
    // database, while today_power (the integration's own samples, which
    // carry the day's lines) answers right away.
    const history = this._hass
      .callWS({
        type: "history/history_during_period",
        start_time: startOfDay().toISOString(),
        end_time: now.toISOString(),
        entity_ids: ids,
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
      })
      .then((raw) => {
        if (stale()) return true;
        const byId = {};
        for (const [id, entries] of Object.entries(raw || {})) {
          byId[id] = entries
            .map((e) => [((e.lu ?? e.lc) || 0) * 1000, num(e.s)])
            .filter((p) => p[0] > 0);
        }
        this._history = byId;
        this._renderAll();
        return true;
      })
      .catch(() => {
        this._history = this._history || {};
        return false;
      });

    const today = this._hass
      .callWS({ type: `${DOMAIN}/today_power` })
      .then((today) => {
        if (stale()) return true;
        // Nothing while the integration (re)loads after an update or a
        // change: keep the samples already shown, the retry fetches them.
        if (!today || !Array.isArray(today.samples)) return false;
        this._todayPower = today;
        this._renderAll();
        return true;
      })
      // Home Assistant restarting, or the connection gone: keep the samples
      // already shown rather than dropping the day's lines.
      .catch(() => false);

    const stats = !counterIds.length
      ? Promise.resolve()
      : this._hass
          .callWS({
            type: "recorder/statistics_during_period",
            start_time: startOfDay(-6).toISOString(),
            end_time: now.toISOString(),
            statistic_ids: counterIds,
            period: "day",
            types: ["change"],
            units: { energy: "kWh" },
          })
          .then((week) => {
            if (stale()) return;
            this._stats = week || {};
            this._renderAll();
          })
          .catch(() => {
            this._stats = this._stats || {};
          });

    const [historyOk, todayOk] = await Promise.all([history, today, stats]);
    if (stale()) return;
    this._retryHistory(!(historyOk && todayOk));
    this._renderAll();
  }

  _series(key) {
    return this._seriesById(this._entities[key]);
  }

  // Recorder history, extended with live readings newer than its last point.
  _seriesById(id) {
    if (!id) return [];
    const history = (this._history && this._history[id]) || [];
    const live = (this._live && this._live[id]) || [];
    const last = history.length ? history[history.length - 1][0] : -Infinity;
    return [...history, ...live.filter((p) => p[0] > last)];
  }

  // The SOC without its "unavailable" spells (a restart, a Modbus hiccup):
  // the battery's charge doesn't vanish then, so the line bridges them.
  _socSeries() {
    return this._series("battery_soc").filter((p) => p[1] !== null);
  }

  // True when the recorder returned nothing for this sensor today, which
  // usually means it is excluded in configuration.yaml.
  _noHistory(key) {
    const id = this._entities[key];
    return Boolean(id && this._history && !(this._history[id] || []).length);
  }

  // Per-day totals for a counter: {dayStartMs: kWh}.
  _dailyTotals(key, entities = this._entities) {
    return this._dailyTotalsById(entities[COUNTERS[key]]);
  }

  _dailyTotalsById(id) {
    const rows = (id && this._stats && this._stats[id]) || [];
    const out = {};
    for (const row of rows) {
      const start = typeof row.start === "number" ? row.start : Date.parse(row.start);
      out[startOfDayOf(start)] = num(row.change);
    }
    return out;
  }

  _todayTotal(key, entities = this._entities) {
    return this._dailyTotals(key, entities)[startOfDay().getTime()] ?? null;
  }

  // kWh an EV charger delivered today, from its total-energy counter.
  _evTodayKwh(id) {
    return this._dailyTotalsById(id)[startOfDay().getTime()] ?? null;
  }

  // kWh all EV chargers delivered today (null when none is known).
  _evTodayTotalKwh() {
    const values = this._evEnergyIds().map((id) => this._evTodayKwh(id)).filter((v) => v !== null);
    return values.length ? values.reduce((sum, v) => sum + v, 0) : null;
  }

  _plan() {
    const s = this._state("schedule_today_plan");
    return (s && s.attributes.hours) || [];
  }

  // ------------------------------------------------------------ rendering

  _renderShell() {
    applyThemeColors();
    this.shadowRoot.innerHTML = `
      <style>${STYLE}</style>
      <div class="toolbar">
        <ha-menu-button></ha-menu-button>
        <div class="brand"><div class="title">Batterijsturing</div></div>
        <nav class="tabs">
          ${TABS.map(
            (t) => `<button class="tab" data-tab="${t.key}"><ha-icon icon="${t.icon}"></ha-icon><span>${t.label}</span></button>`
          ).join("")}
        </nav>
      </div>
      <div class="content tab-page" data-page="devices">
        <div class="device-grid" id="devices"></div>
      </div>
      <div class="content tab-page" data-page="history">
        <section class="card" id="history"></section>
      </div>
      <div class="content tab-page" data-page="control">
        <div class="ctl-grid">
          <section class="card" id="controls"></section>
          <section class="card" id="slots"></section>
        </div>
      </div>
      <div class="content tab-page" data-page="overview">
        <div class="grid g-status">
          <section class="card" id="system"></section>
          <section class="card" id="status"></section>
        </div>
        <div class="grid g-main">
          <section class="card flow-card" id="flow"></section>
          <section class="card" id="today"></section>
          <section class="card" id="week"></section>
          <section class="card" id="power"></section>
          <section class="card" id="soc"></section>
        </div>
        <section class="card" id="daily"></section>
      </div>`;
    this._applyTab();

    const root = this.shadowRoot;
    const menuButton = root.querySelector("ha-menu-button");
    menuButton.hass = this._hass;
    menuButton.narrow = this._narrow;

    // One set of delegated listeners; cards are re-rendered underneath.
    root.addEventListener("click", (ev) => {
      const target = ev
        .composedPath()
        .find(
          (el) =>
            el.dataset &&
            (el.dataset.entity ||
              el.dataset.service ||
              el.dataset.range ||
              el.dataset.tab ||
              el.dataset.histPeriod ||
              el.dataset.histStep ||
              el.dataset.histToday ||
              el.dataset.histGoto)
        );
      if (!target) return;
      if (target.dataset.histPeriod) {
        this._histPeriod = target.dataset.histPeriod;
        this._loadHistoryPeriod();
        return;
      }
      if (target.dataset.histStep) {
        this._historyStep(Number(target.dataset.histStep));
        return;
      }
      if (target.dataset.histToday) {
        this._histAnchor = Date.now();
        this._loadHistoryPeriod();
        return;
      }
      if (target.dataset.histGoto) {
        const [y, m, d] = target.dataset.histGoto.split("-").map(Number);
        this._histAnchor = new Date(y, m - 1, d || 1).getTime();
        this._histPeriod = target.dataset.histGotoPeriod;
        this._loadHistoryPeriod();
        return;
      }
      if (target.dataset.tab) {
        this._tab = target.dataset.tab;
        try {
          window.localStorage.setItem(TAB_STORAGE_KEY, this._tab);
        } catch (err) {
          // Storage unavailable (private window): the tab just isn't remembered.
        }
        this._applyTab();
      } else if (target.dataset.service) this._callService(target.dataset.service, target.dataset.label);
      else if (target.dataset.range !== undefined) {
        this._range = Number(target.dataset.range);
        this._renderAll();
      } else this._moreInfo(target.dataset.entity);
    });
    root.addEventListener("click", (ev) => {
      const slot = ev.composedPath().find((el) => el.dataset && el.dataset.slot);
      if (slot) this._slotClick(slot);
    });
    root.addEventListener("click", (ev) => {
      const sw = ev.composedPath().find((el) => el.classList && el.classList.contains("switch"));
      if (sw) this._toggle(sw);
      const hour = ev.composedPath().find((el) => el.dataset && el.dataset.hour !== undefined);
      if (hour) this._toggleHour(hour);
    });
    root.addEventListener("pointerdown", (ev) => {
      if (ev.composedPath().some((el) => el.dataset && el.dataset.number)) this._dragging = true;
    });
    // A press without moving fires no "change": release the hold anyway.
    root.addEventListener("pointerup", () => {
      if (!this._dragging) return;
      setTimeout(() => {
        this._dragging = false;
        this._renderAll();
      }, 400);
    });
    root.addEventListener("input", (ev) => {
      const el = ev.composedPath()[0];
      if (!el.dataset || !el.dataset.number) return;
      const min = Number(el.min);
      const max = Number(el.max);
      el.style.setProperty("--pct", `${((Number(el.value) - min) / (max - min || 1)) * 100}%`);
      el.parentElement.querySelector(".slider-value").textContent = `${fmtNum(Number(el.value), Number(el.dataset.digits))} ${el.dataset.unit}`;
    });
    root.addEventListener("change", (ev) => {
      const el = ev.composedPath()[0];
      if (el.dataset && el.dataset.number) this._setNumber(el);
      if (el.dataset && el.dataset.slotField) this._slotField(el);
    });
    root.addEventListener("mousemove", (ev) => this._hover(ev));
    root.addEventListener("mouseleave", () => this._hideHover(), true);
  }

  _renderAll() {
    if (!this._hass || !this._entities) return;
    this._charts = {};
    this._card("flow", this._renderFlow());
    this._alignLeaders();
    this._card("today", this._renderToday());
    this._card("week", this._renderWeek());
    this._card("system", this._renderSystem());
    this._card("status", this._renderStatus());
    this._card("power", this._renderPower());
    this._card("soc", this._renderSoc());
    this._card("daily", this._renderDaily());
    if (!this._dragging) this._card("devices", this._renderDevices());
    this._card("history", this._renderHistory());
    // Don't rebuild the controls while a slider is being dragged.
    if (!this._dragging) this._card("controls", this._renderControls());
    this._card("slots", this._renderSlots());
  }

  _applyTab() {
    const root = this.shadowRoot;
    if (this._tab === "history" && !this._histData && !this._histLoading && this._hass) this._loadHistoryPeriod();
    root.querySelectorAll(".tab").forEach((el) => el.classList.toggle("active", el.dataset.tab === this._tab));
    root.querySelectorAll(".tab-page").forEach((el) => (el.hidden = el.dataset.page !== this._tab));
    this._hideHover();
  }

  // Only touch the DOM when a card's markup actually changed, so running
  // animations and hover state survive unrelated updates.
  // Start each scene leader line at its label's centre (labels are laid out by
  // CSS, so measure them), again whenever the flow card changes size.
  _alignLeaders() {
    const card = this.shadowRoot.getElementById("flow");
    const img = card?.querySelector(".scene-img");
    if (!img) return;
    if (this._flowObserved !== card) {
      this._flowObserver?.disconnect();
      this._flowObserver = new ResizeObserver(() => this._alignLeaders());
      this._flowObserver.observe(card);
      this._flowObserved = card;
    }
    const box = img.getBoundingClientRect();
    if (!box.width) return;
    for (const label of card.querySelectorAll(".scene-label[data-key]")) {
      const line = img.querySelector(`line[data-key="${label.dataset.key}"]`);
      if (!line) continue;
      const r = label.getBoundingClientRect();
      line.setAttribute("x1", (((r.left + r.width / 2 - box.left) / box.width) * 1260).toFixed(1));
    }
  }

  _card(id, html) {
    if (this._cards[id] === html) return;
    this._cards[id] = html;
    const el = this.shadowRoot.getElementById(id);
    if (el) el.innerHTML = html;
  }

  _header(icon, title, extra = "") {
    return `<div class="card-header"><ha-icon icon="${icon}"></ha-icon><span>${title}</span><div class="spacer"></div>${extra}</div>`;
  }

  _legend(items) {
    return `<div class="legend">${items
      .map((i) => `<span class="legend-item"><span class="swatch ${i.line ? "line" : ""}" style="background:${i.color}"></span>${esc(i.label)}</span>`)
      .join("")}</div>`;
  }

  _rangeButtons() {
    return `<div class="ranges">${RANGES.map(
      (r) => `<button class="range ${this._range === r.key ? "active" : ""}" data-range="${r.key}">${r.label}</button>`
    ).join("")}</div>`;
  }

  // The EV chargers' power in W, summed, from the sensors chosen in the
  // options (W or kW); null when none gives a reading.
  _evPower() {
    let total = null;
    for (const id of this._evPowerIds()) {
      const state = this._hass.states[id];
      const value = state ? num(state.state) : null;
      if (value === null) continue;
      total = (total || 0) + (state.attributes.unit_of_measurement === "kW" ? value * 1000 : value);
    }
    return total;
  }

  // Time-weighted mean of a sensor over the last `windowMs`, from the live
  // readings buffered while the panel is open (see _recordLive). Each value
  // counts for as long as it held, so a brief spike doesn't dominate. Falls
  // back to the current value until there's a reading inside the window.
  _averaged(key, windowMs = FLOW_AVERAGE_MS) {
    const current = this._value(key);
    const id = this._entities[key];
    const points = (id && this._live && this._live[id]) || [];
    const now = Date.now();
    const start = now - windowMs;
    let total = 0;
    let covered = 0;
    for (let i = 0; i < points.length; i++) {
      const [t, v] = points[i];
      const until = i + 1 < points.length ? points[i + 1][0] : now;
      const from = Math.max(t, start);
      if (until <= from || v === null) continue;
      total += v * (until - from);
      covered += until - from;
    }
    return covered > 0 ? total / covered : current;
  }

  _renderFlow() {
    // Averaged so the labels and flow direction don't flip back and forth
    // with every 30 s reading while the battery chases a switching load.
    const roofPv = this._averaged("pv_power");
    const extraPv = this._averaged("extra_pv_power");
    const pv = roofPv === null && extraPv === null ? this._value("total_pv_power") : (roofPv || 0) + (extraPv || 0);
    const grid = this._averaged("grid_power");
    const battery = this._averaged("battery_power");
    const soc = this._value("battery_soc");
    const house = pv !== null && grid !== null && battery !== null ? pv + grid + battery : null;
    const capacity = this._status ? num(this._status.usable_battery_capacity) : null;
    const hasExtraPv =
      Boolean(this._entities.extra_pv_power) &&
      (extraPv !== null || Boolean(this._status && this._status.extra_pv_configured));
    const hasEv = this._evPowerIds().length > 0;
    const ev = hasEv ? this._evPower() : null;
    // The rooms get the house load minus what the car takes.
    const rooms = house !== null && ev !== null ? Math.max(0, house - ev) : house;

    const solarToday = this._value("solar_energy_today");
    const exportedToday = this._todayTotal("exported");
    const selfUse =
      solarToday && exportedToday !== null && solarToday > 0
        ? Math.max(0, Math.min(100, ((solarToday - exportedToday) / solarToday) * 100))
        : null;

    let gridName = "NET";
    if (grid !== null && grid < 0) gridName = "TERUGLEVERING";
    else if (grid !== null && grid > 0) gridName = "AFNAME";
    let batteryName = "BATTERIJ";
    if (battery !== null && battery < 0) batteryName = "LADEN";
    else if (battery !== null && battery > 0) batteryName = "ONTLADEN";
    let batterySub = "";
    if (soc !== null) {
      batterySub = `${Math.round(soc)}%`;
      if (capacity) batterySub += ` · ${fmtNum((soc / 100) * (capacity / 1000), 1)} kWh`;
    }

    const labels = [
      {
        key: "house",
        color: SCENE_COLOR.house,
        value: fmtW(rooms),
        name: hasEv ? "HUIS (ZONDER EV)" : "HUIS",
        entity: this._entities.house_load_today,
      },
      // No reading from a PV inverter means it isn't producing (an SMA
      // sleeps at night and stops answering): show 0 W rather than "–".
      { key: "solar", color: SCENE_COLOR.solar, value: fmtW(roofPv ?? 0), name: "ZON DAK", entity: this._entities.pv_power },
      hasExtraPv && {
        key: "extraPv",
        color: SCENE_COLOR.extraPv,
        value: fmtW(extraPv ?? 0),
        name: "ZON GARAGE",
        entity: this._entities.extra_pv_power,
      },
      {
        key: "grid",
        color: gridColour(grid),
        value: fmtW(grid === null ? null : Math.abs(grid)),
        name: gridName,
        entity: this._entities.grid_power,
      },
      {
        key: "battery",
        color: COLOR.battery,
        value: fmtW(battery === null ? null : Math.abs(battery)),
        name: batteryName,
        entity: this._entities.battery_soc,
        sub: batterySub,
      },
      hasEv && {
        key: "ev",
        color: SCENE_COLOR.ev,
        value: fmtW(ev),
        name: this._evPowerIds().length > 1 ? "EV-LADERS" : "EV-LADER",
        entity: this._evPowerIds()[0],
        sub: this._evTodayTotalKwh() === null ? "" : `${fmtNum(this._evTodayTotalKwh(), 2)} kWh vandaag`,
      },
    ].filter(Boolean);

    // Labels sit in flex rows (same margin to both sides, equal gaps), sorted
    // left to right by target; _alignLeaders() points the leaders at them.
    const band = (which) =>
      labels
        .filter((l) => SCENE_TARGETS[l.key].band === which)
        .sort((a, b) => SCENE_TARGETS[a.key].x - SCENE_TARGETS[b.key].x)
        .map(
          (l) => `
            <div class="scene-label" data-key="${l.key}" data-entity="${esc(l.entity || "")}">
              <div class="scene-value"><span class="dot" style="background:${l.color}"></span>${esc(l.value)}</div>
              <div class="scene-name">${esc(l.name)}</div>
              ${l.sub ? `<div class="scene-sub">${esc(l.sub)}</div>` : ""}
            </div>`,
        )
        .join("");

    const leaders = labels
      .map((l) => {
        const t = SCENE_TARGETS[l.key];
        const y0 = t.band === "top" ? 0 : 848;
        return `<line data-key="${l.key}" x1="${t.x}" y1="${y0}" x2="${t.x}" y2="${t.y}" class="leader" stroke="${l.color}"/><circle cx="${t.x}" cy="${t.y}" r="5" fill="${l.color}" class="leader-dot"/>`;
      })
      .join("");

    return `
      ${this._header("mdi:transit-connection-variant", "Energiestroom", '<span class="live" title="Gemiddelde over de laatste 2 minuten"><span class="dot"></span>Live · gem. 2 min</span>')}
      <div class="scene">
        <div class="scene-band top">${band("top")}</div>
        <div class="scene-img">
          <img src="${SCENE_IMAGE}" alt="" draggable="false">
          <svg viewBox="0 0 1260 848" aria-hidden="true">
            <defs><filter id="scene-glow" filterUnits="userSpaceOnUse" x="0" y="0" width="1260" height="848"><feGaussianBlur stdDeviation="3.5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>
            ${leaders}
            ${sceneFlow("solar", roofPv)}
            ${hasExtraPv ? sceneFlow("extraPv", extraPv) : ""}
            ${sceneFlow("house", rooms)}
            ${hasEv ? sceneCable("ev") + sceneFlow("ev", ev) : ""}
            ${sceneCable("grid", gridColour(grid))}
            ${sceneFlow("grid", grid, grid !== null && grid > 0, gridColour(grid))}
          </svg>
        </div>
        <div class="scene-band bottom">${band("bottom")}</div>
      </div>
      <div class="scene-foot">${selfUse === null ? "&nbsp;" : `<b>${Math.round(selfUse)}%</b> zelfconsumptie vandaag`}</div>`;
  }

  _renderToday() {
    const plan = this._plan();
    const expectedLoad = plan.length ? plan.reduce((sum, h) => sum + (num(h.house_load_w) || 0), 0) / 1000 : null;
    const forecast = this._value("solar_forecast_today");
    const remaining = this._value("schedule_remaining_solar_surplus_today");
    const rows = [
      { label: "Geladen", value: this._todayTotal("charged"), color: COLOR.charge, entity: COUNTERS.charged },
      { label: "Ontladen", value: this._todayTotal("discharged"), color: COLOR.discharge, entity: COUNTERS.discharged },
      { label: "Zon", value: this._value("solar_energy_today"), color: COLOR.solar, entity: "solar_energy_today" },
      { label: "Huis", value: this._value("house_load_today"), color: COLOR.house, entity: "house_load_today" },
      { label: "Net ingevoerd", value: this._todayTotal("imported"), color: COLOR.import, entity: COUNTERS.imported },
      { label: "Net teruggeleverd", value: this._todayTotal("exported"), color: COLOR.export, entity: COUNTERS.exported },
    ];
    // One row per EV charger, by its energy counter's name when there's more than one.
    const evIds = this._evEnergyIds();
    for (const id of evIds) {
      const state = this._hass.states[id];
      const name = state && state.attributes.friendly_name;
      rows.push({
        label: evIds.length > 1 ? `Geladen: ${name || id}` : "EV-lader geladen",
        value: this._evTodayKwh(id),
        color: SCENE_COLOR.ev,
        entityId: id,
      });
    }
    const max = Math.max(1, ...rows.map((r) => r.value || 0));
    const bars = rows
      .map(
        (r) => `
        <div class="energy-row" data-entity="${esc(r.entityId || this._entities[r.entity] || "")}">
          <div class="energy-top"><span>${esc(r.label)}</span><span class="energy-value">${fmtNum(r.value, 2)}<small> kWh</small></span></div>
          <div class="energy-bar"><div style="width:${((r.value || 0) / max) * 60}%;background:${r.color}"></div></div>
        </div>`
      )
      .join("");
    const extra = [
      { label: "Zonneverwachting vandaag", value: forecast === null ? null : forecast / 1000, entity: "solar_forecast_today" },
      { label: "Resterend zonne-overschot", value: remaining === null ? null : remaining / 1000, entity: "schedule_remaining_solar_surplus_today" },
      { label: "Verwacht verbruik", value: expectedLoad, entity: "schedule_today_plan" },
    ]
      .map(
        (r) => `
        <div class="energy-row plain" data-entity="${esc(this._entities[r.entity] || "")}">
          <div class="energy-top"><span>${r.label}</span><span class="energy-value">${fmtNum(r.value, 2)}<small> kWh</small></span></div>
        </div>`
      )
      .join("");
    return `${this._header("mdi:calendar-today", "Energie vandaag")}<div class="card-body">${bars}<div class="sep"></div>${extra}</div>`;
  }

  _renderWeek() {
    const series = [
      { key: "charged", name: "Laden", color: COLOR.charge },
      { key: "discharged", name: "Ontladen", color: COLOR.discharge },
      { key: "imported", name: "Ingevoerd", color: COLOR.import },
      { key: "exported", name: "Teruggeleverd", color: COLOR.export },
    ];
    const totals = Object.fromEntries(series.map((s) => [s.key, this._dailyTotals(s.key)]));
    const groups = [];
    for (let i = -6; i <= 0; i++) {
      const day = startOfDay(i);
      groups.push({
        label: i === 0 ? "vand." : WEEKDAYS[day.getDay()],
        highlight: i === 0,
        values: series.map((s) => totals[s.key][day.getTime()] ?? null),
      });
    }
    const hasData = groups.some((g) => g.values.some((v) => v));
    const chart = hasData
      ? barChart(
          { id: "week", w: 460, h: 240, groups, series: series.map((s) => ({ name: s.name, color: s.color })), fmt: (v) => `${fmtNum(v, 0)}` },
          this._charts
        )
      : `<div class="empty">${this._stats === null ? "Laden…" : "Nog geen statistieken (de recorder bouwt die per uur op)."}</div>`;
    const legend = this._legend(series.map((s) => ({ label: s.name, color: s.color })));
    return `${this._header("mdi:calendar-week", "Energie per week", legend)}<div class="card-body">${chart}<div class="unit-note">kWh per dag</div></div>`;
  }

  _renderSystem() {
    const soc = this._value("battery_soc");
    const battery = this._value("battery_power");
    const capacity = this._status ? num(this._status.usable_battery_capacity) : null;
    const nominal = this._status ? num(this._status.inverter_nominal_power) : null;
    const r = 70;
    const circ = 2 * Math.PI * r;
    const arc = 0.8;
    const filled = soc === null ? 0 : (Math.max(0, Math.min(100, soc)) / 100) * arc;
    const charging = battery !== null && battery < 0 ? -battery : 0;
    const discharging = battery !== null && battery > 0 ? battery : 0;
    const usage = nominal ? Math.min(100, ((charging || discharging) / nominal) * 100) : 0;

    return `
      ${this._header("mdi:battery-charging-high", "Systeemstatus")}
      <div class="card-body system">
        <div class="ring" data-entity="${esc(this._entities.battery_soc || "")}">
          <svg viewBox="0 0 180 180">
            <circle cx="90" cy="90" r="${r}" class="ring-bg" stroke-dasharray="${circ * arc} ${circ}" transform="rotate(126 90 90)"/>
            <circle cx="90" cy="90" r="${r}" class="ring-fg" stroke-dasharray="${circ * filled} ${circ}" transform="rotate(126 90 90)"/>
          </svg>
          <div class="ring-text">
            <div class="ring-value">${soc === null ? "–" : Math.round(soc)}<small>%</small></div>
            <div class="ring-sub">${
              capacity && soc !== null ? `${fmtNum((soc / 100) * (capacity / 1000), 2)} / ${fmtNum(capacity / 1000, 2)} kWh` : "&nbsp;"
            }</div>
          </div>
        </div>
        <div class="io" data-entity="${esc(this._entities.battery_power || "")}">
          <div><div class="io-label">+ Laden</div><div class="io-value ${charging ? "on" : ""}">${fmtW(charging)}</div></div>
          <div class="right"><div class="io-label">− Ontladen</div><div class="io-value ${discharging ? "on" : ""}">${fmtW(discharging)}</div></div>
        </div>
        <div class="io-bar"><div style="width:${usage}%"></div></div>
        <div class="io-note">${nominal ? `van ${fmtNum(nominal / 1000, 1)} kW omvormervermogen` : "&nbsp;"}</div>
      </div>`;
  }

  _renderStatus() {
    const st = this._status;
    const action = this._text("schedule_current_hour_action");
    const next = this._text("schedule_next_hour_action");
    const actionLabel = (value) => (ACTIONS[value] ? ACTIONS[value].label : value ?? "–");
    const tone = (ok) => (ok ? "accent" : "muted");
    // A sensor that is unknown/unavailable shows in red.
    const broken = (entity) => {
      const s = entity && this._state(entity);
      return Boolean(s && (s.state === "unavailable" || s.state === "unknown"));
    };
    const row = (label, value, cls = "", entity = "") =>
      `<div class="status-row" ${entity ? `data-entity="${esc(this._entities[entity] || "")}"` : ""}><span>${label}</span><span class="${broken(entity) ? "error" : cls}">${esc(value)}</span></div>`;
    // Sources in the order they're tried ("1. … 2. …"); the one today's
    // data actually came from in green.
    // `note`: what it is used for, under the label.
    const sourcesRow = (label, sources, note = "") => {
      if (!sources) return row(label, "–");
      if (!sources.length) return row(label, "Niet ingesteld", "muted");
      const list = sources
        .map((s, i) => {
          const cls = s.error ? "error" : s.active ? "in-use" : "";
          const title = s.error ? "Niet bereikbaar / geen gegevens" : s.active ? "In gebruik" : "Niet in gebruik";
          return `<span class="source ${cls}" title="${title}">${i + 1}. ${esc(s.name)}</span>`;
        })
        .join("");
      const head = note ? `<span>${label} <small class="status-note">· ${esc(note)}</small></span>` : `<span>${label}</span>`;
      return `<div class="status-row">${head}<span class="sources">${list}</span></div>`;
    };
    const meter = st && st.grid_meter;

    const left = [
      row("Planning nu", actionLabel(action), "accent", "schedule_current_hour_action"),
      row("Volgend uur", actionLabel(next), "", "schedule_next_hour_action"),
      row("Dispatch-modus", this._text("dispatch_current_mode") ?? "–", "", "dispatch_current_mode"),
      this._activeSlotRow(st, row),
      row("Prijs nu (all-in)", this._formatted("price_current_hour"), "", "price_current_hour"),
      row("Winststatus", this._formatted("price_earning_status"), "", "price_earning_status"),
      sourcesRow("Grens netladen", meter && meter.caps, "de hoogste geldt (maandpiek in hele kW)"),
    ].filter(Boolean); // no blank gap for a row that has nothing to show
    const right = [
      row("Batterijsturing", st ? (st.control_enabled ? "Actief" : "Uit (alleen loggen)") : "–", st ? tone(st.control_enabled) : ""),
      row(
        "PV-sturing negatieve prijzen",
        !st ? "–" : st.extra_pv_unreachable ? "Niet bereikbaar" : st.extra_pv_control_enabled ? "Actief" : "Uit",
        !st ? "" : st.extra_pv_unreachable ? "error" : tone(st.extra_pv_control_enabled)
      ),
      row("Handmatige override", st ? (st.manual_override ? actionLabel(st.manual_override) : "Geen") : "–", st && st.manual_override ? "warn" : ""),
      row("Ontladen naar net via schema", this._formatted("discharge_enabled"), "", "discharge_enabled"),
      sourcesRow("Zonnevoorspelling", st && st.solar_sources),
      sourcesRow("Prijsbron", st && st.price_sources),
      sourcesRow("Netmeting", meter && meter.meters, "huisverbruik, dag/nachttarief, regelen van netladen"),
    ];
    // Two cards: what the planning calculates now, and how it is set up.
    const card = (icon, title, list) =>
      `<section class="status-card">${this._header(icon, title)}<div class="card-body">${list.filter(Boolean).join("")}</div></section>`;
    return `<div class="status-cards">${card("mdi:calculator-variant-outline", "Berekening sturing", left)}${card(
      "mdi:tune-variant",
      "Status instellingen",
      right
    )}</div>`;
  }

  // Power (kW) for the charts. Primary source is the integration's own
  // 5-minute samples (today_power), which exist even when the raw power
  // sensors are excluded from the recorder; the minutes since the last
  // sample come from the live readings buffered while the panel is open.
  // Without samples it falls back to recorder history.
  _powerSeries(x0, x1) {
    const samples = (this._todayPower && this._todayPower.samples) || [];
    if (!samples.length) return this._powerSeriesFromHistory(x0, x1);

    const rows = samples.map((s) => ({
      t: s.t,
      pv: s.pv_roof + s.extra_pv,
      grid: s.grid,
      battery: s.battery,
      house: s.house,
    }));
    const last = rows[rows.length - 1].t;
    const livePv = this._series("pv_power");
    const liveExtra = this._series("extra_pv_power");
    const liveGrid = this._series("grid_power");
    const liveBattery = this._series("battery_power");
    const liveTimes = [...new Set([...livePv, ...liveGrid, ...liveBattery].map((p) => p[0]))]
      .filter((t) => t > last)
      .sort((a, b) => a - b);
    for (const t of liveTimes) {
      const p = stepAt(livePv, t);
      const g = stepAt(liveGrid, t);
      const b = stepAt(liveBattery, t);
      if (p === null || g === null || b === null) continue;
      const pvTotal = p + (stepAt(liveExtra, t) || 0);
      rows.push({ t, pv: pvTotal, grid: g, battery: b, house: Math.max(0, pvTotal + g + b) });
    }

    const out = { pv: [], house: [], battery: [], grid: [] };
    // Hours restored without samples carry no grid/battery (null): keep them
    // as gaps instead of letting null / 1000 turn into a 0 kW line.
    const kw = (w) => (w === null || w === undefined ? null : w / 1000);
    for (const r of rows) {
      if (r.t < x0 || r.t > x1) continue;
      out.pv.push([r.t, kw(r.pv)]);
      out.grid.push([r.t, kw(r.grid)]);
      // Shown as "+ = charging", the intuitive direction for a chart.
      out.battery.push([r.t, r.battery === null || r.battery === undefined ? null : -r.battery / 1000]);
      out.house.push([r.t, kw(r.house)]);
    }
    return out;
  }

  _powerSeriesFromHistory(x0, x1) {
    const pvKey = this._series("total_pv_power").length ? "total_pv_power" : "pv_power";
    const pv = this._series(pvKey);
    const grid = this._series("grid_power");
    const battery = this._series("battery_power");
    const step = Math.max(60 * 1000, (x1 - x0) / 360);
    const out = { pv: [], house: [], battery: [], grid: [] };
    for (let t = x0; t <= x1; t += step) {
      const p = stepAt(pv, t);
      const g = stepAt(grid, t);
      const b = stepAt(battery, t);
      out.pv.push([t, p === null ? null : p / 1000]);
      out.grid.push([t, g === null ? null : g / 1000]);
      out.battery.push([t, b === null ? null : -b / 1000]);
      out.house.push([t, p === null || g === null || b === null ? null : Math.max(0, p + g + b) / 1000]);
    }
    return out;
  }

  _renderPower() {
    const now = Date.now();
    const x0 = this._range ? now - this._range * 3600 * 1000 : startOfDay().getTime();
    const x1 = this._range ? now : startOfDay(1).getTime();
    const s = this._powerSeries(x0, Math.min(x1, now));
    const values = [...s.pv, ...s.house, ...s.battery, ...s.grid].map((p) => p[1]).filter((v) => v !== null);
    const header = this._header("mdi:flash", "Vermogen");
    const legend = this._legend([
      { label: "Zon", color: COLOR.solar },
      { label: "Huis", color: COLOR.house },
      { label: "Batterij (+ laden)", color: COLOR.battery },
      { label: "Net (+ afname)", color: COLOR.grid },
    ]);
    const unrecorded = [
      ["grid_power", "net"],
      ["battery_power", "batterij"],
    ]
      .filter(([key]) => !(this._todayPower && this._todayPower.samples.length) && this._noHistory(key))
      .map(([, name]) => name);
    const note = unrecorded.length
      ? `<p class="hint">Geen geschiedenis voor ${unrecorded.join(" en ")}: deze sensor wordt niet door de recorder opgeslagen (uitgesloten in configuration.yaml). De lijn vult zich zolang dit paneel open staat.</p>`
      : "";
    if (!values.length) {
      return `${header}<div class="card-body">${legend}<div class="empty">${this._history === null ? "Laden…" : "Geen geschiedenis beschikbaar."}</div>${this._rangeButtons()}</div>`;
    }
    const top = niceMax(Math.max(...values, 0.1));
    const bottom = Math.min(...values) < 0 ? -niceMax(-Math.min(...values)) : 0;
    const ticks = this._timeTicks(x0, x1);
    const chart = lineChart(
      {
        id: "power",
        w: 560,
        h: 230,
        x0,
        x1,
        left: { min: bottom, max: top, fmt: (v) => `${fmtNum(v, 1)} kW` },
        xTicks: ticks,
        series: [
          { name: "Zon", color: COLOR.solar, points: s.pv, area: true },
          { name: "Huis", color: COLOR.house, points: s.house },
          { name: "Batterij", color: COLOR.battery, points: s.battery },
          { name: "Net", color: COLOR.grid, points: s.grid },
        ],
        unit: "kW",
      },
      this._charts
    );
    return `${header}<div class="card-body">${legend}${chart}${note}${this._rangeButtons()}</div>`;
  }

  _renderSoc() {
    const soc = this._value("battery_soc");
    const points = this._socSeries();
    const header = this._header("mdi:chart-areaspline", "SOC · vandaag", `<span class="muted big">${soc === null ? "" : `${Math.round(soc)}%`}</span>`);
    // Same legend row as the Vermogen card next to it, so both plots line up.
    const legend = this._legend([{ label: "Laadtoestand batterij", color: COLOR.soc }]);
    if (!points.length) {
      return `${header}<div class="card-body">${legend}<div class="empty">${this._history === null ? "Laden…" : "Geen geschiedenis beschikbaar."}</div></div>`;
    }
    const x0 = startOfDay().getTime();
    const x1 = startOfDay(1).getTime();
    const chart = lineChart(
      {
        id: "soc",
        w: 560,
        h: 230,
        x0,
        x1,
        left: { min: 0, max: 100, fmt: (v) => `${Math.round(v)}%` },
        xTicks: this._timeTicks(x0, x1),
        series: [{ name: "SOC", color: COLOR.soc, points: [...points, [Date.now(), soc]], area: true, step: true }],
        now: Date.now(),
        unit: "%",
      },
      this._charts
    );
    return `${header}<div class="card-body">${legend}${chart}</div>`;
  }

  _renderDaily() {
    const plan = this._plan();
    const header = this._header("mdi:chart-timeline-variant", "Dagelijkse werking");
    if (!plan.length) {
      return `${header}<div class="card-body"><div class="empty">Nog geen planning beschikbaar (prijzen of voorspelling ontbreken nog).</div></div>`;
    }
    const day0 = startOfDay().getTime();
    const x0 = day0;
    const x1 = startOfDay(1).getTime();
    const hourMs = 3600 * 1000;
    const now = Date.now();

    const bands = plan.map((h) => ({
      x0: day0 + h.hour * hourMs,
      x1: day0 + (h.hour + 1) * hourMs,
      color: (ACTIONS[h.action] || { color: "transparent" }).color,
      opacity: h.action === "Charge-grid" || h.action === "Discharge" ? 0.3 : 0.12,
    }));
    const hourly = (field) => {
      const pts = plan.map((h) => [day0 + h.hour * hourMs, num(h[field]) === null ? null : num(h[field]) / 1000]);
      const last = plan[plan.length - 1];
      return { pts, end: day0 + (last.hour + 1) * hourMs };
    };
    const solarFc = hourly("solar_forecast_w");
    const loadFc = hourly("house_load_w");
    const actual = this._powerSeries(x0, Math.min(now, x1));
    // HA records a state only when it changes: an SOC that has stayed put
    // since its last change would otherwise end the line there. Carry the
    // current value through to now.
    const socPts = this._socSeries();
    const socNow = this._value("battery_soc");
    const socEnd = Math.min(now, x1);
    if (socNow !== null && (!socPts.length || socPts[socPts.length - 1][0] < socEnd)) {
      socPts.push([socEnd, socNow]);
    }

    const values = [
      ...solarFc.pts.map((p) => p[1]),
      ...loadFc.pts.map((p) => p[1]),
      ...actual.pv.map((p) => p[1]),
      ...actual.house.map((p) => p[1]),
    ].filter((v) => v !== null);
    const top = niceMax(Math.max(0.5, ...values));

    const chart = lineChart(
      {
        id: "daily",
        w: 1100,
        h: 250,
        x0,
        x1,
        left: { min: 0, max: top, fmt: (v) => `${fmtNum(v, 1)} kW` },
        right: { min: 0, max: 100, fmt: (v) => `${Math.round(v)}%` },
        // Every hour, in the middle of it -- lined up with the price bars below.
        xTicks: Array.from({ length: 24 }, (_, i) => ({ t: day0 + (i + 0.5) * hourMs, label: pad2(i) })),
        bands,
        now,
        series: [
          { name: "Zon (verwacht)", color: COLOR.forecast, points: solarFc.pts, step: true, stepEnd: solarFc.end, dashed: true },
          { name: "Verbruik (verwacht)", color: COLOR.house, points: loadFc.pts, step: true, stepEnd: loadFc.end, dashed: true },
          { name: "Zon", color: COLOR.solar, points: actual.pv, width: 2 },
          { name: "Verbruik", color: "#64748b", points: actual.house, width: 2 },
          { name: "SOC", color: COLOR.soc, points: socPts, axis: "right", step: true, width: 2 },
        ],
        unit: "kW",
        units: { SOC: "%" },
        plan,
      },
      this._charts
    );

    // Price strip on the same x axis, coloured by the planned action.
    const W = 1100;
    const H = 90;
    const pad = { l: 46, r: 40 };
    const plotW = W - pad.l - pad.r;
    const prices = plan.map((h) => num(h.price) ?? 0);
    const pMax = Math.max(0, ...prices);
    const pMin = Math.min(0, ...prices);
    const range = pMax - pMin || 1;
    const zeroY = 6 + (pMax / range) * 70;
    const bars = plan
      .map((h) => {
        const price = num(h.price) ?? 0;
        const x = pad.l + (h.hour / 24) * plotW;
        const height = (Math.abs(price) / range) * 70;
        const y = price >= 0 ? zeroY - height : zeroY;
        const info = ACTIONS[h.action] || { color: "#94a3b8" };
        const past = day0 + (h.hour + 1) * hourMs < now;
        return `<rect x="${x + 1.5}" y="${y}" width="${plotW / 24 - 3}" height="${Math.max(height, 1)}" rx="2" fill="${info.color}" opacity="${past ? 0.4 : 1}"/>`;
      })
      .join("");
    // Hover shows that hour's price and plan (see _hover's "strip" branch).
    this._charts["daily-strip"] = { kind: "strip", W, pad, plotW, plan };
    const strip = `
      <div class="chart-wrap">
        <svg viewBox="0 0 ${W} ${H}" class="chart strip" data-chart="daily-strip">
          <text x="${pad.l - 6}" y="12" class="axis" text-anchor="end">€ ${fmtNum(pMax, 2)}</text>
          ${pMin < 0 ? `<text x="${pad.l - 6}" y="${H - 8}" class="axis" text-anchor="end">€ ${fmtNum(pMin, 2)}</text>` : ""}
          <line x1="${pad.l}" x2="${W - pad.r}" y1="${zeroY}" y2="${zeroY}" class="zero"/>
          <rect class="cursor-band" x="0" y="0" width="${plotW / 24}" height="${H}" visibility="hidden"/>
          ${bars}
        </svg>
        <div class="tooltip" hidden></div>
      </div>`;

    const usedActions = Object.entries(ACTIONS).filter(([key]) => plan.some((h) => h.action === key));
    const legend = this._legend([
      ...usedActions.map(([, a]) => ({ label: a.label, color: a.color })),
      { label: "Zon (verwacht)", color: COLOR.forecast, line: true },
      { label: "Verbruik (verwacht)", color: COLOR.house, line: true },
      { label: "Zon", color: COLOR.solar, line: true },
      { label: "Verbruik", color: "#64748b", line: true },
      { label: "SOC", color: COLOR.soc, line: true },
    ]);
    return `${header}<div class="card-body"><div class="subtitle">Werkelijk en verwacht per uur · achtergrond = geplande actie · staven = marktprijs</div>${legend}${chart}${strip}</div>`;
  }

  _renderDevices() {
    if (!this._devices.length) {
      return `<section class="card"><div class="empty">Geen AlphaESS-apparaten gevonden.</div></section>`;
    }
    const cards = this._devices.map((device) => this._inverterCard(device));
    for (const device of this._devices) {
      const extra = this._extraPvCard(device);
      if (extra) cards.push(extra);
    }
    const chargers = (this._status && this._status.ev_chargers) || [];
    chargers.forEach((group, i) => cards.push(this._evChargerCard(group, i, chargers.length)));
    const consumers = (this._status && this._status.consumers) || [];
    consumers.forEach((consumer) => cards.push(this._consumerCard(consumer)));
    return cards.join("");
  }

  // One card per other consumer (a heat pump, a pool, ...), under the EV
  // chargers: its power now and its kWh today.
  _consumerCard(consumer) {
    const s = consumer.power && this._hass.states[consumer.power];
    let power = s ? num(s.state) : null;
    if (power !== null && s.attributes.unit_of_measurement === "kW") power *= 1000;
    const running = power !== null && power > 10;
    return `
      <section class="card device">
        <div class="device-head">
          <ha-icon icon="${esc(consumer.icon || "mdi:power-plug-outline")}"></ha-icon>
          <div class="device-name">${esc(consumer.name)}</div>
          <div class="spacer"></div>
          <span class="${running ? "accent" : "muted"}">${power === null ? "Niet beschikbaar" : running ? "Aan" : "Uit"}</span>
        </div>
        ${consumer.power ? this._powerGauge(consumer.power, power, consumer.max_power, running, "house", "Vermogen") : ""}
        ${this._phaseSection(consumer.phases, power, running)}
        ${
          consumer.energy
            ? `<div class="section-title">Energie vandaag</div>${this._energyRows([
                { label: "Verbruikt", value: this._evTodayKwh(consumer.energy), color: SCENE_COLOR.house, entity: consumer.energy },
              ])}`
            : ""
        }
        ${this._lifetimeSection(consumer.energy ? [consumer.energy] : [], "Verbruikt")}
      </section>`;
  }

  // One card per EV charger (consumers.py's ev_charger_groups: its sensors
  // grouped per HA device): power, kWh today and the current per phase.
  _evChargerCard(group, index, count) {
    let power = null;
    for (const id of group.power) {
      const s = this._hass.states[id];
      const v = s ? num(s.state) : null;
      if (v !== null) power = (power || 0) + (s.attributes.unit_of_measurement === "kW" ? v * 1000 : v);
    }
    const charging = power !== null && power > 50;
    const name = group.name || (count > 1 ? `EV-lader ${index + 1}` : "EV-lader");
    const energy = group.energy.map((id) => ({
      label: group.energy.length > 1 ? (this._hass.states[id] || {}).attributes?.friendly_name || id : "Geladen",
      value: this._evTodayKwh(id),
      color: SCENE_COLOR.ev,
      entity: id,
    }));
    // Phase label from the sensor's name ("... L2", "... fase 2"), else by
    // its place in the list.
    return `
      <section class="card device">
        <div class="device-head">
          <ha-icon icon="${esc(group.icon || "mdi:ev-station")}"></ha-icon>
          <div class="device-name">${esc(name)}</div>
          <div class="spacer"></div>
          <span class="${charging ? "accent" : "muted"}">${power === null ? "Niet beschikbaar" : charging ? "Laadt" : "Laadt niet"}</span>
        </div>
        ${group.power.length ? this._powerGauge(group.power[0], power, group.max_power ?? 11000, charging, "ev", "Laadvermogen") : ""}
        ${this._phaseSection(group.phases, power, charging)}
        ${energy.length ? `<div class="section-title">Energie vandaag</div>${this._energyRows(energy)}` : ""}
        ${this._lifetimeSection(group.energy, "Geladen")}
      </section>`;
  }

  // A device's power per phase (L1/L2/L3), one chip each. A device that is
  // off may give no value per phase (an Alfen does): that's no power, as
  // long as its total is known.
  _phaseSection(ids, power, active) {
    if (!ids || !ids.length) return "";
    const chips = ids
      .map((id, i) => {
        const s = this._hass.states[id];
        const label = s && s.attributes.friendly_name;
        let value = s ? num(s.state) : null;
        if (value !== null && s.attributes.unit_of_measurement === "kW") value *= 1000;
        if (value === null && power !== null && !active) value = 0;
        const name = (label && phaseOf(label)) || `L${i + 1}`;
        return `<span class="mppt ${value ? "active" : ""}" data-entity="${esc(id)}">${esc(name)} · ${fmtW(value)}</span>`;
      })
      .join("");
    return `<div class="section-title">Vermogen per fase</div><div class="mppt-row">${chips}</div>`;
  }

  // A device's power, with -- when its max power is set -- a gauge (% of
  // the max) and a bar beside it, like the PV installation's card.
  _powerGauge(entity, power, max, active, kind, label) {
    const value = `
          <div class="big ${active ? "accent" : "muted"}">${fmtW(power)}</div>
          <div class="muted">${label}</div>`;
    if (!max) return `<div class="device-main wide" data-entity="${esc(entity)}">${value}</div>`;
    const r = 52;
    const circ = 2 * Math.PI * r;
    const usage = power ? Math.min(100, (power / max) * 100) : 0;
    const filled = (usage / 100) * 0.8;
    return `
        <div class="device-top">
          <div class="ring small ${kind}" data-entity="${esc(entity)}">
            <svg viewBox="0 0 130 130">
              <circle cx="65" cy="65" r="${r}" class="ring-bg" stroke-dasharray="${circ * 0.8} ${circ}" transform="rotate(126 65 65)"/>
              <circle cx="65" cy="65" r="${r}" class="ring-fg" stroke-dasharray="${circ * filled} ${circ}" transform="rotate(126 65 65)"/>
            </svg>
            <div class="ring-text"><div class="ring-value">${power === null ? "–" : Math.round(usage)}<small>%</small></div></div>
            <div class="ring-scale"><span>0</span><span>${fmtNum(max / 1000, 1)} kW</span></div>
          </div>
          <div class="device-main" data-entity="${esc(entity)}">${value}
            <div class="io-bar ${kind}"><div style="width:${usage}%"></div></div>
            <div class="io-note left">van ${fmtNum(max / 1000, 1)} kW</div>
          </div>
        </div>`;
  }

  // The lifetime totals of a card's kWh counters, as on the AlphaESS card:
  // one row per counter, named `label` (or after the sensor when several).
  _lifetimeSection(ids, label) {
    if (!ids.length) return "";
    const rows = ids
      .map((id) => {
        const s = this._hass.states[id];
        const name = ids.length > 1 ? (s && s.attributes.friendly_name) || id : label;
        const value = s && this._hass.formatEntityState ? this._hass.formatEntityState(s) : s ? s.state : "–";
        return `<div class="kv" data-entity="${esc(id)}"><span>${esc(name)}</span><span>${esc(value)}</span></div>`;
      })
      .join("");
    return `
        <details>
          <summary><ha-icon icon="mdi:counter"></ha-icon>Totalen (levensduur)</summary>
          <div class="kv-grid">${rows}</div>
        </details>`;
  }

  _stateOf(entities, key) {
    const id = entities[key];
    return id ? this._hass.states[id] : undefined;
  }

  _valueOf(entities, key) {
    const s = this._stateOf(entities, key);
    return s ? num(s.state) : null;
  }

  _historyOf(entities, key) {
    return this._seriesById(entities[key]);
  }

  _energyRows(rows) {
    const max = Math.max(0.1, ...rows.map((r) => r.value || 0));
    return rows
      .map(
        (r) => `
        <div class="energy-row" ${r.entity ? `data-entity="${esc(r.entity)}"` : ""}>
          <div class="energy-top"><span>${esc(r.label)}</span><span class="energy-value">${fmtNum(r.value, 2)}<small> kWh</small></span></div>
          <div class="energy-bar"><div style="width:${((r.value || 0) / max) * 100}%;background:${r.color}"></div></div>
        </div>`
      )
      .join("");
  }

  _inverterCard(device) {
    const e = device.entities;
    const st = this._status || {};
    const soc = this._valueOf(e, "battery_soc");
    const battery = this._valueOf(e, "battery_power");
    const pv = this._valueOf(e, "pv_power");
    const grid = this._valueOf(e, "grid_power");
    const capacity = num(st.usable_battery_capacity);
    const nominal = num(st.inverter_nominal_power);
    const pvPeak = num(st.pv_power);
    const charging = battery !== null && battery < 0;
    const discharging = battery !== null && battery > 0;
    const stateLabel = charging ? "Laden" : discharging ? "Ontladen" : "Rust";
    const power = battery === null ? null : Math.abs(battery);
    const usage = nominal && power ? Math.min(100, (power / nominal) * 100) : 0;

    const r = 52;
    const circ = 2 * Math.PI * r;
    const filled = soc === null ? 0 : (Math.max(0, Math.min(100, soc)) / 100) * 0.8;

    // Roof PV today: the inverter's own PV counter (recorder statistics),
    // else the integration's hourly values.
    let pvToday = this._todayTotal("pv", e);
    if (pvToday === null && this._todayPower) pvToday = this._todayPower.solar_roof_wh / 1000;
    const today = this._energyRows([
      { label: "Geladen", value: this._todayTotal("charged", e), color: COLOR.charge, entity: e[COUNTERS.charged] },
      { label: "Ontladen", value: this._todayTotal("discharged", e), color: COLOR.discharge, entity: e[COUNTERS.discharged] },
      { label: "Zon (dak)", value: pvToday, color: COLOR.solar, entity: e.pv_power },
      { label: "Net ingevoerd", value: this._todayTotal("imported", e), color: COLOR.import, entity: e[COUNTERS.imported] },
      { label: "Net teruggeleverd", value: this._todayTotal("exported", e), color: COLOR.export, entity: e[COUNTERS.exported] },
    ]);

    const lifetime = LIFETIME.filter(([key]) => e[key])
      .map(([key, label]) => {
        const s = this._stateOf(e, key);
        return `<div class="kv" data-entity="${esc(e[key])}"><span>${label}</span><span>${esc(
          s && this._hass.formatEntityState ? this._hass.formatEntityState(s) : s ? s.state : "–"
        )}</span></div>`;
      })
      .join("");

    const modules = this._valueOf(e, "battery_module_count");
    const nominalKwh = this._valueOf(e, "battery_capacity");
    const info = [
      ["Fabrikant", device.manufacturer],
      ["Model", device.model],
      ["Serienummer", device.serialNumber],
      ["Firmware", device.swVersion],
      ["Hardware", device.hwVersion],
      ["Aantal batterijmodules", modules === null ? null : String(modules), "battery_module_count"],
      ["Nominale capaciteit", nominalKwh === null ? null : `${fmtNum(nominalKwh, 2)} kWh`, "battery_capacity"],
    ]
      .filter(([, v]) => v)
      .map(
        ([k, v, key]) =>
          `<div class="kv" ${key && e[key] ? `data-entity="${esc(e[key])}"` : ""}><span>${k}</span><span>${esc(v)}</span></div>`
      )
      .join("");

    return `
      <section class="card device">
        <div class="device-head">
          <ha-icon icon="mdi:home-battery-outline"></ha-icon>
          <div class="device-name">${esc(device.name)}</div>
          <div class="spacer"></div>
          <span class="${charging || discharging ? "accent" : "muted"}">${stateLabel}</span>
        </div>

        <div class="device-top">
          <div class="ring small" data-entity="${esc(e.battery_soc || "")}">
            <svg viewBox="0 0 130 130">
              <circle cx="65" cy="65" r="${r}" class="ring-bg" stroke-dasharray="${circ * 0.8} ${circ}" transform="rotate(126 65 65)"/>
              <circle cx="65" cy="65" r="${r}" class="ring-fg" stroke-dasharray="${circ * filled} ${circ}" transform="rotate(126 65 65)"/>
            </svg>
            <div class="ring-text"><div class="ring-value">${soc === null ? "–" : Math.round(soc)}<small>%</small></div></div>
          </div>
          <div class="device-main" data-entity="${esc(e.battery_power || "")}">
            <div class="big ${charging || discharging ? "accent" : "muted"}">${fmtW(power)}</div>
            <div class="muted">${charging ? "Laden" : discharging ? "Ontladen" : "Rust"}</div>
            <div class="io-bar"><div style="width:${usage}%"></div></div>
            <div class="io-note left">${nominal ? `van ${fmtNum(nominal / 1000, 1)} kW omvormervermogen` : ""}${
              capacity && soc !== null ? ` · ${fmtNum((soc / 100) * (capacity / 1000), 2)} / ${fmtNum(capacity / 1000, 2)} kWh` : ""
            }</div>
          </div>
        </div>

        ${this._mpptSection([e.pv1_power, e.pv2_power, e.pv3_power])}

        <div class="section-title">Energie vandaag</div>
        ${today}

        ${this._healthSection(e)}

        ${this._limitsSection(e)}

        <div class="section-title">Ingangen &amp; net</div>
        <div class="kv-grid">
          <div class="kv" data-entity="${esc(e.pv_power || "")}"><span>Zon (PV-ingang)</span><span>${fmtW(pv)}</span></div>
          <div class="kv"><span>PV-piekvermogen</span><span>${pvPeak ? `${fmtNum(pvPeak / 1000, 2)} kWp` : "–"}</span></div>
          <div class="kv" data-entity="${esc(e.grid_power || "")}"><span>Net</span><span>${
            grid === null ? "–" : `${fmtW(Math.abs(grid))} ${grid < 0 ? "terug" : "afname"}`
          }</span></div>
          <div class="kv" data-entity="${esc(e.dispatch_current_mode || "")}"><span>Dispatch</span><span>${esc(
            this._text("dispatch_current_mode") ?? "–"
          )}</span></div>
        </div>

        <details>
          <summary><ha-icon icon="mdi:counter"></ha-icon>Totalen (levensduur)</summary>
          <div class="kv-grid">${lifetime || '<div class="muted">–</div>'}</div>
        </details>
        <details>
          <summary><ha-icon icon="mdi:information-outline"></ha-icon>Apparaatinformatie</summary>
          <div class="kv-grid">${info || '<div class="muted">Geen apparaatinformatie.</div>'}</div>
        </details>
      </section>`;
  }

  // Power per PV input (MPPT), one chip per power sensor entity_id.
  // Power per MPPT (Maximum Power Point Tracker: an inverter input, one
  // line of panels -- a string -- each) -- or per phase, when the sensors
  // are named so ("... L2"): then labelled L1/L2/L3 instead of MPPT1/2/3.
  _mpptSection(ids) {
    const items = ids.filter(Boolean).map((id) => {
      const s = this._hass.states[id];
      const name = s && s.attributes.friendly_name;
      return { id, w: s ? num(s.state) : null, phase: name ? phaseOf(name) : null };
    });
    if (!items.length) return "";
    const phases = items.every((item) => item.phase);
    const chips = items
      .map(
        (item, i) =>
          `<span class="mppt ${item.w ? "active" : ""}" data-entity="${esc(item.id)}">${
            phases ? item.phase : `MPPT${i + 1}`
          } · ${fmtW(item.w)}</span>`
      )
      .join("");
    return `
      <div class="section-title">${phases ? "Zon (per fase)" : "Zon (MPPT)"}</div>
      <div class="mppt-row">${chips}</div>`;
  }

  // Battery health from the BMS registers (sensor.py's battery_* sensors).
  _healthSection(e) {
    if (!e.battery_soh && !e.battery_voltage) return "";
    const v = (key) => this._valueOf(e, key);
    const fmt = (key, digits, unit) => (v(key) === null ? "–" : `${fmtNum(v(key), digits)} ${unit}`);
    const tMin = v("battery_min_cell_temperature");
    const tMax = v("battery_max_cell_temperature");
    const temp =
      tMin === null || tMax === null
        ? "–"
        : tMin === tMax
          ? `${fmtNum(tMax, 1)} °C`
          : `${fmtNum(tMin, 1)} – ${fmtNum(tMax, 1)} °C`;
    const delta = v("battery_cell_voltage_delta");
    // Near full the spread is naturally larger while the BMS top-balances
    // (~70 mV at 99.6% here); only flag it well beyond that.
    const deltaClass = delta !== null && delta > 100 ? "warn" : "";
    const item = (label, value, key, cls = "") =>
      `<div class="kv" ${key && e[key] ? `data-entity="${esc(e[key])}"` : ""}><span>${label}</span><span class="${cls}">${esc(value)}</span></div>`;

    return `
      <div class="section-title">Gezondheid &amp; cellen</div>
      <div class="kv-grid">
        ${item("Temperatuur (cellen)", temp, "battery_max_cell_temperature")}
        ${item("Omvormer", fmt("inverter_temperature", 1, "°C"), "inverter_temperature")}
        ${item("Spanning", fmt("battery_voltage", 1, "V"), "battery_voltage")}
        ${item("Stroom", fmt("battery_current", 1, "A"), "battery_current")}
        ${item("Cel max", fmt("battery_max_cell_voltage", 3, "V"), "battery_max_cell_voltage")}
        ${item("Cel min", fmt("battery_min_cell_voltage", 3, "V"), "battery_min_cell_voltage")}
        ${item("Δ cel", delta === null ? "–" : `${Math.round(delta)} mV`, "battery_cell_voltage_delta", deltaClass)}
        ${item("Gezondheid (SOH)", fmt("battery_soh", 1, "%"), "battery_soh", "accent")}
        ${item("Cycli (geschat)", fmt("battery_cycles", 1, ""), "battery_cycles")}
        ${this._roundTripItem()}
      </div>`;
  }

  // The battery's round trip measured from its counters (the planner uses
  // it once enough went through), or how far the measurement is.
  _roundTripItem() {
    const rt = (this._status || {}).battery_round_trip;
    if (!rt) return "";
    let value;
    let cls = "";
    if (rt.value !== null && rt.value !== undefined) {
      value = `${fmtNum(rt.value * 100, 1)} % (${rt.days} dagen)`;
      cls = "accent";
    } else if (rt.lossless !== null && rt.lossless !== undefined) {
      value = `${fmtNum(rt.lossless * 100, 1)} % — tellers tonen geen verlies, standaardwaarden gebruikt`;
      cls = "muted";
    } else if (rt.implausible) {
      value = "meting onbetrouwbaar";
      cls = "warn";
    } else {
      value = `aan het meten: ${fmtNum(Math.min(rt.cycles, rt.cycles_needed), 1)} van ${rt.cycles_needed} batterijen`;
    }
    return `<div class="kv" title="Wat er uit de batterij kwam gedeeld door wat erin ging, volgens de tellers van de batterij, gecorrigeerd voor de laadstand. De planning rekent ermee zodra er ${rt.cycles_needed} volle batterijen doorheen gingen, tenzij de tellers geen verlies tonen (boven 98 %)."><span>Rendement batterij (gemeten)</span><span class="${cls}">${esc(value)}</span></div>${this._conversionItem()}`;
  }

  // The inverter's measured conversion between grid side and battery, per
  // direction, or how far the measurement is.
  _conversionItem() {
    const ie = (this._status || {}).inverter_efficiency;
    if (!ie) return "";
    const part = (eff, kwh) =>
      eff !== null && eff !== undefined
        ? `${fmtNum(eff * 100, 1)} %`
        : `meten ${fmtNum(Math.min(kwh, ie.needed_kwh), 0)}/${fmtNum(ie.needed_kwh, 0)} kWh`;
    const both = ie.charge != null && ie.discharge != null;
    const value = `laden ${part(ie.charge, ie.charged_kwh)} · ontladen ${part(ie.discharge, ie.discharged_kwh)}`;
    const total = both ? `<div class="kv"><span>Rendement net → batterij → net</span><span class="accent">${fmtNum(ie.charge * ie.discharge * 100, 1)} % (zonder batterijverlies)</span></div>` : "";
    return `<div class="kv" title="Gemeten uit het vermogen aan de netkant van de omvormer en dat van de batterij, alleen als de zonnepanelen niets leveren, over ${ie.days} dagen. De planning rekent ermee per richting zodra er ${fmtNum(ie.needed_kwh, 0)} kWh doorheen ging."><span>Rendement omvormer (gemeten)</span><span class="${both ? "accent" : "muted"}">${esc(value)}</span></div>${total}${this._conversionBands(ie)}`;
  }

  // The inverter's conversion per power band, each way: where the loss is.
  // A band in use by the planner once enough went through it.
  _conversionBands(ie) {
    if (!ie.bands || !ie.band_edges_kw) return "";
    const [low, high] = ie.band_edges_kw.map((kw) => fmtNum(kw, 0));
    const names = [`onder ${low} kW`, `${low}–${high} kW`, `vanaf ${high} kW`];
    const part = (eff, kwh) =>
      eff !== null && eff !== undefined ? `${fmtNum(eff * 100, 1)} %` : kwh > 0 ? `${fmtNum(kwh, 1)}/${fmtNum(ie.band_needed_kwh, 0)} kWh` : "–";
    const rows = ie.bands
      .map(
        (b, i) =>
          `<tr><td>${names[i]}</td><td>${part(b.charge, b.charged_kwh)}</td><td>${part(b.discharge, b.discharged_kwh)}</td></tr>`
      )
      .join("");
    return `<table class="eff-bands" title="Per vermogen aan de netkant. Een vak telt mee in de planning zodra er ${fmtNum(ie.band_needed_kwh, 0)} kWh doorheen ging; anders het gemiddelde over alle vermogens."><thead><tr><th>Vermogen</th><th>Laden</th><th>Ontladen</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  _extraPvCard(device) {
    const e = device.entities;
    const st = this._status || {};
    const power = this._valueOf(e, "extra_pv_power");
    if (!e.extra_pv_power || (!st.extra_pv_configured && power === null)) return "";
    const capacity = num(st.extra_pv_power_capacity);
    const usage = capacity && power ? Math.min(100, (power / capacity) * 100) : 0;
    const dayStart = startOfDay().getTime();
    // From the installations' production counters when all are known, else
    // the power summed over the day.
    const counters = this._pvEnergyIds().map((id) => this._dailyTotalsById(id)[dayStart] ?? null);
    const todayKwh =
      counters.length && counters.every((v) => v !== null)
        ? counters.reduce((sum, v) => sum + v, 0)
        : this._todayPower
          ? this._todayPower.extra_pv_wh / 1000
          : integrateWh(this._historyOf(e, "extra_pv_power"), dayStart, Date.now()) / 1000;
    const producing = power !== null && power > 15;
    // A gauge like the AlphaESS card's SOC ring: 0 to the peak power (kWp).
    const r = 52;
    const circ = 2 * Math.PI * r;
    const filled = (usage / 100) * 0.8;

    return `
      <section class="card device">
        <div class="device-head">
          <ha-icon icon="${esc(st.extra_pv_icon || "mdi:solar-panel")}"></ha-icon>
          <div class="device-name">${esc((st.extra_pv_names || []).join(" + ") || "PV-installatie")}</div>
          <div class="spacer"></div>
          <span class="${producing ? "accent" : "muted"}">${power === null ? "Niet beschikbaar" : producing ? "Produceert" : "Rust"}</span>
        </div>
        <div class="device-top">
          <div class="ring small solar" data-entity="${esc(e.extra_pv_power)}">
            <svg viewBox="0 0 130 130">
              <circle cx="65" cy="65" r="${r}" class="ring-bg" stroke-dasharray="${circ * 0.8} ${circ}" transform="rotate(126 65 65)"/>
              <circle cx="65" cy="65" r="${r}" class="ring-fg" stroke-dasharray="${circ * filled} ${circ}" transform="rotate(126 65 65)"/>
            </svg>
            <div class="ring-text"><div class="ring-value">${capacity && power !== null ? Math.round(usage) : "–"}<small>%</small></div></div>
            <div class="ring-scale"><span>0</span><span>${capacity ? `${fmtNum(capacity / 1000, 1)} kWp` : ""}</span></div>
          </div>
          <div class="device-main" data-entity="${esc(e.extra_pv_power)}">
            <div class="big ${producing ? "solar" : "muted"}">${fmtW(power)}</div>
            <div class="muted">Actueel vermogen</div>
            <div class="io-bar solar"><div style="width:${usage}%"></div></div>
            <div class="io-note left">${capacity ? `van ${fmtNum(capacity / 1000, 2)} kWp` : "Piekvermogen niet ingesteld"}</div>
          </div>
        </div>

        ${this._mpptSection(st.extra_pv_string_entities || [])}

        <div class="section-title">Energie vandaag</div>
        ${this._energyRows([{ label: "Opgewekt", value: this._history ? todayKwh : null, color: COLOR.solar, entity: this._pvEnergyIds()[0] || e.extra_pv_power }])}

        <div class="section-title">Sturing bij negatieve prijzen</div>
        <div class="kv-grid">
          <div class="kv"><span>Status</span><span class="${st.extra_pv_control_enabled ? "accent" : "muted"}">${
            st.extra_pv_control_enabled ? "Actief" : "Uit"
          }</span></div>
          ${this._extraPvSwitchRow(st)}
        </div>
        ${this._lifetimeSection(this._pvEnergyIds(), "Opgewekt")}
      </section>`;
  }

  // The switches that turn the installations off at negative prices, with
  // their state -- or, set up before the switches, the Modbus hub.
  _extraPvSwitchRow(st) {
    const switches = st.extra_pv_switches || [];
    if (switches.length) {
      return switches
        .map((id) => {
          const s = this._hass.states[id];
          const state = !s ? "Niet gevonden" : s.state === "on" ? "Aan" : s.state === "off" ? "Uit" : "Niet beschikbaar";
          return `<div class="kv" data-entity="${esc(id)}"><span>${esc(
            (s && s.attributes.friendly_name) || id
          )}</span><span class="${s && s.state === "on" ? "accent" : "muted"}">${state}</span></div>`;
        })
        .join("");
    }
    return `<div class="kv"><span>Schakelaar</span><span>${esc(
      st.extra_pv_modbus_hub ? `Modbus hub ${st.extra_pv_modbus_hub}` : "Niet ingesteld"
    )}</span></div>`;
  }

  // Control tab: settings grouped in columns, operated in place -- toggles
  // for switches/options, sliders for the number entities, override buttons.
  _renderControls() {
    const st = this._status;
    const toggle = (spec) => {
      let on = null;
      let attr = "";
      if (spec.option) {
        on = st ? Boolean(st[spec.option]) : null;
        attr = `data-option="${spec.option}"`;
      } else {
        const s = this._state(spec.entity);
        on = s ? s.state === "on" : null;
        attr = `data-switch="${esc(this._entities[spec.entity] || "")}"`;
      }
      if (on === null) return "";
      return `
        <div class="ctl">
          ${this._ctlLabel(spec)}
          <button class="switch ${on ? "on" : ""}" role="switch" aria-checked="${on}" ${attr} data-on="${on}" data-confirm="${esc(spec.confirm || "")}"><span></span></button>
        </div>`;
    };
    const slider = (spec) => this._slider(spec, this._entities);
    const column = (icon, title, body) =>
      `<section class="ctl-col">${this._header(icon, title)}${body}</section>`;

    const control = column(
      "mdi:robot-outline",
      "Sturing",
      [
        toggle({
          option: "control_enabled",
          icon: "mdi:power",
          label: "Batterijsturing",
          info: "Schrijft de beslissingen echt naar de omvormer. Uit = alleen berekenen en loggen.",
          confirm: "Batterijsturing inschakelen? De integratie gaat dan echte commando's naar de omvormer schrijven.",
        }),
        toggle({
          option: "extra_pv_control_enabled",
          icon: "mdi:solar-panel",
          label: "PV-sturing negatieve prijzen",
          info: "Schakelt de PV-installatie uit bij negatieve prijzen, zodra de batterij haar doel-SOC heeft bereikt.",
        }),
        this._providerHours(st),
        this._learningSwitches(st),
      ].join("") || '<div class="empty">Status laden…</div>'
    );

    // Everything here feeds the hourly planning: a change counts from the
    // next planning run, at the next full hour.
    const planning = column(
      "mdi:calendar-clock",
      "Planning",
      `<p class="hint">Wijzigingen hier gelden vanaf het volgende hele uur, als de planning opnieuw rekent. Max belasting net-laden geldt voor de sturing direct.</p>` +
      [
        toggle({
          option: "persist_daily_charge_limit",
          icon: "mdi:numeric-1-circle-outline",
          label: "Netladen/ontladen maximaal 1x per dag",
          info: "Aan: per dag hooguit 22 kWh laden (zon en net samen) en hooguit 22 kWh ontladen (huis en net samen). Uit: meer dan 22 kWh per dag mag. De 22 kWh is de bruikbare batterijcapaciteit uit de instellingen.",
        }),
        toggle({
          entity: "discharge_enabled",
          icon: "mdi:battery-arrow-down-outline",
          label: "Ontladen naar het net via schema toestaan",
          info: "Mag de planning één keer per dag op een duur uur extra ontladen (ook naar het net), als het schema de minimale dagelijkse winst haalt. Ook zon terugleveren terwijl de batterij nog ruimte heeft mag alleen als dit aan staat; anders gaat het zonne-overschot eerst de batterij in. Huisverbruik uit de batterij gaat altijd door.",
        }),
        slider({
          entity: "daily_min_profit",
          icon: "mdi:cash-check",
          label: "Minimale dagelijkse winst",
          info: "Minimale verwachte winst per dag (in cent) voordat een geoptimaliseerd schema wordt gebruikt.",
        }),
        slider({
          entity: "max_grid_load",
          icon: "mdi:transmission-tower-import",
          label: "Max belasting net-laden",
          info: "Maximaal vermogen waarmee vanaf het net wordt geladen (capaciteitstarief).",
        }),
      ].join("")
    );

    const active = st && st.manual_override;
    const overrides = column(
      "mdi:hand-back-right-outline",
      "Handmatig overschrijven",
      `<p class="hint">Blijft actief tot je het opheft. Wordt alleen echt naar de omvormer geschreven als batterijsturing aan staat.</p>
      <div class="actions">${OVERRIDES.map(
        (o) => `
          <button class="action ${active === serviceToAction(o.service) ? "active" : ""}" data-service="${o.service}" data-label="${esc(o.label)}">
            <ha-icon icon="${o.icon}"></ha-icon><span>${o.label}</span>
          </button>`
      ).join("")}</div>
      <button class="action clear" data-service="clear_manual_override" data-label="">
        <ha-icon icon="mdi:restore"></ha-icon><span>Opheffen — terug naar planning</span>
      </button>`
    );

    return `<div class="ctl-grid">${control}${planning}${overrides}</div>`;
  }

  // A slider for one of the integration's number entities (`spec.entity`,
  // plus `spec.also`: more entities set to the same value with it).
  _slider(spec, entities) {
    const id = entities[spec.entity];
    const s = id && this._hass.states[id];
    if (!s) return "";
    const ids = [id, ...(spec.also || []).map((key) => entities[key]).filter(Boolean)];
    const value = num(s.state);
    const { min = 0, max = 100, step = 1, unit_of_measurement: unit = "" } = s.attributes;
    const shown = value === null ? "–" : `${fmtNum(value, step < 1 ? 1 : 0)} ${unit}`;
    const pct = value === null ? 0 : ((value - min) / (max - min || 1)) * 100;
    return `
      <div class="ctl">
        ${this._ctlLabel(spec)}
        <div class="slider-row">
          <input type="range" min="${min}" max="${max}" step="${step}" value="${value ?? min}" data-number="${esc(ids.join(","))}" data-unit="${esc(unit)}" data-digits="${step < 1 ? 1 : 0}" style="--pct:${pct}%">
          <span class="slider-value">${esc(shown)}</span>
        </div>
      </div>`;
  }

  // The battery's SOC limits, in its card on the inverters tab.
  _limitsSection(e) {
    const rows = [
      this._slider(
        {
          entity: "max_soc_positive_price",
          also: ["max_soc_negative_price"],
          icon: "mdi:battery-arrow-up-outline",
          label: "Max SOC",
          info: "Tot hoeveel procent de batterij laadt, uit het net en met zon.",
        },
        e
      ),
      this._slider(
        {
          entity: "min_soc_discharge",
          icon: "mdi:battery-low",
          label: "Min SOC",
          info: "Tot hoeveel procent de batterij mag ontladen naar het net (ontladen via schema). Voor het huis ontlaadt ze tot de vaste ondergrens van de omvormer.",
        },
        e
      ),
    ].join("");
    return rows
      ? `<div class="section-title">Limieten</div><p class="hint">Geldt vanaf het volgende hele uur, als de planning opnieuw rekent.</p><div class="limits">${rows}</div>`
      : "";
  }

  // The hours the energy provider may override the schedule in: one button
  // per hour, on = allowed.
  _providerHours(st) {
    if (!st || !Array.isArray(st.allow_provider_control_hours)) return "";
    const allowed = new Set(st.allow_provider_control_hours);
    const hours = Array.from({ length: 24 }, (_, h) => {
      const on = allowed.has(h);
      return `<button class="hour ${on ? "on" : ""}" data-hour="${h}" aria-pressed="${on}">${pad2(h)}</button>`;
    }).join("");
    return `
      <div class="ctl">
        ${this._ctlLabel({
          icon: "mdi:clock-outline",
          label: "Uren waarin de leverancier het schema mag overschrijven",
          info: "In deze uren laat de sturing het staan als je energieleverancier de batterij zelf aanstuurt (bijvoorbeeld bij onbalans). Buiten deze uren zet de sturing het schema terug.",
        })}
        <div class="hour-grid">${hours}</div>
      </div>`;
  }

  // Per EV charger and consumer: kept out of the learned house load (on)
  // or counted in it (off), as set when adding it.
  _learningSwitches(st) {
    if (!st) return "";
    const items = [
      ...(st.ev_chargers || []).map((c) => ({ ...c, icon: c.icon || "mdi:ev-station" })),
      ...(st.consumers || []).map((c) => ({ ...c, icon: c.icon || "mdi:power-plug-outline" })),
    ].filter((item) => item.id);
    if (!items.length) return "";
    const rows = items
      .map((item) => {
        const on = Boolean(item.exclude_from_learning);
        return `
        <div class="ctl ctl-sub">
          <div class="ctl-label"><ha-icon icon="${esc(item.icon)}"></ha-icon><span>${esc(item.name)}</span></div>
          <button class="switch ${on ? "on" : ""}" role="switch" aria-checked="${on}" data-subentry="${esc(item.id)}" data-on="${on}"><span></span></button>
        </div>`;
      })
      .join("");
    return `
      <div class="ctl">
        ${this._ctlLabel({
          icon: "mdi:school-outline",
          label: "Buiten het geleerde verbruik houden",
          info: "Aan: het verbruik van deze lader of verbruiker telt niet mee in het geleerde huisverbruik waarmee de planning rekent (bv. een EV of zwembad dat niet elke dag even veel gebruikt). Uit: het telt wel mee. Geldt direct.",
        })}
      </div>${rows}`;
  }

  async _toggleHour(el) {
    const hour = Number(el.dataset.hour);
    const current = (this._status && this._status.allow_provider_control_hours) || [];
    const hours = current.includes(hour) ? current.filter((h) => h !== hour) : [...current, hour].sort((a, b) => a - b);
    try {
      await this._hass.callWS({ type: `${DOMAIN}/set_provider_hours`, hours });
      // Applies live (no reload): show it right away.
      if (this._status) this._status = { ...this._status, allow_provider_control_hours: hours };
      this._renderAll();
      this._loadStatus();
    } catch (err) {
      window.alert(`Mislukt: ${err.message || err}`);
    }
  }

  _ctlLabel(spec) {
    return `
      <div class="ctl-label">
        <ha-icon icon="${spec.icon}"></ha-icon>
        <span>${esc(spec.label)}</span>
        <span class="info" title="${esc(spec.info)}">ⓘ</span>
      </div>`;
  }

  async _toggle(el) {
    const on = el.dataset.on !== "true";
    if (on && el.dataset.confirm && !window.confirm(el.dataset.confirm)) return;
    try {
      if (el.dataset.slotToggle) {
        const slots = this._slots().map((s) => (s.id === el.dataset.slotToggle ? { ...s, enabled: on } : s));
        await this._saveSlots(slots);
      } else if (el.dataset.subentry) {
        await this._hass.callWS({ type: `${DOMAIN}/set_exclude_from_learning`, subentry_id: el.dataset.subentry, value: on });
        // Applies live (no reload): show it right away.
        if (this._status) {
          const set = (list) => (list || []).map((c) => (c.id === el.dataset.subentry ? { ...c, exclude_from_learning: on } : c));
          this._status = { ...this._status, ev_chargers: set(this._status.ev_chargers), consumers: set(this._status.consumers) };
        }
        this._renderAll();
        this._loadStatus();
      } else if (el.dataset.option) {
        await this._hass.callWS({ type: `${DOMAIN}/set_option`, key: el.dataset.option, value: on });
        // These options apply live (no reload): show the new state right away.
        if (this._status) this._status = { ...this._status, [el.dataset.option]: on };
        this._renderAll();
        this._loadStatus();
      } else {
        await this._hass.callService("switch", on ? "turn_on" : "turn_off", { entity_id: el.dataset.switch });
      }
    } catch (err) {
      window.alert(`Mislukt: ${err.message || err}`);
    }
  }

  async _setNumber(el) {
    this._dragging = false;
    try {
      const value = Number(el.value);
      for (const id of el.dataset.number.split(",")) {
        await this._hass.callService("number", "set_value", { entity_id: id, value });
      }
    } catch (err) {
      window.alert(`Mislukt: ${err.message || err}`);
    }
  }

  // ------------------------------------------------------------ time slots

  _slots() {
    return (this._status && this._status.time_slots) || [];
  }

  // The time slots card: the slots, each with its switch, and the form to
  // add or change one. Its own card, rebuilt only when a slot or the form
  // changes, so typing in the form isn't interrupted.
  _renderSlots() {
    const st = this._status;
    const header = this._header("mdi:clock-time-four-outline", "Tijdsloten");
    if (!st || !Array.isArray(st.time_slots)) return header;
    const slots = st.time_slots;
    const draft = this._slotDraft;
    const rows = slots
      .map((slot) => {
        const on = slot.enabled !== false;
        return `
        <div class="slot ${on ? "" : "off"}">
          <button class="switch ${on ? "on" : ""}" role="switch" aria-checked="${on}" data-slot-toggle="${esc(slot.id)}" data-on="${on}"><span></span></button>
          <div class="slot-text">
            <div class="slot-time">${pad2(slot.start)}:00–${pad2(slot.end % 24)}:00 <span class="muted">${esc(this._slotDays(slot.days))}</span></div>
            <div class="muted">${esc(this._slotSummary(slot))}</div>
          </div>
          <button class="icon-btn" data-slot="edit" data-id="${esc(slot.id)}" title="Wijzigen"><ha-icon icon="mdi:pencil-outline"></ha-icon></button>
          <button class="icon-btn" data-slot="delete" data-id="${esc(slot.id)}" title="Verwijderen"><ha-icon icon="mdi:delete-outline"></ha-icon></button>
        </div>`;
      })
      .join("");
    const add =
      !draft && slots.length < MAX_TIME_SLOTS
        ? `<button class="action slot-add" data-slot="new"><ha-icon icon="mdi:plus"></ha-icon><span>Tijdslot toevoegen</span></button>`
        : "";
    return `
      ${header}
      <p class="hint">Een vaste actie op vaste uren, bv. elke nacht van 02:00 tot 05:00 laden vanaf het net. De planning houdt die uren vast en plant de rest van de dag eromheen. Handmatig overschrijven gaat voor. Wordt alleen echt naar de omvormer geschreven als batterijsturing aan staat.</p>
      ${rows || (draft ? "" : '<div class="muted slot-none">Geen tijdsloten.</div>')}
      ${draft ? this._slotForm(draft) : add}`;
  }

  // The time slot covering this hour, as the backend picks it (the first
  // enabled one; past midnight its last hours fall on the next day).
  _activeSlot(slots) {
    const now = new Date();
    const hour = now.getHours();
    const weekday = (now.getDay() + 6) % 7; // Monday = 0, as in Python
    return (slots || []).find((s) => {
      if (s.enabled === false) return false;
      if (s.start < s.end) return s.days.includes(weekday) && hour >= s.start && hour < s.end;
      return (s.days.includes(weekday) && hour >= s.start) || (s.days.includes((weekday + 6) % 7) && hour < s.end);
    });
  }

  // Overview status row: the time slot in force now (none while a manual
  // override goes before it).
  _activeSlotRow(st, row) {
    if (!st || !Array.isArray(st.time_slots) || !st.time_slots.length) return "";
    const slot = this._activeSlot(st.time_slots);
    if (!slot) return row("Tijdslot", "Geen", "muted");
    const text = `${this._slotSummary(slot)} (${pad2(slot.start)}:00–${pad2(slot.end % 24)}:00)`;
    return row("Tijdslot", st.manual_override ? `${text} — override gaat voor` : text, st.manual_override ? "muted" : "warn");
  }

  _slotDays(days) {
    const sorted = [...days].sort((a, b) => a - b);
    if (sorted.length === 7) return "elke dag";
    if (sorted.join() === "0,1,2,3,4") return "werkdagen";
    if (sorted.join() === "5,6") return "weekend";
    return sorted.map((d) => SLOT_DAYS[d]).join(" ");
  }

  _slotSummary(slot) {
    const action = SLOT_ACTIONS.find((a) => a.key === slot.action) || { label: slot.action };
    const parts = [action.label];
    if (action.soc && slot.soc !== null && slot.soc !== undefined) parts.push(`tot ${slot.soc}%`);
    if (action.power && slot.power) parts.push(`${slot.power} W`);
    return parts.join(" · ");
  }

  _slotForm(draft) {
    const action = SLOT_ACTIONS.find((a) => a.key === draft.action) || SLOT_ACTIONS[0];
    const hours = (from, to, value) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i)
        .map((h) => `<option value="${h}" ${h === value ? "selected" : ""}>${pad2(h % 24)}:00</option>`)
        .join("");
    const days = SLOT_DAYS.map(
      (d, i) => `<button class="hour ${draft.days.includes(i) ? "on" : ""}" data-slot="day" data-day="${i}" aria-pressed="${draft.days.includes(i)}">${d}</button>`
    ).join("");
    const actions = SLOT_ACTIONS.map(
      (a) => `<option value="${a.key}" ${a.key === draft.action ? "selected" : ""}>${a.label}</option>`
    ).join("");
    const value = (v) => (v === null || v === undefined ? "" : v);
    return `
      <div class="slot-form">
        <label>Van<select data-slot-field="start">${hours(0, 23, draft.start)}</select></label>
        <label>Tot<select data-slot-field="end">${hours(1, 24, draft.end)}</select></label>
        <label class="wide">Actie<select data-slot-field="action">${actions}</select></label>
        ${
          action.soc
            ? `<label>${action.soc} (%)<input type="number" min="0" max="100" step="1" placeholder="zoals gepland" data-slot-field="soc" value="${value(draft.soc)}"></label>`
            : ""
        }
        ${
          action.power
            ? `<label>Vermogen (W)<input type="number" min="100" step="50" placeholder="zoals gepland" data-slot-field="power" value="${value(draft.power)}"></label>`
            : ""
        }
        <div class="wide"><div class="slot-label">Dagen</div><div class="day-grid">${days}</div></div>
        <div class="wide slot-buttons">
          <button class="action" data-slot="cancel"><span>Annuleren</span></button>
          <button class="action active" data-slot="save"><ha-icon icon="mdi:check"></ha-icon><span>Opslaan</span></button>
        </div>
      </div>
      <p class="hint">Een slot dat eindigt vóór het begint, loopt over middernacht door. Leeg SOC of vermogen: zoals de planning het zou doen (vermogen binnen de max belasting net-laden).</p>`;
  }

  _slotClick(el) {
    const kind = el.dataset.slot;
    if (kind === "new") {
      this._slotDraft = { id: null, start: 2, end: 5, days: [0, 1, 2, 3, 4, 5, 6], action: "charge_grid", soc: null, power: null, enabled: true };
    } else if (kind === "edit") {
      const slot = this._slots().find((s) => s.id === el.dataset.id);
      if (slot) this._slotDraft = { ...slot, days: [...slot.days] };
    } else if (kind === "cancel") {
      this._slotDraft = null;
    } else if (kind === "day" && this._slotDraft) {
      const day = Number(el.dataset.day);
      const days = this._slotDraft.days;
      this._slotDraft.days = days.includes(day) ? days.filter((d) => d !== day) : [...days, day].sort((a, b) => a - b);
    } else if (kind === "delete") {
      const slot = this._slots().find((s) => s.id === el.dataset.id);
      if (!slot || !window.confirm(`Tijdslot ${pad2(slot.start)}:00–${pad2(slot.end % 24)}:00 verwijderen?`)) return;
      this._saveSlots(this._slots().filter((s) => s.id !== slot.id));
      return;
    } else if (kind === "save") {
      this._saveDraft();
      return;
    }
    this._renderAll();
  }

  _slotField(el) {
    if (!this._slotDraft) return;
    const field = el.dataset.slotField;
    let value = el.value;
    if (field === "action") value = String(value);
    else if (value === "") value = null;
    else value = Number(value);
    this._slotDraft = { ...this._slotDraft, [field]: value };
    this._renderAll();
  }

  async _saveDraft() {
    const draft = this._slotDraft;
    if (!draft.days.length) {
      window.alert("Kies minstens één dag.");
      return;
    }
    if (draft.start === draft.end % 24) {
      window.alert("Begin en einde mogen niet hetzelfde uur zijn.");
      return;
    }
    const action = SLOT_ACTIONS.find((a) => a.key === draft.action);
    const slot = {
      id: draft.id || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      start: draft.start,
      end: draft.end,
      days: draft.days,
      action: draft.action,
      soc: action.soc && draft.soc !== null ? Math.round(Math.min(100, Math.max(0, draft.soc))) : null,
      power: action.power && draft.power !== null ? Math.max(100, Math.round(draft.power / 50) * 50) : null,
      enabled: draft.enabled !== false,
    };
    const slots = this._slots();
    const next = draft.id ? slots.map((s) => (s.id === draft.id ? slot : s)) : [...slots, slot];
    if (await this._saveSlots(next)) this._slotDraft = null;
    this._renderAll();
  }

  async _saveSlots(slots) {
    try {
      const result = await this._hass.callWS({ type: `${DOMAIN}/set_time_slots`, slots });
      // Applies live (no reload): show it right away.
      if (this._status) this._status = { ...this._status, time_slots: result.slots };
      this._renderAll();
      this._loadStatus();
      return true;
    } catch (err) {
      window.alert(`Mislukt: ${err.message || err}`);
      return false;
    }
  }

  // Ticks on round local times (counted from local midnight, not from the
  // epoch -- that put a whole day's 6-hour ticks on 02/08/14/20 h here).
  _timeTicks(x0, x1) {
    const span = x1 - x0;
    const hour = 3600 * 1000;
    let step = 2 * hour;
    if (span <= 2 * hour) step = 15 * 60 * 1000;
    else if (span <= 7 * hour) step = hour;
    const base = startOfDayOf(x0);
    const ticks = [];
    for (let t = base + Math.ceil((x0 - base) / step) * step; t <= x1; t += step) {
      ticks.push({ t, label: step >= hour ? pad2(new Date(t).getHours()) : fmtTime(t) });
    }
    return ticks;
  }

  // ------------------------------------------------------------ history tab

  // The period shown: start/end dates (inclusive) and how rows are grouped.
  _historyRange() {
    const a = new Date(this._histAnchor);
    a.setHours(0, 0, 0, 0);
    if (this._histPeriod === "day") return { start: a, end: a, group: "hour" };
    if (this._histPeriod === "week") {
      const start = new Date(a);
      start.setDate(a.getDate() - ((a.getDay() + 6) % 7)); // Monday
      const end = new Date(start);
      end.setDate(start.getDate() + 6);
      return { start, end, group: "day" };
    }
    if (this._histPeriod === "month") {
      return { start: new Date(a.getFullYear(), a.getMonth(), 1), end: new Date(a.getFullYear(), a.getMonth() + 1, 0), group: "day" };
    }
    return { start: new Date(a.getFullYear(), 0, 1), end: new Date(a.getFullYear(), 11, 31), group: "month" };
  }

  _historyLabel() {
    const { start, end } = this._historyRange();
    const d = (x, opts) => x.toLocaleDateString("nl-NL", opts);
    if (this._histPeriod === "day") return d(start, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    if (this._histPeriod === "week") return `${d(start, { day: "numeric", month: "short" })} – ${d(end, { day: "numeric", month: "short", year: "numeric" })}`;
    if (this._histPeriod === "month") return d(start, { month: "long", year: "numeric" });
    return String(start.getFullYear());
  }

  async _loadHistoryPeriod() {
    const { start, end, group } = this._historyRange();
    const iso = (x) => `${x.getFullYear()}-${pad2(x.getMonth() + 1)}-${pad2(x.getDate())}`;
    const request = `${iso(start)}|${iso(end)}|${group}`;
    this._histRequest = request;
    this._histLoading = true;
    this._renderAll();
    try {
      const data = await this._hass.callWS({ type: `${DOMAIN}/history`, start: iso(start), end: iso(end), group });
      const soc = group === "hour" ? await this._daySoc(start) : null;
      if (this._histRequest !== request) return; // a newer request superseded this one
      this._histData = data;
      this._histSoc = soc;
      this._histError = null;
    } catch (err) {
      this._histData = null;
      this._histError = err.message || String(err);
    }
    this._histLoading = false;
    this._renderAll();
  }

  // A day's SOC: the recorder's states, or -- once those are purged (after
  // ~10 days) -- its hourly mean statistics. Carried on to the day's end,
  // or to now for today, since a state is only recorded when it changes.
  async _daySoc(day) {
    const id = this._entities.battery_soc;
    if (!id) return [];
    const from = new Date(day);
    const to = new Date(day);
    to.setDate(to.getDate() + 1);
    const end = Math.min(to.getTime(), Date.now());
    let points = [];
    try {
      const raw = await this._hass.callWS({
        type: "history/history_during_period",
        start_time: from.toISOString(),
        end_time: new Date(end).toISOString(),
        entity_ids: [id],
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
      });
      points = ((raw || {})[id] || [])
        .map((e) => [Math.max(((e.lu ?? e.lc) || 0) * 1000, from.getTime()), num(e.s)])
        .filter((p) => p[1] !== null);
    } catch (err) {
      points = [];
    }
    if (!points.length) {
      try {
        const stats = await this._hass.callWS({
          type: "recorder/statistics_during_period",
          start_time: from.toISOString(),
          end_time: new Date(end).toISOString(),
          statistic_ids: [id],
          period: "hour",
          types: ["mean"],
        });
        points = ((stats || {})[id] || [])
          .map((r) => [typeof r.start === "number" ? r.start : Date.parse(r.start), num(r.mean)])
          .filter((p) => p[1] !== null);
      } catch (err) {
        points = [];
      }
    }
    if (points.length && points[points.length - 1][0] < end) points.push([end, points[points.length - 1][1]]);
    return points;
  }

  _historyStep(step) {
    const a = new Date(this._histAnchor);
    if (this._histPeriod === "day") a.setDate(a.getDate() + step);
    else if (this._histPeriod === "week") a.setDate(a.getDate() + 7 * step);
    else if (this._histPeriod === "month") a.setMonth(a.getMonth() + step, 1);
    else a.setFullYear(a.getFullYear() + step, 0, 1);
    this._histAnchor = a.getTime();
    this._loadHistoryPeriod();
  }

  _historyRowLabel(key, group) {
    if (group === "hour") {
      const h = Number(key);
      return `${pad2(h)}:00 – ${pad2((h + 1) % 24)}:00`;
    }
    if (group === "day") {
      const [y, m, d] = key.split("-").map(Number);
      return new Date(y, m - 1, d).toLocaleDateString("nl-NL", { weekday: "short", day: "numeric", month: "short" });
    }
    const [y, m] = key.split("-").map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString("nl-NL", { month: "long" });
  }

  _renderHistory() {
    const periods = [
      ["day", "Dag"],
      ["week", "Week"],
      ["month", "Maand"],
      ["year", "Jaar"],
    ];
    const controls = `
      <div class="hist-controls">
        <div class="seg">${periods
          .map(([k, l]) => `<button class="range ${this._histPeriod === k ? "active" : ""}" data-hist-period="${k}">${l}</button>`)
          .join("")}</div>
        <div class="hist-nav">
          <button class="range" data-hist-step="-1" title="Vorige">‹</button>
          <span class="hist-label">${esc(this._historyLabel())}</span>
          <button class="range" data-hist-step="1" title="Volgende">›</button>
          <button class="range" data-hist-today="1">Vandaag</button>
        </div>
      </div>`;
    const header = this._header("mdi:history", "Historie");

    if (this._histError) {
      return `${header}${controls}<div class="empty">Kon de historie niet laden: ${esc(this._histError)}</div>`;
    }
    const data = this._histData;
    if (!data) {
      return `${header}${controls}<div class="empty">${this._histLoading ? "Laden…" : ""}</div>`;
    }
    const t = data.totals;
    if (!t.hours) {
      return `${header}${controls}<div class="empty">Geen opgeslagen gegevens voor deze periode.</div>`;
    }

    const kwh = (wh) => fmtNum(wh / 1000, 2);
    const eur = (v) => `€ ${fmtNum(v, 2)}`;
    const tile = (label, value, unit, color, sub = "") => `
      <div class="hist-tile">
        <div class="hist-tile-label"><span class="swatch" style="background:${color}"></span>${label}</div>
        <div class="hist-tile-value">${value}<small> ${unit}</small></div>
        ${sub ? `<div class="hist-tile-sub">${sub}</div>` : ""}
      </div>`;
    const savings = t.savings_solar_eur + t.savings_battery_eur;
    const selfUse = t.solar_wh > 0 ? Math.max(0, Math.min(100, ((t.solar_wh - t.export_wh) / t.solar_wh) * 100)) : null;
    const tiles = `
      <div class="hist-tiles">
        ${tile("Zon dak", kwh(t.solar_wh_roof), "kWh", COLOR.solar)}
        ${tile("Zon extra", kwh(t.solar_wh_extra), "kWh", COLOR.forecast)}
        ${tile("Zon totaal", kwh(t.solar_wh), "kWh", COLOR.solar, selfUse === null ? "" : `${Math.round(selfUse)}% zelf verbruikt`)}
        ${tile("Huisverbruik", kwh(t.house_wh), "kWh", COLOR.house)}
        ${tile("Net afname", kwh(t.import_wh), "kWh", COLOR.import)}
        ${tile("Teruglevering", kwh(t.export_wh), "kWh", COLOR.export)}
        ${tile("Batterij geladen", kwh(t.battery_charge_wh), "kWh", COLOR.charge)}
        ${tile("Batterij ontladen", kwh(t.battery_discharge_wh), "kWh", COLOR.discharge)}
        ${tile("Besparing zon", eur(t.savings_solar_eur), "", COLOR.solar)}
        ${tile("Besparing batterij", eur(t.savings_battery_eur), "", COLOR.charge)}
        ${tile("Besparing totaal", eur(savings), "", "var(--accent)")}
      </div>`;

    const group = data.group;
    const chart = barChart(
      {
        id: "hist",
        w: 1100,
        h: 220,
        groups: data.rows.map((r) => ({
          label: group === "hour" ? r.key : this._historyRowLabel(r.key, group).split(" ")[group === "day" ? 1 : 0],
          title: this._historyRowLabel(r.key, group),
          values: [r.solar_wh_roof / 1000, r.solar_wh_extra / 1000, r.house_wh / 1000],
        })),
        series: [
          { name: "Zon dak", color: COLOR.solar },
          { name: "Zon extra", color: COLOR.forecast },
          { name: "Huis", color: COLOR.house },
        ],
        sums: [{ name: "Zon totaal", of: [0, 1], color: COLOR.solar }],
        fmt: (v) => fmtNum(v, v < 10 ? 1 : 0),
      },
      this._charts
    );

    // Week/month rows open that day; year rows open that month.
    const drill = group === "day" ? "day" : group === "month" ? "month" : null;
    const rows = data.rows
      .map((r) => {
        const empty = !r.hours;
        const cell = (wh) => (empty ? "–" : kwh(wh));
        const target = drill ? `data-hist-goto="${r.key}" data-hist-goto-period="${drill}"` : "";
        return `
          <tr class="${empty ? "empty-row" : ""} ${drill ? "clickable" : ""}" ${target}>
            <td>${esc(this._historyRowLabel(r.key, group))}</td>
            <td>${cell(r.solar_wh_roof)}</td>
            <td>${cell(r.solar_wh_extra)}</td>
            <td>${cell(r.solar_wh)}</td>
            <td>${cell(r.house_wh)}</td>
            <td>${cell(r.import_wh)}</td>
            <td>${cell(r.export_wh)}</td>
            <td>${cell(r.battery_charge_wh)}</td>
            <td>${cell(r.battery_discharge_wh)}</td>
            <td>${empty ? "–" : eur(r.savings_solar_eur + r.savings_battery_eur)}</td>
          </tr>`;
      })
      .join("");
    const firstCol = group === "hour" ? "Tijd" : group === "day" ? "Dag" : "Maand";
    const table = `
      <div class="table-scroll">
        <table class="hist-table">
          <thead><tr>
            <th>${firstCol}</th><th>Zon dak</th><th>Zon extra</th><th>Zon totaal</th><th>Huis</th>
            <th>Net af</th><th>Terug</th><th>Bat. geladen</th><th>Bat. ontladen</th><th>Besparing</th>
          </tr></thead>
          <tbody>${rows}</tbody>
          <tfoot><tr>
            <td>Totaal</td><td>${kwh(t.solar_wh_roof)}</td><td>${kwh(t.solar_wh_extra)}</td><td>${kwh(t.solar_wh)}</td>
            <td>${kwh(t.house_wh)}</td><td>${kwh(t.import_wh)}</td><td>${kwh(t.export_wh)}</td>
            <td>${kwh(t.battery_charge_wh)}</td><td>${kwh(t.battery_discharge_wh)}</td><td>${eur(savings)}</td>
          </tr></tfoot>
        </table>
      </div>
      <div class="unit-note">Energie in kWh · besparing t.o.v. geen zon en geen batterij${drill ? " · klik een regel voor details" : ""}</div>`;

    const per = group === "hour" ? "per uur" : group === "day" ? "per dag" : "per maand";
    const chartPart = `<div class="section-title">Zon en huisverbruik ${per}</div>${chart}`;
    const tablePart = `<div class="section-title">Energie en besparing ${per}</div>${table}`;
    if (group === "hour") {
      return `${header}${controls}${tiles}${this._historyDayChart(data)}${this._decisionLog(data)}${chartPart}${tablePart}`;
    }
    return `${header}${controls}${tiles}${chartPart}${tablePart}`;
  }

  // One past day as it went: the hours coloured by the action each one
  // actually ran with, and the measured solar, house load and SOC as solid
  // lines (no forecasts). 5-minute samples for recent days, hourly
  // averages for older ones.
  _historyDayChart(data) {
    const { start } = this._historyRange();
    const day0 = start.getTime();
    const hourMs = 3600 * 1000;
    const x1 = day0 + 24 * hourMs;
    const decisions = (data.decisions || []).filter((d) => d.action);
    const bands = decisions.map((d) => ({
      x0: day0 + d.hour * hourMs,
      x1: day0 + (d.hour + 1) * hourMs,
      color: (ACTIONS[d.action] || { color: "transparent" }).color,
      opacity: d.action === "Charge-grid" || d.action === "Discharge" ? 0.3 : 0.12,
    }));

    let solar;
    let house;
    let step = false;
    if ((data.samples || []).length) {
      solar = data.samples.map((s) => [s.t, ((s.pv_roof || 0) + (s.extra_pv || 0)) / 1000]);
      house = data.samples.map((s) => [s.t, (s.house || 0) / 1000]);
    } else {
      // Wh per hour == average W over that hour.
      const hours = data.rows.filter((r) => r.hours);
      solar = hours.map((r) => [day0 + Number(r.key) * hourMs, r.solar_wh / 1000]);
      house = hours.map((r) => [day0 + Number(r.key) * hourMs, r.house_wh / 1000]);
      step = true;
    }
    const lastHour = data.rows.filter((r) => r.hours).map((r) => Number(r.key)).pop();
    const stepEnd = lastHour === undefined ? x1 : day0 + (lastHour + 1) * hourMs;
    const soc = this._histSoc || [];
    // The forecast from the day's first planning run (dashed), Wh per hour
    // == average W -- next to what really happened.
    const forecast = data.forecast || [];
    const fcEnd = forecast.length ? day0 + (forecast[forecast.length - 1].hour + 1) * hourMs : x1;
    const solarFc = forecast.map((f) => [day0 + f.hour * hourMs, (f.solar || 0) / 1000]);
    const loadFc = forecast.map((f) => [day0 + f.hour * hourMs, (f.house_load || 0) / 1000]);
    const top = niceMax(
      Math.max(0.5, ...solar.map((p) => p[1]), ...house.map((p) => p[1]), ...solarFc.map((p) => p[1]), ...loadFc.map((p) => p[1]))
    );

    const chart = lineChart(
      {
        id: "hist-day",
        w: 1100,
        h: 250,
        x0: day0,
        x1,
        left: { min: 0, max: top, fmt: (v) => `${fmtNum(v, 1)} kW` },
        right: { min: 0, max: 100, fmt: (v) => `${Math.round(v)}%` },
        // Every hour, in the middle of it -- like the hourly bars below.
        xTicks: Array.from({ length: 24 }, (_, i) => ({ t: day0 + (i + 0.5) * hourMs, label: pad2(i) })),
        bands,
        series: [
          { name: "Zon (verwacht)", color: COLOR.forecast, points: solarFc, step: true, stepEnd: fcEnd, dashed: true },
          { name: "Verbruik (verwacht)", color: COLOR.house, points: loadFc, step: true, stepEnd: fcEnd, dashed: true },
          { name: "Zon", color: COLOR.solar, points: solar, width: 2, step, stepEnd },
          { name: "Verbruik", color: "#64748b", points: house, width: 2, step, stepEnd },
          { name: "SOC", color: COLOR.soc, points: soc, axis: "right", step: true, width: 2 },
        ],
        unit: "kW",
        units: { SOC: "%" },
        plan: decisions.map((d) => ({ hour: d.hour, action: d.action, price: d.price })),
      },
      this._charts
    );
    const legend = this._legend([
      ...Object.entries(ACTIONS).map(([, a]) => ({ color: a.color, label: a.label })),
      ...(forecast.length
        ? [
            { color: COLOR.forecast, label: "Zon (verwacht begin van de dag)", line: true },
            { color: COLOR.house, label: "Verbruik (verwacht begin van de dag)", line: true },
          ]
        : []),
      { color: COLOR.solar, label: "Zon", line: true },
      { color: "#64748b", label: "Verbruik", line: true },
      { color: COLOR.soc, label: "SOC", line: true },
    ]);
    const note = (data.samples || []).length
      ? ""
      : '<div class="unit-note">Uurgemiddelden (5-minutenwaarden worden 3 dagen bewaard)</div>';
    return `<div class="section-title">Dagelijkse werking</div>${legend}${chart}${note}`;
  }

  // Per hour: the action, why the planner chose it, and what went to the
  // inverter (or would have, with battery control off).
  _decisionLog(data) {
    const decisions = data.decisions || [];
    if (!decisions.length) {
      return `<div class="section-title">Beslissingen per uur</div><div class="empty">Geen beslissingen opgeslagen voor deze dag.</div>`;
    }
    const eur = (v) => `€ ${fmtNum(v, 2)}`;
    const why = (d) => {
      const extra = d.opt_extra === null || d.opt_extra === undefined ? null : d.opt_extra;
      const min = d.min_profit === null || d.min_profit === undefined ? null : d.min_profit;
      const known = extra !== null && min !== null;
      switch (d.selection) {
        case "optimum":
          if (!known) return "Geoptimaliseerd";
          return `Geoptimaliseerd: +${eur(extra)} ≥ ${eur(min)}`;
        case "below_minimum":
          if (!known) return "Basisschema: onder de minimale winst";
          return `Basisschema: +${eur(extra)} < ${eur(min)}`;
        case "budget_used":
          return "Basisschema: laden én ontladen vandaag al gedaan";
        case "no_option":
          return "Basisschema: geen actie levert meer op";
        case "no_baseline":
          return "Geen geldig schema: laden met zon";
        case "optimum_failed":
          return "Basisschema: optimum niet te berekenen";
        default:
          return "–";
      }
    };
    const inverter = (d) => {
      if (!d.mode) return "–";
      const modes = d.mode
        .split(" → ")
        .map((m) => DISPATCH_LABELS[m] || m)
        .join(" → ");
      const soc = d.mode.includes("State of Charge control");
      const power = soc && d.power !== null ? ` · ${fmtNum(d.power / 1000, 1)}${d.power_max !== d.power ? `–${fmtNum(d.power_max / 1000, 1)}` : ""} kW` : "";
      const flags = [d.manual ? "handmatig" : "", d.written ? "" : "alleen berekend"].filter(Boolean);
      return `${esc(modes)}${power}${flags.length ? ` <span class="muted">(${flags.join(", ")})</span>` : ""}`;
    };
    // What the sun claimed the rest of that day: the room a grid charge had
    // to leave free, the surplus still expected, and whether feeding solar
    // in was allowed (otherwise it goes into the battery first).
    const sun = (d) => {
      if (d.solar_after === null || d.solar_after === undefined) return "–";
      const kwh = (v) => fmtNum((v || 0) / 1000, 1);
      const parts = [`${kwh(d.solar_room)} kWh vrij`, `${kwh(d.solar_after)} kWh overschot verwacht tot 24:00`];
      if (d.feed_in_allowed === 0) parts.push("niet terugleveren");
      return parts.join(" · ");
    };
    // When the battery would be empty serving only the house, as computed
    // when the hour was planned (hours from the start of that hour).
    const empty = (d) => {
      // Rows from before this was logged have no solar figures either.
      if (d.empty_after === undefined || d.solar_after === null || d.solar_after === undefined) return "–";
      if (d.empty_after === null) return '<span class="muted">niet binnen de planning</span>';
      const minutes = Math.round((d.hour + d.empty_after) * 60);
      const days = Math.floor(minutes / 1440);
      const rest = minutes % 1440;
      const time = `${pad2(Math.floor(rest / 60))}:${pad2(rest % 60)}`;
      if (days === 0) return time;
      return days === 1 ? `morgen ${time}` : `over ${days} dagen ${time}`;
    };
    // What had gone into the battery that day; once per day, against its
    // limit of one battery.
    const charged = (d) => {
      if (d.charged_today === null || d.charged_today === undefined) return "–";
      const kwh = (v) => fmtNum((v || 0) / 1000, 1);
      const out = d.discharged_today === null || d.discharged_today === undefined ? "" : ` · uit ${kwh(d.discharged_today)}`;
      const limit = d.day_budget ? ` / ${fmtNum(d.day_budget / 1000, 0)}` : "";
      return `in ${kwh(d.charged_today)}${out}${limit} kWh`;
    };
    const rows = decisions
      .map((d) => {
        const info = ACTIONS[d.action] || { label: d.action || "–", color: "transparent" };
        const target = (d.action === "Charge-grid" || d.action === "Discharge") && d.cutoff_soc ? `${fmtNum(d.cutoff_soc / 10, 0)}%` : "–";
        return `
          <tr>
            <td>${pad2(d.hour)}:00</td>
            <td>${d.price === null || d.price === undefined ? "–" : `€ ${fmtNum(d.price, 3)}`}</td>
            <td><span class="swatch" style="background:${info.color}"></span>${esc(info.label)}</td>
            <td>${why(d)}${d.tomorrow_estimated ? ' <span class="muted">(prijzen morgen geschat als vandaag)</span>' : ""}</td>
            <td>${inverter(d)}</td>
            <td>${target}</td>
            <td>${sun(d)}</td>
            <td>${empty(d)}</td>
            <td>${charged(d)}</td>
          </tr>`;
      })
      .join("");
    return `
      <div class="section-title">Beslissingen per uur</div>
      <div class="table-scroll">
        <table class="hist-table decision-table">
          <thead><tr><th>Uur</th><th>Prijs</th><th>Actie</th><th>Waarom</th><th>Omvormer</th><th>Doel-SOC</th><th>Zon gaat voor</th><th>Batterij leeg (alleen thuis)</th><th>Vandaag in / uit batterij</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  // ------------------------------------------------------------ hover

  _hover(ev) {
    const svg = ev.composedPath().find((el) => el.dataset && el.dataset.chart);
    if (!svg) {
      this._hideHover();
      return;
    }
    const meta = this._charts[svg.dataset.chart];
    if (!meta) return;
    const rect = svg.getBoundingClientRect();
    const px = ((ev.clientX - rect.left) / rect.width) * meta.W;
    const tooltip = svg.parentElement.querySelector(".tooltip");
    if (this._hoverSvg && this._hoverSvg !== svg) this._hideHover();
    this._hoverSvg = svg;

    let html = "";
    if (meta.kind === "line") {
      const { o, pad } = meta;
      const plotW = meta.W - pad.l - pad.r;
      const t = o.x0 + ((px - pad.l) / plotW) * (o.x1 - o.x0);
      if (t < o.x0 || t > o.x1) return this._hideHover();
      const cursor = svg.querySelector(".cursor");
      cursor.setAttribute("x1", px);
      cursor.setAttribute("x2", px);
      cursor.setAttribute("visibility", "visible");
      const lines = [];
      if (o.plan) {
        const h = new Date(t).getHours();
        const entry = o.plan.find((p) => p.hour === h);
        if (entry) {
          const info = ACTIONS[entry.action] || { label: entry.action, color: "#94a3b8" };
          lines.push(`<div class="tt-row"><span class="swatch" style="background:${info.color}"></span>${esc(info.label)}</div>`);
          lines.push(`<div class="tt-row"><span class="swatch" style="background:${COLOR.import}"></span>Marktprijs<b>€ ${fmtNum(num(entry.price), 3)}</b></div>`);
        }
      }
      for (const s of o.series) {
        const p = s.step ? [t, stepAt(s.points.filter((q) => q[1] !== null), t)] : nearest(s.points, t);
        if (!p || p[1] === null) continue;
        const unit = (o.units && o.units[s.name]) || o.unit;
        const value = unit === "%" ? `${fmtNum(p[1], 0)} %` : `${fmtNum(p[1], 2)} ${unit}`;
        lines.push(`<div class="tt-row"><span class="swatch" style="background:${s.color}"></span>${esc(s.name)}<b>${value}</b></div>`);
      }
      html = `<div class="tt-title">${fmtTime(t)}</div>${lines.join("")}`;
    } else if (meta.kind === "strip") {
      const { pad, plotW, plan } = meta;
      const h = Math.floor(((px - pad.l) / plotW) * 24);
      const entry = plan.find((p) => p.hour === h);
      if (!entry) return this._hideHover();
      const band = svg.querySelector(".cursor-band");
      band.setAttribute("x", pad.l + (h / 24) * plotW);
      band.setAttribute("visibility", "visible");
      const info = ACTIONS[entry.action] || { label: entry.action, color: "#94a3b8" };
      const price = num(entry.price);
      const eur = (v) => (v === null ? "–" : `€ ${fmtNum(v, 3)}`);
      // Same formulas as prices.mk_use_price / mk_return_price (and the
      // "Prijs nu (all-in)" sensor), so the numbers match.
      const st = this._status;
      let allIn = "";
      if (st && price !== null) {
        const vat = num(st.vat_percentage) || 0;
        const useAllIn = price * (1 + vat / 100) + (num(st.use_fee) || 0);
        const returnVat = st.apply_vat_on_return ? vat : 0;
        const returnAllIn = price * (1 + returnVat / 100) + (num(st.return_fee) || 0);
        const netNormal = num(st.network_use_fee_normal);
        const netLow = num(st.network_use_fee_low);
        let network = "";
        if (netNormal) {
          network = netLow && netLow !== netNormal ? `${eur(netLow)} – ${eur(netNormal)}` : eur(netNormal);
        }
        allIn = `
          <div class="tt-row">Afname all-in<b>${eur(useAllIn)}/kWh</b></div>
          <div class="tt-row">Teruglevering<b>${eur(returnAllIn)}/kWh</b></div>
          ${network ? `<div class="tt-row tt-sub">+ netwerkkosten bij afname<b>${network}</b></div>` : ""}`;
      }
      html = `
        <div class="tt-title">${pad2(h)}:00 – ${pad2((h + 1) % 24)}:00</div>
        <div class="tt-row"><span class="swatch" style="background:${info.color}"></span>${esc(info.label)}</div>
        <div class="tt-row">Marktprijs<b>${eur(price)}/kWh</b></div>
        ${allIn}
        ${price !== null && price < 0 ? '<div class="tt-row tt-note">Negatieve prijs</div>' : ""}
        <div class="tt-row"><span class="swatch" style="background:${COLOR.forecast}"></span>Zon (verwacht)<b>${fmtW(num(entry.solar_forecast_w))}</b></div>
        <div class="tt-row"><span class="swatch" style="background:${COLOR.house}"></span>Verbruik (verwacht)<b>${fmtW(num(entry.house_load_w))}</b></div>`;
    } else {
      const { o, pad, groupW } = meta;
      const gi = Math.floor((px - pad.l) / groupW);
      if (gi < 0 || gi >= o.groups.length) return this._hideHover();
      const band = svg.querySelector(".cursor-band");
      band.setAttribute("x", pad.l + gi * groupW);
      band.setAttribute("visibility", "visible");
      const g = o.groups[gi];
      const row = (color, name, value, cls = "") =>
        `<div class="tt-row ${cls}"><span class="swatch" style="background:${color}"></span>${esc(name)}<b>${fmtKwh(value)}</b></div>`;
      // Optional sums of several series, e.g. roof + extra PV = total solar.
      const sums = (o.sums || []).map((sum) =>
        row(sum.color, sum.name, sum.of.reduce((total, si) => total + (g.values[si] || 0), 0), "tt-sum")
      );
      html = `<div class="tt-title">${esc(g.title || g.label)}</div>${o.series
        .map((s, si) => row(s.color, s.name, g.values[si]))
        .join("")}${sums.join("")}`;
    }
    tooltip.innerHTML = html;
    tooltip.hidden = false;
    const wrap = svg.parentElement.getBoundingClientRect();
    const x = ev.clientX - wrap.left;
    const left = x > wrap.width / 2 ? x - tooltip.offsetWidth - 12 : x + 12;
    tooltip.style.left = `${Math.max(0, left)}px`;
    tooltip.style.top = `${Math.max(0, ev.clientY - wrap.top - tooltip.offsetHeight / 2)}px`;
  }

  _hideHover() {
    const svg = this._hoverSvg;
    if (!svg) return;
    this._hoverSvg = null;
    svg.querySelectorAll(".cursor, .cursor-band").forEach((el) => el.setAttribute("visibility", "hidden"));
    const tooltip = svg.parentElement && svg.parentElement.querySelector(".tooltip");
    if (tooltip) tooltip.hidden = true;
  }

  // ------------------------------------------------------------ actions

  _moreInfo(entityId) {
    if (!entityId) return;
    this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId }, bubbles: true, composed: true }));
  }

  async _callService(service, label) {
    if (label && !window.confirm(`Planning overschrijven: "${label}"?`)) return;
    try {
      await this._hass.callService(DOMAIN, service);
    } catch (err) {
      window.alert(`Mislukt: ${err.message || err}`);
    }
    this._loadStatus();
  }
}

const startOfDayOf = (ms) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const serviceToAction = (service) =>
  ({
    force_charge_grid: "Charge-grid",
    force_charge_pv: "Charge-PV",
    force_discharge: "Discharge",
    force_no_charging: "No-charging",
  })[service];

// ---------------------------------------------------------------- styles

const STYLE = `
  :host {
    display: block;
    min-height: 100vh;
    background: var(--primary-background-color);
    color: var(--primary-text-color);
    font-family: var(--ha-font-family-body, Roboto, sans-serif);
    --muted: var(--secondary-text-color);
    --line: var(--divider-color);
    --accent: var(--primary-color);
  }
  /* Stays at the top while the page scrolls, like Home Assistant's own
     header: on a phone the menu button is the way back to the sidebar. */
  .toolbar {
    position: sticky;
    top: 0;
    z-index: 4;
    display: flex;
    align-items: center;
    height: var(--header-height, 56px);
    padding: 0 12px;
    background: var(--app-header-background-color, var(--primary-color));
    color: var(--app-header-text-color, var(--text-primary-color, #fff));
    font-size: 20px;
    box-sizing: border-box;
  }
  .brand { display: flex; align-items: center; gap: 10px; margin: 0 24px 0 8px; }
  .title { font-size: 20px; font-weight: 400; }
  .tabs { display: flex; height: 100%; gap: 4px; overflow-x: auto; }
  .tab {
    display: flex;
    align-items: center;
    gap: 8px;
    height: 100%;
    padding: 0 14px;
    background: none;
    border: none;
    border-bottom: 2px solid transparent;
    color: inherit;
    opacity: 0.75;
    font: inherit;
    font-size: 15px;
    cursor: pointer;
    white-space: nowrap;
  }
  .tab ha-icon { --mdc-icon-size: 20px; }
  .tab.active { opacity: 1; border-bottom-color: currentColor; }
  .tab-page[hidden] { display: none; }
  @media (max-width: 700px) {
    .brand, .tab span { display: none; }
    .brand { margin-right: 8px; }
  }
  .content {
    padding: 16px;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 16px;
    box-sizing: border-box;
  }
  .grid { display: grid; gap: 16px; align-items: stretch; }
  .g-main { grid-template-columns: minmax(420px, 1.35fr) minmax(280px, 1fr) minmax(300px, 1fr); }
  .g-main .flow-card { grid-row: span 2; }
  .g2 { grid-template-columns: 1fr 1fr; }
  .g-status { grid-template-columns: minmax(240px, 0.32fr) 1fr; }
  @media (max-width: 1300px) {
    .g-main { grid-template-columns: 1fr 1fr; }
    .g-main .flow-card { grid-column: 1 / -1; grid-row: auto; }
  }
  @media (max-width: 1100px) {
    .g2, .g-status { grid-template-columns: 1fr; }
  }
  @media (max-width: 800px) {
    .g-main { grid-template-columns: 1fr; }
  }

  /* Home Assistant's card look (ha-card), from the active theme. */
  .card {
    background: var(--ha-card-background, var(--card-background-color));
    border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, var(--divider-color));
    border-radius: var(--ha-card-border-radius, 12px);
    box-shadow: var(--ha-card-box-shadow, none);
    padding: 16px;
    min-width: 0;
    box-sizing: border-box;
  }
  .card-header {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--ha-card-header-color, var(--primary-text-color));
    font-size: var(--ha-card-header-font-size, 24px);
    font-weight: 400;
    line-height: 32px;
    letter-spacing: -0.012em;
    margin: 0 0 16px;
  }
  .card-header > ha-icon { display: none; }
  .card-header .legend, .card-header .live { font-size: 12px; letter-spacing: 0; }
  .card-header .legend { margin: 0; justify-content: flex-end; max-width: 60%; }
  .spacer { flex: 1; }
  .card-body { position: relative; }
  .subtitle { font-size: 13px; color: var(--muted); margin: -6px 0 10px; }
  [data-entity] { cursor: pointer; }
  .muted { color: var(--muted); }
  .muted.big { font-size: 15px; letter-spacing: 0; }
  .accent { color: var(--accent); }
  .warn { color: var(--warning-color, #f59e0b); }
  .empty { color: var(--muted); font-size: 14px; padding: 30px 0; text-align: center; }
  .hint { font-size: 12px; color: var(--muted); margin: 8px 0 12px; }
  .unit-note { font-size: 11px; color: var(--muted); text-align: right; }

  .live { display: flex; align-items: center; gap: 6px; text-transform: none; letter-spacing: 0; }
  .live .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); animation: pulse 2s infinite; }
  @keyframes pulse { 50% { opacity: 0.3; } }

  /* energy flow scene (photo + traced flow paths, labels in bands) */
  .scene { background: none; overflow: hidden; }
  /* Centre the scene in its card: vertically when the card is stretched by
     its neighbours, horizontally (capped width) when it spans the page. */
  .flow-card { display: flex; flex-direction: column; }
  .flow-card .scene, .flow-card .scene-foot { width: 100%; max-width: 1100px; align-self: center; }
  .flow-card .scene { margin-top: auto; }
  .flow-card .scene-foot { margin-bottom: auto; }
  .scene-img { position: relative; }
  .scene-img img { display: block; width: 100%; height: auto; user-select: none; }
  .scene-img svg { position: absolute; inset: 0; width: 100%; height: 100%; }
  .scene-band {
    height: 74px;
    padding: 12px;
    box-sizing: border-box;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
  }
  .scene-band.bottom { align-items: flex-end; justify-content: center; gap: 8%; }
  .leader { stroke-width: 1.6; stroke-dasharray: 4 6; opacity: 0.55; }
  .leader-dot { opacity: 0.8; }
  .pulse {
    fill: none;
    stroke: var(--c);
    stroke-linecap: round;
    stroke-linejoin: round;
    stroke-width: 5;
    stroke-dasharray: 7 93;
    animation: run var(--dur, 2.4s) linear infinite;
  }
  .pulse.core { stroke: #fff; stroke-width: 2.2; }
  .cable { fill: none; stroke: var(--c); stroke-width: 3.5; stroke-linecap: round; stroke-linejoin: round; opacity: 0.95; }
  .flow.rev .pulse { animation-direction: reverse; }
  @keyframes run { from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; } }
  @media (prefers-reduced-motion: reduce) { .pulse { animation-duration: 6s; } }
  .scene-label {
    padding: 6px 12px;
    border-radius: 10px;
    background: #fff;
    color: #1d2321;
    box-shadow: 0 2px 12px rgba(0, 0, 0, 0.1);
    line-height: 1.2;
    white-space: nowrap;
    z-index: 1;
  }
  .scene-label:hover { box-shadow: 0 0 0 2px var(--accent); }
  .scene-value { display: flex; align-items: center; gap: 6px; font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .scene-value .dot { width: 8px; height: 8px; border-radius: 50%; }
  .scene-name { font-size: 10px; letter-spacing: 0.1em; color: #66706c; font-weight: 600; margin-top: 2px; }
  .scene-sub { font-size: 11px; color: #66706c; }
  .scene-foot { color: var(--muted); font-size: 13px; text-align: center; padding-top: 10px; }
  .scene-foot b { color: var(--accent); }
  @media (max-width: 600px) {
    .scene-band { height: 56px; }
    .scene-label { padding: 3px 6px; }
    .scene-value { font-size: 12px; }
    .scene-name, .scene-sub { font-size: 8px; }
  }

  /* energy today */
  .energy-row { padding: 8px 0; }
  .energy-top { display: flex; justify-content: space-between; font-size: 16px; font-weight: 300; }
  .energy-value { font-weight: 500; font-variant-numeric: tabular-nums; }
  .energy-value small { color: var(--muted); font-weight: 400; font-size: 11px; }
  .energy-bar { height: 6px; margin-top: 8px; border-radius: 3px; }
  .energy-bar div { height: 100%; border-radius: 4px; min-width: 6px; transition: width 0.6s; }
  .sep { height: 12px; }
  .energy-row.plain { padding: 12px 0; }

  /* charts */
  .chart-wrap { position: relative; }
  .chart { display: block; width: 100%; height: auto; overflow: visible; }
  .chart .grid { stroke: var(--line); stroke-width: 0.6; }
  .chart .zero { stroke: var(--muted); stroke-width: 0.6; opacity: 0.6; }
  .chart .axis { fill: var(--muted); font-size: 11px; }
  .chart .axis.strong { fill: var(--primary-text-color); font-weight: 600; }
  .chart .now { stroke: var(--accent); stroke-width: 1.2; stroke-dasharray: 3 3; }
  .chart .now-label { fill: var(--accent); font-size: 10px; }
  .chart .cursor { stroke: var(--primary-text-color); stroke-width: 0.8; opacity: 0.5; }
  .chart .cursor-band { fill: var(--primary-text-color); opacity: 0.06; }
  .strip { margin-top: 4px; }
  .tooltip {
    position: absolute;
    pointer-events: none;
    background: var(--card-background-color, #fff);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 8px 10px;
    font-size: 12px;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.15);
    min-width: 150px;
    z-index: 2;
  }
  .tt-title { font-weight: 600; margin-bottom: 4px; }
  .tt-row { display: flex; align-items: center; gap: 6px; white-space: nowrap; }
  .tt-row b { margin-left: auto; padding-left: 12px; font-weight: 500; }
  .tt-note { color: var(--warning-color, #f59e0b); font-size: 11px; }
  .tt-sub { color: var(--muted); font-size: 11px; }
  .tt-sum { border-top: 1px solid var(--line); margin-top: 3px; padding-top: 3px; font-weight: 500; }
  .legend { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12px; color: var(--muted); margin-bottom: 10px; }
  .legend-item { display: flex; align-items: center; gap: 6px; }
  .swatch { width: 10px; height: 10px; border-radius: 2px; display: inline-block; flex: none; }
  .swatch.line { height: 3px; border-radius: 2px; }
  .ranges { display: flex; justify-content: flex-end; gap: 4px; margin-top: 8px; }
  .range {
    background: none;
    border: none;
    color: var(--muted);
    font: inherit;
    font-size: 13px;
    padding: 4px 10px;
    border-radius: 6px;
    cursor: pointer;
  }
  .range.active { color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); }

  /* system status */
  /* System and integration status side by side, equally tall: the ring
     centred in the system card's free space, charge/discharge at its foot,
     level with the status card's last rows. */
  .g-status > .card { display: flex; flex-direction: column; }
  .g-status > .card > .card-body { flex: 1; }
  .system { display: flex; flex-direction: column; align-items: stretch; }
  .ring { position: relative; width: 190px; margin: auto; }
  .system .io { margin-top: 24px; }
  .ring svg { display: block; width: 100%; }
  .ring-bg, .ring-fg { fill: none; stroke-width: 14; stroke-linecap: round; }
  .ring-bg { stroke: var(--line); }
  .ring-fg { stroke: var(--accent); transition: stroke-dasharray 0.6s; }
  .ring-text { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; }
  .ring-value { font-size: 46px; font-weight: 600; line-height: 1; }
  .ring-value small { font-size: 18px; color: var(--muted); font-weight: 400; }
  .ring-sub { font-size: 12px; color: var(--muted); margin-top: 6px; }
  .io { display: flex; justify-content: space-between; margin-top: 10px; }
  .io .right { text-align: right; }
  .io-label { font-size: 13px; color: var(--muted); }
  .io-value { font-size: 22px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .io-value.on { color: var(--accent); }
  .io-bar { height: 6px; background: var(--line); border-radius: 3px; margin-top: 8px; overflow: hidden; }
  .io-bar div { height: 100%; background: var(--accent); border-radius: 3px; transition: width 0.6s; }
  .io-note { font-size: 11px; color: var(--muted); text-align: center; margin-top: 6px; }

  /* status rows */
  .status-note { font-size: 11px; color: var(--muted); }
  .status-row .error, .source.error { color: var(--error-color, #ef4444); }
  /* The status card holds two cards side by side (stacked when narrow). */
  .card#status { background: none; border: none; box-shadow: none; padding: 0; }
  .status-cards { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; height: 100%; }
  .status-card {
    background: var(--ha-card-background, var(--card-background-color));
    border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, var(--divider-color));
    border-radius: var(--ha-card-border-radius, 12px);
    box-shadow: var(--ha-card-box-shadow, none);
    padding: 16px;
    min-width: 0;
    box-sizing: border-box;
  }
  @media (max-width: 700px) {
    .status-cards { grid-template-columns: 1fr; }
  }
  .status-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 15px 0;
    font-size: 15px;
    font-weight: 300;
  }
  .status-row > span:first-child { color: var(--muted); }
  .status-row > span:last-child { font-weight: 400; }
  .status-row > span:last-child { text-align: right; }

  /* history tab */
  .hist-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; }
  .hist-controls .seg { display: flex; gap: 4px; }
  .hist-nav { display: flex; align-items: center; gap: 6px; }
  .hist-label { display: inline-block; min-width: 220px; text-align: center; font-size: 16px; }
  .hist-label::first-letter { text-transform: uppercase; }
  .hist-nav .range[data-hist-step] { font-size: 20px; line-height: 1; padding: 2px 12px; }
  .hist-tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 16px 24px; margin-bottom: 24px; }
  .hist-tile-label { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); font-weight: 300; }
  .hist-tile-value { font-size: 24px; font-weight: 500; margin-top: 4px; font-variant-numeric: tabular-nums; }
  .hist-tile-value small { font-size: 12px; color: var(--muted); font-weight: 400; }
  .hist-tile-sub { font-size: 12px; color: var(--muted); }
  .table-scroll { overflow-x: auto; margin-top: 16px; }
  .hist-table { width: 100%; border-collapse: collapse; font-size: 14px; font-variant-numeric: tabular-nums; }
  .hist-table th, .hist-table td { padding: 8px 10px; text-align: right; border-bottom: 1px solid var(--line); white-space: nowrap; }
  .hist-table th:first-child, .hist-table td:first-child { text-align: left; }
  .hist-table th { color: var(--muted); font-weight: 400; font-size: 12px; }
  .hist-table tfoot td { font-weight: 600; border-top: 2px solid var(--line); border-bottom: none; }
  .hist-table tr.empty-row td { color: var(--muted); opacity: 0.6; }
  .hist-table tr.clickable { cursor: pointer; }
  .hist-table tr.clickable:hover td { background: color-mix(in srgb, var(--accent) 8%, transparent); }
  .decision-table td:nth-child(n+3), .decision-table th:nth-child(n+3) { text-align: left; }
  .decision-table td:last-child, .decision-table th:last-child { text-align: right; }
  .decision-table .swatch { margin-right: 6px; vertical-align: middle; }

  /* control tab */
  /* The controls card is three cards that, with Tijdsloten, share one grid of
     equal blocks: the controls card and its inner grid only hold them. */
  .card#controls, .card#controls > .ctl-grid { display: contents; }
  .ctl-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; align-items: stretch; }
  .ctl-col {
    background: var(--ha-card-background, var(--card-background-color));
    border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, var(--divider-color));
    border-radius: var(--ha-card-border-radius, 12px);
    box-shadow: var(--ha-card-box-shadow, none);
    padding: 16px;
    min-width: 0;
    box-sizing: border-box;
  }
  .ctl { padding: 10px 0 14px; }
  .ctl-sub { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 4px 0 4px 26px; }
  .hour-grid { display: grid; grid-template-columns: repeat(8, 1fr); gap: 4px; margin-top: 10px; }
  .hour {
    padding: 5px 0;
    border-radius: 6px;
    border: 1px solid var(--line);
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    cursor: pointer;
  }
  .hour.on { background: var(--accent); border-color: var(--accent); color: var(--text-primary-color, #fff); }
  .limits { display: grid; grid-template-columns: 1fr 1fr; gap: 0 28px; }
  @media (max-width: 700px) { .limits { grid-template-columns: 1fr; } }
  .ctl-label { display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 15px; font-weight: 300; }
  .ctl-label ha-icon { --mdc-icon-size: 18px; opacity: 0.7; }
  .ctl-label .info { margin-left: auto; cursor: help; opacity: 0.6; font-size: 14px; }
  .switch {
    margin-top: 10px;
    width: 40px;
    height: 22px;
    border-radius: 11px;
    border: none;
    padding: 0;
    background: var(--line);
    position: relative;
    cursor: pointer;
    transition: background 0.2s;
  }
  .switch span {
    position: absolute;
    top: 3px;
    left: 3px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--muted);
    transition: transform 0.2s, background 0.2s;
  }
  .switch.on { background: color-mix(in srgb, var(--accent) 35%, transparent); }
  .switch.on span { transform: translateX(18px); background: var(--accent); }
  .slider-row { display: flex; align-items: center; gap: 16px; margin-top: 10px; }
  .slider-row input[type="range"] {
    flex: 1;
    -webkit-appearance: none;
    appearance: none;
    height: 6px;
    border-radius: 3px;
    background: linear-gradient(to right, var(--accent) var(--pct), var(--line) var(--pct));
    outline: none;
  }
  .slider-row input[type="range"]::-webkit-slider-thumb {
    -webkit-appearance: none;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: var(--accent);
    cursor: pointer;
  }
  .slider-row input[type="range"]::-moz-range-thumb { width: 18px; height: 18px; border: none; border-radius: 50%; background: var(--accent); cursor: pointer; }
  .slider-value { min-width: 64px; text-align: right; font-variant-numeric: tabular-nums; }

  /* overrides */
  .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  button.action {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid var(--line);
    background: var(--secondary-background-color);
    color: var(--primary-text-color);
    font: inherit;
    font-size: 14px;
    cursor: pointer;
    text-align: left;
  }
  button.action:hover { border-color: var(--accent); }
  button.action.active { border-color: var(--accent); color: var(--accent); }
  button.action.clear { width: 100%; margin-top: 8px; justify-content: center; }

  /* time slots */
  .slot { display: flex; align-items: center; gap: 14px; padding: 10px 0; border-bottom: 1px solid var(--line); max-width: 720px; }
  .slot .switch { margin-top: 0; flex: none; }
  .slot.off .slot-text { opacity: 0.5; }
  .slot-text { flex: 1; min-width: 0; font-size: 14px; }
  .slot-time { font-size: 16px; font-variant-numeric: tabular-nums; margin-bottom: 2px; }
  .slot-none { font-size: 14px; padding: 6px 0 12px; }
  .icon-btn { background: none; border: none; color: var(--muted); cursor: pointer; padding: 6px; border-radius: 8px; }
  .icon-btn:hover { color: var(--accent); }
  button.action.slot-add { margin-top: 12px; }
  .slot-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; margin-top: 16px; max-width: 520px; }
  .slot-form .wide { grid-column: 1 / -1; }
  .slot-form label, .slot-label { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--muted); }
  .slot-form select, .slot-form input {
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--line);
    background: var(--secondary-background-color);
    color: var(--primary-text-color);
    font: inherit;
    font-size: 14px;
  }
  .day-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; margin-top: 6px; }
  .slot-buttons { display: flex; justify-content: flex-end; gap: 8px; }

  /* inverters tab */
  .device-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 16px; align-items: start; }
  @media (max-width: 500px) { .device-grid { grid-template-columns: 1fr; } }
  /* Same title look as the other cards (HA card header). */
  .device-head { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; font-size: 14px; }
  .device-head ha-icon { display: none; }
  .device-name {
    color: var(--ha-card-header-color, var(--primary-text-color));
    font-size: var(--ha-card-header-font-size, 24px);
    font-weight: 400;
    line-height: 32px;
    letter-spacing: -0.012em;
  }
  .device-top { display: flex; align-items: center; gap: 24px; }
  .ring.small { width: 130px; margin: 0; flex: none; }
  .ring.small .ring-value { font-size: 34px; }
  .ring.small .ring-bg, .ring.small .ring-fg { stroke-width: 11; }
  .ring.solar .ring-fg { stroke: ${COLOR.solar}; }
  .ring.ev .ring-fg { stroke: ${SCENE_COLOR.ev}; }
  .io-bar.ev div { background: ${SCENE_COLOR.ev}; }
  .ring.house .ring-fg { stroke: ${SCENE_COLOR.house}; }
  .io-bar.house div { background: ${SCENE_COLOR.house}; }
  /* Min and max under the gauge's two ends. */
  .ring-scale { display: flex; justify-content: space-between; padding: 0 14px; margin-top: -14px; font-size: 11px; color: var(--muted); }
  .device-main { flex: 1; min-width: 0; }
  .big { font-size: 34px; font-weight: 500; line-height: 1.1; font-variant-numeric: tabular-nums; }
  .big.solar { color: ${COLOR.solar}; }
  /* An idle device keeps its big value size, so the cards' rows line up. */
  .device-main .big.muted { font-size: 34px; letter-spacing: normal; }
  .io-bar.solar div { background: ${COLOR.solar}; }
  .io-note.left { text-align: left; }
  .section-title {
    color: var(--muted);
    font-size: 14px;
    font-weight: 500;
    margin: 22px 0 8px;
  }
  .kv-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 28px; }
  @media (max-width: 500px) { .kv-grid { grid-template-columns: 1fr; } }
  .kv { display: flex; justify-content: space-between; gap: 12px; padding: 11px 0; font-size: 15px; font-weight: 300; }
  .kv span:first-child { color: var(--muted); }
  .eff-bands { width: 100%; border-collapse: collapse; font-size: 13px; margin: 2px 0 8px; font-variant-numeric: tabular-nums; }
  .eff-bands th { color: var(--muted); font-weight: 400; text-align: right; padding: 4px 0; }
  .eff-bands td { text-align: right; padding: 4px 0; border-top: 1px solid var(--line); }
  .eff-bands th:first-child, .eff-bands td:first-child { text-align: left; color: var(--muted); }
  .kv span:last-child { text-align: right; font-variant-numeric: tabular-nums; }
  .sources { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px 12px; }
  .source { color: var(--muted); }
  .source.in-use { color: var(--accent); }
  .mppt-row { display: flex; flex-wrap: wrap; gap: 8px; }
  .mppt { padding: 6px 12px; border-radius: 999px; background: var(--secondary-background-color, rgba(127,127,127,0.12)); color: var(--muted); font-size: 13px; cursor: pointer; }
  .mppt.active { color: var(--primary-text-color); box-shadow: inset 0 0 0 1px ${COLOR.solar}; }
  details { margin-top: 14px; }
  summary { display: flex; align-items: center; gap: 8px; cursor: pointer; color: var(--primary-text-color); font-size: 15px; padding: 6px 0; list-style: none; }
  summary::-webkit-details-marker { display: none; }
  summary::before { content: "▸"; color: var(--muted); font-size: 11px; transition: transform 0.2s; }
  details[open] summary::before { transform: rotate(90deg); }
  summary ha-icon { --mdc-icon-size: 18px; color: var(--muted); }

  @media (max-width: 600px) {
    .content { padding: 12px; gap: 12px; }
    .device-top { flex-direction: column; align-items: stretch; }
    .ring.small { margin: 0 auto; }
    .grid { gap: 12px; }
    .card { padding: 14px; }
    .actions { grid-template-columns: 1fr; }
  }
`;

// Loaded a second time (a new version while the page stays open): the
// element is already defined, which would throw.
if (!customElements.get("alpha-ess-panel")) customElements.define("alpha-ess-panel", AlphaEssPanel);
