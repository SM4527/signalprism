import type Database from "better-sqlite3";
import { formatEt } from "@/lib/format";
import type { IngestContext } from "@/lib/ingest";
import { SecPaused } from "@/lib/sec/client";
import { parseForm4 } from "@/lib/sec/form4-parser";
import { normalizeTicker } from "@/lib/sec/ticker";
import { addDays } from "@/lib/signals/dates";
import { buildSignals } from "@/lib/signals/signal-builder";
import { NoFactsError, type FactsSource } from "./facts-source";
import { ensureFacts, errorClass, loadFacts } from "./facts-cache";
import { computeBvps, computeTtmEps, computeValuation, type Bvps, type TtmEps } from "./fundamentals";
import { daysBetween, missing, type Metric, type NullReason } from "./metric";
import { countPriceCall } from "./price-calls";
import { ensureBars, getBars } from "./price-cache";
import type { PriceProvider } from "./price-provider";
import { saveEnrichment, loadEnrichment, type EnrichStatus } from "./store";
import { computeTrend, type Trend } from "./trend";

/** Only signals filed within this many days get the price half; older ones are first-run history. */
export const PRICE_WINDOW_DAYS = 7;
/** A superseded signal's enrichment is reused when younger than this. */
export const REUSE_MAX_AGE_MS = 86_400_000;

export interface EnricherDeps {
  db: Database.Database;
  facts: FactsSource;
  /** Null when no price provider is usable; `priceSkip` says why (the half is then skipped, never fatal). */
  price: PriceProvider | null;
  timeoutMs: number;
  /** Cap on the total time one poll spends awaiting prefetches. */
  pollBudgetMs: number;
  /** Reference date for the fundamentals staleness check; mock mode pins it to the fixtures' capture date. */
  factsAsOf?: string;
  log?: (msg: string) => void;
}

type Half = { state: "ok" } | { state: "skipped"; reason: string } | { state: "error"; error: string; pausedUntil?: number };
export interface PrefetchResult {
  facts: Half;
  price: Half;
}
export type Outcome = { kind: "done"; result: PrefetchResult } | { kind: "pending" } | null;

interface Target {
  cik: string;
  ticker: string | null;
  withPrice: boolean;
}

interface Entry {
  promise: Promise<PrefetchResult>;
  /** Signals enriched while this prefetch was still running; re-enriched when it finishes. */
  ids: Set<number>;
  asOf: string;
  result: PrefetchResult | null;
}

export interface PollBudget {
  leftMs: number;
}

const etDate = (iso: string) => formatEt(iso).slice(0, 10);

const noEps = (reason: NullReason): TtmEps => ({ ...missing(reason), tag: null, derivedQ4: false, periodEnd: null, quarters: [] });
const noBvps = (reason: NullReason): Bvps => ({
  ...missing(reason), equityTag: null, equityIncludesNci: null, equityEnd: null, sharesEnd: null, sharesSource: null,
});
const noTrend = (reason: NullReason): Trend => {
  const m = missing(reason);
  return { close: m, closeDate: null, dma200: m, pctVsDma: m, high52w: m, low52w: m, pos52w: m };
};

type HalfState = { state: "ok" } | { state: "skipped" | "failed" | "pending"; reason: NullReason; error?: string };

export class Enricher {
  readonly timeoutMs: number;
  readonly pollBudgetMs: number;
  private d: EnricherDeps;
  private inflight = new Map<string, Entry>();

  constructor(deps: EnricherDeps) {
    this.d = deps;
    this.timeoutMs = deps.timeoutMs;
    this.pollBudgetMs = deps.pollBudgetMs;
  }

  private log(msg: string) {
    (this.d.log ?? ((m) => console.log(`[enrich] ${m}`)))(msg);
  }

  /** Name of the price provider in use, or null. */
  get priceProviderName(): string | null {
    return this.d.price?.name ?? null;
  }

  // ---- prefetch: the network halves, in parallel, never throwing ----

