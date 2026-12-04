import { MockPriceProvider } from "@/lib/enrich/mock-price-provider";
import type { PriceProvider, RawBar } from "@/lib/enrich/price-provider";
import type { PriceProviderError } from "@/lib/enrich/price-provider";

/** The mock fixtures with a request counter, an optional gate or delay (to be slow) and an optional failure. */
export class TestPrices implements PriceProvider {
  name = "fake";
  calls = 0;
  /** Tickers asked for, in order. */
  tickers: string[] = [];
  gate: Promise<void> | null = null;
  delayMs = 0;
  fail: PriceProviderError | null = null;
  private inner = new MockPriceProvider();

  async dailyCloses(ticker: string, from: string, to: string): Promise<RawBar[]> {
    this.calls++;
    this.tickers.push(ticker);
    if (this.gate) await this.gate;
    if (this.delayMs) await new Promise((ok) => setTimeout(ok, this.delayMs));
    if (this.fail) throw this.fail;
    return this.inner.dailyCloses(ticker, from, to);
  }
}

/** A promise you resolve by hand. */
export function deferred(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((ok) => (open = ok));
  return { promise, open };
}
