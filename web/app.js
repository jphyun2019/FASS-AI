// Base URL of the deployed API (the ApiUrl output of scripts/deploy.sh).
const API_BASE = "https://ahkyaf9fl7.execute-api.us-east-1.amazonaws.com";

const REFRESH_MS = 60_000;
const BASELINE_H = 48;              // history kept for every spot: busyness, health, 6 h and 24 h charts
const OVERLAP_MS = 20 * 60_000;     // each refresh refetches this much, so late buffered readings are caught
const MIN_HISTORY_H = 3;            // below this, noise says "Learning"
const SMOOTH_N = 3;                 // the current value is the median of the last few readings
const OFFLINE_MS = 30 * 60_000;     // "delayed" until this much silence, then "offline"
const MAX_READINGS = 5000;
const DEFAULT_CUTOFF = -70;
const MIC_FAILED_DBFS = -119;       // the firmware reports -120 when the microphone could not be read
const SPARK_HOURS = 1;             // the mini-charts on the left always show the last hour
const LEVELS = ["Empty", "Available", "Filling", "Full", "Packed"];
const PACKED = LEVELS.length;       // the last level, which is highlighted
const LEVEL_BOUNDS = [20, 50, 75, 91];  // whole percent where each level starts; Packed is above 90

// ---------- pure helpers (tested by web/app.test.js) ----------

// Count upload gaps from seq. A jump of more than 1 is a gap, unless it is far
// larger than the elapsed time allows, which means seq restarted (reflash,
// power loss, simulator restart) rather than readings being lost.
function gapStats(readings) {
  const sorted = [...readings].sort((a, b) => a.ts - b.ts);
  let gaps = 0, missed = 0;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1], cur = sorted[i];
    const jump = cur.seq - prev.seq - 1;
    if (jump < 1) continue;
    const intervalMs = (cur.interval_s > 0 ? cur.interval_s : 300) * 1000;
    const possible = (cur.ts - prev.ts) / intervalMs;
    if (jump > possible * 2 + 2) continue;
    gaps += 1;
    missed += jump;
  }
  return { count: sorted.length, gaps, missed };
}

// Upload failures within a window, from the board's running counter. The
// counter only grows until the board restarts; after a restart it starts again
// from 0, so a drop means "count the new value from scratch".
function failuresInWindow(readings) {
  const values = [...readings]
    .sort((a, b) => a.ts - b.ts)
    .map((r) => r.sys && r.sys.upload_failures)
    .filter((v) => typeof v === "number");
  let total = 0;
  for (let i = 1; i < values.length; i++) {
    const step = values[i] - values[i - 1];
    total += step >= 0 ? step : values[i];
  }
  return total;
}

function ago(ms, now = Date.now()) {
  if (ms == null) return "never";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function fmt(value, digits = 0) {
  return typeof value === "number" ? value.toFixed(digits) : "–";
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// Share of history below value, counting ties as half. 0..1.
function percentRank(value, history) {
  if (!history.length) return null;
  let below = 0, equal = 0;
  for (const h of history) {
    if (h < value) below++;
    else if (h === value) equal++;
  }
  return (below + equal / 2) / history.length;
}

// Devices at or above `cutoff` dBm, from the reading's signal bins. Falls back
// to the board's own `strong` count when the cutoff is its threshold.
function nearbyAt(reading, cutoff) {
  const ble = reading && reading.ble;
  if (!ble) return null;
  const edges = ble.rssi_edges, counts = ble.rssi_counts;
  if (Array.isArray(edges) && Array.isArray(counts) && counts.length === edges.length + 1) {
    const i = edges.indexOf(cutoff);
    if (i >= 0) return counts.slice(0, i + 1).reduce((a, b) => a + b, 0);
  }
  return cutoff === ble.rssi_threshold ? ble.strong : null;
}

function spanHours(readings) {
  if (readings.length < 2) return 0;
  return (readings[readings.length - 1].ts - readings[0].ts) / 3_600_000;
}

// How much one device at this signal strength counts, 0 to 1.
function weightAt(rssi, cal) {
  return 1 / (1 + Math.exp(-(rssi - cal.threshold) / cal.width_db));
}

// The signal strength a bin stands for. The two open-ended bins extend 2.5 dB.
function binCenter(edges, i) {
  if (i === 0) return edges[0] + 2.5;
  return i === edges.length ? edges[i - 1] - 2.5 : (edges[i] + edges[i - 1]) / 2;
}

// A spot's devices weighted by its saved calibration: the nightly baseline is
// subtracted bin by bin, then a device at RSSI r counts 1/(1+e^(-(r-T)/width)).
// The same math as backend/src/common/calibration.py; keep the two in step.
function weightedDevices(reading, cal) {
  const ble = reading && reading.ble;
  if (!ble || !cal || cal.status !== "ready") return null;
  const edges = ble.rssi_edges, counts = ble.rssi_counts;
  if (!Array.isArray(edges) || !Array.isArray(counts) || counts.length !== edges.length + 1) return null;
  if (String(edges) !== String(cal.edges)) return null;
  return counts.reduce((sum, count, i) => {
    return sum + Math.max(0, count - cal.baseline[i]) * weightAt(binCenter(edges, i), cal);
  }, 0);
}

// The signal bars: each bin with the baseline removed, split into the part that
// counts toward busyness and the rest. Without a cutoff everything is one part.
function binSplit(ble, cal) {
  const edges = (ble && ble.rssi_edges) || [], counts = (ble && ble.rssi_counts) || [];
  const matches = Boolean(cal && cal.edges && String(cal.edges) === String(edges));
  const baselineRemoved = Boolean(matches && cal.baseline);
  const weighted = matches && cal.status === "ready";
  const net = counts.map((c, i) => Math.max(0, c - (baselineRemoved ? cal.baseline[i] : 0)));
  const counted = net.map((n, i) => (weighted ? n * weightAt(binCenter(edges, i), cal) : n));
  return { counted, rest: net.map((n, i) => n - counted[i]), weighted, baselineRemoved };
}

// How full the spot is, 0 to 100% of capacity. Its busiest time so far is taken
// as percent_at_max (90) of capacity; a moment above it can go up to 100.
function percentFull(reading, cal) {
  const devices = weightedDevices(reading, cal);
  return devices == null ? null : Math.min(100, (devices / cal.devices_at_max) * cal.percent_at_max);
}

// How busy a spot is now. `readings` are valid readings sorted by ts. A spot
// that is not calibrated yet shows its device count and no percentage.
function busyness(readings, cal) {
  const recent = readings.slice(-SMOOTH_N);
  if (!recent.length) return { level: 0, label: "No data", current: null, percent: null };
  const percent = median(recent.map((r) => percentFull(r, cal)).filter((v) => v != null));
  if (percent == null) {
    const count = median(recent.map((r) => nearbyAt(r, DEFAULT_CUTOFF)).filter((v) => v != null));
    return { level: 0, label: "Not calibrated", current: count, percent: null };
  }
  const index = LEVEL_BOUNDS.filter((b) => Math.round(percent) >= b).length;  // as shown
  const current = median(recent.map((r) => weightedDevices(r, cal)).filter((v) => v != null));
  return { level: index + 1, label: LEVELS[index], current, percent };
}

// What a spot's tile and pin show: its percentage, or a count until it has one.
// An offline spot shows neither, since its last number is out of date.
function busyValue(busy, live) {
  if (live === "offline") return "–";
  return busy.percent == null ? fmt(busy.current) : `${Math.round(busy.percent)}%`;
}

// Sound now versus this spot's history, leaving out the spot's excluded times
// (such as a loud event). -120 dBFS means the mic failed.
function noise(readings, exclude = []) {
  const heard = readings.filter((r) => !r.imputed && r.sound && typeof r.sound.avg_dbfs === "number" && r.sound.avg_dbfs > MIC_FAILED_DBFS);
  const current = median(heard.slice(-SMOOTH_N).map((r) => r.sound.avg_dbfs));
  if (current == null) return { label: "No sound data", current: null };
  const history = heard.filter((r) => !exclude.some((x) => x.from <= r.ts && r.ts < x.to));
  if (spanHours(history) < MIN_HISTORY_H) return { label: "Learning", current };
  const rank = percentRank(current, history.map((r) => r.sound.avg_dbfs));
  const label = rank < 1 / 3 ? "Quieter than usual" : rank > 2 / 3 ? "Louder than usual" : "Usual";
  return { label, current, rank };
}

// Is the spot reporting? Readings come every interval_s; one retried upload
// can make the next one late, so "delayed" comes before "offline".
function liveness(lastSeen, intervalS, now = Date.now()) {
  if (lastSeen == null) return "offline";
  const age = now - lastSeen;
  if (age <= 2 * (intervalS || 120) * 1000 + 60_000) return "live";
  return age <= OFFLINE_MS ? "delayed" : "offline";
}

// Union of two reading lists by ts, oldest first, keeping ts >= fromTs.
function mergeReadings(existing, incoming, fromTs = -Infinity) {
  const byTs = new Map();
  for (const r of existing) byTs.set(r.ts, r);
  for (const r of incoming) byTs.set(r.ts, r);
  return [...byTs.values()].filter((r) => r.ts >= fromTs).sort((a, b) => a.ts - b.ts);
}

// Chart points with a null wherever readings are missing, so lines break at gaps.
function withBreaks(points, maxGapMs) {
  const out = [];
  for (let i = 0; i < points.length; i++) {
    if (i && points[i].x - points[i - 1].x > maxGapMs) out.push({ x: points[i - 1].x + 1, y: null });
    out.push(points[i]);
  }
  return out;
}

// Averages chart points into fixed time buckets (x = bucket middle). Longer
// ranges use longer buckets, so a week reads as a trend rather than noise.
// Null values are skipped; a bucket with none is left out, which shows as a gap.
function bucketAverage(points, bucketMs) {
  if (!bucketMs) return points;
  const sums = new Map();
  for (const p of points) {
    if (p.y == null) continue;
    const key = Math.floor(p.x / bucketMs);
    const b = sums.get(key) || { total: 0, n: 0 };
    b.total += p.y;
    b.n += 1;
    sums.set(key, b);
  }
  return [...sums.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([key, b]) => ({ x: key * bucketMs + bucketMs / 2, y: b.total / b.n }));
}

// Bucket length for a time range: raw readings for 1 hour, then longer.
function smoothingMs(hours) {
  if (hours <= 1) return 0;
  if (hours <= 2) return 4 * 60_000;
  if (hours <= 6) return 10 * 60_000;
  if (hours <= 24) return 30 * 60_000;
  return 2 * 3_600_000;
}

function binLabels(edges) {
  return Array.from({ length: edges.length + 1 }, (_, i) => {
    if (i === 0) return `≥ ${edges[0]}`;
    if (i === edges.length) return `< ${edges[edges.length - 1]}`;
    return `${edges[i]} to ${edges[i - 1] - 1}`;
  });
}

// ---------- page state ----------

const state = {
  devices: [],
  readings: {},       // device_id -> readings in the last BASELINE_H, oldest first
  week: {},           // device_id -> last 7 days, loaded when that range is picked
  selected: null,
  hours: 2,
  endOffset: 0,       // ms: the charts end this long before now (moved back by dragging them)
  panning: false,
  cutoff: DEFAULT_CUTOFF,
  loaded: false,
  detailOpen: false,
  binsCal: null,
};
const charts = {};
let map = null;
const markers = {};
const $ = (selector) => document.querySelector(selector);

// ---------- DOM helpers: text only, never innerHTML, since locations are user-entered ----------

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child != null) node.append(child);
  }
  return node;
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

