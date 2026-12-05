import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/lib/config";
import { openDb } from "@/lib/db";
import { ingestFiling } from "@/lib/ingest";
import { recomputeIssuer } from "@/lib/signals/recompute";
import { clustersSince } from "@/lib/queries/clusters";
import { listWatchlist } from "@/lib/queries/companies";
import { fetchFundExposure } from "@/lib/watchlist/exposure";
import { setExposureStatus } from "@/lib/watchlist/exposure";
import { clearFolioCache } from "@/lib/watchlist/folioprism";
import { refreshFromFolioPrism } from "@/lib/watchlist/refresh";
import { input } from "../signals/helpers";
import { fixture, startFakeFolio, type FakeFolio } from "./fake-folioprism";

const NOW = new Date("2026-11-26T12:00:00Z");
const row = (ticker: string, totalPct: string, held = totalPct !== "0.0000") => ({ ticker, held, totalPct });
/** Sample-like portfolio: AAPL direct, VTI a fund, nothing in the Top 50 intersection. */
const files = {
  "/api/holdings": [{ ticker: "AAPL" }, { ticker: "VTI" }],
  "/api/analysis": {
    intersection: { rows: [] as unknown[], coverage: { items: [{ ticker: "AAPL", source: "direct" }, { ticker: "VTI", source: "curated" }] } },
  },
};

let fake: FakeFolio | undefined;
let dir: string | undefined;
beforeEach(() => {
  clearFolioCache();
  setExposureStatus(undefined);
});
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  vi.restoreAllMocks();
});

function setup(path = ":memory:") {
  const db = openDb(path);
  ingestFiling(db, input("synthetic_ceo_multi_p.xml", "A-1", "2026-11-06"));
  const cik = db.prepare("SELECT issuer_cik FROM signal").pluck().get() as string;
  db.prepare("INSERT OR IGNORE INTO ticker_map VALUES (?, ?, ?, ?)").run(cik, "ACME", "Acme Corp", NOW.toISOString());
  db.prepare("INSERT OR IGNORE INTO company (cik, ticker, name, in_manual, active, added_at) VALUES (?, 'ACME', 'Acme Corp', 1, 1, '2026-11-01')").run(cik);
  return { db, cik };
}
const run = async (db: ReturnType<typeof openDb>, exposure: Parameters<typeof startFakeFolio>[2], env: Record<string, string> = {}, portfolio: typeof files = files) => {
  await fake?.close();
  fake = await startFakeFolio(portfolio, 200, exposure);
  return refreshFromFolioPrism(db, loadConfig({ FOLIOPRISM_URL: fake.url, ...env }), NOW);
};
const held = (db: ReturnType<typeof openDb>) => db.prepare("SELECT in_portfolio, held_via FROM signal").get();
const flags = (db: ReturnType<typeof openDb>) => db.prepare("SELECT in_funds, in_funds_exposure, in_manual, active FROM company WHERE ticker = 'ACME'").get();
const calls = () => fake!.requests.filter((r) => r.startsWith("GET /api/exposure"));

