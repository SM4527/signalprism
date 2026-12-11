import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClustersResponse, InvestorResponse, InvestorsResponse, SignalsResponse, StatusResponse, TickerResponse } from "@/lib/mcp/schemas";

const DIR = join(process.cwd(), "tests", "fixtures", "mcp");
const read = (name: string) => JSON.parse(readFileSync(join(DIR, name), "utf8"));

describe("captured fixtures match the exported schemas", () => {
  it.each([
    ["status.json", StatusResponse],
    ["signals.json", SignalsResponse],
    ["signals-with-plan.json", SignalsResponse],
    ["signals-with-round-trips.json", SignalsResponse],
    ["clusters.json", ClustersResponse],
    ["ticker-IRBR.json", TickerResponse],
    ["ticker-GSBD.json", TickerResponse],
    ["investors.json", InvestorsResponse],
    ["investor-sample-activist.json", InvestorResponse],
    ["signals-all-sources.json", SignalsResponse],
    ["ticker-SMPLX.json", TickerResponse],
  ] as const)("%s", (file, schema) => {
    expect(schema.safeParse(read(file)).success).toBe(true);
  });
});

describe("the captured fixtures carry the returns cases prism-mcp must parse", () => {
  const horizons = (file: string) => (read(file).signals as { returns: { baseDate: string | null; horizons: { status: string; reason: string | null; targetDate: string | null }[] } | null }[]).flatMap((s) => s.returns?.horizons ?? []);
  it("signals.json has ok, pending and unavailable horizons, and a pending signal with null baseDate and targetDate", () => {
    const h = horizons("signals.json");
    for (const status of ["ok", "pending", "unavailable"]) expect(h.some((x) => x.status === status), status).toBe(true);
    const waiting = (read("signals.json").signals as { ticker: string; returns: { baseDate: string | null; horizons: { targetDate: string | null }[] } | null }[]).find((s) => s.returns?.baseDate === null);
    expect(waiting?.ticker).toBe("IRBR");
    expect(waiting!.returns!.horizons.every((x) => x.targetDate === null)).toBe(true);
  });
  it("ticker-GSBD.json has an unavailable not_found horizon (no price data for the ticker)", () => {
    const h = (read("ticker-GSBD.json").signals as { returns: { horizons: { status: string; reason: string | null }[] } | null }[]).flatMap((s) => s.returns?.horizons ?? []);
    expect(h.length).toBeGreaterThan(0);
    expect(h.every((x) => x.status === "unavailable" && x.reason === "not_found")).toBe(true);
  });
  it("the ticker fixture has the same waiting signal; plan and round-trip signals have returns: null", () => {
    expect(read("ticker-IRBR.json").signals.some((s: { returns: { baseDate: string | null } | null }) => s.returns?.baseDate === null)).toBe(true);
    const odd = read("signals-with-plan.json").signals.filter((s: { badges: string[] }) => s.badges.some((b) => b.startsWith("plan:")));
    expect(odd.length).toBeGreaterThan(0);
    for (const s of odd) expect(s.returns).toBeNull();
  });
  it("status.json carries the five returns keys, lastFillAt in the as_of format", () => {
    const r = read("status.json").returns;
    expect(Object.keys(r)).toEqual(["lastFillAt", "ok30", "ok90", "pending", "unavailable"]);
    expect(r.lastFillAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} ET$/);
  });
});

describe("the captured fixtures carry the followed-investor cases prism-mcp must parse", () => {
  it("signals-all-sources.json has a badged signal, an investor-source signal and watch-list signals", () => {
    const s = read("signals-all-sources.json").signals as { source: string; investor_id: number | null; superinvestor: { investors: string[]; basis: string } | null }[];
    expect(s.some((x) => x.source === "investor" && x.investor_id !== null)).toBe(true);
    expect(s.some((x) => x.source === "watchlist" && x.investor_id === null)).toBe(true);
    expect(s.some((x) => x.superinvestor !== null && /^(13F \d{4}-\d{2}-\d{2}|13D)$/.test(x.superinvestor.basis))).toBe(true);
  });
  it("the default signal and ticker fixtures are watch-list signals (a Superinvestor badge is allowed), with filters.source = watchlist", () => {
    for (const x of read("signals.json").signals) expect(x).toMatchObject({ source: "watchlist", investor_id: null });
    expect(read("ticker-IRBR.json").investors).toBeNull();
    expect(read("signals.json").filters.source).toBe("watchlist");
  });
  it("ticker-SMPLX.json marks the excluded pair; status.json carries the investors counts", () => {
    expect(read("ticker-SMPLX.json").investors.some((i: { excluded: boolean }) => i.excluded)).toBe(true);
    expect(Object.keys(read("status.json").investors)).toEqual(["followed", "lastPollAt", "unresolvedCusips", "unresolvedExclusions", "parseErrors"]);
  });
  it("investor-sample-activist.json has stakes, trades, holdings and excluded issuers", () => {
    const r = read("investor-sample-activist.json");
    expect(r.stakes.length).toBeGreaterThan(0);
    expect(r.trades.length).toBeGreaterThan(0);
    expect(r.f13.holdings.length).toBeGreaterThan(0);
    expect(r.excludedIssuers.length).toBeGreaterThan(0);
  });
});
