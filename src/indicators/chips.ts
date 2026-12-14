// 籌碼 panes under the chart: open interest, the share of accounts long (or OKX's long / short ratio) and
// funding, each in a pane of its own with a legend at its top. The rows come from OKX's statistics (getChips),
// loaded back as far as the chart's bars go (OKX keeps 1,440 rows of each period and three months of funding)
// and the newest page again every minute. Refreshed with the other indicators.

import { HistogramSeries, LineSeries, LineStyle, LineType, type IChartApi, type IPriceLine, type ISeriesApi, type UTCTimestamp } from "lightweight-charts";
import { getChips, type ChipName } from "../core/api.ts";
import { tfLabel } from "../core/timeframes.ts";
import { hexToRgba } from "../drawings/geometry.ts";
import { CHIP_KINDS, type ChipKind, type ChipSettings } from "../settings/chips.ts";
import { el } from "../ui/dom.ts";
import { annualize, chipPeriod, fmtCompact, fmtRate, fundingToBars, longShare, STAT_KEEP, statsToBars, type ChipPoint } from "./chipmath.ts";
import { legendButton } from "./studies.ts";

export type ChipsHost = {
  chart: IChartApi;
  /** The chart's box: pane legends go in it, at their pane's top. */
  paneBox: HTMLElement;
  settings(): ChipSettings;
  instId(): string;
  bar(): string;
  barSec(): number;
  times(): number[];
  toChartTime(t: number): UTCTimestamp;
  gear(kind: ChipKind, at: HTMLElement): void;
  /** Panes came, went or changed size: draw the legends again. */
  moved(): void;
};

type State = "ok" | "loading" | "error" | "none";
type Feed = { points: ChipPoint[]; loading: boolean; exhausted: boolean; error: string | null; retryAt: number; fetchedAt: number };
type View = {
  kind: ChipKind;
  series: ISeriesApi<"Line"> | ISeriesApi<"Histogram">;
  values: (number | null)[];
  state: State;
  /** The period its rows are on ("" for funding), and what the values were made with. */
  period: string;
  made: string;
  level: IPriceLine | null;
  levelAt: number | null;
  legend: HTMLElement | null;
};

const NAME: Record<ChipKind, string> = { oi: "未平倉量", ls: "做多帳戶", fund: "資金費率" };
const STATE_TEXT: Record<State, string> = { ok: "", loading: "載入中…", error: "載入失敗，稍後重試", none: "OKX 沒有這個幣的資料" };
const PAGE = { stat: 100, funding: 400 };
const LIVE_MS = 60_000;
const RETRY_MS = 15_000;
const LEVEL_LINE = "rgba(150,150,160,0.55)";

export class Chips {
  private readonly h: ChipsHost;
  private readonly views = new Map<ChipKind, View>();
  private readonly feeds = new Map<string, Feed>();
  private inst = "";
  private gen = 0;
  private queued = false;
  private dead = false;
  private readonly resized: ResizeObserver;
  private frame = 0;

  constructor(h: ChipsHost) {
    this.h = h;
    this.resized = new ResizeObserver(() => this.moved());
    this.resized.observe(h.paneBox);
  }

  destroy() {
    this.dead = true;
    this.resized.disconnect();
    cancelAnimationFrame(this.frame);
    for (const k of [...this.views.keys()]) this.remove(k);
    this.feeds.clear();
  }

