import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { isExcluded } from "../investors/excluded.ts";
import { chainLatest, loadChainStakes, openIssuers } from "../investors/stake-chain.ts";
import { labelTicker } from "../investors/label.ts";
import { unresolvedCusips } from "../investors/cusip.ts";
import { CURRENT_13F_FILING_IDS_SQL, currentF13Filings, holdingRows } from "../investors/f13-holdings.ts";
import { addDays } from "../signals/dates.ts";

/** An open stake is a last structured 13D/13G filing at or above this percent of the class. */
export const OPEN_STAKE_MIN_PCT = "5";
export const HOLDINGS_LIMIT = 50;

export interface InvestorFiler {
  cik: string;
  label: string | null;
}

export interface InvestorRow {
  id: number;
  slug: string;
  displayName: string;
  style: string | null;
  enabled: boolean;
  filers: InvestorFiler[];
  /** Latest 13F of any filer: period and filed date. */
  latest13f: { period: string; filedAt: string } | null;
  openStakes: number;
  /** Newest of: a stake filing, a Form 4 trade, a 13F, by filed date. */
  lastActivity: string | null;
}

const isOpen = (pct: string | null) => pct !== null && new Decimal(pct).gte(OPEN_STAKE_MIN_PCT);

export function listInvestors(db: Database.Database): InvestorRow[] {
  const investors = db.prepare("SELECT id, slug, display_name, style, enabled FROM investor ORDER BY display_name, id").all() as {
    id: number; slug: string; display_name: string; style: string | null; enabled: number;
  }[];
  const filers = db.prepare("SELECT investor_id, filer_cik, label FROM investor_filer ORDER BY rowid").all() as { investor_id: number; filer_cik: string; label: string | null }[];
  // Open: any of the investor's filers' latest filing on the issuer is at or above 5% (per-filer chains, `stake-chain.ts`).
  const open = new Map<number, number>(investors.map((i) => [i.id, openIssuers(db, i.id, OPEN_STAKE_MIN_PCT).size]));
  const latest = new Map<number, { period: string; filedAt: string }>();
  for (const r of currentF13Filings(db)) {
    // The filed date is the base report's (original or RESTATEMENT); a NEW HOLDINGS amendment never sets it (B5 shows "amended <date>").
    const cur = latest.get(r.investorId);
    const d = r.amendmentType === "NEW HOLDINGS" ? (cur?.filedAt ?? "") : r.filedAt;
    latest.set(r.investorId, { period: r.period, filedAt: cur && cur.filedAt > d ? cur.filedAt : d });
  }
  const activity = new Map<number, string>();
  const bump = (id: number, d: string | null) => {
    if (d && d > (activity.get(id) ?? "")) activity.set(id, d);
  };
  for (const r of db.prepare("SELECT investor_id, max(filed_at) AS d FROM stake_filing GROUP BY investor_id").all() as { investor_id: number; d: string }[]) bump(r.investor_id, r.d);
  for (const r of db.prepare("SELECT investor_id, max(filed_at) AS d FROM f13_filing GROUP BY investor_id").all() as { investor_id: number; d: string }[]) bump(r.investor_id, r.d);
  for (const r of db
    .prepare("SELECT s.investor_id, max(f.filed_at) AS d FROM signal s JOIN filing f ON f.id = s.filing_id WHERE s.investor_id IS NOT NULL GROUP BY s.investor_id")
    .all() as { investor_id: number; d: string }[]) bump(r.investor_id, r.d);
  return investors.map((i) => ({
    id: i.id,
    slug: i.slug,
    displayName: i.display_name,
    style: i.style,
    enabled: !!i.enabled,
    filers: filers.filter((f) => f.investor_id === i.id).map((f) => ({ cik: f.filer_cik, label: f.label })),
    latest13f: latest.get(i.id) ?? null,
    openStakes: open.get(i.id) ?? 0,
    lastActivity: activity.get(i.id) ?? null,
  }));
}

export interface IssuerRef {
  cik: string | null;
  ticker: string | null;
  name: string | null;
  /** The issuer is on the watch list (boolean only). */
  onWatchlist: boolean;
  /** How the stock is held now (label only, never amounts). */
  heldVia: "direct" | "funds" | null;
}

