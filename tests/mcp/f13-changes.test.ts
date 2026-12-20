import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as allChangesRoute } from "@/app/api/mcp/changes/route";
import { GET as investorChangesRoute } from "@/app/api/mcp/investor/[slug]/changes/route";
import { GET as investorRoute } from "@/app/api/mcp/investor/[slug]/route";
import { GET as investorsRoute } from "@/app/api/mcp/investors/route";
import { GET as tickerRoute } from "@/app/api/mcp/ticker/[symbol]/route";
import { getDb } from "@/lib/db";
import { buildStatus } from "@/lib/mcp/build";
import { AllChangesResponse, InvestorChangesResponse, InvestorResponse, InvestorsResponse, StatusResponse, TickerResponse } from "@/lib/mcp/schemas";
import { loopback, req, seedInvestorRouteDb } from "./helpers";

let db: Awaited<ReturnType<typeof seedInvestorRouteDb>>;
beforeAll(async () => {
  // The sample's quarters follow today's date: pinned, so the 2026 quarters asserted below hold on any day.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  db = await seedInvestorRouteDb();
});
afterAll(() => vi.useRealTimers());

/** Keys and value types only (arrays: the distinct element shapes), so a data change never moves a snapshot but a shape change does. */
function shape(v: unknown): unknown {
  if (Array.isArray(v)) return [...new Set(v.map((x) => JSON.stringify(shape(x))))].sort().map((x) => JSON.parse(x));
  if (v === null) return "null";
  if (typeof v === "object") return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, shape(x)] as const).sort(([a], [b]) => a.localeCompare(b)));
  return typeof v;
}
const call = async (handler: unknown, path: string, params?: unknown, headers = loopback) => {
  const r = await (handler as (r: Request, c?: unknown) => Promise<Response>)(req(path, headers), params ? { params: Promise.resolve(params) } : undefined);
  return { status: r.status, body: await r.json() };
};
const perInvestor = (path: string, slug = "sample-activist") => call(investorChangesRoute, `/api/mcp/investor/${slug}/changes${path}`, { slug });
const all = (path = "") => call(allChangesRoute, `/api/mcp/changes${path}`);

/** The 11.4 contract: strings/booleans/null on a ChangeItem (never a number); counts are non-negative integers. */
function checkChangeItem(i: Record<string, unknown>) {
  for (const [k, v] of Object.entries(i)) {
    expect(v === null || typeof v === "string" || typeof v === "boolean", `${k} must not be a number`).toBe(true);
  }
  for (const k of ["sharesPrev", "sharesNow", "sharesChange", "sharesChangePct", "valueUsdPrev", "valueUsdNow", "pctOfPortfolioPrev", "pctOfPortfolioNow", "splitRatio"]) {
    expect(i[k] === null || /^-?\d+(\.\d+)?$|^\d+-for-\d+$|^1-for-\d+$/.test(String(i[k])), `${k}=${String(i[k])}`).toBe(true);
  }
}
const checkCounts = (c: Record<string, unknown>) => {
  expect(Object.keys(c).sort()).toEqual(["added", "exited", "new", "notReported", "trimmed", "unchanged"]);
  for (const v of Object.values(c)) expect(Number.isInteger(v) && (v as number) >= 0).toBe(true);
};
const absValue = (i: { kind: string; valueUsdPrev: string | null; valueUsdNow: string | null }) =>
  i.kind === "new" ? Number(i.valueUsdNow) : i.kind === "exited" || i.kind === "not_reported" ? Number(i.valueUsdPrev) : Math.abs(Number(i.valueUsdNow ?? 0) - Number(i.valueUsdPrev ?? 0));

