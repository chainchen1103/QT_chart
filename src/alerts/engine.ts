// Price alerts: when one goes off. Pure functions (no DOM, no Tauri), unit-tested in tests/alerts.test.ts.
//
// Prices arrive as snapshots of the current 1-minute bar. Between two snapshots the price passed through every
// level from the old close to the new one, and through any new high or low the bar made in between (prices
// move continuously), so a level counts as touched when it lies in that range: nothing is missed between
// updates. Drawings are read where the chart draws them: sloped lines at the start of the current bar of the
// timeframe the alert was made on, continued past their last point (as TradingView does); rectangles and Fib
// levels from their left edge on, whatever their width; positions from their entry time on. Channels as their
// lines (sloped ones continued, as trend lines), or as the space between their lower and upper line.

import {
  bandLines, fibPrice, fmtLevel, lowerUpper, positionDir, priceOnLine, rewardRisk, secondLine, widthLine, type Anchor, type Line2,
} from "../drawings/geometry.ts";
import type { ChannelDrawing, Drawing, DrawKind, FibSettings } from "../settings/model.ts";
import { tfSec } from "../core/timeframes.ts";
import { oneShot, REARM_SEC, type Alert, type AlertCond, type BoxCond, type IndTarget, type LevelCond, type TradeStage } from "./model.ts";
import { onPrices } from "../indicators/specs.ts";
import type { Num } from "../indicators/osc.ts";

export type Snapshot = { time: number; high: number; low: number; close: number };
/** The range the price covered since the previous snapshot; `from` is null the first time (no side known). */
export type Move = { from: number | null; lo: number; hi: number; price: number };

/** What the price did since `prev`; null for a stale snapshot (an older bar). */
export function moveSince(prev: Snapshot | null, c: Snapshot): Move | null {
  if (!prev) return { from: null, lo: c.close, hi: c.close, price: c.close };
  if (c.time < prev.time) return null;
  let lo = Math.min(prev.close, c.close);
  let hi = Math.max(prev.close, c.close);
  if (c.time > prev.time) {
    // a new bar: everything it traded so far came after the old close
    lo = Math.min(lo, c.low);
    hi = Math.max(hi, c.high);
  } else {
    if (c.low < prev.low) lo = Math.min(lo, c.low);
    if (c.high > prev.high) hi = Math.max(hi, c.high);
  }
  return { from: prev.close, lo, hi, price: c.close };
}

const WEEK = 604800;
const MONDAY = 4 * 86400; // 1970-01-05 was a Monday: weekly bars start on Mondays (UTC)

/** Start of the bar of `sec` seconds that holds time t. */
export function barStart(t: number, sec: number): number {
  if (!(sec > 0)) return t;
  const off = sec === WEEK ? MONDAY : 0;
  return Math.floor((t - off) / sec) * sec + off;
}

export type Level = { name: string; price: number };
/** What an alert watches at a moment: price levels, a price zone, a time, or a trade. */
export type Shape =
  | { type: "levels"; levels: Level[] }
  | { type: "box"; top: number; bottom: number; name?: string }
  | { type: "time"; t: number }
  | { type: "trade"; entry: number; stop: number; target: number };

const lineAt = (a: Anchor, b: Anchor, t: number) => a.p + ((b.p - a.p) * (t - a.t)) / (b.t - a.t);

/** A channel's lines at time t, continued past its ends: [lower, upper] and the lines between or beyond them that
 *  it shows (its middle line, its lines in proportion to its width), each with its name. */
function channelAt(d: ChannelDrawing, t: number, name: string): { lo: number; up: number; lines: { name: string; price: number }[] } {
  const pair: [Line2, Line2] = d.kind === "regression"
    ? bandLines(d.a, d.b, (d.fit?.sd ?? 0) * d.style.dev)
    : [[d.a, d.b], secondLine(d.kind, d.a, d.b, d.c)];
  const [lo, up] = lowerUpper(pair[0], pair[1]);
  const at = (l: Line2) => priceOnLine(l[0], l[1], t);
  const lines = [{ name: `${name}下緣`, price: at(lo) }, { name: `${name}上緣`, price: at(up) }];
  if (d.style.middle) lines.push({ name: d.kind === "regression" ? "迴歸線" : `${name}中線`, price: at(widthLine(lo, up, 0.5)) });
  for (const l of d.style.levels) if (l.on) lines.push({ name: `${name} ${fmtLevel(l.value)}`, price: at(widthLine(lo, up, l.value)) });
  return { lo: at(lo), up: at(up), lines };
}

/**
 * A drawing as an alert sees it at time `now` (UTC seconds), for an alert made on timeframe `tf` with condition
 * `cond` (a channel is its lines, or with 進入 / 離開 the space between them). null when it isn't there: starts
 * later, a ray pointing left, a line standing straight up, a Fib with every level off.
 */
