import { describe, expect, it } from "vitest";
import { buildTicker } from "@/lib/mcp/build";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { ACTIVIST_CIK, f13Xml, investorId, setupInvestorDb } from "../investors/helpers";

const NOW = new Date("2026-11-26T15:00:00Z");
const TICKERS = JSON.stringify({
  "0": { cik_str: 9000002, ticker: "BFLD", title: "Bluefield Energy Inc" },
  "1": { cik_str: 9000001, ticker: "ACMR", title: "Acme Robotics Corp" },
  "2": { cik_str: 9000077, ticker: "NOHLD", title: "Nobody Holds This Inc" },
});

function build() {
  const db = setupInvestorDb();
  storeTickerMap(db, TICKERS, NOW);
  ingestF13Filing(
    db,
    { accession: "F-1", filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt: "2026-11-14", primaryXml: f13Xml("synthetic_hr_mixed", "primary_doc.xml"), infoTableXml: f13Xml("synthetic_hr_mixed", "infotable.xml") },
    NOW,
  );
  return db;
}

describe("/api/mcp/ticker for a ticker that is not on the watch list", () => {
  it("held in a followed 13F: 200 shape with tracked false, only the investors section filled", () => {
    const db = build();
    const r = buildTicker(db, "BFLD", NOW)!;
    expect(r).toMatchObject({ tracked: false, ticker: "BFLD", company: "Bluefield Energy Inc", held_via: null, plan_count: 0, round_trip_count: 0, signals: [], clusters: [] });
    expect(r.investors?.[0]).toMatchObject({ slug: "sample-activist", trades: [] });
    expect(r.investors?.[0].f13).not.toBeNull();
  });

  it("the share-class spelling of a symbol resolves the same way", () => {
    const db = build();
    expect(buildTicker(db, "bfld", NOW)?.tracked).toBe(false);
  });

  it("in the ticker map but held by no followed investor, or unknown: null (the unchanged 404)", () => {
    const db = build();
    expect(buildTicker(db, "NOHLD", NOW)).toBeNull();
    expect(buildTicker(db, "NOSUCH", NOW)).toBeNull();
  });

  it("a watch-list ticker is tracked: true", () => {
    const db = build();
    db.prepare("INSERT INTO company (cik, ticker, name, active, in_manual, added_at) VALUES ('0000009000', 'WLST', 'Watched Inc', 1, 1, 't')").run();
    expect(buildTicker(db, "WLST", NOW)).toMatchObject({ tracked: true, ticker: "WLST" });
  });
});
