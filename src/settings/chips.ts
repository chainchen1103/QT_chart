// 籌碼 panes under the chart: open interest, the share of accounts long, and funding. What is saved for each,
// the defaults, and the check that turns whatever was saved into valid settings. Pure.

export type OiConf = { on: boolean; usd: boolean; color: string };
/** `share`: the share of accounts long (70%), otherwise OKX's ratio of long accounts to short ones (2.38). */
export type LsConf = { on: boolean; share: boolean; color: string };
/** `yearly`: each rate as a yearly one, otherwise as settled. */
export type FundConf = { on: boolean; yearly: boolean; up: string; down: string };
export type ChipSettings = { oi: OiConf; ls: LsConf; fund: FundConf };
export type ChipKind = keyof ChipSettings;
/** Top to bottom. */
export const CHIP_KINDS: ChipKind[] = ["oi", "ls", "fund"];

export const DEFAULT_CHIPS: ChipSettings = {
  oi: { on: false, usd: true, color: "#26c6da" },
  ls: { on: false, share: true, color: "#ffa726" },
  fund: { on: false, yearly: true, up: "#26a69a", down: "#ef5350" },
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const color = (v: unknown, fallback: string) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : fallback);
const flag = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

export function cleanChips(raw: unknown): ChipSettings {
  const r = isObj(raw) ? raw : {};
  const part = (k: ChipKind) => (isObj(r[k]) ? (r[k] as Record<string, unknown>) : {});
  const D = DEFAULT_CHIPS;
  const o = part("oi");
  const l = part("ls");
  const f = part("fund");
  return {
    oi: { on: o.on === true, usd: flag(o.usd, D.oi.usd), color: color(o.color, D.oi.color) },
    ls: { on: l.on === true, share: flag(l.share, D.ls.share), color: color(l.color, D.ls.color) },
    fund: { on: f.on === true, yearly: flag(f.yearly, D.fund.yearly), up: color(f.up, D.fund.up), down: color(f.down, D.fund.down) },
  };
}