export function shapeAt(
  d: Drawing, now: number, tf: string, fib: FibSettings, name: (k: DrawKind) => string, cond?: AlertCond,
): Shape | null {
  const t = barStart(now, tfSec(tf));
  const first = Math.min(d.a.t, d.b.t);
  const one = (price: number): Shape => ({ type: "levels", levels: [{ name: name(d.kind), price }] });
  switch (d.kind) {
    case "hline":
    case "cross":
      return one(d.a.p);
    case "hray":
      return now >= d.a.t ? one(d.a.p) : null;
    case "vline":
      return { type: "time", t: d.a.t };
    case "trend":
    case "info":
    case "angle":
      return d.a.t === d.b.t || now < first ? null : one(lineAt(d.a, d.b, t));
    case "ray":
      return d.b.t <= d.a.t || now < d.a.t ? null : one(lineAt(d.a, d.b, t));
    case "extended":
      return d.a.t === d.b.t ? null : one(lineAt(d.a, d.b, t));
    case "rect":
      return now < first ? null : { type: "box", top: Math.max(d.a.p, d.b.p), bottom: Math.min(d.a.p, d.b.p) };
    case "vp":
      return null;
    case "fib": {
      if (now < first) return null;
      const levels = fib.levels
        .filter((l) => l.on)
        .map((l) => ({ name: `Fib ${fmtLevel(l.value)}`, price: fibPrice(d.a, d.b, l.value, fib.reverse) }));
      return levels.length ? { type: "levels", levels } : null;
    }
    case "position":
      return now < d.a.t ? null : { type: "trade", entry: d.a.p, stop: d.b.p, target: d.target };
    case "channel":
    case "regression":
    case "flat":
    case "disjoint": {
      if (d.a.t === d.b.t || now < first) return null;
      const c = channelAt(d, t, name(d.kind));
      if (cond === "enter" || cond === "exit") return { type: "box", top: Math.max(c.lo, c.up), bottom: Math.min(c.lo, c.up), name: name(d.kind) };
      return { type: "levels", levels: c.lines };
    }
  }
}

/** What an alert watches now; "gone" when its drawing was deleted. */
export function targetShape(
  a: Alert, find: (id: string) => Drawing | undefined, now: number, fib: FibSettings, name: (k: DrawKind) => string,
): Shape | null | "gone" {
  if (a.target.kind === "price") return { type: "levels", levels: [{ name: "", price: a.target.price }] };
  if (a.target.kind === "indicator") return null; // its line's values come from the bars: see indicatorStep
  const d = find(a.target.id);
  return d ? shapeAt(d, now, a.tf, fib, name, a.cond) : "gone";
}

export type AlertEvent =
  | { type: "level"; cond: LevelCond; name: string; price: number }
  | { type: "box"; cond: BoxCond; top: number; bottom: number; name?: string }
  | { type: "time"; t: number }
  | { type: "entry"; price: number }
  | { type: "exit"; how: "stop" | "target"; price: number; r: number }
  | { type: "ind"; text: string };

export type Outcome = { events: AlertEvent[]; stage?: TradeStage };
const NONE: Outcome = { events: [] };
const inRange = (p: number, m: Move) => m.lo <= p && p <= m.hi;

export function levelHit(level: number, cond: LevelCond, m: Move): boolean {
  if (m.from == null) return false;
  if (cond === "up") return m.from < level && m.hi >= level;
  if (cond === "down") return m.from > level && m.lo <= level;
  return inRange(level, m);
}

/** What one alert does on one move at time `now` (UTC seconds). */
export function evaluate(a: Alert, shape: Shape | null, m: Move, now: number): Outcome {
  if (!a.on || !shape) return NONE;
  if (a.repeat === "every" && !oneShot(a.cond) && a.fired != null && now - a.fired < REARM_SEC) return NONE;
  switch (shape.type) {
    case "levels": {
      const cond = a.cond;
      if (cond !== "touch" && cond !== "up" && cond !== "down") return NONE;
      const events: AlertEvent[] = shape.levels
        .filter((l) => levelHit(l.price, cond, m))
        .map((l) => ({ type: "level", cond, name: l.name, price: l.price }));
      return { events };
    }
    case "box": {
      const cond = a.cond;
      if (m.from == null || (cond !== "enter" && cond !== "exit")) return NONE;
      const was = m.from >= shape.bottom && m.from <= shape.top;
      const hit = cond === "enter" ? !was && m.hi >= shape.bottom && m.lo <= shape.top : was && (m.lo < shape.bottom || m.hi > shape.top);
      return hit ? { events: [{ type: "box", cond, top: shape.top, bottom: shape.bottom, ...(shape.name ? { name: shape.name } : {}) }] } : NONE;
    }
    case "time":
      // only a time still ahead when the alert was made
      return a.cond === "time" && now >= shape.t && a.created < shape.t ? { events: [{ type: "time", t: shape.t }] } : NONE;
    case "trade":
      return a.cond === "trade" ? tradeStep(a.stage ?? "wait", shape, m) : NONE;
  }
}

/**
 * A position: the entry first, then whichever of stop and take-profit the price reaches first; the stop when
 * one move reaches both (the worse case, as the chart's settlement does). In the move that fills the entry the
 * stop counts only when the price came from the take-profit side, so it went through the entry to the stop.
 */
