import Decimal from "decimal.js";
import type { EnrichmentRow } from "../enrich/store.ts";
import { LIMITS } from "./format.ts";

/** The parts of the valuation line, each in the exact shape `isValuationLine` recognises. */
const PART = /^(P\/E (\d+(\.\d)?|n\/m)( \((\d+(\.\d)?|n\/m) at buy\)| at buy)?|P\/B \d+(\.\d)?|\d+% (above|below) 200-DMA|52w \d+%)$/;

/** True when `line` is a valuation line (all its " · " parts match), so a rendered body is never given a second one. */
export const isValuationLine = (line: string): boolean => line.split(" · ").every((p) => PART.test(p));

export const hasValuationLine = (body: string): boolean => body.split("\n").some(isValuationLine);

const dec = (v: string, dp: number) => new Decimal(v).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp);

/**
 * `P/E 14.2 (12.8 at buy) · 8% below 200-DMA · 52w 31%`: only the parts available, null when none is. A negative
 * EPS reads `n/m`. Public market data only: no names, amounts or holdings.
 */
export function valuationLine(e: EnrichmentRow): string | null {
  const reason = (f: string) => e.reasons.fields[f];
  const pe = (v: string | null, f: string) => (v !== null ? dec(v, 1) : reason(f) === "eps_not_meaningful" ? "n/m" : null);
  const now = pe(e.peTtm, "pe_ttm");
  const buy = pe(e.peAtInsiderPrice, "pe_at_insider_price");
  const parts: string[] = [];
  if (now !== null) parts.push(`P/E ${now}${buy !== null ? ` (${buy} at buy)` : ""}`);
  else if (buy !== null) parts.push(`P/E ${buy} at buy`);
  if (e.pctVsDma !== null) {
    const pct = new Decimal(e.pctVsDma);
    parts.push(`${dec(pct.abs().toString(), 0)}% ${pct.gte(0) ? "above" : "below"} 200-DMA`);
  }
  if (e.pos52w !== null) parts.push(`52w ${dec(e.pos52w, 0)}%`);
  return parts.length ? parts.join(" · ") : null;
}

/**
 * Add the valuation line after the score line. If the body would pass the Pushover limit, the score breakdown is
 * shortened first (down to `Score N`), then the body is clipped; the title is never touched.
 */
export function withValuationLine(body: string, line: string, max = LIMITS.message): string {
  const lines = body.split("\n");
  const at = lines.findIndex((l) => l.startsWith("Score "));
  const insertAt = at === -1 ? lines.length : at + 1;
  if (at !== -1) {
    const used = lines.reduce((n, l, i) => n + (i === at ? 0 : l.length), 0) + line.length + lines.length; // + newlines
    const room = max - used;
    const score = lines[at];
    if (score.length > room) {
      const bare = /^Score -?\d+/.exec(score)?.[0] ?? "Score";
      lines[at] = room > bare.length ? `${score.slice(0, room - 1)}…` : bare;
    }
  }
  lines.splice(insertAt, 0, line);
  const out = lines.join("\n");
  return out.length <= max ? out : `${out.slice(0, max - 1)}…`;
}
