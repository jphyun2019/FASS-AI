// Run with: node --test web/app.test.js
const test = require("node:test");
const assert = require("node:assert");
const {
  gapStats, failuresInWindow, ago, fmt, median, percentRank, nearbyAt, weightAt, binCenter, binSplit, weightedDevices, percentFull, busyness, busyValue, noise,
  chargedText, liveness, mergeReadings, withBreaks, binLabels, bucketAverage, smoothingMs,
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

test("last charged shows when and how long ago, or a dash", () => {
  assert.strictEqual(chargedText(null), "–");
  assert.strictEqual(chargedText(undefined), "–");
  assert.match(chargedText(0, 7_200_000), /\(2 h ago\)$/);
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

const CAL = {
  status: "ready", edges: [-60, -70], baseline: [1, 0, 12], threshold: -65, width_db: 4, devices_at_max: 25.6066,
  percent_at_max: 90,
};
const at = (counts) => ({ ts: 0, ble: { rssi_edges: [-60, -70], rssi_counts: counts, strong: 7, rssi_threshold: -70 } });

test("weighting matches the backend's example", () => {
  // backend/tests/test_calibration.py checks the same numbers.
  assert.ok(Math.abs(weightedDevices(at([10, 10, 10]), CAL) - 12.8033) < 1e-3);
  assert.ok(Math.abs(percentFull(at([10, 10, 10]), CAL) - 45) < 0.01);
});

test("a device at the cutoff counts half, closer ones more", () => {
  assert.strictEqual(weightAt(CAL.threshold, CAL), 0.5);
  assert.ok(weightAt(-45, CAL) > 0.99 && weightAt(-85, CAL) < 0.01);
  assert.deepStrictEqual([0, 1, 2].map((i) => binCenter([-60, -70], i)), [-57.5, -65, -72.5]);
});

test("the signal bars split into what counts and what does not", () => {
  const reading = at([10, 10, 10]);
  const split = binSplit(reading.ble, CAL);
  const total = (xs) => xs.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total(split.counted) - weightedDevices(reading, CAL)) < 1e-9);  // blue adds up to busyness
  assert.deepStrictEqual(split.counted.map((c, i) => Math.round(c + split.rest[i])), [9, 10, 0]);  // baseline removed
  const plain = binSplit(reading.ble, undefined);
  assert.deepStrictEqual([plain.counted, plain.rest, plain.weighted], [[10, 10, 10], [0, 0, 0], false]);
  const waiting = binSplit(reading.ble, { status: "needs_max", edges: [-60, -70], baseline: [1, 0, 12] });
  assert.deepStrictEqual([waiting.counted, waiting.weighted, waiting.baselineRemoved], [[9, 10, 0], false, true]);
  assert.deepStrictEqual(binSplit(undefined, CAL).counted, []);
});

test("percentages stay between 0 and 100", () => {
  assert.strictEqual(percentFull(at([0, 0, 5]), CAL), 0);      // below the baseline
  assert.strictEqual(percentFull(at([500, 0, 0]), CAL), 100);  // above the max
});

test("no percentage without a usable calibration", () => {
  for (const cal of [undefined, null, { status: "needs_max" }, { ...CAL, edges: [-60, -75] }]) {
    assert.strictEqual(percentFull(at([10, 10, 10]), cal), null);
  }
  const b = busyness([at([10, 10, 10])], { status: "needs_max" });
  assert.deepStrictEqual([b.label, b.level, b.percent, b.current], ["Not calibrated", 0, null, 20]);
  assert.strictEqual(busyValue(b), "20");
  assert.strictEqual(busyValue(b, "offline"), "–");
  assert.strictEqual(busyness([], CAL).label, "No data");
});

test("busyness is the median of the last three readings, as a percentage", () => {
  const spike = busyness([at([10, 10, 10]), at([500, 0, 0]), at([12, 10, 10])], CAL);
  assert.ok(spike.percent > 50 && spike.percent < 55);
  assert.strictEqual(spike.label, "Filling");
  assert.strictEqual(busyness([at([0, 0, 0])], CAL).label, "Empty");
  assert.strictEqual(busyness([at([500, 0, 0])], CAL).label, "Packed");
});

test("levels follow the percentage as shown, and packed is above 90", () => {
  const levelAt = (percent) => busyness([at([10, 10, 10])], { ...CAL, devices_at_max: weightedDevices(at([10, 10, 10]), CAL) * 90 / percent, percent_at_max: 90 });
  const name = (p) => levelAt(p).label;
  assert.deepStrictEqual([0.001, 19, 20, 49, 50, 74, 75, 90, 91, 100].map((p) => p < 1 ? "Empty" : name(p)),
    ["Empty", "Empty", "Available", "Available", "Filling", "Filling", "Full", "Full", "Packed", "Packed"]);
  assert.strictEqual(name(90.4), "Full");    // shows 90%
  assert.strictEqual(name(90.6), "Packed");  // shows 91%
});

test("noise ignores the -120 dBFS a failed microphone reports", () => {
  const s = (m, avg) => ({ ts: m * 60_000, sound: { avg_dbfs: avg } });
  assert.strictEqual(noise([s(0, -120), s(1, -120)]).label, "No sound data");
  const quiet = [];
  for (let m = 0; m <= 240; m += 10) quiet.push(s(m, -50));
  quiet.push(s(250, -120), s(252, -30), s(254, -30), s(256, -30));
  assert.strictEqual(noise(quiet).label, "Louder than usual");
});

test("noise leaves out excluded times", () => {
  const s = (m, avg) => ({ ts: m * 60_000, sound: { avg_dbfs: avg } });
  const readings = [];
  for (let m = 0; m < 240; m += 5) readings.push(s(m, -40));     // a loud event
  for (let m = 240; m < 480; m += 10) readings.push(s(m, -60));  // then a normal night
  readings.push(s(480, -50), s(482, -50), s(484, -50));
  assert.strictEqual(noise(readings).label, "Usual");
  assert.strictEqual(noise(readings, [{ from: 0, to: 240 * 60_000 }]).label, "Louder than usual");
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

test("noise ignores estimated sound when judging usual", () => {
  const hour = 3_600_000;
  const real = Array.from({ length: 40 }, (_, i) => ({ ts: i * hour / 4, sound: { avg_dbfs: -60 } }));
  const loudEstimates = Array.from({ length: 40 }, (_, i) => ({ ts: (10 + i / 4) * hour, imputed: true, sound: { avg_dbfs: -30 } }));
  const now = [0, 1, 2].map((i) => ({ ts: 21 * hour + i * 120_000, sound: { avg_dbfs: -50 } }));
  assert.strictEqual(noise([...real, ...loudEstimates, ...now]).label, "Louder than usual");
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
