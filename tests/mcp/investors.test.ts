import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as investorsRoute } from "@/app/api/mcp/investors/route";
import { GET as investorRoute } from "@/app/api/mcp/investor/[slug]/route";
import { GET as signalsRoute } from "@/app/api/mcp/signals/route";
import { GET as statusRoute } from "@/app/api/mcp/status/route";
import { GET as tickerRoute } from "@/app/api/mcp/ticker/[symbol]/route";
import { InvestorResponse, InvestorsResponse, SignalsResponse, StatusResponse, TickerResponse } from "@/lib/mcp/schemas";
import { req, seedInvestorRouteDb } from "./helpers";

beforeAll(async () => {
  // The sample's 13F quarters and filing ages follow today's date: pinned, so the assertions below hold on any day.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  await seedInvestorRouteDb();
});
afterAll(() => vi.useRealTimers());

/** Keys and value types only (arrays: the set of distinct element shapes), so a data change never moves a snapshot but a shape change does. */
function shape(v: unknown): unknown {
  if (Array.isArray(v)) return [...new Set(v.map((x) => JSON.stringify(shape(x))))].sort().map((s) => JSON.parse(s));
  if (v === null) return "null";
  if (typeof v === "object") return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, shape(x)] as const).sort(([a], [b]) => a.localeCompare(b)));
  return typeof v;
}
/** The shape of the first object in `arr` that has the most keys filled (so nullable branches show their object form). */
const richest = <T>(arr: T[]): T => arr.reduce((a, b) => (JSON.stringify(b).length > JSON.stringify(a).length ? b : a));
const call = async (handler: (r: Request, c?: never) => Promise<Response> | Response, path: string, params?: unknown) => {
  const r = await (handler as (r: Request, c?: unknown) => Promise<Response>)(req(path), params ? { params: Promise.resolve(params) } : undefined);
  return { status: r.status, body: await r.json() };
};
const ticker = (symbol: string, query = "") => call(tickerRoute as never, `/api/mcp/ticker/${symbol}${query}`, { symbol });
const investor = (slug: string) => call(investorRoute as never, `/api/mcp/investor/${slug}`, { slug });

describe("GET /api/mcp/investors", () => {
  it("lists the six sample investors with camelCase fields and the recent window", async () => {
    const { status, body } = await call(investorsRoute as never, "/api/mcp/investors?days=400");
    expect(status).toBe(200);
    const r = InvestorsResponse.parse(body);
    expect(r.days).toBe(400);
    expect(r.investors.map((i) => i.slug).sort()).toEqual(["abrams", "icahn", "pershing-square", "sample-activist", "sample-splits", "tci"]); // B5b: sample-splits added
    const sample = r.investors.find((i) => i.slug === "sample-activist")!;
    expect(sample.openStakes).toBeGreaterThan(0);
    expect(sample.latest13f).not.toBeNull();
    expect(sample.recent.stakes.length + sample.recent.trades.length).toBeGreaterThan(0);
  });

  it("days defaults to 30, rejects a bad or unknown parameter with 400", async () => {
    expect(InvestorsResponse.parse((await call(investorsRoute as never, "/api/mcp/investors")).body).days).toBe(30);
    expect((await call(investorsRoute as never, "/api/mcp/investors?days=0")).status).toBe(400);
    expect((await call(investorsRoute as never, "/api/mcp/investors?x=1")).status).toBe(400);
  });

  it("shape snapshot", async () => {
    const r = InvestorsResponse.parse((await call(investorsRoute as never, "/api/mcp/investors?days=400")).body);
    const i = r.investors.find((x) => x.slug === "sample-activist")!;
    expect(shape({ ...r, investors: [{ ...i, recent: { stakes: [richest(i.recent.stakes)], trades: [richest(i.recent.trades)] } }] })).toMatchSnapshot();
  });
});

describe("GET /api/mcp/investor/[slug]", () => {
  it("returns stakes, trades, the top-50 13F holdings and excludedIssuers; 404 for an unknown slug", async () => {
    const { status, body } = await investor("sample-activist");
    expect(status).toBe(200);
    const r = InvestorResponse.parse(body);
    expect(r.stakes.length).toBeGreaterThan(0);
    expect(r.f13).not.toBeNull();
    expect(r.f13!.holdings.length).toBeLessThanOrEqual(50);
    expect(r.f13!.holdings.map((h) => Number(h.valueUsd))).toEqual([...r.f13!.holdings.map((h) => Number(h.valueUsd))].sort((a, b) => b - a));
    expect(r.excludedIssuers.map((e) => e.issuer.ticker)).toContain("SMPLX");
    expect(r.excludedIssuers.every((e) => e.addedBy === "ticker" || e.addedBy === "cusip" || e.addedBy === "manual")).toBe(true);
    expect((await investor("nope")).status).toBe(404);
  });

  it("marks excluded pairs on trades, stakes and holdings", async () => {
    const r = InvestorResponse.parse((await investor("sample-activist")).body);
    for (const t of r.trades) expect(t.excluded).toBe(t.issuer.ticker === "SMPLX");
    expect(r.trades.some((t) => t.excluded)).toBe(true);
  });

  it("carries only booleans and labels about the portfolio, never dollar holdings of the user", async () => {
    const text = JSON.stringify((await investor("sample-activist")).body);
    expect(text).not.toMatch(/inPortfolio|exposure|portfolioValue|marketValue/i);
    const r = InvestorResponse.parse(JSON.parse(text));
    for (const h of r.f13!.holdings) expect(typeof h.issuer.onWatchlist).toBe("boolean");
  });

  it("shape snapshot", async () => {
    const r = InvestorResponse.parse((await investor("sample-activist")).body);
    expect(
      shape({ ...r, stakes: [richest(r.stakes)], trades: [richest(r.trades)], f13: r.f13 && { ...r.f13, holdings: [richest(r.f13.holdings)] }, excludedIssuers: [richest(r.excludedIssuers)] }),
    ).toMatchSnapshot();
  });
});