/**
 * One label per company: the ticker is `labelTicker` (`cusip_map.ticker`, else the exchange-listed ticker, else the first
 * SEC ticker); an issuer with no CIK has none (shown "(unresolved)"). A company the app already has a row for (watch list, or a followed
 * issuer) with no `cusip_map` ticker keeps that row's ticker, so the list agrees with the rest of the app. The name is the one given (the 13F name for a 13F
 * row, the subject company name for a stake row); trades, which carry none, use the company or SEC name.
 */
export function issuerRef(db: Database.Database, cik: string | null, givenName: string | null = null, cusip6: string | null = null): IssuerRef {
  const c = cik
    ? (db.prepare("SELECT ticker, name, active, in_direct, in_funds FROM company WHERE cik = ?").get(cik) as
        | { ticker: string; name: string | null; active: number; in_direct: number; in_funds: number }
        | undefined)
    : undefined;
  const t = (!c || c.ticker === cik) && cik ? (db.prepare("SELECT name FROM ticker_map WHERE cik = ? ORDER BY ticker LIMIT 1").get(cik) as { name: string | null } | undefined) : undefined;
  const mapped = cik && cusip6 ? (db.prepare("SELECT ticker FROM cusip_map WHERE cusip6 = ? AND ticker IS NOT NULL").pluck().get(cusip6) as string | undefined) : undefined;
  const watched = c && c.ticker !== cik ? c.ticker : null;
  return {
    cik,
    ticker: mapped ?? watched ?? labelTicker(db, cik, cusip6),
    name: givenName ?? c?.name ?? t?.name ?? null,
    onWatchlist: c?.active === 1,
    heldVia: c ? (c.in_direct ? "direct" : c.in_funds ? "funds" : null) : null,
  };
}

export interface StakeRow {
  accession: string;
  /** The filer CIK that filed it (an investor can have several). */
  filerCik: string | null;
  formType: string;
  issuer: IssuerRef;
  /** Percent of class (highest reporting person); null for a legacy filing. */
  stakePct: string | null;
  prevStakePct: string | null;
  eventDate: string | null;
  filedAt: string;
  isLegacy: boolean;
  docUrl: string;
  excluded: boolean;
  /** Issuer level: the investor has an open stake in this issuer (any filer's latest filing at or above 5%). */
  open: boolean;
}

export interface TradeRow {
  accession: string;
  issuer: IssuerRef;
  ownerName: string;
  code: "P" | "S";
  txnDate: string | null;
  filedAt: string;
  shares: string;
  price: string;
  valueUsd: string;
  plan10b51: boolean;
  excluded: boolean;
}

export interface HoldingRow {
  cusip: string;
  nameOfIssuer: string;
  issuer: IssuerRef;
  valueUsd: string;
  shares: string;
  /** Percent of the reported portfolio (decimal string, 4 decimals). */
  pctOfPortfolio: string;
  excluded: boolean;
}

export interface InvestorDetail extends Omit<InvestorRow, "latest13f" | "openStakes" | "lastActivity"> {
  stakes: StakeRow[];
  trades: TradeRow[];
  f13: {
    period: string;
    filedAt: string;
    totalValueUsd: string;
    holdingCount: number;
    holdings: HoldingRow[];
    /** A 13F-HR/A NEW HOLDINGS for the period is stored but not merged. */
    unappliedNewHoldings: { filedAt: string; accession: string } | null;
  } | null;
  excludedIssuers: { issuer: IssuerRef; addedBy: string; sourceValue: string | null; addedAt: string }[];
  unresolvedExclusions: string[];
}