describe("/api/mcp/investor/[slug] (11.1)", () => {
  it("adds stakes[].filerCik, f13Period, changes and optionRowsCount; types as 11.4", async () => {
    const { status, body } = await call(investorRoute, "/api/mcp/investor/sample-activist", { slug: "sample-activist" });
    expect(status).toBe(200);
    const r = InvestorResponse.parse(body);
    expect(r.stakes.length).toBeGreaterThan(0);
    for (const s of r.stakes) expect(typeof s.filerCik).toBe("string");
    expect(r.f13Period).toMatchObject({ period: "2026-09-30", previousPeriod: "2026-06-30", status: "complete", deadline: "2026-11-16" });
    expect(r.f13Period!.filers.length).toBeGreaterThan(0);
    for (const f of r.f13Period!.filers) expect(["filed", "waiting", "missing", "reported_elsewhere", "retired", "ignored"]).toContain(f.state);
    const c = r.changes!;
    expect(c).toMatchObject({ period: "2026-09-30", previousPeriod: "2026-06-30", final: false, summarySentAt: null, correctedAt: null });
    checkCounts(c.counts);
    expect(c.itemsTotal).toBe(Object.values(c.counts).reduce((a, b) => a + b, 0));
    expect(c.items.length).toBeLessThanOrEqual(50);
    expect(c.items.map(absValue)).toEqual([...c.items.map(absValue)].sort((a, b) => b - a));
    for (const i of c.items) checkChangeItem(i);
    expect(c.items.some((i) => i.note?.includes("previous period incomplete"))).toBe(true); // the sample's Q2 is missing a filer
    expect(Number.isInteger(r.optionRowsCount)).toBe(true);
    expect(c.items.filter((i) => i.ticker === null).every((i) => typeof i.name === "string")).toBe(true);
  });

  it("a newest quarter that is waiting: f13Period is that quarter, changes is the newest quarter with a diff (each keeps its own period)", async () => {
    db.prepare("UPDATE f13_period SET diff_final = 1 WHERE period = '2026-09-30'").run();
    db.prepare("INSERT INTO f13_period (investor_id, period, status, deadline, expected_filers_json, version) VALUES ((SELECT id FROM investor WHERE slug = 'sample-activist'), '2026-12-31', 'waiting', '2027-02-16', '[]', 1)").run();
    try {
      const r = InvestorResponse.parse((await call(investorRoute, "/api/mcp/investor/sample-activist", { slug: "sample-activist" })).body);
      expect(r.f13Period).toMatchObject({ period: "2026-12-31", status: "waiting" });
      expect(r.changes).toMatchObject({ period: "2026-09-30", previousPeriod: "2026-06-30", final: true });
      expect({ f13Period: [r.f13Period!.period, r.f13Period!.status], changes: [r.changes!.period, r.changes!.final] }).toMatchSnapshot();
    } finally {
      db.prepare("DELETE FROM f13_period WHERE period = '2026-12-31'").run();
      db.prepare("UPDATE f13_period SET diff_final = 0 WHERE period = '2026-09-30'").run();
    }
  });

  it("a newest quarter under filer_missing: changes is that quarter, provisional (final false)", async () => {
    db.prepare("UPDATE f13_period SET status = 'filer_missing' WHERE period = '2026-09-30'").run();
    try {
      const r = InvestorResponse.parse((await call(investorRoute, "/api/mcp/investor/sample-activist", { slug: "sample-activist" })).body);
      expect(r.f13Period).toMatchObject({ period: "2026-09-30", status: "filer_missing" });
      expect(r.changes).toMatchObject({ period: "2026-09-30", final: false });
    } finally {
      db.prepare("UPDATE f13_period SET status = 'complete' WHERE period = '2026-09-30'").run();
    }
  });

  it("an investor with no stored quarter has f13Period, changes and optionRowsCount null", async () => {
    const r = InvestorResponse.parse((await call(investorRoute, "/api/mcp/investor/tci", { slug: "tci" })).body);
    if (r.f13 === null) expect([r.f13Period, r.changes, r.optionRowsCount]).toEqual([null, null, null]);
  });
});

describe("/api/mcp/investors (11.1)", () => {
  it("each investor carries latestChanges and filerIssues (open flags only)", async () => {
    const r = InvestorsResponse.parse((await call(investorsRoute, "/api/mcp/investors?days=400")).body);
    const s = r.investors.find((i) => i.slug === "sample-activist")!;
    expect(s.latestChanges).toMatchObject({ period: "2026-09-30", previousPeriod: "2026-06-30", final: false });
    checkCounts(s.latestChanges!.counts);
    expect(s.filerIssues).toEqual([expect.objectContaining({ kind: "13f_missing", period: "2026-06-30", detail: expect.stringMatching(/^13F missing from .+ for 2026-06-30: check for a new filer$/) })]);
    for (const i of r.investors.filter((x) => x.slug !== "sample-activist")) expect(i.filerIssues).toEqual([]);
  });
});