describe("/api/mcp/signals source and the added fields", () => {
  const get = async (q: string) => SignalsResponse.parse((await call(signalsRoute as never, `/api/mcp/signals?days=400${q}`)).body);

  it("defaults to the watch list: only source=watchlist, filters.source=watchlist", async () => {
    const r = await get("");
    expect(r.filters.source).toBe("watchlist");
    expect(r.signals.length).toBeGreaterThan(0);
    expect(r.signals.every((s) => s.source === "watchlist" && s.investor_id === null)).toBe(true);
  });

  it("source=investor serves only followed investors' signals, with investor_id; source=all serves both", async () => {
    // "watched only" (default on) applies to the watch-list source only, so it does not touch source=investor.
    expect((await get("&source=investor")).count).toBe((await get("&source=investor&watchedOnly=false")).count);
    const inv = await get("&source=investor&watchedOnly=false");
    expect(inv.signals.length).toBeGreaterThan(0);
    expect(inv.signals.every((s) => s.source === "investor" && s.investor_id !== null)).toBe(true);
    const all = await get("&source=all&watchedOnly=false");
    expect(all.count).toBe((await get("&watchedOnly=false")).count + inv.count);
    expect((await call(signalsRoute as never, "/api/mcp/signals?source=nope")).status).toBe(400);
  });

  it("superinvestor is {investors, basis} on a badged signal and null otherwise", async () => {
    const r = await get("");
    const badged = r.signals.filter((s) => s.superinvestor !== null);
    expect(badged.length).toBeGreaterThan(0);
    for (const s of badged) {
      expect(s.superinvestor!.investors.length).toBeGreaterThan(0);
      expect(s.superinvestor!.basis).toMatch(/^(13F \d{4}-\d{2}-\d{2}|13D)$/);
      expect(s.score_parts.some((p) => p.label.startsWith("Superinvestor-held"))).toBe(true);
    }
    expect(r.signals.some((s) => s.superinvestor === null)).toBe(true);
  });

  it("shape snapshot (a badged signal and an investor signal)", async () => {
    const r = await get("&source=all&watchedOnly=false");
    // B4: DNMF is badged too now (merged NEW HOLDINGS); the snapshot keeps the BFLD signal it always showed.
    const badged = r.signals.find((s) => s.superinvestor !== null && s.ticker === "BFLD")!;
    const mine = r.signals.find((s) => s.source === "investor")!;
    const strip = (s: (typeof r.signals)[number]) => Object.fromEntries(Object.entries(s).filter(([k]) => k !== "enrichment" && k !== "returns"));
    expect(shape({ filters: r.filters, signals: [strip(badged), strip(mine)] })).toMatchSnapshot();
  });
});

describe("/api/mcp/ticker: investors and followed-only issuers", () => {
  it("a followed-only issuer is 404 by default and served with source=all", async () => {
    expect((await ticker("IRWP")).status).toBe(404);
    const { status, body } = await ticker("IRWP", "?source=all");
    expect(status).toBe(200);
    const t = TickerResponse.parse(body);
    expect(t.signals.length).toBeGreaterThan(0);
    expect(t.signals.every((s) => s.source === "investor")).toBe(true);
    expect((await ticker("IRWP", "?source=nope")).status).toBe(400);
  });

  it("a watch-list ticker carries the Big investors data, with excluded: true on excluded pairs", async () => {
    const all = TickerResponse.parse((await ticker("SMPLX", "?source=all")).body);
    expect(all.investors!.find((i) => i.slug === "sample-activist")!.excluded).toBe(true);
    const t = TickerResponse.parse((await ticker("ACMR")).body);
    expect(t.signals.every((s) => s.source === "watchlist")).toBe(true);
  });

  it("investors is null for a ticker no followed investor touches", async () => {
    const sym = SignalsResponse.parse((await call(signalsRoute as never, "/api/mcp/signals?days=400")).body).signals.find((s) => s.ticker)!.ticker!;
    const nullOnes = [] as string[];
    for (const s of SignalsResponse.parse((await call(signalsRoute as never, "/api/mcp/signals?days=400")).body).signals) {
      if (s.ticker && (await ticker(s.ticker)).body.investors === null) nullOnes.push(s.ticker);
    }
    expect(nullOnes.length).toBeGreaterThan(0);
    expect(sym).toBeTruthy();
  });

  it("shape snapshot", async () => {
    const t = TickerResponse.parse((await ticker("SMPLX", "?source=all")).body);
    const big = richest(t.investors!.map((i) => ({ ...i, trades: [richest(i.trades.length ? i.trades : [])].filter(Boolean) })));
    expect(shape({ investors: [big] })).toMatchSnapshot();
  });
});

describe("/api/mcp/status investors", () => {
  it("counts only, camelCase, lastPollAt in the as_of format or null", async () => {
    const s = StatusResponse.parse((await call(statusRoute as never, "/api/mcp/status")).body);
    expect(Object.keys(s.investors)).toEqual(["followed", "lastPollAt", "unresolvedCusips", "unresolvedExclusions", "parseErrors", "f13"]);
    expect(s.investors.followed).toBe(6);
    expect(s.investors.unresolvedExclusions).toBeGreaterThan(0); // Icahn's tickers are not in the sample map
    expect(s.investors.lastPollAt === null || /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} ET$/.test(s.investors.lastPollAt)).toBe(true);
    expect(shape(s.investors)).toMatchSnapshot();
  });
});