export function tradesOf(db: Database.Database, filerCiks: string[], investorId: number, opts: { issuerCik?: string; sinceFiled?: string; limit?: number } = {}): TradeRow[] {
  if (filerCiks.length === 0) return [];
  const marks = filerCiks.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT f.accession_no, f.issuer_cik, f.filed_at, o.owner_name, t.code, t.txn_date, t.shares, t.price, t.plan_10b51
       FROM transaction_line t
       JOIN filing f ON f.id = t.filing_id
       JOIN reporting_owner o ON o.id = t.owner_id
       WHERE t.table_no = 1 AND t.code IN ('P', 'S') AND t.shares IS NOT NULL AND t.price IS NOT NULL
         AND o.owner_cik IN (${marks})
         ${opts.issuerCik ? "AND f.issuer_cik = ?" : ""}
         ${opts.sinceFiled ? "AND f.filed_at >= ?" : ""}
         AND f.parse_error IS NULL
       ORDER BY f.filed_at DESC, f.accession_no DESC, t.seq LIMIT ?`,
    )
    .all(...filerCiks, ...(opts.issuerCik ? [opts.issuerCik] : []), ...(opts.sinceFiled ? [opts.sinceFiled] : []), opts.limit ?? 100) as {
    accession_no: string; issuer_cik: string; filed_at: string; owner_name: string; code: "P" | "S"; txn_date: string | null; shares: string; price: string; plan_10b51: number;
  }[];
  return rows.map((r) => ({
    accession: r.accession_no,
    issuer: issuerRef(db, r.issuer_cik),
    ownerName: r.owner_name,
    code: r.code,
    txnDate: r.txn_date,
    filedAt: r.filed_at,
    shares: r.shares,
    price: r.price,
    valueUsd: new Decimal(r.shares).mul(r.price).toFixed(2),
    plan10b51: !!r.plan_10b51,
    excluded: isExcluded(db, investorId, r.issuer_cik),
  }));
}

export function getInvestor(db: Database.Database, slug: string): InvestorDetail | null {
  const base = listInvestors(db).find((i) => i.slug === slug);
  if (!base) return null;
  const head = { id: base.id, slug: base.slug, displayName: base.displayName, style: base.style, enabled: base.enabled, filers: base.filers };
  const openNow = openIssuers(db, base.id, OPEN_STAKE_MIN_PCT);
  const stakes = (
    db
      .prepare(
        `SELECT accession_no, filer_cik, form_type, issuer_cik, issuer_name, cusip, stake_pct, prev_stake_pct, event_date, filed_at, is_legacy, doc_url
         FROM stake_filing WHERE investor_id = ? ORDER BY filed_at DESC, accession_no DESC LIMIT 200`,
      )
      .all(base.id) as Record<string, string | number | null>[]
  ).map((r): StakeRow => ({
    accession: r.accession_no as string,
    filerCik: (r.filer_cik as string | null) ?? null,
    formType: r.form_type as string,
    issuer: issuerRef(db, r.issuer_cik as string | null, r.issuer_name as string | null, (r.cusip as string | null)?.slice(0, 6) ?? null),
    stakePct: r.stake_pct as string | null,
    prevStakePct: r.prev_stake_pct as string | null,
    eventDate: r.event_date as string | null,
    filedAt: r.filed_at as string,
    isLegacy: !!r.is_legacy,
    docUrl: r.doc_url as string,
    excluded: r.issuer_cik ? isExcluded(db, base.id, r.issuer_cik as string) : false,
    open: r.issuer_cik ? openNow.has(r.issuer_cik as string) : false,
  }));
  const trades = tradesOf(db, base.filers.map((f) => f.cik), base.id);

  const used = currentF13Filings(db, base.id).map((l) => ({ id: l.id, period_of_report: l.period, filed_at: l.filedAt, amendment_type: l.amendmentType, total_value_usd: l.totalValueUsd }));
  let f13: InvestorDetail["f13"] = null;
  if (used.length > 0) {
    const period = used[0].period_of_report;
    const rows = db
      .prepare(`SELECT cusip, cusip6, name_of_issuer, value_usd, shares FROM f13_holding h WHERE h.f13_filing_id IN (${used.map(() => "?").join(",")}) AND ${holdingRows("h")}`)
      .all(...used.map((u) => u.id)) as { cusip: string; cusip6: string; name_of_issuer: string; value_usd: string; shares: string }[];
    const byCusip = new Map<string, { cusip: string; cusip6: string; name: string; value: Decimal; shares: Decimal }>();
    for (const r of rows) {
      const cur = byCusip.get(r.cusip) ?? { cusip: r.cusip, cusip6: r.cusip6, name: r.name_of_issuer, value: new Decimal(0), shares: new Decimal(0) };
      cur.value = cur.value.plus(r.value_usd);
      cur.shares = cur.shares.plus(r.shares);
      byCusip.set(r.cusip, cur);
    }
    const sum = [...byCusip.values()].reduce((a, h) => a.plus(h.value), new Decimal(0));
    const reported = used.every((u) => u.total_value_usd) ? used.reduce((a, u) => a.plus(u.total_value_usd as string), new Decimal(0)) : sum;
    const total = reported.gt(0) ? reported : sum;
    const map = db.prepare("SELECT issuer_cik, ticker FROM cusip_map WHERE cusip6 = ?");
    const top = [...byCusip.values()].sort((a, b) => b.value.cmp(a.value) || a.cusip.localeCompare(b.cusip)).slice(0, HOLDINGS_LIMIT);
    const unapplied = db
      .prepare(
        `SELECT accession_no, filed_at FROM f13_filing WHERE investor_id = ? AND amendment_type = 'NEW HOLDINGS' AND applied = 0 AND period_of_report = ?
         ORDER BY filed_at DESC LIMIT 1`,
      )
      .get(base.id, period) as { accession_no: string; filed_at: string } | undefined;
    f13 = {
      period,
      // The base report's filed date (latest RESTATEMENT, else the original), never a NEW HOLDINGS amendment's.
      filedAt: used.filter((u) => u.amendment_type !== "NEW HOLDINGS").reduce((a, u) => (u.filed_at > a ? u.filed_at : a), ""),
      totalValueUsd: total.toFixed(0),
      holdingCount: byCusip.size,
      holdings: top.map((h) => {
        const m = map.get(h.cusip6) as { issuer_cik: string; ticker: string | null } | undefined;
        return {
          cusip: h.cusip,
          nameOfIssuer: h.name,
          issuer: issuerRef(db, m?.issuer_cik ?? null, h.name, h.cusip6),
          valueUsd: h.value.toFixed(0),
          shares: h.shares.toFixed(0),
          pctOfPortfolio: total.gt(0) ? h.value.div(total).mul(100).toFixed(4) : "0.0000",
          excluded: m ? isExcluded(db, base.id, m.issuer_cik) : false,
        };
      }),
      unappliedNewHoldings: unapplied ? { filedAt: unapplied.filed_at, accession: unapplied.accession_no } : null,
    };
  }
  const excludedIssuers = (
    db.prepare("SELECT issuer_cik, added_by, source_value, created_at FROM investor_excluded_issuer WHERE investor_id = ? ORDER BY created_at, issuer_cik").all(base.id) as {
      issuer_cik: string; added_by: string; source_value: string | null; created_at: string;
    }[]
  ).map((r) => ({ issuer: issuerRef(db, r.issuer_cik), addedBy: r.added_by, sourceValue: r.source_value, addedAt: r.created_at }));
  const unresolvedExclusions = db
    .prepare("SELECT source_value FROM investor_exclusion_unresolved WHERE investor_id = ? ORDER BY created_at, source_value")
    .pluck()
    .all(base.id) as string[];
  return { ...head, stakes, trades, f13, excludedIssuers, unresolvedExclusions };
}

export function recentEvents(db: Database.Database, today: string, days: number): Map<number, { stakes: StakeRow[]; trades: TradeRow[] }> {
  const since = addDays(today, -days);
  const out = new Map<number, { stakes: StakeRow[]; trades: TradeRow[] }>();
  for (const inv of listInvestors(db)) {
    const openNow = openIssuers(db, inv.id, OPEN_STAKE_MIN_PCT);
    const stakes = (
      db
        .prepare(
          `SELECT accession_no, filer_cik, form_type, issuer_cik, issuer_name, cusip, stake_pct, prev_stake_pct, event_date, filed_at, is_legacy, doc_url
           FROM stake_filing WHERE investor_id = ? AND filed_at >= ? ORDER BY filed_at DESC, accession_no DESC LIMIT 100`,
        )
        .all(inv.id, since) as Record<string, string | number | null>[]
    ).map((r): StakeRow => ({
      accession: r.accession_no as string,
      filerCik: (r.filer_cik as string | null) ?? null,
      formType: r.form_type as string,
      issuer: issuerRef(db, r.issuer_cik as string | null, r.issuer_name as string | null, (r.cusip as string | null)?.slice(0, 6) ?? null),
      stakePct: r.stake_pct as string | null,
      prevStakePct: r.prev_stake_pct as string | null,
      eventDate: r.event_date as string | null,
      filedAt: r.filed_at as string,
      isLegacy: !!r.is_legacy,
      docUrl: r.doc_url as string,
      excluded: r.issuer_cik ? isExcluded(db, inv.id, r.issuer_cik as string) : false,
      open: r.issuer_cik ? openNow.has(r.issuer_cik as string) : false,
    }));
    out.set(inv.id, { stakes, trades: tradesOf(db, inv.filers.map((f) => f.cik), inv.id, { sinceFiled: since, limit: 100 }) });
  }
  return out;
}

export interface BigInvestorEntry {
  slug: string;
  displayName: string;
  excluded: boolean;
  /** Open stake: last structured 13D/13G filing at or above 5%. */
  stake: { formType: string; stakePct: string; prevStakePct: string | null; filedAt: string; eventDate: string | null; docUrl: string } | null;
  /** Holding in the investor's latest 13F. */
  f13: { period: string; shares: string; valueUsd: string } | null;
  trades: TradeRow[];
}

/** The Big investors card: enabled investors with an open stake, a latest-13F holding or a Form 4 trade in this issuer; excluded pairs flagged. */
export function investorsForIssuer(db: Database.Database, issuerCik: string): BigInvestorEntry[] {
  const out: BigInvestorEntry[] = [];
  for (const inv of listInvestors(db)) {
    if (!inv.enabled) continue;
    // The open stake of the card: of the filers' latest filings on this issuer, the highest percent at or above 5%.
    const latest = chainLatest(loadChainStakes(db, inv.id, issuerCik)).filter((x) => isOpen(x.pct)).sort((x, y) => new Decimal(y.pct).cmp(x.pct) || (x.filedAt < y.filedAt ? 1 : -1));
    const s = latest[0]
      ? (db
          .prepare("SELECT form_type, stake_pct, prev_stake_pct, filed_at, event_date, doc_url FROM stake_filing WHERE id = ?")
          .get(latest[0].id) as { form_type: string; stake_pct: string; prev_stake_pct: string | null; filed_at: string; event_date: string | null; doc_url: string })
      : undefined;
    const h = db
      .prepare(
        `SELECT f.period_of_report AS period, h.value_usd, h.shares FROM f13_filing f
         JOIN f13_holding h ON h.f13_filing_id = f.id JOIN cusip_map m ON m.cusip6 = h.cusip6
         WHERE f.investor_id = ? AND f.id IN (${CURRENT_13F_FILING_IDS_SQL}) AND ${holdingRows("h")} AND m.issuer_cik = ?`,
      )
      .all(inv.id, issuerCik) as { period: string; value_usd: string; shares: string }[];
    const trades = tradesOf(db, inv.filers.map((f) => f.cik), inv.id, { issuerCik, limit: 50 });
    const stake = s;
    if (!stake && h.length === 0 && trades.length === 0) continue;
    out.push({
      slug: inv.slug,
      displayName: inv.displayName,
      excluded: isExcluded(db, inv.id, issuerCik),
      stake: stake
        ? { formType: stake.form_type, stakePct: stake.stake_pct, prevStakePct: stake.prev_stake_pct, filedAt: stake.filed_at, eventDate: stake.event_date, docUrl: stake.doc_url }
        : null,
      f13: h.length
        ? {
            period: h[0].period,
            shares: h.reduce((a, r) => a.plus(r.shares), new Decimal(0)).toFixed(0),
            valueUsd: h.reduce((a, r) => a.plus(r.value_usd), new Decimal(0)).toFixed(0),
          }
        : null,
      trades,
    });
  }
  return out;
}

export interface UnresolvedCusipRow {
  cusip6: string;
  cusip: string;
  nameOfIssuer: string;
  holder: string;
  holderSlug: string;
  /** Period of the latest 13F that holds it. */
  period: string;
  /** Dismissed for this period or an older one: hidden unless asked for. */
  dismissed: boolean;
}

/**
 * CUSIPs in a followed investor's latest 13F with no map row, with the investor that holds them. Dismissed ones (a
 * dismissal at this period or a newer one) are left out unless `includeDismissed`; they come back with a newer period.
 */
export function listUnresolvedCusips(db: Database.Database, opts: { includeDismissed?: boolean } = {}): UnresolvedCusipRow[] {
  const dismissed = new Map((db.prepare("SELECT cusip6, period_of_report FROM cusip_dismissal").all() as { cusip6: string; period_of_report: string }[]).map((d) => [d.cusip6, d.period_of_report]));
  const out: UnresolvedCusipRow[] = [];
  const seen = new Set<string>();
  for (const inv of listInvestors(db)) {
    for (const f of inv.filers) {
      for (const u of unresolvedCusips(db, f.cik)) {
        const key = `${inv.id}|${u.cusip6}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const hidden = (dismissed.get(u.cusip6) ?? "") >= u.period;
        if (hidden && !opts.includeDismissed) continue;
        out.push({ cusip6: u.cusip6, cusip: u.cusip, nameOfIssuer: u.nameOfIssuer, holder: inv.displayName, holderSlug: inv.slug, period: u.period, dismissed: hidden });
      }
    }
  }
  return out;
}

