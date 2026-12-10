import type Database from "better-sqlite3";
import { formatEt } from "../format.ts";
import type { IngestContext } from "../ingest.ts";
import { SecPaused } from "../sec/client.ts";
import { parseForm4 } from "../sec/form4-parser.ts";
import { normalizeTicker } from "../sec/ticker.ts";
import { addDays } from "../signals/dates.ts";
import { buildSignals } from "../signals/signal-builder.ts";
import { NoFactsError, type FactsSource } from "./facts-source.ts";
import { ensureFacts, errorClass, factsAbsentAt, factsRequestNeeded, loadFacts } from "./facts-cache.ts";
import { computeBvps, computeTtmEps, computeValuation, type Bvps, type TtmEps } from "./fundamentals.ts";
import { daysBetween, missing, type Metric, type NullReason } from "./metric.ts";
import { countPriceCall } from "./price-calls.ts";
import { pickPriceTicker } from "./price-ticker.ts";
import { ensureBars, getBars } from "./price-cache.ts";
import type { PriceProvider } from "./price-provider.ts";
import { saveEnrichment, loadEnrichment, type EnrichStatus } from "./store.ts";
import { computeTrend, type Trend } from "./trend.ts";

/** Default for ENRICH_PRICE_WINDOW_DAYS: only signals filed within this many days get the price half. */
export const DEFAULT_PRICE_WINDOW_DAYS = 7;
/** The sweep only looks at waiting rows of signals filed within this many days. */
export const SWEEP_DAYS = 7;
/** A fetch key (a ticker's prices, a CIK's facts) that failed less than this long ago is not started again in the background. */
export const RETRY_COOLDOWN_MS = 30 * 60_000;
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
  /** Signals filed more than this many days before enrichment get no price half (default 7). */
  priceWindowDays?: number;
  /** Milliseconds clock for the retry cool-down (tests). */
  clock?: () => number;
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

export interface MissingSignal {
  id: number;
  cik: string;
  /** Filing date, `YYYY-MM-DD`. */
  filedAt: string;
  ticker: string | null;
  /** Whether the filing is inside the price window (the price half is wanted). */
  withPrice: boolean;
}

export interface FillReport {
  considered: number;
  enriched: number;
  /** Left without a row because their fetch failed a moment ago; the next run retries them. */
  skipped: number;
  statuses: Partial<Record<EnrichStatus, number>>;
  /** Epoch ms when SEC said to stop (three 403s), else null. */
  pausedUntil: number | null;
  /** Live plan purchases: never enriched, so never counted as missing. */
  planSkipped: number;
}

export interface RefreshTarget {
  id: number;
  cik: string;
}

export interface RefreshReport {
  considered: number;
  /** Rows rewritten whose fundamentals fields or status actually changed. */
  changed: number;
  /** companyfacts requests made (one per issuer whose cache was due). */
  secCalls: number;
  /** Epoch ms when SEC said to stop (three 403s), else null. */
  pausedUntil: number | null;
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

/** Tags a P/E or P/B can be computed from. */
const US_VALUATION_TAG = /^us-gaap:(EarningsPerShare|StockholdersEquity)/;

type HalfState = { state: "ok" } | { state: "skipped" | "failed" | "pending"; reason: NullReason; error?: string };

export class Enricher {
  readonly timeoutMs: number;
  readonly pollBudgetMs: number;
  private d: EnricherDeps;
  private inflight = new Map<string, Entry>();
  /** One fetch at a time per CIK (facts) and per ticker (prices), whoever asks. */
  private factsInflight = new Map<string, Promise<Half>>();
  private priceInflight = new Map<string, Promise<Half>>();
  private failedAt = new Map<string, number>();

  constructor(deps: EnricherDeps) {
    this.d = deps;
    this.timeoutMs = deps.timeoutMs;
    this.pollBudgetMs = deps.pollBudgetMs;
  }

  private log(msg: string) {
    (this.d.log ?? ((m) => console.log(`[enrich] ${m}`)))(msg);
  }

  private get window(): number {
    return this.d.priceWindowDays ?? DEFAULT_PRICE_WINDOW_DAYS;
  }

  private clock(): number {
    return (this.d.clock ?? Date.now)();
  }

  /** Name of the price provider in use, or null. */
  get priceProviderName(): string | null {
    return this.d.price?.name ?? null;
  }

  // ---- prefetch: the network halves, in parallel, never throwing ----

