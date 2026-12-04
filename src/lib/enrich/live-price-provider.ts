import { PriceProviderError, type PriceBar, type PriceProvider } from "./price-provider.ts";

/** Placeholder until a live provider is chosen (PLAN 20.4). Always fails with `unavailable`; never makes a request. */
export class LivePriceProvider implements PriceProvider {
  name = "live (not configured)";

  async dailyCloses(): Promise<PriceBar[]> {
    throw new PriceProviderError("unavailable", "no live price provider is configured");
  }
}
