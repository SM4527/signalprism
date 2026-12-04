import type Database from "better-sqlite3";
import { formatEt } from "../format.ts";
import { getPollStatus } from "../poll/poll-all.ts";
import { factsRequestNeeded } from "./facts-cache.ts";
import { priceCallsInHour } from "./price-calls.ts";
import { priceRequestNeeded } from "./price-cache.ts";
import { type Enricher, type FillReport, type MissingSignal, type RefreshReport } from "./service.ts";
import { TIINGO_HOURLY_LIMIT } from "./tiingo-price-provider.ts";

export const DEFAULT_LIMIT = 25;

export interface PlanLine extends MissingSignal {
  /** A SEC companyfacts request this signal needs (not already counted for its issuer). */
  secCall: boolean;
  /** A price provider request this signal needs (not already counted for its ticker). */
  priceCall: boolean;
  /** Why the price half is not wanted, when it is not. */
  priceNote: string | null;
}

export interface Plan {
  lines: PlanLine[];
  secCalls: number;
  priceCalls: number;
  priceProvider: string | null;
  /** Provider requests still allowed this UTC hour by the provider's own guard, when it has one. */
  priceHourlyLeft: number | null;
  secPausedUntil: string | null;
}

const etDay = (now: Date) => formatEt(now.toISOString()).slice(0, 10);

/** What a run would do, from the database alone: no network, nothing written. Each issuer and ticker is counted once. */
export function planEnrichMissing(db: Database.Database, enricher: Enricher, now: Date, limit: number): Plan {
  const provider = enricher.priceProviderName;
  const today = etDay(now);
  const seenCik = new Set<string>();
  const seenTicker = new Set<string>();
  const lines: PlanLine[] = enricher.missingSignals(now, { limit, newestFirst: true }).map((m) => {
    const secCall = !seenCik.has(m.cik) && factsRequestNeeded(db, m.cik, now);
    seenCik.add(m.cik);
    let priceCall = false;
    let priceNote: string | null = null;
    if (!m.withPrice) priceNote = "outside the price window";
    else if (!m.ticker) priceNote = "no ticker";
    else if (!provider) priceNote = "no price provider";
    else if (!seenTicker.has(m.ticker)) {
      priceCall = priceRequestNeeded(db, m.ticker, today);
      seenTicker.add(m.ticker);
    }
    return { ...m, secCall, priceCall, priceNote };
  });
  return {
    lines,
    secCalls: lines.filter((l) => l.secCall).length,
    priceCalls: lines.filter((l) => l.priceCall).length,
    priceProvider: provider,
    priceHourlyLeft: provider === "tiingo" ? Math.max(0, TIINGO_HOURLY_LIMIT - priceCallsInHour(db, provider, now)) : null,
    secPausedUntil: getPollStatus(db, now).pausedUntil,
  };
}

