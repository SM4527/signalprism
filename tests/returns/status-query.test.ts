import { describe, expect, it } from "vitest";
import { returnsStatus, tidyErrorClasses } from "@/lib/queries/status";
import { finishRun, takeRunLock } from "@/lib/returns/run-lock";
import { makeDb } from "./helpers";

describe("returnsStatus", () => {
  it("is empty on a fresh database", () => {
    expect(returnsStatus(makeDb(), "SPY")).toEqual({ horizons: [], lastRun: null, benchmarkLatestBar: null });
  });

  it("counts per horizon and status, reports the last run and the benchmark's newest bar", () => {
    const db = makeDb();
    const put = db.prepare("INSERT INTO signal_return (signal_id, horizon_days, status, reason) VALUES (?, ?, ?, ?)");
    put.run(1, 30, "ok", null); put.run(2, 30, "ok", null); put.run(3, 30, "pending", null); put.run(4, 30, "unavailable", "not_found");
    put.run(1, 90, "ok", null); put.run(2, 90, "pending", null); put.run(3, 90, "pending", null); put.run(4, 90, "unavailable", "not_found");
    const bar = db.prepare("INSERT INTO price_bar (ticker, date, close_raw, split_factor, source) VALUES (?, ?, '1', '1', 't')");
    bar.run("SPY", "2026-12-01"); bar.run("SPY", "2026-12-03"); bar.run("ACMR", "2026-12-04");
    const id = takeRunLock(db, "script", new Date("2026-12-04T15:00:00Z"))!;
    finishRun(db, id, new Date("2026-12-04T15:05:00Z"), { tickers: 7, calls: 9, ok: 3, pending: 3, unavailable: 2 }, "done");
    expect(returnsStatus(db, "SPY")).toEqual({
      horizons: [{ days: 30, ok: 2, pending: 1, unavailable: 1 }, { days: 90, ok: 1, pending: 2, unavailable: 1 }],
      lastRun: { kind: "script", startedAt: "2026-12-04T15:00:00.000Z", finishedAt: "2026-12-04T15:05:00.000Z", tickers: 7, calls: 9, stopped: "done", error: null },
      benchmarkLatestBar: "2026-12-03",
    });
  });
});

describe("tidyErrorClasses", () => {
  it("repairs the classes a minified build stored: a one-letter name and a doubled colon", () => {
    expect(tidyErrorClasses("facts:u; price::not_found")).toBe("facts:error; price:not_found");
    expect(tidyErrorClasses("facts:")).toBe("facts:error");
  });
  it("leaves proper classes alone", () => {
    expect(tidyErrorClasses("price:PriceProviderError:rate_limited")).toBe("price:PriceProviderError:rate_limited");
    expect(tidyErrorClasses("facts:SecHttpError:503; price:PriceProviderError:not_found")).toBe("facts:SecHttpError:503; price:PriceProviderError:not_found");
    expect(tidyErrorClasses("SecPaused")).toBe("SecPaused");
  });
});
