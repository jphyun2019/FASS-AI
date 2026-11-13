// Base URL of the deployed API (the ApiUrl output of scripts/deploy.sh).
const API_BASE = "https://ahkyaf9fl7.execute-api.us-east-1.amazonaws.com";

const REFRESH_MS = 60_000;
const HEALTH_WINDOW_H = 24;
const MAX_READINGS = 5000;

const state = {
  devices: [],
  health: {},          // device_id -> { count, gaps, missed }
  selected: null,
  hours: 6,
  hideInvalid: false,
  readings: [],        // for the selected device and range
  truncated: false,
};
const charts = {};
const $ = (selector) => document.querySelector(selector);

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
    node.append(child);
  }
  return node;
}

async function getJson(path) {
  const response = await fetch(API_BASE + path);
  if (!response.ok) throw new Error(`${path} returned ${response.status}`);
  return response.json();
}

function readingsPath(deviceId, hours) {
  const from = Date.now() - hours * 3600_000;
  return `/v1/devices/${encodeURIComponent(deviceId)}/readings?from=${from}&limit=${MAX_READINGS}&include_invalid=true`;
}

// ---------- rendering ----------

function renderOverview() {
  const body = $("#overview tbody");
  body.replaceChildren();
  if (!state.devices.length) {
    body.append(el("tr", {}, el("td", { class: "empty", colspan: "7", text: "No devices have uploaded yet." })));
    return;
  }
  for (const d of state.devices) {
    const latest = d.latest || {};
    const ble = latest.ble || {}, sound = latest.sound || {};
    const seen = el("td", { text: ago(d.last_seen) });
    if (d.stale) seen.append(el("span", { class: "badge", text: "⚠ stale" }));
    const select = () => selectDevice(d.device_id);
    body.append(el("tr", { "aria-selected": String(d.device_id === state.selected), onclick: select }, [
      el("td", {}, el("button", { class: "row-button", type: "button", text: d.device_id })),
      el("td", { text: d.location || "(not set)", class: d.location ? "" : "muted" }),
      seen,
      el("td", { class: "num", text: fmt(ble.total) }),
      el("td", { class: "num", text: fmt(ble.strong) }),
      el("td", { class: "num", text: fmt(sound.avg_dbfs, 1) }),
      el("td", { class: "num", text: fmt(sound.background_dbfs, 1) }),
    ]));
  }
}

