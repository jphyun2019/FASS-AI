// Run with: node --test web/
const test = require("node:test");
const assert = require("node:assert");
const { gapStats, ago, fmt } = require("./app.js");

const reading = (seq, minutes, interval_s = 300) => ({ seq, ts: minutes * 60_000, interval_s });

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

test("ago and fmt", () => {
  assert.strictEqual(ago(null), "never");
  assert.strictEqual(ago(0, 30_000), "30 s ago");
  assert.strictEqual(ago(0, 600_000), "10 min ago");
  assert.strictEqual(ago(0, 7_200_000), "2 h ago");
  assert.strictEqual(fmt(-41.23, 1), "-41.2");
  assert.strictEqual(fmt(undefined), "–");
});