export interface NameMatchRow {
  cusip6: string;
  issuerCik: string;
  ticker: string | null;
  name: string | null;
}

/** Unconfirmed name matches (`cusip_map.source = 'name'`): the human confirms or overrides them. */
export function listUnconfirmedMatches(db: Database.Database): NameMatchRow[] {
  return (
    db
      .prepare(
        `SELECT m.cusip6, m.issuer_cik, m.ticker, (SELECT name FROM ticker_map WHERE cik = m.issuer_cik LIMIT 1) AS name
         FROM cusip_map m WHERE m.source = 'name' AND m.confirmed = 0 ORDER BY m.ticker, m.cusip6`,
      )
      .all() as { cusip6: string; issuer_cik: string; ticker: string | null; name: string | null }[]
  ).map((r) => ({ cusip6: r.cusip6, issuerCik: r.issuer_cik, ticker: r.ticker, name: r.name }));
}

export interface InvestorStatus {
  followed: number;
  lastPollAt: string | null;
  unresolvedCusips: number;
  unresolvedExclusions: number;
  parseErrors: number;
}

export function investorStatus(db: Database.Database): InvestorStatus {
  const n = (sql: string) => db.prepare(sql).pluck().get() as number;
  return {
    followed: n("SELECT count(*) FROM investor WHERE enabled = 1"),
    lastPollAt: db.prepare("SELECT max(last_polled_at) FROM filer_cursor").pluck().get() as string | null,
    unresolvedCusips: listUnresolvedCusips(db).length,
    unresolvedExclusions: n("SELECT count(*) FROM investor_exclusion_unresolved"),
    parseErrors: n("SELECT count(*) FROM filer_parse_error"),
  };
}

