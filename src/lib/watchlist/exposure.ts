import Decimal from "decimal.js";
import { z } from "zod";
import { normalizeTicker } from "../sec/ticker.ts";

const TIMEOUT_MS = 10_000;
export const EXPOSURE_CHUNK = 100;

/** Only the fields SignalPrism needs. FolioPrism echoes the normalized asked ticker (BRK-B comes back as BRK.B). */
const exposureSchema = z.object({
  results: z.array(z.object({ ticker: z.string(), held: z.boolean(), totalPct: z.string() })),
});

export type ExposureStatus = "available" | "unavailable";

const g = globalThis as { __signalprismExposure?: ExposureStatus };

/** Outcome of the latest refresh's exposure lookup, in memory only. `undefined` until one was tried. */
export const exposureStatus = (): ExposureStatus | undefined => g.__signalprismExposure;
export const setExposureStatus = (s: ExposureStatus | undefined): void => {
  g.__signalprismExposure = s;
};

/**
 * `GET /api/exposure` for the tickers, in chunks of 100. Returns the normalized tickers whose `totalPct` is at
 * or above `minPct` (the floor alone decides: a stock can be `held: true` at "0.0000"), or `null` when any
 * chunk fails (404 on FolioPrism before 1.5.0, unreachable, unreadable), so the caller can leave its flags alone.
 * The percentages never leave this function.
 */
export async function fetchFundExposure(baseUrl: string, tickers: string[], minPct: string): Promise<Set<string> | null> {
  const floor = new Decimal(minPct);
  const out = new Set<string>();
  try {
    for (let i = 0; i < tickers.length; i += EXPOSURE_CHUNK) {
      const url = new URL("/api/exposure", baseUrl);
      url.searchParams.set("ticker", tickers.slice(i, i + EXPOSURE_CHUNK).join(","));
      const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) return null;
      for (const r of exposureSchema.parse(await res.json()).results) {
        const t = normalizeTicker(r.ticker, "");
        if (t && new Decimal(r.totalPct).gte(floor)) out.add(t);
      }
    }
    return out;
  } catch {
    return null;
  }
}
