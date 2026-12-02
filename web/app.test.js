// Run with: node --test web/app.test.js
const test = require("node:test");
const assert = require("node:assert");
const {
  gapStats, failuresInWindow, ago, fmt, median, percentRank, nearbyAt, busyness, noise,
  liveness, mergeReadings, withBreaks, binLabels, bucketAverage, smoothingMs,
} = require("./app.js");

const reading = (seq, minutes, interval_s = 300) => ({ seq, ts: minutes * 60_000, interval_s });

const EDGES = [-40, -45, -50, -55, -60, -65, -70, -75, -80, -85, -90, -95, -100];
// 1 device per bin: 14 bins, so 14 devices, 7 at or above -70.
const binned = (ts, extra = {}) => ({
  ts, valid: true,
  ble: { total: 14, strong: 7, rssi_threshold: -70, rssi_edges: EDGES, rssi_counts: Array(14).fill(1), ...extra },
});

test("no gaps when seq is consecutive", () => {
  assert.deepStrictEqual(gapStats([reading(1, 0), reading(2, 5), reading(3, 10)]), { count: 3, gaps: 0, missed: 0 });
});

test("a jump in seq is a gap, and missed readings are counted", () => {
  const stats = gapStats([reading(1, 0), reading(2, 5), reading(5, 20), reading(6, 25), reading(8, 35)]);
  assert.deepStrictEqual(stats, { count: 5, gaps: 2, missed: 3 });
});

test("order of input does not matter", () => {
  assert.strictEqual(gapStats([reading(5, 20), reading(1, 0), reading(2, 5)]).missed, 2);
});

test("seq going backwards is a reset, not a gap", () => {
  assert.deepStrictEqual(gapStats([reading(900, 0), reading(0, 5), reading(1, 10)]), { count: 3, gaps: 0, missed: 0 });
});

test("a jump far larger than the elapsed time allows is a restart, not a gap", () => {
  assert.strictEqual(gapStats([reading(10, 0), reading(5_000_000, 5)]).gaps, 0);
});

test("buffered readings delivered late leave no gap", () => {
  // seq 3 was uploaded after seq 4, but its ts (arrival minus age_s) puts it in order.
  assert.strictEqual(gapStats([reading(2, 5), reading(4, 15), reading(3, 10)]).gaps, 0);
});

test("upload failures count only the rise within the window", () => {
  const f = (ts, n) => ({ ts, sys: { upload_failures: n } });
  assert.strictEqual(failuresInWindow([f(1, 6), f(2, 6), f(3, 6)]), 0);  // old failures from before the window
  assert.strictEqual(failuresInWindow([f(1, 6), f(2, 7), f(3, 9)]), 3);
  assert.strictEqual(failuresInWindow([f(3, 9), f(1, 6), f(2, 7)]), 3);  // order does not matter
  assert.strictEqual(failuresInWindow([f(1, 6), f(2, 0), f(3, 2)]), 2);  // restart, then 2 new failures
  assert.strictEqual(failuresInWindow([f(1, 6), f(2, 1)]), 1);           // restart with 1 failure already
  assert.strictEqual(failuresInWindow([]), 0);
});

test("ago and fmt", () => {
  assert.strictEqual(ago(null), "never");
  assert.strictEqual(ago(0, 30_000), "30 s ago");
  assert.strictEqual(ago(0, 600_000), "10 min ago");
  assert.strictEqual(ago(0, 7_200_000), "2 h ago");
  assert.strictEqual(fmt(-41.23, 1), "-41.2");
  assert.strictEqual(fmt(undefined), "–");
});

test("median and percentRank", () => {
  assert.strictEqual(median([]), null);
  assert.strictEqual(median([5, 1, 3]), 3);
  assert.strictEqual(median([4, 1, 3, 2]), 2.5);
  assert.strictEqual(percentRank(5, []), null);
  assert.strictEqual(percentRank(5, [1, 2, 3, 4]), 1);
  assert.strictEqual(percentRank(0, [1, 2, 3, 4]), 0);
  assert.strictEqual(percentRank(2, [1, 2, 3, 4]), 0.375);  // one below, one tie counted as half
});

test("nearbyAt sums the bins down to the cutoff", () => {
  const r = binned(0);
  assert.strictEqual(nearbyAt(r, -40), 1);
  assert.strictEqual(nearbyAt(r, -70), 7);
  assert.strictEqual(nearbyAt(r, -100), 13);
});