async function getJson(path) {
  const response = await fetch(API_BASE + path);
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return response.json();
}

function readingsPath(deviceId, fromTs) {
  return `/v1/devices/${encodeURIComponent(deviceId)}/readings?from=${Math.floor(fromTs)}&limit=${MAX_READINGS}&include_invalid=true`;
}

function placeName(d) {
  return d.location || d.device_id;
}

// Short enough for a chart label: "Carpenter Reading Room" -> "Carpenter".
function shortName(d) {
  return placeName(d).replace(/\s+(reading\s+)?room$/i, "");
}

function validOf(readings) {
  return readings.filter((r) => r.valid);
}

function spotInfo(d) {
  const readings = validOf(state.readings[d.device_id] || []);
  const latest = d.latest || {};
  return {
    readings,
    busy: busyness(readings, d.calibration),
    sound: noise(readings, d.exclude),
    live: liveness(d.last_seen, latest.interval_s),
  };
}

// ---------- the "now" view ----------

function levelText(info) {
  if (info.live === "offline") return { level: 0, text: "Offline" };
  return { level: info.busy.level, text: info.busy.label };
}

// Each spot keeps one color in every chart; the dot beside its name matches.
function spotColor(index) {
  return index < 4 ? `--series-${index + 1}` : "--far";
}

function renderCards() {
  if (state.loaded && !$("#status").classList.contains("error")) $("#status").textContent = "Busyness right now";
  const box = $("#cards");
  box.replaceChildren();
  if (!state.devices.length) {
    box.append(el("p", { class: "fine pad", text: state.loaded ? "No sensors have reported yet." : "Loading…" }));
    return;
  }
  state.devices.forEach((d, index) => {
    const info = spotInfo(d);
    const lvl = levelText(info);
    const meter = el("span", { class: "meter", "aria-hidden": "true" },
      [1, 2, 3, 4, 5].map((i) => el("i", { class: i <= lvl.level ? `lvl-${lvl.level}` : "" })));
    const spark = el("canvas", { class: "spark", "aria-hidden": "true" });
    const late = info.live === "live" ? null
      : el("span", { class: `late ${info.live}`, text: info.live === "delayed" ? "Delayed" : `Offline since ${ago(d.last_seen)}` });

    const row = el("button", {
      type: "button", class: `spot${lvl.level === PACKED ? " packed" : ""}`, "aria-pressed": String(state.detailOpen && d.device_id === state.selected),
      "aria-label": `${placeName(d)}${d.building ? `, ${d.building}` : ""}: ${lvl.text}, ${info.busy.percent == null ? `${fmt(info.busy.current)} devices nearby` : busyValue(info.busy, info.live)}`,
      onclick: () => selectSpot(d.device_id),
    }, [
      el("span", { class: `spot-count lvl-${lvl.level}`, text: busyValue(info.busy, info.live) }),
      el("span", { class: "spot-main" }, [
        el("span", { class: "spot-name" }, [
          el("span", { class: "who", style: `background: var(${spotColor(index)})` }), placeName(d),
        ]),
        d.building ? el("span", { class: "spot-place", text: d.building }) : null,
        el("span", { class: "spot-level" }, [lvl.text, meter, late]),
      ]),
      spark,
    ]);
    box.append(row);
    drawSpark(spark, info.readings, d.calibration);
  });
  if (isPhone()) measureBoard();  // the list's length sets the sheet's heights
}

// The last SPARK_HOURS of busyness (or of devices nearby, before a spot is
// calibrated), one line with a wash under it.
function drawSpark(canvas, readings, cal) {
  const from = Date.now() - SPARK_HOURS * 3_600_000;
  const pts = readings.filter((r) => r.ts >= from)
    .map((r) => ({ x: r.ts, y: percentFull(r, cal) ?? nearbyAt(r, DEFAULT_CUTOFF) })).filter((p) => p.y != null);
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 200, h = canvas.clientHeight || 36;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.strokeStyle = cssVar("--grid");
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h - 0.5);
  ctx.lineTo(w, h - 0.5);
  ctx.stroke();
  if (pts.length < 2) return;
  const ready = cal && cal.status === "ready";
  const maxY = ready ? 100 : Math.max(1, ...pts.map((p) => p.y));
  const X = (x) => ((x - from) / (Date.now() - from)) * (w - 4) + 2;
  const Y = (y) => h - 3 - (y / maxY) * (h - 8);
  const line = new Path2D();
  pts.forEach((p, i) => (i ? line.lineTo(X(p.x), Y(p.y)) : line.moveTo(X(p.x), Y(p.y))));
  const area = new Path2D(line);
  area.lineTo(X(pts[pts.length - 1].x), h);
  area.lineTo(X(pts[0].x), h);
  area.closePath();
  ctx.fillStyle = cssVar("--wash");
  ctx.fill(area);
  ctx.strokeStyle = cssVar("--series-1");
  ctx.lineWidth = 2;
  ctx.lineJoin = ctx.lineCap = "round";
  ctx.stroke(line);
  const last = pts[pts.length - 1];
  ctx.fillStyle = cssVar("--series-1");
  ctx.beginPath();
  ctx.arc(X(last.x), Y(last.y), 3, 0, Math.PI * 2);
  ctx.fill();
}

// ---------- map ----------

