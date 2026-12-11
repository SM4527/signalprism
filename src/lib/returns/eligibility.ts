import type Database from "better-sqlite3";
import { pickPriceTicker } from "../enrich/price-ticker.ts";
import { addDays } from "../signals/dates.ts";
import type { ReturnReason } from "./types.ts";

/** The price cache keeps 400 days; a base date needs a few days of margin inside it. */
export const OUT_OF_RANGE_DAYS = 395;

export type SkipWhy = "superseded" | "round_trip" | "plan_purchase";

export type Eligibility =
  | { kind: "none"; why: SkipWhy }
  | { kind: "unavailable"; reason: Extract<ReturnReason, "no_price_ticker" | "out_of_range"> }
  | { kind: "pending" };

export interface EligibilityInput {
  supersededByFiling: number | null;
  roundTrip: boolean;
  planKind: string | null;
  priceTicker: string | null;
  /** Earliest `filed_at` in the signal's 4/A chain (its own when it is not amended). */
  chainFiledAt: string;
  today: string;
}

/**
 * What a signal gets: no rows at all (superseded, round trip, plan purchase), rows that are already unavailable
 * (no price ticker, filed more than OUT_OF_RANGE_DAYS ago), or `pending` rows for the fill job to compute.
 * `not_found` is not decided here: only the provider's 404 tells, and the job writes it.
 */
export function classifySignal(i: EligibilityInput): Eligibility {
  if (i.supersededByFiling !== null) return { kind: "none", why: "superseded" };
  if (i.roundTrip) return { kind: "none", why: "round_trip" };
  if (i.planKind !== null) return { kind: "none", why: "plan_purchase" };
  if (i.priceTicker === null) return { kind: "unavailable", reason: "no_price_ticker" };
  if (i.chainFiledAt < addDays(i.today, -OUT_OF_RANGE_DAYS)) return { kind: "unavailable", reason: "out_of_range" };
  return { kind: "pending" };
}

export interface ReturnCandidate {
  signalId: number;
  cik: string;
  ticker: string | null;
  filedAt: string;
  chainFiledAt: string;
  eligibility: Eligibility;
}

/**
 * Every signal with its eligibility, read from the database alone (no network, nothing written). The chain's
 * earliest filing date follows `filing.amends_id` back to the first filing, so a 4/A counts from when the buy
 * first became public.
 */
export function loadReturnCandidates(db: Database.Database, today: string): ReturnCandidate[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE chain(start_id, id, filed_at, amends_id) AS (
         SELECT id, id, filed_at, amends_id FROM filing
         UNION
         SELECT c.start_id, f.id, f.filed_at, f.amends_id FROM chain c JOIN filing f ON f.id = c.amends_id
       ), earliest AS (SELECT start_id, min(filed_at) AS filed_at FROM chain GROUP BY start_id)
       SELECT s.id, s.issuer_cik AS cik, f.filed_at, e.filed_at AS chain_filed_at, s.superseded_by_filing_id AS superseded,
              s.round_trip, s.plan_kind, coalesce(c.ticker, f.ticker) AS ticker
       FROM signal s JOIN filing f ON f.id = s.filing_id JOIN earliest e ON e.start_id = f.id
       LEFT JOIN company c ON c.cik = s.issuer_cik
       WHERE s.source = 'watchlist'
       ORDER BY s.id`,
    )
    .all() as { id: number; cik: string; filed_at: string; chain_filed_at: string; superseded: number | null; round_trip: number; plan_kind: string | null; ticker: string | null }[];
  return rows.map((r) => {
    const ticker = pickPriceTicker(db, r.cik, r.ticker);
    return {
      signalId: r.id, cik: r.cik, ticker, filedAt: r.filed_at, chainFiledAt: r.chain_filed_at,
      eligibility: classifySignal({ supersededByFiling: r.superseded, roundTrip: r.round_trip === 1, planKind: r.plan_kind, priceTicker: ticker, chainFiledAt: r.chain_filed_at, today }),
    };
  });
}
