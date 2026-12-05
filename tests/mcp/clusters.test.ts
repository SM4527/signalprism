import { beforeAll, describe, expect, it } from "vitest";
import { GET } from "@/app/api/mcp/clusters/route";
import { ClustersResponse } from "@/lib/mcp/schemas";
import { getDb } from "@/lib/db";
import { req, seedRouteDb } from "./helpers";

const get = async (query = "") => {
  const r = await GET(req(`/api/mcp/clusters${query}`));
  return { status: r.status, body: await r.json() };
};

beforeAll(() => void seedRouteDb());

describe("GET /api/mcp/clusters", () => {
  it("lists clusters with members, as_of and the applied days", async () => {
    const { status, body } = await get("?days=400");
    expect(status).toBe(200);
    const parsed = ClustersResponse.parse(body);
    expect(parsed.filters).toEqual({ days: 400 });
    expect(parsed.as_of).toMatch(/ ET$/);
    expect(parsed.clusters.length).toBeGreaterThan(0);
    for (const c of parsed.clusters) {
      expect(c.insider_count).toBeGreaterThanOrEqual(2);
      expect(new Set(c.members.map((m) => m.insider)).size).toBeGreaterThanOrEqual(2);
    }
  });

  it("defaults to 30 days and a shorter window never returns more clusters", async () => {
    const def = ClustersResponse.parse((await get()).body);
    expect(def.filters.days).toBe(30);
    const all = ClustersResponse.parse((await get("?days=400")).body);
    expect(def.clusters.length).toBeLessThanOrEqual(all.clusters.length);
  });

  it("never lists a round trip as a cluster member, and takes no round-trip parameter", async () => {
    const parsed = ClustersResponse.parse((await get("?days=400")).body);
    expect(parsed.clusters.some((c) => c.ticker === "HLCM")).toBe(false);
    expect((await get("?days=400&includeRoundTrips=true")).status).toBe(400);
  });

  it("rejects a bad days value with 400", async () => {
    expect((await get("?days=-1")).status).toBe(400);
  });
});

describe("cluster member shares", () => {
  it("gives every member shares equal to its signal's shares", async () => {
    const parsed = ClustersResponse.parse((await get("?days=400")).body);
    const db = getDb(":memory:");
    for (const c of parsed.clusters) {
      for (const m of c.members) {
        expect(m.shares).toMatch(/^\d+(\.\d+)?$/);
        const row = db.prepare(
          `SELECT s.shares FROM signal s JOIN reporting_owner o ON o.id = s.owner_id
           WHERE o.owner_name = ? AND s.txn_date = ? AND s.value = ?`,
        ).get(m.insider, m.txn_date, m.value_usd) as { shares: string } | undefined;
        expect(row?.shares).toBe(m.shares);
      }
    }
  });

  it("stays additive: a member without shares still parses", () => {
    const old = { as_of: "2026-12-04 02:15 ET", filters: { days: 30 }, clusters: [{ ticker: "X", company: "X", window_start: "2026-11-09", window_end: "2026-11-16", insider_count: 2, total_value_usd: "2", held_via: null, members: [
      { insider: "A", role: "CEO", value_usd: "1", txn_date: "2026-11-09" },
      { insider: "B", role: "CFO", value_usd: "1", txn_date: "2026-11-16" }] }] };
    expect(ClustersResponse.safeParse(old).success).toBe(true);
  });
});
