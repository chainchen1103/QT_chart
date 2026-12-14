// A fixed range volume profile: how much traded at each price over a span of bars. Pure (no DOM), unit-tested in
// tests/vp.test.ts.
//
// Each bar's volume is spread evenly over its range, from its low to its high, so a row gets the part of the bar
// that lies in it (the chart only has the bars, not each trade; TradingView spreads it the same way when it has no
// smaller bars). Volume of a bar that closed at or above its open counts as up, the rest as down.

export type ProfileBar = { time: number; open: number; high: number; low: number; close: number; volume: number };

export type Profile = {
  /** Lowest low and highest high of the bars, and the height of a row. */
  lo: number;
  hi: number;
  step: number;
  /** Per row, from the bottom: volume of rising and of falling bars. */
  up: number[];
  down: number[];
  total: number;
  /** The row with the most volume (point of control), and the value area: rows lo..hi (inclusive) around it
   *  holding `va` % of the volume. */
  poc: number;
  vaLo: number;
  vaHi: number;
  /** How many bars it is made of. */
  bars: number;
};

/** The middle price of row k. */
export const rowPrice = (p: Profile, k: number) => p.lo + (k + 0.5) * p.step;

/**
 * The profile of the bars that start from t0 to t1 (UTC seconds, either order), or null with no bar or no volume
 * there. `rows` price rows, `va` the value area in % (70 as usual).
 */
export function volumeProfile(bars: readonly ProfileBar[], t0: number, t1: number, rows: number, va: number): Profile | null {
  const from = Math.min(t0, t1);
  const to = Math.max(t0, t1);
  const n = Math.max(1, Math.round(rows));
  let i0 = lowerBound(bars, from);
  let lo = Infinity;
  let hi = -Infinity;
  let count = 0;
  for (let i = i0; i < bars.length && bars[i].time <= to; i++) {
    const b = bars[i];
    if (!(b.volume > 0) || !Number.isFinite(b.low) || !Number.isFinite(b.high)) continue;
    lo = Math.min(lo, b.low);
    hi = Math.max(hi, b.high);
    count++;
  }
  if (!count) return null;
  const step = hi > lo ? (hi - lo) / n : 1;
  const up = new Array<number>(n).fill(0);
  const down = new Array<number>(n).fill(0);
  const rowOf = (p: number) => Math.min(n - 1, Math.max(0, Math.floor((p - lo) / step)));
  for (i0 = lowerBound(bars, from); i0 < bars.length && bars[i0].time <= to; i0++) {
    const b = bars[i0];
    if (!(b.volume > 0) || !Number.isFinite(b.low) || !Number.isFinite(b.high)) continue;
    const side = b.close >= b.open ? up : down;
    const span = b.high - b.low;
    if (!(span > 0)) {
      side[rowOf(b.close)] += b.volume;
      continue;
    }
    const k0 = rowOf(b.low);
    const k1 = rowOf(b.high);
    for (let k = k0; k <= k1; k++) {
      const r0 = lo + k * step;
      const overlap = Math.min(b.high, r0 + step) - Math.max(b.low, r0);
      if (overlap > 0) side[k] += (b.volume * overlap) / span;
    }
  }
  const tot = (k: number) => up[k] + down[k];
  let total = 0;
  let poc = 0;
  for (let k = 0; k < n; k++) {
    total += tot(k);
    if (tot(k) > tot(poc)) poc = k;
  }
  // the value area: from the POC, take the busier of the next row above and below until it holds va %
  const want = (total * Math.min(100, Math.max(0, va))) / 100;
  let vaLo = poc;
  let vaHi = poc;
  let got = tot(poc);
  while (got < want && (vaLo > 0 || vaHi < n - 1)) {
    const below = vaLo > 0 ? tot(vaLo - 1) : -1;
    const above = vaHi < n - 1 ? tot(vaHi + 1) : -1;
    if (above >= below) got += tot(++vaHi);
    else got += tot(--vaLo);
  }
  return { lo, hi: hi > lo ? hi : lo + step, step, up, down, total, poc, vaLo, vaHi, bars: count };
}

/** First bar starting at or after t. */
function lowerBound(bars: readonly ProfileBar[], t: number): number {
  let a = 0;
  let b = bars.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (bars[m].time < t) a = m + 1;
    else b = m;
  }
  return a;
}