/** The dry run as lines of text. Never contains a key or anything about holdings beyond the signals themselves. */
export function formatPlan(plan: Plan, total: number, planPurchases = 0): string[] {
  const out = [`${plan.lines.length} signal(s) without enrichment would be enriched (newest first), of ${total} missing in all:`];
  for (const l of plan.lines) {
    const bits = [l.secCall ? "SEC facts" : "facts cached", l.priceCall ? "price call" : (l.priceNote ?? "price cached")];
    out.push(`  #${l.id} ${l.ticker ?? "(no ticker)"} cik ${l.cik} filed ${l.filedAt}: ${bits.join(", ")}`);
  }
  out.push(`estimated SEC requests: ${plan.secCalls} (limiter: 2 per second in this script)`);
  out.push(`estimated price requests (${plan.priceProvider ?? "no provider"}): ${plan.priceCalls}`);
  if (plan.priceHourlyLeft !== null && plan.priceCalls > plan.priceHourlyLeft) {
    out.push(`note: only ${plan.priceHourlyLeft} price request(s) are left this UTC hour; the rest will fail and can be retried later`);
  }
  if (planPurchases > 0) out.push(plural(planPurchases, "plan purchase") + " skipped (never enriched)");
  if (plan.secPausedUntil) out.push(`SEC polling is paused until ${formatEt(plan.secPausedUntil)}: a real run would refuse to start`);
  return out;
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** Live signals with no enrichment row that a run could fill (plan purchases are not among them). */
export function countMissing(db: Database.Database): number {
  return db
    .prepare("SELECT count(*) FROM signal s WHERE s.superseded_by_filing_id IS NULL AND s.plan_kind IS NULL AND NOT EXISTS (SELECT 1 FROM enrichment e WHERE e.signal_id = s.id)")
    .pluck()
    .get() as number;
}

export interface RefreshPlan {
  rows: number;
  issuers: number;
  secCalls: number;
  secPausedUntil: string | null;
}

/** What `--refresh-fundamentals` would do, from the database alone: rows, issuers and the companyfacts requests the due caches need. */
export function planRefreshFundamentals(db: Database.Database, enricher: Enricher, now: Date, ticker: string): RefreshPlan {
  const targets = enricher.refreshTargets(ticker);
  return {
    rows: targets.length,
    issuers: new Set(targets.map((t) => t.cik)).size,
    secCalls: enricher.refreshSecCalls(targets, now),
    secPausedUntil: getPollStatus(db, now).pausedUntil,
  };
}

export function formatRefreshPlan(plan: RefreshPlan, ticker: string): string[] {
  const out = [
    `${plural(plan.rows, "existing row")} of ${ticker.toLowerCase() === "all" ? "all tickers" : ticker.toUpperCase()} (${plural(plan.issuers, "issuer")}) would have only their fundamentals recomputed; price fields and as_of stay as stored`,
    `estimated SEC requests: ${plan.secCalls} (only issuers whose facts cache is due; limiter: 2 per second in this script)`,
    "estimated price requests: 0",
  ];
  if (plan.secPausedUntil) out.push(`SEC polling is paused until ${formatEt(plan.secPausedUntil)}: a real run would refuse to start`);
  return out;
}

/** A real refresh. Refuses while SEC polling is paused. */
export async function runRefreshFundamentals(db: Database.Database, enricher: Enricher, now: Date, ticker: string): Promise<RefreshReport> {
  const paused = getPollStatus(db, now).pausedUntil;
  if (paused) throw new Error(`SEC polling is paused until ${formatEt(paused)}; try again after that`);
  return enricher.refreshFundamentalsBatch(now, { ticker });
}

export function formatRefreshReport(r: RefreshReport): string[] {
  const out = [`recomputed the fundamentals of ${plural(r.considered, "row")}: ${r.changed} changed, ${r.secCalls} SEC request(s)`];
  if (r.pausedUntil) out.push(`SEC asked us to stop; paused until ${formatEt(new Date(r.pausedUntil).toISOString())}. The remaining rows were left as they were.`);
  return out;
}

/** A real run. Refuses while SEC polling is paused. Returns the report; the caller prints it. */
export async function runEnrichMissing(db: Database.Database, enricher: Enricher, now: Date, limit: number, onLine: (s: string) => void): Promise<FillReport> {
  const paused = getPollStatus(db, now).pausedUntil;
  if (paused) throw new Error(`SEC polling is paused until ${formatEt(paused)}; try again after that`);
  return enricher.fillMissingBatch(now, {
    limit,
    newestFirst: true,
    onSignal: (m, status) => onLine(`  #${m.id} ${m.ticker ?? "(no ticker)"} filed ${m.filedAt}: ${status}`),
  });
}

export function formatReport(r: FillReport): string[] {
  const by = Object.entries(r.statuses).map(([k, v]) => `${v} ${k}`).join(", ");
  const out = [`enriched ${r.enriched} of ${r.considered}${by ? ` (${by})` : ""}${r.skipped ? `; ${r.skipped} skipped after a recent failure, run again later` : ""}`];
  if (r.planSkipped > 0) out.push(plural(r.planSkipped, "plan purchase") + " skipped (never enriched)");
  if (r.pausedUntil) out.push(`SEC asked us to stop; paused until ${formatEt(new Date(r.pausedUntil).toISOString())}. The remaining signals were left as they were.`);
  return out;
}
