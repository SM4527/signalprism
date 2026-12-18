/** Runs once at server start: validates config, opens the DB (applies migrations), seeds defaults. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { loadConfig } = await import("@/lib/config");
  const { getDb } = await import("@/lib/db");
  const { seedDefaults } = await import("@/lib/signals/rules");
  const config = loadConfig();
  // The sample stack starts from an empty database every time, so it always reflects the current fixtures.
  const { resetSampleDb, markSampleDb } = await import("@/lib/sample-reset");
  if (resetSampleDb(config.DB_PATH, config.DATA_MODE)) console.log("[startup] sample database rebuilt from the fixtures");
  const db = getDb(config.DB_PATH);
  // Only an empty mock database is marked as a sample build; a mock-mode file with filings in it is left unmarked.
  if (config.DATA_MODE === "mock" && db.prepare("SELECT count(*) FROM filing").pluck().get() === 0) markSampleDb(db);
  seedDefaults(db, config.PUSH_PORTFOLIO_HINT, config.INVESTOR_F4_MIN_VALUE, config.INVESTOR_13G_MODE, config.INVESTOR_13F_SUMMARY_MODE);
  const { reclassifyPlanBuys } = await import("@/lib/signals/reclassify");
  const reclassified = reclassifyPlanBuys(db, new Date().toISOString().slice(0, 10));
  if (reclassified > 0) console.log(`[startup] reclassified plan buys in ${reclassified} filings`);
  const { backfillRoundTrips } = await import("@/lib/signals/round-trip-backfill");
  const tripped = backfillRoundTrips(db, new Date().toISOString().slice(0, 10));
  if (tripped > 0) console.log(`[startup] flagged round trips in ${tripped} filings`);
  if (config.DATA_MODE === "mock") {
    // The sample stack's followed investors come from the committed sample file; the personal stack never loads one.
    const { seedInvestors, readInvestorSeed } = await import("@/lib/investors/seed");
    const { ensureTickerMap } = await import("@/lib/watchlist/ensure-ticker-map");
    await ensureTickerMap(db, config, new Date());
    seedInvestors(db, readInvestorSeed(), new Date());
    const { seedSampleEnriched, seedSample, seedSamplePollRuns, seedSampleInvestorFilings, seedSampleStakeFilings, seedSampleF13Filings, seedSampleSplitsFilings } = await import("@/lib/seed-sample");
    const { buildEnricher } = await import("@/lib/enrich/providers");
    const today = new Date().toISOString().slice(0, 10);
    const enricher = buildEnricher(db, config, null, config.SEC_DATA_URL);
    // The superinvestor badge is decided when an insider signal is created, so the followed investors' 13D/13G and 13F
    // filings go in first (13D/13G before 13F: its CUSIP row), then the signals.
    seedSampleStakeFilings(db, today);
    seedSampleF13Filings(db, today);
    seedSampleSplitsFilings(db, today);
    if (enricher) await seedSampleEnriched(db, today, enricher);
    else seedSample(db, today);
    await seedSampleInvestorFilings(db, today, null);
    // A sample database from before enrichment existed heals itself: enrich the signals that have no row.
    const filled = enricher ? await enricher.fillMissing(new Date()) : 0;
    if (filled > 0) console.log(`[startup] enriched ${filled} seeded signals`);
    seedSamplePollRuns(db, new Date());
    // Returns after filing from the mock price series: the sample's one fill, since it has no scheduler.
    const { buildPriceProvider } = await import("@/lib/enrich/providers");
    const { seedSampleReturns } = await import("@/lib/returns/seed");
    const prices = buildPriceProvider(config, new Date(), db).provider;
    if (prices) await seedSampleReturns(db, prices, new Date(), config.RETURN_HORIZONS, config.RETURN_BENCHMARK);
    // The sample stack has no scheduler: log the would-be messages once, here.
    const { deliverOnce } = await import("@/lib/notify/runtime");
    await deliverOnce(db, config);
  }
  // 13F period statuses depend on the clock: evaluate once at startup in both modes (the sample stack has no scheduler; live
  // also gets the daily tick). Sends nothing.
  const { runF13DailyStatuses, startScheduler } = await import("@/lib/scheduler");
  const f13Line = runF13DailyStatuses(db, new Date());
  if (f13Line) console.log(`[startup] ${f13Line}`);
  startScheduler(db, config);
  // Upgraded live databases start with no exchange data: load it once in the background (never blocks startup).
  const { ensureTickerExchanges } = await import("@/lib/watchlist/ensure-ticker-map");
  void ensureTickerExchanges(db, config).then((n) => n > 0 && console.log(`[startup] loaded exchanges for ${n} tickers`));
  const { startFolioRefresh } = await import("@/lib/watchlist/folio-timer");
  startFolioRefresh(db, config);
}
