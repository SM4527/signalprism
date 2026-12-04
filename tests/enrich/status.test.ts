import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";
import { openDb } from "@/lib/db";
import { buildPriceProvider } from "@/lib/enrich/providers";
import { countPriceCall, priceCallsOnEtDay } from "@/lib/enrich/price-calls";
import { enrichmentStatus } from "@/lib/queries/status";

describe("enrichmentStatus", () => {
  it("is empty on a fresh database", () => {
    expect(enrichmentStatus(openDb(":memory:"))).toEqual({ counts: {}, lastError: null });
  });

  it("counts rows by status and reports the newest error class, never more", () => {
    const db = openDb(":memory:");
    db.pragma("foreign_keys = OFF");
    const put = db.prepare("INSERT INTO enrichment (signal_id, cik, ticker, as_of, status, error) VALUES (?, '1', ?, ?, ?, ?)");
    put.run(1, "AAA", "2026-12-01T15:00:00Z", "ok", null);
    put.run(2, "BBB", "2026-12-02T15:00:00Z", "partial", "price:PriceProviderError:rate_limited");
    put.run(3, "CCC", "2026-12-03T15:00:00Z", "partial", "price:PriceProviderError:not_found");
    put.run(4, null, "2026-12-03T16:00:00Z", "timeout", null);
    expect(enrichmentStatus(db)).toEqual({
      counts: { ok: 1, partial: 2, timeout: 1 },
      lastError: { at: "2026-12-03T15:00:00Z", ticker: "CCC", error: "price:PriceProviderError:not_found" },
    });
  });

  it("price calls today sum the Eastern day, and the provider and key line never carries the key", () => {
    const db = openDb(":memory:");
    countPriceCall(db, "mock", new Date("2026-12-03T15:00:00Z"));
    countPriceCall(db, "mock", new Date("2026-12-03T16:00:00Z"));
    expect(priceCallsOnEtDay(db, "2026-12-03")).toBe(2);
    const config = loadConfig({ DATA_MODE: "live", SEC_USER_AGENT: "x y@example.invalid", PRICE_PROVIDER: "tiingo", PRICE_API_KEY: "key-SECRET-1" });
    const price = buildPriceProvider(config, new Date(), db);
    expect(price.provider?.name).toBe("tiingo");
    expect(JSON.stringify(price)).not.toContain("SECRET");
  });

  it("what the Status page shows for a pasted-key PRICE_PROVIDER is a fixed placeholder, never the value", () => {
    const hex = "9f2c4e7a1b8d03a65c9e2f4b7d1a8c30";
    const config = loadConfig({ DATA_MODE: "live", SEC_USER_AGENT: "x y@example.invalid", PRICE_PROVIDER: hex, PRICE_API_KEY: "key-SECRET-1" });
    const price = buildPriceProvider(config, new Date(), openDb(":memory:"));
    // The page renders price.provider?.name ?? "none" and price.note, and nothing else from the config.
    expect(price.provider).toBeNull();
    expect(`${price.provider?.name ?? "none"} ${price.note}`.toLowerCase()).not.toContain(hex);
    expect(price.note).toBe("price half off: PRICE_PROVIDER is not a supported provider (supported: tiingo)");
  });
});