describe("/api/mcp/ticker/[t] (11.1)", () => {
  it("investors[].change is this issuer's change in the investor's current period, or null", async () => {
    const inv = InvestorResponse.parse((await call(investorRoute, "/api/mcp/investor/sample-activist", { slug: "sample-activist" })).body);
    const item = inv.changes!.items.find((i) => i.ticker && i.kind !== "exited" && !i.excluded)!;
    const t = TickerResponse.parse((await call(tickerRoute, `/api/mcp/ticker/${item.ticker}?source=all`, { symbol: item.ticker })).body);
    const entry = t.investors!.find((e) => e.slug === "sample-activist")!;
    expect(entry.change).toMatchObject({ period: "2026-09-30", kind: item.kind, sharesChange: item.sharesChange });
    for (const [k, v] of Object.entries(entry.change!)) expect(v === null || typeof v === "string", k).toBe(true);
  });
});

describe("/api/mcp/status (11.1)", () => {
  it("investors.f13: wave period, deadline and counts", () => {
    const wave = (iso: string) => StatusResponse.parse(buildStatus(db, "mock", new Date(iso))).investors.f13;
    const w = wave("2026-11-20T15:00:00Z")!;
    expect(w).toMatchObject({ wavePeriod: "2026-09-30", deadline: "2026-11-16" });
    for (const k of ["complete", "waiting", "filersMissing"] as const) expect(Number.isInteger(w[k]) && w[k] >= 0).toBe(true);
    expect(wave("2027-03-20T15:00:00Z")).toMatchObject({ wavePeriod: "2026-12-31", deadline: "2027-02-16" }); // 120 days after the deadline is still the wave
    expect(wave("2027-06-20T15:00:00Z")).toMatchObject({ wavePeriod: "2027-03-31" });
    expect(wave("2027-10-01T15:00:00Z")).toMatchObject({ wavePeriod: "2027-09-30" });
  });
});

