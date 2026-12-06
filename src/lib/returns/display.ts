import Decimal from "decimal.js";
import type { HorizonView, ReturnsView } from "./view.ts";
import type { ReturnReason } from "./types.ts";

/** Plain words for each unavailable reason (UI tooltips; prism-mcp words them its own way). */
export const RETURN_REASON_TEXT: Record<ReturnReason, string> = {
  no_price_ticker: "no price ticker for this issuer",
  not_found: "the price provider has no data for this ticker",
  out_of_range: "filed more than 395 days ago, outside the price cache",
  no_bars_after: "the stock stopped trading before this horizon",
  missing_bar: "no price on a needed date (a trading halt, or a listing after the filing)",
};

/** `+4.2` / `-1.3` / `0.0`: one decimal, half up, signed; a value that rounds to zero is plain `0.0`, never `-0.0`. */
function rounded1(v: string): Decimal {
  const d = new Decimal(v).toDecimalPlaces(1, Decimal.ROUND_HALF_UP);
  return d.isZero() ? new Decimal(0) : d;
}
const signed1 = (v: string): string => {
  const d = rounded1(v);
  return d.isZero() ? "0.0" : `${d.gt(0) ? "+" : "-"}${d.abs().toFixed(1)}`;
};

/** Excess in percentage points, from the 1-decimal rounded value (the colour uses the same value, so they agree). */
export const fmtExcess = (pp: string): string => signed1(pp);

export const MUTED = "text-muted-foreground";
export const excessClass = (pp: string): string => {
  const d = rounded1(pp);
  return d.gt(0) ? "text-emerald-400" : d.lt(0) ? "text-red-400" : MUTED;
};

/** A price return as a signed percent with one decimal, `+6.1%`. */
export const fmtReturn = (pct: string): string => `${signed1(pct)}%`;

export interface Cell {
  text: string;
  className: string;
  title: string;
}

/** The first close after the filing is not in the price data yet, so there is no base date and no target date. */
export const WAITING_FOR_BASE = "waiting for the first close after the filing";

/** `waiting for 2026-09-16`, or the first-close wording while the base date is not known. */
export const waitingText = (r: Pick<ReturnsView, "baseDate">, h: Pick<HorizonView, "targetDate">): string =>
  r.baseDate === null || h.targetDate === null ? WAITING_FOR_BASE : `waiting for ${h.targetDate}`;

/** Why a signal has no returns at all. */
export const notEligibleText = (s: { planKind: string | null; roundTrip: boolean }): string =>
  s.planKind ? "plan purchase: no returns" : s.roundTrip ? "round trip: no returns" : "no returns row yet";

export function returnsTitle(r: ReturnsView, h: HorizonView): string {
  if (h.status !== "ok" || h.retPct === null || h.benchRetPct === null || h.excessPp === null) return "";
  const bench = r.benchmark ?? "benchmark";
  return `${h.days}d price return ${fmtReturn(h.retPct)} vs ${bench} ${fmtReturn(h.benchRetPct)} (${fmtExcess(h.excessPp)} pp); base ${r.baseDate ?? "?"}, price date ${h.priceDate ?? "?"}; price return, dividends excluded`;
}

/** What a Signals-table cell (or a short summary) shows for one horizon. `…` waiting, `—` unavailable or not eligible. */
export function horizonCell(r: ReturnsView | null, days: number, s: { planKind: string | null; roundTrip: boolean }): Cell {
  if (!r) return { text: "—", className: MUTED, title: notEligibleText(s) };
  const h = r.horizons.find((x) => x.days === days);
  if (!h) return { text: "—", className: MUTED, title: `no ${days}-day row` };
  if (h.status === "ok" && h.excessPp !== null) return { text: fmtExcess(h.excessPp), className: excessClass(h.excessPp), title: returnsTitle(r, h) };
  if (h.status === "pending") return { text: "…", className: MUTED, title: waitingText(r, h) };
  return { text: "—", className: MUTED, title: h.reason ? RETURN_REASON_TEXT[h.reason] : "unavailable" };
}