describe("exposure labels", () => {
  it("labels a watch-list stock beyond the Top 50 as funds when totalPct reaches the floor, and stores only a flag", async () => {
    const { db } = setup();
    expect(held(db)).toMatchObject({ held_via: null });
    const state = await run(db, (a) => ({ results: a.map((t) => row(t, "0.0900")) }));
    expect(state).toMatchObject({ ok: true, exposureHeld: 1 });
    expect(flags(db)).toEqual({ in_funds: 0, in_funds_exposure: 1, in_manual: 1, active: 1 });
    expect(held(db)).toEqual({ in_portfolio: 1, held_via: "funds" });
    expect(calls()).toHaveLength(1);
    // the unused 0001 column exposure_pct stays empty: no percentage is stored anywhere on the company
    expect(db.prepare("SELECT exposure_pct FROM company WHERE ticker = 'ACME'").pluck().get()).toBeNull();
  });

  it("held: true at 0.0000 is not held, and below the floor is not held; the floor comes from config", async () => {
    const { db } = setup();
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.0000", true)) }));
    expect(held(db)).toMatchObject({ held_via: null });
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.0099")) }));
    expect(held(db)).toMatchObject({ held_via: null });
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.0099")) }), { FUND_EXPOSURE_MIN_PCT: "0.005" });
    expect(held(db)).toMatchObject({ held_via: "funds" });
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.0100")) }));
    expect(held(db)).toMatchObject({ held_via: "funds" });
  });

  it("a later refresh that drops below the floor clears the label", async () => {
    const { db } = setup();
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.5")) }));
    expect(held(db)).toMatchObject({ held_via: "funds" });
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.0001")) }));
    expect(flags(db)).toMatchObject({ in_funds_exposure: 0 });
    expect(held(db)).toEqual({ in_portfolio: 0, held_via: null });
  });

  it.each([404, 500])("FolioPrism answering %i leaves existing flags and labels unchanged", async (status) => {
    const { db } = setup();
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.5")) }));
    const state = await run(db, status);
    expect(state).toMatchObject({ ok: true, exposureHeld: null });
    expect(flags(db)).toMatchObject({ in_funds_exposure: 1, active: 1 });
    expect(held(db)).toMatchObject({ held_via: "funds" });
  });

  it("an unreachable exposure endpoint is not a refresh failure and leaves flags alone", async () => {
    const { db } = setup();
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.5")) }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u) => {
      if (String(u).includes("/api/exposure")) throw new TypeError("fetch failed");
      return Response.json(String(u).includes("holdings") ? files["/api/holdings"] : files["/api/analysis"]);
    });
    const state = await refreshFromFolioPrism(db, loadConfig({ FOLIOPRISM_URL: fake!.url }), NOW);
    expect(state).toMatchObject({ ok: true, exposureHeld: null });
    expect(flags(db)).toMatchObject({ in_funds_exposure: 1 });
  });

  it("never touches the watch list: not active by itself, not in_funds, still listed once", async () => {
    const { db, cik } = setup();
    db.prepare("UPDATE company SET in_manual = 0, active = 0 WHERE cik = ?").run(cik);
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.5")) }));
    expect(flags(db)).toMatchObject({ in_funds: 0, in_manual: 0, active: 0 });
    expect(listWatchlist(db).map((c) => c.ticker)).not.toContain("ACME");
    db.prepare("UPDATE company SET in_manual = 1, active = 1 WHERE cik = ?").run(cik);
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.5")) }));
    expect(listWatchlist(db).find((c) => c.ticker === "ACME")).toMatchObject({ inFunds: false, inManual: true });
  });

  it("asks only about stocks not held directly or through the top 25, and probes when there is nothing to ask", async () => {
    const { db, cik } = setup();
    db.prepare("UPDATE company SET in_funds_exposure = 1 WHERE cik = ?").run(cik);
    const direct = {
      "/api/holdings": [{ ticker: "ACME" }, { ticker: "AAPL" }, { ticker: "VTI" }],
      "/api/analysis": { intersection: { rows: [], coverage: { items: [{ ticker: "ACME", source: "direct" }, { ticker: "AAPL", source: "direct" }, { ticker: "VTI", source: "curated" }] } } },
    };
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.5")) }), {}, direct);
    expect(calls().join()).not.toContain("ACME");
    expect(calls()).toHaveLength(1);
    expect(calls()[0]).toContain("ticker=AAPL");
    expect(flags(db)).toMatchObject({ in_funds_exposure: 0 });
  });

  it("cluster heldVia agrees with the signal label", async () => {
    const { db, cik } = setup();
    ingestFiling(db, input("synthetic_cluster_director.xml", "A-3", "2026-11-17"));
    recomputeIssuer(db, cik, "2026-11-26");
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.5")) }));
    const clusters = clustersSince(db, "2026-01-01", cik);
    expect(clusters.length).toBeGreaterThan(0);
    expect(clusters.every((c) => c.heldVia === "funds")).toBe(true);
  });

  it("restart: a fresh process on the same DB gives a new signal the funds label", async () => {
    dir = mkdtempSync(join(tmpdir(), "sp-exposure-"));
    const path = join(dir, "t.db");
    const first = setup(path);
    await run(first.db, (a) => ({ results: a.map((t) => row(t, "0.5")) }));
    first.db.close();
    setExposureStatus(undefined);
    const db = openDb(path);
    expect(flags(db)).toMatchObject({ in_funds_exposure: 1 });
    ingestFiling(db, input("synthetic_p_mixed_codes.xml", "A-2", "2026-11-10"));
    const all = db.prepare("SELECT held_via, in_portfolio FROM signal").all() as { held_via: string | null; in_portfolio: number }[];
    expect(all.length).toBeGreaterThan(1);
    expect(all.every((s) => s.held_via === "funds" && s.in_portfolio === 1)).toBe(true);
    db.close();
  });

  it("logs nothing about tickers or percentages and writes no notification rows", async () => {
    const { db } = setup();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await run(db, (a) => ({ results: a.map((t) => row(t, "0.0900")) }));
    expect([...log.mock.calls, ...err.mock.calls, ...warn.mock.calls].flat().join(" ")).not.toMatch(/0\.0900|ACME/);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  });
});