describe("GET /api/mcp/investor/[slug]/changes (11.2)", () => {
  it("defaults: the current period, kinds new/added/trimmed/exited, limit 10, whole-period counts, itemsMatching, availablePeriods", async () => {
    const { status, body } = await perInvestor("");
    expect(status).toBe(200);
    const r = InvestorChangesResponse.parse(body);
    expect(r.investor).toEqual({ slug: "sample-activist", displayName: expect.any(String) });
    expect(r.f13Period).toMatchObject({ period: "2026-09-30", status: "complete" });
    expect(r.availablePeriods).toEqual(["2026-09-30", "2026-06-30", "2026-03-31"]);
    const c = r.changes!;
    expect(c.items.every((i) => ["new", "added", "trimmed", "exited"].includes(i.kind))).toBe(true);
    expect(c.items.length).toBeLessThanOrEqual(10);
    expect(c.itemsMatching).toBeGreaterThanOrEqual(c.items.length);
    expect(c.itemsTotal).toBe(Object.values(c.counts).reduce((a, b) => a + b, 0)); // unfiltered
    expect(c.items.map(absValue)).toEqual([...c.items.map(absValue)].sort((a, b) => b - a));
    for (const i of c.items) checkChangeItem(i);
  });

  it("kinds and limit filter and cut; counts and itemsTotal stay whole-period", async () => {
    const base = InvestorChangesResponse.parse((await perInvestor("")).body).changes!;
    const one = InvestorChangesResponse.parse((await perInvestor("?kinds=new&limit=1")).body).changes!;
    expect(one.items).toHaveLength(1);
    expect(one.items[0].kind).toBe("new");
    expect(one.itemsMatching).toBe(base.counts.new);
    expect(one.counts).toEqual(base.counts);
    expect(one.itemsTotal).toBe(base.itemsTotal);
    const unchanged = InvestorChangesResponse.parse((await perInvestor("?kinds=unchanged&limit=50")).body).changes!;
    expect(unchanged.items.every((i) => i.kind === "unchanged")).toBe(true);
    expect(unchanged.itemsMatching).toBe(base.counts.unchanged);
  });

  it("400 names the bad parameter; unknown slug 404; period not on file 404 with availablePeriods", async () => {
    for (const [q, name] of [["?kinds=bogus", "kinds"], ["?limit=0", "limit"], ["?limit=51", "limit"], ["?period=2026-09-29", "period"], ["?x=1", "x"], ["?kinds=", "kinds"]] as const) {
      const r = await perInvestor(q);
      expect(r.status, q).toBe(400);
      expect(r.body.error, q).toContain(name);
    }
    expect(await perInvestor("", "nope")).toEqual({ status: 404, body: { error: "Not found" } });
    expect(await perInvestor("?period=2025-12-31")).toEqual({ status: 404, body: { error: "period_not_on_file", availablePeriods: ["2026-09-30", "2026-06-30", "2026-03-31"] } });
  });

  it("a filer_missing quarter: counts, final false, the missing filer; not_reported items only when asked for", async () => {
    const run = db.prepare("UPDATE f13_change SET kind = 'not_reported', in_summary = 0 WHERE period = '2026-06-30' AND cusip = (SELECT min(cusip) FROM f13_change WHERE period = '2026-06-30')").run();
    try {
      expect(run.changes).toBe(1);
      const dflt = InvestorChangesResponse.parse((await perInvestor("?period=2026-06-30")).body);
      expect(dflt.f13Period).toMatchObject({ status: "filer_missing" });
      expect(dflt.f13Period!.filers.map((f) => f.state)).toContain("missing");
      expect(dflt.changes).toMatchObject({ period: "2026-06-30", final: false });
      expect(dflt.changes!.counts.notReported).toBe(1);
      expect(dflt.changes!.items.some((i) => i.kind === "not_reported")).toBe(false);
      const asked = InvestorChangesResponse.parse((await perInvestor("?period=2026-06-30&kinds=not_reported")).body);
      expect(asked.changes!.items.map((i) => i.kind)).toEqual(["not_reported"]);
    } finally {
      db.prepare("UPDATE f13_change SET kind = 'unchanged' WHERE period = '2026-06-30' AND kind = 'not_reported'").run();
    }
  });

  it("a quarter with no diff (no_previous): changes null, status shown", async () => {
    const r = InvestorChangesResponse.parse((await perInvestor("?period=2026-03-31")).body);
    expect(r.f13Period).toMatchObject({ status: "no_previous", previousPeriod: null });
    expect(r.changes).toBeNull();
  });

  it("loopback only", async () => {
    for (const [h, path, params] of [[investorChangesRoute, "/api/mcp/investor/sample-activist/changes", { slug: "sample-activist" }], [allChangesRoute, "/api/mcp/changes", undefined]] as const) {
      const r = await (h as unknown as (r: Request, c?: unknown) => Promise<Response>)(req(path, { host: "example.com" }), params ? { params: Promise.resolve(params) } : undefined);
      expect(r.status).toBe(403);
    }
    // GET only: the route modules export no other method, so Next answers 405 for them.
    expect(Object.keys(await import("@/app/api/mcp/changes/route")).filter((k) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(k))).toEqual(["GET"]);
    expect(Object.keys(await import("@/app/api/mcp/investor/[slug]/changes/route")).filter((k) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(k))).toEqual(["GET"]);
  });
});

