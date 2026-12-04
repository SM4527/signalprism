import type Database from "better-sqlite3";
import { z } from "zod";
import { formatEt } from "../format.ts";
import { RateLimiter, sleep } from "../sec/limiter.ts";
import { normalizeTicker } from "../sec/ticker.ts";
import { D } from "./metric.ts";
import { PriceProviderError, type PriceProvider, type RawBar } from "./price-provider.ts";
import { countPriceCall, priceCallsInHour, priceCallsOnEtDay } from "./price-calls.ts";

export const TIINGO_URL = "https://api.tiingo.com";
/** Tiingo's free tier. The guard stops short of these; Tiingo's own 429 is the last line. */
export const TIINGO_HOURLY_LIMIT = 50;
export const TIINGO_DAILY_LIMIT = 1000;
export const TIINGO_MONTHLY_TICKER_LIMIT = 500;
/** A 429 is retried once, and only when Tiingo says to wait this long or less. */
const MAX_RETRY_AFTER_S = 10;
const REQUEST_TIMEOUT_MS = 10_000;

const rowSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}T/),
  close: z.number(),
  adjClose: z.number(),
  divCash: z.number(),
  splitFactor: z.number(),
});
const bodySchema = z.array(rowSchema);

export interface TiingoDeps {
  /** The API key. Only ever placed in the Authorization header. */
  key: string;
  db: Database.Database;
  baseUrl?: string;
  fetch?: typeof fetch;
  limiter?: RateLimiter;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  warn?: (msg: string) => void;
}

const startOfNextUtcHour = (at: Date): string => {
  const t = new Date(at);
  t.setUTCMinutes(0, 0, 0);
  return new Date(t.getTime() + 3_600_000).toISOString();
};

/** Seconds from a Retry-After header (whole seconds only); null when absent or not a number. */
function retryAfterSeconds(res: Response): number | null {
  const v = res.headers.get("retry-after");
  return v !== null && /^\d+$/.test(v.trim()) ? +v.trim() : null;
}

/**
 * Tiingo end-of-day prices (https://api.tiingo.com/tiingo/daily/{ticker}/prices). Returns raw closes with the split
 * factor of each day; adjusted closes are computed locally from those (splits only, never dividends).
 *
 * - The key travels only in the `Authorization: Token` header: never in a URL, a log line, an error or a stored row.
 * - One shared 1 request/second limiter. Guards for the free tier (50 requests per UTC hour, 1,000 per Eastern day,
 *   counted in `price_call_hourly`) refuse before a request is made. A 429 despite the guard is retried once when
 *   Retry-After is 10 seconds or less; otherwise (or if the retry is also refused) the provider pauses until the next
 *   UTC hour, stored in `price_cooldown` so a restart respects it.
 * - 404 is `not_found`, 429 `rate_limited`, 5xx and network errors `unavailable`, an unexpected body `bad_response`.
 */
export class TiingoPriceProvider implements PriceProvider {
  name = "tiingo";
  countsOwnRequests = true;
  /** A true private field: not enumerable, so serializing the provider can never include the key. */
  readonly #key: string;
  private d: Required<Omit<TiingoDeps, "key">>;

  constructor({ key, ...deps }: TiingoDeps) {
    this.#key = key;
    this.d = {
      baseUrl: TIINGO_URL,
      fetch: globalThis.fetch.bind(globalThis),
      limiter: new RateLimiter(1),
      now: () => new Date(),
      sleep,
      warn: (m) => console.warn(`[enrich] ${m}`),
      ...deps,
    };
  }

  /** Refuse (rate_limited) during a cooldown or when this hour or Eastern day is used up. */
  preflight(at: Date = this.d.now()): void {
    const { db } = this.d;
    const until = db.prepare("SELECT until_utc FROM price_cooldown WHERE provider = ?").pluck().get(this.name) as string | undefined;
    if (until && until > at.toISOString()) throw new PriceProviderError("rate_limited", "paused until the next UTC hour");
    if (priceCallsInHour(db, this.name, at) >= TIINGO_HOURLY_LIMIT) throw new PriceProviderError("rate_limited", "hourly request limit reached");
    if (priceCallsOnEtDay(db, formatEt(at.toISOString()).slice(0, 10), this.name) >= TIINGO_DAILY_LIMIT) {
      throw new PriceProviderError("rate_limited", "daily request limit reached");
    }
  }

  async dailyCloses(tickerIn: string, from: string, to: string): Promise<RawBar[]> {
    const ticker = normalizeTicker(tickerIn, "");
    if (!ticker || !/^[A-Z0-9-]+$/.test(ticker)) throw new PriceProviderError("not_found", "ticker not usable");
    const url = `${this.d.baseUrl}/tiingo/daily/${encodeURIComponent(ticker)}/prices?startDate=${from}&endDate=${to}&format=json`;

    for (let attempt = 0; ; attempt++) {
      this.preflight(); // before every request, the retry included
      const res = await this.request(url, ticker);
      if (res.status === 429) {
        const wait = retryAfterSeconds(res);
        if (attempt === 0 && wait !== null && wait <= MAX_RETRY_AFTER_S) {
          await this.d.sleep(wait * 1000);
          continue;
        }
        this.d.warn("Tiingo 429 despite guard: counts may be out of sync");
        this.d.db
          .prepare("INSERT OR REPLACE INTO price_cooldown (provider, until_utc) VALUES (?, ?)")
          .run(this.name, startOfNextUtcHour(this.d.now()));
        throw new PriceProviderError("rate_limited", "Tiingo answered 429");
      }
      return this.parse(res);
    }
  }

  /** One HTTP request: limiter, count, header-only auth. Network failures carry no detail (it could echo the URL). */
  private async request(url: string, ticker: string): Promise<Response> {
    await this.d.limiter.acquire();
    const at = this.d.now();
    countPriceCall(this.d.db, this.name, at);
    this.d.db
      .prepare("INSERT OR IGNORE INTO price_ticker_month (month_utc, provider, ticker) VALUES (?, ?, ?)")
      .run(at.toISOString().slice(0, 7), this.name, ticker);
    try {
      return await this.d.fetch(url, {
        headers: { Authorization: `Token ${this.#key}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new PriceProviderError("unavailable", "request failed");
    }
  }

  private async parse(res: Response): Promise<RawBar[]> {
    if (res.status === 404) throw new PriceProviderError("not_found", "ticker not found");
    if (res.status >= 500) throw new PriceProviderError("unavailable", `Tiingo answered ${res.status}`);
    if (!res.ok) throw new PriceProviderError("unavailable", `Tiingo answered ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new PriceProviderError("bad_response", "not JSON");
    }
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) throw new PriceProviderError("bad_response", "unexpected response shape");
    return parsed.data
      .map((r) => ({ date: r.date.slice(0, 10), close: dec(r.close), splitFactor: dec(r.splitFactor) }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }
}

/** A JSON number as a plain decimal string (no exponent). Invalid values are left for the cache's validation. */
function dec(n: number): string {
  return isFinite(n) ? new D(String(n)).toFixed() : "NaN";
}
