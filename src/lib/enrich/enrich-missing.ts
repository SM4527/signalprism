import type Database from "better-sqlite3";
import { formatEt } from "../format.ts";
import { getPollStatus } from "../poll/poll-all.ts";
import { factsRequestNeeded } from "./facts-cache.ts";
import { priceCallsInHour } from "./price-calls.ts";
import { priceRequestNeeded } from "./price-cache.ts";
import { type Enricher, type FillReport, type MissingSignal } from "./service.ts";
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
export function formatPlan(plan: Plan, total: number): string[] {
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
  if (plan.secPausedUntil) out.push(`SEC polling is paused until ${formatEt(plan.secPausedUntil)}: a real run would refuse to start`);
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
  if (r.pausedUntil) out.push(`SEC asked us to stop; paused until ${formatEt(new Date(r.pausedUntil).toISOString())}. The remaining signals were left as they were.`);
  return out;
}