describe("GET /api/mcp/changes (11.2)", () => {
  it("defaults: newest quarter with a complete investor, kinds new/exited, limit 5, ordered by display name; not-complete investors listed with items []", async () => {
    const { status, body } = await all();
    expect(status).toBe(200);
    const r = AllChangesResponse.parse(body);
    expect(r).toMatchObject({ period: "2026-09-30", previousPeriod: "2026-06-30" });
    const names = r.investors.map((i) => i.displayName);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" })));
    const s = r.investors.find((i) => i.slug === "sample-activist")!;
    expect(s.status).toBe("complete");
    checkCounts(s.counts!);
    expect(s.items.length).toBeLessThanOrEqual(5);
    expect(s.items.every((i) => i.kind === "new" || i.kind === "exited")).toBe(true);
    for (const i of s.items) checkChangeItem(i);
    for (const i of r.investors.filter((x) => x.status !== "complete")) expect(i).toMatchObject({ counts: null, itemsMatching: 0, items: [] });
  });

  it("a partly filed quarter is listed with its status and no items; unknown quarter is a 404 with the periods on file", async () => {
    const r = AllChangesResponse.parse((await all("?period=2026-06-30")).body);
    expect(r.investors.find((i) => i.slug === "sample-activist")).toMatchObject({ status: "filer_missing", items: [], counts: null });
    expect((await all("?period=2020-12-31")).status).toBe(404);
    expect((await all("?period=2020-12-31")).body.error).toBe("period_not_on_file");
  });

  it("rows carry filers always; final only on a row with a diff (complete, filer_missing, no_previous, not_on_file)", async () => {
    const row = async (path: string, slug = "sample-activist") => AllChangesResponse.parse((await all(path)).body).investors.find((i) => i.slug === slug)!;
    // 1. Complete with a diff: `final` and `filers` equal the investor endpoint's.
    const done = await row("");
    const per = InvestorChangesResponse.parse((await perInvestor("?period=2026-09-30")).body);
    expect(done.final).toBe(per.changes!.final);
    expect(done.filers).toEqual(per.f13Period!.filers);
    expect(done.filers.length).toBeGreaterThan(0);
    // 2. filer_missing: no diff row, so no `final`; the missing filer is named.
    const missing = await row("?period=2026-06-30");
    expect(missing).toMatchObject({ status: "filer_missing", counts: null });
    expect("final" in missing).toBe(false);
    expect(missing.filers.map((f) => f.state)).toContain("missing");
    // 3. no_previous: stored quarter without a diff, `filers` present, `final` omitted.
    const first = await row("?period=2026-03-31");
    expect(first.status).toBe("no_previous");
    expect("final" in first).toBe(false);
    expect(first.filers).toEqual(InvestorChangesResponse.parse((await perInvestor("?period=2026-03-31")).body).f13Period!.filers);
    // 4. No such quarter for the investor: not_on_file, `filers` [], `final` omitted (the JSON has the key, not null).
    const now = new Date().toISOString();
    db.prepare("INSERT INTO investor (slug, display_name, enabled, created_at) VALUES ('synthetic-empty', 'Synthetic Empty', 1, ?)").run(now);
    try {
      const raw = (await all("")).body.investors.find((i: { slug: string }) => i.slug === "synthetic-empty");
      expect(raw).toMatchObject({ status: "not_on_file", filers: [], counts: null, items: [] });
      expect("final" in raw).toBe(false);
    } finally {
      db.prepare("DELETE FROM investor WHERE slug = 'synthetic-empty'").run();
    }
  });

  it("excluded issuers are left out here and kept (excluded: true) on the per-investor endpoint", async () => {
    const row = db.prepare("SELECT cusip FROM f13_change WHERE period = '2026-09-30' AND kind = 'new' ORDER BY cusip LIMIT 1").get() as { cusip: string };
    db.prepare("UPDATE f13_change SET excluded = 1 WHERE period = '2026-09-30' AND cusip = ?").run(row.cusip);
    try {
      const a = AllChangesResponse.parse((await all("?kinds=new&limit=50")).body).investors.find((i) => i.slug === "sample-activist")!;
      expect(a.items.map((i) => i.cusip)).not.toContain(row.cusip);
      const p = InvestorChangesResponse.parse((await perInvestor("?kinds=new&limit=50")).body).changes!;
      expect(p.items.find((i) => i.cusip === row.cusip)).toMatchObject({ excluded: true });
      expect(a.counts!.new).toBe(p.counts.new - p.items.filter((i) => i.excluded).length);
    } finally {
      db.prepare("UPDATE f13_change SET excluded = 0 WHERE period = '2026-09-30' AND cusip = ?").run(row.cusip);
    }
  });

  it("400 for a bad kinds, limit or period", async () => {
    for (const q of ["?kinds=x", "?limit=100", "?period=nope"]) expect((await all(q)).status, q).toBe(400);
  });
});

describe("shape snapshots (the contract prism-mcp 0.11.0 reads)", () => {
  it("/api/mcp/investor/[slug]/changes", async () => {
    expect(shape((await perInvestor("?kinds=new,added,trimmed,exited,unchanged&limit=50")).body)).toMatchSnapshot();
  });
  it("/api/mcp/investor/[slug]/changes for a quarter with no diff, and a 404 period_not_on_file", async () => {
    expect(shape((await perInvestor("?period=2026-03-31")).body)).toMatchSnapshot();
    expect(shape((await perInvestor("?period=2025-12-31")).body)).toMatchSnapshot();
  });
  it("/api/mcp/changes", async () => {
    expect(shape((await all("?kinds=new,added,trimmed,exited,unchanged&limit=50")).body)).toMatchSnapshot();
  });
  it("/api/mcp/changes with a filer_missing quarter", async () => {
    expect(shape((await all("?period=2026-06-30")).body)).toMatchSnapshot();
  });
});

it("the route database is the one the test mutates", () => {
  expect(getDb(":memory:")).toBe(db);
});