// Viewer settings kept in this browser: light or dark, and map or satellite.
function readPref(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch (_) { return fallback; }
}
function savePref(key, value) {
  try { localStorage.setItem(key, value); } catch (_) { /* storage blocked: still works for this visit */ }
}
function systemTheme() {
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

// Base maps, drawn by MapLibre. "map" is OpenFreeMap's vector map with only
// street names kept, so the pins are the only place names; "satellite" is
// Esri imagery. Neither needs an API key. If the vector map cannot load, the
// OpenStreetMap raster map stands in.
const ATTRIBUTION = {
  openfreemap: '<a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  esri: "Imagery &copy; Esri, Maxar, Earthstar Geographics",
  osm: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
};

function rasterStyle(kind, theme) {
  const satellite = kind === "satellite";
  const id = satellite ? "satellite" : "osm";  // distinct ids, so the two are never confused
  return {
    version: 8,
    sources: {
      [id]: {
        type: "raster",
        tileSize: 256,
        maxzoom: 19,
        tiles: [satellite
          ? "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
          : "https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        attribution: satellite ? ATTRIBUTION.esri : ATTRIBUTION.osm,
      },
    },
    layers: [{
      id: `${id}:${theme === "dark" ? "dark" : "light"}`, type: "raster", source: id,
      // Dim the imagery a little in dark mode so the panels and pins lead.
      paint: theme === "dark" ? { "raster-brightness-max": 0.78, "raster-saturation": -0.1 } : {},
    }],
  };
}

const styleCache = {};
async function vectorStyle(theme) {
  // Light: "liberty", a colorful map with green lawns and woods. Dark: "dark",
  // with its parks and woods tinted deep green so campus greenery still shows.
  const name = theme === "dark" ? "dark" : "liberty";
  if (!styleCache[name]) {
    const response = await fetch(`https://tiles.openfreemap.org/styles/${name}`);
    if (!response.ok) throw new Error(`map style ${response.status}`);
    const style = await response.json();
    // Keep only street names (and water and area names); drop footpath names,
    // shop and building labels, road shields and icons. The pins are the only
    // place names. (The two styles name these layers differently.)
    const keep = /^(highway-name-(major|minor)|highway_name_(other|motorway)|water_name|label_|place_)/;
    style.layers = style.layers.filter((layer) => layer.type !== "symbol" || keep.test(layer.id));
    if (name === "dark") {
      for (const layer of style.layers) {
        if (layer.type === "fill" && /park|wood|grass/.test(layer.id)) {
          layer.paint = { ...layer.paint, "fill-color": /wood/.test(layer.id) ? "#1d3324" : "#1a2e22", "fill-opacity": 1 };
        }
      }
      // Its buildings are drawn nearly the color of the ground; lift them.
      const building = style.layers.find((layer) => layer.id === "building");
      if (building) building.paint = { ...building.paint, "fill-color": "#22262e", "fill-outline-color": "#353b47" };
      // The dark style has no lawn layer, and most campus green is lawn.
      const lawn = {
        id: "campus-lawn", type: "fill", source: "openmaptiles", "source-layer": "landcover",
        filter: ["in", "class", "grass", "farmland"], paint: { "fill-color": "#1a2e22" },
      };
      const at = style.layers.findIndex((layer) => layer.type !== "background");
      style.layers.splice(Math.max(at, 0), 0, lawn);
    }
    for (const source of Object.values(style.sources)) {
      if (source.type === "vector") source.attribution = ATTRIBUTION.openfreemap;
    }
    // Layer ids unique to this style (see setBaseLayer).
    for (const layer of style.layers) layer.id = `${name}:${layer.id}`;
    styleCache[name] = style;
  }
  return styleCache[name];
}

let baseRequest = 0;
async function setBaseLayer() {
  if (!map) return;
  const request = ++baseRequest;
  const kind = document.documentElement.dataset.map;
  const theme = document.documentElement.dataset.theme;
  let style;
  if (kind === "satellite") {
    style = rasterStyle("satellite", theme);
  } else {
    try {
      style = await vectorStyle(theme);
    } catch (_) {
      style = rasterStyle("osm", theme);
    }
  }
  if (request !== baseRequest) return;  // a newer switch already won
  // MapLibre switches styles by "diffing" and patching layers that share an
  // id. Between these very different styles that patch left leftovers: the
  // light style's building cutoff at zoom 14 survived into dark mode and hid
  // its buildings. Every layer id is now unique to its style, so a switch
  // removes all old layers and adds all new ones (the map data is reused).
  // A copy keeps MapLibre from touching the cached style.
  map.setStyle(structuredClone(style));  // DOM pins are not part of the style, so they stay
}

// Switch groups get a glass pill that slides to the selected option.
function placeThumb(group) {
  let thumb = group.querySelector(".thumb");
  if (!thumb) {
    thumb = el("span", { class: "thumb", "aria-hidden": "true" });
    group.prepend(thumb);
  }
  const on = group.querySelector('button[aria-pressed="true"]');
  if (!on || !on.offsetWidth) return;
  thumb.style.width = `${on.offsetWidth}px`;
  thumb.style.transform = `translateX(${on.offsetLeft}px)`;
  group.classList.add("has-thumb");
}
function placeThumbs() {
  for (const group of document.querySelectorAll(".segmented")) placeThumb(group);
}

function applyTheme(theme) {
  // Restart the icon's spin-in each time the theme changes.
  const icon = document.querySelectorAll("#theme svg");
  icon.forEach((svg) => { svg.style.animation = "none"; void svg.getBoundingClientRect(); svg.style.animation = ""; });
  document.documentElement.dataset.theme = theme;
  const next = theme === "dark" ? "light" : "dark";
  const button = document.querySelector("#theme");
  if (button) {
    button.setAttribute("aria-label", `Switch to ${next} mode`);
    button.title = `Switch to ${next} mode`;
  }
}

function applyMapType(type) {
  document.documentElement.dataset.map = type;
  for (const b of document.querySelectorAll(".tools button[data-map]")) {
    b.setAttribute("aria-pressed", String(b.dataset.map === type));
  }
  placeThumbs();
  setBaseLayer();
}

// One pin: the count bubble in its busyness color, with the place name under it.
function pinContent(d, lvl, value) {
  return [
    el("span", { class: `pin-count lvl-${lvl.level}`, text: value }),
    el("span", { class: "pin-name", text: placeName(d) }),
  ];
}

// Space the floating panels take up, so "home" frames the spots in the clear part.
function isPhone() {
  return typeof matchMedia === "function" && matchMedia("(max-width: 760px)").matches;
}

// Phones: which bottom sheet is up ("charts", or the spot list when unset).
function setSheet(name) {
  if (name) document.documentElement.dataset.sheet = name;
  else delete document.documentElement.dataset.sheet;
}

function closeCharts() {
  hideReadouts();
  setSheet(null);
  showAll();
}

// Phones: the spot list rests at one of three heights: just its title
// ("minimized"), a few spots ("peek"), or most of the screen ("expanded").
function boardSize() {
  const board = $(".board");
  return board.classList.contains("expanded") ? "expanded" : board.classList.contains("minimized") ? "minimized" : "peek";
}

// The three heights, in px. The taller two never exceed what the spots need,
// so a short list leaves no empty space at the bottom of the sheet.
function measureBoard() {
  const board = $(".board"), head = $(".board-head"), foot = $(".board-foot");
  const shown = foot.style.display;
  foot.style.display = "block";  // hidden unless expanded; measure it anyway
  const footH = foot.offsetHeight;
  foot.style.display = shown;
  const fits = head.offsetHeight + $("#cards").scrollHeight + footH;
  const minimized = head.offsetHeight + 4;
  const expanded = Math.max(minimized, Math.min(innerHeight * 0.76, 620, fits));
  const peek = Math.max(minimized, Math.min(290, innerHeight * 0.5, expanded));
  board.style.setProperty("--board-min", `${minimized}px`);
  board.style.setProperty("--peek", `${peek}px`);
  board.style.setProperty("--board-max", `${expanded}px`);
  return { minimized, peek, expanded };
}

function setBoardSize(size) {
  const board = $(".board"), grip = $("#sheet-grip");
  measureBoard();
  board.classList.toggle("expanded", size === "expanded");
  board.classList.toggle("minimized", size === "minimized");
  grip.setAttribute("aria-expanded", String(size === "expanded"));
  grip.setAttribute("aria-label", size === "expanded" ? "Show fewer spots" : "Show more spots");
}

// Drags a sheet by `handle`. Past a few pixels it is a drag, not a tap, and
// the click the drag itself sets off is swallowed (the next press clears that). `onEnd` gets the distance moved
// (down is positive) and the speed at release, in px/ms.
function dragSheet(handle, { onStart, onMove, onEnd }) {
  let swallow = false;
  handle.addEventListener("click", (event) => {
    if (swallow) { swallow = false; event.stopPropagation(); event.preventDefault(); }
  }, true);
  handle.addEventListener("keydown", () => { swallow = false; });
  handle.addEventListener("pointerdown", (down) => {
    swallow = false;
    if (!isPhone() || down.button > 0) return;
    const startY = down.clientY;
    let dragging = false, lastY = startY, lastT = down.timeStamp, speed = 0;
    const move = (event) => {
      if (event.pointerId !== down.pointerId) return;
      const dy = event.clientY - startY;
      if (!dragging) {
        if (Math.abs(dy) < 6) return;
        dragging = true;
        hideReadouts();
        onStart();
      }
      const dt = event.timeStamp - lastT;
      if (dt > 0) speed = 0.7 * ((event.clientY - lastY) / dt) + 0.3 * speed;
      lastY = event.clientY;
      lastT = event.timeStamp;
      onMove(dy);
    };
    const up = (event) => {
      if (event.pointerId !== down.pointerId) return;
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
      if (!dragging) return;
      swallow = true;
      if (event.timeStamp - lastT > 80) speed = 0;  // held still before letting go
      onEnd(lastY - startY, speed);
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  });
}

// Pulling past the ends gives way less and less, like a rubber band.
function rubber(over) {
  return Math.sign(over) * 40 * (1 - Math.exp(-Math.abs(over) / 80));
}

function boardDrag() {
  const board = $(".board");
  let start = 0, sizes = {};
  return {
    onStart() {
      sizes = measureBoard();
      start = board.offsetHeight;
      board.classList.add("dragging");
    },
    onMove(dy) {
      const want = start - dy;
      const h = want < sizes.minimized ? sizes.minimized + rubber(want - sizes.minimized)
        : want > sizes.expanded ? sizes.expanded + rubber(want - sizes.expanded) : want;
      board.style.height = `${h}px`;
    },
    onEnd(dy, speed) {
      // Where the sheet would coast to, then the nearest resting height.
      const aim = start - dy - speed * 180;
      const size = Object.keys(sizes).reduce((a, b) => Math.abs(sizes[b] - aim) < Math.abs(sizes[a] - aim) ? b : a);
      board.classList.remove("dragging");
      board.style.height = "";
      setBoardSize(size);
    },
  };
}

// The charts sheet follows a pull down and closes if it went far or fast
// enough, leaving the spot list at its smallest; pull that up to open it.
function chartsDrag() {
  const drawer = $("#detail");
  return {
    onStart() { drawer.classList.add("dragging"); },
    onMove(dy) { drawer.style.transform = `translateY(${dy > 0 ? dy : rubber(dy)}px)`; },
    onEnd(dy, speed) {
      drawer.classList.remove("dragging");
      drawer.style.transform = "";
      if (dy > drawer.offsetHeight * 0.3 || (dy > 30 && speed > 0.5)) {
        setBoardSize("minimized");
        closeCharts();
      }
    },
  };
}

function mapPadding() {
  if (isPhone()) {
    // Frame the spots in the part of the map above the sheet.
    // offsetHeight ignores the slide-in transform, so this is right mid-animation.
    const sheet = document.documentElement.dataset.sheet === "charts" ? $("#detail") : $(".board");
    const visible = Math.max(120, sheet.offsetHeight + 8);
    return { top: 70, bottom: Math.min(visible + 30, innerHeight * 0.6), left: 40, right: 40 };
  }
  const left = $(".board").getBoundingClientRect().right + 50;
  const right = innerWidth - $("#detail").getBoundingClientRect().left + 50;
  return { top: 100, bottom: 60, left, right };
}

// The "home" view: every spot in frame, clear of the panels. `animate` glides
// there; otherwise it jumps (used once, when the page first loads).
function fitSpots(animate = false) {
  const placed = state.devices.filter((d) => typeof d.lat === "number" && typeof d.lon === "number");
  if (!map || !placed.length) return;
  const bounds = new maplibregl.LngLatBounds();
  for (const d of placed) bounds.extend([d.lon, d.lat]);
  map.fitBounds(bounds, {
    padding: mapPadding(), maxZoom: 17.5,
    duration: animate ? 1200 : 0,
    essential: true,
    easing: (t) => 1 - Math.pow(1 - t, 3),  // ease out: quick start, soft landing
  });
}

// Wheel and trackpad zoom with momentum: each wheel event adds zoom speed,
// which carries on after the gesture and eases to a stop, centered on the
// pointer. (MapLibre's own wheel zoom stops dead when the wheel does.)
function smoothWheelZoom(target) {
  let velocity = 0, around = null, frame = null;
  const step = () => {
    if (Math.abs(velocity) < 0.0015) { velocity = 0; frame = null; return; }
    map.easeTo({ zoom: map.getZoom() + velocity, around, duration: 0 });
    velocity *= 0.86;  // friction per frame
    frame = requestAnimationFrame(step);
  };
  target.addEventListener("wheel", (event) => {
    event.preventDefault();
    const pixels = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY;
    // Pinch on a trackpad arrives as a wheel event with ctrlKey; it moves less.
    const rate = event.ctrlKey ? 1 / 90 : 1 / 450;
    velocity = Math.max(-0.35, Math.min(0.35, velocity - pixels * rate * 0.18));
    const box = target.getBoundingClientRect();
    around = map.unproject([event.clientX - box.left, event.clientY - box.top]);
    if (!frame) frame = requestAnimationFrame(step);
  }, { passive: false });
}

// Your location as a pulsing blue dot. It stays in this browser: nothing is
// sent to the server. The browser asks permission the first time.
let meMarker = null, meWatch = null, mePosition = null;
function startLocation(center = false) {
  const button = $("#locate");
  if (!("geolocation" in navigator)) { button.classList.add("unavailable"); return; }
  const show = (pos) => {
    mePosition = [pos.coords.longitude, pos.coords.latitude];
    if (!meMarker) meMarker = new maplibregl.Marker({ element: el("div", { class: "me", "aria-label": "You are here" }) });
    meMarker.setLngLat(mePosition).addTo(map);
    button.setAttribute("aria-pressed", "true");
    button.classList.remove("unavailable");
    if (center) { center = false; map.easeTo({ center: mePosition, zoom: Math.max(map.getZoom(), 17), duration: 1100 }); }
  };
  const fail = () => {
    button.setAttribute("aria-pressed", "false");
    button.classList.add("unavailable");
    button.title = "Location is off. Allow it in the browser to see yourself on the map.";
  };
  if (meWatch === null) {
    meWatch = navigator.geolocation.watchPosition(show, fail, { enableHighAccuracy: true, maximumAge: 15000 });
  } else if (center && mePosition) {
    map.easeTo({ center: mePosition, zoom: Math.max(map.getZoom(), 17), duration: 1100 });
  } else if (center) {
    navigator.geolocation.getCurrentPosition(show, fail, { enableHighAccuracy: true });
  }
}

function renderMap() {
  if (typeof maplibregl === "undefined") return;
  if (!map) {
    map = new maplibregl.Map({
      container: "map",
      // A plain background until the real style arrives.
      style: { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": cssVar("--page") } }] },
      center: [-78.9393, 36.0018],
      zoom: 16.5,
      attributionControl: false,
      dragRotate: false,
      pitchWithRotate: false,
      fadeDuration: 150,
    });
    map.touchZoomRotate.disableRotation();
    map.scrollZoom.disable();
    smoothWheelZoom(map.getCanvasContainer());
    startLocation();  // asks for location when the page is used
    // Drags glide after release and ease to a stop.
    map.dragPan.enable({ linearity: 0.25, deceleration: 1800, maxSpeed: 1800, easing: (t) => 1 - Math.pow(1 - t, 3) });
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    map.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-right");
    setBaseLayer();
    // Clicking the map itself (not a pin) pulls back to all spots.
    map.on("click", (event) => {
      if (event.originalEvent && event.originalEvent.target.closest(".pin")) return;
      if (isPhone()) {
        setSheet(null);
        if (boardSize() === "expanded") setBoardSize("peek");
      }
      showAll();
    });
  }
  let added = false;
  state.devices.forEach((d) => {
    if (typeof d.lat !== "number" || typeof d.lon !== "number") return;
    const info = spotInfo(d);
    const content = pinContent(d, levelText(info), busyValue(info.busy, info.live));
    const chosen = state.detailOpen && d.device_id === state.selected;
    let marker = markers[d.device_id];
    if (!marker) {
      const node = el("div", { class: "pin", role: "button", tabindex: "0", "aria-label": placeName(d) });
      node.addEventListener("click", (event) => { event.stopPropagation(); selectSpot(d.device_id); });
      node.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") selectSpot(d.device_id); });
      // Anchor at the bubble's center: the element's top, moved up half the bubble.
      marker = new maplibregl.Marker({ element: node, anchor: "top", offset: [0, -23] }).setLngLat([d.lon, d.lat]).addTo(map);
      markers[d.device_id] = marker;
      added = true;
    } else {
      marker.setLngLat([d.lon, d.lat]);
    }
    const node = marker.getElement();
    node.replaceChildren(...content);
    node.classList.toggle("selected", chosen);
    node.style.zIndex = chosen ? "2" : "1";
  });
  if (added) fitSpots();
}

// ---------- detail charts ----------

// Tick marks on whole hours (or midnights for the 7 day view).
function timeTicks(min, max) {
  const hours = (max - min) / 3_600_000;
  if (hours <= 3) {
    // quarter or half hours (whole-hour time zones line up with the epoch)
    const step = (hours <= 1.5 ? 15 : 30) * 60_000;
    const ticks = [];
    for (let t = Math.ceil(min / step) * step; t <= max; t += step) ticks.push(t);
    return ticks;
  }
  const stepH = hours > 48 ? 24 : hours > 12 ? 4 : 1;
  const start = new Date(min);
  start.setMinutes(0, 0, 0);
  if (stepH === 24) start.setHours(0);
  else start.setHours(Math.ceil(start.getHours() / stepH) * stepH);
  const ticks = [];
  for (let t = start.getTime(); t <= max; t += stepH * 3_600_000) if (t >= min) ticks.push(t);
  return ticks;
}

function timeTick(ms) {
  const date = new Date(ms);
  if (state.hours > 48) return date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  if (!date.getHours() && !date.getMinutes()) return date.toLocaleDateString([], { weekday: "short" });  // midnight names the day
  return date.getMinutes()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleTimeString([], { hour: "numeric" });
}

// Hover mode for the All spots charts: the reading nearest the pointer from
// every spot, since each board reads on its own schedule.
function registerHoverMode() {
  if (typeof Chart === "undefined" || Chart.Interaction.modes.eachNearestX) return;
  // Line charts: the readout sits along the top of the plot, on the side away
  // from the pointer, so it never covers the point being read.
  Chart.Tooltip.positioners.edge = function (items, position) {
    if (!items.length) return false;
    const { chartArea } = this.chart;
    const x = items[0].element.x;
    return { x, y: chartArea.top, xAlign: x > (chartArea.left + chartArea.right) / 2 ? "right" : "left", yAlign: "top" };
  };
  Chart.Interaction.modes.eachNearestX = (chart, event) => {
    const items = [];
    chart.data.datasets.forEach((_, datasetIndex) => {
      const meta = chart.getDatasetMeta(datasetIndex);
      if (meta.hidden) return;
      let best = null;
      meta.data.forEach((point, index) => {
        if (point.skip) return;
        const dx = Math.abs(point.x - event.x);
        if (dx <= 24 && (!best || dx < best.dx)) best = { dx, element: point, datasetIndex, index };
      });
      if (best) items.push({ element: best.element, datasetIndex, index: best.index });
    });
    return items;
  };
}

// Names each line at its right end, so no hover is needed to tell series
// apart. Labels that would overlap are spread apart, with a thin leader line
// back to the end of their series.
const LABEL_GUTTER = 92;
const directLabels = {
  id: "directLabels",
  afterDatasetsDraw(chart, _args, opts) {
    if (!opts || !opts.enabled) return;
    const { ctx, chartArea } = chart;
    const ends = [];
    chart.data.datasets.forEach((ds, i) => {
      const meta = chart.getDatasetMeta(i);
      if (meta.hidden || ds.unlabeled) return;
      for (let j = meta.data.length - 1; j >= 0; j--) {
        const point = meta.data[j], raw = ds.data[j];
        // The last point in view: after dragging back in time, newer ones are off to the right.
        if (raw && raw.y != null && !point.skip && Number.isFinite(point.y) && point.x <= chartArea.right + 0.5) {
          ends.push({ x: point.x, y: point.y, text: ds.shortLabel || ds.label, color: ds.borderColor });
          break;
        }
      }
    });
    if (!ends.length) return;
    ends.sort((a, b) => a.y - b.y);
    // Below the corner "Now" button while the chart is moved back in time.
    const gap = 15, top = chartArea.top + 6 + (state.endOffset >= 60_000 ? 24 : 0), bottom = chartArea.bottom - 6;
    const pos = ends.map((e) => Math.min(Math.max(e.y, top), bottom));
    for (let i = 1; i < pos.length; i++) if (pos[i] - pos[i - 1] < gap) pos[i] = pos[i - 1] + gap;
    const over = pos[pos.length - 1] - bottom;
    if (over > 0) {
      for (let i = 0; i < pos.length; i++) pos[i] -= over;
      for (let i = pos.length - 2; i >= 0; i--) if (pos[i + 1] - pos[i] < gap) pos[i] = pos[i + 1] - gap;
    }
    const x = chartArea.right + 12;
    ctx.save();
    ctx.font = `500 11.5px ${getComputedStyle(document.body).fontFamily}`;
    ctx.textBaseline = "middle";
    ends.forEach((e, i) => {
      if (Math.abs(pos[i] - e.y) > 1 || x - e.x > 14) {
        ctx.strokeStyle = e.color;
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(e.x + 3, e.y);
        ctx.lineTo(x - 5, pos[i]);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = e.color;
      ctx.beginPath();
      ctx.arc(x, pos[i], 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = cssVar("--ink");
      ctx.fillText(e.text, x + 8, pos[i]);
    });
    ctx.restore();
  },
};

// "#rrggbb" plus alpha -> rgba(), for area fills under a series line.
function withAlpha(hex, alpha) {
  const n = parseInt(hex.replace("#", ""), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// Readouts: small, and gone as soon as they are not wanted. Charts react to the
// mouse and to taps, not to a finger sliding, so scrolling the sheet past a chart
// never pops one up. A tapped readout fades after a moment; scrolling the panel
// or leaving the chart clears every readout at once.
const TAP_READOUT_MS = 2500;
function tooltipStyle(extra = {}) {
  return {
    padding: { x: 8, y: 6 }, cornerRadius: 9, caretSize: 0, caretPadding: 8,
    titleFont: { size: 11, weight: "600" }, titleMarginBottom: 3,
    bodyFont: { size: 11.5 }, bodySpacing: 2,
    boxWidth: 7, boxHeight: 7, boxPadding: 4, usePointStyle: true,
    backgroundColor: "rgba(20, 22, 28, 0.82)",
    ...extra,
  };
}

function hideReadout(chart) {
  if (!chart || !chart.tooltip || !chart.tooltip.getActiveElements().length) return;
  chart.setActiveElements([]);
  chart.tooltip.setActiveElements([], { x: 0, y: 0 });
  chart.update("none");
}

function hideReadouts() {
  for (const c of Object.values(charts)) hideReadout(c);
}

const readoutTimer = {
  id: "readoutTimer",
  beforeEvent() {
    if (state.panning) return false;  // no readouts while a chart is being dragged
  },
  afterInit(chart) {
    // Once per canvas: a theme change builds a new chart on the same one.
    const canvas = chart.canvas;
    if (canvas.dataset.readout) return;
    canvas.dataset.readout = "on";
    let timer;
    const hide = () => hideReadout(Chart.getChart(canvas));
    canvas.addEventListener("pointerleave", hide);
    canvas.addEventListener("pointerdown", () => clearTimeout(timer));
    canvas.addEventListener("pointerup", (event) => {
      if (event.pointerType === "mouse") return;
      clearTimeout(timer);
      timer = setTimeout(hide, TAP_READOUT_MS);
    });
  },
  // A thin line down the plot at the point being read.
  afterDatasetsDraw(chart) {
    if (chart.config.type !== "line") return;
    const active = chart.tooltip && chart.tooltip.getActiveElements();
    if (!active || !active.length) return;
    const { ctx, chartArea } = chart, x = active[0].element.x;
    ctx.save();
    ctx.strokeStyle = cssVar("--axis");
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, chartArea.top);
    ctx.lineTo(x, chartArea.bottom);
    ctx.stroke();
    ctx.restore();
  },
};
const CHART_EVENTS = ["mousemove", "mouseout", "click"];

// Smoothed lines with filled areas. Series that overlap are drawn so the
// first (smallest) one sits on top.
function lineChart(canvasId, series, { zero = true, fill = "origin", alpha = 0.16, mode = "index", labels = true } = {}) {
  const text = cssVar("--ink-2"), grid = cssVar("--grid");
  return new Chart($(canvasId), {
    type: "line",
    data: {
      datasets: series.map((s, i) => {
        const color = cssVar(s.color);
        return {
          label: s.label,
          shortLabel: s.short,
          digits: s.digits || 0,
          data: [],
          order: i,  // lower draws on top: the closest band stays in front
          borderColor: color,
          backgroundColor: withAlpha(color, alpha),
          fill,
          borderWidth: 2,
          borderJoinStyle: "round",
          borderCapStyle: "round",
          cubicInterpolationMode: "monotone",
          tension: 0.35,
          pointRadius: 0,
          pointHoverRadius: 5,
          pointHoverBorderWidth: 2,
          pointHoverBorderColor: cssVar("--paper"),
          pointHoverBackgroundColor: color,
          pointHitRadius: 6,
          spanGaps: false,
        };
      }),
    },
    plugins: [directLabels, readoutTimer],
    options: {
      animation: false,
      events: CHART_EVENTS,
      maintainAspectRatio: false,
      layout: { padding: { right: labels ? LABEL_GUTTER : 0 } },
      interaction: { mode, intersect: false },
      scales: {
        x: {
          type: "linear",
          grid: { color: grid, drawTicks: false },
          border: { color: cssVar("--axis") },
          ticks: { color: text, padding: 6, callback: (v) => timeTick(v) },
          afterBuildTicks: (axis) => { axis.ticks = timeTicks(axis.min, axis.max).map((value) => ({ value })); },
        },
        y: {
          beginAtZero: zero,
          grace: zero ? 0 : "8%",
          grid: { color: grid, drawTicks: false },
          border: { display: false },
          ticks: { color: text, maxTicksLimit: 5, padding: 6, precision: 0 },
        },
      },
      plugins: {
        legend: { display: false },
        directLabels: { enabled: labels },
        tooltip: {
          ...tooltipStyle({ position: "edge" }),
          itemSort: (a, b) => a.datasetIndex - b.datasetIndex,
          callbacks: {
            title: (items) => new Date(items[0].parsed.x).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }),
            label: (item) => `${item.dataset.label}: ${item.parsed.y == null ? "–" : fmt(item.parsed.y, item.dataset.digits)}`,
          },
        },
      },
    },
  });
}

// The spot's weighting curve over its signal bars: the left edge of the plot
// means a device counts 0, the right edge that it counts fully, and the dot is
// the cutoff, where it counts half.
const weightCurve = {
  id: "weightCurve",
  afterDatasetsDraw(chart) {
    const { cal, edges } = chart.weighting || {};
    if (!cal || !edges || !edges.length) return;
    const { ctx, chartArea, scales } = chart;
    const centers = Array.from({ length: edges.length + 1 }, (_, i) => binCenter(edges, i));
    // Rows sit at the bin centers; interpolate between them.
    const yAt = (rssi) => {
      let i = 0;
      while (i < centers.length - 2 && rssi < centers[i + 1]) i++;
      const a = scales.y.getPixelForValue(i), b = scales.y.getPixelForValue(i + 1);
      return a + ((centers[i] - rssi) / (centers[i] - centers[i + 1])) * (b - a);
    };
    const xAt = (rssi) => chartArea.left + weightAt(rssi, cal) * chartArea.width;
    const last = centers[centers.length - 1];
    ctx.save();
    ctx.strokeStyle = cssVar("--series-2");
    ctx.lineWidth = 2;
    ctx.lineJoin = ctx.lineCap = "round";
    ctx.beginPath();
    for (let r = centers[0]; r >= last; r -= 0.5) {
      if (r === centers[0]) ctx.moveTo(xAt(r), yAt(r));
      else ctx.lineTo(xAt(r), yAt(r));
    }
    ctx.stroke();
    if (cal.threshold <= centers[0] && cal.threshold >= last) {
      const x = xAt(cal.threshold), y = yAt(cal.threshold);
      ctx.beginPath();
      ctx.arc(x, y, 6, 0, Math.PI * 2);
      ctx.fillStyle = cssVar("--paper");
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fillStyle = cssVar("--series-2");
      ctx.fill();
    }
    ctx.restore();
  },
};

function binsChart() {
  const text = cssVar("--ink-2"), grid = cssVar("--grid");
  return new Chart($("#chart-bins"), {
    type: "bar",
    plugins: [weightCurve, readoutTimer],
    data: {
      labels: [],
      datasets: ["--series-1", "--far"].map((color) => ({
        data: [], backgroundColor: cssVar(color), borderRadius: 3, borderSkipped: "start",
        maxBarThickness: 12, barPercentage: 0.85, categoryPercentage: 1,
      })),
    },
    options: {
      indexAxis: "y",
      animation: false,
      events: CHART_EVENTS,
      maintainAspectRatio: false,
      scales: {
        x: { stacked: true, beginAtZero: true, grid: { color: grid, drawTicks: false }, border: { display: false }, ticks: { color: text, maxTicksLimit: 5, precision: 0 } },
        y: { stacked: true, grid: { display: false }, border: { color: cssVar("--axis") }, ticks: { color: text, font: { size: 11 }, autoSkip: false } },
      },
      plugins: {
        legend: {
          position: "bottom", align: "start",
          labels: {
            color: text, usePointStyle: true, pointStyle: "rectRounded", boxWidth: 10,
            generateLabels: () => [
              { text: state.binsCal ? "Counted" : "Devices", fillStyle: cssVar("--series-1"), strokeStyle: cssVar("--series-1"), pointStyle: "rectRounded", fontColor: text },
              ...(state.binsCal ? [
                { text: "Not counted", fillStyle: cssVar("--far"), strokeStyle: cssVar("--far"), pointStyle: "rectRounded", fontColor: text },
                { text: "Weight, 0 (left) to 1 (right)", fillStyle: cssVar("--series-2"), strokeStyle: cssVar("--series-2"), pointStyle: "line", lineWidth: 2, fontColor: text },
              ] : []),
            ],
          },
          onClick: () => {},
        },
        tooltip: {
          ...tooltipStyle(),
          mode: "index",
          filter: (item) => item.datasetIndex === 0,
          callbacks: {
            title: (items) => `${items[0].label} dBm`,
            label: (item) => {
              const counted = item.parsed.x, all = counted + (item.chart.data.datasets[1].data[item.dataIndex] || 0);
              return state.binsCal ? `${fmt(counted, 1)} counted of ${fmt(all, 1)}` : `${fmt(all, 1)} devices`;
            },
          },
        },
      },
    },
  });
}

// Devices within reach, nested: each band includes every closer band, so the
// filled areas stack inside each other. Closest is darkest (light mode).
const BANDS = [
  { label: "1 m", color: "--band-1", value: (r) => nearbyAt(r, -60) },
  { label: "3 m", color: "--band-2", value: (r) => nearbyAt(r, -70) },
  { label: "10 m", color: "--band-3", value: (r) => nearbyAt(r, -80) },
  { label: "30 m", color: "--band-4", value: (r) => nearbyAt(r, -90) },
  { label: "All heard", color: "--band-5", value: (r) => (r.ble ? r.ble.total : null) },
];
const SOUND = [
  { label: "Average", color: "--series-1", digits: 1, value: (r) => r.sound.avg_dbfs },
  { label: "Background", color: "--series-2", digits: 1, value: (r) => r.sound.background_dbfs },
];

function buildCharts() {
  for (const c of Object.values(charts)) c.destroy();
  charts.busy = lineChart("#chart-busy", []);  // filled in by renderDetail, in the spot's color
  charts.bands = lineChart("#chart-bands", BANDS, { alpha: 0.22 });
  charts.sound = lineChart("#chart-sound", SOUND, { zero: false, fill: "start", alpha: 0.14 });
  charts.bins = binsChart();
  // All spots: one dataset per spot, filled in by renderCompare.
  // One shared legend (#cmp-legend) names the spots for all three.
  charts.cmpNear = lineChart("#chart-cmp-near", [], { alpha: 0.10, mode: "eachNearestX" });
  charts.cmpSound = lineChart("#chart-cmp-sound", [], { zero: false, fill: false, mode: "eachNearestX" });
}

// The spots wake on their own schedules; snapping times to the interval grid
// lines their readings up so one hover shows every spot.
function snapTs(ts, intervalS = 120) {
  const step = intervalS * 1000;
  return Math.round(ts / step) * step;
}

function compareDataset(d, index, value, { fill, alpha, digits = 0, label, unlabeled = false, width = 2, lineAlpha = 1 }) {
  const color = cssVar(spotColor(index));
  return {
    label: label || placeName(d),
    shortLabel: unlabeled ? null : shortName(d),
    unlabeled,
    digits,
    order: index,
    borderColor: lineAlpha < 1 ? withAlpha(color, lineAlpha) : color,
    backgroundColor: withAlpha(color, alpha),
    fill,
    borderWidth: width,
    cubicInterpolationMode: "monotone",
    tension: 0.35,
    pointRadius: 0,
    pointHoverRadius: 5,
    pointHoverBorderWidth: 2,
    pointHoverBorderColor: cssVar("--paper"),
    pointHoverBackgroundColor: color,
    pointHitRadius: 6,
    spanGaps: false,
    data: value,
  };
}

// One spot's points for a comparison chart, on the shared time grid. Every
// loaded reading is included, so dragging the chart only moves its window.
function comparePoints(d, value) {
  const source = sourceFor(d);
  const interval = (d.latest && d.latest.interval_s) || 120;
  const bucket = smoothingMs(state.hours);
  const pts = validOf(source).map((r) => {
    const y = value(r);
    // -120 dBFS is a failed microphone, not silence.
    return { x: snapTs(r.ts, interval), y: typeof y === "number" && y > MIC_FAILED_DBFS ? y : null };
  });
  return withBreaks(bucketAverage(pts, bucket), Math.max(3 * interval * 1000, 2.5 * bucket));
}

// ---------- moving through time ----------
// The charts show state.hours ending state.endOffset before now. Dragging a
// chart sideways (swiping on a phone, scrolling sideways on a trackpad) moves
// every chart together; older than BASELINE_H loads the 7 days.
const WEEK_MS = 168 * 3_600_000;

function viewRange(now = Date.now()) {
  const to = now - state.endOffset;
  return { from: to - state.hours * 3_600_000, to };
}

// How far back the window may end: its start stops at the oldest reading,
// once that is known (the 7 days are loaded, or the 48 hours already reach
// back past the first reading); until then, up to 7 days.
function maxOffset(now = Date.now()) {
  const span = state.hours * 3_600_000;
  const ids = state.detailOpen ? [state.selected] : state.devices.map((d) => d.device_id);
  let oldest = Infinity, known = ids.length > 0;
  for (const id of ids) {
    const week = state.week[id], recent = state.readings[id] || [];
    const list = week && week.length ? week : recent;
    const first = list.length ? Math.min(list[0].ts, list[list.length - 1].ts) : Infinity;
    if (!week && !(first > now - (BASELINE_H - 1) * 3_600_000)) known = false;
    oldest = Math.min(oldest, first);
  }
  const limit = known && oldest < Infinity ? now - oldest - span : WEEK_MS - span;
  return Math.max(0, limit);
}

function usesWeek() {
  return viewRange().from < Date.now() - BASELINE_H * 3_600_000;
}

function sourceFor(d) {
  const week = state.week[d.device_id];
  return usesWeek() && week ? week : state.readings[d.device_id] || [];
}

async function loadRange() {
  if (!usesWeek()) return;
  const ids = (state.detailOpen ? [state.selected] : state.devices.map((d) => d.device_id)).filter((id) => !state.week[id]);
  if (!ids.length) return;
  $("#status").textContent = "Loading 7 days…";
  await Promise.all(ids.map((id) => loadWeek(id).catch(() => {})));
  $("#status").textContent = "Busyness right now";
}

// Moves the window only: cheap enough to run on every pointer move.
function setOffset(ms) {
  state.endOffset = Math.min(maxOffset(), Math.max(0, ms));
  const { from, to } = viewRange();
  for (const c of [charts.busy, charts.bands, charts.sound, charts.cmpNear, charts.cmpSound]) {
    if (!c) continue;
    c.options.scales.x.min = from;
    c.options.scales.x.max = to;
    c.update("none");
  }
  syncNow();
}

function syncNow() {
  for (const button of document.querySelectorAll(".to-now")) button.hidden = state.endOffset < 60_000;
}

// Once the moving stops: load older data if needed and redraw from the right source.
let settleTimer;
function settleRange() {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(async () => {
    await loadRange();
    if (state.endOffset > maxOffset()) setOffset(maxOffset());  // the 7 days may end sooner
    renderDetail();
  }, 250);
}

// A small ">" icon, built node by node (no innerHTML).
function svgChevron() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  for (const [k, v] of Object.entries({ d: "M7.5 4.5L13 10l-5.5 5.5", fill: "none", stroke: "currentColor",
    "stroke-width": "1.9", "stroke-linecap": "round", "stroke-linejoin": "round" })) path.setAttribute(k, v);
  svg.append(path);
  return svg;
}

function attachPan(canvas) {
  const box = canvas.parentElement;
  box.classList.add("pannable");
  const now = el("button", { type: "button", class: "to-now", "aria-label": "Back to now", hidden: "" }, [
    "Now",
    svgChevron(),
  ]);
  now.addEventListener("click", (event) => {
    event.stopPropagation();
    setOffset(0);
    settleRange();
  });
  box.append(now);
  const msPerPx = () => {
    const c = Chart.getChart(canvas);
    const width = c && c.chartArea ? c.chartArea.right - c.chartArea.left : box.clientWidth;
    return (state.hours * 3_600_000) / Math.max(1, width);
  };
  box.addEventListener("wheel", (event) => {
    const dx = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.shiftKey ? event.deltaY : 0;
    if (!dx) return;  // up and down scroll the panel as usual
    event.preventDefault();
    hideReadouts();
    setOffset(state.endOffset - dx * msPerPx());
    settleRange();
  }, { passive: false });
  let swallow = false;  // the click that ends a drag should not pop up a readout
  box.addEventListener("click", (event) => {
    if (swallow) { swallow = false; event.stopPropagation(); }
  }, true);
  box.addEventListener("pointerdown", (down) => {
    if (down.button > 0 || down.target.closest(".to-now")) return;
    swallow = false;
    const startX = down.clientX, startY = down.clientY, startOffset = state.endOffset, scale = msPerPx();
    let panning = false;
    const move = (event) => {
      if (event.pointerId !== down.pointerId) return;
      const dx = event.clientX - startX;
      if (!panning) {
        if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(event.clientY - startY)) return;
        panning = true;
        state.panning = true;
        box.classList.add("panning");
        hideReadouts();
      }
      setOffset(startOffset + dx * scale);  // drag right to go back in time
    };
    const up = (event) => {
      if (event.pointerId !== down.pointerId) return;
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      removeEventListener("pointercancel", up);
      if (!panning) return;
      state.panning = false;
      box.classList.remove("panning");
      swallow = event.type === "pointerup";
      settleRange();
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", up);
  });
}

function renderCompare() {
  $("#cmp-legend").replaceChildren(...state.devices.map((d, i) =>
    el("li", {}, [el("span", { class: "who", style: `background: var(${spotColor(i)})` }), placeName(d)])));
  const { from, to } = viewRange();

  // Busyness percent. A spot with no calibration yet has no line.
  charts.cmpNear.data.datasets = state.devices.map((d, i) =>
    compareDataset(d, i, comparePoints(d, (r) => percentFull(r, d.calibration)), { fill: "origin", alpha: 0.10 }));
  charts.cmpNear.options.scales.y.max = 100;

  // Sound: per spot, a translucent band from background up to average. The
  // average line fills down to the spot's background line (the next dataset).
  charts.cmpSound.data.datasets = state.devices.flatMap((d, i) => [
    compareDataset(d, i, comparePoints(d, (r) => r.sound && r.sound.avg_dbfs),
      { fill: "+1", alpha: 0.18, digits: 1, label: `${placeName(d)}, average` }),
    compareDataset(d, i, comparePoints(d, (r) => r.sound && r.sound.background_dbfs),
      { fill: false, alpha: 0, digits: 1, label: `${placeName(d)}, background`, unlabeled: true, width: 1, lineAlpha: 0.5 }),
  ]);

  for (const chart of [charts.cmpNear, charts.cmpSound]) {
    chart.options.scales.x.min = from;
    chart.options.scales.x.max = to;
    chart.update();
  }
}

function fillSeries(chart, series, readings, maxGapMs) {
  const bucket = smoothingMs(state.hours);
  series.forEach((s, i) => {
    const pts = readings.map((r) => {
      const y = s.value(r);
      return { x: r.ts, y: typeof y === "number" ? y : null };
    });
    chart.data.datasets[i].data = withBreaks(bucketAverage(pts, bucket), Math.max(maxGapMs, 2.5 * bucket));
  });
  chart.update();
}

function renderDetail() {
  const d = state.devices.find((x) => x.device_id === state.selected);
  const spot = Boolean(d && state.detailOpen);
  $("#view-spot").hidden = !spot;
  $("#view-all").hidden = spot;
  $("#back").hidden = !spot;
  if (!spot) {
    renderCompare();
    return;
  }
  const info = spotInfo(d);
  $("#detail-title").textContent = placeName(d);
  $("#detail-sub").textContent = d.building || "";
  const latest = d.latest || {};
  const lvl = levelText(info);
  const stat = (label, value) => el("div", {}, [el("dt", { text: label }), el("dd", { text: value })]);
  $("#detail-stats").replaceChildren(
    stat("Busyness", info.busy.percent == null || info.live === "offline" ? lvl.text : busyValue(info.busy)),
    stat("Devices nearby", fmt(info.busy.current)),
    stat("Noise", info.sound.current == null ? "No data" : info.sound.label.replace(" than usual", "")),
  );

  const { from, to } = viewRange();
  const shown = validOf(sourceFor(d));  // all loaded, so dragging only moves the window
  const gap = 3 * (latest.interval_s || 120) * 1000;
  for (const c of [charts.busy, charts.bands, charts.sound]) {
    c.options.scales.x.min = from;
    c.options.scales.x.max = to;
  }
  // A spot that is not calibrated yet has no busyness to draw.
  const calibrated = Boolean(d.calibration && d.calibration.status === "ready");
  $("#busy-block").hidden = !calibrated;
  charts.busy.data.datasets = calibrated ? [compareDataset(d, state.devices.indexOf(d),
    comparePoints(d, (r) => percentFull(r, d.calibration)),
    { fill: "origin", alpha: 0.16, label: "Busyness (%)", unlabeled: true })] : [];
  charts.busy.options.scales.y.max = 100;
  charts.busy.update();
  fillSeries(charts.bands, BANDS, shown, gap);
  // A failed mic reads -120 dBFS; leave it out rather than plot silence.
  fillSeries(charts.sound, SOUND, shown.map((r) => (r.sound && r.sound.avg_dbfs > MIC_FAILED_DBFS ? r : { ...r, sound: {} })), gap);

  const ble = latest.ble || {};
  const edges = Array.isArray(ble.rssi_edges) ? ble.rssi_edges : [];
  const cal = d.calibration;
  const split = binSplit(ble, cal);
  state.binsCal = split.weighted ? cal : null;
  charts.bins.weighting = { cal: state.binsCal, edges };
  charts.bins.data.labels = edges.length ? binLabels(edges) : [];
  charts.bins.data.datasets[0].data = split.counted;
  charts.bins.data.datasets[1].data = split.rest;
  $("#bins-hint").hidden = !split.baselineRemoved;
  charts.bins.update();

}

// Team tools: the latest payload and CSV links follow the selected spot,
// whether or not its drawer is open.
function renderRaw() {
  const d = state.devices.find((x) => x.device_id === state.selected);
  $("#raw-name").textContent = d ? placeName(d) : "";
  $("#raw").textContent = d && d.latest ? JSON.stringify(d.latest, null, 2) : "No reading yet.";
  $("#csv-device").href = d ? `${API_BASE}/v1/readings.csv?device_id=${encodeURIComponent(d.device_id)}&include_invalid=true` : "#";
  $("#csv-all").href = `${API_BASE}/v1/readings.csv?include_invalid=true`;
}

// ---------- team tools ----------

// "Dec 2, 11:50 AM (4 h ago)", or a dash if nobody has marked it.
function chargedText(ms, now = Date.now()) {
  if (ms == null) return "–";
  const when = new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return `${when} (${ago(ms, now)})`;
}

function renderHealth() {
  $("#health-window").textContent = `last ${BASELINE_H} hours`;
  const body = $("#health tbody");
  body.replaceChildren();
  for (const d of state.devices) {
    const all = (state.readings[d.device_id] || []).filter((r) => !r.imputed);  // what the board actually sent
    const gaps = gapStats(all);
    const failures = failuresInWindow(all);
    const invalid = all.filter((r) => !r.valid).length;
    const sys = (d.latest && d.latest.sys) || {};
    const live = liveness(d.last_seen, d.latest && d.latest.interval_s);
    const bad = (cond) => (cond ? "num bad" : "num");
    body.append(el("tr", {}, [
      el("td", { text: placeName(d) }),
      el("td", {}, el("code", { text: d.device_id })),
      el("td", { class: live === "live" ? "" : "bad", text: ago(d.last_seen) }),
      el("td", { text: chargedText(d.last_charged) }),
      el("td", { class: "num", text: String(gaps.count) }),
      el("td", { class: bad(gaps.missed), text: String(gaps.missed) }),
      el("td", { class: bad(failures), text: String(failures) }),
      el("td", { class: bad(invalid), text: String(invalid) }),
      el("td", { class: bad(sys.wifi_rssi <= -85), text: fmt(sys.wifi_rssi) }),
      el("td", { class: "num", text: sys.awake_ms != null ? fmt(sys.awake_ms / 1000, 1) : "–" }),
      el("td", { class: ["brownout", "crash"].includes(sys.boot) ? "bad" : "", text: sys.boot || "–" }),
      el("td", { class: bad(sys.dropped), text: fmt(sys.dropped) }),
      el("td", { text: (d.latest && d.latest.fw) || "–" }),
    ]));
  }
}

function renderCutoffs() {
  const select = $("#cutoff");
  const edges = state.devices.map((d) => d.latest && d.latest.ble && d.latest.ble.rssi_edges).find(Array.isArray)
    || [-40, -45, -50, -55, -60, -65, -70, -75, -80, -85, -90, -95, -100];
  if (select.options.length !== edges.length) {
    select.replaceChildren(...edges.map((e) => el("option", { value: String(e), text: `${e} dBm${e === DEFAULT_CUTOFF ? " (sensor default)" : ""}` })));
  }
  select.value = String(state.cutoff);

  const head = $("#cutoffs thead tr");
  head.replaceChildren(el("th", { text: "Spot" }), el("th", { class: "num", text: "Now" }),
    el("th", { class: "num", text: "24 h median" }), el("th", { class: "num", text: "24 h peak" }),
    el("th", { class: "num", text: "All devices now" }));
  const body = $("#cutoffs tbody");
  body.replaceChildren();
  const from = Date.now() - 24 * 3_600_000;
  for (const d of state.devices) {
    const readings = validOf(state.readings[d.device_id] || []);
    const day = readings.filter((r) => r.ts >= from).map((r) => nearbyAt(r, state.cutoff)).filter((v) => v != null);
    body.append(el("tr", {}, [
      el("td", { text: placeName(d) }),
      el("td", { class: "num", text: fmt(d.latest ? nearbyAt(d.latest, state.cutoff) : null) }),
      el("td", { class: "num", text: fmt(median(day)) }),
      el("td", { class: "num", text: day.length ? String(Math.max(...day)) : "–" }),
      el("td", { class: "num", text: fmt(d.latest && d.latest.ble ? d.latest.ble.total : null) }),
    ]));
  }
}

function renderCalibration() {
  const words = {
    ready: "Ready", needs_max: "Waiting for a busy enough time", needs_baseline: "Waiting for a full night",
    needs_max_people: "Set its capacity below", needs_data: "No usable readings",
  };
  const body = $("#calibration tbody");
  body.replaceChildren();
  for (const d of state.devices) {
    const cal = d.calibration || {};
    const peak = cal.peak && new Date(cal.peak.to).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    body.append(el("tr", {}, [
      el("td", { text: placeName(d) }),
      el("td", { text: words[cal.status] || "Not computed yet" }),
      el("td", { class: "num", text: fmt(d.max_people) }),
      el("td", { class: "num", text: cal.threshold != null ? fmt(cal.threshold, 1)
        : cal.candidate_threshold != null ? `(${fmt(cal.candidate_threshold, 1)})` : "–" }),
      el("td", { text: peak || "–" }),
      el("td", { class: "num", text: cal.baseline ? fmt(cal.baseline.reduce((a, b) => a + b, 0), 1) : "–" }),
      el("td", { class: "num", text: cal.nights ? String(cal.nights.length) : "–" }),
    ]));
  }
}

function renderEditDevices() {
  const select = $("#edit-device");
  const current = select.value;
  select.replaceChildren(...state.devices.map((d) => el("option", { value: d.device_id, text: `${placeName(d)} (${d.device_id})` })));
  select.value = state.devices.some((d) => d.device_id === current) ? current : state.selected || "";
  if (!current) fillEditForm();
}

function fillEditForm() {
  const d = state.devices.find((x) => x.device_id === $("#edit-device").value);
  const form = $("#edit");
  for (const name of ["location", "building", "lat", "lon", "notes", "max_people"]) {
    form.elements[name].value = d && d[name] != null ? d[name] : "";
  }
  form.elements.key.value = "";
}

async function saveLocation(event) {
  event.preventDefault();
  const form = event.target, result = $("#edit-result");
  const deviceId = $("#edit-device").value;
  const body = {};
  for (const name of ["location", "building", "notes"]) {
    body[name] = form.elements[name].value.trim() || null;
  }
  for (const name of ["lat", "lon"]) {
    const text = form.elements[name].value.trim();
    body[name] = text === "" ? null : Number(text);
    if (Number.isNaN(body[name])) {
      result.className = "small bad";
      result.textContent = `${name === "lat" ? "Latitude" : "Longitude"} must be a number.`;
      return;
    }
  }
  const people = form.elements.max_people.value.trim();
  body.max_people = people === "" ? null : Number(people);
  if (body.max_people !== null && !(Number.isInteger(body.max_people) && body.max_people > 0)) {
    result.className = "small bad";
    result.textContent = "Capacity must be a whole number.";
    return;
  }
  await putDevice(deviceId, body, "Saved.");
}

// Records when a battery was charged. Nothing in the readings shows charging.
async function markCharged() {
  await putDevice($("#edit-device").value, { last_charged: Date.now() }, "Marked as charged now.");
}

async function putDevice(deviceId, body, done) {
  const form = $("#edit"), result = $("#edit-result");
  const key = form.elements.key.value;
  form.elements.key.value = "";  // never kept after the request is built
  if (!key) {
    result.className = "small bad";
    result.textContent = "Enter the admin key first.";
    return;
  }
  try {
    const response = await fetch(`${API_BASE}/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(response.status === 401 ? "Wrong admin key." : data.message);
    result.className = "small muted";
    result.textContent = done;
    await refresh();
  } catch (error) {
    result.className = "small bad";
    result.textContent = `Not saved. ${error.message}`;
  }
}

// ---------- data flow ----------

function renderAll() {
  renderCards();
  renderDetail();  // before the map, so fitting the pins knows whether the drawer is open
  renderMap();
  renderRaw();
  renderHealth();
  renderCalibration();
  renderCutoffs();
  renderEditDevices();
}

async function loadReadings(d) {
  const now = Date.now();
  const baseFrom = now - BASELINE_H * 3_600_000;
  const have = state.readings[d.device_id];
  const from = have && have.length ? now - OVERLAP_MS : baseFrom;
  const data = await getJson(readingsPath(d.device_id, from));
  state.readings[d.device_id] = mergeReadings(have || [], data.readings, baseFrom);
  if (state.week[d.device_id]) {
    state.week[d.device_id] = mergeReadings(state.week[d.device_id], data.readings, now - 168 * 3_600_000);
  }
}

async function loadWeek(deviceId) {
  if (state.week[deviceId]) return;
  const data = await getJson(readingsPath(deviceId, Date.now() - 168 * 3_600_000));
  state.week[deviceId] = data.readings;
}

function sortDevices(devices) {
  // Modules carry "Module N" in notes; otherwise sort by name.
  const key = (d) => {
    const m = /Module\s+(\d+)/i.exec(d.notes || "");
    return [m ? Number(m[1]) : 999, placeName(d)];
  };
  return devices.sort((a, b) => {
    const [ka, na] = key(a), [kb, nb] = key(b);
    return ka - kb || na.localeCompare(nb);
  });
}

async function refresh() {
  const status = $("#status");
  try {
    state.devices = sortDevices((await getJson("/v1/devices")).devices);
    if (!state.devices.some((d) => d.device_id === state.selected)) {
      const fromHash = decodeURIComponent(location.hash.replace(/^#spot=/, ""));
      const hashed = state.devices.some((d) => d.device_id === fromHash);
      state.selected = hashed ? fromHash : state.devices.length ? state.devices[0].device_id : null;
      if (hashed) {
        state.detailOpen = true;
        if (isPhone()) setSheet("charts");
      }
    }
    await Promise.all(state.devices.map(loadReadings));
    state.loaded = true;
    renderAll();
    status.className = "asof";
    status.textContent = "Busyness right now";
  } catch (error) {
    status.className = "asof error";
    status.textContent = `Could not load data: ${error.message}`;
  }
}

async function selectSpot(deviceId) {
  state.selected = deviceId;
  state.detailOpen = true;
  if (isPhone()) setSheet("charts");  // before fitting, so the spots land above the sheet
  fitSpots(true);  // any spot brings the map back to the view of all spots
  history.replaceState(null, "", `#spot=${encodeURIComponent(deviceId)}`);
  await loadRange();
  renderCards();
  renderDetail();
  renderMap();
  renderRaw();
  $("#edit-device").value = deviceId;
  fillEditForm();
}

// Full screen: the whole page, panels included, fills the screen. The
// button's icon and label follow the browser's state, so Esc works too.
function syncFullscreen() {
  const on = Boolean(document.fullscreenElement);
  const root = document.documentElement;
  if (on) root.dataset.full = "1";
  else delete root.dataset.full;
  const button = $("#fullscreen");
  button.setAttribute("aria-pressed", String(on));
  button.setAttribute("aria-label", on ? "Exit full screen" : "Full screen");
  button.title = on ? "Exit full screen" : "Full screen";
  if (map) setTimeout(() => map.resize(), 60);
}

function toggleFullscreen() {
  try {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
  } catch (_) { /* full screen not allowed here */ }
}

function showAll() {
  fitSpots(true);  // back to the view of all spots
  state.detailOpen = false;
  history.replaceState(null, "", location.pathname + location.search);
  renderCards();
  renderDetail();
  renderMap();
}

function readCutoff() {
  try {
    const saved = Number(localStorage.getItem("cutoff"));
    if (saved) state.cutoff = saved;
  } catch (_) { /* storage blocked: use the default */ }
}

function start() {
  applyTheme(readPref("theme", systemTheme()));
  applyMapType(readPref("map", "map"));
  readCutoff();
  registerHoverMode();
  buildCharts();
  $("#back").addEventListener("click", showAll);
  for (const id of ["#chart-busy", "#chart-bands", "#chart-sound", "#chart-cmp-near", "#chart-cmp-sound"]) attachPan($(id));
  // Phones: the spot list sheet expands from its grip, and the charts have their own sheet.
  $("#sheet-grip").addEventListener("click", () => {
    setBoardSize(boardSize() === "peek" ? "expanded" : "peek");
  });
  $("#charts-grip").addEventListener("click", closeCharts);
  dragSheet($(".board-head"), boardDrag());
  dragSheet($("#charts-grip"), chartsDrag());
  dragSheet($("#detail .drawer-bar"), chartsDrag());
  $("#detail").addEventListener("scroll", hideReadouts, { passive: true });
  $("#detail .drawer-body").addEventListener("scroll", hideReadouts, { passive: true });
  $("#open-charts").addEventListener("click", () => {
    if (state.detailOpen) showAll();
    setSheet("charts");
  });
  $("#close-sheet").addEventListener("click", closeCharts);
  $("#locate").addEventListener("click", () => startLocation(true));
  $("#fullscreen").addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", syncFullscreen);
  if (!document.documentElement.requestFullscreen) $("#fullscreen").hidden = true;  // e.g. iPhone Safari
  $("#open-team").addEventListener("click", () => {
    renderHealth();
    renderCutoffs();
    $("#team").showModal();
  });
  $("#close-team").addEventListener("click", () => $("#team").close());
  $("#team").addEventListener("click", (event) => { if (event.target === $("#team")) $("#team").close(); });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.detailOpen && !$("#team").open) showAll();
  });
  $("#edit").addEventListener("submit", saveLocation);
  $("#mark-charged").addEventListener("click", markCharged);
  $("#edit-device").addEventListener("change", fillEditForm);
  $("#cutoff").addEventListener("change", (event) => {
    state.cutoff = Number(event.target.value);
    try { localStorage.setItem("cutoff", String(state.cutoff)); } catch (_) { /* fine */ }
    renderAll();
  });
  $("#theme").addEventListener("click", () => {
    const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    savePref("theme", theme);
    applyTheme(theme);
    setBaseLayer();  // the plain map has a light and a dark style
    buildCharts();   // chart colors come from the theme's CSS variables
    renderAll();
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (readPref("theme", null)) return;  // the viewer picked a theme; keep it
    applyTheme(systemTheme());
    setBaseLayer();
    buildCharts();
    renderAll();
  });
  for (const button of document.querySelectorAll(".tools [data-map]")) {
    button.addEventListener("click", () => {
      savePref("map", button.dataset.map);
      applyMapType(button.dataset.map);
    });
  }
  for (const button of document.querySelectorAll(".range button")) {
    button.addEventListener("click", async () => {
      state.hours = Number(button.dataset.hours);
      for (const other of document.querySelectorAll(".range button")) {
        other.setAttribute("aria-pressed", String(other === button));
      }
      placeThumbs();
      state.endOffset = Math.min(state.endOffset, maxOffset());
      syncNow();
      await loadRange();
      renderDetail();
    });
  }
  window.addEventListener("resize", () => { renderCards(); placeThumbs(); if (isPhone()) measureBoard(); });
  placeThumbs();
  if (document.fonts) document.fonts.ready.then(placeThumbs);  // widths change once Geist loads
  $("#status").textContent = "Loading…";
  renderCards();
  refresh();
  setInterval(refresh, REFRESH_MS);
}

if (typeof document !== "undefined" && document.querySelector("#cards")) start();
if (typeof module !== "undefined") {
  module.exports = {
    gapStats, failuresInWindow, ago, fmt, median, percentRank, nearbyAt, weightAt, binCenter, binSplit, weightedDevices, percentFull, busyness, busyValue, noise,
    chargedText, liveness, mergeReadings, withBreaks, binLabels, bucketAverage, smoothingMs,
  };
}
