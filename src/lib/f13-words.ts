import Decimal from "decimal.js";

/**
 * Plain wording for the 13F change screens: the change in words, numbers with thousands separators, the status line of a quarter.
 * Pure functions over the reader's strings (decimal strings stay strings: no JS number touches a share count or a value).
 */

const MINUS = "\u2212";

/** `1500000` -> `1,500,000`; a fraction keeps its digits. */
export function grouped(v: string | null | undefined): string {
  if (v === null || v === undefined || v === "") return "—";
  const d = new Decimal(v);
  const [int, frac] = d.abs().toFixed().split(".");
  return `${d.isNeg() ? MINUS : ""}${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac ? `.${frac}` : ""}`;
}

export const usdWords = (v: string | null): string => (v === null ? "—" : `$${grouped(v)}`);

/** `+50.0%` / `−40.0%`; null stays a dash. */
export function pctWords(v: string | null): string {
  if (v === null) return "—";
  const d = new Decimal(v);
  return `${d.isNeg() ? MINUS : "+"}${d.abs().toFixed(1)}%`;
}

/** `7.4%`: a share of the portfolio, one decimal. */
export const shareWords = (v: string | null): string => (v === null ? "—" : `${new Decimal(v).toFixed(1)}%`);

/** `7.4% → 8.3%`: the portfolio share before and after (a dash where the position did not exist). */
export const shareMove = (prev: string | null, now: string | null): string => `${shareWords(prev)} → ${shareWords(now)}`;

interface ItemLike {
  kind: string;
  sharesChange: string | null;
}

/** The change in words: `new position`, `added 50,000 sh`, `trimmed 80,000 sh`, `exited`, `unchanged`, `not reported`. */
export function changeWords(i: ItemLike): string {
  const n = i.sharesChange === null ? "" : ` ${grouped(new Decimal(i.sharesChange).abs().toFixed())} sh`;
  switch (i.kind) {
    case "new":
      return "new position";
    case "added":
      return `added${n}`;
    case "trimmed":
      return `trimmed${n}`;
    case "exited":
      return "exited";
    case "not_reported":
      return "not reported";
    default:
      return "unchanged";
  }
}

/** `previous → now` shares. */
export const sharesMove = (prev: string | null, now: string | null): string => `${grouped(prev)} → ${grouped(now)}`;

export const CHIP_LABEL: Record<string, string> = {
  all: "All", new: "New", added: "Added", trimmed: "Trimmed", exited: "Exited", unchanged: "Unchanged", not_reported: "Not reported",
};

interface ViewLike {
  status: string;
  deadline: string | null;
  filers: { label: string; state: string }[];
}

/** The status line of a quarter: complete / partly filed n of m / 13F missing from X / no earlier 13F on file. */
export function statusLine(v: ViewLike): string {
  const expected = v.filers.filter((f) => !["retired", "ignored"].includes(f.state));
  const filed = expected.filter((f) => ["filed", "reported_elsewhere"].includes(f.state)).length;
  switch (v.status) {
    case "complete":
      return `Complete: ${filed} of ${expected.length} filers filed`;
    case "no_previous":
      return "No earlier 13F on file: nothing to compare this quarter with";
    case "filer_missing": {
      const who = v.filers.filter((f) => f.state === "missing").map((f) => f.label);
      return `13F missing from ${who.join(", ") || "a filer"}`;
    }
    default:
      return `Partly filed: ${filed} of ${expected.length} filers${v.deadline ? `, due ${v.deadline}` : ""}`;
  }
}

/** The Investors list cell: `Q3 2026: 2 new, 2 added`, with the status when there is no diff yet. */
export function latestChangesText(
  c: { period: string; counts: { new: number; added: number; trimmed: number; exited: number; notReported: number } } | null,
  quarter: (period: string) => string,
  fallback: { period: string; status: string | null } | null,
): string {
  if (c) {
    const parts = (["new", "added", "trimmed", "exited"] as const).filter((k) => c.counts[k] > 0).map((k) => `${c.counts[k]} ${k}`);
    if (c.counts.notReported > 0) parts.push(`${c.counts.notReported} not reported`);
    return `${quarter(c.period)}: ${parts.join(", ") || "no position changes"}`;
  }
  if (!fallback) return "none";
  const s = fallback.status;
  return `${quarter(fallback.period)}: ${s === "no_previous" ? "no earlier 13F" : s === "filer_missing" ? "filer missing" : s === "waiting" ? "waiting for filers" : "no changes yet"}`;
}

interface IssuerChangeLike {
  period: string;
  kind: string;
  sharesChange: string | null;
  sharesChangePct: string | null;
  splitRatio: string | null;
}

/** The Big investors card line: `added 1.2M sh (+15%), Q3 2026`; `new position, Q3 2026`; `unchanged (split-adjusted 10-for-1), Q3 2026`. */
export function issuerChangeLine(c: IssuerChangeLike, quarter: (period: string) => string, compact: (shares: string) => string): string {
  const amount = c.sharesChange === null ? "" : ` ${compact(c.sharesChange)} sh`;
  const pct = c.sharesChangePct === null ? "" : ` (${pctWords(c.sharesChangePct)})`;
  const split = c.splitRatio ? ` (split-adjusted ${c.splitRatio})` : "";
  const what =
    c.kind === "new" ? "new position" : c.kind === "added" ? `added${amount}${pct}` : c.kind === "trimmed" ? `trimmed${amount}${pct}` : `unchanged${split}`;
  return `${what}${c.kind === "added" || c.kind === "trimmed" ? split : ""}, ${quarter(c.period)}`;
}
