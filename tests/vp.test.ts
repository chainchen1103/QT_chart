import { test } from "node:test";
import assert from "node:assert/strict";
import { rowPrice, volumeProfile } from "../src/drawings/vp.ts";
import { cleanDrawings, cleanVpStyle, DEFAULT_VP_STYLE } from "../src/settings/model.ts";

const bar = (time: number, low: number, high: number, volume: number, up = true) => ({
  time, low, high, volume, open: up ? low : high, close: up ? high : low,
});
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("spreads each bar's volume over its range", () => {
  // 0..10 in 10 rows; a bar over 0..10 puts 1 in each, a bar over 4..6 puts 5 in rows 4 and 5
  const p = volumeProfile([bar(0, 0, 10, 10), bar(60, 4, 6, 10, false)], 0, 60, 10, 70)!;
  assert.equal(p.lo, 0);
  assert.equal(p.hi, 10);
  near(p.step, 1);
  assert.deepEqual(p.up, new Array(10).fill(1));
  assert.deepEqual(p.down, [0, 0, 0, 0, 5, 5, 0, 0, 0, 0]);
  near(p.total, 20);
  assert.ok(p.poc === 4 || p.poc === 5);
  assert.equal(p.bars, 2);
  near(rowPrice(p, 0), 0.5);
});

test("only the bars in the range, either way round", () => {
  const bars = [bar(0, 0, 1, 5), bar(60, 10, 11, 5), bar(120, 20, 21, 5)];
  const a = volumeProfile(bars, 120, 60, 4, 70)!;
  assert.equal(a.lo, 10);
  assert.equal(a.hi, 21);
  assert.equal(a.bars, 2);
  assert.equal(volumeProfile(bars, 200, 300, 4, 70), null);
  assert.equal(volumeProfile([bar(0, 1, 2, 0)], 0, 0, 4, 70), null);
});

test("the value area grows from the POC toward the busier side", () => {
  // rows: 1, 2, 10, 4, 3 → POC row 2; 70% of 20 = 14: 10 + 4 (above) = 14
  const vols = [1, 2, 10, 4, 3];
  const bars = vols.map((v, k) => bar(k * 60, k, k + 1, v));
  const p = volumeProfile(bars, 0, 240, 5, 70)!;
  assert.equal(p.poc, 2);
  assert.deepEqual([p.vaLo, p.vaHi], [2, 3]);
  const all = volumeProfile(bars, 0, 240, 5, 100)!;
  assert.deepEqual([all.vaLo, all.vaHi], [0, 4]);
});

test("a flat bar goes into one row", () => {
  const p = volumeProfile([bar(0, 0, 10, 10), bar(60, 5, 5, 7)], 0, 60, 10, 70)!;
  near(p.up[5], 1 + 7);
});

test("saved profiles come back valid", () => {
  assert.deepEqual(cleanVpStyle(undefined), DEFAULT_VP_STYLE);
  const s = cleanVpStyle({ rows: 500, va: 68, width: 50, up: "#000000", right: true, showPoc: false });
  assert.equal(s.rows, DEFAULT_VP_STYLE.rows);
  assert.equal(s.va, 68);
  assert.equal(s.width, 50);
  assert.equal(s.up, "#000000");
  assert.equal(s.right, true);
  assert.equal(s.showPoc, false);
  const [d] = cleanDrawings([{ id: "v1", kind: "vp", a: { t: 0, p: 1 }, b: { t: 600, p: 2 }, style: { rows: 40 } }]);
  assert.equal(d.kind, "vp");
  assert.equal(d.kind === "vp" && d.style.rows, 40);
});