  private async factsHalf(t: Target, now: Date): Promise<Half> {
    try {
      const latest = this.d.db.prepare("SELECT latest_periodic_accession FROM company_cursor WHERE cik = ?").pluck().get(t.cik) as string | null | undefined;
      const r = await ensureFacts(this.d.db, this.d.facts, t.cik, now, latest ?? null);
      // SEC's 404 is a final answer, not a failure: no cooldown, no retry for 30 days.
      return r.absent ? { state: "skipped", reason: "no_sec_facts" } : { state: "ok" };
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
        onCall: provider.countsOwnRequests ? undefined : () => countPriceCall(this.d.db, provider.name, new Date()),
      });
      return { state: "ok" };
    } catch (e) {
      return { state: "error", error: errorClass(e) };
    }
  }

  private cooling(key: string): boolean {
    const at = this.failedAt.get(key);
    return at !== undefined && this.clock() - at < RETRY_COOLDOWN_MS;
  }

  /**
   * One half as a shared promise: a fetch already running for the same CIK or ticker is joined, never doubled.
   * A background start (the sweep) returns null instead of starting when the key failed in the last 30 minutes.
   * A foreground start (a filing being ingested) always runs.
   */
  private half(kind: "facts" | "price", t: Target, now: Date, background: boolean): Promise<Half> | null {
    if (kind === "price" && (!t.withPrice || !t.ticker || !this.d.price)) return this.priceHalf(t, now); // skipped, no request
    const name = kind === "facts" ? t.cik : t.ticker!;
    const map = kind === "facts" ? this.factsInflight : this.priceInflight;
    const existing = map.get(name);
    if (existing) return existing;
    if (background && this.cooling(`${kind}:${name}`)) return null;
    const run = kind === "facts" ? this.factsHalf(t, now) : this.priceHalf(t, now);
    const p = run.then((h) => {
      map.delete(name);
      if (h.state === "error" && !h.pausedUntil) this.failedAt.set(`${kind}:${name}`, this.clock());
      else this.failedAt.delete(`${kind}:${name}`);
      return h;
    });
    map.set(name, p);
    return p;
  }

  private start(key: string, t: Target, asOf: string, background = false): Entry | null {
    const now = new Date(asOf);
    const facts = this.half("facts", t, now, background);
    const price = this.half("price", t, now, background);
    if (!facts && !price) return null;
    const cooldown: Half = { state: "skipped", reason: "cooldown" };
    const entry: Entry = { promise: undefined as unknown as Promise<PrefetchResult>, ids: new Set(), asOf, result: null };
    entry.promise = Promise.all([facts ?? cooldown, price ?? cooldown]).then(([f, p]) => {
      entry.result = { facts: f, price: p };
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
    const entry = this.inflight.get(key) ?? this.start(key, t, asOf)!;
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
    if (!parsed.ok) return undefined;
    // Plan buys (10b5-1, ESPP, DRIP, 401(k)) are never enriched: no prefetch, no row.
    if (buildSignals(parsed.form4, i.filedAt).every((s) => s.planKind !== null)) return undefined;
    const cik = parsed.form4.issuerCik;
    const known = this.d.db.prepare("SELECT ticker FROM company WHERE cik = ?").pluck().get(cik) as string | undefined;
    const ticker = pickPriceTicker(this.d.db, cik, normalizeTicker(parsed.form4.tickerRaw, cik, new Map(known ? [[cik, known]] : [])));
    const asOf = i.now.toISOString();
    const t: Target = { cik, ticker, withPrice: daysBetween(i.filedAt, etDate(asOf)) <= this.window };
    const { outcome, entry } = await this.run(t, asOf, i.budget);
    if (outcome?.kind === "done" && outcome.result.facts.state === "error" && outcome.result.facts.pausedUntil) {
      throw new SecPaused(outcome.result.facts.pausedUntil);
    }
    return (signalIds, replaced) => {
      for (const id of signalIds) {
        try {
          if (this.isPlan(id)) continue;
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

  /** Live signals with no enrichment row, with what the enrichment needs to know about each. */
  missingSignals(now: Date, o: { limit?: number; newestFirst?: boolean } = {}): MissingSignal[] {
    const asOf = now.toISOString();
    const today = etDate(asOf);
    const rows = this.d.db
      .prepare(
        `SELECT s.id, s.issuer_cik AS cik, f.filed_at, coalesce(c.ticker, f.ticker) AS ticker
         FROM signal s JOIN filing f ON f.id = s.filing_id LEFT JOIN company c ON c.cik = s.issuer_cik
         WHERE s.superseded_by_filing_id IS NULL AND s.plan_kind IS NULL AND s.source = 'watchlist'
           AND NOT EXISTS (SELECT 1 FROM enrichment e WHERE e.signal_id = s.id)
         ORDER BY f.filed_at ${o.newestFirst ? "DESC" : "ASC"}, s.id ${o.newestFirst ? "DESC" : "ASC"}${o.limit === undefined ? "" : " LIMIT ?"}`,
      )
      .all(...(o.limit === undefined ? [] : [o.limit])) as { id: number; cik: string; filed_at: string; ticker: string | null }[];
    return rows.map((r) => ({
      id: r.id,
      cik: r.cik,
      filedAt: r.filed_at,
      ticker: pickPriceTicker(this.d.db, r.cik, r.ticker),
      withPrice: daysBetween(r.filed_at, today) <= this.window,
    }));
  }

  /**
   * Enrich live signals that have no enrichment row, one at a time, awaiting each issuer's fetch (within the
   * per-signal timeout). Stops at `limit`. A signal whose facts or price fetch failed in the last 30 minutes (this
   * process) is left without a row, so the next run retries it; a SEC pause stops the run. Returns what happened.
   */
  async fillMissingBatch(now: Date, o: { limit?: number; newestFirst?: boolean; onSignal?: (m: MissingSignal, status: EnrichStatus | "skipped") => void } = {}): Promise<FillReport> {
    const asOf = now.toISOString();
    const report: FillReport = { considered: 0, enriched: 0, skipped: 0, statuses: {}, pausedUntil: null, planSkipped: this.planSignalCount() };
    for (const m of this.missingSignals(now, o)) {
      report.considered++;
      const t: Target = { cik: m.cik, ticker: m.ticker, withPrice: m.withPrice };
      if (this.cooling(`facts:${t.cik}`) || (t.withPrice && t.ticker && this.d.price && this.cooling(`price:${t.ticker}`))) {
        report.skipped++;
        o.onSignal?.(m, "skipped");
        continue;
      }
      const { outcome } = await this.run(t, asOf);
      if (outcome?.kind === "done" && outcome.result.facts.state === "error" && outcome.result.facts.pausedUntil) {
        report.pausedUntil = outcome.result.facts.pausedUntil;
        break;
      }
      const status = this.enrichSignal(m.id, { asOf, outcome });
      if (status === null) continue;
      report.enriched++;
      report.statuses[status] = (report.statuses[status] ?? 0) + 1;
      o.onSignal?.(m, status);
    }
    await this.idle();
    return report;
  }

  /** Mock-mode startup: enrich every live signal without a row. Returns how many were filled. */
  async fillMissing(now: Date): Promise<number> {
    return (await this.fillMissingBatch(now)).enriched;
  }

  /**
   * Existing enrichment rows of live, non-plan signals whose signal ticker or priced ticker is `ticker` (`all`: every one),
   * oldest id first.
   */
  refreshTargets(ticker: string): RefreshTarget[] {
    const want = ticker.toLowerCase() === "all" ? null : normalizeTicker(ticker, "");
    const rows = this.d.db
      .prepare(
        `SELECT e.signal_id AS id, e.cik, e.ticker AS priced, coalesce(c.ticker, f.ticker) AS own
         FROM enrichment e JOIN signal s ON s.id = e.signal_id JOIN filing f ON f.id = s.filing_id
         LEFT JOIN company c ON c.cik = s.issuer_cik
         WHERE s.superseded_by_filing_id IS NULL AND s.plan_kind IS NULL ORDER BY e.signal_id`,
      )
      .all() as { id: number; cik: string; priced: string | null; own: string | null }[];
    return rows
      .filter((r) => want === null || normalizeTicker(r.priced, r.cik) === want || normalizeTicker(r.own, r.cik) === want)
      .map((r) => ({ id: r.id, cik: r.cik }));
  }

  /** How many companyfacts requests a refresh of these rows would send (each issuer once, only where the cache is due). */
  refreshSecCalls(targets: RefreshTarget[], now: Date): number {
    return [...new Set(targets.map((t) => t.cik))].filter((cik) => factsRequestNeeded(this.d.db, cik, now)).length;
  }

  /**
   * Recompute only the fundamentals half of existing rows under the current rules, from the facts cache; facts are
   * fetched again only for an issuer whose cache is due (`factsRequestNeeded`). Price fields, the price half's
   * state and `as_of` stay as stored. A SEC pause stops the run and leaves the remaining rows as they were.
   */
  async refreshFundamentalsBatch(now: Date, o: { ticker: string }): Promise<RefreshReport> {
    const asOfDay = etDate(now.toISOString());
    const targets = this.refreshTargets(o.ticker);
    const report: RefreshReport = { considered: targets.length, changed: 0, secCalls: 0, pausedUntil: null };
    const byCik = new Map<string, number[]>();
    for (const t of targets) byCik.set(t.cik, [...(byCik.get(t.cik) ?? []), t.id]);
    for (const [cik, ids] of byCik) {
      let fetched: Half | null = null;
      if (factsRequestNeeded(this.d.db, cik, now)) {
        report.secCalls++;
        fetched = (await this.half("facts", { cik, ticker: null, withPrice: false }, now, false))!;
        if (fetched.state === "error" && fetched.pausedUntil) {
          report.pausedUntil = fetched.pausedUntil;
          break;
        }
      }
      for (const id of ids) if (this.refreshRowFundamentals(id, asOfDay, fetched)) report.changed++;
    }
    return report;
  }

  /** Rewrites the fundamentals fields, the fundamentals half, the status and the facts part of the error. True when something changed. */
  private refreshRowFundamentals(id: number, asOfDay: string, fetched: Half | null): boolean {
    const { db } = this.d;
    const e = loadEnrichment(db, id);
    if (!e || this.isPlan(id)) return false;
    const avgPrice = db.prepare("SELECT avg_price FROM signal WHERE id = ?").pluck().get(id) as string;
    const { fundamentals, eps, bvps } = this.fundamentalsOf(e.cik, asOfDay, () => {
      if (!fetched || (fetched.state === "skipped" && fetched.reason === "cooldown")) return { state: "pending", reason: "timeout" };
      return { state: "failed", reason: "no_facts", error: fetched.state === "error" ? fetched.error : "no_data" };
    });
    // The price half is whatever was stored: only its state is read back, to put the row's status together.
    const priceReason = e.reasons.halves.price;
    const priceState: HalfState =
      priceReason === "ok" ? { state: "ok" }
      : priceReason === "backfill_no_price" ? { state: "skipped", reason: "backfill_no_price" }
      : priceReason === "timeout" ? { state: "pending", reason: "timeout" }
      : { state: "failed", reason: priceReason as NullReason };
    let val = computeValuation({ close: e.close, avgPrice, eps, bvps });
    if (priceState.state !== "ok") {
      const m = missing(priceState.reason);
      val = { ...val, peTtm: m, pb: m };
    }
    const states = [fundamentals, priceState];
    const applicable = states.filter((h) => h.state !== "skipped");
    const okCount = applicable.filter((h) => h.state === "ok").length;
    const status: EnrichStatus = states.some((h) => h.state === "pending")
      ? "timeout"
      : okCount === applicable.length ? "ok" : okCount > 0 ? "partial" : "failed";
    const errors = [
      ...(e.error ?? "").split("; ").filter((x) => x.startsWith("price:")),
      ...(fundamentals.state === "failed" && fundamentals.error ? [`facts:${fundamentals.error}`] : []),
    ];
    const why = (m: Metric): NullReason | null => (m.value === null ? m.reason : null);
    const next = {
      ...e,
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
      status,
      reasons: {
        fields: {
          ...e.reasons.fields,
          eps_ttm: why(eps), pe_ttm: why(val.peTtm), pe_at_insider_price: why(val.peAtInsiderPrice), bvps: why(bvps), pb: why(val.pb),
        },
        halves: { ...e.reasons.halves, fundamentals: fundamentals.state === "ok" ? "ok" : fundamentals.reason },
      },
      error: errors.length ? errors.join("; ") : null,
    };
    if (JSON.stringify(next) === JSON.stringify(e)) return false;
    saveEnrichment(db, next);
    return true;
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

  /** The fundamentals half from the facts cache (and what is known about SEC having none), under the current rules. */
  private fundamentalsOf(
    cik: string,
    asOfDay: string,
    gone: () => HalfState & { state: "failed" | "pending" },
  ): { fundamentals: HalfState; eps: TtmEps; bvps: Bvps } {
    const { db } = this.d;
    let facts = null;
    let factsError: string | undefined;
    try {
      facts = loadFacts(db, cik);
    } catch (e) {
      factsError = errorClass(e);
    }
    if (facts && facts.foreign && !Object.keys(facts.tags).some((k) => US_VALUATION_TAG.test(k))) {
      // IFRS or non-USD reporter: nothing us-gaap to compute from, and no currency conversion.
      const reason = "foreign_filer_unsupported";
      return { fundamentals: { state: "skipped", reason }, eps: noEps(reason), bvps: noBvps(reason) };
    }
    if (facts) {
      return { fundamentals: { state: "ok" }, eps: computeTtmEps(facts, this.d.factsAsOf ?? asOfDay), bvps: computeBvps(facts) };
    }
    if (factsAbsentAt(db, cik) !== null) {
      // SEC answered 404 (closed-end funds and the like): not applicable, so the half does not count against the row.
      const reason = "no_sec_facts";
      return { fundamentals: { state: "skipped", reason }, eps: noEps(reason), bvps: noBvps(reason) };
    }
    const g = gone();
    const reason: NullReason =
      g.state === "pending" ? "timeout" : g.error === NoFactsError.name || g.error === "no_data" ? "no_facts" : "facts_unavailable";
    return { fundamentals: { state: g.state, reason, error: factsError ?? g.error }, eps: noEps(reason), bvps: noBvps(reason) };
  }

  /** Live signals that are plan purchases (10b5-1, ESPP, DRIP, 401(k)): they never get an enrichment row. */
  planSignalCount(): number {
    return this.d.db.prepare("SELECT count(*) FROM signal WHERE superseded_by_filing_id IS NULL AND plan_kind IS NOT NULL").pluck().get() as number;
  }

  /** A plan buy (10b5-1, ESPP, DRIP, 401(k)): never enriched. */
  private isPlan(signalId: number): boolean {
    return this.d.db.prepare("SELECT plan_kind FROM signal WHERE id = ?").pluck().get(signalId) !== null;
  }

  /**
   * Compute the enrichment of one signal from the facts and price caches and upsert its row. Returns null, writing
   * nothing, for a plan buy. The row's `ticker` is the one prices were looked up under (an exchange-listed line
   * of the issuer when the signal's own is an OTC one).
   */
  enrichSignal(signalId: number, o: { asOf: string; outcome?: Outcome }): EnrichStatus | null {
    const { db } = this.d;
    if (this.isPlan(signalId)) return null;
    const s = db
      .prepare(
        `SELECT s.issuer_cik AS cik, s.avg_price, f.filed_at, coalesce(c.ticker, f.ticker) AS ticker
         FROM signal s JOIN filing f ON f.id = s.filing_id LEFT JOIN company c ON c.cik = s.issuer_cik WHERE s.id = ?`,
      )
      .get(signalId) as { cik: string; avg_price: string; filed_at: string; ticker: string | null };
    const asOfDay = etDate(o.asOf);
    const ticker = pickPriceTicker(db, s.cik, s.ticker);
    const outcome = o.outcome ?? null;
    const gone = (which: "facts" | "price"): HalfState & { state: "failed" | "pending" } => {
      if (outcome?.kind === "done") {
        const h = outcome.result[which];
        if (h.state === "skipped" && h.reason === "cooldown") return { state: "pending", reason: "timeout" };
        return { state: "failed", reason: "price_unavailable", error: h.state === "error" ? h.error : "no_data" };
      }
      return { state: "pending", reason: "timeout" };
    };

    // Fundamentals half.
    const { fundamentals, eps, bvps } = this.fundamentalsOf(s.cik, asOfDay, () => gone("facts"));

    // Price half.
    let price: HalfState;
    let trend: Trend;
    if (daysBetween(s.filed_at, asOfDay) > this.window) {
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
    const today = etDate(asOf);
    const rows = db
      .prepare(
        `SELECT e.signal_id AS id, e.cik, e.ticker, f.filed_at FROM enrichment e JOIN signal s ON s.id = e.signal_id
         JOIN filing f ON f.id = s.filing_id WHERE e.status = 'timeout' AND f.filed_at >= ?`,
      )
      .all(addDays(today, -SWEEP_DAYS)) as { id: number; cik: string; ticker: string | null; filed_at: string }[];
    let healed = 0;
    for (const r of rows) {
      try {
        const status = this.enrichSignal(r.id, { asOf });
        if (status !== "timeout") {
          healed++;
          continue;
        }
        const t: Target = { cik: r.cik, ticker: r.ticker, withPrice: daysBetween(r.filed_at, today) <= this.window };
        const key = `${t.cik}|${t.ticker ?? ""}|${t.withPrice ? 1 : 0}`;
        // Two waiting rows of one ticker share one entry, and so one fetch; a key that failed lately is left alone.
        const entry = this.inflight.get(key) ?? this.start(key, t, asOf, true);
        entry?.ids.add(r.id);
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
