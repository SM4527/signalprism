import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { pickListedTicker } from "../enrich/price-ticker.ts";
import { loadNotificationConfig } from "../queries/rules.ts";
import { formatStakeAlert, type Alert, type PortfolioHint } from "../notify/format.ts";
import { filingIndexUrl } from "../sec/links.ts";
import { parseSchedule13, type ParsedStake, type StakeForm } from "../sec/sched13-parser.ts";
import { saveFilerParseError } from "../store/filings.ts";
import { isExcluded } from "./excluded.ts";
import { refreshF13ForCusip6 } from "./f13-changes.ts";
import { classKeyOf, knownCusips, loadChainStakes, personRef, previousStakePct } from "./stake-chain.ts";
import { markFollowedIssuer, padCik } from "./match.ts";

export type Stake13gMode = "off" | "digest" | "push";
/** What an alert decision is: nothing, a held digest entry, or a push (high = priority 1). */
export type StakeDecision = "none" | "digest" | "push" | "push-high";

/** A 13D/A that leaves 5% or less is an exit. */
const EXIT_BELOW = new Decimal(5);

/**
 * The plan §7 rules, pure. `prev` null means no previous structured filing (or it was legacy).
 * - new 13D: high-priority push.
 * - 13D/A: push when the stake moved by at least `minPp` or fell below 5% from 5% or more; with no previous %, push
 *   only when the stake is below 5% (an exit), else digest. A smaller change goes to the digest.
 * - 13G and 13G/A follow `mode`.
 */
export function stakeDecision(form: StakeForm, stakePct: string, prev: string | null, mode: Stake13gMode, minPp: string): StakeDecision {
  const stake = new Decimal(stakePct);
  if (form === "SCHEDULE 13D") return "push-high";
  if (form === "SCHEDULE 13D/A") {
    if (prev === null) return stake.lt(EXIT_BELOW) ? "push" : "digest";
    const before = new Decimal(prev);
    const exit = stake.lt(EXIT_BELOW) && before.gte(EXIT_BELOW);
    return exit || stake.minus(before).abs().gte(minPp) ? "push" : "digest";
  }
  return mode === "off" ? "none" : mode === "digest" ? "digest" : "push";
}

export interface StakeInput {
  accession: string;
  /** The followed filer CIK whose submissions list carried the filing. */
  filerCik: string;
  /** Investor of that filer; a person CIK on the filing may point at another investor. */
  investorId: number;
  /** Form type from the submissions list (a legacy form never has XML). */
  formType: string;
  filedAt: string;
  /** The primary document, or null for a legacy filing (never fetched) . */
  xml: string | null;
  /** Backfill, or filed long before it was processed: stored, never alerted. */
  historical: boolean;
}

export type StakeResult =
  | { status: "duplicate" }
  | { status: "parse_error"; error: string }
  | { status: "stored"; stakeFilingId: number; legacy: boolean; alerts: number };

const isOwnedBy = (db: Database.Database, cik: string | null, investorId: number) =>
  cik !== null && db.prepare("SELECT 1 FROM investor_filer WHERE filer_cik = ? AND investor_id = ?").get(padCik(cik), investorId) !== undefined;

/** The investor a filing belongs to: its filer CIK first, then any reporting-person CIK, else the polled filer's. */
function matchStakeInvestor(db: Database.Database, filerCik: string, personCiks: (string | null)[], fallback: number): number {
  const find = db.prepare("SELECT investor_id FROM investor_filer WHERE filer_cik = ?").pluck();
  for (const c of [filerCik, ...personCiks]) {
    if (!c) continue;
    const id = find.get(padCik(c)) as number | undefined;
    if (id !== undefined) return id;
  }
  return fallback;
}

/** Ticker of an issuer: its company row (unless that is just the CIK), else the ticker map; null when unknown. */
export function tickerForCik(db: Database.Database, cik: string): string | null {
  const company = db.prepare("SELECT ticker FROM company WHERE cik = ?").pluck().get(cik) as string | undefined;
  if (company && company !== cik) return company;
  return pickListedTicker(db, cik) ?? (db.prepare("SELECT ticker FROM ticker_map WHERE cik = ? ORDER BY ticker LIMIT 1").pluck().get(cik) as string | undefined) ?? null;
}