test("nearbyAt falls back to strong only at the board's own threshold", () => {
  const old = { ble: { total: 10, strong: 4, rssi_threshold: -70 } };  // firmware 0.1.0, no bins
  assert.strictEqual(nearbyAt(old, -70), 4);
  assert.strictEqual(nearbyAt(old, -80), null);
  assert.strictEqual(nearbyAt(binned(0), -72), null);                  // not a bin edge
  assert.strictEqual(nearbyAt(binned(0, { rssi_counts: [1, 2] }), -40), null);  // malformed bins
  assert.strictEqual(nearbyAt({}, -70), null);
});

test("busyness says Learning until there are a few hours of history", () => {
  const readings = [0, 30, 60].map((m) => binned(m * 60_000));
  const b = busyness(readings, -70);
  assert.strictEqual(b.label, "Learning");
  assert.strictEqual(b.level, 0);
  assert.strictEqual(b.current, 7);
  assert.strictEqual(busyness([], -70).label, "No data");
});

test("busyness ranks the smoothed current value against the spot's history", () => {
  // 4 hours of quiet (1 device nearby), then three busy readings.
  const readings = [];
  for (let m = 0; m <= 240; m += 10) {
    readings.push(binned(m * 60_000, { rssi_counts: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], total: 1, strong: 1 }));
  }
  for (const m of [250, 252, 254]) {
    readings.push(binned(m * 60_000, { rssi_counts: [9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], total: 9, strong: 9 }));
  }
  const busy = busyness(readings, -70);
  assert.strictEqual(busy.current, 9);
  assert.strictEqual(busy.label, "Very busy");
  // One spike is smoothed away by the median of the last three.
  readings.splice(-2, 2);
  readings.push(binned(256 * 60_000, { rssi_counts: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], total: 1, strong: 1 }));
  readings.push(binned(258 * 60_000, { rssi_counts: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], total: 1, strong: 1 }));
  assert.strictEqual(busyness(readings, -70).current, 1);
});

test("noise ignores the -120 dBFS a failed microphone reports", () => {
  const s = (m, avg) => ({ ts: m * 60_000, sound: { avg_dbfs: avg } });
  assert.strictEqual(noise([s(0, -120), s(1, -120)]).label, "No sound data");
  const quiet = [];
  for (let m = 0; m <= 240; m += 10) quiet.push(s(m, -50));
  quiet.push(s(250, -120), s(252, -30), s(254, -30), s(256, -30));
  assert.strictEqual(noise(quiet).label, "Louder than usual");
});

test("liveness: live, then delayed, then offline", () => {
  const now = 10_000_000;
  assert.strictEqual(liveness(now - 100_000, 120, now), "live");
  assert.strictEqual(liveness(now - 600_000, 120, now), "delayed");
  assert.strictEqual(liveness(now - 3_600_000, 120, now), "offline");
  assert.strictEqual(liveness(null, 120, now), "offline");
});

test("mergeReadings dedupes by ts, keeps late arrivals, and trims old ones", () => {
  const a = [{ ts: 1 }, { ts: 2 }, { ts: 4 }];
  const b = [{ ts: 3, late: true }, { ts: 4, v: 2 }, { ts: 5 }];
  const m = mergeReadings(a, b, 2);
  assert.deepStrictEqual(m.map((r) => r.ts), [2, 3, 4, 5]);
  assert.strictEqual(m[1].late, true);
  assert.strictEqual(m[2].v, 2);  // the newer copy wins
});

test("withBreaks inserts a null across long gaps", () => {
  const pts = [{ x: 0, y: 1 }, { x: 100, y: 2 }, { x: 1000, y: 3 }];
  const out = withBreaks(pts, 300);
  assert.strictEqual(out.length, 4);
  assert.strictEqual(out[2].y, null);
});

test("binLabels", () => {
  const labels = binLabels([-40, -45, -50]);
  assert.deepStrictEqual(labels, ["≥ -40", "-45 to -41", "-50 to -46", "< -50"]);
});

test("bucketAverage averages points per bucket and skips nulls", () => {
  const pts = [{ x: 0, y: 2 }, { x: 50, y: 4 }, { x: 100, y: null }, { x: 150, y: 9 }, { x: 420, y: 1 }];
  assert.deepStrictEqual(bucketAverage(pts, 100), [
    { x: 50, y: 3 },    // 0..99: (2 + 4) / 2
    { x: 150, y: 9 },   // 100..199: the null is skipped
    { x: 450, y: 1 },   // 400..499; 200..399 has nothing, so it is left out
  ]);
  assert.strictEqual(bucketAverage(pts, 0), pts);  // no smoothing
  assert.deepStrictEqual(bucketAverage([{ x: 0, y: null }], 100), []);
});

test("longer ranges smooth more", () => {
  const steps = [1, 2, 6, 24, 168].map(smoothingMs);
  assert.strictEqual(steps[0], 0);
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i] > steps[i - 1]);
});
