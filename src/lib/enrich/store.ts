import type Database from "better-sqlite3";
import type { NullReason } from "./metric.ts";

export type EnrichStatus = "ok" | "partial" | "failed" | "timeout";

/** One `enrichment` row, decimals as strings, with the per-field null reasons parsed out of `reasons_json`. */
export interface EnrichmentRow {
  signalId: number;
  cik: string;
  ticker: string | null;
  asOf: string;
  close: string | null;
  closeDate: string | null;
  dma200: string | null;
  pctVsDma: string | null;
  high52w: string | null;
  low52w: string | null;
  pos52w: string | null;
  epsTtm: string | null;
  epsBasis: "diluted" | "basic" | null;
  epsQ4Derived: boolean;
  peTtm: string | null;
  peAtInsiderPrice: string | null;
  bvps: string | null;
  equityTag: string | null;
  equityIncludesNci: boolean | null;
  pb: string | null;
  fundamentalsPeriodEnd: string | null;
  priceSource: string | null;
  status: EnrichStatus;
  /** Per field: why it is null. `halves` says how each half went: "ok" or a reason. */
  reasons: { fields: Record<string, NullReason | null>; halves: { fundamentals: string; price: string } };
  error: string | null;
}

export function saveEnrichment(db: Database.Database, e: EnrichmentRow): void {
  db.prepare(
    `INSERT INTO enrichment (signal_id, cik, ticker, as_of, close, close_date, dma200, pct_vs_dma, high_52w, low_52w, pos_52w,
       eps_ttm, eps_basis, eps_q4_derived, pe_ttm, pe_at_insider_price, bvps, equity_tag, equity_includes_nci, pb,
       fundamentals_period_end, price_source, status, reasons_json, error)
     VALUES (@signalId, @cik, @ticker, @asOf, @close, @closeDate, @dma200, @pctVsDma, @high52w, @low52w, @pos52w,
       @epsTtm, @epsBasis, @epsQ4Derived, @peTtm, @peAtInsiderPrice, @bvps, @equityTag, @equityIncludesNci, @pb,
       @fundamentalsPeriodEnd, @priceSource, @status, @reasons, @error)
     ON CONFLICT (signal_id) DO UPDATE SET cik = excluded.cik, ticker = excluded.ticker, as_of = excluded.as_of,
       close = excluded.close, close_date = excluded.close_date, dma200 = excluded.dma200, pct_vs_dma = excluded.pct_vs_dma,
       high_52w = excluded.high_52w, low_52w = excluded.low_52w, pos_52w = excluded.pos_52w, eps_ttm = excluded.eps_ttm,
       eps_basis = excluded.eps_basis, eps_q4_derived = excluded.eps_q4_derived, pe_ttm = excluded.pe_ttm,
       pe_at_insider_price = excluded.pe_at_insider_price, bvps = excluded.bvps, equity_tag = excluded.equity_tag,
       equity_includes_nci = excluded.equity_includes_nci, pb = excluded.pb,
       fundamentals_period_end = excluded.fundamentals_period_end, price_source = excluded.price_source,
       status = excluded.status, reasons_json = excluded.reasons_json, error = excluded.error`,
  ).run({
    ...e,
    epsQ4Derived: +e.epsQ4Derived,
    equityIncludesNci: e.equityIncludesNci === null ? null : +e.equityIncludesNci,
    reasons: JSON.stringify(e.reasons),
  });
}

type Raw = Record<string, string | number | null>;

function fromRaw(r: Raw): EnrichmentRow {
  return {
    signalId: r.signal_id as number,
    cik: r.cik as string,
    ticker: r.ticker as string | null,
    asOf: r.as_of as string,
    close: r.close as string | null,
    closeDate: r.close_date as string | null,
    dma200: r.dma200 as string | null,
    pctVsDma: r.pct_vs_dma as string | null,
    high52w: r.high_52w as string | null,
    low52w: r.low_52w as string | null,
    pos52w: r.pos_52w as string | null,
    epsTtm: r.eps_ttm as string | null,
    epsBasis: r.eps_basis as "diluted" | "basic" | null,
    epsQ4Derived: r.eps_q4_derived === 1,
    peTtm: r.pe_ttm as string | null,
    peAtInsiderPrice: r.pe_at_insider_price as string | null,
    bvps: r.bvps as string | null,
    equityTag: r.equity_tag as string | null,
    equityIncludesNci: r.equity_includes_nci === null ? null : r.equity_includes_nci === 1,
    pb: r.pb as string | null,
    fundamentalsPeriodEnd: r.fundamentals_period_end as string | null,
    priceSource: r.price_source as string | null,
    status: r.status as EnrichStatus,
    reasons: JSON.parse(r.reasons_json as string),
    error: r.error as string | null,
  };
}

export function loadEnrichment(db: Database.Database, signalId: number): EnrichmentRow | null {
  const r = db.prepare("SELECT * FROM enrichment WHERE signal_id = ?").get(signalId) as Raw | undefined;
  return r ? fromRaw(r) : null;
}

/** Enrichment of several signals at once, keyed by signal id (absent ids have none). */
export function loadEnrichments(db: Database.Database, ids: number[]): Map<number, EnrichmentRow> {
  if (ids.length === 0) return new Map();
  const rows = db.prepare(`SELECT * FROM enrichment WHERE signal_id IN (${ids.map(() => "?").join(",")})`).all(...ids) as Raw[];
  return new Map(rows.map((r) => [r.signal_id as number, fromRaw(r)]));
}