/** Highest percent among the investor's own reporting persons; when none of them carries its CIK, among all rows. */
function stakePctOf(db: Database.Database, stake: ParsedStake, investorId: number): { pct: string | null; shares: string | null } {
  const own = stake.persons.filter((p) => isOwnedBy(db, p.cik, investorId));
  const pool = (own.length > 0 ? own : stake.persons).filter((p) => p.pctOfClass !== null);
  let best: (typeof pool)[number] | null = null;
  for (const p of pool) if (!best || new Decimal(p.pctOfClass!).gt(best.pctOfClass!)) best = p;
  return { pct: best?.pctOfClass ?? null, shares: best?.aggregateShares ?? null };
}

function writeCusipMap(db: Database.Database, cusip: string | null, issuerCik: string, ticker: string | null, now: string): void {
  if (!cusip || cusip.length < 6) return;
  const before = db.prepare("SELECT issuer_cik FROM cusip_map WHERE cusip6 = ?").pluck().get(cusip.slice(0, 6)) as string | undefined;
  // A 13D/13G row is confirmed and replaces a name guess; it never overwrites a manual row or another issuer's 13dg row.
  db.prepare(
    `INSERT INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES (?, ?, ?, '13dg', 1, ?)
     ON CONFLICT (cusip6) DO UPDATE SET issuer_cik = excluded.issuer_cik, ticker = excluded.ticker, source = '13dg',
       confirmed = 1, updated_at = excluded.updated_at
     WHERE cusip_map.source = 'name' OR (cusip_map.source = '13dg' AND cusip_map.issuer_cik = excluded.issuer_cik)`,
  ).run(cusip.slice(0, 6), issuerCik, ticker, now);
  const after = db.prepare("SELECT issuer_cik FROM cusip_map WHERE cusip6 = ?").pluck().get(cusip.slice(0, 6)) as string | undefined;
  if (after !== before) refreshF13ForCusip6(db, [cusip.slice(0, 6)]); // 13F positions hold an issuer_cik snapshot
}

const seen = (db: Database.Database, accession: string) =>
  db.prepare("SELECT 1 FROM stake_filing WHERE accession_no = ?").get(accession) !== undefined ||
  db.prepare("SELECT 1 FROM filer_parse_error WHERE accession_no = ?").get(accession) !== undefined;

/**
 * Store one 13D/13G filing from a followed filer's list: parse (a surprise is a `filer_parse_error`, the poll goes on),
 * keep every reporting person, compute the stake and its change, record the issuer as followed, write the CUSIP map
 * row, and queue the alert as a `held` notification (live filings only). A legacy filing (`xml` null) is metadata and a
 * link: no numbers, never alerted. Idempotent on the accession.
 */
