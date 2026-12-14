// Settings of the 籌碼 panes: open interest, accounts long, funding. Each change is applied and saved at once.

import type { Setting } from "../../core/setting.ts";
import { DEFAULT_CHIPS, type ChipKind, type ChipSettings } from "../../settings/chips.ts";
import { checkbox, colorInput, el, labelled, lbl, textButton } from "../dom.ts";
import { togglePopover } from "../popover.ts";

const TITLE: Record<ChipKind, string> = { oi: "未平倉量", ls: "做多帳戶", fund: "資金費率" };
const ABOUT: Record<ChipKind, string> = {
  oi: "合約還沒平倉的總量，OKX 每 5 分鐘更新",
  ls: "淨多帳戶占全部帳戶的比例，不看部位大小",
  fund: "多方付給空方為正，每次結算一根",
};
const NOTE: Record<ChipKind, string> = {
  oi: "OKX 只保留最近 1,440 筆，5 分鐘約 5 天",
  ls: "OKX 只保留最近 1,440 筆，5 分鐘約 5 天",
  fund: "OKX 只保留最近三個月",
};

/** A choice of two, as a drop-down like the other settings windows. */
function pick(value: boolean, yes: string, no: string, onChange: (v: boolean) => void): HTMLSelectElement {
  const sel = el("select");
  sel.append(new Option(yes, "1", false, value), new Option(no, "0", false, !value));
  sel.onchange = () => onChange(sel.value === "1");
  return sel;
}

export function toggleChipPanel(kind: ChipKind, anchor: HTMLElement, chips: Setting<ChipSettings>) {
  const patch = (p: Record<string, unknown>) => {
    const all = chips.get();
    chips.set({ ...all, [kind]: { ...all[kind], ...p } });
  };
  togglePopover(anchor, "below", TITLE[kind], (body, rerender) => {
    const s = chips.get();
    body.append(el("div", "pop-note", ABOUT[kind]));
    const row = (...items: HTMLElement[]) => {
      const r = el("div", "pop-row");
      r.append(...items);
      body.append(r);
    };
    row(labelled(checkbox(s[kind].on, "", (v) => patch({ on: v })), "顯示"));
    switch (kind) {
      case "oi":
        row(lbl("單位"), pick(s.oi.usd, "美元", "幣", (v) => patch({ usd: v })), lbl("顏色"), colorInput(s.oi.color, (v) => patch({ color: v })));
        break;
      case "ls":
        row(lbl("顯示"), pick(s.ls.share, "做多占比", "多空比", (v) => patch({ share: v })), lbl("顏色"), colorInput(s.ls.color, (v) => patch({ color: v })));
        break;
      case "fund":
        row(lbl("顯示"), pick(s.fund.yearly, "年化", "每次結算", (v) => patch({ yearly: v })));
        row(lbl("正"), colorInput(s.fund.up, (v) => patch({ up: v })), lbl("負"), colorInput(s.fund.down, (v) => patch({ down: v })));
        break;
    }
    body.append(el("div", "pop-note", NOTE[kind]));
    const foot = el("div", "pop-foot");
    foot.append(el("span", "spacer"), textButton("恢復預設", "link-btn", () => {
      patch({ ...DEFAULT_CHIPS[kind], on: chips.get()[kind].on });
      rerender();
    }));
    body.append(foot);
  });
}