describe("fetchFundExposure", () => {
  it("chunks at 100 tickers, GET only, and matches the echoed BRK.B for an asked BRK-B", async () => {
    fake = await startFakeFolio(files);
    const many = Array.from({ length: 205 }, (_, i) => `T${i}`);
    expect(await fetchFundExposure(fake.url, many, "0.01")).toEqual(new Set());
    expect(calls()).toHaveLength(3);
    expect(fake.requests.every((r) => r.startsWith("GET "))).toBe(true);
    const got = await fetchFundExposure(fake.url, ["BRK-B", "CAT", "NRG", "ACME"], "0.01");
    expect(got).toEqual(new Set(["BRK-B", "CAT"]));
  });

  it("returns null on 404", async () => {
    fake = await startFakeFolio(files, 200, 404);
    expect(await fetchFundExposure(fake.url, ["CAT"], "0.01")).toBeNull();
  });
});

describe("real sample capture (exposure-sample.json)", () => {
  const sample = fixture("exposure-sample");
  const beyond = ["CAT", "GS", "SPG", "NRG", "DOW"];
  const top50 = ["PG", "JNJ"];
  const answer = (a: string[]) => ({ ...sample, results: sample.results.filter((r: { ticker: string }) => a.includes(r.ticker)) });

  it("parses, and the five beyond-Top-50 tickers are at or above the 0.01 floor", async () => {
    fake = await startFakeFolio(files, 200, answer);
    expect(await fetchFundExposure(fake.url, [...beyond, ...top50], "0.01")).toEqual(new Set([...beyond, ...top50]));
    expect(await fetchFundExposure(fake.url, beyond, "0.02")).toEqual(new Set(["CAT", "GS", "SPG"]));
  });

  it("labels CAT, GS, SPG, NRG and DOW held via funds; PG and JNJ come from the Top 50", async () => {
    const { db } = setup();
    const put = db.prepare("INSERT INTO ticker_map VALUES (?, ?, ?, ?)");
    const add = db.prepare("INSERT INTO company (cik, ticker, name, in_manual, active, added_at) VALUES (?, ?, ?, 1, 1, '2026-11-01')");
    [...beyond, ...top50].forEach((t, i) => {
      const cik = String(9000 + i).padStart(10, "0");
      put.run(cik, t, t, NOW.toISOString());
      add.run(cik, t, t);
    });
    const portfolio = {
      "/api/holdings": [{ ticker: "AAPL" }, { ticker: "VTI" }],
      "/api/analysis": {
        intersection: {
          rows: top50.map((ticker) => ({ ticker, name: ticker, children: [{ sourceTicker: "VTI", portfolioPct: "0.5" }] })),
          coverage: { items: [{ ticker: "AAPL", source: "direct" }, { ticker: "VTI", source: "curated" }] },
        },
      },
    };
    await run(db, answer, {}, portfolio);
    const rows = db.prepare("SELECT ticker, in_funds, in_funds_exposure FROM company WHERE ticker != 'ACME' ORDER BY ticker").all();
    expect(rows).toEqual(
      ["CAT", "DOW", "GS", "JNJ", "NRG", "PG", "SPG"].map((ticker) => ({
        ticker, in_funds: top50.includes(ticker) ? 1 : 0, in_funds_exposure: beyond.includes(ticker) ? 1 : 0,
      })),
    );
    expect(calls()[0]).not.toMatch(/(=|%2C)(PG|JNJ)(%2C|$)/);
  });
});
