import Decimal from "decimal.js";
import type { Role } from "../sec/roles.ts";
import type { ReturnsView } from "./view.ts";

/** A group shows numbers only with at least this many signals at a horizon. */
export const MIN_N = 10;

/** What the card needs from a signal row: all of it stored (score, cluster membership, role from the filing, returns). */
export interface CheckRow {
  score: number;
  inCluster: boolean;
  /** The signal carries the stored superinvestor badge (new signals only, so older ones count as "not"). */
  superinvestor: boolean;
  role: Role;
  returns: ReturnsView | null;
}

export interface CheckCell {
  /** Signals with an `ok` return at this horizon. */
  n: number;
  tooFew: boolean;
  /** Median excess over the benchmark in percentage points (a decimal string), null when too few. */
  median: string | null;
  /** Signals with excess > 0, null when too few. */
  beat: number | null;
}

export interface CheckGroup {
  label: string;
  cells: Record<number, CheckCell>;
}

const GROUPS: { label: string; test: (r: CheckRow) => boolean }[] = [
  { label: "Score ≥ 10", test: (r) => r.score >= 10 },
  { label: "Score 6–9", test: (r) => r.score >= 6 && r.score <= 9 },
  { label: "Score ≤ 5", test: (r) => r.score <= 5 },
  { label: "In a cluster", test: (r) => r.inCluster },
  { label: "Not in a cluster", test: (r) => !r.inCluster },
  { label: "Superinvestor-held", test: (r) => r.superinvestor },
  { label: "Not superinvestor-held", test: (r) => !r.superinvestor },
  { label: "CEO or CFO", test: (r) => r.role === "CEO" || r.role === "CFO" },
  { label: "Other roles", test: (r) => r.role !== "CEO" && r.role !== "CFO" },
  { label: "All", test: () => true },
];

/** The median of decimal strings: the middle one, or the mean of the two middle ones. */
export function median(values: string[]): string {
  const v = values.map((x) => new Decimal(x)).sort((a, b) => a.cmp(b));
  const mid = v.length >> 1;
  const m = (v.length % 2 ? v[mid] : v[mid - 1].plus(v[mid]).div(2)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  return m.isZero() ? "0.0000" : m.toFixed(4); // never "-0.0000"
}

/**
 * Does the score mean anything? For each group and horizon, from `ok` rows only: how many signals, the median excess
 * over the benchmark, and how many beat it. Median, not mean: one outlier should not decide it. Groups with fewer than
 * MIN_N signals at a horizon show no numbers. Reads only stored values and takes no date, so a signal's group never
 * changes because time passes (cluster membership comes from txn_date windows saved with the score).
 */
export function scoreCheck(rows: CheckRow[], horizons: number[] = [30, 90]): CheckGroup[] {
  return GROUPS.map((g) => {
    const members = rows.filter(g.test);
    const cells: Record<number, CheckCell> = {};
    for (const days of horizons) {
      const excess = members.flatMap((r) => {
        const h = r.returns?.horizons.find((x) => x.days === days);
        return h?.status === "ok" && h.excessPp !== null ? [h.excessPp] : [];
      });
      const tooFew = excess.length < MIN_N;
      cells[days] = {
        n: excess.length,
        tooFew,
        median: tooFew ? null : median(excess),
        beat: tooFew ? null : excess.filter((x) => new Decimal(x).gt(0)).length,
      };
    }
    return { label: g.label, cells };
  });
}

/** `62% (8/13)`. */
export const fmtBeat = (beat: number, n: number): string => `${Math.round((beat / n) * 100)}% (${beat}/${n})`;