export function tradeStep(stage: TradeStage, s: { entry: number; stop: number; target: number }, m: Move): Outcome {
  if (stage === "done" || m.from == null) return NONE;
  const stopOut = (): AlertEvent => ({ type: "exit", how: "stop", price: s.stop, r: -1 });
  if (stage === "wait") {
    if (!inRange(s.entry, m)) return NONE;
    const dir = positionDir(s.entry, s.stop);
    const cameFromProfitSide = dir === 1 ? m.from >= s.entry : m.from <= s.entry;
    if (cameFromProfitSide && inRange(s.stop, m)) return { events: [{ type: "entry", price: s.entry }, stopOut()], stage: "done" };
    return { events: [{ type: "entry", price: s.entry }], stage: "open" };
  }
  if (inRange(s.stop, m)) return { events: [stopOut()], stage: "done" };
  if (inRange(s.target, m)) {
    return { events: [{ type: "exit", how: "target", price: s.target, r: rewardRisk(s.entry, s.stop, s.target) }], stage: "done" };
  }
  return NONE;
}

/** Entry, stop and take-profit as one string: when they change, a position alert starts over. */
export const tradeSig = (s: { entry: number; stop: number; target: number }) => `${s.entry}|${s.stop}|${s.target}`;

/** One line for an event, e.g. "向上突破 78,500.0", "碰到趨勢線（77,950.2）", "倉位止盈（78,482.8，+2.50R）". */
export function describe(e: AlertEvent, fmt: (p: number) => string, fmtTime: (t: number) => string): string {
  switch (e.type) {
    case "level": {
      const verb = e.cond === "up" ? "向上突破" : e.cond === "down" ? "向下跌破" : e.name ? "碰到" : "觸及";
      return e.name ? `${verb}${e.name}（${fmt(e.price)}）` : `${verb} ${fmt(e.price)}`;
    }
    case "box":
      return `${e.cond === "enter" ? "進入" : "離開"}${e.name ?? "矩形"}（${fmt(e.bottom)}～${fmt(e.top)}）`;
    case "time":
      return `到了垂直線的時間（${fmtTime(e.t)}）`;
    case "entry":
      return `倉位進場（${fmt(e.price)}）`;
    case "exit":
      return e.how === "stop" ? `倉位止損（${fmt(e.price)}，−1R）` : `倉位止盈（${fmt(e.price)}，+${e.r.toFixed(2)}R）`;
    case "ind":
      return e.text;
  }
}

// ----------------------------------------------------------------------------- indicator lines
/**
 * What an indicator alert watches on each bar: its line minus what it is compared with (the number, its other
 * line, or for a line on the prices the close minus the line), so the line crosses that where this crosses 0.
 */
export function signalOf(t: IndTarget, lines: Record<string, Num[]>, closes: readonly number[]): Num[] {
  const own = lines[t.line] ?? [];
  if (t.value != null) {
    const v = t.value;
    return own.map((x) => (x == null ? null : x - v));
  }
  if (t.other) {
    const o = lines[t.other] ?? [];
    return own.map((x, i) => (x == null || o[i] == null ? null : x - o[i]!));
  }
  return own.map((x, i) => (x == null ? null : closes[i] - x));
}

/** Went from `from` to `to` across 0 in the way the condition asks (touch: either way, or onto it). */
export function crossed(cond: LevelCond, from: Num, to: Num): boolean {
  if (from == null || to == null) return false;
  return levelHit(0, cond, { from, lo: Math.min(from, to), hi: Math.max(from, to), price: to });
}

/**
 * One indicator alert on one update of its bars. `sig` is signalOf on the bars (the last one still forming),
 * `line` its line's values, `newBar` true when a bar of its timeframe just closed, `prev` the signal it saw last
 * time (undefined: none yet, so it only looks: a cross from before the alert was made, or before the app opened,
 * never sets it off, as with a price alert), `m` the price's move (lines on the prices are crossed as
 * the price moves, with its highs and lows in between, like a price alert). With `close` only a bar that closed
 * counts, against the one before it. Returns whether it goes off, and the signal to remember.
 */
export function indicatorStep(
  a: Alert, t: IndTarget, sig: readonly Num[], line: readonly Num[], newBar: boolean, prev: Num | undefined, m: Move | null, now: number,
): { hit: boolean; next: Num } {
  const n = sig.length;
  const to = n ? sig[n - 1] : null;
  const cond = a.cond;
  if (!a.on || (cond !== "touch" && cond !== "up" && cond !== "down")) return { hit: false, next: to };
  if (a.repeat === "every" && a.fired != null && now - a.fired < REARM_SEC) return { hit: false, next: to };
  if (a.close) return { hit: newBar && n >= 3 && crossed(cond, sig[n - 3], sig[n - 2]), next: to };
  if (onPrices(t.spec)) {
    const v = n ? line[n - 1] : null;
    return { hit: v != null && m != null && levelHit(v, cond, m), next: to };
  }
  return { hit: prev !== undefined && crossed(cond, prev, to), next: to };
}
