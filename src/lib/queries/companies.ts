import type Database from "better-sqlite3";
import { displayTickers } from "../enrich/price-ticker.ts";
import { isCommonTicker, normalizeTicker } from "../sec/ticker.ts";

export interface CompanyRow {
  cik: string;
  ticker: string;
  /** The exchange-listed ticker to show (TSM for a stored TSMWF). Display only. */
  displayTicker: string;
  name: string | null;
  inDirect: boolean;
  inFunds: boolean;
  inManual: boolean;
  /** Held through funds found by FolioPrism's exposure lookup. A label only. */
  inFundsExposure: boolean;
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
  SELECT c.cik, c.ticker, c.name, c.in_direct, c.in_funds, c.in_manual, c.in_funds_exposure,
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
  displayTicker: r.ticker as string,
  name: r.name as string | null,
  inDirect: !!r.in_direct,
  inFunds: !!r.in_funds,
  inManual: !!r.in_manual,
  inFundsExposure: !!r.in_funds_exposure,
  lastFiled: r.last_filed as string | null,
  lastPolledAt: r.last_polled_at as string | null,
  lastError: r.last_error as string | null,
  signalCount: r.signal_count as number,
  otherTickers,
  moreTickers,
});

/** Fill `displayTicker` on every row. */
function withDisplayTickers(db: Database.Database, rows: CompanyRow[]): CompanyRow[] {
  const shown = displayTickers(db, rows);
  return rows.map((r) => ({ ...r, displayTicker: shown.get(r.cik) ?? r.ticker }));
}

export const listWatchlist = (db: Database.Database): CompanyRow[] =>
  withDisplayTickers(db, (db.prepare(`${SELECT} ${ACTIVE} ORDER BY c.ticker`).all() as Raw[]).map(toRow));

const byCik = (db: Database.Database, cik: string, activeOnly: boolean): CompanyRow | null => {
  const r = db.prepare(`${SELECT} WHERE c.cik = ?${activeOnly ? " AND c.active = 1" : ""}`).get(cik) as Raw | undefined;
  return r ? toRow(r) : null;
};

/**
 * A company that has stored signals but no `company` row (0.3.0's weekly retention deleted the row of long-inactive
 * companies while keeping their signals): name and tickers come from `ticker_map`, never from the watch list.
 */
function orphanRow(db: Database.Database, cik: string, symbol: string): CompanyRow {
  const maps = db.prepare("SELECT ticker, name FROM ticker_map WHERE cik = ? ORDER BY ticker").all(cik) as { ticker: string; name: string | null }[];
  const own = maps.find((m) => m.ticker === symbol) ?? maps[0];
  const ticker = own?.ticker ?? symbol;
  const others = maps.map((m) => m.ticker).filter((t) => t !== ticker);
  const lastFiled = db.prepare("SELECT max(filed_at) FROM filing WHERE issuer_cik = ?").pluck().get(cik) as string | null;
  const signalCount = db.prepare("SELECT count(*) FROM signal WHERE issuer_cik = ? AND superseded_by_filing_id IS NULL").pluck().get(cik) as number;
  return {
    cik, ticker, displayTicker: ticker, name: own?.name ?? null, inDirect: false, inFunds: false, inManual: false, inFundsExposure: false, lastFiled,
    lastPolledAt: null, lastError: null, signalCount, otherTickers: others.filter(isCommonTicker), moreTickers: others.filter((t) => !isCommonTicker(t)),
  };
}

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
 * Case-insensitive; `BRK.B` and `BRK-B` are the same. A company with signals but no `company` row (steps 2 and 4)
 * still resolves, described from `ticker_map`. Null for anything else: unknown symbols, and unwatched companies with
 * no signals.
 */
export function resolveCompany(db: Database.Database, symbol: string): CompanyRow | null {
  const company = findCompany(db, symbol);
  return company && withDisplayTickers(db, [company])[0];
}

function findCompany(db: Database.Database, symbol: string): CompanyRow | null {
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
  if (signalCik) return byCik(db, signalCik, false) ?? orphanRow(db, signalCik, norm);

  const withSignals = db.prepare(`${SELECT} WHERE upper(c.ticker) IN (${marks}) AND ${HAS_SIGNAL} LIMIT 1`).get(...forms) as Raw | undefined;
  if (withSignals) return toRow(withSignals);

  const mapped = db
    .prepare(
      `${SELECT} WHERE c.cik IN (SELECT cik FROM ticker_map WHERE ticker IN (${marks})) AND (c.active = 1 OR ${HAS_SIGNAL})
       ORDER BY c.active DESC LIMIT 1`,
    )
    .get(...forms) as Raw | undefined;
  if (mapped) return toRow(mapped);

  const orphanCik = db
    .prepare(
      `SELECT m.cik FROM ticker_map m WHERE m.ticker IN (${marks}) AND NOT EXISTS (SELECT 1 FROM company c WHERE c.cik = m.cik)
       AND EXISTS (SELECT 1 FROM signal s WHERE s.issuer_cik = m.cik) LIMIT 1`,
    )
    .pluck()
    .get(...forms) as string | undefined;
  return orphanCik ? orphanRow(db, orphanCik, norm) : null;
}

export interface UntrackedIssuer {
  cik: string;
  ticker: string;
  name: string | null;
}

/**
 * A symbol with no watch-list row, resolved through the SEC ticker map (same ticker forms as `resolveCompany`) to an
 * issuer CIK, so the Big investors card can still be looked up. Null when the map does not know it.
 */
export function resolveUntracked(db: Database.Database, symbol: string): UntrackedIssuer | null {
  const raw = symbol.trim().toUpperCase();
  if (!raw) return null;
  const norm = normalizeTicker(raw, "") ?? raw;
  const forms = [...new Set([raw, norm, norm.replaceAll("-", ".")])];
  const row = db
    .prepare(`SELECT cik, ticker, name FROM ticker_map WHERE ticker IN (${forms.map(() => "?").join(",")}) ORDER BY ticker LIMIT 1`)
    .get(...forms) as UntrackedIssuer | undefined;
  return row ?? null;
}