  private moved() {
    if (this.frame || !this.views.size) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.h.moved();
    });
  }

  // ------------------------------------------------------------------- refresh
  /** Settings or bars changed (`full`), or a live tick. */
  refresh(full: boolean) {
    if (this.dead) return;
    const s = this.h.settings();
    const inst = this.h.instId();
    if (inst !== this.inst) {
      this.inst = inst;
      this.gen++;
      this.feeds.clear();
      full = true;
    }
    for (const kind of CHIP_KINDS) {
      if (!s[kind].on) {
        if (this.views.has(kind)) {
          this.remove(kind);
          this.moved();
        }
        continue;
      }
      let v = this.views.get(kind);
      if (!v) {
        v = this.make(kind);
        this.views.set(kind, v);
        this.moved();
      }
      this.compute(v, s, full);
    }
  }

  /** The newest values, for AI apps and tests: each pane's, with its state. */
  snapshot(): { kind: ChipKind; state: State; value: number | null }[] {
    return [...this.views.values()].map((v) => ({ kind: v.kind, state: v.state, value: v.values[v.values.length - 1] ?? null }));
  }

  private make(kind: ChipKind): View {
    const { chart } = this.h;
    const pane = chart.panes().length; // a pane of its own, at the bottom
    const series =
      kind === "fund"
        ? chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: true }, pane)
        : chart.addSeries(LineSeries, { lineWidth: 2, priceLineVisible: false }, pane);
    series.getPane().setStretchFactor(0.2);
    return { kind, series, values: [], state: "loading", period: "", made: "", level: null, levelAt: null, legend: null };
  }

  private remove(kind: ChipKind) {
    const v = this.views.get(kind);
    if (!v) return;
    this.views.delete(kind);
    this.h.chart.removeSeries(v.series);
    v.legend?.remove();
  }

  private compute(v: View, s: ChipSettings, full: boolean) {
    const times = this.h.times();
    const chartSec = this.h.barSec();
    const fund = v.kind === "fund";
    const { period, sec: psec } = fund ? { period: "", sec: 0 } : chipPeriod(this.h.bar(), chartSec);
    v.period = period;
    const name: ChipName = v.kind === "oi" ? "oi" : v.kind === "ls" ? "ls" : "funding";
    const feed = this.feed(name, period);
    if (times.length) this.ensure(name, period, feed, times[0]);
    const made = JSON.stringify([s[v.kind], period, chartSec, this.inst]);
    if (made !== v.made) {
      v.made = made;
      full = true;
      this.style(v, s);
      // steps when the rows are on a longer period than the bars, as the other indicators on a timeframe of their own
      if (!fund) v.series.applyOptions({ lineType: psec > chartSec ? LineType.WithSteps : LineType.Simple });
    }
    if (!feed.points.length) {
      v.state = feed.exhausted ? "none" : feed.error ? "error" : "loading";
      if (v.values.length) {
        v.values = [];
        v.series.setData([]);
      }
      return;
    }
    v.state = "ok";
    let values: (number | null)[];
    if (fund) {
      const rates = s.fund.yearly ? annualize(feed.points) : feed.points.map((p) => p.value);
      values = fundingToBars(times, chartSec, feed.points, rates);
    } else if (v.kind === "oi") {
      values = statsToBars(times, chartSec, feed.points, psec, (p) => (s.oi.usd ? p.usd ?? null : p.value));
    } else {
      values = statsToBars(times, chartSec, feed.points, psec, (p) => (s.ls.share ? longShare(p.value) * 100 : p.value));
    }
    this.push(v, values, full, s);
    this.syncLevel(v, s);
  }

  private style(v: View, s: ChipSettings) {
    const fmt = this.fmt(v.kind, s);
    const priceFormat = { type: "custom" as const, minMove: 1e-8, formatter: fmt };
    if (v.kind === "fund") v.series.applyOptions({ priceFormat });
    else v.series.applyOptions({ priceFormat, color: v.kind === "oi" ? s.oi.color : s.ls.color });
  }

  /** How a value is written on the scale and in the legend. */
  private fmt(kind: ChipKind, s: ChipSettings): (x: number) => string {
    if (kind === "oi") return s.oi.usd ? (x) => `$${fmtCompact(x)}` : fmtCompact;
    if (kind === "ls") return s.ls.share ? (x) => `${x.toFixed(1)}%` : (x) => x.toFixed(2);
    return (x) => fmtRate(x, s.fund.yearly);
  }

  /** Long and short even (50% or a ratio of 1), funding at zero: a line across the pane. */
  private syncLevel(v: View, s: ChipSettings) {
    const at = v.kind === "ls" ? (s.ls.share ? 50 : 1) : v.kind === "fund" ? 0 : null;
    if (at === v.levelAt) return;
    if (v.level) v.series.removePriceLine(v.level);
    v.level = null;
    v.levelAt = at;
    if (at != null) v.level = v.series.createPriceLine({ price: at, color: LEVEL_LINE, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false, title: "" });
  }

  private point(v: View, j: number, x: number | null, s: ChipSettings) {
    const time = this.h.toChartTime(this.h.times()[j]);
    if (x == null) return { time };
    if (v.kind !== "fund") return { time, value: x };
    return { time, value: x, color: hexToRgba(x >= 0 ? s.fund.up : s.fund.down, 0.85) };
  }

  /** New values: only the newest point when that is all that changed. */
  private push(v: View, values: (number | null)[], full: boolean, s: ChipSettings) {
    const old = v.values;
    const n = values.length;
    v.values = values;
    if (!full && n > 0 && (n === old.length || n === old.length + 1)) {
      let k = 0;
      const m = Math.min(old.length, n);
      while (k < m && old[k] === values[k]) k++;
      if (k === n) return;
      if (k >= n - 1) {
        v.series.update(this.point(v, n - 1, values[n - 1], s) as never);
        return;
      }
    }
    v.series.setData(values.map((x, j) => this.point(v, j, x, s)) as never);
  }

  // ------------------------------------------------------------------- rows from OKX
  private feed(name: ChipName, period: string): Feed {
    const key = `${name}|${period}`;
    let f = this.feeds.get(key);
    if (!f) {
      f = { points: [], loading: false, exhausted: false, error: null, retryAt: 0, fetchedAt: 0 };
      this.feeds.set(key, f);
    }
    return f;
  }

  /** Rows from `from` (UTC seconds) on, as far as OKX keeps them, and the newest ones again every minute. */
  private ensure(name: ChipName, period: string, f: Feed, from: number) {
    if (f.loading || Date.now() < f.retryAt || !this.inst) return;
    const page = name === "funding" ? PAGE.funding : PAGE.stat;
    if (!f.points.length) {
      if (!f.exhausted || Date.now() - f.fetchedAt > LIVE_MS) void this.load(name, period, f, null, page);
      return;
    }
    if (Date.now() - f.fetchedAt > LIVE_MS) {
      void this.load(name, period, f, null, page);
      return;
    }
    const full = name !== "funding" && f.points.length >= STAT_KEEP;
    if (!f.exhausted && !full && f.points[0].time > from) void this.load(name, period, f, f.points[0].time * 1000, page);
  }

  private async load(name: ChipName, period: string, f: Feed, end: number | null, page: number) {
    const gen = this.gen;
    const inst = this.inst;
    f.loading = true;
    try {
      const got = await getChips(inst, name, period, end);
      if (gen !== this.gen) return;
      if (end == null) {
        f.fetchedAt = Date.now();
        if (!f.points.length) f.exhausted = got.length < page;
        const cut = got.length ? got[0].time : Infinity;
        f.points = f.points.filter((p) => p.time < cut).concat(got);
      } else {
        const first = f.points[0]?.time ?? Infinity;
        f.points = got.filter((p) => p.time < first).concat(f.points);
        if (got.length < page) f.exhausted = true;
      }
      f.error = null;
    } catch (err) {
      if (gen !== this.gen) return;
      f.error = String(err);
      f.retryAt = Date.now() + RETRY_MS;
    } finally {
      if (gen === this.gen) {
        f.loading = false;
        this.queue();
      }
    }
  }

  private queue() {
    if (this.queued || this.dead) return;
    this.queued = true;
    requestAnimationFrame(() => {
      this.queued = false;
      this.refresh(true);
      this.h.moved();
    });
  }

  // ------------------------------------------------------------------- legends
  /** Each pane's legend for chart bar i, at the top of its pane. */
  legend(i: number) {
    const s = this.h.settings();
    for (const v of this.views.values()) {
      if (!v.legend) {
        v.legend = el("div", "legend study-legend");
        this.h.paneBox.append(v.legend);
      }
      const paneEl = v.series.getPane().getHTMLElement();
      const top = paneEl ? paneEl.getBoundingClientRect().top - this.h.paneBox.getBoundingClientRect().top : 0;
      v.legend.style.top = `${Math.round(top + 4)}px`;
      const line = el("span", "ma study-line");
      line.append(el("span", "k study-name", `${this.title(v, s)} `));
      if (v.state !== "ok") line.append(el("span", "muted", STATE_TEXT[v.state] + " "));
      else {
        const x = v.values[Math.min(i, v.values.length - 1)];
        const t = el("span", "", x == null ? "— 這段沒有資料  " : `${this.fmt(v.kind, s)(x)}${this.extra(v, s)}  `);
        t.style.color = v.kind === "oi" ? s.oi.color : v.kind === "ls" ? s.ls.color : x != null && x < 0 ? s.fund.down : s.fund.up;
        line.append(t);
      }
      line.append(legendButton("gear", "設定", (b) => this.h.gear(v.kind, b)));
      v.legend.replaceChildren(line);
    }
  }

  /** "未平倉量 5分", "做多帳戶", "多空比", "資金費率 年化". */
  private title(v: View, s: ChipSettings): string {
    const name = v.kind === "ls" && !s.ls.share ? "多空比" : NAME[v.kind];
    if (v.kind === "fund") return s.fund.yearly ? `${name} 年化` : name;
    return v.period && v.period !== this.h.bar() ? `${name} ${tfLabel(v.period)}` : name;
  }

  /** The coin after open interest in coins: "29.99K BTC". */
  private extra(v: View, s: ChipSettings): string {
    if (v.kind === "oi" && !s.oi.usd) return ` ${this.inst.split("-")[0]}`;
    return "";
  }
}
