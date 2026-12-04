import type Database from "better-sqlite3";
import type { Config } from "../config.ts";
import { formatEt } from "../format.ts";
import type { SecClient } from "../sec/client.ts";
import { FixtureFactsSource, SecFactsSource, type FactsSource } from "./facts-source.ts";
import { sampleBuyAnchors } from "../seed-sample.ts";
import { TiingoPriceProvider } from "./tiingo-price-provider.ts";
import { MockPriceProvider } from "./mock-price-provider.ts";
import type { PriceProvider } from "./price-provider.ts";
import { Enricher } from "./service.ts";

/** The day the fixture companyfacts were captured: mock mode measures staleness from here, so the sample never ages out. */
export const MOCK_FACTS_AS_OF = "2026-12-03";

export interface PriceSetup {
  provider: PriceProvider | null;
  /** Why the price half is off, for one log line; null when a provider is in use. Never contains a key or a raw env value. */
  note: string | null;
}

const etDay = (now: Date) => formatEt(now.toISOString()).slice(0, 10);

const KNOWN_PROVIDERS = ["none", "mock", "tiingo"];

/** The price provider the config asks for. Nothing here can refuse to start: an unusable setup skips the price half. */
export function buildPriceProvider(config: Config, now: Date, db: Database.Database): PriceSetup {
  const name = (config.PRICE_PROVIDER ?? (config.DATA_MODE === "mock" ? "mock" : "none")).toLowerCase();
  // PRICE_PROVIDER is user input and may hold a pasted key: only a known name is ever echoed into a note.
  if (!KNOWN_PROVIDERS.includes(name)) return { provider: null, note: "price half off: PRICE_PROVIDER is not a supported provider (supported: tiingo)" };
  if (name === "none") return { provider: null, note: "price half off: PRICE_PROVIDER is none" };
  if (name === "mock") {
    return config.DATA_MODE === "mock"
      ? { provider: new MockPriceProvider({ today: etDay(now), anchors: sampleBuyAnchors(now.toISOString().slice(0, 10)) }), note: null }
      : { provider: null, note: "price half off: PRICE_PROVIDER=mock is only for the sample stack" };
  }
  // A live provider needs a key; without one the price half is skipped (fundamentals still run) and nothing refuses to start.
  if (!config.PRICE_API_KEY) return { provider: null, note: `price half off: PRICE_API_KEY is not set for provider "${name}"` };
  return { provider: new TiingoPriceProvider({ key: config.PRICE_API_KEY, db }), note: null };
}

const logged = new Set<string>();
const logOnce = (msg: string) => {
  if (logged.has(msg)) return;
  logged.add(msg);
  console.log(`[enrich] ${msg}`);
};

/** The enricher for this process, or null when ENRICH_ENABLED is false. Mock mode never touches SEC or a price API. */
export function buildEnricher(
  db: Database.Database,
  config: Config,
  client: SecClient | null,
  dataUrl: string,
  now = new Date(),
): Enricher | null {
  if (!config.ENRICH_ENABLED) return null;
  const mock = config.DATA_MODE === "mock";
  const facts: FactsSource = mock || !client ? new FixtureFactsSource() : new SecFactsSource(client, dataUrl);
  const price = buildPriceProvider(config, now, db);
  if (price.note) logOnce(price.note);
  return new Enricher({
    db,
    facts,
    price: price.provider,
    timeoutMs: config.ENRICH_TIMEOUT_MS,
    pollBudgetMs: config.ENRICH_POLL_BUDGET_MS,
    priceWindowDays: config.ENRICH_PRICE_WINDOW_DAYS,
    factsAsOf: mock ? MOCK_FACTS_AS_OF : undefined,
  });
}