function renderHealth() {
  const body = $("#health tbody");
  body.replaceChildren();
  for (const d of state.devices) {
    const h = state.health[d.device_id];
    const latest = d.latest || {};
    const sys = latest.sys || {};
    body.append(el("tr", {}, [
      el("td", {}, el("code", { text: d.device_id })),
      el("td", { class: "num", text: h ? String(h.count) : "–" }),
      el("td", { class: "num" + (h && h.gaps ? " bad" : ""), text: h ? String(h.gaps) : "–" }),
      el("td", { class: "num" + (h && h.missed ? " bad" : ""), text: h ? String(h.missed) : "–" }),
      el("td", { class: "num", text: fmt(sys.wifi_rssi) }),
      el("td", { class: "num", text: fmt(sys.awake_ms) }),
      el("td", { class: "num" + (sys.upload_failures ? " bad" : ""), text: fmt(sys.upload_failures) }),
      el("td", { text: latest.fw || "–" }),
    ]));
  }
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function makeChart(canvasId, series) {
  const text = cssVar("--text-2"), grid = cssVar("--grid"), critical = cssVar("--critical");
  const valid = (ctx) => !ctx.raw || ctx.raw.valid;
  return new Chart($(canvasId), {
    type: "scatter",
    data: {
      datasets: series.map((s) => ({
        label: s.label,
        data: [],
        showLine: true,
        borderColor: cssVar(s.color),
        borderWidth: 2,
        pointStyle: (ctx) => (valid(ctx) ? "circle" : "crossRot"),
        pointRadius: (ctx) => (valid(ctx) ? (ctx.dataset.data.length > 150 ? 0 : 3) : 7),
        pointHoverRadius: 6,
        pointBackgroundColor: cssVar(s.color),
        pointBorderColor: (ctx) => (valid(ctx) ? cssVar(s.color) : critical),
        pointBorderWidth: (ctx) => (valid(ctx) ? 1 : 2.5),
      })),
    },
    options: {
      animation: false,
      maintainAspectRatio: false,
      interaction: { mode: "nearest", axis: "x", intersect: false },
      scales: {
        x: {
          type: "linear",
          grid: { color: grid },
          ticks: {
            color: text, maxTicksLimit: 7,
            callback: (value) => tickLabel(value),
          },
        },
        y: { grid: { color: grid }, ticks: { color: text } },
      },
      plugins: {
        legend: { position: "bottom", labels: { color: cssVar("--text"), usePointStyle: true, boxHeight: 7 } },
        tooltip: {
          callbacks: {
            title: (items) => new Date(items[0].raw.x).toLocaleString(),
            label: (item) => `${item.dataset.label}: ${item.raw.y}`,
            footer: (items) => {
              const raw = items[0].raw;
              return raw.valid ? "" : `Flagged invalid: ${raw.flags.join(", ")}`;
            },
          },
        },
      },
    },
  });
}

function tickLabel(ms) {
  const date = new Date(ms);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return state.hours > 24 ? `${date.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}` : time;
}

const CHART_SERIES = {
  ble: [
    { label: "Total", color: "--series-1", value: (r) => r.ble.total },
    { label: "Strong (at or above threshold)", color: "--series-2", value: (r) => r.ble.strong },
    { label: "Random address type", color: "--series-3", value: (r) => r.ble.random_addr },
  ],
  sound: [
    { label: "Average", color: "--series-1", value: (r) => r.sound.avg_dbfs },
    { label: "Background", color: "--series-2", value: (r) => r.sound.background_dbfs },
    { label: "Peak", color: "--series-3", value: (r) => r.sound.peak_dbfs },
  ],
};

function buildCharts() {
  for (const name of Object.keys(CHART_SERIES)) {
    if (charts[name]) charts[name].destroy();
    charts[name] = makeChart(`#chart-${name}`, CHART_SERIES[name]);
  }
}

function renderDetail() {
  const device = state.devices.find((d) => d.device_id === state.selected);
  $("#detail").hidden = !device;
  if (!device) return;

  $("#detail-name").textContent = device.location ? `${device.location} (${device.device_id})` : device.device_id;
  const shown = state.hideInvalid ? state.readings.filter((r) => r.valid) : state.readings;
  const invalid = state.readings.filter((r) => !r.valid).length;
  $("#detail-count").textContent =
    `${shown.length} readings shown` + (invalid ? `, ${invalid} flagged invalid` : "") +
    (state.truncated ? `. Only the most recent ${MAX_READINGS} in this range are loaded.` : "");

  for (const [name, series] of Object.entries(CHART_SERIES)) {
    series.forEach((s, i) => {
      charts[name].data.datasets[i].data = shown.map((r) => ({
        x: r.ts, y: s.value(r), valid: r.valid, flags: r.flags || [],
      }));
    });
    charts[name].update();
  }

  $("#raw").textContent = device.latest ? JSON.stringify(device.latest, null, 2) : "No reading yet.";
  const id = encodeURIComponent(device.device_id);
  $("#csv-device").href = `${API_BASE}/v1/readings.csv?device_id=${id}&include_invalid=true`;
  $("#csv-all").href = `${API_BASE}/v1/readings.csv?include_invalid=true`;
}

function fillEditForm() {
  const device = state.devices.find((d) => d.device_id === state.selected);
  const form = $("#edit");
  for (const name of ["location", "building", "lat", "lon", "notes"]) {
    form.elements[name].value = device && device[name] != null ? device[name] : "";
  }
  form.elements.key.value = "";
}

// ---------- data flow ----------

async function loadSelected() {
  if (!state.selected) return;
  const data = await getJson(readingsPath(state.selected, state.hours));
  state.readings = data.readings;
  state.truncated = data.truncated;
}

async function refresh() {
  const status = $("#status");
  try {
    state.devices = (await getJson("/v1/devices")).devices;
    if (!state.devices.some((d) => d.device_id === state.selected)) {
      state.selected = state.devices.length ? state.devices[0].device_id : null;
      fillEditForm();
    }
    const [, ...windows] = await Promise.all([
      loadSelected(),
      ...state.devices.map((d) => getJson(readingsPath(d.device_id, HEALTH_WINDOW_H))),
    ]);
    state.devices.forEach((d, i) => { state.health[d.device_id] = gapStats(windows[i].readings); });
    renderOverview();
    renderHealth();
    renderDetail();
    status.className = "";
    status.textContent = `Updated ${new Date().toLocaleTimeString()}. Refreshes every ${REFRESH_MS / 1000} s.`;
  } catch (error) {
    status.className = "error";
    status.textContent = `Could not load data: ${error.message}`;
  }
}

async function selectDevice(deviceId) {
  if (deviceId === state.selected) return;
  state.selected = deviceId;
  state.readings = [];
  fillEditForm();
  renderOverview();
  try {
    await loadSelected();
  } catch (error) {
    $("#status").className = "error";
    $("#status").textContent = `Could not load data: ${error.message}`;
  }
  renderDetail();
}

async function saveLocation(event) {
  event.preventDefault();
  const form = event.target, result = $("#edit-result");
  const body = {};
  for (const name of ["location", "building", "notes"]) {
    body[name] = form.elements[name].value.trim() || null;
  }
  for (const name of ["lat", "lon"]) {
    const text = form.elements[name].value.trim();
    body[name] = text === "" ? null : Number(text);
    if (Number.isNaN(body[name])) {
      result.className = "bad";
      result.textContent = `${name === "lat" ? "Latitude" : "Longitude"} must be a number.`;
      return;
    }
  }
  const key = form.elements.key.value;
  form.elements.key.value = "";  // never kept after the request is built
  try {
    const response = await fetch(`${API_BASE}/v1/devices/${encodeURIComponent(state.selected)}`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-api-key": key },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(response.status === 401 ? "Wrong admin key." : data.message);
    result.className = "muted";
    result.textContent = "Saved.";
    await refresh();
  } catch (error) {
    result.className = "bad";
    result.textContent = `Not saved. ${error.message}`;
  }
}

function start() {
  buildCharts();
  $("#refresh").addEventListener("click", refresh);
  $("#edit").addEventListener("submit", saveLocation);
  $("#hide-invalid").addEventListener("change", (event) => {
    state.hideInvalid = event.target.checked;
    renderDetail();
  });
  for (const button of document.querySelectorAll(".segmented button")) {
    button.addEventListener("click", async () => {
      state.hours = Number(button.dataset.hours);
      for (const other of document.querySelectorAll(".segmented button")) {
        other.setAttribute("aria-pressed", String(other === button));
      }
      await loadSelected().catch(() => {});
      renderDetail();
    });
  }
  // Chart colours come from CSS variables, so rebuild when the theme flips.
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    buildCharts();
    renderDetail();
  });
  refresh();
  setInterval(refresh, REFRESH_MS);
}

if (typeof document !== "undefined" && document.querySelector("#overview")) start();
if (typeof module !== "undefined") module.exports = { gapStats, ago, fmt };
