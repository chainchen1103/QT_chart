// 籌碼 laid onto the chart's bars: which OKX statistics period a chart timeframe uses, each bar's value as it was
// known when that bar closed, funding as a yearly rate, and the numbers as the legends write them. Pure (no DOM),
// unit-tested in tests/chips.test.ts.

/** A row from OKX (src-tauri/src/chips.rs): start of its period, or the funding settlement; UTC seconds. */
export type ChipPoint = { time: number; value: number; usd?: number };

/** OKX's statistics periods on UTC boundaries, largest first, and the two on Hong Kong boundaries. */
const STAT_PERIODS: [string, number][] = [
  ["1Wutc", 604800], ["3Dutc", 259200], ["2Dutc", 172800], ["1Dutc", 86400], ["12Hutc", 43200], ["6Hutc", 21600],
  ["4H", 14400], ["2H", 7200], ["1H", 3600], ["30m", 1800], ["15m", 900], ["5m", 300],
];
const HK: Record<string, number> = { "6H": 21600, "12H": 43200 };
/** OKX keeps this many rows of each period. */
export const STAT_KEEP = 1440;
const YEAR = 365 * 86400;

/** The statistics period for a chart timeframe: the largest that divides it, 5 minutes for anything shorter. */
export function chipPeriod(bar: string, sec: number): { period: string; sec: number } {
  if (HK[bar]) return { period: bar, sec: HK[bar] };
  for (const [period, s] of STAT_PERIODS) if (s <= sec && sec % s === 0) return { period, sec: s };
  return { period: "5m", sec: 300 };
}

/**
 * Each chart bar's value: the newest row whose period had ended by the bar's close (a row's value is the one at
 * the end of its period; the newest row is the value now). Null before the first row and where OKX has a gap of
 * more than two periods.
 */
export function statsToBars(times: ArrayLike<number>, chartSec: number, pts: readonly ChipPoint[], psec: number, pick: (p: ChipPoint) => number | null): (number | null)[] {
  const out: (number | null)[] = new Array(times.length).fill(null);
  const stale = 2 * Math.max(psec, chartSec);
  let j = -1;
  for (let i = 0; i < times.length; i++) {
    const target = times[i] + chartSec - psec;
    while (j + 1 < pts.length && pts[j + 1].time <= target) j++;
    if (j >= 0 && target - pts[j].time <= stale) out[i] = pick(pts[j]);
  }
  return out;
}

/** Funding as a yearly rate: each settled rate times the settlements a year has at its interval (the gap to the
 *  one before; the first takes the next gap; 8 hours when there is only one). */
export function annualize(pts: readonly ChipPoint[]): number[] {
  return pts.map((p, k) => {
    const gap = k > 0 ? p.time - pts[k - 1].time : pts.length > 1 ? pts[1].time - p.time : 8 * 3600;
    const interval = Math.min(Math.max(gap, 3600), 8 * 3600); // OKX settles every 1 to 8 hours
    return (p.value * YEAR) / interval;
  });
}

/**
 * Funding on the chart's bars: the average of the rates settled during a bar (from just after its start to its
 * close), or the last settled one before it for bars with none, for up to a day. `values`: one per row, as the
 * pane shows them (yearly or per settlement).
 */
export function fundingToBars(times: ArrayLike<number>, chartSec: number, pts: readonly ChipPoint[], values: readonly number[]): (number | null)[] {
  const out: (number | null)[] = new Array(times.length).fill(null);
  let j = 0; // first row after the bar's start
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    while (j < pts.length && pts[j].time <= t) j++;
    let sum = 0;
    let n = 0;
    for (let k = j; k < pts.length && pts[k].time <= t + chartSec; k++) {
      sum += values[k];
      n++;
    }
    if (n) out[i] = sum / n;
    else if (j > 0 && t - pts[j - 1].time <= 86400) out[i] = values[j - 1];
  }
  return out;
}

/** The share of accounts long, from OKX's long / short account ratio. */
export const longShare = (ratio: number) => ratio / (1 + ratio);

/** 1.86B, 29.99K, 812.5, 0.0123. */
export function fmtCompact(v: number): string {
  const a = Math.abs(v);
  const sign = v < 0 ? "-" : "";
  if (a >= 1e9) return `${sign}${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${sign}${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${sign}${(a / 1e3).toFixed(2)}K`;
  if (a >= 100) return `${sign}${a.toFixed(1)}`;
  if (a >= 1) return `${sign}${a.toFixed(2)}`;
  return a === 0 ? "0" : `${sign}${Number(a.toPrecision(3))}`;
}

/** A rate as a percentage with its sign: +12.3% (yearly), +0.0100% (per settlement). */
export const fmtRate = (v: number, yearly: boolean) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(yearly ? 1 : 4)}%`;