export interface FilerPollRow {
  filerCik: string;
  label: string | null;
  investor: string;
  lastPolledAt: string | null;
  lastError: string | null;
  backfillDone: boolean;
}

export function filerPolls(db: Database.Database): FilerPollRow[] {
  return (
    db
      .prepare(
        `SELECT f.filer_cik, f.label, i.display_name, c.last_polled_at, c.last_error, c.backfill_done
         FROM investor_filer f JOIN investor i ON i.id = f.investor_id LEFT JOIN filer_cursor c ON c.filer_cik = f.filer_cik
         ORDER BY i.display_name, f.filer_cik`,
      )
      .all() as { filer_cik: string; label: string | null; display_name: string; last_polled_at: string | null; last_error: string | null; backfill_done: number | null }[]
  ).map((r) => ({
    filerCik: r.filer_cik, label: r.label, investor: r.display_name, lastPolledAt: r.last_polled_at, lastError: r.last_error, backfillDone: !!r.backfill_done,
  }));
}

/** New 13D/13G and 13F filings stored since `since` (by `created_at`), a Date or an ISO string. */
export function newFilingCounts(db: Database.Database, since: Date | string): { stakes: number; f13: number } {
  const sinceIso = typeof since === "string" ? since : since.toISOString();
  const n = (sql: string) => db.prepare(sql).pluck().get(sinceIso) as number;
  return {
    stakes: n("SELECT count(*) FROM stake_filing WHERE created_at >= ?"),
    f13: n("SELECT count(*) FROM f13_filing WHERE created_at >= ?"),
  };
}

/** A few `ticker_map` tickers whose name starts with the same word, offered as suggestions when pinning a CUSIP. */
export function candidateTickers(db: Database.Database, issuerName: string): { ticker: string; name: string | null }[] {
  const first = issuerName.toUpperCase().replace(/[^A-Z0-9 ]+/g, " ").trim().split(/\s+/)[0];
  if (!first || first.length < 3) return [];
  return db
    .prepare("SELECT ticker, name FROM ticker_map WHERE upper(name) LIKE ? ORDER BY ticker LIMIT 8")
    .all(`${first}%`) as { ticker: string; name: string | null }[];
}