export function ingestStakeFiling(db: Database.Database, input: StakeInput, now: Date): StakeResult {
  if (seen(db, input.accession)) return { status: "duplicate" };
  const stamp = now.toISOString();

  if (input.xml === null) {
    const id = db
      .prepare(
        `INSERT INTO stake_filing (accession_no, form_type, investor_id, filer_cik, filed_at, is_legacy, doc_url, historical, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, 1, ?)`,
      )
      .run(input.accession, input.formType, input.investorId, input.filerCik, input.filedAt, filingIndexUrl(input.filerCik, input.accession), stamp).lastInsertRowid;
    return { status: "stored", stakeFilingId: Number(id), legacy: true, alerts: 0 };
  }

  const parsed = parseSchedule13(input.xml);
  if (!parsed.ok) {
    saveFilerParseError(db, input.accession, input.filerCik, input.filedAt, parsed.error);
    return { status: "parse_error", error: parsed.error };
  }
  const stake = parsed.stake;
  if (stake.formType !== input.formType) {
    saveFilerParseError(db, input.accession, input.filerCik, input.filedAt, "form_mismatch");
    return { status: "parse_error", error: "form_mismatch" };
  }

  return db.transaction((): StakeResult => {
    const investorId = matchStakeInvestor(db, input.filerCik, stake.persons.map((p) => p.cik), input.investorId);
    const { pct, shares } = stakePctOf(db, stake, investorId);
    // The previous filing in this filing's chain: same investor, issuer and class, overlapping reporting persons.
    const prev = previousStakePct(loadChainStakes(db, investorId, stake.issuerCik, stake.cusip), {
      id: 0,
      investorId,
      issuerCik: stake.issuerCik,
      classKey: classKeyOf(new Set([...knownCusips(db, investorId, stake.issuerCik), ...(stake.cusip ? [stake.cusip.trim().toUpperCase()] : [])]), stake.cusip, stake.classTitle),
      filedAt: input.filedAt,
      eventDate: stake.eventDate ?? "",
      accession: input.accession,
      pct: pct ?? "",
      prevPct: null,
      persons: stake.persons.map((p) => personRef(p.cik, p.name)),
    });
    const ticker = tickerForCik(db, stake.issuerCik);

    const stakeFilingId = Number(
      db
        .prepare(
          `INSERT INTO stake_filing
             (accession_no, form_type, investor_id, filer_cik, issuer_cik, issuer_name, cusip, class_title, event_date, filed_at,
              amendment_no, is_legacy, stake_pct, prev_stake_pct, item4_excerpt, doc_url, historical, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.accession, stake.formType, investorId, input.filerCik, stake.issuerCik, stake.issuerName, stake.cusip,
          stake.classTitle, stake.eventDate, input.filedAt, stake.amendmentNo, pct, prev, stake.item4Excerpt,
          filingIndexUrl(stake.issuerCik, input.accession), +input.historical, stamp,
        ).lastInsertRowid,
    );
    const insertPerson = db.prepare(
      `INSERT INTO stake_person (stake_filing_id, person_cik, name, aggregate_shares, pct_of_class, sole_vote, shared_vote, sole_disp, shared_disp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const p of stake.persons) {
      insertPerson.run(stakeFilingId, p.cik, p.name, p.aggregateShares, p.pctOfClass, p.soleVote, p.sharedVote, p.soleDisp, p.sharedDisp);
    }
    markFollowedIssuer(db, { cik: stake.issuerCik, ticker, name: stake.issuerName }, stamp);
    writeCusipMap(db, stake.cusip, stake.issuerCik, ticker, stamp);

    const alerts = input.historical || pct === null ? 0 : queueStakeAlert(db, { stakeFilingId, investorId, stake, pct, prev, shares, ticker, filedAt: input.filedAt, accession: input.accession }, now);
    return { status: "stored", stakeFilingId, legacy: false, alerts };
  })();
}

interface AlertContext {
  stakeFilingId: number;
  investorId: number;
  stake: ParsedStake;
  pct: string;
  prev: string | null;
  shares: string | null;
  ticker: string | null;
  filedAt: string;
  accession: string;
}

/**
 * Insert the `held` notification for a live stake filing. Nothing for a disabled investor or an excluded
 * (investor, issuer) pair (stored and shown, never alerted), nor when the 13G mode is `off`. Dedup key: the accession.
 * Digest entries are inserted with `digest = 1`, so they wait for the summary whatever the global digest toggle says.
 */
function queueStakeAlert(db: Database.Database, c: AlertContext, now: Date): number {
  const investor = db.prepare("SELECT display_name, enabled FROM investor WHERE id = ?").get(c.investorId) as { display_name: string; enabled: number } | undefined;
  if (!investor || !investor.enabled || isExcluded(db, c.investorId, c.stake.issuerCik)) return 0;
  const config = loadNotificationConfig(db);
  const decision = stakeDecision(c.stake.formType, c.pct, c.prev, config?.investor13gMode ?? "digest", config?.investor13daMinPp ?? "1.0");
  if (decision === "none") return 0;

  const company = db.prepare("SELECT in_direct, in_funds FROM company WHERE cik = ?").get(c.stake.issuerCik) as { in_direct: number; in_funds: number } | undefined;
  const heldVia = company?.in_direct ? "direct" : company?.in_funds ? "funds" : null;
  const alert: Alert = formatStakeAlert(
    {
      investor: investor.display_name, formType: c.stake.formType, ticker: c.ticker, issuerName: c.stake.issuerName,
      stakePct: c.pct, prevPct: c.prev, shares: c.shares, persons: c.stake.persons.map((p) => p.name),
      eventDate: c.stake.eventDate, filedAt: c.filedAt, item4: c.stake.item4Excerpt, heldVia,
      url: filingIndexUrl(c.stake.issuerCik, c.accession), priority: decision === "push-high" ? 1 : 0,
    },
    (config?.portfolioHint ?? "off") as PortfolioHint,
  );
  return db
    .prepare(
      `INSERT OR IGNORE INTO notification_log
         (kind, stake_filing_id, issuer_cik, dedup_key, status, priority, digest, payload_json, created_at)
       VALUES ('stake', ?, ?, ?, 'held', ?, ?, ?, ?)`,
    )
    .run(
      c.stakeFilingId, c.stake.issuerCik, `inv:stake:${c.accession}`, alert.priority, +(decision === "digest"),
      JSON.stringify({ title: alert.title, body: alert.body, url: alert.url, priority: alert.priority }), now.toISOString(),
    ).changes;
}
