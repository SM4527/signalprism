import { describe, expect, it } from "vitest";
import { pickListedTicker } from "@/lib/enrich/price-ticker";
import { labelTicker, relabelCusipTickers } from "@/lib/investors/label";
import { resolveCusips } from "@/lib/investors/cusip";
import { setManualCusip } from "@/lib/investors/cusip";
import { setupInvestorDb } from "./helpers";

const NOW = new Date("2026-11-26T15:00:00Z");
const AQN = "0001174169";
const GOOG = "0001652044";

function db() {
  const d = setupInvestorDb([]);
  const map = d.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES (?, ?, ?, 't')");
  map.run("AGQPF", AQN, "Algonquin Power & Utilities Corp");
  map.run("AQN", AQN, "Algonquin Power & Utilities Corp");
  map.run("GOOGL", GOOG, "Alphabet Inc");
  map.run("GOOG", GOOG, "Alphabet Inc");
  const ex = d.prepare("INSERT INTO ticker_exchange (ticker, exchange) VALUES (?, ?)");
  ex.run("AGQPF", "OTC");
  ex.run("AQN", "NYSE");
  ex.run("GOOGL", "Nasdaq");
  ex.run("GOOG", "Nasdaq");
  return d;
}

describe("one ticker label per company", () => {
  it("an issuer with an OTC and an NYSE ticker is labelled with the NYSE one", () => {
    const d = db();
    expect(pickListedTicker(d, AQN)).toBe("AQN");
    expect(labelTicker(d, AQN)).toBe("AQN");
  });

  it("two listed classes: the shorter ticker (GOOG over GOOGL)", () => {
    expect(pickListedTicker(db(), GOOG)).toBe("GOOG");
  });

  it("cusip_map.ticker wins when set, even over the listed ranking", () => {
    const d = db();
    d.prepare("INSERT INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES ('02079K', ?, 'GOOGL', 'manual', 1, 't')").run(GOOG);
    expect(labelTicker(d, GOOG, "02079K")).toBe("GOOGL");
    expect(labelTicker(d, GOOG)).toBe("GOOGL");
  });

  it("an unresolved issuer has no ticker", () => {
    expect(labelTicker(db(), null)).toBeNull();
  });

  it("falls back to the first SEC ticker when none is exchange-listed common", () => {
    const d = setupInvestorDb([]);
    d.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES ('ZZZ-WS', '0000000042', 'Zed', 't')").run();
    expect(labelTicker(d, "0000000042")).toBe("ZZZ-WS");
  });

  it("name matches are written with the listed ticker, not the alphabetically first", () => {
    const d = db();
    resolveCusips(d, [{ cusip6: "02079K", nameOfIssuer: "ALPHABET INC" }, { cusip6: "015857", nameOfIssuer: "ALGONQUIN POWER & UTILITIES CORP" }], NOW);
    expect(d.prepare("SELECT cusip6, ticker FROM cusip_map ORDER BY cusip6").all()).toEqual([
      { cusip6: "015857", ticker: "AQN" },
      { cusip6: "02079K", ticker: "GOOG" },
    ]);
  });
});

describe("relabel script", () => {
  it("recomputes name and 13dg rows, leaves manual rows alone, and a second run changes nothing", () => {
    const d = db();
    const put = d.prepare("INSERT INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES (?, ?, ?, ?, ?, 't')");
    put.run("015857", AQN, "AGQPF", "name", 0);
    put.run("02079K", GOOG, "GOOGL", "13dg", 1);
    setManualCusip(d, "38259P", "GOOGL", NOW); // a manual pin of another class of the same issuer
    expect(relabelCusipTickers(d, NOW, true)).toHaveLength(2); // dry run lists, writes nothing
    expect(d.prepare("SELECT ticker FROM cusip_map WHERE cusip6 = '015857'").pluck().get()).toBe("AGQPF");
    expect(relabelCusipTickers(d, NOW).map((c) => [c.cusip6, c.from, c.to])).toEqual([["015857", "AGQPF", "AQN"], ["02079K", "GOOGL", "GOOG"]]);
    expect(d.prepare("SELECT ticker, source FROM cusip_map WHERE cusip6 = '38259P'").get()).toEqual({ ticker: "GOOGL", source: "manual" });
    expect(relabelCusipTickers(d, NOW)).toEqual([]);
  });
});
