import { test } from "node:test";
import assert from "node:assert/strict";
import { annualize, chipPeriod, fmtCompact, fmtRate, fundingToBars, longShare, statsToBars } from "../src/indicators/chipmath.ts";
import { cleanChips, DEFAULT_CHIPS } from "../src/settings/chips.ts";

test("picks the largest statistics period that divides the chart's", () => {
  assert.deepEqual(chipPeriod("1m", 60), { period: "5m", sec: 300 });
  assert.deepEqual(chipPeriod("5m", 300), { period: "5m", sec: 300 });
  assert.deepEqual(chipPeriod("45m", 2700), { period: "15m", sec: 900 });
  assert.deepEqual(chipPeriod("4H", 14400), { period: "4H", sec: 14400 });
  assert.deepEqual(chipPeriod("8Hutc", 28800), { period: "4H", sec: 14400 });
  assert.deepEqual(chipPeriod("1Dutc", 86400), { period: "1Dutc", sec: 86400 });
  assert.deepEqual(chipPeriod("1Wutc", 604800), { period: "1Wutc", sec: 604800 });
  assert.deepEqual(chipPeriod("12H", 43200), { period: "12H", sec: 43200 });
  assert.deepEqual(chipPeriod("7m", 420), { period: "5m", sec: 300 });
});

test("a bar gets the row that had ended by its close", () => {
  const H = 3600;
  const pts = [0, 1, 2, 3].map((k) => ({ time: k * H, value: 10 + k }));
  assert.deepEqual(statsToBars([0, H, 2 * H, 3 * H], H, pts, H, (p) => p.value), [10, 11, 12, 13]);
  assert.deepEqual(statsToBars([0], 4 * H, pts, H, (p) => p.value), [13]);
  const q = 900;
  assert.deepEqual(statsToBars([H - q, H, H + 3 * q], q, pts, H, (p) => p.value), [10, 10, 11]);
  assert.deepEqual(statsToBars([-2 * H, 20 * H], H, pts, H, (p) => p.value), [null, null]);
});

test("funding as a yearly rate and on the bars", () => {
  const E = 8 * 3600;
  const pts = [0, 1, 2, 3].map((k) => ({ time: k * E, value: 0.0001 }));
  const y = annualize(pts);
  assert.ok(Math.abs(y[0] - 0.1095) < 1e-9 && Math.abs(y[3] - 0.1095) < 1e-9);
  assert.ok(Math.abs(annualize([{ time: 0, value: 0.0001 }, { time: 3600, value: 0.0001 }])[1] - 0.876) < 1e-9);
  const vals = [1, 2, 3, 4];
  assert.deepEqual(fundingToBars([0], 86400, pts, vals), [3]);
  assert.deepEqual(fundingToBars([E - 3600, E, E + 3600], 3600, pts, vals), [2, 2, 2]);
  assert.deepEqual(fundingToBars([-7200], 3600, pts, vals), [null]);
  assert.deepEqual(fundingToBars([10 * 86400], 3600, pts, vals), [null]);
});

test("numbers as the legends write them", () => {
  assert.equal(fmtCompact(1861742466), "1.86B");
  assert.equal(fmtCompact(29987.52), "29.99K");
  assert.equal(fmtCompact(2500000), "2.50M");
  assert.equal(fmtCompact(812.46), "812.5");
  assert.equal(fmtCompact(0.012345), "0.0123");
  assert.equal(fmtRate(0.1234, true), "+12.3%");
  assert.equal(fmtRate(-0.0001, false), "-0.0100%");
  assert.equal(Math.round(longShare(3) * 100), 75);
});

test("settings come back valid", () => {
  assert.deepEqual(cleanChips(undefined), DEFAULT_CHIPS);
  const c = cleanChips({ oi: { on: true, usd: false, color: "#123456" }, ls: { on: "yes", color: "red" }, fund: { yearly: false } });
  assert.deepEqual(c.oi, { on: true, usd: false, color: "#123456" });
  assert.deepEqual(c.ls, { ...DEFAULT_CHIPS.ls, on: false });
  assert.equal(c.fund.yearly, false);
});