  private async factsHalf(t: Target, now: Date): Promise<Half> {
    try {
      const latest = this.d.db.prepare("SELECT latest_periodic_accession FROM company_cursor WHERE cik = ?").pluck().get(t.cik) as string | null | undefined;
      await ensureFacts(this.d.db, this.d.facts, t.cik, now, latest ?? null);
      return { state: "ok" };
    } catch (e) {
      return e instanceof SecPaused ? { state: "error", error: "SecPaused", pausedUntil: e.until } : { state: "error", error: errorClass(e) };
    }
  }

  private async priceHalf(t: Target, now: Date): Promise<Half> {
    if (!t.withPrice) return { state: "skipped", reason: "backfill_no_price" };
    if (!t.ticker) return { state: "skipped", reason: "no_ticker" };
    const provider = this.d.price;
    if (!provider) return { state: "skipped", reason: "price_unconfigured" };
    try {
      await ensureBars(this.d.db, provider, t.ticker, etDate(now.toISOString()), {
        onCall: () => countPriceCall(this.d.db, provider.name, new Date()),
      });
      return { state: "ok" };
    } catch (e) {
      return { state: "error", error: errorClass(e) };
    }
  }

  private start(key: string, t: Target, asOf: string): Entry {
    const now = new Date(asOf);
    const entry: Entry = { promise: undefined as unknown as Promise<PrefetchResult>, ids: new Set(), asOf, result: null };
    entry.promise = Promise.all([this.factsHalf(t, now), this.priceHalf(t, now)]).then(([facts, price]) => {
      entry.result = { facts, price };
      this.inflight.delete(key);
      this.reenrich(entry);
      return entry.result;
    });
    this.inflight.set(key, entry);
    return entry;
  }

  /** Late completion: store the enrichment of every signal that was enriched while this prefetch ran. */
  private reenrich(entry: Entry): void {
    if (entry.ids.size === 0) return;
    try {
      this.d.db.transaction(() => {
        for (const id of entry.ids) this.enrichSignal(id, { asOf: entry.asOf, outcome: { kind: "done", result: entry.result! } });
      })();
    } catch (e) {
      this.log(`late enrichment not stored: ${errorClass(e)}`);
    }
  }

