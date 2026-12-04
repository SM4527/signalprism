import type Database from "better-sqlite3";
import { isCommonTicker, normalizeTicker } from "../sec/ticker.ts";

export interface CompanyRow {
  cik: string;
  ticker: string;
  name: string | null;
  inDirect: boolean;
  inFunds: boolean;
  inManual: boolean;
  lastFiled: string | null;
  lastPolledAt: string | null;
  lastError: string | null;
  signalCount: number;
  /** Other common-stock tickers of the same company (share classes), sorted. */
  otherTickers: string[];
  /** Its preferred, warrant, unit and rights tickers, sorted: shown as a count. */
  moreTickers: string[];
}

const SELECT = `
  SELECT c.cik, c.ticker, c.name, c.in_direct, c.in_funds, c.in_manual,
         (SELECT max(f.filed_at) FROM filing f WHERE f.issuer_cik = c.cik) AS last_filed,
         k.last_polled_at, k.last_error,
         (SELECT count(*) FROM signal s WHERE s.issuer_cik = c.cik AND s.superseded_by_filing_id IS NULL) AS signal_count,
         (SELECT group_concat(t.ticker, ' ') FROM ticker_map t WHERE t.cik = c.cik AND t.ticker != c.ticker) AS other_tickers
  FROM company c LEFT JOIN company_cursor k ON k.cik = c.cik`;
const ACTIVE = "WHERE c.active = 1";

type Raw = Record<string, string | number | null>;

const toRow = (r: Raw): CompanyRow => {
  const others = ((r.other_tickers as string | null) ?? "").split(" ").filter(Boolean).sort();
  return toRowWith(r, others.filter(isCommonTicker), others.filter((t) => !isCommonTicker(t)));
};

const toRowWith = (r: Raw, otherTickers: string[], moreTickers: string[]): CompanyRow => ({
  cik: r.cik as string,
  ticker: r.ticker as string,
  name: r.name as string | null,
  inDirect: !!r.in_direct,
  inFunds: !!r.in_funds,
  inManual: !!r.in_manual,
  lastFiled: r.last_filed as string | null,
  lastPolledAt: r.last_polled_at as string | null,
  lastError: r.last_error as string | null,
  signalCount: r.signal_count as number,
  otherTickers,
  moreTickers,
});

export const listWatchlist = (db: Database.Database): CompanyRow[] =>
  (db.prepare(`${SELECT} ${ACTIVE} ORDER BY c.ticker`).all() as Raw[]).map(toRow);

const byCik = (db: Database.Database, cik: string, activeOnly: boolean): CompanyRow | null => {
  const r = db.prepare(`${SELECT} WHERE c.cik = ?${activeOnly ? " AND c.active = 1" : ""}`).get(cik) as Raw | undefined;
  return r ? toRow(r) : null;
};

const HAS_SIGNAL = "EXISTS (SELECT 1 FROM signal s WHERE s.issuer_cik = c.cik)";

/**
 * The company a symbol stands for: the one resolver behind the Ticker page and `/api/mcp/ticker/[symbol]`. It reads only
 * the tables the poll fills (never `ticker_exchange`, which only chooses a price ticker), in this order:
 *  1. a watched company whose own ticker it is;
 *  2. the issuer of a signal filed under it (the Form 4's trading symbol);
 *  3. any company with at least one stored signal whose own ticker it is, watched or not (a fund's filings often
 *     carry no trading symbol, so step 2 finds nothing);
 *  4. a watched company, or one with a stored signal, that has it in `ticker_map` (another ticker of the same issuer,
 *     such as an ADR and its OTC line).
 * Case-insensitive; `BRK.B` and `BRK-B` are the same. Null for anything else: unknown symbols, and unwatched
 * companies with no signals.
 */
export function resolveCompany(db: Database.Database, symbol: string): CompanyRow | null {
  const raw = symbol.trim().toUpperCase();
  if (!raw) return null;
  const norm = normalizeTicker(raw, "") ?? raw;
  const forms = [...new Set([raw, norm, norm.replaceAll("-", ".")])];
  const marks = forms.map(() => "?").join(",");

  const own = db.prepare(`${SELECT} ${ACTIVE} AND upper(c.ticker) IN (${marks})`).get(...forms) as Raw | undefined;
  if (own) return toRow(own);

  const signalCik = db
    .prepare(
      `SELECT s.issuer_cik FROM signal s JOIN filing f ON f.id = s.filing_id
       WHERE upper(f.ticker) IN (${marks}) ORDER BY f.filed_at DESC, s.id DESC LIMIT 1`,
    )
    .pluck()
    .get(...forms) as string | undefined;
  const viaSignal = signalCik ? byCik(db, signalCik, false) : null;
  if (viaSignal) return viaSignal;

  const withSignals = db.prepare(`${SELECT} WHERE upper(c.ticker) IN (${marks}) AND ${HAS_SIGNAL} LIMIT 1`).get(...forms) as Raw | undefined;
  if (withSignals) return toRow(withSignals);

  const mapped = db
    .prepare(
      `${SELECT} WHERE c.cik IN (SELECT cik FROM ticker_map WHERE ticker IN (${marks})) AND (c.active = 1 OR ${HAS_SIGNAL})
       ORDER BY c.active DESC LIMIT 1`,
    )
    .get(...forms) as Raw | undefined;
  return mapped ? toRow(mapped) : null;
}
