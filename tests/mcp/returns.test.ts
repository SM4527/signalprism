import { beforeAll, describe, expect, it } from "vitest";
import { GET as getSignals } from "@/app/api/mcp/signals/route";
import { GET as getStatus } from "@/app/api/mcp/status/route";
import { GET as getTicker } from "@/app/api/mcp/ticker/[symbol]/route";
import { MockPriceProvider } from "@/lib/enrich/mock-price-provider";
import { returnsItem } from "@/lib/mcp/build";
import { ReturnsItem, SignalsResponse, StatusResponse, TickerResponse } from "@/lib/mcp/schemas";
import { returnsApiStatus } from "@/lib/queries/status";
import { seedSampleReturns } from "@/lib/returns/seed";
import { sampleBuyAnchors } from "@/lib/seed-sample";
import { req, seedRouteDb } from "./helpers";

/** Plan section 8, the contract prism-mcp validates (strictly): these tests pin it key for key. */
const today = new Date().toISOString().slice(0, 10);
let db: ReturnType<typeof seedRouteDb>;

beforeAll(async () => {
  db = seedRouteDb();
  const prices = new MockPriceProvider({ today, anchors: sampleBuyAnchors(today) });
  await seedSampleReturns(db, prices, new Date(), [30, 90], "SPY");
});

const signals = async () => SignalsResponse.parse(await (await getSignals(req("/api/mcp/signals?days=400&includePlan=true&includeRoundTrips=true"))).json()).signals;

describe("the returns object is the section 8 shape", () => {
  it("serializes a view one to one: names, order and strings (an ok and a pending horizon)", () => {
    const out = returnsItem({
      benchmark: "SPY", baseDate: "2026-08-14",
      horizons: [
        { days: 30, status: "ok", reason: null, targetDate: "2026-09-13", priceDate: "2026-09-11", retPct: "6.1250", benchRetPct: "1.9030", excessPp: "4.2220" },
        { days: 90, status: "pending", reason: null, targetDate: "2026-11-12", priceDate: null, retPct: null, benchRetPct: null, excessPp: null },
      ],
    });
    expect(JSON.stringify(out)).toBe(
      '{"basis":"price_return_split_adjusted","benchmark":"SPY","baseDate":"2026-08-14","horizons":[' +
        '{"days":30,"status":"ok","reason":null,"targetDate":"2026-09-13","priceDate":"2026-09-11","returnPct":"6.1250","benchmarkReturnPct":"1.9030","excessPp":"4.2220"},' +
        '{"days":90,"status":"pending","reason":null,"targetDate":"2026-11-12","priceDate":null,"returnPct":null,"benchmarkReturnPct":null,"excessPp":null}]}',
    );
    expect(ReturnsItem.safeParse(out).success).toBe(true);
  });

  it("is null when there is no returns row, and the schema is strict", () => {
    expect(returnsItem(null)).toBeNull();
    const ok = returnsItem({ benchmark: "SPY", baseDate: "2026-08-14", horizons: [] })!;
    expect(ReturnsItem.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(ReturnsItem.safeParse({ ...ok, basis: "total_return" }).success).toBe(false);
    expect(ReturnsItem.safeParse({ ...ok, horizons: [{ days: 30 }] }).success).toBe(false);
  });

  it("accepts every reason, including missing_bar, and rejects an unknown one", () => {
    const h = (reason: string) => ({ days: 30, status: "unavailable", reason, targetDate: null, priceDate: null, returnPct: null, benchmarkReturnPct: null, excessPp: null });
    for (const r of ["no_price_ticker", "not_found", "out_of_range", "no_bars_after", "missing_bar"]) {
      expect(ReturnsItem.safeParse({ basis: "price_return_split_adjusted", benchmark: "SPY", baseDate: null, horizons: [h(r)] }).success, r).toBe(true);
    }
    expect(ReturnsItem.safeParse({ basis: "price_return_split_adjusted", benchmark: "SPY", baseDate: null, horizons: [h("nope")] }).success).toBe(false);
  });
});

describe("/api/mcp/signals and /ticker carry returns (the sample)", () => {
  it("has ok, pending and unavailable horizons, all strings or null", async () => {
    const all = (await signals()).flatMap((s) => s.returns?.horizons ?? []);
    for (const status of ["ok", "pending", "unavailable"]) expect(all.some((h) => h.status === status), status).toBe(true);
    for (const h of all) for (const v of [h.returnPct, h.benchmarkReturnPct, h.excessPp]) expect(v === null || typeof v === "string").toBe(true);
    expect(all.filter((h) => h.status === "ok").every((h) => /^-?\d+\.\d{4}$/.test(h.returnPct!) && /^-?\d+\.\d{4}$/.test(h.excessPp!))).toBe(true);
  });

  it("includes a signal whose base date is not known yet (the newest filing): baseDate and targetDate are null", async () => {
    const waiting = (await signals()).find((s) => s.returns?.baseDate === null);
    expect(waiting, "a pending signal with no base date").toBeDefined();
    expect(waiting!.ticker).toBe("IRBR");
    for (const h of waiting!.returns!.horizons) {
      expect(h).toMatchObject({ status: "pending", reason: null, targetDate: null, priceDate: null, returnPct: null, benchmarkReturnPct: null, excessPp: null });
    }
  });

  it("is null for plan buys and round trips, and the ticker route returns the same object as the list", async () => {
    const list = await signals();
    for (const s of list.filter((x) => x.badges.some((b) => b.startsWith("plan:")) || x.round_trip)) expect(s.returns, s.ticker ?? "").toBeNull();
    const acmr = TickerResponse.parse(await (await getTicker(req("/api/mcp/ticker/ACMR"), { params: Promise.resolve({ symbol: "ACMR" }) })).json());
    const inList = list.filter((s) => s.ticker === "ACMR");
    expect(acmr.signals.some((s) => s.returns?.horizons.some((h) => h.status === "ok"))).toBe(true);
    for (const s of acmr.signals) expect(inList.find((l) => l.sec_url === s.sec_url)?.returns).toEqual(s.returns);
  });
});

describe("/api/mcp/status returns", () => {
  it("has the five keys, counts equal the database, lastFillAt is an ET time like as_of", async () => {
    const s = StatusResponse.parse(await (await getStatus(req("/api/mcp/status"))).json());
    expect(Object.keys(s.returns)).toEqual(["lastFillAt", "ok30", "ok90", "pending", "unavailable"]);
    const c = returnsApiStatus(db);
    expect(s.returns).toMatchObject({ ok30: c.ok30, ok90: c.ok90, pending: c.pending, unavailable: c.unavailable });
    expect(s.returns.ok30).toBeGreaterThanOrEqual(10);
    expect(s.returns.lastFillAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} ET$/);
  });

  it("reports an empty database as zeros and a null lastFillAt", async () => {
    const empty = await import("@/lib/db").then((m) => m.openDb(":memory:"));
    expect(returnsApiStatus(empty)).toEqual({ lastFinishedAt: null, ok30: 0, ok90: 0, pending: 0, unavailable: 0 });
  });
});