  private async run(t: Target, asOf: string, budget?: PollBudget): Promise<{ outcome: Outcome; entry: Entry }> {
    const key = `${t.cik}|${t.ticker ?? ""}|${t.withPrice ? 1 : 0}`;
    const entry = this.inflight.get(key) ?? this.start(key, t, asOf);
    const wait = Math.min(this.timeoutMs, budget ? Math.max(budget.leftMs, 0) : Infinity);
    if (wait <= 0) return { outcome: { kind: "pending" }, entry };
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      entry.promise,
      new Promise<null>((ok) => {
        timer = setTimeout(() => ok(null), wait);
      }),
    ]);
    clearTimeout(timer);
    if (budget) budget.leftMs -= Date.now() - started;
    return { outcome: result ? { kind: "done", result } : { kind: "pending" }, entry };
  }

  /**
   * Before ingesting a filing: when it will make signals, await the prefetch of its issuer (within the per-signal
   * timeout and what is left of the poll's budget) and return the hook for `ingestFiling`. The prefetch is never
   * cancelled: past the timeout or budget it finishes in the background and re-enriches the signals the hook registered.
   * Returns undefined when the filing makes no signals. Throws SecPaused when SEC paused us during the prefetch.
   */
  async prepare(i: { filedAt: string; xml: string; now: Date; budget?: PollBudget }): Promise<IngestContext["enrich"] | undefined> {
    const parsed = parseForm4(i.xml);
    if (!parsed.ok || buildSignals(parsed.form4, i.filedAt).length === 0) return undefined;
    const cik = parsed.form4.issuerCik;
    const known = this.d.db.prepare("SELECT ticker FROM company WHERE cik = ?").pluck().get(cik) as string | undefined;
    const ticker = normalizeTicker(parsed.form4.tickerRaw, cik, new Map(known ? [[cik, known]] : []));
    const asOf = i.now.toISOString();
    const t: Target = { cik, ticker, withPrice: daysBetween(i.filedAt, etDate(asOf)) <= PRICE_WINDOW_DAYS };
    const { outcome, entry } = await this.run(t, asOf, i.budget);
    if (outcome?.kind === "done" && outcome.result.facts.state === "error" && outcome.result.facts.pausedUntil) {
      throw new SecPaused(outcome.result.facts.pausedUntil);
    }
    return (signalIds, replaced) => {
      for (const id of signalIds) {
        try {
          const old = replaced.get(id);
          if (old && this.reuse(old.id, id, asOf)) continue;
          // The prefetch may have finished between the await and this synchronous hook.
          const now: Outcome = entry.result ? { kind: "done", result: entry.result } : outcome;
          this.enrichSignal(id, { asOf, outcome: now });
          if (!entry.result) entry.ids.add(id);
        } catch (e) {
          // Enrichment must never block the alert. The sweep or a later signal can fill the gap.
          this.log(`enrichment skipped for a signal: ${errorClass(e)}`);
        }
      }
    };
  }

  /** A 4/A that replaces a signal reuses the original's enrichment when it is under a day old and usable. */
  private reuse(oldId: number, newId: number, asOf: string): boolean {
    const old = loadEnrichment(this.d.db, oldId);
    if (!old || (old.status !== "ok" && old.status !== "partial")) return false;
    if (Date.parse(asOf) - Date.parse(old.asOf) >= REUSE_MAX_AGE_MS) return false;
    saveEnrichment(this.d.db, { ...old, signalId: newId });
    return true;
  }

  // ---- compute: caches only, synchronous, safe inside the ingest transaction ----

  /** Compute the enrichment of one signal from the facts and price caches and upsert its row. */
  enrichSignal(signalId: number, o: { asOf: string; outcome?: Outcome }): EnrichStatus {
    const { db } = this.d;
    const s = db
      .prepare(
        `SELECT s.issuer_cik AS cik, s.avg_price, f.filed_at, coalesce(c.ticker, f.ticker) AS ticker
         FROM signal s JOIN filing f ON f.id = s.filing_id LEFT JOIN company c ON c.cik = s.issuer_cik WHERE s.id = ?`,
      )
      .get(signalId) as { cik: string; avg_price: string; filed_at: string; ticker: string | null };
    const asOfDay = etDate(o.asOf);
    const ticker = normalizeTicker(s.ticker, s.cik);
    const outcome = o.outcome ?? null;
    const gone = (which: "facts" | "price"): HalfState & { state: "failed" | "pending" } => {
      if (outcome?.kind === "done") {
        const h = outcome.result[which];
        return { state: "failed", reason: "price_unavailable", error: h.state === "error" ? h.error : "no_data" };
      }
      return { state: "pending", reason: "timeout" };
    };

    // Fundamentals half.
    let facts = null;
    let factsError: string | undefined;
    try {
      facts = loadFacts(db, s.cik);
    } catch (e) {
      factsError = errorClass(e);
    }
    let fundamentals: HalfState;
    let eps: TtmEps;
    let bvps: Bvps;
    if (facts) {
      fundamentals = { state: "ok" };
      eps = computeTtmEps(facts, this.d.factsAsOf ?? asOfDay);
      bvps = computeBvps(facts);
    } else {
      const g = gone("facts");
      const reason: NullReason =
        g.state === "pending" ? "timeout" : g.error === NoFactsError.name || g.error === "no_data" ? "no_facts" : "facts_unavailable";
      fundamentals = { state: g.state, reason, error: factsError ?? g.error };
      eps = noEps(reason);
      bvps = noBvps(reason);
    }

    // Price half.
    let price: HalfState;
    let trend: Trend;
    if (daysBetween(s.filed_at, asOfDay) > PRICE_WINDOW_DAYS) {
      price = { state: "skipped", reason: "backfill_no_price" };
      trend = noTrend("backfill_no_price");
    } else if (!ticker) {
      price = { state: "failed", reason: "no_ticker" };
      trend = noTrend("no_ticker");
    } else if (!this.d.price) {
      price = { state: "failed", reason: "price_unconfigured" };
      trend = noTrend("price_unconfigured");
    } else {
      const bars = getBars(db, ticker);
      if (bars.length > 0) {
        price = { state: "ok" };
        trend = computeTrend(bars);
      } else {
        const g = gone("price");
        price = g;
        trend = noTrend(g.state === "pending" ? "timeout" : "price_unavailable");
      }
    }

    let val = computeValuation({ close: trend.close.value, avgPrice: s.avg_price, eps, bvps });
    if (price.state !== "ok") {
      const m = missing(price.reason);
      val = { ...val, peTtm: m, pb: m };
    }

    const states = [fundamentals, price];
    const applicable = states.filter((h) => h.state !== "skipped");
    const okCount = applicable.filter((h) => h.state === "ok").length;
    const status: EnrichStatus = states.some((h) => h.state === "pending")
      ? "timeout"
      : okCount === applicable.length
        ? "ok"
        : okCount > 0
          ? "partial"
          : "failed";
    const errors = [
      fundamentals.state === "failed" && fundamentals.error ? `facts:${fundamentals.error}` : null,
      price.state === "failed" && price.error ? `price:${price.error}` : null,
    ].filter(Boolean);
    const why = (m: Metric): NullReason | null => (m.value === null ? m.reason : null);

    saveEnrichment(db, {
      signalId,
      cik: s.cik,
      ticker,
      asOf: o.asOf,
      close: trend.close.value,
      closeDate: trend.closeDate,
      dma200: trend.dma200.value,
      pctVsDma: trend.pctVsDma.value,
      high52w: trend.high52w.value,
      low52w: trend.low52w.value,
      pos52w: trend.pos52w.value,
      epsTtm: eps.value,
      epsBasis: eps.tag,
      epsQ4Derived: eps.derivedQ4,
      peTtm: val.peTtm.value,
      peAtInsiderPrice: val.peAtInsiderPrice.value,
      bvps: bvps.value,
      equityTag: bvps.equityTag,
      equityIncludesNci: bvps.equityIncludesNci,
      pb: val.pb.value,
      fundamentalsPeriodEnd: eps.periodEnd,
      priceSource: price.state === "ok" || price.state === "failed" ? (this.d.price?.name ?? null) : null,
      status,
      reasons: {
        fields: {
          close: why(trend.close), dma200: why(trend.dma200), pct_vs_dma: why(trend.pctVsDma), high_52w: why(trend.high52w),
          low_52w: why(trend.low52w), pos_52w: why(trend.pos52w), eps_ttm: why(eps), pe_ttm: why(val.peTtm),
          pe_at_insider_price: why(val.peAtInsiderPrice), bvps: why(bvps), pb: why(val.pb),
        },
        halves: {
          fundamentals: fundamentals.state === "ok" ? "ok" : fundamentals.reason,
          price: price.state === "ok" ? "ok" : price.reason,
        },
      },
      error: errors.length ? errors.join("; ") : null,
    });
    return status;
  }

  // ---- sweep: pick up rows left waiting ----

  /**
   * At the start of a poll: recompute, from the caches only, the rows still waiting (status timeout) of signals
   * filed within 7 days. Rows that stay incomplete start a background prefetch (not awaited) whose completion
   * re-enriches them, so a restart that lost the pending work heals within a poll or two.
   */
  sweep(now: Date): number {
    const { db } = this.d;
    const asOf = now.toISOString();
    const since = addDays(etDate(asOf), -PRICE_WINDOW_DAYS);
    const rows = db
      .prepare(
        `SELECT e.signal_id AS id, e.cik, e.ticker FROM enrichment e JOIN signal s ON s.id = e.signal_id
         JOIN filing f ON f.id = s.filing_id WHERE e.status = 'timeout' AND f.filed_at >= ?`,
      )
      .all(since) as { id: number; cik: string; ticker: string | null }[];
    let healed = 0;
    for (const r of rows) {
      try {
        const status = this.enrichSignal(r.id, { asOf });
        if (status !== "timeout") {
          healed++;
          continue;
        }
        const t: Target = { cik: r.cik, ticker: r.ticker, withPrice: true };
        const key = `${t.cik}|${t.ticker ?? ""}|1`;
        (this.inflight.get(key) ?? this.start(key, t, asOf)).ids.add(r.id);
      } catch (e) {
        this.log(`sweep skipped a signal: ${errorClass(e)}`);
      }
    }
    return healed;
  }

  /** Resolves when no prefetch is running (tests and shutdown). */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) await Promise.all([...this.inflight.values()].map((e) => e.promise));
  }
}
